import { define } from "@opencode/plugin/effect/plugin"
import { Effect, Option, Stream } from "effect"
import { Environment } from "../../../environment/index.js"
import type { PluginInternal } from "../../internal.js"
import { QoderAISDK } from "./aisdk.js"
import { QoderCliRunner } from "./cli-runner.js"
import { QoderIntegration } from "./integration.js"
import { QoderProvider } from "./provider.js"
import { QoderSessionHooks } from "./session.js"

export const ID = "opencode.provider.qoder-agent"

export const QoderAgentPlugin = define({
  id: ID,
  effect: Effect.fn("QoderAgent.Plugin")(function* (ctx) {
    const environment = yield* Effect.serviceOption(Environment.Service)
    const remote = Option.isSome(environment) && !environment.value.local
    if (remote) return

    const manager = new QoderCliRunner.Manager(ctx.location.directory, ctx.storage)
    yield* Effect.addFinalizer(() => Effect.sync(() => manager.disposeAll()))

    yield* ctx.event
      .subscribe({
        types: ["session.deleted", "session.revert.staged", "session.revert.committed"],
      })
      .pipe(
        Stream.runForEach((event) =>
          Effect.promise(() => manager.resetSession(event.data.sessionID)),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )

    const providerHandle = yield* QoderProvider.register(ctx)
    manager.setCreditsListener(providerHandle.addCredits)
    yield* QoderIntegration.register(ctx)
    yield* QoderAISDK.register(ctx, manager)
    yield* QoderSessionHooks.register(ctx)
  }),
} satisfies PluginInternal.InternalPlugin)
