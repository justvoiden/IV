import { Schema } from "effect"
import { HttpApiEndpoint, OpenApi } from "effect/http-api"
import { InvalidRequestError } from "../errors.js"

const EXPERIMENTAL = "Experimental: may change without compatibility guarantees."

const annotations = (identifier: string, summary: string, description: string) =>
  OpenApi.annotations({
    identifier: `experimental.egress.${identifier}`,
    summary,
    description: `${description} ${EXPERIMENTAL}`,
    transform: (operation) => ({ ...operation, tags: ["experimental"] }),
  })

export const EgressProvider = Schema.Literals(["tor", "warp", "psiphon", "lantern", "i2p", "vpngate", "ipv6", "custom"])
export type EgressProvider = typeof EgressProvider.Type

export const EgressTier = Schema.Literals(["encrypted", "public", "custom"])
export type EgressTier = typeof EgressTier.Type

export const EgressPublicFeed = Schema.Literals(["geonode", "proxyscrape", "all"])
export type EgressPublicFeed = typeof EgressPublicFeed.Type

export const EgressStrategy = Schema.Literals(["sticky", "rotate", "random"])
export type EgressStrategy = typeof EgressStrategy.Type

export const EgressProxyInfo = Schema.Struct({
  url: Schema.String,
  label: Schema.String,
  tier: EgressTier,
  provider: Schema.optionalKey(EgressProvider),
  weight: Schema.Number,
  healthy: Schema.Boolean,
}).annotate({ identifier: "Egress.Proxy" })
export type EgressProxyInfo = typeof EgressProxyInfo.Type

export const EgressQuotaState = Schema.Literals(["ok", "cooling", "spent"])
export type EgressQuotaState = typeof EgressQuotaState.Type

export const EgressProxyStats = Schema.Struct({
  label: Schema.String,
  attempts: Schema.Number,
  failures: Schema.Number,
  quotaState: EgressQuotaState,
  quotaUntil: Schema.NullOr(Schema.Number),
}).annotate({ identifier: "Egress.ProxyStats" })
export type EgressProxyStats = typeof EgressProxyStats.Type

export const EgressSpoofState = Schema.Struct({
  enabled: Schema.Boolean,
  userAgent: Schema.NullOr(Schema.String),
  userAgents: Schema.Array(Schema.String),
  acceptLanguage: Schema.String,
}).annotate({ identifier: "Egress.SpoofState" })
export type EgressSpoofState = typeof EgressSpoofState.Type

export const EgressFailoverEvent = Schema.Struct({
  from: Schema.String,
  to: Schema.NullOr(Schema.String),
  status: Schema.Number,
  at: Schema.Number,
}).annotate({ identifier: "Egress.FailoverEvent" })
export type EgressFailoverEvent = typeof EgressFailoverEvent.Type

export const EgressState = Schema.Struct({
  enabled: Schema.Boolean,
  active: Schema.NullOr(Schema.String),
  activeTier: Schema.NullOr(EgressTier),
  activeProvider: Schema.NullOr(EgressProvider),
  standbyProvider: Schema.NullOr(EgressProvider),
  standbyReady: Schema.Boolean,
  warpPoolSize: Schema.Number,
  autoRotate429: Schema.Boolean,
  lastFailover: Schema.NullOr(EgressFailoverEvent),
  country: Schema.NullOr(Schema.String),
  strategy: EgressStrategy,
  torBridges: Schema.Boolean,
  proxies: Schema.Array(EgressProxyInfo),
  spoof: EgressSpoofState,
  stickyTTL: Schema.Number,
  maxAttempts: Schema.Number,
  stats: Schema.Struct({
    attempts: Schema.Number,
    failures: Schema.Number,
    failovers: Schema.Number,
    proxies: Schema.Array(EgressProxyStats),
  }),
}).annotate({ identifier: "Egress.State" })
export type EgressState = typeof EgressState.Type

