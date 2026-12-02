export * as FreebuffTranslate from "./translate.js"

import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"

export type FreebuffBlock =
  | {
      readonly type: "text"
      readonly content: string
      readonly textType?: "reasoning" | "text"
      readonly status?: "running" | "complete"
    }
  | {
      readonly type: "tool"
      readonly toolCallId?: string
      readonly toolName: string
      readonly input?: unknown
      readonly output?: string
      readonly outputRaw?: unknown
    }
  | {
      readonly type: "agent"
      readonly agentId?: string
      readonly agentName?: string
      readonly agentType?: string
      readonly content?: string
      readonly status?: string
      readonly blocks?: readonly FreebuffBlock[]
    }
  | {
      readonly type: "plan"
      readonly content: string
    }
  | {
      readonly type: string
      readonly content?: string
      readonly [key: string]: unknown
    }

export type FreebuffChatMessage = {
  readonly id: string
  readonly variant: "ai" | "user" | "agent" | "error" | string
  readonly content: string
  readonly blocks?: readonly FreebuffBlock[]
  readonly timestamp?: string
  readonly isComplete?: boolean
  readonly userError?: string
}

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function firstString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === "string" && v.trim().length > 0) return v.trim()
  }
  return undefined
}

function stringifyOutput(output: unknown, outputRaw: unknown): string {
  if (typeof output === "string") return output
  if (typeof outputRaw === "string") return outputRaw
  if (outputRaw !== undefined) {
    try {
      return JSON.stringify(outputRaw, null, 2)
    } catch {
      return String(outputRaw)
    }
  }
  return ""
}

/**
 * Maps Freebuff CLI tool names + inputs to OpenCode's native tool names and
 * `toolInput` schema so they render as native OpenCode tool cards (shell, read,
 * edit, write, grep, glob, list, websearch, webfetch, subagent, todowrite).
 */
export function mapToolToOpenCode(
  rawName: string,
  rawInput: unknown,
): { toolName: string; input: Record<string, unknown> } {
  const input = asObj(rawInput)
  switch (rawName) {
    case "run_terminal_command":
    case "bash":
    case "shell": {
      const command = firstString(input.command, input.cmd) ?? ""
      const description = firstString(input.description, input.explanation)
      return {
        toolName: "shell",
        input: {
          command,
          ...(description ? { description } : {}),
        },
      }
    }
    case "read_files":
    case "read_file":
    case "read": {
      const paths = Array.isArray(input.paths) ? input.paths.filter((p): p is string => typeof p === "string") : []
      const path = firstString(input.path, input.filePath, paths[0]) ?? ""
      return {
        toolName: "read",
        input: {
          path,
          ...(typeof input.offset === "number" ? { offset: input.offset } : {}),
          ...(typeof input.limit === "number" ? { limit: input.limit } : {}),
        },
      }
    }
    case "read_subtree":
    case "list_directory":
    case "list": {
      const paths = Array.isArray(input.paths) ? input.paths.filter((p): p is string => typeof p === "string") : []
      const path = firstString(input.path, input.dir, paths[0]) ?? "."
      return { toolName: "list", input: { path } }
    }
    case "glob":
    case "find_files": {
      const pattern = firstString(input.pattern, input.glob, input.prompt) ?? "*"
      const path = firstString(input.path, input.cwd)
      return {
        toolName: "glob",
        input: {
          pattern,
          ...(path ? { path } : {}),
        },
      }
    }
    case "code_search":
    case "grep": {
      const pattern = firstString(input.pattern, input.query) ?? ""
      const path = firstString(input.cwd, input.path)
      const include = firstString(input.flags, input.include)
      return {
        toolName: "grep",
        input: {
          pattern,
          ...(path ? { path } : {}),
          ...(include ? { include } : {}),
        },
      }
    }
    case "str_replace":
    case "edit_file":
    case "edit": {
      const path = firstString(input.path, input.filePath) ?? ""
      const replacements = Array.isArray(input.replacements) ? input.replacements : []
      const firstRep = asObj(replacements[0])
      const oldString = firstString(input.oldString, input.old, firstRep.old)
      const newString = firstString(input.newString, input.new, firstRep.new)
      return {
        toolName: "edit",
        input: {
          path,
          ...(oldString !== undefined ? { oldString } : {}),
          ...(newString !== undefined ? { newString } : {}),
        },
      }
    }
    case "write_file":
    case "create_file":
    case "write": {
      const path = firstString(input.path, input.filePath) ?? ""
      const content = typeof input.content === "string" ? input.content : undefined
      return {
        toolName: "write",
        input: {
          path,
          ...(content !== undefined ? { content } : {}),
        },
      }
    }
    case "web_search":
    case "websearch": {
      const query = firstString(input.query, input.q) ?? ""
      return { toolName: "websearch", input: { query } }
    }
    case "read_docs":
    case "fetch_url":
    case "webfetch": {
      const url = firstString(input.url, input.libraryTitle) ?? ""
      const query = firstString(input.topic, input.query)
      return {
        toolName: "webfetch",
        input: {
          url,
          ...(query ? { query } : {}),
        },
      }
    }
    case "spawn_agents":
    case "spawn_agent_inline": {
      const agents = Array.isArray(input.agents) ? input.agents : []
      const firstAgent = asObj(agents[0])
      const agent = firstString(input.agent_type, firstAgent.agent_type, input.agent) ?? "subagent"
      const description = firstString(input.prompt, firstAgent.prompt, input.description)
      return {
        toolName: "subagent",
        input: {
          agent,
          ...(description ? { description } : {}),
        },
      }
    }
    case "write_todos":
    case "todo_write":
    case "todowrite": {
      return { toolName: "todowrite", input }
    }
    default:
      return { toolName: rawName, input }
  }
}

