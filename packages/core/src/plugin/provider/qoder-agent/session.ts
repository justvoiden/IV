export * as QoderSessionHooks from "./session.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { QoderProvider } from "./provider.js"

export const SESSION_HEADER = "x-qoder-opencode-session-id"
export const REQUEST_KIND_HEADER = "x-qoder-opencode-request-kind"

export const register = Effect.fn("QoderSessionHooks.register")(function* (ctx: Context) {
  yield* ctx.session.hook(
    "model.request",
    (event) =>
      Effect.sync(() => {
        event.headers[SESSION_HEADER] = event.sessionID
        event.headers[REQUEST_KIND_HEADER] = event.kind
      }),
    { providerID: QoderProvider.ID },
  )
  yield* ctx.session.hook(
    "retry",
    (event) =>
      Effect.sync(() => {
        event.decision = { retry: false }
      }),
    { providerID: QoderProvider.ID },
  )
})
