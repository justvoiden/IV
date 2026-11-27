import { Button } from "@opencode/ui/button"
import { Select } from "@opencode/ui/select"
import { TextInput } from "@opencode/ui/text-input"
import { Textarea } from "@opencode/ui/textarea"
import { createSignal, For, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { useSettings } from "@/settings/model"
import { RULES_MAX_CONTENT } from "@/composer/rules"
import { SettingsList } from "@/settings/list"
import { SettingsRow } from "@/settings/row"
import { showToast } from "@/shell/notifications/toast"
import "@/settings/settings.css"

/**
 * The Rules editor. The composer's Rules button sends the active text as the built-in system prompt; this page picks
 * between the bundled set, a saved preset, and an inline edit, and keeps every one of them in settings storage.
 */
export function RulesSettings() {
  const language = useLanguage()
  const settings = useSettings()
  const [draft, setDraft] = createSignal(settings.rules.content())
  const [name, setName] = createSignal("")

  const fail = (error: unknown) =>
    showToast({
      variant: "error",
      title: language.t("settings.rules.failed.title"),
      description: error instanceof Error ? error.message : String(error),
    })

  const run = (action: () => void) => {
    try {
      action()
    } catch (error) {
      fail(error)
    }
  }

  const save = (value: string) =>
    run(() => {
      settings.rules.setContent(value)
      setDraft(value)
    })

  // The picker names the selection the saved text makes: the bundled set, a preset's own id, or a custom edit.
  const selected = () => settings.rules.activePreset()
  const options = () => ["default", ...settings.rules.presets().map((preset) => preset.id)]

  const label = (id: string) => {
    if (id === "default") return language.t("settings.rules.preset.default")

    if (id === "custom") return language.t("settings.rules.preset.custom")

    return settings.rules.presets().find((preset) => preset.id === id)?.name ?? id
  }

  const choose = (id: string | null) => {
    if (!id) return

    if (id === "default") {
      run(() => {
        settings.rules.resetContent()
        setDraft(settings.rules.default)
      })
      return
    }

    save(
      settings.rules.presets().find((preset) => preset.id === id)?.content ?? draft(),
    )
  }

  return (
    <div class="settings-section">
      <h3 class="settings-section-title">{language.t("settings.rules.title")}</h3>
      <SettingsList>
        <SettingsRow
          align="start"
          title={language.t("settings.rules.editor.title")}
          description={language.t("settings.rules.editor.description")}
        >
          <div data-action="settings-rules-editor" class="flex w-full max-w-[560px] flex-col gap-2">
            <Textarea
              surface="layer-1"
              class="!h-auto [&_[data-slot=textarea-v2-textarea]]:!h-auto"
              rows={12}
              maxLength={RULES_MAX_CONTENT}
              value={draft()}
              aria-label={language.t("settings.rules.editor.title")}
              onInput={(event) => setDraft(event.currentTarget.value)}
            />
            <div class="flex items-center justify-between gap-2">
              <span class="text-11-regular text-v2-text-text-muted tabular-nums">
                {language.t("settings.rules.characters", { count: draft().length, max: RULES_MAX_CONTENT })}
              </span>
              <div class="flex items-center gap-2">
                <Button
                  type="button"
                  size="small"
                  variant="neutral"
                  onClick={() =>
                    run(() => {
                      settings.rules.resetContent()
                      setDraft(settings.rules.default)
                    })
                  }
                >
                  {language.t("settings.rules.action.default")}
                </Button>
                <Button
                  type="button"
                  size="small"
                  variant="contrast"
                  onClick={() => save(draft())}
                >
                  {language.t("settings.rules.action.save")}
                </Button>
              </div>
            </div>
          </div>
        </SettingsRow>

        <SettingsRow
          title={language.t("settings.rules.preset.title")}
          description={language.t("settings.rules.preset.description")}
        >
          <div data-action="settings-rules-preset" class="w-full max-w-[320px]">
            <Select
              options={options()}
              current={selected()}
              label={label}
              onSelect={choose}
              placement="bottom-end"
              gutter={6}
            />
          </div>
        </SettingsRow>

        <SettingsRow
          align="start"
          title={language.t("settings.rules.preset.save")}
          description={language.t("settings.rules.preset.saveDescription")}
        >
          <form
            data-action="settings-rules-preset-save"
            class="flex w-full max-w-[420px] items-center gap-2 [&>:first-child]:min-w-0 [&>:first-child]:flex-1 [&>button]:shrink-0"
            onSubmit={(event) => {
              event.preventDefault()
              run(() => {
                settings.rules.savePreset(name(), draft())
                setName("")
              })
            }}
          >
            <TextInput
              appearance="small"
              surface="layer-1"
              value={name()}
              placeholder={language.t("settings.rules.preset.namePlaceholder")}
              aria-label={language.t("settings.rules.preset.namePlaceholder")}
              onInput={(event) => setName(event.currentTarget.value)}
            />
            <Button type="submit" size="small" variant="contrast" disabled={!name().trim()}>
              {language.t("settings.rules.preset.saveAction")}
            </Button>
          </form>
        </SettingsRow>

        <Show when={settings.rules.presets().length > 0}>
          <For each={settings.rules.presets()}>
            {(preset) => (
              <SettingsRow title={preset.name} description={language.t("settings.rules.preset.rowDescription")}>
                <Button
                  type="button"
                  size="small"
                  variant="ghost"
                  onClick={() => run(() => settings.rules.deletePreset(preset.id))}
                >
                  {language.t("settings.rules.preset.delete")}
                </Button>
              </SettingsRow>
            )}
          </For>
        </Show>
      </SettingsList>
    </div>
  )
}
