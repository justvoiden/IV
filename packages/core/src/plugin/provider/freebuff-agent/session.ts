export * as FreebuffSessionHooks from "./session.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { FreebuffProvider } from "./provider.js"

export const SESSION_HEADER = "x-freebuff-opencode-session-id"
export const REQUEST_KIND_HEADER = "x-freebuff-opencode-request-kind"

export const register = Effect.fn("FreebuffSessionHooks.register")(function* (ctx: Context) {
  yield* ctx.session.hook(
    "model.request",
    (event) =>
      Effect.sync(() => {
        event.headers[SESSION_HEADER] = event.sessionID
        event.headers[REQUEST_KIND_HEADER] = event.kind
      }),
    { providerID: FreebuffProvider.ID },
  )
  // Freebuff CLI handles its own retries internally; replaying the whole turn in OpenCode would duplicate prompts.
  yield* ctx.session.hook(
    "retry",
    (event) =>
      Effect.sync(() => {
        event.decision = { retry: false }
      }),
    { providerID: FreebuffProvider.ID },
  )
})
