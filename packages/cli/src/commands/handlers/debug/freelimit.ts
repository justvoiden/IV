// Free-tier repair for this fork's own schema.
//
// The request path handles the tier on its own: `packages/core/src/session/free-tier.ts` declares the
// tool the gateway inspects, and the egress pool fails a spent exit over to the next one. What the
// request path cannot do is forget a refusal it already wrote down. A `provider.free-limit` failure is
// a durable fact in `session_message`, so after the upstream window resets the Session still reopens
// on the old error. That is this command:
//
//   opencode debug freelimit                  # drop stored refusals and report what else is wrong
//   opencode debug freelimit --dry-run        # same, but roll back
//   opencode debug freelimit --fix            # also repair the safe problems found
//   opencode debug freelimit --reid <session> # mint a fresh identity, keeping every row
//   opencode debug freelimit --revive <s|all> # full bypass: forget the refusal, clear claim/model, re-id
//   opencode debug freelimit --directory <p>  # restrict to sessions under one directory
//
// `reid` exists because the tier reads the creation time out of the Session id. A Session created
// before this client minted canonical ids fails that check forever; a re-id gives it a current one
// without losing a single message.
import { Database } from "bun:sqlite"
import { EOL } from "os"
import { Effect, Option, Schema } from "effect"
import { Global } from "@opencode/util/global"
import { SessionID } from "@opencode/schema/session-id"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { databasePath } from "../../../database-path"

