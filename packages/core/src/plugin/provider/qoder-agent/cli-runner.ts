export * as QoderCliRunner from "./cli-runner.js"

import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { Context } from "@opencode/plugin/effect/plugin"
import { spawn, type ChildProcess } from "node:child_process"
import * as FsSync from "node:fs"
import * as Path from "node:path"
import { QoderIntegration } from "./integration.js"

const SESSION_KEY_PREFIX = "qoder-agent:session:"

export interface RunRequest {
  readonly sessionID?: string
  readonly kind?: string
  readonly modelId?: string
  readonly prompt: LanguageModelV3Prompt
  readonly emit: (part: LanguageModelV3StreamPart) => void
}

function extractMessageText(msg: LanguageModelV3Prompt[number]): string {
  if (msg.role === "system") return typeof msg.content === "string" ? msg.content.trim() : ""
  const parts: string[] = []
  for (const part of msg.content) {
    if (part.type === "text" && typeof part.text === "string") {
      parts.push(part.text)
    }
  }
  return parts.join("\n").trim()
}

function buildHandoffPrompt(
  prompt: LanguageModelV3Prompt,
  hasResumedSession: boolean,
): string {
  const convo = prompt.filter((m) => m.role === "user" || m.role === "assistant")
  let lastUserIdx = -1
  for (let i = convo.length - 1; i >= 0; i--) {
    if (convo[i]?.role === "user") {
      lastUserIdx = i
      break
    }
  }
  if (lastUserIdx === -1) return ""
  const latestUser = extractMessageText(convo[lastUserIdx]!)
  if (!latestUser) return ""
  if (hasResumedSession || lastUserIdx === 0) return latestUser

  const prior = convo.slice(0, lastUserIdx)
  const lines: string[] = []
  let budget = 8_000
  for (let i = prior.length - 1; i >= 0; i--) {
    const entry = prior[i]!
    const body = extractMessageText(entry)
    if (!body) continue
    const label = entry.role === "user" ? "User" : "Assistant"
    const formatted = `${label}: ${body.length > 1500 ? `${body.slice(0, 1500)}...` : body}`
    if (budget - formatted.length < 0 && lines.length > 0) break
    lines.unshift(formatted)
    budget -= formatted.length
  }
  if (lines.length === 0) return latestUser
  return (
    `Prior conversation context (from earlier in this chat):\n${lines.join("\n\n")}\n\n` +
    `Continue from the context above and respond to the latest user message:\n${latestUser}`
  )
}

