import { createKeyed, usePlugin, type MountedSession } from "@opencode/plugin/gui"
import type { EgressExit, EgressState } from "@opencode/client/promise"
import { Goal } from "@opencode/schema/goal"
import { createMemo, createSignal, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import type definition from "./index"
import { AutopilotCard, EgressCard, ShieldCard, StateCard, StatusLine } from "./cards"
import { addonsBusy, initialAddons, transitionAddons, type AddonsState } from "./machine"

/**
 * One surface for the loops and the exit pool. Every card reads and writes what the server already owns: the
 * `/goal` RPC for the armed loop, the egress API for the exit pool and its failover counters. Nothing here
 * duplicates state; each card shows what the server reports and calls the same methods the rest of the app does.
 */
export default function AddonsPanel(props: { session: MountedSession }) {
  const ctx = usePlugin<typeof definition>()
  const [state, setState] = createStore<AddonsState>({ ...initialAddons })
  const [goal, setGoal] = createSignal<Goal.State | null>()
  const [pool, setPool] = createSignal<EgressState>()
  const [exit, setExit] = createSignal<EgressExit>()
  const [objective, setObjective] = createSignal("")

  const server = () => ctx.servers.get(props.session.server.id)
  const client = () => server()?.client
  const directory = () => props.session.directory
  const sessionID = () => props.session.id

  const dispatch = (event: Parameters<typeof transitionAddons>[1]) => setState(transitionAddons(state, event))

  const readEgress = async () => {
    const live = client()

    if (!live) return
    const [next, address] = await Promise.all([live.experimental.egress.get(), live.experimental.egress.ip()])
    setPool(next)
    setExit(address)
  }

  const readGoal = async () => {
    const live = client()

    if (!live) return
    setGoal(await live.rpc(Goal.Definition).get({ sessionID: sessionID() }, { location: { directory: directory() } }))
  }

  // The goal and the pool follow the routed session and its server: a reconnect or a move fetches again.
  createKeyed(
    () => {
      const session = props.session

      if (!server()?.connected) return

      return `${session.key}\u0000${session.server.id}\u0000${session.directory}`
    },
    () => {
      const live = client()

      if (!live) return
      void readGoal().catch(() => setGoal(null))
      void readEgress().catch(() => undefined)

      // Every write of the server's goal plugin publishes here, so the rounds counter moves without a poll.
      const off = live.rpc(Goal.Definition).events.on("changed", (event) => {
        if (event.data.sessionID === sessionID()) setGoal(event.data.goal)
      })

      onCleanup(off)
    },
  )

  const run = async (action: string, work: () => Promise<string>) => {
    if (addonsBusy(state)) return
    dispatch({ type: "action", action })

    try {
      dispatch({ type: "succeeded", note: await work() })
    } catch (error) {
      dispatch({ type: "failed", message: error instanceof Error ? error.message : String(error) })
    }
  }

  const command = (text: string) => {
    const live = client()

    if (!live) throw new Error(ctx.t("common.bridgeOffline"))

    return live.session.command({ sessionID: sessionID(), name: "goal", text })
  }

  const goalAction = (action: "arm" | "pause" | "resume" | "clear") =>
    run(action, async () => {
      if (action === "arm" && !objective().trim()) throw new Error(ctx.t("autopilot.empty"))
      await command(action === "arm" ? objective().trim() : action)

      if (action === "arm") setObjective("")
      await readGoal()

      return ctx.t("autopilot.sent", { action })
    })

  const rotate = () =>
    run("rotate", async () => {
      const live = client()

      if (!live) throw new Error(ctx.t("common.bridgeOffline"))
      const before = exit()?.ip ?? "?"
      const result = await live.experimental.egress.refresh()
      setPool(result.state)
      setExit(result.exit)

      return result.changed === false
        ? ctx.t("egress.rotatedSame", { after: result.exit.ip ?? "?" })
        : ctx.t("egress.rotated", { before, after: result.exit.ip ?? "?", mode: result.state.strategy })
    })

  const reset = () =>
    run("reset", async () => {
      const live = client()

      if (!live) throw new Error(ctx.t("common.bridgeOffline"))
      setPool(await live.experimental.egress.reset())
      await readEgress()

      return ctx.t("egress.resetDone")
    })



  const goalLine = createMemo(() => {
    const current = goal()

    if (!current) return ctx.t("autopilot.idle")

    return ctx.t("autopilot.armed", {
      status: current.status,
      rounds: String(current.rounds),
      max: String(current.maxRounds),
    })
  })

  const disabled = () => addonsBusy(state) || !server()?.connected
  const stats = () => pool()?.stats

  return (
    <div data-component="addons-panel" class="flex flex-col">
      <AutopilotCard
        title={ctx.t("autopilot.title")}
        status={goalLine()}
        tone={goal()?.status === "active" ? "on" : goal()?.status === "paused" ? "warn" : "off"}
        armed={!!goal() && goal()!.status !== "complete"}
        paused={goal()?.status === "paused"}
        placeholder={ctx.t("autopilot.placeholder")}
        objective={objective()}
        disabled={disabled()}
        labels={{
          arm: ctx.t("action.arm"),
          pause: ctx.t("action.pause"),
          resume: ctx.t("action.resume"),
          clear: ctx.t("action.clear"),
        }}
        reason={goal()?.reason ?? undefined}
        onObjective={setObjective}
        onAction={(action) => void goalAction(action)}
      />
      <EgressCard
        title={ctx.t("egress.title")}
        address={exit()?.ip ?? ctx.t("egress.unknown")}
        connected={!!exit()?.ip}
        pool={
          pool()
            ? pool()!.enabled
              ? ctx.t("egress.pool", { count: String(pool()!.proxies.length), strategy: pool()!.strategy })
              : ctx.t("egress.disabled")
            : ""
        }
        labels={{ rotate: ctx.t("egress.rotate"), reset: ctx.t("egress.reset") }}
        disabled={disabled()}
        onRotate={() => void rotate()}
        onReset={() => void reset()}
      />
      <ShieldCard
        title={ctx.t("shield.title")}
        stats={[
          { label: ctx.t("shield.attemptsLabel"), value: String(stats()?.attempts ?? 0) },
          { label: ctx.t("shield.failoversLabel"), value: String(stats()?.failovers ?? 0) },
          { label: ctx.t("shield.failuresLabel"), value: String(stats()?.failures ?? 0) },
        ]}
      />
      <StateCard
        title={ctx.t("state.title")}
        rows={[
          { label: ctx.t("state.serverLabel"), value: props.session.server.id },
          { label: ctx.t("state.directoryLabel"), value: directory() },
        ]}
      />
      <StatusLine busy={Boolean(state.busy)} busyLabel={ctx.t("common.busy")} note={state.note} error={state.error} />
    </div>
  )
}