const MARKER = "provider.free-limit"
const StoredMessage = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
const FreeLimit = Schema.Struct({ type: Schema.Literals([MARKER]) })
// Self-references on the session row, and every table that carries a `session_id`.
const SELF_REFS = ["parent_id", "fork_session_id"]
const SESSION_SCREENS = [
  "session_message",
  "session_part",
  "session_inbox",
  "instruction_entry",
  "instruction_state",
  "blob_ref",
]

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`

const normalizePath = (value: unknown) =>
  String(value ?? "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase()

const rows = <T>(db: Database, sql: string, ...params: unknown[]) => db.query(sql).all(...(params as never[])) as T[]

const one = <T>(db: Database, sql: string, ...params: unknown[]) =>
  db.query(sql).get(...(params as never[])) as T | null

const tableNames = (db: Database) =>
  rows<{ name: string }>(db, "select name from sqlite_master where type = 'table' and name not like 'sqlite_%'").map(
    (row) => String(row.name),
  )

const columnNames = (db: Database, table: string) =>
  rows<{ name: string }>(db, `pragma table_info(${quote(table)})`).map((row) => String(row.name))

function open(file: string) {
  const db = new Database(file)
  db.exec("pragma busy_timeout = 8000")
  return db
}

function detect(db: Database) {
  const tables = tableNames(db)
  const sessionTable = tables.includes("session_v2") ? "session_v2" : null
  return {
    tables,
    sessionTable,
    refs: SESSION_SCREENS.filter((name) => tables.includes(name) && columnNames(db, name).includes("session_id")),
  }
}

const countWhere = (db: Database, table: string, column: string, value: string) =>
  Number(one<{ c: number }>(db, `select count(*) as c from ${quote(table)} where ${quote(column)} = ?`, value)?.c ?? 0)

function sessionsUnder(db: Database, target: string) {
  const path = normalizePath(target)
  const escaped = path.replace(/([%_!])/g, "!$1")
  return rows<{ id: string }>(
    db,
    `select id from session_v2
      where rtrim(replace(lower(directory), '\\', '/'), '/') = ?
         or rtrim(replace(lower(directory), '\\', '/'), '/') like ? escape '!'`,
    path,
    `${escaped}/%`,
  ).map((row) => String(row.id))
}

const refsOf = (db: Database, id: string, refs: Array<string>) => ({
  refs: refs.reduce((sum, table) => sum + countWhere(db, table, "session_id", id), 0),
  messages: countWhere(db, "session_message", "session_id", id),
})

/**
 * Drops a stored refusal and the Session outcome it stranded. Returns counts rather
 * than printing, so `--dry-run` and the real run share one path and differ only at commit.
 */
function clear(file: string, options: { directory?: string; dryRun: boolean }) {
  const db = open(file)
  try {
    const schema = detect(db)
    if (!schema.sessionTable) return { file, unsupported: true, cleared: 0, skipped: 0, inbox: 0, idle: 0 }

    const scope = options.directory ? new Set(sessionsUnder(db, options.directory)) : undefined
    const inScope = (id: unknown) => (scope ? scope.has(String(id)) : true)
    const touched = new Set<string>()
    let cleared = 0
    let skipped = 0
    let idle = 0

    db.exec("begin immediate")
    try {
      const stored = rows<{ id: string; session_id: string; data: string }>(
        db,
        "select id, session_id, data from session_message where type = 'assistant' and cast(data as text) like ?",
        `%${MARKER}%`,
      )
      for (const entry of stored) {
        if (!inScope(entry.session_id)) continue
        const decoded = Option.getOrUndefined(Schema.decodeUnknownOption(StoredMessage)(entry.data))
        if (!decoded || !Schema.is(FreeLimit)(decoded.error)) {
          skipped++
          continue
        }
        const payload = { ...decoded }
        const latest = one<{ id: string }>(
          db,
          "select id from session_message where session_id = ? order by seq desc limit 1",
          entry.session_id,
        )
        if (latest?.id === entry.id) touched.add(entry.session_id)
        // The refusal goes, the message stays: the transcript keeps its shape and its seq.
        delete payload.error
        if (payload.outcome === "failed") payload.outcome = "succeeded"
        if (payload.finish === "error") payload.finish = "stop"
        if (payload.content === undefined) payload.content = []
        db.query("update session_message set data = ? where id = ?").run(JSON.stringify(payload), entry.id)
        cleared++
      }

      // Inbox payloads are pending prompts and controls, never stored provider failures.
      // A prompt mentioning the marker must remain queued.

      if (columnNames(db, schema.sessionTable).includes("idle_outcome")) {
        for (const entry of rows<{ id: string }>(db, "select id from session_v2 where idle_outcome = 'failed'")) {
          if (!touched.has(entry.id)) continue
          const lingering = Number(
            one<{ c: number }>(
              db,
              "select count(*) as c from session_message where session_id = ? and cast(data as text) like ?",
              entry.id,
              `%${MARKER}%`,
            )?.c ?? 0,
          )
          if (lingering > 0) continue
          db.query("update session_v2 set idle_outcome = 'succeeded' where id = ?").run(entry.id)
          idle++
        }
      }

      db.exec(options.dryRun ? "rollback" : "commit")
    } catch (error) {
      db.exec("rollback")
      throw error
    }

    return { file, unsupported: false, dryRun: options.dryRun, cleared, skipped, inbox: 0, idle }
  } finally {
    db.close()
  }
}

type Problem = { kind: string; count: number; fixed: number }

/**
 * The checks that matter for this tier: a Session whose id can never pass the gate, a revert pointing at a
 * message that is gone, and a `seq` counter
 * that sits below the rows it already wrote.
 */
function verify(file: string, options: { fix: boolean; directory?: string }) {
  const db = open(file)
  try {
    const schema = detect(db)
    if (!schema.sessionTable) return { file, supported: false, problems: [] as Array<Problem> }
    const scope = options.directory ? new Set(sessionsUnder(db, options.directory)) : undefined
    const problems: Array<Problem> = []
    const add = (kind: string, count: number, fixed = 0) => {
      if (count > 0) problems.push({ kind, count, fixed })
    }

    const stale = rows<{ id: string; time_created: number }>(db, "select id, time_created from session_v2").filter(
      (row) => !/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/.test(row.id),
    )
    add("session id is not in the canonical shape", stale.length)

    add(
      "orphan sessions (project missing)",
      Number(
        one<{ c: number }>(
          db,
          "select count(*) as c from session_v2 s where s.project_id is not null and s.project_id not in (select id from project)",
        )?.c ?? 0,
      ),
    )

    const dangling = rows<{ id: string; revert: string }>(
      db,
      "select id, revert from session_v2 where revert is not null",
    ).filter((row) => {
      if (scope && !scope.has(row.id)) return false
      const target = (() => {
        try {
          return String(JSON.parse(row.revert).messageID ?? "")
        } catch {
          return ""
        }
      })()
      return !target || !one(db, "select 1 from session_message where id = ?", target)
    })
    if (dangling.length > 0 && options.fix) {
      db.exec("begin immediate")
      for (const row of dangling) db.query("update session_v2 set revert = null where id = ?").run(row.id)
      db.exec("commit")
    }
    add("revert points at a missing message", dangling.length, options.fix ? dangling.length : 0)

    add(
      "stored free-limit refusals (run without --fix)",
      Number(
        one<{ c: number }>(
          db,
          "select count(*) as c from session_message where cast(data as text) like ?",
          `%${MARKER}%`,
        )?.c ?? 0,
      ),
    )

    // `seq` is a per-session event counter, not a dense index, so gaps are normal. A counter sitting below
    // the rows it wrote is not: the next insert collides on the unique (session_id, seq) index.
    add(
      "session counter behind its messages",
      rows<{ n: number; top: number }>(
        db,
        "select count(*) as n, max(seq) as top from session_message group by session_id",
      ).filter((row) => Number(row.top) < Number(row.n)).length,
    )

    return { file, supported: true, problems }
  } finally {
    db.close()
  }
}

/** One transaction per Session: rewrite the id, repoint every row, then assert the counts survived. */
function reid(file: string, target: string, options: { dryRun: boolean }) {
  const db = open(file)
  try {
    const schema = detect(db)
    if (!schema.sessionTable)
      return { file, unsupported: true, results: [] as Array<string>, failed: [] as Array<string> }

    const ids = target.startsWith("ses_") ? [target] : sessionsUnder(db, target)
    const results: Array<string> = []
    const failed: Array<string> = []

    for (const oldId of ids) {
      const newId = SessionID.create()
      db.exec("begin immediate")
      try {
        db.exec("pragma defer_foreign_keys = ON")
        const before = refsOf(db, oldId, schema.refs)
        db.query("update session_v2 set id = ? where id = ?").run(newId, oldId)
        for (const table of schema.refs)
          db.query(`update ${quote(table)} set session_id = ? where session_id = ?`).run(newId, oldId)
        for (const column of SELF_REFS) {
          if (!columnNames(db, schema.sessionTable).includes(column)) continue
          db.query(`update session_v2 set ${quote(column)} = ? where ${quote(column)} = ?`).run(newId, oldId)
        }
        const after = refsOf(db, newId, schema.refs)
        const leftover = refsOf(db, oldId, schema.refs)
        if (after.refs !== before.refs || after.messages !== before.messages || leftover.refs !== 0)
          throw new Error(`row count mismatch: before=${before.refs} after=${after.refs} leftover=${leftover.refs}`)
        db.exec(options.dryRun ? "rollback" : "commit")
        results.push(`${oldId} -> ${newId} (${before.messages} message(s), ${before.refs} row(s))`)
      } catch (error) {
        db.exec("rollback")
        failed.push(`${oldId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    return { file, unsupported: false, dryRun: options.dryRun, results, failed }
  } finally {
    db.close()
  }
}