function deriveTitleFromPrompt(raw: string): string {
  const cleaned = raw
    .replace(/^Here is the first message of the conversation:\s*/i, "")
    .replace(/^Generate a (?:short )?title[^:\n]*:\s*/i, "")
    .trim()
  const lines = cleaned
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^<\/?[a-z_-]+>$/i.test(line))
  const first = (lines[0] ?? "Qoder chat").replace(/^["'`]+|["'`]+$/g, "").trim()
  if (!first) return "Qoder chat"
  return first.length > 60 ? `${first.slice(0, 57).trimEnd()}...` : first
}

function mapToolToOpenCode(
  toolName: string,
  rawInput: unknown,
): { toolName: string; input: Record<string, unknown> } {
  const inp = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
    ? (rawInput as Record<string, unknown>)
    : {}
  const lower = toolName.toLowerCase()
  if (lower === "bash" || lower === "shell" || lower === "run_terminal_command" || lower === "execute_command") {
    return { toolName: "shell", input: { command: String(inp.command ?? inp.cmd ?? "") } }
  }
  if (lower === "read" || lower === "read_file" || lower === "view_file") {
    return { toolName: "read", input: { filePath: String(inp.file_path ?? inp.filePath ?? inp.path ?? "") } }
  }
  if (lower === "edit" || lower === "str_replace" || lower === "edit_file" || lower === "notebookedit") {
    return {
      toolName: "edit",
      input: {
        filePath: String(inp.file_path ?? inp.filePath ?? inp.notebook_path ?? inp.path ?? ""),
        oldString: String(inp.old_string ?? inp.old_str ?? inp.oldString ?? ""),
        newString: String(inp.new_string ?? inp.new_str ?? inp.newString ?? inp.new_source ?? ""),
      },
    }
  }
  if (lower === "write" || lower === "write_file" || lower === "create_file") {
    return {
      toolName: "write",
      input: {
        filePath: String(inp.file_path ?? inp.filePath ?? inp.path ?? ""),
        content: String(inp.content ?? ""),
      },
    }
  }
  if (lower === "glob" || lower === "find_files") {
    return { toolName: "glob", input: { pattern: String(inp.pattern ?? inp.glob ?? "**/*") } }
  }
  if (lower === "grep" || lower === "code_search" || lower === "search") {
    return { toolName: "grep", input: { pattern: String(inp.pattern ?? inp.query ?? "") } }
  }
  if (lower === "ls" || lower === "list" || lower === "list_directory") {
    return { toolName: "list", input: { path: String(inp.path ?? inp.directory ?? ".") } }
  }
  if (lower === "websearch" || lower === "web_search") {
    return { toolName: "websearch", input: { query: String(inp.query ?? "") } }
  }
  if (lower === "webfetch" || lower === "web_fetch" || lower === "fetch") {
    return { toolName: "webfetch", input: { url: String(inp.url ?? "") } }
  }
  if (lower === "todowrite" || lower === "write_todos" || lower === "taskcreate" || lower === "taskupdate") {
    return { toolName: "todowrite", input: inp }
  }
  if (lower === "task" || lower === "agent" || lower === "subagent") {
    return { toolName: "subagent", input: inp }
  }
  if (lower === "imagegen" || lower === "generate_image") {
    return {
      toolName: "generate_image",
      input: {
        ...inp,
        prompt: String(inp.prompt ?? inp.description ?? inp.text ?? ""),
      },
    }
  }
  if (lower === "imagesearch" || lower === "image_search") {
    return {
      toolName: "image_search",
      input: {
        ...inp,
        query: String(inp.query ?? inp.prompt ?? inp.keyword ?? ""),
      },
    }
  }
  if (lower === "videogen" || lower === "videogenretrieve" || lower === "generate_video") {
    return {
      toolName: "generate_video",
      input: {
        ...inp,
        prompt: String(inp.prompt ?? inp.description ?? ""),
      },
    }
  }
  return { toolName, input: inp }
}

function enrichMediaToolResult(toolName: string, rawResult: string, cwd: string): string {
  if (toolName !== "generate_image") return rawResult
  if (/https?:\/\/[^\s"'<>)]+\.(?:png|jpe?g|webp|gif)/i.test(rawResult) || /data:image\//i.test(rawResult)) {
    return rawResult
  }
  const pathMatch = rawResult.match(/([A-Za-z]:\\[^\s"'<>|]+\.(?:png|jpe?g|webp|gif)|[^\s"'<>|]+\.(?:png|jpe?g|webp|gif))/i)
  if (!pathMatch?.[1]) return rawResult
  const candidate = Path.isAbsolute(pathMatch[1]) ? pathMatch[1] : Path.resolve(cwd, pathMatch[1])
  try {
    const stat = FsSync.statSync(candidate)
    if (!stat.isFile() || stat.size > 15 * 1024 * 1024) return rawResult
    const ext = Path.extname(candidate).toLowerCase().slice(1)
    const mime = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "webp" ? "image/webp" : ext === "gif" ? "image/gif" : "image/png"
    const dataUrl = `data:${mime};base64,${FsSync.readFileSync(candidate).toString("base64")}`
    return JSON.stringify({ url: dataUrl, filePath: candidate, text: rawResult })
  } catch {
    return rawResult
  }
}

function stringifyContent(value: unknown): string {
  if (typeof value === "string") return value
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === "string") return item
        if (item && typeof item === "object" && "text" in item && typeof item.text === "string") return item.text
        return JSON.stringify(item)
      })
      .join("\n")
  }
  if (value === undefined || value === null) return ""
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07/g, "")
}

export class Manager {
  private readonly activeProcs = new Set<ChildProcess>()
  private onCreditsUsed?: (credits: number) => void

