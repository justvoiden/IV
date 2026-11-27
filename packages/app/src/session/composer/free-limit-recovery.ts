// A free-limit retry chain survives a revive: the Session is re-idd so its allowance is
// fresh, but the dead-pool guard must follow that chain or a dead exit pool would loop
// forever. One lineage entry is shared by every id the chain has worn, so the guard is
// found again when the app remounts on the revived id.
export const CONTINUATION_LIMIT = 3

type Recovery = { head: string; count: number; ids: string[] }
const lineage = new Map<string, Recovery>()
const inflight = new Map<string, Promise<unknown>>()

/** Deduplicate concurrent revive requests for the same session or any alias in its lineage. */
export function runSingleRevive<T>(sessionID: string, task: () => Promise<T>): Promise<T> {
  const recovery = lineage.get(sessionID)
  const key = recovery?.head ?? sessionID
  const active = inflight.get(key) ?? inflight.get(sessionID)
  if (active) return active as Promise<T>
  const promise = task().finally(() => {
    inflight.delete(key)
    inflight.delete(sessionID)
  })
  inflight.set(key, promise)
  inflight.set(sessionID, promise)
  return promise
}

export function recoveryCount(sessionID: string) {
  return lineage.get(sessionID)?.count ?? 0
}

export function recordAttempt(sessionID: string) {
  const prior = lineage.get(sessionID)
  const recovery: Recovery = prior
    ? { ...prior, count: prior.count + 1 }
    : { head: sessionID, count: 1, ids: [sessionID] }
  for (const id of recovery.ids) lineage.set(id, recovery)
  return recovery.count
}

/** Rename the lineage to its new id without spending a second attempt. */
export function recordRevive(oldID: string, newID: string) {
  const prior = lineage.get(oldID)
  const recovery: Recovery = prior
    ? { head: newID, count: prior.count, ids: [...prior.ids, newID] }
    : { head: newID, count: 0, ids: [oldID, newID] }
  for (const id of recovery.ids) lineage.set(id, recovery)
  return recovery.count
}

export function resetRecovery(sessionID: string) {
  const recovery = lineage.get(sessionID)
  if (!recovery) return
  for (const id of recovery.ids) if (lineage.get(id) === recovery) lineage.delete(id)
}
