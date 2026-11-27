import { describe, expect, test } from "bun:test"
import { busy, errorMessage, notice, transition, visibleAddress, type EgressState } from "./machine"

describe("egress state machine", () => {
  test("tracks working -> ready -> error with previous address preserved", () => {
    let state: EgressState = { type: "unknown" }
    state = transition(state, { type: "started", attempt: "a1", operation: "connect" })
    expect(busy(state)).toBe(true)

    state = transition(state, {
      type: "settled",
      attempt: "a1",
      address: { ip: "198.51.100.1", country: "DE", via: "tor", tier: "encrypted", quotaState: "ok", ms: 120 },
      notice: "changed",
    })
    expect(busy(state)).toBe(false)
    expect(notice(state)).toBe("changed")
    expect(visibleAddress(state)?.ip).toBe("198.51.100.1")

    state = transition(state, { type: "started", attempt: "a2", operation: "refresh" })
    state = transition(state, { type: "failed", attempt: "a2", message: "timeout" })
    expect(errorMessage(state)).toBe("timeout")
    expect(visibleAddress(state)?.ip).toBe("198.51.100.1")
  })

  test("superseding an in-flight attempt ignores stale settled/failed events", () => {
    let state: EgressState = { type: "unknown" }
    state = transition(state, { type: "started", attempt: "tor-1", operation: "connect" })
    state = transition(state, { type: "started", attempt: "warp-2", operation: "connect", supersede: true })
    expect(state.type).toBe("working")
    if (state.type === "working") expect(state.attempt).toBe("warp-2")

    // Stale Tor failure must not clobber active WARP attempt
    state = transition(state, { type: "failed", attempt: "tor-1", message: "Tor connection cancelled." })
    expect(busy(state)).toBe(true)

    state = transition(state, {
      type: "settled",
      attempt: "warp-2",
      address: { ip: "104.28.227.139", country: "US", via: "warp", tier: "encrypted", quotaState: "ok", ms: 40 },
    })
    expect(busy(state)).toBe(false)
    expect(visibleAddress(state)?.ip).toBe("104.28.227.139")
  })
})
