export * as FreebuffProvider from "./provider.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import * as Fs from "node:fs/promises"
import { Model } from "../../../model.js"
import { Provider } from "../../../provider.js"
import { FreebuffIntegration } from "./integration.js"

export const ID = Provider.ID.freebuff
export const PACKAGE = "@opencode/freebuff-agent"

export type FreebuffModelSpec = {
  readonly id: string
  readonly name: string
  readonly context: number
  readonly output: number
  readonly vision?: boolean
}

const FALLBACK_MODELS: readonly FreebuffModelSpec[] = [
  { id: "m-61c26317cc", name: "DeepSeek V4.1 Flash Efficient", context: 128_000, output: 16_384, vision: true },
  { id: "m-096e75164d", name: "DeepSeek V4.1 Flash Fast", context: 128_000, output: 16_384, vision: true },
  { id: "m-8db1ccbba6", name: "DeepSeek V4.1 Flash", context: 128_000, output: 16_384, vision: true },
  { id: "m-9877f4d3ee", name: "Beam 1.0", context: 128_000, output: 16_384 },
  { id: "m-ddc687c50f", name: "Nemotron 3.5 Lightning", context: 128_000, output: 16_384 },
  { id: "m-52d8f320d5", name: "Flint 1.0", context: 128_000, output: 16_384 },
  { id: "m-02244092cb", name: "Glyph Cluster", context: 128_000, output: 16_384 },
  { id: "m-9a7e098cc1", name: "Solar Pro 4", context: 500_000, output: 16_384 },
  { id: "m-69307952f8", name: "Solar Mini 4", context: 500_000, output: 16_384 },
]

const LEGACY_MODEL_KEYS: Record<string, string> = {
  "deepseek/deepseek-v4-flash": "m-61c26317cc",
  "reflection/beam-free": "m-9877f4d3ee",
  "nvidia/nemotron-3.5-lightning": "m-ddc687c50f",
  "recursive/flint-v1.0:free": "m-52d8f320d5",
  "stealth/glyph-cluster": "m-02244092cb",
  "upstage/solar-pro4": "m-9a7e098cc1",
  "upstage/solar-mini4": "m-69307952f8",
}

export function resolveFreebuffModelKey(modelId: string | undefined): string | undefined {
  if (!modelId || modelId === "freebuff-cli") return undefined
  const trimmed = modelId.trim()
  if (/^m-[a-z0-9]+$/i.test(trimmed)) return trimmed
  return LEGACY_MODEL_KEYS[trimmed] ?? trimmed
}

async function readAuthToken(): Promise<string | undefined> {
  try {
    const raw = await Fs.readFile(FreebuffIntegration.credentialsPath(), "utf8")
    const parsed = JSON.parse(raw) as { authToken?: unknown; default?: { authToken?: unknown } }
    const token = typeof parsed?.authToken === "string" ? parsed.authToken : parsed?.default?.authToken
    return typeof token === "string" && token.trim().length > 0 ? token.trim() : undefined
  } catch {
    return undefined
  }
}

async function fetchLiveCatalogModels(): Promise<readonly FreebuffModelSpec[]> {
  const token = await readAuthToken()
  if (!token) return FALLBACK_MODELS
  try {
    const res = await fetch("https://www.codebuff.com/api/v1/freebuff/models", {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        "x-freebuff-catalog-protocol": "1",
        "x-freebuff-client": "cli",
      },
      signal: AbortSignal.timeout(8_000),
    })
    if (!res.ok) return FALLBACK_MODELS
    const data = (await res.json()) as {
      rows?: Array<{
        key?: unknown
        displayName?: unknown
        access?: unknown
        contextWindow?: unknown
        multimodal?: unknown
      }>
    }
    if (!Array.isArray(data?.rows)) return FALLBACK_MODELS
    const open: FreebuffModelSpec[] = []
    for (const row of data.rows) {
      if (row.access && row.access !== "open") continue
      const key = typeof row.key === "string" ? row.key.trim() : ""
      const name = typeof row.displayName === "string" ? row.displayName.trim() : ""
      if (!key || !name) continue
      const context = typeof row.contextWindow === "number" && row.contextWindow > 0 ? row.contextWindow : 128_000
      open.push({
        id: key,
        name,
        context,
        output: 16_384,
        vision: row.multimodal === true,
      })
    }
    return open.length > 0 ? open : FALLBACK_MODELS
  } catch {
    return FALLBACK_MODELS
  }
}

function toModelInfo(spec: FreebuffModelSpec): Model.Info {
  const defaults = Model.Info.default(ID, Model.ID.make(spec.id))
  return {
    ...defaults,
    modelID: Model.ID.make(spec.id),
    name: spec.name,
    limit: { context: spec.context, output: spec.output },
    capabilities: {
      tools: true,
      input: spec.vision ? ["text", "image"] : ["text"],
      output: ["text"],
    },
    cost: [],
  }
}

export const register = Effect.fn("FreebuffProvider.register")(function* (ctx: Context) {
  let models: readonly FreebuffModelSpec[] = FALLBACK_MODELS
  let usageLabel: string | undefined

  const savedUsage = yield* ctx.storage.get("freebuff-agent:usage").pipe(Effect.orElseSucceed(() => undefined))
  if (typeof savedUsage === "string" && savedUsage.trim().length > 0) {
    usageLabel = savedUsage.trim()
  }

  yield* ctx.provider.transform((editor) => {
    editor.add({
      info: {
        id: ID,
        name: usageLabel ? `Freebuff · ${usageLabel}` : "Freebuff",
        activation: "enabled",
        package: Provider.aisdk(PACKAGE),
      },
      models: models.map(toModelInfo),
    })
  })

  // Refresh with the live open model roster from the user's Freebuff CLI account in the background.
  yield* Effect.promise(fetchLiveCatalogModels).pipe(
    Effect.flatMap((live) => {
      if (live === FALLBACK_MODELS || live.length === 0) return Effect.void
      models = live
      return ctx.provider.reload()
    }),
    Effect.orElseSucceed(() => undefined),
    Effect.forkScoped({ startImmediately: true }),
  )

  return {
    updateUsage: (next: string) => {
      const clean = next.trim()
      if (!clean || clean === usageLabel) return
      usageLabel = clean
      void Effect.runPromise(
        ctx.storage.set("freebuff-agent:usage", clean).pipe(
          Effect.andThen(ctx.provider.reload()),
          Effect.orElseSucceed(() => undefined),
        ),
      )
    },
  }
})
