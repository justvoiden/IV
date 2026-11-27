import type {
  EgressExit,
  EgressState,
  EgressSupportCheck,
  ExperimentalEgressPublicFeedInput,
  ExperimentalEgressSelectInput,
  ExperimentalEgressUpdateInput,
} from "@opencode/client/promise"
import { uuid } from "@opencode/util/uuid"
import { createSignal } from "solid-js"
import type { ServerApi } from "@/runtime/server/api"
import { useServer } from "@/runtime/server/current"
import type { ServerCtx } from "@/runtime/server/runtime"
import { busy, transition, visibleAddress, type EgressNotice, type EgressOperation } from "./machine"

export type EgressController = ReturnType<typeof createEgressController>

const controllers = new WeakMap<ServerCtx, EgressController>()

export function useEgressController(): EgressController {
  const server = useServer()
  const existing = controllers.get(server.ctx)
  if (existing) return existing
  const created = createEgressController(() => server.ctx.sdk.api)
  controllers.set(server.ctx, created)
  return created
}

function createEgressController(api: () => ServerApi) {
  const [phase, setPhase] = createSignal<Parameters<typeof transition>[0]>({ type: "unknown" })
  const [pool, setPool] = createSignal<EgressState>()
  const [support, setSupport] = createSignal<EgressSupportCheck>()
  const [checkingSupport, setCheckingSupport] = createSignal(false)
  let currentAttempt: string | undefined

  const checkSupport = async () => {
    setCheckingSupport(true)
    try {
      const result = await api().experimental.egress.support()
      setSupport(result)
      return result
    } finally {
      setCheckingSupport(false)
    }
  }

  const enableIpv6 = async (adapter?: string) => {
    setCheckingSupport(true)
    try {
      const result = await api().experimental.egress.enableIpv6(adapter ? { adapter } : undefined)
      setSupport(result)
      return result
    } finally {
      setCheckingSupport(false)
    }
  }

  const run = async (
    operation: EgressOperation,
    action: (isCurrent: () => boolean) => Promise<{ pool?: EgressState; exit?: EgressExit; notice?: EgressNotice }>,
    options?: { supersede?: boolean },
  ) => {
    const supersede = options?.supersede ?? false
    if (busy(phase()) && !supersede) return
    const attempt = uuid()
    currentAttempt = attempt
    const isCurrent = () => currentAttempt === attempt
    setPhase((state) => transition(state, { type: "started", attempt, operation, supersede }))
    try {
      const result = await action(isCurrent)
      if (!isCurrent()) return
      if (result.pool) setPool(result.pool)
      setPhase((state) => transition(state, { type: "settled", attempt, address: result.exit, notice: result.notice }))
    } catch (error) {
      if (!isCurrent()) return
      setPhase((state) =>
        transition(state, { type: "failed", attempt, message: error instanceof Error ? error.message : String(error) }),
      )
      throw error
    }
  }

  const select = (input: ExperimentalEgressSelectInput) =>
    run(
      "connect",
      async (isCurrent) => {
        const nextPool = await api().experimental.egress.select(input)
        if (!isCurrent()) return {}
        setPool(nextPool)
        return { exit: await api().experimental.egress.ip() }
      },
      { supersede: true },
    )

  return {
    phase,
    pool,
    support,
    checkingSupport,
    checkSupport,
    enableIpv6,
    address: () => visibleAddress(phase()),
    health: () => {
      const current = phase()
      if (current.type === "working") return "reconnecting" as const
      if (current.type === "error") return "attention" as const
      if (current.type === "ready" && current.address?.ip) return "connected" as const
      return "attention" as const
    },
    latency: () => visibleAddress(phase())?.ms,
    start() {
      if (phase().type !== "unknown" && (phase().type !== "error" || pool())) return
      void run("probe", async () => ({
        pool: await api().experimental.egress.get(),
        exit: await api().experimental.egress.ip(),
      })).catch(() => {})
      void checkSupport().catch(() => {})
    },
    refresh: () =>
      run("refresh", async () => {
        const result = await api().experimental.egress.refresh()
        return {
          pool: result.state,
          exit: result.exit,
          notice: !result.exit.ip
            ? "unavailable"
            : result.changed === true
              ? "changed"
              : result.changed === false
                ? "unchanged"
                : "checked",
        }
      }),
    publicFeed: (feed: NonNullable<ExperimentalEgressPublicFeedInput["feed"]> = "all", limit = 20) =>
      run("connect", async () => ({
        pool: await api().experimental.egress.publicFeed({ feed, limit }),
      })),
    select,
    connect: (url: string) => select({ mode: "custom", url }),
    disconnect: (url: string) =>
      run(
        "disconnect",
        async () => ({
          pool: await api().experimental.egress.disconnect({ url }),
          exit: await api().experimental.egress.ip(),
        }),
        { supersede: true },
      ),
    configure: (input: ExperimentalEgressUpdateInput) =>
      run("configure", async () => ({ pool: await api().experimental.egress.update(input) }), { supersede: true }),
    reset: () =>
      run(
        "reset",
        async () => {
          await api().experimental.egress.reset()
          const result = await api().experimental.egress.refresh()
          return {
            pool: result.state,
            exit: result.exit,
            notice: !result.exit.ip
              ? "unavailable"
              : result.changed === true
                ? "changed"
                : result.changed === false
                  ? "unchanged"
                  : "checked",
          }
        },
        { supersede: true },
      ),
  }
}
