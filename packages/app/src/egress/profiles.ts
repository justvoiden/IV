import { createSignal, onMount } from "solid-js"
import type { EgressController } from "./controller"

export const egressModes = ["ipv6", "tor", "warp", "psiphon", "lantern", "i2p", "vpngate", "custom"] as const
export type EgressMode = (typeof egressModes)[number]
export type EgressProfile = { name: string; mode: EgressMode; url?: string; bridges?: boolean }

const profileKey = "ivy.egress.profiles"
const lastProfileKey = "ivy.egress.lastProfile"
const autoConnectKey = "ivy.egress.autoConnect"
const autoConnected = new WeakSet<EgressController>()

export function activeMode(activeProvider: string | null | undefined): EgressMode {
  if (
    activeProvider === "ipv6" ||
    activeProvider === "tor" ||
    activeProvider === "warp" ||
    activeProvider === "psiphon" ||
    activeProvider === "lantern" ||
    activeProvider === "i2p" ||
    activeProvider === "vpngate"
  ) {
    return activeProvider
  }
  return "custom"
}

function readProfiles(): EgressProfile[] {
  try {
    const saved = JSON.parse(localStorage.getItem(profileKey) ?? "[]")
    return Array.isArray(saved)
      ? saved.filter((item) => egressModes.includes(item?.mode) && typeof item.name === "string")
      : []
  } catch {
    return []
  }
}

export function useEgressProfiles(controller: EgressController) {
  const [profiles, setProfiles] = createSignal<EgressProfile[]>([])
  const [autoConnect, setAutoConnectSignal] = createSignal(false)

  const store = (next: EgressProfile[]) => {
    setProfiles(next)
    localStorage.setItem(profileKey, JSON.stringify(next))
  }

  const connect = (profile: EgressProfile) => {
    localStorage.setItem(lastProfileKey, profile.name)
    void controller
      .select({
        mode: profile.mode,
        ...(profile.url ? { url: profile.url } : {}),
        ...(typeof profile.bridges === "boolean" ? { bridges: profile.bridges } : {}),
      })
      .catch(() => {})
  }

  onMount(() => {
    const saved = readProfiles()
    setProfiles(saved)
    setAutoConnectSignal(localStorage.getItem(autoConnectKey) === "true")
    if (autoConnected.has(controller)) return
    autoConnected.add(controller)
    const last = saved.find((item) => item.name === localStorage.getItem(lastProfileKey)) ?? saved.at(-1)
    if (localStorage.getItem(autoConnectKey) === "true" && last) connect(last)
  })

  return {
    profiles,
    autoConnect,
    connect,
    setAutoConnect(value: boolean) {
      setAutoConnectSignal(value)
      localStorage.setItem(autoConnectKey, String(value))
    },
    save(name: string, mode: EgressMode, url: string, bridges?: boolean) {
      const trimmed = name.trim()
      if (!trimmed) return
      store([
        ...profiles().filter((item) => item.name !== trimmed),
        {
          name: trimmed,
          mode,
          url: mode === "custom" ? url.trim() || undefined : undefined,
          bridges: mode === "tor" ? bridges : undefined,
        },
      ])
      localStorage.setItem(lastProfileKey, trimmed)
    },
    remove: (name: string) => store(profiles().filter((item) => item.name !== name)),
    matches: (profile: EgressProfile, mode: EgressMode, url: string) =>
      profile.mode === mode && (mode !== "custom" || (profile.url ?? "") === url),
  }
}
