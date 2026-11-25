import { describe, expect, test } from "bun:test"
import { SessionID } from "@opencode/schema/session-id"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "../src/database/database"
import { SessionFreeLimitRepair } from "../src/session/free-limit-repair"

describe("SessionFreeLimitRepair.reviveSession", () => {
  test("revives a session, preserves messages/seq, and keeps publicID across repeated revives", async () => {
    const prog = Effect.gen(function* () {
      const { db } = yield* Database.Service
      const projectID = "prj_test"
      const sessionID = SessionID.create()
      const now = Date.now()
      yield* db.run(
        sql`insert into project (id, worktree, sandboxes, time_created, time_updated)
            values (${projectID}, '/tmp', '[]', ${now}, ${now})`,
      )
      yield* db.run(
        sql`insert into session_v2 (id, project_id, slug, directory, title, version, agent, time_created, time_updated)
            values (${sessionID}, ${projectID}, 'test-slug', '/tmp', 'Test', '2.4.1', 'build', ${now}, ${now})`,
      )
      yield* db.run(
        sql`insert into session_message (id, session_id, seq, type, data, time_created, time_updated)
            values ('msg_1', ${sessionID}, 1, 'user', ${JSON.stringify({ text: "hello" })}, ${now}, ${now})`,
      )
      yield* db.run(
        sql`insert into session_message (id, session_id, seq, type, data, time_created, time_updated)
            values ('msg_2', ${sessionID}, 2, 'assistant', ${JSON.stringify({
              error: { type: "provider.free-limit", message: "limit" },
              outcome: "failed",
            })}, ${now}, ${now})`,
      )

      const first = yield* SessionFreeLimitRepair.reviveSession(db, sessionID)
      const seqRow = yield* db.get<{ seq: number }>(
        sql`select seq from event_sequence where aggregate_id = ${first!.sessionID}`,
      )
      const byPublic = yield* db.get<{ id: string; public_id: string }>(
        sql`select id, public_id from session_v2 where id = ${sessionID} or public_id = ${sessionID}`,
      )
      const second = yield* SessionFreeLimitRepair.reviveSession(db, first!.sessionID)
      return { sessionID, first, seqRow, byPublic, second }
    }).pipe(Effect.provide(Database.layer({ path: ":memory:" })))

    const { sessionID, first, seqRow, byPublic, second } = await Effect.runPromise(prog)
    expect(first).not.toBeNull()
    expect(first!.oldID).toBe(sessionID)
    expect(first!.publicID).toBe(sessionID)
    expect(first!.refusals).toBe(1)
    expect(first!.messages).toBe(2)
    expect(seqRow?.seq).toBeGreaterThanOrEqual(2)
    expect(byPublic?.id).toBe(first!.sessionID)
    expect(byPublic?.public_id).toBe(sessionID)
    expect(second).not.toBeNull()
    expect(second!.oldID).toBe(first!.sessionID)
    expect(second!.publicID).toBe(sessionID)
    expect(second!.messages).toBe(2)
  })
})
