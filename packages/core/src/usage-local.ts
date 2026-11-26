export * as UsageLocal from "./usage-local.js"

import { UsageLocal as UsageLocalSchema } from "@opencode/schema/usage-local"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import { mkdir, stat } from "node:fs/promises"
import { join } from "node:path"
import { Database } from "./database/database.js"

// Local usage, read and cleared on this machine's own database.
//
// Nothing here opens a socket, calls an account endpoint or changes a provider-side allowance. It is
// one SQLite file: the per-session counters the session list and cost readouts show, plus the rows a
// deeper scope drops.
//
// Scopes
//   counters  zero the per-session cost and token columns. Sessions, messages and credentials stay.
//   history   counters plus every session, message, part, permission and project row.
//   all       history plus the event log, key/value state and credentials, the closest thing to a
//             fresh install.
//
// Guarantees: one transaction, so a locked database or an unexpected foreign key leaves the file as it
// was; only tables that exist are touched, so schema drift from another version is a skip; a WAL
// checkpoint after the commit makes the result the on-disk state; the result reports the rows and
// counters the reset actually changed.

const COUNTER_RESET = sql.raw(
  `UPDATE session_v2
      SET cost = 0,
          tokens_input = 0,
          tokens_output = 0,
          tokens_reasoning = 0,
          tokens_cache_read = 0,
          tokens_cache_write = 0
    WHERE cost != 0
       OR tokens_input != 0
       OR tokens_output != 0
       OR tokens_reasoning != 0
       OR tokens_cache_read != 0
       OR tokens_cache_write != 0`,
)

// Child before parent, so a delete never depends on cascade order. Every session-scoped table already
// carries ON DELETE CASCADE, which makes this ordering a belt rather than the braces.
const HISTORY_TABLES = [
  "schedule",
  "blob_ref",
  "blob",
  "instruction_entry",
  "instruction_state",
  "session_part",
  "session_message",
  "session_inbox",
  "session_v2",
  "permission",
  "project_directory",
  "worktree",
  "project",
] as const

// `event` goes with `event_sequence` through its own cascade.
const ALL_EXTRA_TABLES = ["event_sequence", "kv", "credential"] as const

const ZERO: UsageLocalSchema.Counters = {
  sessions: 0,
  cost: 0,
  tokensInput: 0,
  tokensOutput: 0,
  tokensReasoning: 0,
  tokensCacheRead: 0,
  tokensCacheWrite: 0,
}

const num = (value: unknown) => {
  const parsed = typeof value === "number" ? value : Number(value ?? 0)
  return Number.isFinite(parsed) ? parsed : 0
}

export function backupsDirectory(global: { data: string }) {
  return join(global.data, "session-backups")
}

/** What the database records as spent, summed over every session. */
export function counters(db: Database.Interface["db"]) {
  return db
    .get(
      sql.raw(
        `SELECT COUNT(*) AS sessions,
                COALESCE(SUM(cost), 0) AS cost,
                COALESCE(SUM(tokens_input), 0) AS tokens_input,
                COALESCE(SUM(tokens_output), 0) AS tokens_output,
                COALESCE(SUM(tokens_reasoning), 0) AS tokens_reasoning,
                COALESCE(SUM(tokens_cache_read), 0) AS tokens_cache_read,
                COALESCE(SUM(tokens_cache_write), 0) AS tokens_cache_write
           FROM session_v2`,
      ),
    )
    .pipe(
      Effect.map((row): UsageLocalSchema.Counters => {
        const value = (row ?? {}) as Record<string, unknown>
        return {
          sessions: num(value.sessions),
          cost: num(value.cost),
          tokensInput: num(value.tokens_input),
          tokensOutput: num(value.tokens_output),
          tokensReasoning: num(value.tokens_reasoning),
          tokensCacheRead: num(value.tokens_cache_read),
          tokensCacheWrite: num(value.tokens_cache_write),
        }
      }),
      Effect.catch(() => Effect.succeed(ZERO)),
    )
}

