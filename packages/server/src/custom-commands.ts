import type { Database } from "@opencode/core/database/database"
import { SessionFreeLimitRepair } from "@opencode/core/session/free-limit-repair"
import { Command } from "@opencode/schema/command"
import type { Permission } from "@opencode/schema/permission"
import type { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { egressPool } from "./egress-service"

export type CustomPermissionMode = "supervised" | "edits" | "auto" | "full-access"

const PERMISSION_RULES: Record<CustomPermissionMode, Permission.Ruleset> = {
  supervised: [
    { action: "edit", resource: "*", effect: "ask" },
    { action: "shell", resource: "*", effect: "ask" },
  ],
  edits: [
    { action: "edit", resource: "*", effect: "allow" },
    { action: "shell", resource: "*", effect: "ask" },
  ],
  auto: [],
  "full-access": [{ action: "*", resource: "*", effect: "allow" }],
}

const MODE_ALIASES: Record<string, CustomPermissionMode> = {
  supervised: "supervised",
  ask: "supervised",
  edits: "edits",
  auto: "auto",
  default: "auto",
  full: "full-access",
  "full-access": "full-access",
  fullaccess: "full-access",
  yolo: "full-access",
}

const PROVIDERS = new Set(["tor", "warp", "psiphon", "lantern"] as const)
type ManagedMode = "tor" | "warp" | "psiphon" | "lantern"

const COMMAND_ALIASES: Record<string, string> = {
  connect: "connect",
  egress: "connect",
  disconnect: "disconnect",
  refresh: "refresh",
  ip: "ip",
  "renew-session": "renew-session",
  renew: "renew-session",
  rules: "rules",
  mode: "mode",
}

let rulesEnabled = false
let defaultMode: CustomPermissionMode | undefined

export function serverRulesEnabled(): boolean {
  return rulesEnabled
}

export function serverDefaultPermissions(): Permission.Ruleset | undefined {
  return defaultMode ? PERMISSION_RULES[defaultMode] : undefined
}

export const CUSTOM_COMMANDS: ReadonlyArray<Command.Info> = [
  Command.Info.make({
    name: "connect",
    description: "Connect egress proxy (tor, warp, psiphon, lantern, geonode, proxyscrape, direct, or proxy URL)",
  }),
  Command.Info.make({
    name: "disconnect",
    description: "Disconnect egress proxy and return to direct connection",
  }),
  Command.Info.make({
    name: "refresh",
    description: "Rotate/refresh the active egress exit and report the new IP",
  }),
  Command.Info.make({
    name: "ip",
    description: "Check the current egress exit IP, tier, and latency",
  }),
  Command.Info.make({
    name: "renew-session",
    description: "Revive this session (clear free-limit refusal and mint a fresh session ID)",
  }),
  Command.Info.make({
    name: "rules",
    description: "Toggle Ivy rules system prompt (on, off, or status)",
  }),
  Command.Info.make({
    name: "mode",
    description: "Set permission mode (supervised, edits, auto, full-access)",
  }),
]

export function isCustomCommand(name: string): boolean {
  return Object.hasOwn(COMMAND_ALIASES, name.trim().toLowerCase())
}

export function parseCustomCommand(text: string): { readonly name: string; readonly args: string } | undefined {
  const trimmed = text.trim()
  if (!trimmed.startsWith("/") || trimmed.includes("\n")) return undefined
  const match = /^\/([a-zA-Z0-9_-]+)(?:\s+(.*))?$/.exec(trimmed)
  if (!match) return undefined
  const canonical = COMMAND_ALIASES[match[1]!.toLowerCase()]
  if (!canonical) return undefined
  return { name: canonical, args: (match[2] ?? "").trim() }
}

export function executeCustomCommand(input: {
  readonly name: string
  readonly args: string
  readonly sessionID: Session.ID
  readonly db: Database.Interface["db"]
}): Effect.Effect<{ readonly reply: string }, Error> {
  const canonical = COMMAND_ALIASES[input.name.trim().toLowerCase()] ?? input.name
  const arg = input.args.trim()

  if (canonical === "ip") {
    return Effect.tryPromise({
      try: async () => {
        const exit = await egressPool.ip()
        const via = exit.via ? `${exit.via} (${exit.tier ?? "unknown"})` : "direct"
        return { reply: `Exit IP: ${exit.ip ?? "unavailable"} | via: ${via} | ${exit.ms} ms` }
      },
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    })
  }

  if (canonical === "disconnect") {
    return Effect.tryPromise({
      try: async () => {
        await egressPool.reset()
        const exit = await egressPool.ip()
        return { reply: `Disconnected egress. Direct IP: ${exit.ip ?? "unavailable"} (${exit.ms} ms)` }
      },
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    })
  }

  if (canonical === "refresh") {
    return Effect.tryPromise({
      try: async () => {
        const result = await egressPool.refresh()
        const status = result.changed === true ? "changed" : result.changed === false ? "unchanged" : "checked"
        return {
          reply: `Refreshed egress (${status}). IP: ${result.exit.ip ?? "unavailable"} | via: ${result.exit.via ?? "direct"} | ${result.exit.ms} ms`,
        }
      },
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    })
  }

  if (canonical === "connect") {
    return Effect.tryPromise({
      try: async () => {
        const parts = arg.split(/\s+/).filter(Boolean)
        const first = (parts[0] ?? "").toLowerCase()
        const country = parts[1] ? parts[1].toUpperCase() : undefined
        if (!first || first === "direct") {
          await egressPool.reset()
          const exit = await egressPool.ip()
          return { reply: `Direct connection active. IP: ${exit.ip ?? "unavailable"} (${exit.ms} ms)` }
        }
        if (first === "geonode" || first === "proxyscrape" || first === "public") {
          if (country) egressPool.update({ country })
          const feed = first === "public" ? "all" : first
          const state = await egressPool.loadPublicFeed(feed)
          const pubCount = state.proxies.filter((p) => p.tier === "public").length
          return { reply: `Loaded ${pubCount} reachable public proxies (${feed}${country ? `, ${country}` : ""}) into isolated public tier.` }
        }
        if (PROVIDERS.has(first as ManagedMode)) {
          await egressPool.select(first as ManagedMode, undefined, undefined, country)
          const exit = await egressPool.ip()
          const geo = exit.country ? ` [${exit.country}]` : ""
          return { reply: `Connected via ${first}${geo}. IP: ${exit.ip ?? "unavailable"} (${exit.ms} ms)` }
        }
        await egressPool.select("custom", arg)
        const exit = await egressPool.ip()
        return { reply: `Connected via custom proxy ${arg}. IP: ${exit.ip ?? "unavailable"} (${exit.ms} ms)` }
      },
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    })
  }

  if (canonical === "renew-session") {
    return SessionFreeLimitRepair.reviveSession(input.db, input.sessionID).pipe(
      Effect.map((revived) => ({
        reply: revived
          ? `Session revived: ${revived.oldID} -> ${revived.sessionID} (cleared ${revived.refusals} refusal(s), moved ${revived.messages} message(s)).`
          : `Session ${input.sessionID} not found.`,
      })),
      Effect.mapError((error) => (error instanceof Error ? error : new Error(String(error)))),
    )
  }

  if (canonical === "rules") {
    const lower = arg.toLowerCase()
    if (lower === "on" || lower === "enable" || lower === "true") rulesEnabled = true
    else if (lower === "off" || lower === "disable" || lower === "false") rulesEnabled = false
    return Effect.succeed({ reply: `Ivy rules: ${rulesEnabled ? "on" : "off"}` })
  }

  if (canonical === "mode") {
    const lower = arg.toLowerCase()
    if (!lower) return Effect.succeed({ reply: `Permission mode: ${defaultMode ?? "auto"}` })
    const next = MODE_ALIASES[lower]
    if (!next) {
      return Effect.fail(new Error(`Unknown mode "${arg}". Use: supervised, edits, auto, or full-access.`))
    }
    defaultMode = next
    return Effect.succeed({ reply: `Permission mode set to: ${next}` })
  }

  return Effect.fail(new Error(`Unknown custom command: ${input.name}`))
}
