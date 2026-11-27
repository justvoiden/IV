import { createSignal } from "solid-js"

const key = "ivy.session.autoRenew"

function readInitial(): boolean {
  try {
    const raw = localStorage.getItem(key)
    return raw === null ? true : raw === "true"
  } catch {
    return true
  }
}

const [enabled, setEnabledSignal] = createSignal<boolean>(readInitial())

export function autoRenewEnabled(): boolean {
  return enabled()
}

export function setAutoRenewEnabled(next: boolean) {
  setEnabledSignal(next)
  try {
    localStorage.setItem(key, String(next))
  } catch {
    // Ignore storage errors in restricted environments.
  }
}
