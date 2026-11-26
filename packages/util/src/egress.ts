// Outbound egress data plane: wraps `fetch` so every request through `httpFetch` / `httpClient`
// can route through the active exit pool with sticky/rotate/random selection, header spoofing,
// and strict tier separation (never failing over from encrypted tunnels to public proxies).

export type Fetch = (input: Request | string | URL, init?: RequestInit) => Promise<Response>

export type EgressTier = "encrypted" | "public" | "custom"
export type EgressProvider = "tor" | "warp" | "psiphon" | "lantern" | "i2p" | "vpngate" | "ipv6" | "custom"
export type EgressStrategy = "sticky" | "rotate" | "random"

export interface EgressProxy {
  readonly url: string
  readonly label: string
  readonly tier: EgressTier
  readonly provider?: EgressProvider
  readonly weight: number
  readonly healthy: boolean
  /** Warm backup exit kept ready for manual switching; never auto-selected on failover. */
  readonly standby?: boolean
}

export interface EgressSpoofState {
  readonly enabled: boolean
  readonly userAgent: string | null
  readonly userAgents: readonly string[]
  readonly acceptLanguage: string
}

export type EgressQuotaState = "ok" | "cooling" | "spent"

export interface EgressProxyStats {
  readonly label: string
  readonly attempts: number
  readonly failures: number
  readonly quotaState: EgressQuotaState
  readonly quotaUntil: number | null
}

export interface EgressStats {
  readonly attempts: number
  readonly failures: number
  readonly failovers: number
  readonly proxies: readonly EgressProxyStats[]
}

export interface EgressSnapshot {
  readonly enabled: boolean
  readonly active: string | null
  readonly activeTier: EgressTier | null
  readonly activeProvider: EgressProvider | null
  readonly strategy: EgressStrategy
  readonly proxies: readonly EgressProxy[]
  readonly spoof: EgressSpoofState
  readonly stickyTTL: number
  readonly maxAttempts: number
  readonly stats: EgressStats
}

export interface EgressConfig {
  readonly strategy?: EgressStrategy
  readonly stickyTTL?: number
  readonly maxAttempts?: number
  readonly spoof?: {
    readonly enabled?: boolean
    readonly userAgent?: string | null
    readonly acceptLanguage?: string
    readonly userAgents?: readonly string[]
  }
}

const DEFAULT_USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
]

const HOP_ADDRESS_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "true-client-ip",
  "cf-connecting-ip",
  "cf-ray",
  "x-client-ip",
  "x-originating-ip",
  "x-cluster-client-ip",
  "client-ip",
  "forwarded",
  "via",
]

const FAILOVER_STATUSES = new Set([407, 429, 502, 503, 504])

function shouldBypass(hostname: string, noProxyEnv?: string): boolean {
  const lower = hostname.toLowerCase()
  if (lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]") return true
  if (!noProxyEnv) return false
  for (const raw of noProxyEnv.split(",")) {
    const entry = raw.trim().toLowerCase()
    if (!entry) continue
    if (entry === "*") return true
    if (entry.startsWith(".") ? lower.endsWith(entry) || lower === entry.slice(1) : lower === entry || lower.endsWith(`.${entry}`)) {
      return true
    }
  }
  return false
}

export class EgressRouter {
  private proxies = new Map<string, EgressProxy>()
  private counters = new Map<string, { attempts: number; failures: number; quotaUntil: number | null }>()
  private stickyByHost = new Map<string, { url: string; expiresAt: number }>()
  private activeUrl: string | null = null
  private activeTier: EgressTier | null = null
  private activeProvider: EgressProvider | null = null
  private strategy: EgressStrategy = "sticky"
  private stickyTTL = 300_000
  private maxAttempts = 3
  private rotateCursor = 0
  private uaCursor = 0
  private totalAttempts = 0
  private totalFailures = 0
  private totalFailovers = 0
  private onFailover?: (info: { from: EgressProxy; to?: EgressProxy; status: number }) => void
  private spoof: EgressSpoofState = {
    enabled: true,
    userAgent: null,
    userAgents: DEFAULT_USER_AGENTS,
    acceptLanguage: "en-US,en;q=0.9",
  }

  setOnFailover(listener: ((info: { from: EgressProxy; to?: EgressProxy; status: number }) => void) | undefined) {
    this.onFailover = listener
  }

