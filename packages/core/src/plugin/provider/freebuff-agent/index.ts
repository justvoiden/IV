import { define } from "@opencode/plugin/effect/plugin"
import { Effect, Option, Stream } from "effect"
import { Environment } from "../../../environment/index.js"
import type { PluginInternal } from "../../internal.js"
import { FreebuffAISDK } from "./aisdk.js"
import { FreebuffIntegration } from "./integration.js"
import { FreebuffProvider } from "./provider.js"
import { FreebuffPtySessions } from "./pty-sessions.js"
import { FreebuffSessionHooks } from "./session.js"

export const ID = "opencode.provider.freebuff-agent"

export const FreebuffAgentPlugin = define({
  id: ID,
  effect: Effect.fn("FreebuffAgent.Plugin")(function* (ctx) {
    const environment = yield* Effect.serviceOption(Environment.Service)
    const remote = Option.isSome(environment) && !environment.value.local
    if (remote) return

    const manager = new FreebuffPtySessions.Manager(ctx.location.directory, ctx.storage)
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

    const providerHandle = yield* FreebuffProvider.register(ctx)
    manager.setUsageListener(providerHandle.updateUsage)
    yield* FreebuffIntegration.register(ctx)
    yield* FreebuffAISDK.register(ctx, manager)
    yield* FreebuffSessionHooks.register(ctx)
  }),
} satisfies PluginInternal.InternalPlugin)