/** Rolling 1h / 24h request, token, and cost totals plus top per-model breakdown from assistant messages. */
export function recent(db: Database.Interface["db"]) {
  const now = Date.now()
  const hourCutoff = now - 3_600_000
  const dayCutoff = now - 86_400_000
  const empty: UsageLocalSchema.Recent = {
    hourly: { requests: 0, tokens: 0, cost: 0 },
    daily: { requests: 0, tokens: 0, cost: 0 },
    models: [],
  }
  return db
    .all(
      sql.raw(
        `SELECT time_created,
                COALESCE(json_extract(data, '$.model.id'), json_extract(data, '$.modelID'), 'unknown') AS model,
                COALESCE(json_extract(data, '$.cost'), 0) AS cost,
                COALESCE(json_extract(data, '$.tokens.input'), 0)
                  + COALESCE(json_extract(data, '$.tokens.output'), 0)
                  + COALESCE(json_extract(data, '$.tokens.reasoning'), 0)
                  + COALESCE(json_extract(data, '$.tokens.cache.read'), 0)
                  + COALESCE(json_extract(data, '$.tokens.cache.write'), 0) AS tokens
           FROM session_message
          WHERE type = 'assistant'
            AND time_created >= ${dayCutoff}`,
      ),
    )
    .pipe(
      Effect.map((rows): UsageLocalSchema.Recent => {
        let hourlyRequests = 0
        let hourlyTokens = 0
        let hourlyCost = 0
        let dailyRequests = 0
        let dailyTokens = 0
        let dailyCost = 0
        const byModel = new Map<
          string,
          { hourlyRequests: number; hourlyTokens: number; dailyRequests: number; dailyTokens: number }
        >()
        for (const raw of rows as Array<Record<string, unknown>>) {
          const ts = num(raw.time_created)
          const model = typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : "unknown"
          const tokens = num(raw.tokens)
          const cost = num(raw.cost)
          dailyRequests++
          dailyTokens += tokens
          dailyCost += cost
          const entry = byModel.get(model) ?? { hourlyRequests: 0, hourlyTokens: 0, dailyRequests: 0, dailyTokens: 0 }
          entry.dailyRequests++
          entry.dailyTokens += tokens
          if (ts >= hourCutoff) {
            hourlyRequests++
            hourlyTokens += tokens
            hourlyCost += cost
            entry.hourlyRequests++
            entry.hourlyTokens += tokens
          }
          byModel.set(model, entry)
        }
        const models = [...byModel.entries()]
          .map(([model, v]) => ({ model, ...v }))
          .sort((a, b) => b.dailyTokens - a.dailyTokens || b.dailyRequests - a.dailyRequests)
          .slice(0, 8)
        return {
          hourly: { requests: hourlyRequests, tokens: hourlyTokens, cost: hourlyCost },
          daily: { requests: dailyRequests, tokens: dailyTokens, cost: dailyCost },
          models,
        }
      }),
      Effect.catch(() => Effect.succeed(empty)),
    )
}

/** Sessions whose counters are non-zero, the number a `counters` reset changes. */
export function sessionsWithUsage(db: Database.Interface["db"]) {
  return db
    .get(
      sql.raw(
        `SELECT COUNT(*) AS n FROM session_v2
          WHERE cost != 0
             OR tokens_input != 0
             OR tokens_output != 0
             OR tokens_reasoning != 0
             OR tokens_cache_read != 0
             OR tokens_cache_write != 0`,
      ),
    )
    .pipe(
      Effect.map((row) => num((row as Record<string, unknown> | undefined)?.n)),
      Effect.catch(() => Effect.succeed(0)),
    )
}

function tableRows(db: Database.Interface["db"], table: string) {
  return db.get(sql.raw(`SELECT COUNT(*) AS n FROM ${table}`)).pipe(
    Effect.map((row) => num((row as Record<string, unknown> | undefined)?.n)),
    Effect.catch(() => Effect.succeed(0)),
  )
}

function existingTables(db: Database.Interface["db"]) {
  return db.all(sql.raw(`SELECT name FROM sqlite_master WHERE type = 'table'`)).pipe(
    Effect.map((rows) => new Set((rows as { name?: string }[]).flatMap((row) => (row.name ? [row.name] : [])))),
    Effect.catch(() => Effect.succeed(new Set<string>())),
  )
}

/**
 * A self-contained copy of the database, written to `directory`. `VACUUM INTO` takes no parameters, so
 * the path is inlined with SQLite's own literal escaping; the directory is server-chosen.
 */
export function snapshot(db: Database.Interface["db"], directory: string) {
  return Effect.gen(function* () {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-")
    const path = join(directory, `sessions-${stamp}.db`)
    yield* Effect.tryPromise({
      try: () => mkdir(directory, { recursive: true }),
      catch: (cause) => new Error(`cannot create backup directory: ${message(cause)}`),
    })
    yield* db
      .run(sql.raw(`VACUUM INTO '${path.replace(/'/g, "''")}'`))
      .pipe(Effect.mapError((cause) => new Error(`snapshot failed: ${message(cause)}`)))
    const bytes = yield* Effect.tryPromise({ try: () => stat(path), catch: () => undefined }).pipe(
      Effect.map((info) => info?.size ?? 0),
    )
    return { path, bytes }
  })
}

function message(cause: unknown) {
  if (cause instanceof Error) return cause.message
  return String(cause)
}

/** Zero the counters, or drop the rows a deeper scope names. All of it, or none of it. */
export function reset(db: Database.Interface["db"], scope: UsageLocalSchema.Scope, directory: string) {
  return Effect.gen(function* () {
    const tables = yield* existingTables(db)
    const targets: string[] = []
    if (scope !== "counters") for (const table of HISTORY_TABLES) if (tables.has(table)) targets.push(table)
    if (scope === "all") for (const table of ALL_EXTRA_TABLES) if (tables.has(table)) targets.push(table)

    const before = yield* counters(db)
    const countersUpdated = yield* sessionsWithUsage(db)
    const cleared: UsageLocalSchema.Cleared[] = []
    for (const table of targets) cleared.push({ table, rows: yield* tableRows(db, table) })

    const taken = scope === "counters" ? undefined : yield* snapshot(db, directory)

    yield* db.transaction((tx) =>
      Effect.gen(function* () {
        if (tables.has("session_v2")) yield* tx.run(COUNTER_RESET)
        for (const table of targets) yield* tx.run(sql.raw(`DELETE FROM ${table}`))
      }),
    )

    // The sidecar keeps SQLite in WAL mode; checkpointing makes the committed state the on-disk state
    // even if the process dies straight afterwards.
    yield* db.run(sql.raw(`PRAGMA wal_checkpoint(TRUNCATE)`)).pipe(Effect.catch(() => Effect.void))

    const after = yield* counters(db)
    return { scope, cleared, countersUpdated, before, after, snapshot: taken }
  })
}