type FlatItem =
  | { readonly kind: "reasoning"; readonly key: string; readonly text: string }
  | { readonly kind: "text"; readonly key: string; readonly text: string }
  | {
      readonly kind: "tool"
      readonly key: string
      readonly toolCallId: string
      readonly toolName: string
      readonly input: Record<string, unknown>
      readonly hasOutput: boolean
      readonly output: string
    }

function flattenToTimeline(
  blocks: readonly FreebuffBlock[] | undefined,
  prefix = "b",
  skipToolCallIds?: ReadonlySet<string>,
): FlatItem[] {
  const items: FlatItem[] = []
  if (!blocks) return items

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!
    const key = `${prefix}-${i}`

    if (block.type === "text" && typeof block.content === "string") {
      if (block.content.length === 0) continue
      items.push({
        kind: block.textType === "reasoning" ? "reasoning" : "text",
        key,
        text: block.content,
      })
      continue
    }

    if (block.type === "plan" && typeof block.content === "string" && block.content.length > 0) {
      items.push({ kind: "text", key, text: block.content })
      continue
    }

    if (block.type === "tool" && typeof block.toolName === "string") {
      // Unanswered ask_user is handed off interactively to OpenCode's native `question` tool in pty-sessions.ts.
      if (block.toolName === "ask_user" && block.output === undefined && block.outputRaw === undefined) {
        continue
      }
      const mapped = mapToolToOpenCode(block.toolName, block.input)
      const toolCallId =
        typeof block.toolCallId === "string" && block.toolCallId.trim().length > 0
          ? block.toolCallId.trim()
          : `freebuff-tool-${key}`
      const hasOutput = block.output !== undefined || block.outputRaw !== undefined
      items.push({
        kind: "tool",
        key,
        toolCallId,
        toolName: mapped.toolName,
        input: mapped.input,
        hasOutput,
        output: hasOutput ? stringifyOutput(block.output, block.outputRaw) : "",
      })
      continue
    }

    if (block.type === "ask-user") {
      const answers = Array.isArray(block.answers) ? block.answers : undefined
      // Unanswered ask-user is handled interactively by OpenCode's native `question` tool in pty-sessions.ts.
      if (!answers && block.skipped !== true) continue
      const toolCallId =
        typeof block.toolCallId === "string" && block.toolCallId.trim().length > 0
          ? block.toolCallId.trim()
          : `freebuff-ask-${key}`
      if (skipToolCallIds?.has(toolCallId)) continue
      items.push({
        kind: "tool",
        key,
        toolCallId,
        toolName: "ask_user",
        input: {
          questions: Array.isArray(block.questions) ? block.questions : [],
          ...(answers ? { answers } : {}),
          ...(typeof block.skipped === "boolean" ? { skipped: block.skipped } : {}),
        },
        hasOutput: true,
        output: answers ? JSON.stringify({ answers, skipped: block.skipped === true }) : "",
      })
      continue
    }

    if (block.type === "image" && typeof block.image === "string" && block.image.length > 0) {
      const mediaType = typeof block.mediaType === "string" && block.mediaType ? block.mediaType : "image/png"
      const src = block.image.startsWith("data:") || block.image.startsWith("http")
        ? block.image
        : `data:${mediaType};base64,${block.image}`
      items.push({
        kind: "tool",
        key,
        toolCallId: `freebuff-img-${key}`,
        toolName: "generate_image",
        input: {
          ...(typeof block.filename === "string" ? { filename: block.filename } : {}),
          mediaType,
        },
        hasOutput: true,
        output: JSON.stringify({ imageUrl: src, mediaType, filename: block.filename }),
      })
      continue
    }

    if (block.type === "agent") {
      const nestedBlocks = Array.isArray(block.blocks) ? (block.blocks as readonly FreebuffBlock[]) : undefined
      if (nestedBlocks && nestedBlocks.length > 0) {
        items.push(...flattenToTimeline(nestedBlocks, key))
      } else if (typeof block.content === "string" && block.content.length > 0) {
        items.push({ kind: "text", key, text: block.content })
      }
    }
  }

  return items
}

