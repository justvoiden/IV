import { createSignal } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"

export function EgressAddress(props: { ip: string | null | undefined; slot: string; class?: string }) {
  const language = useLanguage()
  const [revealed, setRevealed] = createSignal<string>()
  const toggle = () => setRevealed((current) => (current === props.ip ? undefined : props.ip ?? undefined))

  return (
    <span
      data-slot={props.slot}
      class={props.class}
      dir="ltr"
      role="button"
      tabIndex={0}
      title={language.t("session.egress.address.toggle")}
      onClick={(event) => event.stopPropagation()}
      onDblClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        toggle()
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return
        event.preventDefault()
        event.stopPropagation()
        toggle()
      }}
    >
      {props.ip
        ? revealed() === props.ip
          ? props.ip
          : "*".repeat(props.ip.length)
        : language.t("session.egress.noAddress")}
    </span>
  )
}
