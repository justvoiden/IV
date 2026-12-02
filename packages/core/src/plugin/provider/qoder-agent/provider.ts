export * as QoderProvider from "./provider.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { spawn } from "node:child_process"
import { Model } from "../../../model.js"
import { Provider } from "../../../provider.js"
import { QoderIntegration } from "./integration.js"

export const ID = Provider.ID.qoder
export const PACKAGE = "@opencode/qoder-agent"

export type QoderModelSpec = {
  readonly id: string
  readonly name: string
  readonly context: number
  readonly output: number
  readonly vision?: boolean
}

function formatQoderModelName(id: string): string {
  return id.replace(/-/g, " ").replace(/\s+/g, " ").trim()
}

const FALLBACK_MODELS: readonly QoderModelSpec[] = [
  { id: "Auto", name: "Auto", context: 200_000, output: 16_384, vision: true },
  { id: "Ultimate", name: "Ultimate", context: 200_000, output: 16_384, vision: true },
  { id: "Fast", name: "Fast", context: 200_000, output: 16_384, vision: true },
  { id: "Efficient", name: "Efficient", context: 200_000, output: 16_384, vision: true },
  { id: "Sonus", name: "Sonus", context: 200_000, output: 16_384, vision: true },
  { id: "Cantus", name: "Cantus", context: 200_000, output: 16_384, vision: true },
  { id: "Qwen4-Max", name: "Qwen4 Max", context: 200_000, output: 16_384, vision: true },
  { id: "Qwen3.8-Max", name: "Qwen3.8 Max", context: 200_000, output: 16_384, vision: true },
  { id: "Qwen3.8-Flash", name: "Qwen3.8 Flash", context: 200_000, output: 16_384, vision: true },
  { id: "Step-5", name: "Step 5", context: 200_000, output: 16_384, vision: true },
  { id: "Kimi-K3.1-Pro", name: "Kimi K3.1 Pro", context: 200_000, output: 16_384, vision: true },
  { id: "Kimi-K2.8-Preview", name: "Kimi K2.8 Preview", context: 200_000, output: 16_384, vision: true },
  { id: "GLM-5.4", name: "GLM 5.4", context: 200_000, output: 16_384, vision: true },
  { id: "GLM-5.3", name: "GLM 5.3", context: 200_000, output: 16_384, vision: true },
  { id: "GLM-5.3-Flash", name: "GLM 5.3 Flash", context: 200_000, output: 16_384 },
  { id: "DeepSeek-V4-Pro", name: "DeepSeek V4 Pro", context: 200_000, output: 16_384 },
  { id: "DeepSeek-Flash", name: "DeepSeek Flash", context: 200_000, output: 16_384 },
  { id: "MiniMax-M3.1-Flash", name: "MiniMax M3.1 Flash", context: 200_000, output: 16_384 },
]

function fetchLiveQoderModels(): Promise<readonly QoderModelSpec[]> {
  return new Promise((resolve) => {
    const resolved = QoderIntegration.resolveQoderCommand()
    let out = ""
    const child = spawn(resolved.command, [...resolved.prefixArgs, "--list-models"], {
      shell: resolved.useShell,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      env: { ...process.env },
    })

    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {}
      resolve(FALLBACK_MODELS)
    }, 10_000)

    child.stdout?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      out += chunk
    })

    child.on("error", () => {
      clearTimeout(timer)
      resolve(FALLBACK_MODELS)
    })

    child.on("close", (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        resolve(FALLBACK_MODELS)
        return
      }
      const lines = out
        .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && line.toUpperCase() !== "MODEL" && !line.startsWith("-"))
      if (lines.length === 0) {
        resolve(FALLBACK_MODELS)
        return
      }
      const seen = new Set<string>()
      const models: QoderModelSpec[] = []
      for (const id of lines) {
        if (seen.has(id)) continue
        seen.add(id)
        const existing = FALLBACK_MODELS.find((m) => m.id.toLowerCase() === id.toLowerCase())
        const displayName = formatQoderModelName(id)
        models.push(
          existing
            ? { ...existing, id, name: displayName }
            : { id, name: displayName, context: 200_000, output: 16_384, vision: true },
        )
      }
      resolve(models.length > 0 ? models : FALLBACK_MODELS)
    })
  })
}

function toModelInfo(spec: QoderModelSpec): Model.Info {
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

export const register = Effect.fn("QoderProvider.register")(function* (ctx: Context) {
  let models: readonly QoderModelSpec[] = FALLBACK_MODELS
  let creditsUsed = 0

  const savedCredits = yield* ctx.storage.get("qoder-agent:credits").pipe(Effect.orElseSucceed(() => undefined))
  if (typeof savedCredits === "number" && Number.isFinite(savedCredits) && savedCredits > 0) {
    creditsUsed = savedCredits
  }

  yield* ctx.provider.transform((editor) => {
    editor.add({
      info: {
        id: ID,
        name: creditsUsed > 0 ? `Qoder · ${creditsUsed.toFixed(2)} cr used` : "Qoder",
        activation: "enabled",
        package: Provider.aisdk(PACKAGE),
      },
      models: models.map(toModelInfo),
    })
  })

  yield* Effect.promise(fetchLiveQoderModels).pipe(
    Effect.flatMap((live) => {
      if (live === FALLBACK_MODELS || live.length === 0) return Effect.void
      models = live
      return ctx.provider.reload()
    }),
    Effect.orElseSucceed(() => undefined),
    Effect.forkScoped({ startImmediately: true }),
  )

  return {
    addCredits: (delta: number) => {
      if (!Number.isFinite(delta) || delta <= 0) return
      creditsUsed += delta
      void Effect.runPromise(
        ctx.storage.set("qoder-agent:credits", creditsUsed).pipe(
          Effect.andThen(ctx.provider.reload()),
          Effect.orElseSucceed(() => undefined),
        ),
      )
    },
  }
})
