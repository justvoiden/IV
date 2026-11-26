import { describe, expect, test } from "bun:test"
import { EgressRouter, type Fetch } from "../src/egress.js"

describe("EgressRouter", () => {
  test("never fails over from encrypted tier to public tier", async () => {
    const router = new EgressRouter()
    router.upsertProxy({
      url: "http://127.0.0.1:9001",
      label: "tor",
      tier: "encrypted",
      provider: "tor",
      weight: 1,
      healthy: true,
    })
    router.upsertProxy({
      url: "http://203.0.113.10:8080",
      label: "geonode-us",
      tier: "public",
      weight: 1,
      healthy: true,
    })
    router.setActive("http://127.0.0.1:9001", "encrypted", "tor")

    const seenProxies: Array<string | undefined> = []
    const mockFetch: Fetch = async (_input, init) => {
      seenProxies.push((init as RequestInit & { proxy?: string })?.proxy)
      return new Response("rate limited", { status: 429 })
    }

    const wrapped = router.fetch(mockFetch)
    const res = await wrapped("https://example.com/api")

    expect(res.status).toBe(429)
    expect(seenProxies).toEqual(["http://127.0.0.1:9001"])
    expect(seenProxies).not.toContain("http://203.0.113.10:8080")
  })

  test("bypasses localhost and strips hop address headers when spoofing", async () => {
    const router = new EgressRouter()
    router.upsertProxy({
      url: "socks5://127.0.0.1:1080",
      label: "warp",
      tier: "encrypted",
      provider: "warp",
      weight: 1,
      healthy: true,
    })
    router.setActive("socks5://127.0.0.1:1080", "encrypted", "warp")

    const calls: Array<{ url: string; proxy?: string; xff: string | null; ua: string | null }> = []
    const mockFetch: Fetch = async (input, init) => {
      const headers = new Headers(init?.headers)
      calls.push({
        url: String(input),
        proxy: (init as RequestInit & { proxy?: string })?.proxy,
        xff: headers.get("x-forwarded-for"),
        ua: headers.get("user-agent"),
      })
      return new Response("ok", { status: 200 })
    }

    const wrapped = router.fetch(mockFetch)
    await wrapped("http://127.0.0.1:3000/health", { headers: { "x-forwarded-for": "1.2.3.4" } })
    await wrapped("https://api.ipify.org?format=json", { headers: { "x-forwarded-for": "1.2.3.4" } })

    expect(calls[0]?.proxy).toBeUndefined()
    expect(calls[1]?.proxy).toBe("socks5://127.0.0.1:1080")
    expect(calls[1]?.xff).toBeNull()
    expect(calls[1]?.ua).toBeTruthy()
  })

  test("rotates across exits within the same tier", async () => {
    const router = new EgressRouter()
    router.configure({ strategy: "rotate", maxAttempts: 2 })
    router.upsertProxy({ url: "http://10.0.0.1:8080", label: "pub-1", tier: "public", weight: 1, healthy: true })
    router.upsertProxy({ url: "http://10.0.0.2:8080", label: "pub-2", tier: "public", weight: 1, healthy: true })
    router.setActive("http://10.0.0.1:8080", "public", null)

    const seen: string[] = []
    const wrapped = router.fetch(async (_input, init) => {
      seen.push((init as RequestInit & { proxy?: string })?.proxy ?? "direct")
      return new Response("ok", { status: 200 })
    })

    await wrapped("https://example.com/1")
    await wrapped("https://example.com/2")
    expect(seen).toEqual(["http://10.0.0.1:8080", "http://10.0.0.2:8080"])
  })

  test("isolates Tor circuits per session via IsolateSOCKSAuth credentials", async () => {
    const router = new EgressRouter()
    router.upsertProxy({
      url: "http://127.0.0.1:9118",
      label: "tor",
      tier: "encrypted",
      provider: "tor",
      weight: 1,
      healthy: true,
    })
    router.setActive("http://127.0.0.1:9118", "encrypted", "tor")

    const proxies: Array<string | undefined> = []
    const wrapped = router.fetch(async (_input, init) => {
      proxies.push((init as RequestInit & { proxy?: string })?.proxy)
      return new Response("ok", { status: 200 })
    })

    await wrapped("https://example.com/a", { headers: { "x-opencode-session": "ses_chat_1" } })
    await wrapped("https://example.com/b", { headers: { "x-opencode-session": "ses_chat_2" } })

    expect(proxies).toEqual(["http://ses_chat_1:ivy@127.0.0.1:9118", "http://ses_chat_2:ivy@127.0.0.1:9118"])
  })

  test("fails over within the same encrypted provider on 429 and never auto-switches to standby", async () => {
    const router = new EgressRouter()
    router.upsertProxy({
      url: "socks5://127.0.0.1:40000",
      label: "warp",
      tier: "encrypted",
      provider: "warp",
      weight: 1,
      healthy: true,
    })
    router.upsertProxy({
      url: "socks5://127.0.0.1:40001",
      label: "warp-2",
      tier: "encrypted",
      provider: "warp",
      weight: 1,
      healthy: true,
    })
    router.upsertProxy({
      url: "http://127.0.0.1:8123",
      label: "psiphon",
      tier: "encrypted",
      provider: "psiphon",
      weight: 1,
      healthy: true,
      standby: true,
    })
    router.setActive("socks5://127.0.0.1:40000", "encrypted", "warp")

    const tried: Array<string | undefined> = []
    const wrapped = router.fetch(async (_input, init) => {
      const proxy = (init as RequestInit & { proxy?: string })?.proxy
      tried.push(proxy)
      if (proxy === "socks5://127.0.0.1:40000") {
        return new Response("rate limited", { status: 429, headers: { "retry-after": "120" } })
      }
      return new Response("ok", { status: 200 })
    })

    const res = await wrapped("https://example.com/api")
    expect(res.status).toBe(200)
    expect(tried).toEqual(["socks5://127.0.0.1:40000", "socks5://127.0.0.1:40001"])
    expect(router.snapshot().activeProvider).toBe("warp")
    expect(router.quotaStateFor("socks5://127.0.0.1:40000")).toBe("spent")
  })
})
