export * as QoderAISDK from "./aisdk.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import type { QoderCliRunner } from "./cli-runner.js"
import { QoderAgentLanguageModel } from "./language-model.js"
import { QoderProvider } from "./provider.js"

export const register = Effect.fn("QoderAISDK.register")(function* (
  ctx: Context,
  manager: QoderCliRunner.Manager,
) {
  const dependencies: QoderAgentLanguageModel.Dependencies = {
    run: (request, signal) => manager.run(request, signal),
  }

  yield* ctx.aisdk.hook(
    "sdk",
    (evt) =>
      Effect.sync(() => {
        if (evt.package !== QoderProvider.PACKAGE) return
        evt.sdk = {
          languageModel: (modelID: string) => new QoderAgentLanguageModel.Model(modelID, dependencies),
        }
      }),
    { providerID: QoderProvider.ID },
  )
})