  snapshot(): EgressSnapshot {
    return {
      enabled: this.activeUrl !== null,
      active: this.activeUrl,
      activeTier: this.activeTier,
      activeProvider: this.activeProvider,
      strategy: this.strategy,
      proxies: [...this.proxies.values()],
      spoof: this.spoof,
      stickyTTL: this.stickyTTL,
      maxAttempts: this.maxAttempts,
      stats: {
        attempts: this.totalAttempts,
        failures: this.totalFailures,
        failovers: this.totalFailovers,
        proxies: [...this.proxies.values()].map((proxy) => {
          const stat = this.counters.get(proxy.url)
          const until = stat?.quotaUntil && stat.quotaUntil > Date.now() ? stat.quotaUntil : null
          const quotaState: EgressQuotaState = !until
            ? "ok"
            : until - Date.now() > 60_000
              ? "spent"
              : "cooling"
          return {
            label: proxy.label,
            attempts: stat?.attempts ?? 0,
            failures: stat?.failures ?? 0,
            quotaState,
            quotaUntil: until,
          }
        }),
      },
    }
  }

  upsertProxy(proxy: EgressProxy) {
    this.proxies.set(proxy.url, proxy)
  }

  removeProxy(url: string) {
    this.proxies.delete(url)
    for (const [host, entry] of this.stickyByHost) {
      if (entry.url === url) this.stickyByHost.delete(host)
    }
    if (this.activeUrl === url) {
      const fallback = this.candidatesForTier(this.activeTier)[0]
      this.activeUrl = fallback?.url ?? null
      this.activeTier = fallback?.tier ?? null
      this.activeProvider = fallback?.provider ?? null
    }
  }

  setActive(url: string | null, tier: EgressTier | null, provider: EgressProvider | null) {
    this.activeUrl = url
    this.activeTier = tier
    this.activeProvider = provider
    this.stickyByHost.clear()
  }

  configure(config: EgressConfig) {
    if (config.strategy) {
      this.strategy = config.strategy
      this.stickyByHost.clear()
    }
    if (typeof config.stickyTTL === "number" && config.stickyTTL >= 0) {
      this.stickyTTL = config.stickyTTL
      this.stickyByHost.clear()
    }
    if (typeof config.maxAttempts === "number" && config.maxAttempts >= 1) {
      this.maxAttempts = config.maxAttempts
    }
    if (config.spoof) {
      this.spoof = {
        enabled: config.spoof.enabled ?? this.spoof.enabled,
        userAgent: config.spoof.userAgent === undefined ? this.spoof.userAgent : config.spoof.userAgent,
        userAgents: config.spoof.userAgents ?? this.spoof.userAgents,
        acceptLanguage: config.spoof.acceptLanguage ?? this.spoof.acceptLanguage,
      }
    }
  }

  clear() {
    this.proxies.clear()
    this.counters.clear()
    this.stickyByHost.clear()
    this.activeUrl = null
    this.activeTier = null
    this.activeProvider = null
    this.totalAttempts = 0
    this.totalFailures = 0
    this.totalFailovers = 0
  }

  recordProbe(url: string | null, ok: boolean) {
    this.totalAttempts++
    if (!url) {
      if (!ok) this.totalFailures++
      return
    }
    const stat = this.counters.get(url) ?? { attempts: 0, failures: 0, quotaUntil: null }
    stat.attempts++
    if (!ok) {
      stat.failures++
      this.totalFailures++
    }
    this.counters.set(url, stat)
  }

  private candidatesForTier(tier: EgressTier | null): EgressProxy[] {
    if (!tier) return []
    return [...this.proxies.values()].filter((p) => {
      if (p.tier !== tier || !p.healthy || p.standby) return false
      // Keep encrypted failover locked to the active provider (e.g. warp + warp-2..4);
      // backup/standby providers are for manual switching only.
      if (tier === "encrypted" && this.activeProvider && p.provider && p.provider !== this.activeProvider) {
        return false
      }
      return true
    })
  }

  private pickExit(host: string, attempted: Set<string>): EgressProxy | undefined {
    // Strict tier separation: never cross from encrypted -> public on failover.
    const pool = this.candidatesForTier(this.activeTier).filter((p) => !attempted.has(p.url))
    if (pool.length === 0) return undefined

    if (this.strategy === "sticky") {
      const now = Date.now()
      const pinned = this.stickyByHost.get(host)
      if (pinned && pinned.expiresAt > now && !attempted.has(pinned.url)) {
        const match = pool.find((p) => p.url === pinned.url)
        if (match) return match
      }
      const activeMatch = this.activeUrl ? pool.find((p) => p.url === this.activeUrl) : undefined
      const chosen = activeMatch ?? pool[0]!
      this.stickyByHost.set(host, { url: chosen.url, expiresAt: now + this.stickyTTL })
      return chosen
    }

    if (this.strategy === "random") {
      const totalWeight = pool.reduce((sum, p) => sum + Math.max(1, p.weight), 0)
      let roll = Math.random() * totalWeight
      for (const item of pool) {
        roll -= Math.max(1, item.weight)
        if (roll <= 0) return item
      }
      return pool[0]
    }

    const chosen = pool[this.rotateCursor % pool.length]!
    this.rotateCursor++
    return chosen
  }

