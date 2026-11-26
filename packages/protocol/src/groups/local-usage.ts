import { UsageLocal } from "@opencode/schema/usage-local"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { UnknownError } from "../errors.js"

// This machine's own usage record: what the local database holds, a snapshot of it, and the reset that
// clears it. Deliberately a group of its own rather than more routes on `server.usage`: one SQLite file is
// the whole subject, so no location query and no location middleware belongs on these paths.

export const LocalUsageGroup = HttpApiGroup.make("localUsage")
  .add(
    HttpApiEndpoint.get("localUsage.get", "/api/experimental/localUsage/local", {
      success: UsageLocal.Info,
      error: UnknownError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.localUsage.local",
        summary: "Get local usage counters",
        description:
          "Return what this machine's database records as spent: session count, cost and the token sums, plus how many sessions still carry non-zero counters. Experimental: may change without compatibility guarantees.",
      }),
    ),
    HttpApiEndpoint.post("localUsage.export", "/api/experimental/localUsage/export", {
      success: UsageLocal.Snapshot,
      error: UnknownError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.localUsage.export",
        summary: "Snapshot the local database",
        description:
          "Write a self-contained copy of the database to the server's session-backups directory and report its path and size. Experimental: may change without compatibility guarantees.",
      }),
    ),
    HttpApiEndpoint.post("localUsage.reset", "/api/experimental/localUsage/reset", {
      payload: Schema.Struct({ scope: UsageLocal.Scope }),
      success: UsageLocal.ResetResult,
      error: UnknownError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.localUsage.reset",
        summary: "Clear local usage",
        description:
          "Zero the per-session counters (`counters`), drop session history (`history`), or everything including credentials and the event log (`all`). One transaction; every destructive scope snapshots the database first and aborts if the snapshot fails. Reports the tables and rows it changed. Experimental: may change without compatibility guarantees.",
      }),
    ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "local usage",
      description: "Experimental routes over this machine's own usage record.",
    }),
  )
