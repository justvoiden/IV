export * as UsageLocal from "./usage-local.js"

import { Schema } from "effect"

const Count = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

/** What this machine's own database records as spent, summed over every session. */
export interface Counters extends Schema.Schema.Type<typeof Counters> {}
export const Counters = Schema.Struct({
  sessions: Count,
  /** US dollars, as the session rows record them. */
  cost: Count,
  tokensInput: Count,
  tokensOutput: Count,
  tokensReasoning: Count,
  tokensCacheRead: Count,
  tokensCacheWrite: Count,
}).annotate({ identifier: "UsageLocal.Counters" })

/** What one reset clears. `counters` keeps the sessions, `history` drops them, `all` is a fresh install. */
export type Scope = Schema.Schema.Type<typeof Scope>
export const Scope = Schema.Literals(["counters", "history", "all"]).annotate({ identifier: "UsageLocal.Scope" })

export interface WindowStats extends Schema.Schema.Type<typeof WindowStats> {}
export const WindowStats = Schema.Struct({
  requests: Count,
  tokens: Count,
  cost: Count,
}).annotate({ identifier: "UsageLocal.WindowStats" })

export interface ModelWindow extends Schema.Schema.Type<typeof ModelWindow> {}
export const ModelWindow = Schema.Struct({
  model: Schema.String,
  hourlyRequests: Count,
  hourlyTokens: Count,
  dailyRequests: Count,
  dailyTokens: Count,
}).annotate({ identifier: "UsageLocal.ModelWindow" })

export interface Recent extends Schema.Schema.Type<typeof Recent> {}
export const Recent = Schema.Struct({
  hourly: WindowStats,
  daily: WindowStats,
  models: Schema.Array(ModelWindow),
}).annotate({ identifier: "UsageLocal.Recent" })

/** The counters as they read right now, and where a destructive scope writes its snapshot. */
export interface Info extends Schema.Schema.Type<typeof Info> {}
export const Info = Schema.Struct({
  counters: Counters,
  /** Sessions whose counters are non-zero, the number a `counters` reset changes. */
  sessionsWithUsage: Count,
  /** Where a snapshot before a destructive scope is written. */
  backups: Schema.String,
  /** Rolling 1h / 24h request and token totals plus top per-model breakdown. */
  recent: Schema.optional(Recent),
}).annotate({ identifier: "UsageLocal.Info" })

/** A self-contained copy of the database, readable without the WAL. */
export interface Snapshot extends Schema.Schema.Type<typeof Snapshot> {}
export const Snapshot = Schema.Struct({
  path: Schema.String,
  bytes: Count,
}).annotate({ identifier: "UsageLocal.Snapshot" })

/** How many rows one table gave up, so a reset reports what it actually changed. */
export interface Cleared extends Schema.Schema.Type<typeof Cleared> {}
export const Cleared = Schema.Struct({
  table: Schema.String,
  rows: Count,
}).annotate({ identifier: "UsageLocal.Cleared" })

export interface ResetResult extends Schema.Schema.Type<typeof ResetResult> {}
export const ResetResult = Schema.Struct({
  scope: Scope,
  cleared: Schema.Array(Cleared),
  /** Sessions whose counters the reset zeroed. */
  countersUpdated: Count,
  before: Counters,
  after: Counters,
  /** The snapshot taken before a destructive scope, absent for `counters`. */
  snapshot: Schema.optional(Snapshot),
}).annotate({ identifier: "UsageLocal.ResetResult" })
