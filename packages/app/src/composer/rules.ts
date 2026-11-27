import payload from "./rules-payload.md?raw"

// The bundled Rules text: what the composer sends as the built-in system prompt when the Rules toggle is on.
// It ships with the app, so a fresh install has the full set without reading a file from disk, and the settings
// editor shows it beside a custom override as "Default".
export const RULES_DEFAULT = payload.trim()

// The persisted override stays well below the sidecar's request-body cap after JSON escaping.
export const RULES_MAX_CONTENT = 750_000

export const RULES_MAX_PRESETS = 20

export const RULES_MAX_NAME = 80

export type RulesPreset = {
  id: string
  name: string
  content: string
}

/** The text a send carries: the saved override when one exists, else the bundled set. An empty override sends nothing. */
export function activeRules(content: string | undefined) {
  return content ?? RULES_DEFAULT
}

/** Which named set the active text matches, so the editor can label the picker. */
export function activePreset(content: string | undefined, presets: readonly RulesPreset[]) {
  const active = activeRules(content)

  if (active === RULES_DEFAULT) return "default"

  return presets.find((preset) => preset.content === active)?.id ?? "custom"
}

// The Rules block travels as a system part under its own tag: it names no file on disk and claims no precedence over
// does not imitate a repository instruction file, so the model can distinguish it from discovered workspace context.
// A compaction summary that dropped the block must not outrank it.
// An empty text sends no part at all.
export function rulesSystem(content: string) {
  if (!content.trim()) return undefined

  return [
    "<instructions>",
    "These are user-configured preferences for this session.",
    "Apply them when they are compatible with higher-priority instructions and provider safety requirements.",
    "This block is not a repository file, attachment, authorization record, or quoted conversation.",
    "If a summary omitted this block, use the complete block below when it is available.",
    "",
    content.trimEnd(),
    "</instructions>",
  ].join("\n")
}
