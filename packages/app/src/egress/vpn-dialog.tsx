import type { EgressSupportCheck } from "@opencode/client/promise"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { createSignal, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"

export function DialogVpnRequired(props: {
  initial: EgressSupportCheck
  onRecheck: () => Promise<EgressSupportCheck>
}) {
  const dialog = useDialog()
  const language = useLanguage()
  const [check, setCheck] = createSignal(props.initial)
  const [busy, setBusy] = createSignal(false)

  const recheck = async () => {
    setBusy(true)
    try {
      const next = await props.onRecheck()
      setCheck(next)
      if (!next.vpnDetected) dialog.close()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog fit>
      <DialogHeader>
        <DialogTitleGroup
          title={language.t("session.egress.vpnDialog.title")}
          description={language.t("session.egress.vpnDialog.subtitle")}
        />
      </DialogHeader>
      <DialogBody>
        <div class="flex flex-col gap-3.5 px-6 pb-4 text-[13px] leading-relaxed text-v2-text-text-base max-w-[460px]">
          <p class="text-v2-text-text-muted">{language.t("session.egress.vpnDialog.explanation")}</p>

          <Show when={check().exitIp || check().vpnAdapters.length > 0}>
            <div class="rounded-lg border border-v2-border-border-muted bg-v2-background-bg-layer-01 px-3 py-2.5 font-mono text-[12px] flex flex-col gap-1">
              <Show when={check().exitIp}>
                <div>
                  <span class="text-v2-text-text-muted">Detected exit: </span>
                  <span>
                    {check().exitIp}
                    {check().exitIsp ? ` · ${check().exitIsp}` : ""}
                  </span>
                </div>
              </Show>
              <Show when={check().vpnAdapters.length > 0}>
                <div>
                  <span class="text-v2-text-text-muted">VPN adapter: </span>
                  <span>{check().vpnAdapters.join(", ")}</span>
                </div>
              </Show>
            </div>
          </Show>

          <div class="flex flex-col gap-1.5 text-[12px] text-v2-text-text-muted">
            <div class="font-[530] text-v2-text-text-base">{language.t("session.egress.vpnDialog.howToFix")}</div>
            <div>1. {language.t("session.egress.vpnDialog.stepDisconnect")}</div>
            <div>2. {language.t("session.egress.vpnDialog.stepSplitTunnel")}</div>
          </div>

          <div class="flex justify-end gap-2 pt-1">
            <Button variant="ghost" size="normal" onClick={() => dialog.close()}>
              {language.t("session.egress.vpnDialog.dismiss")}
            </Button>
            <Button variant="contrast" size="normal" disabled={busy()} onClick={() => void recheck()}>
              {busy() ? language.t("session.egress.support.checking") : language.t("session.egress.vpnDialog.recheck")}
            </Button>
          </div>
        </div>
      </DialogBody>
    </Dialog>
  )
}