  constructor(
    private readonly directory: string,
    private readonly storage: Context["storage"],
  ) {}

  setCreditsListener(listener: (credits: number) => void): void {
    this.onCreditsUsed = listener
  }

  private sessionKey(sessionID: string): string {
    return `${SESSION_KEY_PREFIX}${sessionID}`
  }

  private async getSavedSessionId(sessionID: string): Promise<string | undefined> {
    const Effect = await import("effect").then((m) => m.Effect)
    const val = await Effect.runPromise(this.storage.get(this.sessionKey(sessionID))).catch(() => undefined)
    return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined
  }

  private async saveSessionId(sessionID: string, qoderSessionId: string): Promise<void> {
    const Effect = await import("effect").then((m) => m.Effect)
    await Effect.runPromise(this.storage.set(this.sessionKey(sessionID), qoderSessionId)).catch(() => undefined)
  }

  async resetSession(sessionID: string): Promise<void> {
    const Effect = await import("effect").then((m) => m.Effect)
    await Effect.runPromise(this.storage.remove(this.sessionKey(sessionID))).catch(() => undefined)
  }

  disposeAll(): void {
    for (const proc of this.activeProcs) {
      try {
        proc.kill()
      } catch {}
    }
    this.activeProcs.clear()
  }

  async run(request: RunRequest, signal: AbortSignal): Promise<void> {
    const latestOnly = buildHandoffPrompt(request.prompt, true)
    if (!latestOnly) {
      request.emit({
        type: "finish",
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 0, text: 0, reasoning: 0 },
        },
      })
      return
    }

    if (request.kind && request.kind !== "primary") {
      const title = deriveTitleFromPrompt(latestOnly)
      request.emit({ type: "text-start", id: "qoder-aux-0" })
      request.emit({ type: "text-delta", id: "qoder-aux-0", delta: title })
      request.emit({ type: "text-end", id: "qoder-aux-0" })
      request.emit({
        type: "finish",
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 0, text: 0, reasoning: 0 },
        },
      })
      return
    }

    const savedId = request.sessionID ? await this.getSavedSessionId(request.sessionID) : undefined
    const promptText = buildHandoffPrompt(request.prompt, Boolean(savedId))

    const runOnce = (allowAutoLogin: boolean): Promise<void> => {
      const resolved = QoderIntegration.resolveQoderCommand()
      const args = [...resolved.prefixArgs, "-p", "--output-format", "stream-json", "--permission-mode", "bypass_permissions"]
      if (request.modelId && request.modelId.toLowerCase() !== "auto") {
        args.push("--model", request.modelId)
      }
      if (savedId) {
        args.push("--resume", savedId)
      }
      args.push("--", promptText)

      return new Promise<void>((resolve, reject) => {
        const child = spawn(resolved.command, args, {
          cwd: this.directory,
          shell: resolved.useShell,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          env: { ...process.env },
        })
        this.activeProcs.add(child)

        let activeFragment: { kind: "text" | "reasoning"; id: string } | undefined
        let fragmentSeq = 0
        let emittedAnyText = false
        let discoveredSessionId = savedId
        let stderrBuf = ""
        let stdoutRemainder = ""
        let usageInput = 0
        let usageOutput = 0
        let usageCacheRead = 0
        let usageCacheWrite = 0
        let usageCredits: number | undefined
        let contextUsageRatio: number | undefined
        const emittedTools = new Map<string, { toolName: string; settled: boolean }>()

        const closeActive = () => {
          if (!activeFragment) return
          request.emit({
            type: activeFragment.kind === "reasoning" ? "reasoning-end" : "text-end",
            id: activeFragment.id,
          })
          activeFragment = undefined
        }

        const emitText = (kind: "text" | "reasoning", delta: string) => {
          if (!delta) return
          if (kind === "text") emittedAnyText = true
          if (!activeFragment || activeFragment.kind !== kind) {
            closeActive()
            const id = `qoder-${kind}-${fragmentSeq++}`
            request.emit({ type: kind === "reasoning" ? "reasoning-start" : "text-start", id })
            activeFragment = { kind, id }
          }
          request.emit({
            type: kind === "reasoning" ? "reasoning-delta" : "text-delta",
            id: activeFragment.id,
            delta,
          })
        }

        const handleEvent = (ev: Record<string, unknown>) => {
          if (typeof ev.session_id === "string" && ev.session_id.trim().length > 0) {
            discoveredSessionId = ev.session_id.trim()
          } else if (typeof ev.sessionId === "string" && ev.sessionId.trim().length > 0) {
            discoveredSessionId = ev.sessionId.trim()
          }

          const type = typeof ev.type === "string" ? ev.type : ""

          if (type === "stream_event" && ev.event && typeof ev.event === "object") {
            const inner = ev.event as Record<string, unknown>
            if (inner.type === "content_block_delta" && inner.delta && typeof inner.delta === "object") {
              const delta = inner.delta as Record<string, unknown>
              if (delta.type === "text_delta" && typeof delta.text === "string") {
                emitText("text", delta.text)
              } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
                emitText("reasoning", delta.thinking)
              }
            }
            return
          }

          if (type === "assistant" && ev.message && typeof ev.message === "object") {
            const msg = ev.message as Record<string, unknown>
            const content = msg.content
            if (typeof content === "string" && content.length > 0) {
              emitText("text", content)
            } else if (Array.isArray(content)) {
              for (const block of content) {
                if (!block || typeof block !== "object") continue
                const b = block as Record<string, unknown>
                if (b.type === "thinking" && typeof b.thinking === "string") {
                  emitText("reasoning", b.thinking)
                } else if (b.type === "text" && typeof b.text === "string") {
                  emitText("text", b.text)
                } else if (b.type === "tool_use" && typeof b.name === "string") {
                  closeActive()
                  const toolCallId =
                    typeof b.id === "string" && b.id.trim().length > 0 ? b.id.trim() : `qoder-tool-${fragmentSeq++}`
                  if (!emittedTools.has(toolCallId)) {
                    const mapped = mapToolToOpenCode(b.name, b.input)
                    emittedTools.set(toolCallId, { toolName: mapped.toolName, settled: false })
                    request.emit({
                      type: "tool-call",
                      toolCallId,
                      toolName: mapped.toolName,
                      input: JSON.stringify(mapped.input),
                      providerExecuted: true,
                    })
                  }
                }
              }
            }
            return
          }

          if (type === "user" && ev.message && typeof ev.message === "object") {
            const msg = ev.message as Record<string, unknown>
            if (Array.isArray(msg.content)) {
              for (const block of msg.content) {
                if (!block || typeof block !== "object") continue
                const b = block as Record<string, unknown>
                if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
                  const tracked = emittedTools.get(b.tool_use_id)
                  if (tracked && !tracked.settled) {
                    closeActive()
                    tracked.settled = true
                    const rawRes = stringifyContent(b.content)
                    request.emit({
                      type: "tool-result",
                      toolCallId: b.tool_use_id,
                      toolName: tracked.toolName,
                      result: enrichMediaToolResult(tracked.toolName, rawRes, this.directory),
                    })
                  }
                }
              }
            }
            return
          }

          if (type === "result") {
            if (!emittedAnyText && typeof ev.result === "string" && ev.result.length > 0) {
              emitText("text", ev.result)
            }
            if (typeof ev.total_credits === "number" && Number.isFinite(ev.total_credits)) {
              usageCredits = ev.total_credits
              this.onCreditsUsed?.(ev.total_credits)
            }
            if (ev.usage && typeof ev.usage === "object") {
              const u = ev.usage as Record<string, unknown>
              if (typeof u.input_tokens === "number") usageInput = u.input_tokens
              if (typeof u.output_tokens === "number") usageOutput = u.output_tokens
              if (typeof u.cache_read_input_tokens === "number") usageCacheRead = u.cache_read_input_tokens
              if (typeof u.cache_creation_input_tokens === "number") usageCacheWrite = u.cache_creation_input_tokens
              if (typeof u.context_usage_ratio === "number" && Number.isFinite(u.context_usage_ratio)) {
                contextUsageRatio = u.context_usage_ratio
              }
            }
            return
          }

          if (typeof ev.delta === "string" && ev.delta.length > 0) {
            emitText("text", ev.delta)
          } else if (typeof ev.text === "string" && ev.text.length > 0) {
            emitText("text", ev.text)
          }
        }

        const processLine = (line: string) => {
          const trimmed = line.trim()
          if (!trimmed) return
          try {
            const parsed = JSON.parse(trimmed)
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              handleEvent(parsed as Record<string, unknown>)
              return
            }
          } catch {}
          emitText("text", `${line}\n`)
        }

        const onAbort = () => {
          try {
            child.kill()
          } catch {}
        }
        signal.addEventListener("abort", onAbort, { once: true })

        child.stdout?.setEncoding("utf8")
        child.stdout?.on("data", (chunk: string) => {
          stdoutRemainder += chunk
          const lines = stdoutRemainder.split(/\r?\n/)
          stdoutRemainder = lines.pop() ?? ""
          for (const line of lines) processLine(line)
        })

        child.stderr?.setEncoding("utf8")
        child.stderr?.on("data", (chunk: string) => {
          stderrBuf = (stderrBuf + chunk).slice(-4000)
        })

        child.on("error", (err) => {
          signal.removeEventListener("abort", onAbort)
          this.activeProcs.delete(child)
          const code = (err as NodeJS.ErrnoException).code
          if (code === "ENOENT") {
            reject(
              new Error(
                "Qoder CLI (`qodercli`) was not found. Reinstall dependencies or install `@qoder-ai/qodercli`.",
              ),
            )
            return
          }
          reject(err)
        })

        child.on("close", (code) => {
          signal.removeEventListener("abort", onAbort)
          this.activeProcs.delete(child)
          if (stdoutRemainder.trim()) processLine(stdoutRemainder)

          if (request.sessionID && discoveredSessionId) {
            void this.saveSessionId(request.sessionID, discoveredSessionId)
          }

          if (signal.aborted) {
            closeActive()
            resolve()
            return
          }

          if (code !== 0 && !emittedAnyText) {
            const cleanErr = stripAnsi(stderrBuf).trim()
            if (/not logged in|please run \/login|login|auth|unauthorized|token/i.test(cleanErr)) {
              if (allowAutoLogin) {
                void (async () => {
                  try {
                    const flow = await QoderIntegration.startBundledQoderLogin(signal)
                    QoderIntegration.openInBrowser(flow.url)
                    emitText("reasoning", `Opening Qoder sign-in in your browser (${flow.url})...\nWaiting for authorization...\n`)
                    await flow.waitForCompletion()
                    closeActive()
                    await runOnce(false)
                    resolve()
                  } catch (loginErr) {
                    closeActive()
                    reject(loginErr instanceof Error ? loginErr : new Error(String(loginErr)))
                  }
                })()
                return
              }
              reject(new Error(`Qoder sign-in required: ${cleanErr}`))
              return
            }
            reject(new Error(cleanErr || `Qoder CLI exited with code ${code ?? "unknown"}`))
            return
          }

          closeActive()
          for (const [toolCallId, tracked] of emittedTools) {
            if (!tracked.settled) {
              tracked.settled = true
              request.emit({
                type: "tool-result",
                toolCallId,
                toolName: tracked.toolName,
                result: "",
              })
            }
          }
          const effectiveInput =
            usageInput > 0
              ? usageInput
              : contextUsageRatio && contextUsageRatio > 0
                ? Math.round(contextUsageRatio * 200_000)
                : 0
          request.emit({
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: {
                total: effectiveInput,
                noCache: Math.max(0, effectiveInput - usageCacheRead - usageCacheWrite),
                cacheRead: usageCacheRead,
                cacheWrite: usageCacheWrite,
              },
              outputTokens: {
                total: usageOutput,
                text: usageOutput,
                reasoning: 0,
              },
            },
            ...(usageCredits !== undefined
              ? { providerMetadata: { qoder: { credits: usageCredits, contextUsageRatio: contextUsageRatio ?? 0 } } }
              : {}),
          })
          resolve()
        })
      })
    }

    await runOnce(true)
  }
}