/**
 * Stateful chronological translator: converts successive snapshots of a Freebuff
 * `ChatMessage` from `chat-messages.json` into native AI SDK `LanguageModelV3StreamPart`s
 * (reasoning, text, and provider-executed OpenCode tool-call / tool-result cards).
 */
export function createDeltaTranslator(skipToolCallIds?: ReadonlySet<string>) {
  const emittedTextByKey = new Map<string, string>()
  const emittedToolCalls = new Map<string, { toolName: string; settled: boolean }>()
  let activeFragment: { kind: "text" | "reasoning"; id: string; key: string } | undefined
  let fragmentSeq = 0

  const closeActiveFragment = (parts: LanguageModelV3StreamPart[]) => {
    if (!activeFragment) return
    parts.push({
      type: activeFragment.kind === "reasoning" ? "reasoning-end" : "text-end",
      id: activeFragment.id,
    })
    activeFragment = undefined
  }

  return {
    update(message: FreebuffChatMessage): LanguageModelV3StreamPart[] {
      const parts: LanguageModelV3StreamPart[] = []
      const timeline =
        message.blocks && message.blocks.length > 0
          ? flattenToTimeline(message.blocks, "b", skipToolCallIds)
          : message.content
            ? ([{ kind: "text", key: "root-content", text: message.content }] satisfies FlatItem[])
            : []

      for (const item of timeline) {
        if (item.kind === "reasoning" || item.kind === "text") {
          const prev = emittedTextByKey.get(item.key) ?? ""
          if (item.text.length <= prev.length) continue
          const delta = item.text.startsWith(prev) ? item.text.slice(prev.length) : item.text
          if (delta.length === 0) continue

          if (!activeFragment || activeFragment.kind !== item.kind || activeFragment.key !== item.key) {
            closeActiveFragment(parts)
            const id = `freebuff-${item.kind}-${fragmentSeq++}`
            parts.push({ type: item.kind === "reasoning" ? "reasoning-start" : "text-start", id })
            activeFragment = { kind: item.kind, id, key: item.key }
          }
          parts.push({
            type: item.kind === "reasoning" ? "reasoning-delta" : "text-delta",
            id: activeFragment.id,
            delta,
          })
          emittedTextByKey.set(item.key, item.text)
          continue
        }

        if (item.kind === "tool") {
          let state = emittedToolCalls.get(item.toolCallId)
          if (!state) {
            closeActiveFragment(parts)
            parts.push({
              type: "tool-call",
              toolCallId: item.toolCallId,
              toolName: item.toolName,
              input: JSON.stringify(item.input),
              providerExecuted: true,
            })
            state = { toolName: item.toolName, settled: false }
            emittedToolCalls.set(item.toolCallId, state)
          }
          if (item.hasOutput && !state.settled) {
            parts.push({
              type: "tool-result",
              toolCallId: item.toolCallId,
              toolName: state.toolName,
              result: item.output,
            })
            state.settled = true
          }
        }
      }

      return parts
    },
    closeOpen(): LanguageModelV3StreamPart[] {
      const parts: LanguageModelV3StreamPart[] = []
      closeActiveFragment(parts)
      return parts
    },
    finish(): LanguageModelV3StreamPart[] {
      const parts: LanguageModelV3StreamPart[] = []
      closeActiveFragment(parts)
      // Settle any provider-executed tool call that completed without an explicit output string.
      for (const [toolCallId, state] of emittedToolCalls) {
        if (state.settled) continue
        parts.push({
          type: "tool-result",
          toolCallId,
          toolName: state.toolName,
          result: "",
        })
        state.settled = true
      }
      parts.push({
        type: "finish",
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 0, text: 0, reasoning: 0 },
        },
      })
      return parts
    },
  }
}
