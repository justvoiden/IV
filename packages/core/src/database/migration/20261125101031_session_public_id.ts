import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261125101031_session_public_id",
  up(tx) {
    return Effect.gen(function* () {
      // Databases upgraded from Old Ivy may already have public_id from an earlier migration id.
      yield* tx
        .run(`ALTER TABLE \`session_v2\` ADD \`public_id\` text;`)
        .pipe(Effect.catch(() => Effect.void))
      yield* tx.run(
        `CREATE UNIQUE INDEX IF NOT EXISTS \`session_v2_public_id_idx\` ON \`session_v2\` (\`public_id\`);`,
      )
    })
  },
}

export default migration
