// What the app thinks each model's window is, and where automatic compaction fires for it.
//
// The threshold is not a constant: `SessionCompaction.ceiling` keeps 15% of the window free, with at least
// 16k, unless `compaction.buffer` asks for something else. What the window *is* comes from the catalog,
// overridable per model with `providers.<id>.models.<id>.limit` in config — and the free OpenCode DeepSeek
// and GLM models are raised to a 1M window by the opencode provider plugin, so they fire at 850k.
//
// This prints the resolved values, so raising a window is a config edit with a number to check against
// instead of a guess:
//
//   opencode debug compaction                       # every model with a known window
//   opencode debug compaction --model deepseek-v4.1-flash-free
import { EOL } from "os"
import { Effect, Option } from "effect"
import { OpenCode } from "@opencode/client"
import type { ConfigEntry } from "@opencode/client/promise"
import { Service } from "@opencode/client/effect/service"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServerConnection } from "../../../services/server-connection"
import { waitForPlugins } from "../../../services/plugin-startup"

const format = (tokens: number) =>
  !Number.isFinite(tokens) ? "never (unknown window)" : `${Math.round(tokens).toLocaleString("en-US")} tokens`

export default Runtime.handler(
  Commands.commands.debug.commands.compaction,
  Effect.fn("cli.debug.compaction")(function* (input) {
    const { endpoint } = yield* ServerConnection.resolve()
    const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
    yield* waitForPlugins(client, process.cwd())

    const location = { directory: process.cwd() }
    const [listed, entries] = yield* Effect.all([
      Effect.promise(() => client.model.list({ location })),
      Effect.promise(() => client.config.get({ location })),
    ])

    // Config entries arrive from lowest to highest priority, so the last `compaction` block wins, the same way the app folds them.
    const wanted = Option.getOrUndefined(input.model)
    const declared: Array<number | string | undefined> = entries.map((entry: ConfigEntry) =>
      entry.type === "document" ? entry.info.compaction?.buffer : undefined,
    )
    const buffer = declared.findLast((value) => value !== undefined)
    const models = listed.data
      .filter((model) => wanted === undefined || model.id === wanted)
      .toSorted((a, b) => a.providerID.localeCompare(b.providerID) || a.id.localeCompare(b.id))

    if (models.length === 0) {
      process.stdout.write(`no model matched ${wanted}${EOL}`)
      return
    }

    const out = [`buffer: ${buffer === undefined ? "default (15%, at least 16k)" : String(buffer)}`, ""]
    for (const model of models) {
      const window =
        (model.limit.input && model.limit.context
          ? Math.min(model.limit.input, model.limit.context)
          : model.limit.input || model.limit.context) || 0
      out.push(`${model.providerID}/${model.id}`)
      out.push(`  limit      context ${model.limit.context ?? "unknown"}, input ${model.limit.input ?? "—"}, output ${model.limit.output ?? "—"}`)
      out.push(`  usable     ${format(window || Number.POSITIVE_INFINITY)}`)
      // Mirrors `SessionCompaction.ceiling` in the app (Core owns that function; this package talks to a
      // running server and does not depend on Core). Keep the two in step.
      const requested = typeof buffer === "string" ? Math.round((window * Number.parseFloat(buffer)) / 100) : buffer
      // A buffer that leaves no room is ignored, as in core.
      const reserve =
        requested !== undefined && requested < window
          ? requested
          : Math.max(Math.floor(window * 0.15), window >= 32_000 ? 16_000 : 0)
      if (window <= 0) out.push(`  compacts   ${format(Number.POSITIVE_INFINITY)}`)
      else out.push(`  compacts   ${format(window - reserve)} (reserve ${reserve.toLocaleString("en-US")})`)
    }

    process.stdout.write(out.map((line) => line + EOL).join(""))
  }),
)