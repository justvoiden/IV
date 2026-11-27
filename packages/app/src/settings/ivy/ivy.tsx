import { Button } from "@opencode/ui/button"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { Select } from "@opencode/ui/select"
import { Switch } from "@opencode/ui/switch"
import { TextInput } from "@opencode/ui/text-input"
import { Textarea } from "@opencode/ui/textarea"
import { createEffect, createSignal, For, on, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { type EgressController, useEgressController } from "@/egress/controller"
import { EgressPanel } from "@/egress/panel"
import { useEgressProfiles } from "@/egress/profiles"
import { LocalUsageSection } from "@/settings/general/local-usage"
import { useLanguage } from "@/runtime/i18n/language"
import { showToast } from "@/shell/notifications/toast"
import { SettingsList } from "@/settings/list"
import { SettingsRow } from "@/settings/row"
import "@/settings/settings.css"

const strategies: ("sticky" | "rotate" | "random")[] = ["sticky", "rotate", "random"]

/**
 * The IV page controls the server's outbound requests and exit path. Changes apply to the running server.
 */
/** `controller` stands in for the server-backed one in stories. */
export function SettingsIii(props: { controller?: EgressController }) {
  const language = useLanguage()
  const egress = props.controller ?? useEgressController()
  const profiles = useEgressProfiles(egress)
  const [applying, setApplying] = createSignal(false)

  onMount(egress.start)

  const pool = () => egress.pool()
  const spoof = () => pool()?.spoof

  const [draft, setDraft] = createStore({
    agent: "",
    acceptLanguage: "",
    agents: "",
    ttl: "",
    attempts: "",
    proxy: "",
  })

  // The server is the truth: after every change, and whenever another window changes the pool, the fields read back
  // what the pool now holds instead of keeping a stale local copy.
  createEffect(
    on(pool, (current) => {
      if (!current) return

      setDraft({
        agent: current.spoof.userAgent ?? "",
        acceptLanguage: current.spoof.acceptLanguage,
        agents: current.spoof.userAgents.join("\n"),
        ttl: String(Math.round(current.stickyTTL / 1000)),
        attempts: String(current.maxAttempts),
        proxy: draft.proxy,
      })
    }),
  )

  const fail = (error: unknown) =>
    showToast({
      variant: "error",
      title: language.t("settings.iii.action.failed"),
      description: error instanceof Error ? error.message : String(error),
    })

  const apply = (input: Parameters<typeof egress.configure>[0]) => {
    setApplying(true)
    void egress
      .configure(input)
      .catch(fail)
      .finally(() => setApplying(false))
  }

  const seconds = (value: string, fallback: number) => {
    const parsed = Number(value)

    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : fallback
  }

  const counters = () => pool()?.stats

  return (
    <>
      <div class="settings-tab-header">
        <div class="flex flex-col gap-1">
          <h2 class="settings-tab-title">{language.t("settings.tab.iii")}</h2>
          <span class="text-11-regular text-v2-text-text-muted">{language.t("settings.iii.description")}</span>
        </div>
      </div>

      <div class="settings-tab-body">
        <div class="settings-section">
          <h3 class="settings-section-title">{language.t("settings.iii.exit.title")}</h3>
          <div data-component="settings-list" class="!px-1 pt-4">
            <EgressPanel controller={egress} />
          </div>
        </div>

        <div class="settings-section">
          <h3 class="settings-section-title">{language.t("settings.iii.exits.title")}</h3>
          <SettingsList>
            <Show
              when={pool()?.proxies.length}
              fallback={
                <SettingsRow
                  title={language.t("settings.iii.exits.empty.title")}
                  description={language.t("settings.iii.exits.empty.description")}
                >
                  <span />
                </SettingsRow>
              }
            >
              <For each={pool()?.proxies ?? []}>
                {(proxy) => (
                  <SettingsRow title={proxy.label} description={proxy.url}>
                    <IconButton
                      data-action="settings-iii-exit-remove"
                      aria-label={language.t("settings.iii.exits.remove", { label: proxy.label })}
                      variant="ghost-muted"
                      size="small"
                      icon={<Icon name="trash" size="small" />}
                      onClick={() => void egress.disconnect(proxy.url).catch(fail)}
                    />
                  </SettingsRow>
                )}
              </For>
            </Show>
            <SettingsRow
              title={language.t("settings.iii.exits.add.title")}
              description={language.t("settings.iii.exits.add.description")}
            >
              <form
                data-action="settings-iii-exit-add"
                class="flex w-full max-w-[340px] items-center gap-2 [&>:first-child]:min-w-0 [&>:first-child]:flex-1 [&>button]:shrink-0"
                onSubmit={(event) => {
                  event.preventDefault()
                  const url = draft.proxy.trim()

                  if (!url) return
                  setDraft("proxy", "")
                  void egress.connect(url).catch(fail)
                }}
              >
                <TextInput
                  appearance="small"
                  surface="layer-1"
                  value={draft.proxy}
                  placeholder={language.t("settings.iii.exits.add.placeholder")}
                  aria-label={language.t("settings.iii.exits.add.placeholder")}
                  onInput={(event) => setDraft("proxy", event.currentTarget.value)}
                />
                <Button type="submit" size="small" variant="contrast" disabled={!draft.proxy.trim()}>
                  {language.t("settings.iii.exits.add.action")}
                </Button>
              </form>
            </SettingsRow>
          </SettingsList>
        </div>

        <div class="settings-section">
          <h3 class="settings-section-title">{language.t("settings.iii.pool.title")}</h3>
          <SettingsList>
            <SettingsRow
              title={language.t("settings.iii.pool.strategy.title")}
              description={language.t("settings.iii.pool.strategy.description")}
            >
              <div data-action="settings-iii-strategy">
                <Select
                  options={strategies}
                  current={pool()?.strategy ?? "sticky"}
                  label={(value) => language.t(`settings.iii.pool.strategy.${value}`)}
                  onSelect={(strategy) => strategy && apply({ strategy })}
                  placement="bottom-end"
                  gutter={6}
                />
              </div>
            </SettingsRow>
            <SettingsRow
              title={language.t("settings.iii.pool.ttl.title")}
              description={language.t("settings.iii.pool.ttl.description")}
            >
              <div data-action="settings-iii-ttl" class="w-[120px]">
                <TextInput
                  appearance="small"
                  surface="layer-1"
                  numeric
                  inputMode="numeric"
                  value={draft.ttl}
                  aria-label={language.t("settings.iii.pool.ttl.title")}
                  onInput={(event) => setDraft("ttl", event.currentTarget.value)}
                  onBlur={() => apply({ stickyTTL: seconds(draft.ttl, 600) * 1000 })}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur()
                  }}
                />
              </div>
            </SettingsRow>
            <SettingsRow
              title={language.t("settings.iii.pool.attempts.title")}
              description={language.t("settings.iii.pool.attempts.description")}
            >
              <div data-action="settings-iii-attempts" class="w-[120px]">
                <TextInput
                  appearance="small"
                  surface="layer-1"
                  numeric
                  inputMode="numeric"
                  value={draft.attempts}
                  aria-label={language.t("settings.iii.pool.attempts.title")}
                  onInput={(event) => setDraft("attempts", event.currentTarget.value)}
                  onBlur={() => apply({ maxAttempts: seconds(draft.attempts, 3) })}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur()
                  }}
                />
              </div>
            </SettingsRow>
            <SettingsRow
              title={language.t("settings.iii.usage.title")}
              description={language.t("settings.iii.usage.description")}
            >
              <div data-action="settings-iii-usage" class="flex items-center gap-3">
                <span class="text-11-regular text-v2-text-text-muted tabular-nums">
                  {language.t("settings.iii.usage.counters", {
                    attempts: String(counters()?.attempts ?? 0),
                    failures: String(counters()?.failures ?? 0),
                    failovers: String(counters()?.failovers ?? 0),
                  })}
                </span>
                <Button
                  type="button"
                  size="small"
                  variant="neutral"
                  disabled={applying()}
                  onClick={() => void egress.reset().catch(fail)}
                >
                  {language.t("session.egress.resetShort")}
                </Button>
              </div>
            </SettingsRow>
          </SettingsList>
        </div>

        <div class="settings-section">
          <h3 class="settings-section-title">{language.t("settings.iii.spoofing.title")}</h3>
          <SettingsList>
            <SettingsRow
              title={language.t("settings.iii.spoofing.enabled.title")}
              description={language.t("settings.iii.spoofing.enabled.description")}
            >
              <div data-action="settings-iii-spoof-enabled">
                <Switch
                  checked={spoof()?.enabled ?? false}
                  disabled={!pool() || applying()}
                  onChange={(enabled) => apply({ spoof: { enabled } })}
                />
              </div>
            </SettingsRow>
            <Show when={spoof()?.enabled}>
              <SettingsRow
                title={language.t("settings.iii.spoofing.agent.title")}
                description={language.t("settings.iii.spoofing.agent.description")}
              >
                <div data-action="settings-iii-spoof-agent" class="w-full max-w-[320px]">
                  <TextInput
                    appearance="small"
                    surface="layer-1"
                    value={draft.agent}
                    placeholder={language.t("settings.iii.spoofing.agent.placeholder")}
                    aria-label={language.t("settings.iii.spoofing.agent.title")}
                    onInput={(event) => setDraft("agent", event.currentTarget.value)}
                    onBlur={() => apply({ spoof: { userAgent: draft.agent.trim() || null } })}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") event.currentTarget.blur()
                    }}
                  />
                </div>
              </SettingsRow>
              <SettingsRow
                title={language.t("settings.iii.spoofing.language.title")}
                description={language.t("settings.iii.spoofing.language.description")}
              >
                <div data-action="settings-iii-spoof-language" class="w-full max-w-[320px]">
                  <TextInput
                    appearance="small"
                    surface="layer-1"
                    value={draft.acceptLanguage}
                    aria-label={language.t("settings.iii.spoofing.language.title")}
                    onInput={(event) => setDraft("acceptLanguage", event.currentTarget.value)}
                    onBlur={() => apply({ spoof: { acceptLanguage: draft.acceptLanguage } })}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") event.currentTarget.blur()
                    }}
                  />
                </div>
              </SettingsRow>
              <SettingsRow
                align="start"
                title={language.t("settings.iii.spoofing.agents.title")}
                description={language.t("settings.iii.spoofing.agents.description")}
              >
                <div data-action="settings-iii-spoof-agents" class="w-full max-w-[420px]">
                  <Textarea
                    surface="layer-1"
                    class="!h-auto [&_[data-slot=textarea-v2-textarea]]:!h-auto"
                    rows={4}
                    value={draft.agents}
                    aria-label={language.t("settings.iii.spoofing.agents.title")}
                    onInput={(event) => setDraft("agents", event.currentTarget.value)}
                    onBlur={() =>
                      apply({
                        spoof: {
                          userAgents: draft.agents
                            .split("\n")
                            .map((line) => line.trim())
                            .filter(Boolean),
                        },
                      })
                    }
                  />
                </div>
              </SettingsRow>
            </Show>
          </SettingsList>
        </div>

        <div class="settings-section">
          <h3 class="settings-section-title">{language.t("settings.iii.launch.title")}</h3>
          <SettingsList>
            <SettingsRow
              title={language.t("settings.iii.launch.reconnect.title")}
              description={language.t("settings.iii.launch.reconnect.description")}
            >
              <div data-action="settings-iii-auto-connect">
                <Switch checked={profiles.autoConnect()} onChange={profiles.setAutoConnect} />
              </div>
            </SettingsRow>
          </SettingsList>
        </div>

        <LocalUsageSection />
      </div>
    </>
  )
}
