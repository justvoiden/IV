import { Effect } from "effect"
import type { Platform } from "./machine"

/** Auto-updater phone-home is stripped in Ivy; always reports up-to-date without network calls. */
export const make = Effect.fn("Updater.platform")(function* (_channel: string) {
  return {
    checkForUpdate: Effect.succeed(undefined),
    stageUpdate: Effect.void,
    installAndRestart: Effect.void,
  } satisfies Platform
})
