import { createEffect, onCleanup } from "solid-js"
import type { Data } from "@opencode/client/solid"
import type { ServerSDK } from "@/runtime/server/client"
import { useSettings, type PermissionMode } from "@/settings/model"

const rules = {
  supervised: [
    { action: "edit", resource: "*", effect: "ask" },
    { action: "shell", resource: "*", effect: "ask" },
  ],
  edits: [
    { action: "edit", resource: "*", effect: "allow" },
    { action: "shell", resource: "*", effect: "ask" },
  ],
  auto: [],
  full: [{ action: "*", resource: "*", effect: "allow" }],
} satisfies Record<PermissionMode, { action: string; resource: string; effect: "ask" | "allow" }[]>

export function createPermissionMode(input: { sdk: ServerSDK; data: Data }) {
  const settings = useSettings()
  const apply = (sessionID: string) =>
    void input.sdk.api.session
      .update({ sessionID, permissions: rules[settings.permissions.mode()] })
      .catch(() => undefined)

  onCleanup(input.sdk.event.on("session.created", (event) => apply(event.data.sessionID)))

  createEffect(() => {
    settings.permissions.mode()
    if (input.sdk.connection.status() !== "connected") return
    input.data.session.list().forEach((session) => apply(session.id))
  })
}