export const EgressUpdatePayload = Schema.Struct({
  strategy: Schema.optional(EgressStrategy),
  stickyTTL: Schema.optional(Schema.Number),
  maxAttempts: Schema.optional(Schema.Number),
  torBridges: Schema.optional(Schema.Boolean),
  country: Schema.optional(Schema.NullOr(Schema.String)),
  standbyProvider: Schema.optional(Schema.NullOr(EgressProvider)),
  warpPoolSize: Schema.optional(Schema.Number),
  autoRotate429: Schema.optional(Schema.Boolean),
  spoof: Schema.optional(
    Schema.Struct({
      enabled: Schema.optional(Schema.Boolean),
      userAgent: Schema.optional(Schema.NullOr(Schema.String)),
      acceptLanguage: Schema.optional(Schema.String),
      userAgents: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
}).annotate({ identifier: "Egress.UpdatePayload" })
export type EgressUpdatePayload = typeof EgressUpdatePayload.Type

export const EgressExit = Schema.Struct({
  ip: Schema.NullOr(Schema.String),
  country: Schema.NullOr(Schema.String),
  via: Schema.NullOr(Schema.String),
  tier: Schema.NullOr(EgressTier),
  quotaState: EgressQuotaState,
  ms: Schema.Number,
}).annotate({ identifier: "Egress.Exit" })
export type EgressExit = typeof EgressExit.Type

export const EgressSupportCheck = Schema.Struct({
  platform: Schema.String,
  supported: Schema.Boolean,
  ipv6Enabled: Schema.Boolean,
  ipv6Addresses: Schema.Array(Schema.String),
  disabledAdapters: Schema.Array(Schema.String),
  enableCommand: Schema.NullOr(Schema.String),
  vpnDetected: Schema.Boolean,
  vpnAdapters: Schema.Array(Schema.String),
  exitIp: Schema.NullOr(Schema.String),
  exitIsp: Schema.NullOr(Schema.String),
  exitAsn: Schema.NullOr(Schema.String),
  exitIsHosting: Schema.Boolean,
  exitIsProxy: Schema.Boolean,
  reasons: Schema.Array(Schema.String),
}).annotate({ identifier: "Egress.SupportCheck" })
export type EgressSupportCheck = typeof EgressSupportCheck.Type

export const EgressEndpoints = [
  HttpApiEndpoint.post("egress.select", "/api/experimental/egress/select", {
    payload: Schema.Struct({
      mode: EgressProvider,
      url: Schema.optional(Schema.String),
      bridges: Schema.optional(Schema.Boolean),
      country: Schema.optional(Schema.NullOr(Schema.String)),
      standby: Schema.optional(Schema.NullOr(EgressProvider)),
    }),
    success: EgressState,
    error: InvalidRequestError,
  }).annotateMerge(
    annotations(
      "select",
      "Select Tor, WARP (usque), Psiphon, Lantern, I2P, VPNGate, or a custom proxy",
      "Start the portable userspace daemon on a free local port when needed and route outbound requests through it.",
    ),
  ),
  HttpApiEndpoint.post("egress.refresh", "/api/experimental/egress/refresh", {
    success: Schema.Struct({
      state: EgressState,
      exit: EgressExit,
      changed: Schema.NullOr(Schema.Boolean),
    }),
    error: InvalidRequestError,
  }).annotateMerge(
    annotations(
      "refresh",
      "Refresh the active egress exit address",
      "Signal Tor NEWNYM or restart the active userspace tunnel on a fresh port, then probe the exit.",
    ),
  ),
  HttpApiEndpoint.get("egress.get", "/api/experimental/egress", {
    success: EgressState,
  }).annotateMerge(
    annotations("get", "Get egress pool state", "Return the active egress tier, exits, and per-exit counters."),
  ),
  HttpApiEndpoint.post("egress.reset", "/api/experimental/egress/reset", {
    success: EgressState,
  }).annotateMerge(
    annotations("reset", "Reset egress pool and stop managed daemons", "Stop all spawned proxy daemons and clear pool state."),
  ),
  HttpApiEndpoint.patch("egress.update", "/api/experimental/egress", {
    payload: EgressUpdatePayload,
    success: EgressState,
    error: InvalidRequestError,
  }).annotateMerge(
    annotations("update", "Update egress pool settings", "Change selection strategy, sticky TTL, attempt limit, or Tor bridge fallback."),
  ),
  HttpApiEndpoint.post("egress.proxy", "/api/experimental/egress/proxy", {
    payload: Schema.Struct({
      url: Schema.String,
    }),
    success: EgressState,
    error: InvalidRequestError,
  }).annotateMerge(
    annotations("proxy", "Add a custom proxy to the custom tier", "Add one user-supplied proxy endpoint to the custom tier."),
  ),
  HttpApiEndpoint.delete("egress.disconnect", "/api/experimental/egress/proxy", {
    payload: Schema.Struct({
      url: Schema.String,
    }),
    success: EgressState,
    error: InvalidRequestError,
  }).annotateMerge(
    annotations("disconnect", "Remove an exit from the pool", "Remove an exit by URL or label and stop its managed daemon if owned."),
  ),
  HttpApiEndpoint.post("egress.publicFeed", "/api/experimental/egress/public-feed", {
    payload: Schema.Struct({
      feed: Schema.optional(EgressPublicFeed),
      limit: Schema.optional(Schema.Number),
    }),
    success: EgressState,
    error: InvalidRequestError,
  }).annotateMerge(
    annotations(
      "publicFeed",
      "Load Geonode / ProxyScrape public proxies into the public tier",
      "Fetch and health-probe public proxies into the isolated public tier (never mixed into encrypted tunnel failover).",
    ),
  ),
  HttpApiEndpoint.get("egress.ip", "/api/experimental/egress/ip", {
    success: EgressExit,
  }).annotateMerge(
    annotations("ip", "Probe current exit IP address", "Send a probe through the active exit and return the observed IP and latency."),
  ),
  HttpApiEndpoint.get("egress.support", "/api/experimental/egress/support", {
    success: EgressSupportCheck,
  }).annotateMerge(
    annotations("support", "Run device IPv6 and VPN support check", "Inspect adapter IPv6 bindings, global IPv6 prefix availability, and whether outbound traffic exits through a VPN/datacenter ASN."),
  ),
  HttpApiEndpoint.post("egress.enableIpv6", "/api/experimental/egress/enable-ipv6", {
    payload: Schema.Struct({
      adapter: Schema.optional(Schema.String),
    }),
    success: EgressSupportCheck,
    error: InvalidRequestError,
  }).annotateMerge(
    annotations("enableIpv6", "Enable IPv6 on a disabled Windows network adapter", "Invoke elevated PowerShell Enable-NetAdapterBinding for ms_tcpip6 and re-run the support check."),
  ),
] as const
