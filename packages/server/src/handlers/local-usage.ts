import { UsageLocal } from "@opencode/core/usage-local"
import { Database } from "@opencode/core/database/database"
import { UnknownError } from "@opencode/protocol/errors"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"

const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

const failed = (action: string, cause: unknown) => {
  const ref = `err_${crypto.randomUUID().slice(0, 8)}`

  return Effect.logError(`failed to ${action} local usage`, { cause }).pipe(
    Effect.annotateLogs({ ref }),
    Effect.andThen(Effect.fail(new UnknownError({ message: `Failed to ${action}: ${message(cause)}`, ref }))),
  )
}

export const LocalUsageHandler = HttpApiBuilder.group(Api, "localUsage", (handlers) =>
  Effect.gen(function* () {
    const global = yield* Global.Service
    const backups = UsageLocal.backupsDirectory(global)

    return handlers
      .handle(
        "localUsage.get",
        Effect.fn("server.localUsage.get")(function* () {
          const { db } = yield* Database.Service
          const counters = yield* UsageLocal.counters(db)
          const sessionsWithUsage = yield* UsageLocal.sessionsWithUsage(db)
          const recent = yield* UsageLocal.recent(db)

          return { counters, sessionsWithUsage, backups, recent }
        }),
      )
      .handle(
        "localUsage.export",
        Effect.fn("server.localUsage.export")(function* () {
          const { db } = yield* Database.Service

          return yield* UsageLocal.snapshot(db, backups).pipe(Effect.catch((cause) => failed("snapshot", cause)))
        }),
      )
      .handle(
        "localUsage.reset",
        Effect.fn("server.localUsage.reset")(function* (ctx) {
          const { db } = yield* Database.Service

          return yield* UsageLocal.reset(db, ctx.payload.scope, backups).pipe(
            Effect.catch((cause) => failed("reset", cause)),
          )
        }),
      )
  }),
)
