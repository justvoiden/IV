import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { Icon } from "@opencode/ui/icon"
import { Loader } from "@opencode/ui/loader"
import { createMemo, onMount, Show } from "solid-js"
import { type EgressController, useEgressController } from "@/egress/controller"
import { busy } from "@/egress/machine"
import { EgressPanel, maskAddress } from "@/egress/panel"
import { useLanguage } from "@/runtime/i18n/language"
import { useComposerLaneAlignment } from "./composer-lane"
import "./egress-pill.css"

export function SessionEgressPill() {
  const language = useLanguage()
  const egress = useEgressController()
  const alignment = useComposerLaneAlignment()
  const dialog = useDialog()

  onMount(egress.start)

  const current = createMemo(() => egress.address())
  const globeState = createMemo<"ok" | "cooling" | "spent" | "muted">(() => {
    if (busy(egress.phase())) return "cooling"
    const address = current()
    if (!address) return egress.phase().type === "error" ? "spent" : "muted"
    if (!address.ip) return "spent"
    return address.quotaState
  })
  const label = () => {
    const address = current()
    if (address?.via) return language.t("session.egress.via", { label: address.via })
    return address ? language.t("session.egress.direct") : language.t("session.egress.unknown")
  }

  return (
    <div
      data-component="session-egress-pill"
      class="flex min-w-0 shrink"
      classList={{ "-order-1": alignment() === "end", "order-1": alignment() !== "end" }}
    >
      <button
        type="button"
        data-slot="session-egress-pill"
        data-composer-pill
        aria-haspopup="dialog"
        aria-label={`${language.t("session.egress.label")}: ${label()}`}
        onClick={() => void dialog.show(() => <SessionEgressDialog egress={egress} />)}
      >
        <span data-slot="session-egress-globe" data-state={globeState()} class="flex shrink-0">
          <Icon name="globe" size="small" />
        </span>
        <Show when={busy(egress.phase())}>
          <Loader class="shrink-0" width={14} height={14} />
        </Show>
        <Show when={current()} fallback={<span class="truncate">{language.t("session.egress.unknown")}</span>}>
          {(address) => (
            <>
              <span data-slot="session-egress-ip" dir="ltr" class="min-w-0 truncate">
                {address().ip ? maskAddress(address().ip!) : language.t("session.egress.noAddress")}
              </span>
              <Show when={address().via}>
                {(via) => (
                  <span data-slot="session-egress-via" dir="auto" class="min-w-0 truncate">
                    {via()}
                  </span>
                )}
              </Show>
            </>
          )}
        </Show>
      </button>
    </div>
  )
}

function SessionEgressDialog(props: { egress: EgressController }) {
  const language = useLanguage()

  return (
    <Dialog fit containerClass="!w-[min(calc(100vw_-_32px),540px)]">
      <DialogHeader>
        <DialogTitleGroup title={language.t("session.egress.label")} />
      </DialogHeader>
      <DialogBody>
        <EgressPanel controller={props.egress} />
      </DialogBody>
    </Dialog>
  )
}
