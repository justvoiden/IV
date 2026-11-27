export type EgressOperation = "probe" | "refresh" | "connect" | "configure" | "disconnect" | "reset"
export type EgressNotice = "changed" | "unchanged" | "checked" | "unavailable"

export type EgressState =
  | { readonly type: "unknown" }
  | {
      readonly type: "working"
      readonly attempt: string
      readonly operation: EgressOperation
      readonly previous?: EgressAddress
    }
  | { readonly type: "ready"; readonly address?: EgressAddress; readonly notice?: EgressNotice }
  | { readonly type: "error"; readonly message: string; readonly previous?: EgressAddress }

export interface EgressAddress {
  readonly ip: string | null
  readonly country: string | null
  readonly via: string | null
  readonly tier: "encrypted" | "public" | "custom" | null
  readonly quotaState: "ok" | "cooling" | "spent"
  readonly ms: number
}

export type EgressEvent =
  | { readonly type: "started"; readonly attempt: string; readonly operation: EgressOperation; readonly supersede?: boolean }
  | {
      readonly type: "settled"
      readonly attempt: string
      readonly address?: EgressAddress
      readonly notice?: EgressNotice
    }
  | { readonly type: "failed"; readonly attempt: string; readonly message: string }

export const visibleAddress = (state: EgressState): EgressAddress | undefined =>
  state.type === "ready" ? state.address : "previous" in state ? state.previous : undefined

export const busy = (state: EgressState) => state.type === "working"
export const errorMessage = (state: EgressState) => (state.type === "error" ? state.message : undefined)
export const notice = (state: EgressState) => (state.type === "ready" ? state.notice : undefined)

export function transition(state: EgressState, event: EgressEvent): EgressState {
  if (event.type === "started") {
    if (busy(state) && !event.supersede) return state
    return { type: "working", attempt: event.attempt, operation: event.operation, previous: visibleAddress(state) }
  }
  if (state.type !== "working" || state.attempt !== event.attempt) return state
  if (event.type === "failed") return { type: "error", message: event.message, previous: state.previous }
  return { type: "ready", address: event.address?.ip ? event.address : state.previous, notice: event.notice }
}
