export * as SessionFreeLimitRepair from "./free-limit-repair.js"

import type { Session } from "@opencode/schema/session"
import { SessionID } from "@opencode/schema/session-id"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../database/database.js"

type Db = Database.Interface["db"]
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0]

const parse = (text: string): Record<string, unknown> | null => {
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return null
  }
}

const MARKER = "provider.free-limit"
const SELF_REFS = ["parent_id", "fork_session_id"]
const SESSION_SCREENS = [
  "session_message",
  "session_part",
  "session_inbox",
  "instruction_entry",
  "instruction_state",
  "blob_ref",
  "schedule",
  "job",
]

const tableExists = (tx: Tx, table: string) =>
  tx
    .get<{ n: number }>(sql`select count(*) as n from sqlite_master where type = 'table' and name = ${table}`)
    .pipe(Effect.map((row) => Number(row?.n ?? 0) > 0))

const countRefs = (tx: Tx, table: string, id: Session.ID) =>
  tx
    .get<{ c: number }>(sql`select count(*) as c from ${sql.identifier(table)} where session_id = ${id}`)
    .pipe(Effect.map((row) => Number(row?.c ?? 0)))

export interface Revived {
  oldID: Session.ID
  sessionID: Session.ID
  publicID: string
  refusals: number
  messages: number
  refs: number
}

export interface SessionHealth {
  poisoned: boolean
  staleModel: boolean
  claimed: boolean
}

/** Read the three conditions recovery can repair without mutating anything. */
export const health = (db: Db, sessionID: Session.ID) =>
  Effect.gen(function* () {
    const row = yield* db.get<{ id: Session.ID; model: string | null; suspended: number | null }>(
      sql`select id, model, time_suspended as suspended from session_v2
          where id = ${sessionID} or public_id = ${sessionID}`,
    )
    if (!row) return null
    const markers = yield* db.get<{ free: number; route: number }>(
      sql`select
            sum(case when cast(data as text) like ${`%${MARKER}%`} then 1 else 0 end) as free,
            sum(case when cast(data as text) like '%provider.no-route%' then 1 else 0 end) as route
          from session_message
          where session_id = ${row.id} and type = 'assistant'`,
    )
    return {
      poisoned: Number(markers?.free ?? 0) > 0,
      staleModel: Number(markers?.route ?? 0) > 0,
      claimed: row.suspended !== null,
    } satisfies SessionHealth
  })

/** Revive one poisoned Session. Preserves every row; returns null when the id is gone. */
export const reviveSession = (db: Db, sessionID: Session.ID) =>
  db.transaction((tx: Tx) =>
    Effect.gen(function* () {
      yield* tx.run(sql.raw(`PRAGMA defer_foreign_keys = ON`)).pipe(Effect.catch(() => Effect.void))
      const before = yield* tx.get<{ id: Session.ID; public_id: string | null; model: string | null }>(
        sql`select id, public_id, model from session_v2 where id = ${sessionID} or public_id = ${sessionID}`,
      )
      if (!before) return null
      const oldID = before.id
      const publicID = String(before.public_id ?? oldID)

      const screens: Array<string> = []
      for (const table of SESSION_SCREENS) if (yield* tableExists(tx, table)) screens.push(table)

      let beforeRefs = 0
      for (const table of screens) beforeRefs += yield* countRefs(tx, table, oldID)
      const messages = yield* countRefs(tx, "session_message", oldID)
      const stale = yield* tx.get<{ n: number }>(
        sql`select count(*) as n from session_message
            where session_id = ${oldID} and type = 'assistant'
              and cast(data as text) like '%provider.no-route%'`,
      )
      const clearModel = Number(stale?.n ?? 0) > 0

      let refusals = 0
      const stored = yield* tx.all<{ id: string; data: string }>(
        sql`select id, data from session_message
            where session_id = ${oldID} and type = 'assistant'
              and cast(data as text) like ${`%${MARKER}%`}`,
      )
      for (const entry of stored) {
        const decoded = parse(entry.data)
        if (!decoded) continue
        const data = { ...decoded }
        const error = data.error as { type?: string } | undefined
        if (error?.type !== MARKER) continue
        delete data.error
        if (data.outcome === "failed") data.outcome = "succeeded"
        if (data.finish === "error") data.finish = "stop"
        if (data.content === undefined) data.content = []
        yield* tx.run(sql`update session_message set data = ${JSON.stringify(data)} where id = ${entry.id}`)
        refusals++
      }

      const newID = SessionID.create()
      yield* tx.run(
        sql`update session_v2
            set id = ${newID}, public_id = ${publicID},
                model = ${clearModel ? null : before.model ?? null},
                time_suspended = null, resume_attempts = 0
            where id = ${oldID}`,
      )
      const stranded = yield* tx.get<{ one: number }>(
        sql`select 1 as one from session_v2 where id = ${newID} and idle_outcome = 'failed'`,
      )
      if (stranded)
        yield* tx.run(sql`update session_v2 set idle_outcome = 'succeeded' where id = ${newID}`)

      for (const table of screens)
        yield* tx.run(sql`update ${sql.identifier(table)} set session_id = ${newID} where session_id = ${oldID}`)
      if (screens.includes("job"))
        yield* tx.run(sql`update job set child_session_id = ${newID} where child_session_id = ${oldID}`)

      const topMessage = yield* tx.get<{ top: number | null }>(
        sql`select max(seq) as top from session_message where session_id = ${newID}`,
      )
      const topInbox = screens.includes("session_inbox")
        ? yield* tx.get<{ top: number | null }>(
            sql`select max(enqueued_seq) as top from session_inbox where session_id = ${newID}`,
          )
        : undefined
      const reserved = Math.max(Number(topMessage?.top ?? -1), Number(topInbox?.top ?? -1))
      yield* tx.run(sql`
        insert into event_sequence (aggregate_id, seq)
        values (${newID}, ${reserved})
        on conflict (aggregate_id) do update set seq = max(event_sequence.seq, excluded.seq)
      `)

      const selfColumns = yield* tx.all<{ name: string }>(sql`pragma table_info(session_v2)`)
      for (const column of SELF_REFS) {
        if (!selfColumns.some((item) => item.name === column)) continue
        yield* tx.run(
          sql`update session_v2 set ${sql.identifier(column)} = ${newID} where ${sql.identifier(column)} = ${oldID}`,
        )
      }

      let afterRefs = 0
      for (const table of screens) afterRefs += yield* countRefs(tx, table, newID)
      const leftover = yield* countRefs(tx, "session_message", oldID)
      if (afterRefs !== beforeRefs || leftover !== 0)
        return yield* Effect.fail(
          new Error(`revive row mismatch: before=${beforeRefs} after=${afterRefs} leftover=${leftover}`),
        )

      return { oldID, sessionID: newID, publicID, refusals, messages, refs: beforeRefs } satisfies Revived
    }),
  )
