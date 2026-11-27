/** One card action in flight, the line the last one left, and the failure of the last one. */
export type AddonsState = {
  /** The action in flight, by its i18n key suffix (`arm`, `rotate`, `reset`), or `undefined` when idle. */
  readonly busy: string | undefined
  /** The line a finished action leaves behind. Cleared when the next one starts. */
  readonly note: string | undefined
  /** The failure of the last action. Cleared when the next one starts. */
  readonly error: string | undefined
}

export const initialAddons: AddonsState = { busy: undefined, note: undefined, error: undefined }

export type AddonsEvent =
  | { readonly type: "action"; readonly action: string }
  | { readonly type: "succeeded"; readonly note: string }
  | { readonly type: "failed"; readonly message: string }
  | { readonly type: "cleared" }

/**
 * Every card shares one slot: an action clears the last line and holds the buttons until it lands, and a failure
 * never leaves a success line beside it.
 */
export function transitionAddons(state: AddonsState, event: AddonsEvent): AddonsState {
  switch (event.type) {
    case "action":
      return { busy: event.action, note: undefined, error: undefined }
    case "succeeded":
      return { busy: undefined, note: event.note, error: undefined }
    case "failed":
      return { busy: undefined, note: undefined, error: event.message }
    case "cleared":
      return initialAddons
  }
}

/** Whether any card action may start: one at a time, across the panel. */
export function addonsBusy(state: AddonsState) {
  return state.busy !== undefined
}