  private applySpoofHeaders(init?: RequestInit): Headers {
    const headers = new Headers(init?.headers)
    if (!this.spoof.enabled) return headers
    for (const key of HOP_ADDRESS_HEADERS) headers.delete(key)
    const ua =
      this.spoof.userAgent ??
      this.spoof.userAgents[this.uaCursor++ % Math.max(1, this.spoof.userAgents.length)] ??
      DEFAULT_USER_AGENTS[0]!
    if (!headers.has("user-agent")) headers.set("user-agent", ua)
    if (!headers.has("accept-language")) headers.set("accept-language", this.spoof.acceptLanguage)
    return headers
  }

  private isolateUrl(exit: EgressProxy, headers: Headers): string {
    // Tor HTTPTunnelPort has IsolateSOCKSAuth enabled: passing the session ID as proxy
    // credentials gives each concurrent chat its own isolated Tor exit circuit.
    if (exit.provider !== "tor") return exit.url
    const sessionId = headers.get("x-opencode-session") ?? headers.get("x-opencode-session-id")
    if (!sessionId) return exit.url
    try {
      const parsed = new URL(exit.url)
      if (!parsed.username) {
        parsed.username = encodeURIComponent(sessionId.slice(0, 64))
        parsed.password = "ivy"
      }
      return parsed.toString().replace(/\/$/, "")
    } catch {
      return exit.url
    }
  }

  quotaStateFor(url: string | null): EgressQuotaState {
    if (!url) return "ok"
    const stat = this.counters.get(url)
    const until = stat?.quotaUntil && stat.quotaUntil > Date.now() ? stat.quotaUntil : null
    if (!until) return "ok"
    return until - Date.now() > 60_000 ? "spent" : "cooling"
  }

  fetch(base: Fetch): Fetch {
    return async (input, init) => {
      if (!this.activeUrl || !this.activeTier) {
        return base(input, init)
      }
      let targetUrl: URL | undefined
      try {
        targetUrl = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url)
      } catch {
        return base(input, init)
      }
      const noProxy = typeof process === "undefined" ? undefined : process.env.NO_PROXY ?? process.env.no_proxy
      if (shouldBypass(targetUrl.hostname, noProxy)) {
        return base(input, init)
      }

      const attempted = new Set<string>()
      let lastError: unknown
      let lastResponse: Response | undefined

      for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
        const exit = this.pickExit(targetUrl.hostname, attempted)
        if (!exit) break
        attempted.add(exit.url)
        this.totalAttempts++
        const stat = this.counters.get(exit.url) ?? { attempts: 0, failures: 0, quotaUntil: null }
        stat.attempts++
        this.counters.set(exit.url, stat)

        try {
          const headers = this.applySpoofHeaders(init)
          const proxyUrl = this.isolateUrl(exit, headers)
          const response = await base(input, {
            ...init,
            headers,
            proxy: proxyUrl,
          } as RequestInit)

          if (!FAILOVER_STATUSES.has(response.status) || attempt === this.maxAttempts - 1) {
            if (response.status === 429) {
              const retryAfter = response.headers.get("retry-after")
              const parsed = retryAfter ? Number(retryAfter) : NaN
              const until = Number.isFinite(parsed)
                ? Date.now() + Math.max(1, parsed) * 1000
                : retryAfter && !Number.isNaN(Date.parse(retryAfter))
                  ? Date.parse(retryAfter)
                  : Date.now() + 60_000
              stat.quotaUntil = until
              this.stickyByHost.delete(targetUrl.hostname)
              this.onFailover?.({ from: exit, status: 429 })
            }
            return response
          }
          if (response.status === 429) {
            const retryAfter = response.headers.get("retry-after")
            const parsed = retryAfter ? Number(retryAfter) : NaN
            stat.quotaUntil = Number.isFinite(parsed)
              ? Date.now() + Math.max(1, parsed) * 1000
              : retryAfter && !Number.isNaN(Date.parse(retryAfter))
                ? Date.parse(retryAfter)
                : Date.now() + 60_000
          }
          this.stickyByHost.delete(targetUrl.hostname)
          lastResponse = response
          stat.failures++
          this.totalFailures++
          this.totalFailovers++
          const next = this.pickExit(targetUrl.hostname, attempted)
          if (next) {
            this.activeUrl = next.url
            if (next.provider) this.activeProvider = next.provider
            this.onFailover?.({ from: exit, to: next, status: response.status })
          } else {
            this.onFailover?.({ from: exit, status: response.status })
          }
        } catch (error) {
          this.stickyByHost.delete(targetUrl.hostname)
          lastError = error
          stat.failures++
          this.totalFailures++
          this.totalFailovers++
        }
      }

      if (lastResponse) return lastResponse
      if (lastError) throw lastError
      return base(input, init)
    }
  }
}

let sharedRouter: EgressRouter | undefined

export function sharedEgress(): EgressRouter {
  if (!sharedRouter) sharedRouter = new EgressRouter()
  return sharedRouter
}
