import type { JSX } from "solid-js"
import { For, Show } from "solid-js"

const action =
  "rounded px-1.5 py-0.5 text-[12px] font-[440] text-v2-text-text-muted transition-colors hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base disabled:opacity-40 disabled:hover:bg-transparent"

/** Minimal hairline section matching OpenCode's quiet inspector rhythm. */
function Section(props: { title: string; status?: JSX.Element; children: JSX.Element }) {
  return (
    <section data-card class="flex flex-col gap-2 border-b border-v2-border-border-muted/60 px-3.5 py-3 last:border-b-0">
      <header class="flex min-w-0 items-center justify-between gap-3">
        <h3 class="text-[11px] font-[530] text-v2-text-text-faint">{props.title}</h3>
        {props.status}
      </header>
      {props.children}
    </section>
  )
}

function Dot(props: { tone: "on" | "off" | "warn" }) {
  return (
    <span
      aria-hidden="true"
      class="size-1.5 shrink-0 rounded-full"
      classList={{
        "bg-v2-state-fg-success": props.tone === "on",
        "bg-v2-state-fg-warning": props.tone === "warn",
        "bg-v2-text-text-faint": props.tone === "off",
      }}
    />
  )
}

export function AutopilotCard(props: {
  title: string
  status: string
  tone: "on" | "off" | "warn"
  armed: boolean
  placeholder: string
  objective: string
  disabled: boolean
  reason: string | undefined
  labels: { arm: string; pause: string; resume: string; clear: string }
  paused: boolean
  onObjective: (value: string) => void
  onAction: (action: "arm" | "pause" | "resume" | "clear") => void
}) {
  return (
    <Section
      title={props.title}
      status={
        <span class="flex min-w-0 items-center gap-1.5 text-[11px] text-v2-text-text-muted">
          <Dot tone={props.tone} />
          <span class="truncate">{props.status}</span>
        </span>
      }
    >
      <form
        class="flex min-w-0 items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          props.onAction("arm")
        }}
      >
        <input
          data-action="addons-objective"
          class="min-w-0 flex-1 border-0 border-b border-v2-border-border-muted bg-transparent py-1 text-[13px] font-[440] text-v2-text-text-base outline-none placeholder:text-v2-text-text-faint focus:border-v2-text-text-muted"
          value={props.objective}
          placeholder={props.placeholder}
          spellcheck={false}
          onInput={(event) => props.onObjective(event.currentTarget.value)}
        />
        <button type="submit" class={action} disabled={props.disabled || !props.objective.trim()}>
          {props.labels.arm}
        </button>
      </form>
      <Show when={props.armed}>
        <div class="-ms-1.5 flex flex-wrap gap-1">
          <button
            type="button"
            class={action}
            disabled={props.disabled}
            onClick={() => props.onAction(props.paused ? "resume" : "pause")}
          >
            {props.paused ? props.labels.resume : props.labels.pause}
          </button>
          <button type="button" class={action} disabled={props.disabled} onClick={() => props.onAction("clear")}>
            {props.labels.clear}
          </button>
        </div>
      </Show>
      <Show when={props.reason}>
        {(reason) => <p class="text-[11px] text-v2-text-text-faint">{reason()}</p>}
      </Show>
    </Section>
  )
}

export function EgressCard(props: {
  title: string
  address: string
  connected: boolean
  pool: string
  disabled: boolean
  labels: { rotate: string; reset: string }
  onRotate: () => void
  onReset: () => void
}) {
  return (
    <Section title={props.title} status={<span class="text-[11px] text-v2-text-text-faint">{props.pool}</span>}>
      <div class="flex min-w-0 items-center justify-between gap-2">
        <div class="flex min-w-0 items-center gap-2">
          <Dot tone={props.connected ? "on" : "off"} />
          <span class="truncate font-mono text-[12px] text-v2-text-text-base" dir="ltr">
            {props.address}
          </span>
        </div>
        <div class="-me-1.5 flex shrink-0 items-center gap-0.5">
          <button type="button" class={action} disabled={props.disabled} onClick={props.onRotate}>
            {props.labels.rotate}
          </button>
          <button type="button" class={action} disabled={props.disabled} onClick={props.onReset}>
            {props.labels.reset}
          </button>
        </div>
      </div>
    </Section>
  )
}

export function ShieldCard(props: { title: string; stats: { label: string; value: string }[] }) {
  return (
    <Section title={props.title}>
      <div class="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <For each={props.stats}>
          {(stat) => (
            <div class="flex items-baseline gap-1.5">
              <span class="text-[13px] font-[530] tabular-nums text-v2-text-text-base">{stat.value}</span>
              <span class="text-[11px] text-v2-text-text-faint">{stat.label}</span>
            </div>
          )}
        </For>
      </div>
    </Section>
  )
}

export function StateCard(props: { title: string; rows: { label: string; value: string }[] }) {
  return (
    <Section title={props.title}>
      <dl class="flex flex-col gap-1">
        <For each={props.rows}>
          {(row) => (
            <div class="flex min-w-0 items-baseline gap-3 text-[11px]">
              <dt class="w-14 shrink-0 text-v2-text-text-faint">{row.label}</dt>
              <dd class="min-w-0 truncate font-mono text-v2-text-text-muted" dir="ltr" title={row.value}>
                {row.value}
              </dd>
            </div>
          )}
        </For>
      </dl>
    </Section>
  )
}

/** What the last action did, why it failed, or what is running now. */
export function StatusLine(props: {
  busy: boolean
  busyLabel: string
  note: string | undefined
  error: string | undefined
}) {
  return (
    <Show when={props.busy || props.note || props.error}>
      <p
        class="px-3.5 py-2.5 text-[11px]"
        classList={{ "text-v2-state-fg-danger": !!props.error, "text-v2-text-text-muted": !props.error }}
        data-tone={props.error ? "error" : "ok"}
      >
        {props.error ?? (props.busy ? props.busyLabel : (props.note ?? ""))}
      </p>
    </Show>
  )
}
