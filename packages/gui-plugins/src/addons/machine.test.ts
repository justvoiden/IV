import { expect, test } from "bun:test"
import { addonsBusy, initialAddons, transitionAddons } from "./machine"

test("an action clears the last line and holds the panel", () => {
  const started = transitionAddons({ busy: undefined, note: "Exit 1.1.1.1 → 2.2.2.2", error: undefined }, {
    type: "action",
    action: "rotate",
  })

  expect(started).toEqual({ busy: "rotate", note: undefined, error: undefined })
  expect(addonsBusy(started)).toBe(true)
})

test("a landed action frees the panel and reports what it did", () => {
  const done = transitionAddons({ busy: "reset", note: undefined, error: undefined }, {
    type: "succeeded",
    note: "Counters zeroed",
  })

  expect(done).toEqual({ busy: undefined, note: "Counters zeroed", error: undefined })
  expect(addonsBusy(done)).toBe(false)
})

test("a failure replaces a success line instead of joining it", () => {
  const failed = transitionAddons({ busy: "arm", note: "Sent /goal arm.", error: undefined }, {
    type: "failed",
    message: "server unavailable",
  })

  expect(failed).toEqual({ busy: undefined, note: undefined, error: "server unavailable" })
})

test("clearing returns the panel to its opening state", () => {
  expect(transitionAddons({ busy: "arm", note: "x", error: "y" }, { type: "cleared" })).toEqual(initialAddons)
})
