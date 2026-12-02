export * as FreebuffAISDK from "./aisdk.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { FreebuffAgentLanguageModel } from "./language-model.js"
import { FreebuffProvider } from "./provider.js"
import type { FreebuffPtySessions } from "./pty-sessions.js"

export const register = Effect.fn("FreebuffAISDK.register")(function* (
  ctx: Context,
  manager: FreebuffPtySessions.Manager,
) {
  const dependencies: FreebuffAgentLanguageModel.Dependencies = {
    run: (request, signal) => manager.run(request, signal),
  }

  yield* ctx.aisdk.hook(
    "sdk",
    (evt) =>
      Effect.sync(() => {
        if (evt.package !== FreebuffProvider.PACKAGE) return
        evt.sdk = {
          languageModel: (modelID: string) => new FreebuffAgentLanguageModel.Model(modelID, dependencies),
        }
      }),
    { providerID: FreebuffProvider.ID },
  )
})
