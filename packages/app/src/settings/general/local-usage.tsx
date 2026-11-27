import { createSignal, For, onMount, Show, type Component } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@opencode/ui/button"
import { Select } from "@opencode/ui/select"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { SettingsList } from "@/settings/list"
import { SettingsRow } from "@/settings/row"
import { useUsageFormat } from "@/usage/format"
import {
  initialLocalUsage,
  localUsageBusy,
  transitionLocalUsage,
  type LocalUsageState,
} from "./local-usage-machine"
import "@/settings/settings.css"

type Scope = "counters" | "history" | "all"

const SCOPES: Scope[] = ["counters", "history", "all"]

const bytes = (value: number) => {
  if (value < 1024) return `${value} B`
  const units = ["KB", "MB", "GB"]
  let size = value / 1024
  let unit = 0

  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit += 1
  }

  return `${size.toFixed(size < 10 ? 1 : 0)} ${units[unit]}`
}

/**
 * This machine's own usage record: what the session rows say was spent, a snapshot of the database, and
 * the reset that zeroes or drops it. Everything runs against the local SQLite file, so no account, no
 * licence and no network are involved, and no provider-side allowance moves.
 */
const hourlyCapKey = "ivy.usage.hourlyRequestCap"

function readHourlyCap(): number {
  try {
    const parsed = Number(localStorage.getItem(hourlyCapKey) ?? "60")
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 60
  } catch {
    return 60
  }
}

