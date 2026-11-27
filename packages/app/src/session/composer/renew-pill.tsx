import { Icon } from "@opencode/ui/icon"
import { Loader } from "@opencode/ui/loader"
import { Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { useComposerLaneAlignment } from "./composer-lane"

// Manual counterpart to the automatic free-limit recovery in the composer region.
export function SessionRenewPill(props: { busy: () => boolean; onRenew: () => void }) {
  const language = useLanguage()
  const alignment = useComposerLaneAlignment()

  return (
    <div
      data-component="session-renew-pill"
      class="flex min-w-0 shrink"
      classList={{ "-order-1": alignment() === "end", "order-1": alignment() !== "end" }}
    >
      <button
        type="button"
        data-slot="session-renew-pill"
        data-composer-pill
        aria-label={language.t("session.renew.tooltip")}
        title={language.t("session.renew.tooltip")}
        disabled={props.busy()}
        onClick={props.onRenew}
      >
        <Show when={props.busy()} fallback={<Icon name="refresh" size="small" class="shrink-0 text-v2-icon-icon-muted" />}>
          <Loader class="shrink-0" width={14} height={14} />
        </Show>
        <span class="truncate">{language.t("session.renew")}</span>
      </button>
    </div>
  )
}
