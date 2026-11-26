import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const authorization = `Basic ${btoa("opencode:secret")}`

const server = Effect.fnUntraced(function* (root: string) {
  const data = path.join(root, "data")
  const handler = yield* ServerFetch.make(
    {
      app: { version: "test-version" },
      password: "secret",
      database: { path: path.join(root, "opencode.db") },
      config: { project: false, directory: path.join(root, "config") },
      models: { fetch: false },
      fs: { filewatcher: false },
    },
    {
      overrides: [
        Global.node.replace(Global.layerWith({ data, config: path.join(root, "config"), log: path.join(root, "log") })),
      ],
    },
  )

  const call = (route: string, init: RequestInit = {}) =>
    Effect.promise(() =>
      handler(new Request(`http://opencode.local/api/experimental/localUsage${route}`, {
        ...init,
        headers: { authorization, "content-type": "application/json", ...init.headers },
      })),
    )

  return { data, call }
})

// The three routes that read and clear this machine's own usage record, end to end: schema encode, handler,
// database, snapshot on disk. A password-protected server, because these routes go through the same auth as
// every other one.
it.live("reads, snapshots and resets the local usage record", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-local-usage-")))
    const api = yield* server(root.path)

    const unauthorized = yield* api.call("/local", { headers: { authorization: "" } })
    expect(unauthorized.status).toBe(401)

    const read = yield* api.call("/local")
    expect(read.status).toBe(200)
    expect(yield* Effect.promise(() => read.json())).toMatchObject({
      counters: { sessions: 0, cost: 0, tokensInput: 0 },
      sessionsWithUsage: 0,
      backups: path.join(api.data, "session-backups"),
    })

    const exported = yield* api.call("/export", { method: "POST" })
    expect(exported.status).toBe(200)
    const snapshot = (yield* Effect.promise(() => exported.json())) as { path: string; bytes: number }
    expect(snapshot.path.startsWith(path.join(api.data, "session-backups"))).toBe(true)
    expect((yield* Effect.promise(() => fs.stat(snapshot.path))).size).toBe(snapshot.bytes)

    const reset = yield* api.call("/reset", { method: "POST", body: JSON.stringify({ scope: "counters" }) })
    expect(reset.status).toBe(200)
    expect(yield* Effect.promise(() => reset.json())).toMatchObject({
      scope: "counters",
      cleared: [],
      countersUpdated: 0,
      before: { sessions: 0 },
      after: { sessions: 0 },
    })
  }),
)
