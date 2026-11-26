import { InvalidRequestError } from "@opencode/protocol/errors"
import type { EgressPublicFeed, EgressProvider, EgressUpdatePayload } from "@opencode/protocol/groups/egress"
import { Effect } from "effect"
import { egressPool } from "../egress-service"

function toInvalidRequest(error: unknown) {
  return new InvalidRequestError({
    message: error instanceof Error ? error.message : String(error),
  })
}

export const makeEgress = Effect.succeed({
  select: (payload: {
    readonly mode: EgressProvider
    readonly url?: string
    readonly bridges?: boolean
    readonly country?: string | null
    readonly standby?: EgressProvider | null
  }) =>
    Effect.tryPromise({
      try: () => egressPool.select(payload.mode, payload.url, payload.bridges, payload.country, payload.standby),
      catch: toInvalidRequest,
    }),
  refresh: () =>
    Effect.tryPromise({
      try: () => egressPool.refresh(),
      catch: toInvalidRequest,
    }),
  get: () => Effect.sync(() => egressPool.state()),
  reset: () => Effect.promise(() => egressPool.reset()),
  update: (payload: EgressUpdatePayload) =>
    Effect.try({
      try: () => egressPool.update(payload),
      catch: toInvalidRequest,
    }),
  proxy: (payload: { readonly url: string }) =>
    Effect.try({
      try: () => egressPool.addCustomProxy(payload.url),
      catch: toInvalidRequest,
    }),
  disconnect: (payload: { readonly url: string }) =>
    Effect.tryPromise({
      try: () => egressPool.disconnect(payload.url),
      catch: toInvalidRequest,
    }),
  publicFeed: (payload: { readonly feed?: EgressPublicFeed; readonly limit?: number }) =>
    Effect.tryPromise({
      try: () => egressPool.loadPublicFeed(payload.feed, payload.limit),
      catch: toInvalidRequest,
    }),
  ip: () => Effect.promise(() => egressPool.ip()),
  support: () => Effect.promise(() => egressPool.supportCheck()),
  enableIpv6: (payload: { readonly adapter?: string }) =>
    Effect.tryPromise({
      try: () => egressPool.enableIpv6(payload.adapter),
      catch: toInvalidRequest,
    }),
})
