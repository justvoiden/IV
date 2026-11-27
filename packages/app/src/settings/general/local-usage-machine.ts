/** What the Local usage section knows while a read or an action runs. */
export type LocalUsageState = {
  /** The counters last read from this machine's database. */
  readonly info:
    | {
        readonly sessions: number
        readonly cost: number
        readonly tokens: number
        readonly sessionsWithUsage: number
        readonly backups: string
        readonly recent?: {
          readonly hourly: { readonly requests: number; readonly tokens: number; readonly cost: number }
          readonly daily: { readonly requests: number; readonly tokens: number; readonly cost: number }
          readonly models: ReadonlyArray<{
            readonly model: string
            readonly hourlyRequests: number
            readonly hourlyTokens: number
            readonly dailyRequests: number
            readonly dailyTokens: number
          }>
        }
      }
    | undefined
  /** The action in flight, or `undefined` when the section is idle. */
  readonly busy: "reading" | "exporting" | "resetting" | undefined
  /** The line a finished action leaves behind. Cleared when the next one starts. */
  readonly note: string | undefined
  /** The failure of the last read or action. Cleared when the next one starts. */
  readonly error: string | undefined
}

export const initialLocalUsage: LocalUsageState = { info: undefined, busy: undefined, note: undefined, error: undefined }

export type LocalUsageEvent =
  | { readonly type: "read" }
  | {
      readonly type: "read.succeeded"
      readonly info: NonNullable<LocalUsageState["info"]>
    }
  | { readonly type: "read.failed"; readonly message: string }
  | { readonly type: "action"; readonly action: "exporting" | "resetting" }
  | { readonly type: "action.succeeded"; readonly note: string }
  | { readonly type: "action.failed"; readonly message: string }

/**
 * One reducer for the section: a read replaces the counters, an action keeps them on screen until it lands,
 * and a failure never leaves a success line beside it (or the other way round).
 */
export function transitionLocalUsage(state: LocalUsageState, event: LocalUsageEvent): LocalUsageState {
  switch (event.type) {
    case "read":
    case "action":
      return {
        ...state,
        busy: event.type === "read" ? "reading" : event.action,
        note: undefined,
        error: undefined,
      }
    case "read.succeeded":
      return { ...state, info: event.info, busy: undefined, note: undefined, error: undefined }
    case "read.failed":
      return { ...state, busy: undefined, note: undefined, error: event.message }
    case "action.succeeded":
      return { ...state, busy: undefined, note: event.note, error: undefined }
    case "action.failed":
      return { ...state, busy: undefined, note: undefined, error: event.message }
  }
}

/** Whether the reset and export buttons are usable: one action at a time, never during the first read. */
export function localUsageBusy(state: LocalUsageState) {
  return state.busy !== undefined
}