export const LocalUsageSection: Component = () => {
  const language = useLanguage()
  const sdk = useServerSDK()
  const format = useUsageFormat()
  const [state, setState] = createStore<LocalUsageState>({ ...initialLocalUsage })
  const [scope, setScope] = createSignal<Scope>("counters")
  const [confirming, setConfirming] = createSignal(false)
  const [hourlyCap, setHourlyCap] = createSignal<number>(readHourlyCap())

  const updateHourlyCap = (raw: string) => {
    const parsed = Number(raw)
    if (!Number.isFinite(parsed) || parsed <= 0) return
    const next = Math.min(10_000, Math.max(1, Math.round(parsed)))
    setHourlyCap(next)
    try {
      localStorage.setItem(hourlyCapKey, String(next))
    } catch {
      // Ignore storage errors.
    }
  }

  const dispatch = (event: Parameters<typeof transitionLocalUsage>[1]) =>
    setState(transitionLocalUsage(state, event))

  const tokens = new Intl.NumberFormat(language.intl(), { notation: "compact" })

  const read = async () => {
    dispatch({ type: "read" })

    try {
      const info = await sdk.api.experimental.localUsage.local()
      const { counters } = info
      dispatch({
        type: "read.succeeded",
        info: {
          sessions: counters.sessions,
          cost: counters.cost,
          tokens:
            counters.tokensInput +
            counters.tokensOutput +
            counters.tokensReasoning +
            counters.tokensCacheRead +
            counters.tokensCacheWrite,
          sessionsWithUsage: info.sessionsWithUsage,
          backups: info.backups,
          recent: info.recent,
        },
      })
    } catch (error) {
      dispatch({ type: "read.failed", message: error instanceof Error ? error.message : String(error) })
    }
  }

  const exporting = async () => {
    dispatch({ type: "action", action: "exporting" })

    try {
      const snapshot = await sdk.api.experimental.localUsage.export()
      dispatch({
        type: "action.succeeded",
        note: language.t("settings.general.localUsage.export.done", {
          path: snapshot.path,
          size: bytes(snapshot.bytes),
        }),
      })
    } catch (error) {
      dispatch({ type: "action.failed", message: error instanceof Error ? error.message : String(error) })
    }
  }

  const reset = async () => {
    if (!confirming()) {
      setConfirming(true)

      return
    }

    setConfirming(false)
    dispatch({ type: "action", action: "resetting" })

    try {
      const result = await sdk.api.experimental.localUsage.reset({ scope: scope() })
      dispatch({
        type: "action.succeeded",
        note: language.t("settings.general.localUsage.reset.done", {
          counters: String(result.countersUpdated),
          tables: String(result.cleared.length),
          snapshot: result.snapshot
            ? language.t("settings.general.localUsage.reset.snapshot", { path: result.snapshot.path })
            : "",
        }),
      })
      await read()
    } catch (error) {
      dispatch({
        type: "action.failed",
        message: language.t("settings.general.localUsage.reset.failed", {
          message: error instanceof Error ? error.message : String(error),
        }),
      })
    }
  }

  onMount(() => void read())

  const summary = () => {
    const info = state.info

    if (!info) return undefined

    if (info.sessions === 0) return language.t("settings.general.localUsage.summaryEmpty")

    return language.t("settings.general.localUsage.summary", {
      sessions: String(info.sessions),
      cost: format.money(info.cost),
      tokens: tokens.format(info.tokens),
    })
  }

  return (
    <div class="settings-section">
      <h3 class="settings-section-title">{language.t("settings.general.section.localData")}</h3>
      <SettingsList>
        <SettingsRow
          title={language.t("settings.general.localUsage.title")}
          description={language.t("settings.general.localUsage.description")}
        >
          <div data-action="settings-local-usage-summary" class="flex items-center gap-2">
            <span class="text-11-regular text-v2-text-text-muted" data-state={state.busy}>
              {state.busy === "reading"
                ? language.t("settings.general.localUsage.reading")
                : (summary() ?? language.t("settings.general.localUsage.summaryEmpty"))}
            </span>
          </div>
        </SettingsRow>

        <SettingsRow
          title="Rate-limit & budget tracker"
          description={
            <Show
              when={state.info?.recent}
              fallback={<span>Rolling 1h / 24h local request & token counts with a soft hourly cap warning.</span>}
            >
              {(recent) => {
                const ratio = () => recent().hourly.requests / Math.max(1, hourlyCap())
                return (
                  <span class="flex flex-col gap-1">
                    <span
                      class={
                        ratio() >= 1
                          ? "text-11-regular text-v2-state-fg-danger"
                          : ratio() >= 0.8
                            ? "text-11-regular text-v2-state-fg-warning"
                            : "text-11-regular text-v2-text-text-muted"
                      }
                    >
                      1h: {recent().hourly.requests}/{hourlyCap()} req ({tokens.format(recent().hourly.tokens)} tok) ·
                      24h: {recent().daily.requests} req ({tokens.format(recent().daily.tokens)} tok)
                    </span>
                    <Show when={recent().models.length > 0}>
                      <span class="flex flex-wrap gap-x-3 gap-y-0.5 text-11-regular text-v2-text-text-faint">
                        <For each={recent().models.slice(0, 4)}>
                          {(m) => (
                            <span>
                              {m.model}: {m.hourlyRequests}/h · {tokens.format(m.dailyTokens)}/24h
                            </span>
                          )}
                        </For>
                      </span>
                    </Show>
                  </span>
                )
              }}
            </Show>
          }
        >
          <div class="flex items-center gap-1.5">
            <span class="text-11-regular text-v2-text-text-faint">Cap/h</span>
            <input
              type="number"
              min={1}
              max={10000}
              value={hourlyCap()}
              aria-label="Hourly request cap"
              class="w-[64px] rounded border border-v2-border-border-muted bg-transparent px-2 py-1 text-right font-mono text-11-regular text-v2-text-text-base outline-none focus:border-v2-border-border-focus"
              onChange={(event) => updateHourlyCap(event.currentTarget.value)}
            />
          </div>
        </SettingsRow>

        <SettingsRow
          title={language.t("settings.general.localUsage.export.title")}
          description={
            <span class="flex flex-col gap-1">
              <span>{language.t("settings.general.localUsage.export.description")}</span>
              <Show when={state.info?.backups}>
                {(path) => (
                  <span class="text-11-regular text-v2-text-text-faint" dir="ltr">
                    {path()}
                  </span>
                )}
              </Show>
            </span>
          }
        >
          <div data-action="settings-local-usage-export">
            <Button
              size="small"
              variant="neutral"
              disabled={localUsageBusy(state)}
              onClick={() => void exporting()}
            >
              {language.t("settings.general.localUsage.export.action")}
            </Button>
          </div>
        </SettingsRow>

        <SettingsRow
          title={language.t("settings.general.localUsage.reset.title")}
          description={language.t("settings.general.localUsage.reset.description")}
        >
          <div data-action="settings-local-usage-reset" class="flex items-center gap-2">
            <div class="w-[140px]">
              <Select
                data-action="settings-local-usage-scope"
                class="!w-full"
                appearance="small"
                options={SCOPES}
                current={scope()}
                label={(value) => language.t(`settings.general.localUsage.reset.scope.${value}`)}
                onSelect={(value) => {
                  if (!value) return
                  setScope(value)
                  setConfirming(false)
                }}
                placement="bottom-end"
                gutter={6}
              />
            </div>
            <Button
              size="small"
              variant={confirming() ? "contrast" : "neutral"}
              disabled={localUsageBusy(state)}
              onClick={() => void reset()}
            >
              {confirming()
                ? language.t("settings.general.localUsage.reset.confirm", {
                    scope: language.t(`settings.general.localUsage.reset.scope.${scope()}`),
                  })
                : language.t("settings.general.localUsage.reset.action")}
            </Button>
          </div>
        </SettingsRow>
      </SettingsList>
      <Show when={state.note ?? state.error}>
        {(line) => (
          <p
            data-slot="settings-local-usage-note"
            class={state.error ? "text-11-regular text-v2-state-fg-danger" : "text-11-regular text-v2-text-text-muted"}
            data-tone={state.error ? "error" : "ok"}
          >
            {line()}
          </p>
        )}
      </Show>
    </div>
  )
}
