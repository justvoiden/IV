import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { Loader } from "@opencode/ui/loader"
import { Menu } from "@opencode/ui/menu"
import { Switch } from "@opencode/ui/switch"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { showToast } from "@/shell/notifications/toast"
import type { EgressController } from "./controller"
import { autoRenewEnabled, setAutoRenewEnabled } from "./auto-renew"
import { CountryFlag, EGRESS_COUNTRIES, type CountryCode } from "./flags"
import { busy, errorMessage } from "./machine"
import { activeMode, type EgressMode, useEgressProfiles } from "./profiles"
import { DialogVpnRequired } from "./vpn-dialog"
import "./panel.css"

const STANDBY_MODES = ["ipv6", "warp", "psiphon", "lantern", "vpngate", "tor", "i2p"] as const
type StandbyMode = (typeof STANDBY_MODES)[number]
const DEPRECATED_MODES = ["tor", "warp", "psiphon", "lantern", "i2p", "vpngate"] as const
type DeprecatedMode = (typeof DEPRECATED_MODES)[number]
const WARP_POOL_SIZES = [1, 2, 3, 4] as const

/** The exit dialog: active exit IP, portable encrypted tunnels, country pinning, backup standby, and saved profiles. */
export function EgressPanel(props: { controller: EgressController }) {
  const language = useLanguage()
  const dialog = useDialog()
  const egress = props.controller
  const profiles = useEgressProfiles(egress)
  const [mode, setMode] = createSignal<EgressMode>("ipv6")
  const [url, setUrl] = createSignal("")
  const [name, setName] = createSignal("")
  const [revealed, setRevealed] = createSignal(false)
  let shownVpnPrompt = false

  const openVpnDialog = () => {
    const current = egress.support()
    if (!current) return
    dialog.show(() => (
      <DialogVpnRequired
        initial={current}
        onRecheck={async () => {
          const next = await egress.checkSupport()
          if (!next.vpnDetected) void egress.refresh().catch(() => undefined)
          return next
        }}
      />
    ))
  }

  createEffect(() => {
    const info = egress.support()
    if (!info || !info.vpnDetected || shownVpnPrompt || !isDirectActive()) return
    shownVpnPrompt = true
    openVpnDialog()
  })

  const isDirectActive = createMemo(() => !(egress.pool()?.enabled ?? false) || mode() === "ipv6")
  const isDeprecatedMode = createMemo(() =>
    !isDirectActive() && (DEPRECATED_MODES as readonly string[]).includes(mode()),
  )
  const working = () => busy(egress.phase())
  const ip = createMemo(() => egress.address()?.ip ?? undefined)
  const failure = createMemo(() => errorMessage(egress.phase()))
  const torBridges = createMemo(() => egress.pool()?.torBridges ?? false)
  const country = createMemo<CountryCode>(() => {
    const raw = (egress.pool()?.country ?? "").toUpperCase()
    return (EGRESS_COUNTRIES.find((item) => item.code === raw)?.code ?? "") as CountryCode
  })
  const standbyProvider = createMemo<StandbyMode | "">(() => {
    const raw = egress.pool()?.standbyProvider
    return raw && raw !== "custom" ? (raw as StandbyMode) : ""
  })
  const standbyReady = createMemo(() => egress.pool()?.standbyReady ?? false)
  const warpPoolSize = createMemo(() => egress.pool()?.warpPoolSize ?? 1)
  const autoRotate429 = createMemo(() => egress.pool()?.autoRotate429 ?? true)
  let lastNotifiedFailover = 0

  createEffect(() => {
    const failover = egress.pool()?.lastFailover
    if (!failover || failover.at <= lastNotifiedFailover) return
    lastNotifiedFailover = failover.at
    showToast({
      title: language.t("session.egress.autoRotate.toast", { status: String(failover.status) }),
      description: failover.to ? `${failover.from} → ${failover.to}` : failover.from,
    })
  })

  createEffect(() => {
    const pool = egress.pool()
    const next = activeMode(pool?.activeProvider)
    setMode(next)
    setUrl(next === "custom" ? (pool?.active ?? "") : "")
  })

  const fail = (title: string) => (error: unknown) =>
    showToast({ variant: "error", title, description: error instanceof Error ? error.message : String(error) })

  const choose = (next: EgressMode) => {
    setMode(next)
    if (next !== "custom") {
      void egress
        .select({ mode: next, ...(next === "tor" ? { bridges: torBridges() } : {}) })
        .catch(fail(language.t(`session.egress.mode.${next}`)))
    }
  }

  const countryLabel = (code: CountryCode) => {
    if (!code) return language.t("session.egress.country.auto")
    return EGRESS_COUNTRIES.find((item) => item.code === code)?.name ?? code
  }

  const supportsCountry = () => mode() === "tor" || mode() === "psiphon" || mode() === "vpngate"

  const selectCountry = (next: CountryCode) => {
    const nextCountry = next || null
    const current = mode()
    if (supportsCountry()) {
      void egress
        .select({ mode: current, country: nextCountry })
        .catch(fail(language.t("session.egress.country")))
    } else {
      void egress
        .configure({ country: nextCountry })
        .catch(fail(language.t("session.egress.country")))
    }
  }

  return (
    <div data-component="egress-panel" data-health={working() ? "working" : egress.health()}>
      <div data-slot="egress-head">
        <span data-slot="egress-dot" aria-hidden="true" />
        <button
          type="button"
          data-slot="egress-address"
          dir="ltr"
          aria-pressed={revealed()}
          title={language.t(revealed() ? "session.egress.address.hide" : "session.egress.address.show")}
          disabled={!ip()}
          onClick={() => setRevealed((value) => !value)}
        >
          {ip()
            ? revealed()
              ? ip()
              : maskAddress(ip()!)
            : language.t(failure() ? "session.egress.notConnected" : "session.egress.unknown")}
        </button>
        <Show when={egress.latency()}>
          {(ms) => <span data-slot="egress-ms">{language.t("session.egress.latency", { ms: String(ms()) })}</span>}
        </Show>
        <Show when={!working()} fallback={<Loader data-slot="egress-loader" width={16} height={16} />}>
          <IconButton
            data-action="egress-refresh"
            variant="ghost-muted"
            size="small"
            aria-label={language.t("session.egress.newAddress")}
            title={language.t("session.egress.newAddress")}
            icon={<Icon name="refresh" size="small" />}
            onClick={() => void egress.refresh().catch(fail(language.t("session.egress.refresh")))}
          />
        </Show>
        <IconButton
          data-action="egress-public-feed"
          variant="ghost-muted"
          size="small"
          aria-label={language.t("session.egress.publicFeed")}
          title={language.t("session.egress.publicFeed")}
          icon={<Icon name="plus" size="small" />}
          disabled={working()}
          onClick={() => void egress.publicFeed("all").catch(fail(language.t("session.egress.publicFeed")))}
        />
      </div>

      <Show when={failure()}>
        {(text) => (
          <p data-slot="egress-error" role="status">
            {text()}
          </p>
        )}
      </Show>

      <div data-slot="egress-modes" role="radiogroup" aria-label={language.t("session.egress.connection")}>
        <button
          type="button"
          role="radio"
          data-slot="egress-mode"
          aria-checked={isDirectActive()}
          onClick={() => {
            setMode("ipv6")
            void egress.select({ mode: "ipv6" }).catch(() => egress.reset().catch(fail(language.t("session.egress.mode.ipv6"))))
          }}
        >
          {language.t("session.egress.mode.ipv6")}
        </button>
        <button
          type="button"
          role="radio"
          data-slot="egress-mode"
          aria-checked={!isDirectActive() && mode() === "custom"}
          onClick={() => choose("custom")}
        >
          {language.t("session.egress.mode.custom")}
        </button>
        <Menu gutter={6} modal={false} placement="bottom-start">
          <Menu.Trigger
            as="button"
            type="button"
            data-slot="egress-mode"
            aria-checked={isDeprecatedMode()}
            aria-label={language.t("session.egress.mode.deprecated")}
            class="inline-flex items-center gap-1"
          >
            <span>
              {isDeprecatedMode()
                ? language.t(`session.egress.mode.${mode() as DeprecatedMode}`)
                : language.t("session.egress.mode.deprecated")}
            </span>
            <Icon name="chevron-down" size="small" />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content class="!min-w-0">
              <Menu.RadioGroup
                value={isDeprecatedMode() ? mode() : ""}
                onChange={(value) => {
                  if ((DEPRECATED_MODES as readonly string[]).includes(value)) {
                    choose(value as DeprecatedMode)
                  }
                }}
              >
                <For each={DEPRECATED_MODES}>
                  {(item) => (
                    <Menu.RadioItem value={item} class="!gap-6" closeOnSelect>
                      <span>{language.t(`session.egress.mode.${item}`)}</span>
                    </Menu.RadioItem>
                  )}
                </For>
              </Menu.RadioGroup>
            </Menu.Content>
          </Menu.Portal>
        </Menu>
      </div>

      <Show when={mode() === "tor"}>
        <div data-slot="egress-option-row">
          <span>{language.t("session.egress.torBridges")}</span>
          <Switch
            checked={torBridges()}
            aria-label={language.t("session.egress.torBridges")}
            onChange={(enabled) => {
              void egress
                .select({ mode: "tor", bridges: enabled })
                .catch(fail(language.t("session.egress.torBridges")))
            }}
          />
        </div>
      </Show>

      <Show when={mode() === "warp"}>
        <div data-slot="egress-option-row">
          <span>{language.t("session.egress.warpPool")}</span>
          <Menu gutter={6} modal={false} placement="bottom-end">
            <Menu.Trigger
              as={Button}
              variant="ghost-muted"
              size="normal"
              class="justify-start ![font-weight:440]"
              aria-label={language.t("session.egress.warpPool")}
            >
              <span class="truncate leading-5">
                {warpPoolSize() === 1
                  ? language.t("session.egress.warpPool.single")
                  : language.t("session.egress.warpPool.multi", { count: String(warpPoolSize()) })}
              </span>
              <span class="-ms-0.5 -me-1 flex shrink-0">
                <Icon name="chevron-down" />
              </span>
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Content class="!min-w-0">
                <Menu.RadioGroup
                  value={String(warpPoolSize())}
                  onChange={(value) => {
                    const count = Number(value)
                    if (!Number.isFinite(count)) return
                    void egress.configure({ warpPoolSize: count }).catch(fail(language.t("session.egress.warpPool")))
                  }}
                >
                  <For each={WARP_POOL_SIZES}>
                    {(count) => (
                      <Menu.RadioItem value={String(count)} class="!gap-6" closeOnSelect>
                        <span>
                          {count === 1
                            ? language.t("session.egress.warpPool.single")
                            : language.t("session.egress.warpPool.multi", { count: String(count) })}
                        </span>
                      </Menu.RadioItem>
                    )}
                  </For>
                </Menu.RadioGroup>
              </Menu.Content>
            </Menu.Portal>
          </Menu>
        </div>
      </Show>

      <div data-slot="egress-options">
        <Show when={supportsCountry()}>
          <div data-slot="egress-option-row">
            <span>{language.t("session.egress.country")}</span>
            <Menu gutter={6} modal={false} placement="bottom-end">
              <Menu.Trigger
                as={Button}
                variant="ghost-muted"
                size="normal"
                class="justify-start ![font-weight:440]"
                aria-label={language.t("session.egress.country")}
              >
                <CountryFlag code={country()} />
                <span class="truncate leading-5">{countryLabel(country())}</span>
                <span class="-ms-0.5 -me-1 flex shrink-0">
                  <Icon name="chevron-down" />
                </span>
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Content class="!min-w-0">
                  <Menu.RadioGroup value={country()} onChange={(value) => selectCountry(value as CountryCode)}>
                    <For each={EGRESS_COUNTRIES}>
                      {(item) => (
                        <Menu.RadioItem value={item.code} class="!gap-6" closeOnSelect>
                          <span class="flex items-center gap-2">
                            <CountryFlag code={item.code} />
                            <span>{countryLabel(item.code)}</span>
                          </span>
                        </Menu.RadioItem>
                      )}
                    </For>
                  </Menu.RadioGroup>
                </Menu.Content>
              </Menu.Portal>
            </Menu>
          </div>
        </Show>

        <div data-slot="egress-option-row">
          <span class="flex items-center gap-1.5">
            <span>{language.t("session.egress.standby")}</span>
            <Show when={standbyProvider() && standbyReady()}>
              <span
                class="inline-block size-1.5 rounded-full bg-[var(--v2-state-fg-success)]"
                aria-hidden="true"
              />
            </Show>
          </span>
          <Menu gutter={6} modal={false} placement="bottom-end">
            <Menu.Trigger
              as={Button}
              variant="ghost-muted"
              size="normal"
              class="justify-start ![font-weight:440]"
              aria-label={language.t("session.egress.standby")}
            >
              <span class="truncate leading-5">
                {standbyProvider()
                  ? language.t(`session.egress.mode.${standbyProvider() as StandbyMode}`)
                  : language.t("session.egress.standby.off")}
              </span>
              <span class="-ms-0.5 -me-1 flex shrink-0">
                <Icon name="chevron-down" />
              </span>
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Content class="!min-w-0">
                <Menu.RadioGroup
                  value={standbyProvider()}
                  onChange={(value) => {
                    const next = value ? (value as StandbyMode) : null
                    void egress
                      .configure({ standbyProvider: next })
                      .catch(fail(language.t("session.egress.standby")))
                  }}
                >
                  <Menu.RadioItem value="" class="!gap-6" closeOnSelect>
                    <span>{language.t("session.egress.standby.off")}</span>
                  </Menu.RadioItem>
                  <For each={STANDBY_MODES.filter((item) => item !== mode())}>
                    {(item) => (
                      <Menu.RadioItem value={item} class="!gap-6" closeOnSelect>
                        <span>{language.t(`session.egress.mode.${item}`)}</span>
                      </Menu.RadioItem>
                    )}
                  </For>
                </Menu.RadioGroup>
              </Menu.Content>
            </Menu.Portal>
          </Menu>
        </div>

        <div data-slot="egress-option-row">
          <span>{language.t("session.egress.autoRotate")}</span>
          <Switch
            checked={autoRotate429()}
            aria-label={language.t("session.egress.autoRotate")}
            onChange={(enabled) => {
              void egress
                .configure({ autoRotate429: enabled })
                .catch(fail(language.t("session.egress.autoRotate")))
            }}
          />
        </div>

        <div data-slot="egress-option-row">
          <span>{language.t("session.egress.autoRenew")}</span>
          <Switch
            checked={autoRenewEnabled()}
            aria-label={language.t("session.egress.autoRenew")}
            onChange={(enabled) => setAutoRenewEnabled(enabled)}
          />
        </div>
      </div>

      <div class="rounded-lg border border-v2-border-border-muted bg-v2-background-bg-layer-01/60 p-2.5 flex flex-col gap-2 text-[12px]">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <span class="font-[530] text-v2-text-text-base">{language.t("session.egress.support.title")}</span>
            <Show when={egress.support()}>
              {(info) => (
                <span
                  class={
                    info().vpnDetected
                      ? "text-v2-state-fg-danger font-[500]"
                      : info().supported
                        ? "text-v2-state-fg-success font-[500]"
                        : "text-v2-state-fg-warning font-[500]"
                  }
                >
                  {info().vpnDetected
                    ? language.t("session.egress.support.vpnBlocked")
                    : info().supported
                      ? language.t("session.egress.support.supported")
                      : language.t("session.egress.support.needsSetup")}
                </span>
              )}
            </Show>
          </div>
          <div class="flex items-center gap-1">
            <Show when={egress.support()?.vpnDetected}>
              <Button variant="ghost" size="small" onClick={openVpnDialog}>
                {language.t("session.egress.support.whyVpn")}
              </Button>
            </Show>
            <Button
              variant="ghost-muted"
              size="small"
              disabled={egress.checkingSupport()}
              onClick={() => void egress.checkSupport().catch(fail(language.t("session.egress.support.title")))}
            >
              {egress.checkingSupport()
                ? language.t("session.egress.support.checking")
                : language.t("session.egress.support.check")}
            </Button>
          </div>
        </div>

        <Show when={egress.support()}>
          {(info) => (
            <div class="flex flex-col gap-1.5 text-v2-text-text-muted">
              <For each={info().reasons}>
                {(reason) => <div class="leading-snug">• {reason}</div>}
              </For>
              <Show when={!info().ipv6Enabled && info().enableCommand ? info().enableCommand : null}>
                {(cmd) => (
                  <div class="mt-1 flex flex-col gap-1.5 rounded-md border border-v2-border-border-muted bg-v2-background-bg-base p-2">
                    <code class="font-mono text-[11px] break-all text-v2-text-text-base">{cmd()}</code>
                    <div class="flex items-center justify-end gap-1.5">
                      <Button
                        variant="ghost-muted"
                        size="small"
                        onClick={() => {
                          void navigator.clipboard?.writeText(cmd())
                          showToast({ title: language.t("session.egress.support.copied") })
                        }}
                      >
                        {language.t("session.egress.support.copy")}
                      </Button>
                      <Button
                        variant="contrast"
                        size="small"
                        disabled={egress.checkingSupport()}
                        onClick={() =>
                          void egress
                            .enableIpv6(info().disabledAdapters[0])
                            .then((next) => {
                              if (next.ipv6Enabled) void egress.select({ mode: "ipv6" }).catch(() => undefined)
                            })
                            .catch(fail(language.t("session.egress.support.enableIpv6")))
                        }
                      >
                        {language.t("session.egress.support.enableIpv6")}
                      </Button>
                    </div>
                  </div>
                )}
              </Show>
            </div>
          )}
        </Show>
      </div>

      <Show when={mode() === "custom"}>
        <form
          data-slot="egress-field"
          onSubmit={(event) => {
            event.preventDefault()
            const target = url().trim()
            if (target) void egress.connect(target).catch(fail(language.t("session.egress.proxy.connect")))
          }}
        >
          <input
            value={url()}
            placeholder={language.t("session.egress.proxy.placeholder")}
            aria-label={language.t("session.egress.proxy.placeholder")}
            spellcheck={false}
            onInput={(event) => setUrl(event.currentTarget.value)}
          />
          <button type="submit" disabled={!url().trim()}>
            {language.t("session.egress.proxy.connect")}
          </button>
        </form>
      </Show>

      <div data-slot="egress-saved">
        <For each={profiles.profiles()}>
          {(profile) => (
            <span data-slot="egress-chip" data-current={profiles.matches(profile, mode(), url()) ? "" : undefined}>
              <button
                type="button"
                title={profile.url ?? language.t(`session.egress.mode.${profile.mode}`)}
                onClick={() => profiles.connect(profile)}
              >
                {profile.name}
              </button>
              <button
                type="button"
                data-slot="egress-chip-remove"
                aria-label={language.t("session.egress.profile.remove", { name: profile.name })}
                onClick={() => profiles.remove(profile.name)}
              >
                <Icon name="xmark-small" size="small" />
              </button>
            </span>
          )}
        </For>
        <form
          data-slot="egress-save"
          onSubmit={(event) => {
            event.preventDefault()
            profiles.save(name(), mode(), url(), mode() === "tor" ? torBridges() : undefined)
            setName("")
          }}
        >
          <input
            value={name()}
            placeholder={language.t("session.egress.profile.name")}
            aria-label={language.t("session.egress.profile.name")}
            onInput={(event) => setName(event.currentTarget.value)}
          />
        </form>
      </div>
    </div>
  )
}

export function maskAddress(ip: string) {
  return ip.replace(/[0-9a-fA-F]/g, "•")
}