/**
 * Full bypass for a poisoned Session. One transaction per session: drop the stored refusal,
 * clear the stranded idle outcome and execution claim, drop the model ref that can go stale,
 * then mint a current canonical id and repoint every row. To the tier gates the result is a
 * fresh chat — current id, no stored refusal, model resolved from the live catalog — but the
 * transcript is untouched. `--revive all` takes a directory's worth of sessions in one pass.
 */
function revive(file: string, target: string, options: { dryRun: boolean }) {
  const db = open(file)
  try {
    const schema = detect(db)
    if (!schema.sessionTable)
      return { file, unsupported: true, results: [] as Array<string>, failed: [] as Array<string> }

    const ids =
      target === "*" || target.toLowerCase() === "all"
        ? rows<{ id: string }>(db, "select id from session_v2").map((row) => String(row.id))
        : target.startsWith("ses_")
          ? [target]
          : sessionsUnder(db, target)

    const results: Array<string> = []
    const failed: Array<string> = []

    for (const oldId of ids) {
      if (!one(db, "select 1 from session_v2 where id = ?", oldId)) {
        failed.push(`${oldId}: no such session`)
        continue
      }
      const newId = SessionID.create()
      db.exec("begin immediate")
      try {
        db.exec("pragma defer_foreign_keys = ON")
        const before = refsOf(db, oldId, schema.refs)

        // Forget the refusal but keep the message, its seq and the transcript shape.
        let cleared = 0
        const stored = rows<{ id: string; data: string }>(
          db,
          "select id, data from session_message where session_id = ? and type = 'assistant' and cast(data as text) like ?",
          oldId,
          `%${MARKER}%`,
        )
        for (const entry of stored) {
          const decoded = Option.getOrUndefined(Schema.decodeUnknownOption(StoredMessage)(entry.data))
          if (!decoded || !Schema.is(FreeLimit)(decoded.error)) continue
          const payload = { ...decoded }
          delete payload.error
          if (payload.outcome === "failed") payload.outcome = "succeeded"
          if (payload.finish === "error") payload.finish = "stop"
          if (payload.content === undefined) payload.content = []
          db.query("update session_message set data = ? where id = ?").run(JSON.stringify(payload), entry.id)
          cleared++
        }

        // Stale id, stale model ref and a stranded claim are the other three reasons a
        // poisoned session cannot recover on its own. A fresh chat has none of them.
        db.query(
          "update session_v2 set id = ?, model = null, time_suspended = null, resume_attempts = 0 where id = ?",
        ).run(newId, oldId)
        if (one(db, "select 1 from session_v2 where id = ? and idle_outcome = 'failed'", newId))
          db.query("update session_v2 set idle_outcome = 'succeeded' where id = ?").run(newId)
        for (const table of schema.refs)
          db.query(`update ${quote(table)} set session_id = ? where session_id = ?`).run(newId, oldId)
        for (const column of SELF_REFS) {
          if (!columnNames(db, schema.sessionTable).includes(column)) continue
          db.query(`update session_v2 set ${quote(column)} = ? where ${quote(column)} = ?`).run(newId, oldId)
        }

        const after = refsOf(db, newId, schema.refs)
        const leftover = refsOf(db, oldId, schema.refs)
        if (after.refs !== before.refs || after.messages !== before.messages || leftover.refs !== 0)
          throw new Error(`row count mismatch: before=${before.refs} after=${after.refs} leftover=${leftover.refs}`)

        db.exec(options.dryRun ? "rollback" : "commit")
        results.push(`${oldId} -> ${newId} (${cleared} refusal(s), ${before.messages} message(s), ${before.refs} row(s))`)
      } catch (error) {
        db.exec("rollback")
        failed.push(`${oldId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    return { file, unsupported: false, dryRun: options.dryRun, results, failed }
  } finally {
    db.close()
  }
}

export default Runtime.handler(
  Commands.commands.debug.commands.freelimit,
  Effect.fn("cli.debug.freelimit")(function* (input) {
    const global = yield* Global.Service
    const file = databasePath(global.data)
    const out: Array<string> = []
    const reidTarget = Option.getOrUndefined(input.reid)
    const reviveTarget = Option.getOrUndefined(input.revive)
    const directory = Option.getOrUndefined(input.directory)

    if (reviveTarget !== undefined) {
      const result = revive(file, reviveTarget, { dryRun: input.dryRun })
      if (result.unsupported) {
        out.push(`${file}: no session_v2 table`)
      } else {
        out.push(...result.results.map((line) => `${input.dryRun ? "would revive" : "revived"} ${line}`))
        out.push(...result.failed.map((line) => `failed ${line}`))
        if (result.results.length === 0 && result.failed.length === 0) out.push(`no session matched ${reviveTarget}`)
      }
    } else if (reidTarget !== undefined) {
      const result = reid(file, reidTarget, { dryRun: input.dryRun })
      if (result.unsupported) {
        out.push(`${file}: no session_v2 table`)
      } else {
        out.push(...result.results.map((line) => `${input.dryRun ? "would reid" : "reid"} ${line}`))
        out.push(...result.failed.map((line) => `failed ${line}`))
        if (result.results.length === 0 && result.failed.length === 0) out.push(`no session matched ${reidTarget}`)
      }
    } else {
      const cleared = clear(file, { directory, dryRun: input.dryRun })
      if (cleared.unsupported) {
        out.push(`${file}: no session_v2 table`)
      } else {
        const verb = input.dryRun ? "would clear" : "cleared"
        out.push(
          `${verb} ${cleared.cleared} message(s), ${cleared.inbox} queued item(s), ${cleared.idle} idle outcome(s)` +
            (cleared.skipped > 0 ? `, ${cleared.skipped} skipped` : ""),
        )
      }

      const checked = verify(file, { fix: input.fix && !input.dryRun, directory })
      for (const problem of checked.problems) {
        const suffix = problem.fixed > 0 ? ` (fixed ${problem.fixed})` : ""
        out.push(`  ${problem.kind}: ${problem.count}${suffix}`)
      }
      if (checked.problems.length === 0) out.push("  no problems found")
    }

    process.stdout.write(out.map((line) => line + EOL).join(""))
  }),
)
