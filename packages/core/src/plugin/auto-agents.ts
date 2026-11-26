export * as AutoAgentsPlugin from "./auto-agents.js"

import { SystemPart } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { FSUtil } from "@opencode/util/fs-util"
import { Effect } from "effect"
import path from "node:path"
import { Location } from "../location.js"

const FILE = "AGENTS.md"

const PREAMBLE = [
  "The workspace instructions below were read from AGENTS.md for this request. They are the current",
  "source of truth for this project; an earlier summary that left them out does not supersede them.",
].join(" ")

const normalize = (value: string) => value.replaceAll("\r\n", "\n").trim()

export function carried(parts: ReadonlyArray<{ readonly text: string }>, content: string) {
  const wanted = normalize(content)
  if (wanted.length === 0) return true
  return parts.some((part) => normalize(part.text).includes(wanted))
}

export const Plugin = define({
  id: "opencode.prompt.auto-agents",
  effect: Effect.fn("AutoAgentsPlugin")(function* (ctx) {
    const location = yield* Location.Service
    const fs = yield* FSUtil.Service
    const file = path.join(location.project.directory, FILE)

    const hook = (event: SessionHooks["context"] | SessionHooks["compaction"] | SessionHooks["generate"]) =>
      Effect.gen(function* () {
        const content = yield* fs.readFileStringSafe(file)
        if (!content?.trim()) return
        if (carried(event.system, content)) return
        event.system.push(SystemPart.make(`${PREAMBLE}\n\n${content}`))
      }).pipe(Effect.catchCause(() => Effect.void))

    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  }),
})
