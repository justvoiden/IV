export * as FreebuffPtySessions from "./pty-sessions.js"

import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { IPty } from "@lydell/node-pty"
import * as Fs from "node:fs/promises"
import * as Path from "node:path"
import { FreebuffIntegration } from "./integration.js"
import { FreebuffProvider } from "./provider.js"
import { FreebuffTranslate, type FreebuffChatMessage } from "./translate.js"

const CHAT_KEY_PREFIX = "freebuff-agent:chat:"
const POLL_INTERVAL_MS = 80
const STARTUP_TIMEOUT_MS = 45_000
const TURN_TIMEOUT_MS = 10 * 60_000
const IDLE_KILL_MS = 15 * 60_000
const SESSION_DURATION_MS = 60 * 60_000

export interface RunRequest {
  readonly sessionID?: string
  readonly kind?: string
  readonly modelId?: string
  readonly prompt: LanguageModelV3Prompt
  readonly emit: (part: LanguageModelV3StreamPart) => void
}

interface PendingAskUser {
  readonly toolCallId: string
  readonly baselineCount: number
  readonly questions: Array<{
    readonly header?: string
    readonly question: string
    readonly options: Array<{ readonly label: string; readonly description?: string }>
  }>
}

interface PendingSessionPrompt {
  readonly toolCallId: string
  readonly kind: "takeover" | "renew"
  readonly baselineCount: number
  readonly userPrompt: string
  readonly viaManagerSwitch?: boolean
}

interface ActiveSessionLock {
  readonly sessionKey: string
  readonly startedAt: number
  readonly expiresAt: number
}

interface ManagedProcess {
  readonly directory: string
  readonly pty: IPty
  readonly modelId?: string
  chatId?: string
  chatsDir: string
  exited: boolean
  exitCode?: number
  outputBuffer: string
  ready: boolean
  lastActive: number
  idleTimer?: ReturnType<typeof setTimeout>
  turnQueue: Promise<void>
  /** Number of user/assistant messages from OpenCode's prompt already synced into this Freebuff chat. */
  syncedMessageCount: number
  /** Active `ask_user` prompt waiting for OpenCode's native `question` tool answer. */
  pendingAskUser?: PendingAskUser
  /** `ask_user` toolCallIds already answered in this PTY session so they are never re-prompted. */
  readonly answeredAskIds: Set<string>
  /** Active `"Use session here"` / 1-hour session confirmation waiting for user choice. */
  pendingSessionPrompt?: PendingSessionPrompt
  /** Whether the user already approved taking over the 1-hour session for the current turn. */
  takeoverApproved?: boolean
}

function projectChatsDir(directory: string): string {
  const baseName = Path.basename(Path.resolve(directory))
  return Path.join(FreebuffIntegration.configDir(), "projects", baseName, "chats")
}

async function listChatDirs(chatsDir: string): Promise<Set<string>> {
  try {
    const entries = await Fs.readdir(chatsDir, { withFileTypes: true })
    return new Set(entries.filter((e) => e.isDirectory()).map((e) => e.name))
  } catch {
    return new Set()
  }
}

async function hasChatMessagesFile(chatsDir: string, chatId: string): Promise<boolean> {
  try {
    const stat = await Fs.stat(Path.join(chatsDir, chatId, "chat-messages.json"))
    return stat.isFile() && stat.size > 2
  } catch {
    return false
  }
}

async function readChatMessages(chatsDir: string, chatId: string): Promise<FreebuffChatMessage[] | undefined> {
  const filePath = Path.join(chatsDir, chatId, "chat-messages.json")
  try {
    const raw = await Fs.readFile(filePath, "utf8")
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as FreebuffChatMessage[]) : undefined
  } catch {
    return undefined
  }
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

function buildHandoffPrompt(prompt: LanguageModelV3Prompt, syncedMessageCount: number): { text: string; nextCount: number } {
  const convo = prompt.filter((m) => m.role === "user" || m.role === "assistant")
  let lastUserIdx = -1
  for (let i = convo.length - 1; i >= 0; i--) {
    if (convo[i]?.role === "user") {
      lastUserIdx = i
      break
    }
  }
  if (lastUserIdx === -1) return { text: "", nextCount: convo.length }

  const latestUser = extractMessageText(convo[lastUserIdx]!)
  if (!latestUser) return { text: "", nextCount: convo.length }

  // If OpenCode injected a synthetic server-restart recovery message right after an unanswered user prompt,
  // forward the user's real message directly instead of asking Freebuff to audit the repo.
  if (/^The server restarted while you were working\./i.test(latestUser) && lastUserIdx > 0) {
    const prev = convo[lastUserIdx - 1]
    if (prev?.role === "user") {
      const prevText = extractMessageText(prev)
      if (prevText) return { text: prevText, nextCount: convo.length + 1 }
    }
  }

  // If earlier turns happened on another model before switching to Freebuff, pass them once as context.
  const unsyncedPrior = convo.slice(Math.max(0, syncedMessageCount), lastUserIdx)
  if (unsyncedPrior.length === 0) {
    return { text: latestUser, nextCount: convo.length + 1 }
  }

  const lines: string[] = []
  let budget = 8_000
  for (let i = unsyncedPrior.length - 1; i >= 0; i--) {
    const entry = unsyncedPrior[i]!
    const body = extractMessageText(entry)
    if (!body) continue
    const label = entry.role === "user" ? "User" : "Assistant"
    const formatted = `${label}: ${body.length > 1500 ? `${body.slice(0, 1500)}...` : body}`
    if (budget - formatted.length < 0 && lines.length > 0) break
    lines.unshift(formatted)
    budget -= formatted.length
  }

  if (lines.length === 0) {
    return { text: latestUser, nextCount: convo.length + 1 }
  }

  const combined =
    `Prior conversation context (from earlier in this chat):\n${lines.join("\n\n")}\n\n` +
    `Continue from the context above and respond to the latest user message:\n${latestUser}`
  return { text: combined, nextCount: convo.length + 1 }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("Aborted"))
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error("Aborted"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function parseAskUserQuestions(rawQuestions: unknown): PendingAskUser["questions"] {
  if (!Array.isArray(rawQuestions)) return []
  return rawQuestions
    .map((q) => {
      const rec = q && typeof q === "object" ? (q as Record<string, unknown>) : {}
      const question = typeof rec.question === "string" ? rec.question.trim() : ""
      const headerRaw = typeof rec.header === "string" && rec.header.trim() ? rec.header.trim() : "Question"
      const header = headerRaw.slice(0, 30)
      const rawOpts = Array.isArray(rec.options) ? rec.options : []
      const options = rawOpts
        .map((o) => {
          if (typeof o === "string") return { label: o, description: "" }
          const or = o && typeof o === "object" ? (o as Record<string, unknown>) : {}
          return {
            label: typeof or.label === "string" ? or.label : "",
            description: typeof or.description === "string" ? or.description : "",
          }
        })
        .filter((o) => o.label.length > 0)
      const multiple = rec.multiSelect === true || rec.multiple === true ? true : undefined
      return { header, question, options, ...(multiple ? { multiple } : {}) }
    })
    .filter((q) => q.question.length > 0)
}

function findUnansweredAskUser(
  message: FreebuffChatMessage,
  answeredIds?: ReadonlySet<string>,
): Omit<PendingAskUser, "baselineCount"> | undefined {
  if (!message.blocks) return undefined
  for (let i = message.blocks.length - 1; i >= 0; i--) {
    const block = message.blocks[i]
    if (!block) continue
    if (block.type === "ask-user" && !Array.isArray(block.answers) && block.skipped !== true) {
      const toolCallId =
        typeof block.toolCallId === "string" && block.toolCallId.trim().length > 0
          ? block.toolCallId.trim()
          : `freebuff-ask-${i}`
      if (answeredIds?.has(toolCallId)) continue
      const questions = parseAskUserQuestions(block.questions)
      if (questions.length > 0) return { toolCallId, questions }
    }
    if (
      block.type === "tool" &&
      block.toolName === "ask_user" &&
      block.output === undefined &&
      block.outputRaw === undefined
    ) {
      const toolCallId =
        typeof block.toolCallId === "string" && block.toolCallId.trim().length > 0
          ? block.toolCallId.trim()
          : `freebuff-ask-${i}`
      if (answeredIds?.has(toolCallId)) continue
      const inp = block.input && typeof block.input === "object" ? (block.input as Record<string, unknown>) : {}
      const questions = parseAskUserQuestions(inp.questions)
      if (questions.length > 0) return { toolCallId, questions }
    }
  }
  return undefined
}

function extractToolAnswerText(prompt: LanguageModelV3Prompt, toolCallId: string): string | undefined {
  for (let i = prompt.length - 1; i >= 0; i--) {
    const msg = prompt[i]
    if (!msg || msg.role !== "tool") continue
    for (const part of msg.content) {
      if (part.type === "tool-result" && part.toolCallId === toolCallId) {
        const out = part.output
        if (out.type === "text" || out.type === "error-text") return out.value
        if (out.type === "json" || out.type === "error-json") {
          return typeof out.value === "string" ? out.value : JSON.stringify(out.value)
        }
        if (out.type === "content" && Array.isArray(out.value)) {
          return out.value
            .map((item) => (item && typeof item === "object" && "text" in item && typeof item.text === "string" ? item.text : ""))
            .filter(Boolean)
            .join("\n")
        }
      }
    }
  }
  return undefined
}

async function submitAskUserAnswerToPty(
  pty: IPty,
  pending: PendingAskUser,
  answerText: string,
  signal: AbortSignal,
): Promise<void> {
  // OpenCode's question tool returns formatted answers like `"Question"="Selected Option"`.
  for (const q of pending.questions) {
    const matchIdx = q.options.findIndex(
      (opt) => opt.label.length > 0 && answerText.toLowerCase().includes(opt.label.toLowerCase()),
    )
    if (matchIdx >= 0) {
      for (let step = 0; step < matchIdx; step++) {
        pty.write("\x1b[B")
        await sleep(60, signal)
      }
      pty.write("\r")
      await sleep(150, signal)
    } else {
      // Fall back to typing custom answer text + Enter.
      const clean = answerText.replace(/\r?\n/g, " ").trim()
      if (clean) {
        pty.write(clean)
        await sleep(100, signal)
      }
      pty.write("\r")
      await sleep(150, signal)
    }
  }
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
  const first = (lines[0] ?? "Freebuff chat").replace(/^["'`]+|["'`]+$/g, "").trim()
  if (!first) return "Freebuff chat"
  return first.length > 60 ? `${first.slice(0, 57).trimEnd()}...` : first
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07/g, "")
}

let settingsWriteQueue: Promise<void> = Promise.resolve()

function formatRemainingTimer(expiresAt: number): string {
  const remainingMs = Math.max(0, expiresAt - Date.now())
  const totalSec = Math.ceil(remainingMs / 1000)
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  if (mins >= 60) return "1h 00m left"
  if (mins > 0) return `${mins}m ${String(secs).padStart(2, "0")}s left`
  return `${secs}s left`
}

function extractScreenTimer(plain: string): string | undefined {
  const match = plain.match(
    /(\d+\s*h(?:\s*\d+\s*m)?|\d+\s*m(?:in)?(?:\s*\d+\s*s)?|\d+:\d{2})\s*(?:left|remaining)/i,
  )
  return match ? `${match[1]!.replace(/\s+/g, " ").trim()} left` : undefined
}

function detectNotEnoughHoursError(plain: string): string | undefined {
  const match = plain.match(/Not enough hours for ([^.\n]+(?:\.[^.\n]+)?)/i)
  if (!match) return undefined
  return `Not enough hours for ${match[1]!.trim()}. Choose another Freebuff model in the model picker or wait for hours to reset.`
}

function detectSessionPrompt(plain: string): { kind: "takeover" | "renew"; timerText?: string } | undefined {
  if (/use session here|take over|another (?:terminal|cli|window|session)/i.test(plain)) {
    return { kind: "takeover", timerText: extractScreenTimer(plain) }
  }
  if (/Enter:\s*(?:use session here|take over|renew|rejoin|start new session)/i.test(plain)) {
    const kind = /take over|use session here/i.test(plain) ? "takeover" : "renew"
    return { kind, timerText: extractScreenTimer(plain) }
  }
  return undefined
}

async function applyFreebuffModelPreference(modelId: string | undefined): Promise<void> {
  const resolved = FreebuffProvider.resolveFreebuffModelKey(modelId)
  if (!resolved) return
  const task = settingsWriteQueue.then(async () => {
    const settingsPath = Path.join(FreebuffIntegration.configDir(), "settings.json")
    let current: Record<string, unknown> = {}
    try {
      const raw = await Fs.readFile(settingsPath, "utf8")
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        current = parsed as Record<string, unknown>
      }
    } catch {}

    if (/^m-[a-z0-9]+$/i.test(resolved)) {
      current.freebuffModelKey = resolved
      delete current.freebuffModel
    } else {
      current.freebuffModel = resolved
      delete current.freebuffModelKey
    }

    await Fs.mkdir(Path.dirname(settingsPath), { recursive: true })
    await Fs.writeFile(settingsPath, JSON.stringify(current, null, 2), "utf8")
  })
  settingsWriteQueue = task.catch(() => undefined)
  await task
}

async function spawnFreebuffPty(directory: string, continueChatId?: string): Promise<IPty> {
  const { spawn } = await import("@lydell/node-pty")
  const resolved = FreebuffIntegration.resolveFreebuffCommand()
  const args = [...resolved.prefixArgs, "--cwd", directory, "--trust-agents"]
  if (continueChatId) {
    args.push("--continue", continueChatId)
  }
  const command = resolved.useShell ? "cmd.exe" : resolved.command
  const finalArgs = resolved.useShell ? ["/c", resolved.command, ...args] : args
  return spawn(command, finalArgs, {
    name: "xterm-256color",
    cols: 120,
    rows: 40,
    cwd: directory,
    env: {
      ...process.env,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
    } as Record<string, string>,
  })
}

export class Manager {
  private readonly processes = new Map<string, ManagedProcess>()
  private readonly pendingTakeovers = new Map<string, PendingSessionPrompt>()
  private activeSession?: ActiveSessionLock
  private onUsageChange?: (label: string) => void

  constructor(
    private readonly directory: string,
    private readonly storage: Context["storage"],
  ) {}

  setUsageListener(listener: (label: string) => void): void {
    this.onUsageChange = listener
  }

  private captureUsageFromScreen(plain: string): void {
    const m = plain.match(/(\d+(?:\.\d+)?)\s*\/\s*(\d+)\s*hours?\s+remaining/i)
    if (m?.[1] && m?.[2]) {
      this.onUsageChange?.(`${m[1]}/${m[2]}h left`)
    }
  }

  private chatKey(sessionID: string): string {
    return `${CHAT_KEY_PREFIX}${sessionID}`
  }

  private async getSavedChatId(sessionID: string): Promise<string | undefined> {
    const Effect = await import("effect").then((m) => m.Effect)
    const val = await Effect.runPromise(this.storage.get(this.chatKey(sessionID))).catch(() => undefined)
    return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined
  }

  private async saveChatId(sessionID: string, chatId: string): Promise<void> {
    const Effect = await import("effect").then((m) => m.Effect)
    await Effect.runPromise(this.storage.set(this.chatKey(sessionID), chatId)).catch(() => undefined)
  }

  private async removeChatId(sessionID: string): Promise<void> {
    const Effect = await import("effect").then((m) => m.Effect)
    await Effect.runPromise(this.storage.remove(this.chatKey(sessionID))).catch(() => undefined)
  }

  async resetSession(sessionID: string): Promise<void> {
    this.pendingTakeovers.delete(sessionID)
    this.dispose(sessionID)
    await this.removeChatId(sessionID)
  }

  private scheduleIdleKill(key: string, proc: ManagedProcess): void {
    if (proc.idleTimer) clearTimeout(proc.idleTimer)
    proc.idleTimer = setTimeout(() => {
      if (Date.now() - proc.lastActive >= IDLE_KILL_MS) {
        this.dispose(key)
      }
    }, IDLE_KILL_MS)
  }

  dispose(sessionID: string): void {
    const proc = this.processes.get(sessionID)
    if (!proc) return
    if (proc.idleTimer) clearTimeout(proc.idleTimer)
    this.processes.delete(sessionID)
    if (this.activeSession?.sessionKey === sessionID) {
      this.activeSession = undefined
    }
    try {
      proc.pty.kill()
    } catch {}
  }

  disposeAll(): void {
    for (const key of [...this.processes.keys()]) {
      this.dispose(key)
    }
  }

  private claimActiveSession(sessionKey: string): void {
    const now = Date.now()
    if (this.activeSession && this.activeSession.sessionKey === sessionKey && this.activeSession.expiresAt > now) {
      return
    }
    this.activeSession = {
      sessionKey,
      startedAt: now,
      expiresAt: now + SESSION_DURATION_MS,
    }
  }

  private emitUseSessionPrompt(
    request: RunRequest,
    toolCallId: string,
    kind: "takeover" | "renew",
    timerText?: string,
  ): void {
    const header = timerText ? `Freebuff · ${timerText}`.slice(0, 30) : "Freebuff · 1h session"
    const question =
      kind === "takeover"
        ? `Freebuff allows one active 1-hour session at a time${timerText ? ` (${timerText})` : ""}. Use the session here?`
        : "Your 1-hour Freebuff session ended. Start a new 1-hour session here?"
    request.emit({
      type: "tool-call",
      toolCallId,
      toolName: "question",
      input: JSON.stringify({
        questions: [
          {
            header,
            question,
            options: [
              {
                label: "Use session here",
                description:
                  kind === "takeover"
                    ? "Take over the active 1-hour Freebuff session in this chat"
                    : "Start a new 1-hour Freebuff session in this chat",
              },
              {
                label: "Cancel",
                description: "Keep the other Freebuff session active",
              },
            ],
          },
        ],
      }),
    })
    request.emit({
      type: "finish",
      finishReason: { unified: "tool-calls", raw: "tool_use" },
      usage: {
        inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 0, text: 0, reasoning: 0 },
      },
    })
  }

  private emitCancelledNote(request: RunRequest, text: string): void {
    request.emit({ type: "text-start", id: "freebuff-cancel-0" })
    request.emit({ type: "text-delta", id: "freebuff-cancel-0", delta: text })
    request.emit({ type: "text-end", id: "freebuff-cancel-0" })
    request.emit({
      type: "finish",
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 0, text: 0, reasoning: 0 },
      },
    })
  }

  private async ensureProcess(
    sessionKey: string,
    sessionID: string | undefined,
    modelId: string | undefined,
    signal: AbortSignal,
    takeoverApproved?: boolean,
  ): Promise<ManagedProcess> {
    const resolvedModelId = FreebuffProvider.resolveFreebuffModelKey(modelId) ?? modelId
    const existing = this.processes.get(sessionKey)
    if (existing && !existing.exited && existing.modelId === resolvedModelId) {
      existing.lastActive = Date.now()
      if (takeoverApproved) existing.takeoverApproved = true
      this.scheduleIdleKill(sessionKey, existing)
      return existing
    }
    if (existing && !existing.exited && existing.modelId !== resolvedModelId) {
      // User switched Freebuff models in OpenCode's picker: restart CLI on the new model with --continue.
      this.dispose(sessionKey)
    }

    await applyFreebuffModelPreference(resolvedModelId)

    const chatsDir = projectChatsDir(this.directory)
    const rawSavedChatId = sessionID ? await this.getSavedChatId(sessionID) : undefined
    // Only pass --continue if the saved chat directory actually has a chat-messages.json file;
    // otherwise Freebuff ignores --continue and creates a brand-new directory.
    const savedChatId =
      rawSavedChatId && (await hasChatMessagesFile(chatsDir, rawSavedChatId)) ? rawSavedChatId : undefined
    const beforeDirs = await listChatDirs(chatsDir)
    const pty = await spawnFreebuffPty(this.directory, savedChatId)

    const proc: ManagedProcess = {
      directory: this.directory,
      pty,
      modelId: resolvedModelId,
      chatId: savedChatId,
      chatsDir,
      exited: false,
      outputBuffer: "",
      ready: false,
      lastActive: Date.now(),
      turnQueue: Promise.resolve(),
      syncedMessageCount: savedChatId ? Number.MAX_SAFE_INTEGER : 0,
      answeredAskIds: new Set(),
      takeoverApproved,
    }

    pty.onData((chunk) => {
      proc.outputBuffer = (proc.outputBuffer + chunk).slice(-16_000)
      proc.lastActive = Date.now()
    })

    pty.onExit(({ exitCode }) => {
      proc.exited = true
      proc.exitCode = exitCode
      if (this.processes.get(sessionKey) === proc) {
        this.processes.delete(sessionKey)
      }
      if (this.activeSession?.sessionKey === sessionKey) {
        this.activeSession = undefined
      }
    })

    this.processes.set(sessionKey, proc)
    this.scheduleIdleKill(sessionKey, proc)

    // Wait for Freebuff CLI to initialize its chat directory & finish loading its model catalog.
    const startedAt = Date.now()
    const deadline = startedAt + STARTUP_TIMEOUT_MS
    let quietSince = 0
    let lastLen = 0
    while (Date.now() < deadline) {
      if (signal.aborted) {
        this.dispose(sessionKey)
        throw signal.reason ?? new Error("Aborted while starting Freebuff CLI")
      }
      if (proc.exited) {
        const clean = stripAnsi(proc.outputBuffer).trim().slice(-400)
        throw new Error(
          `Freebuff CLI exited during startup (code ${proc.exitCode ?? "unknown"})${clean ? `: ${clean}` : ""}`,
        )
      }

      if (!proc.chatId) {
        const currentDirs = await listChatDirs(chatsDir)
        const created = [...currentDirs].filter((d) => !beforeDirs.has(d)).sort()
        if (created.length > 0) {
          proc.chatId = created[created.length - 1]
          if (sessionID && proc.chatId) {
            await this.saveChatId(sessionID, proc.chatId)
          }
        }
      }

      const plain = stripAnsi(proc.outputBuffer)
      this.captureUsageFromScreen(plain)
      if (/not logged in|run `freebuff login`|sign in to freebuff/i.test(plain)) {
        this.dispose(sessionKey)
        const flow = await FreebuffIntegration.startBundledFreebuffLogin(signal)
        FreebuffIntegration.openInBrowser(flow.url)
        await flow.waitForCompletion()
        return this.ensureProcess(sessionKey, sessionID, modelId, signal, takeoverApproved)
      }

      const sessionPrompt = detectSessionPrompt(plain)
      if (sessionPrompt) {
        if (proc.takeoverApproved) {
          proc.outputBuffer = ""
          proc.pty.write("\r")
          await sleep(POLL_INTERVAL_MS, signal)
          continue
        }
        // Let run() surface the interactive "Use session here" prompt once chatId is known.
        if (proc.chatId) {
          proc.ready = true
          break
        }
      }

      // Detect input readiness: Freebuff mounts the composer bar first with a placeholder model,
      // then loads the live catalog + `freebuffModelKey` (signaled by hours/streak banner).
      const composerMounted = /\/model to change|Chat:\s|\? for help/i.test(plain)
      const catalogLoaded =
        /hours remaining|day streak|Refer friends/i.test(plain) || Date.now() - startedAt >= 4_500
      if (composerMounted && catalogLoaded && proc.chatId) {
        if (quietSince === 0) quietSince = Date.now()
        if (proc.outputBuffer.length === lastLen && Date.now() - quietSince >= 350) {
          proc.ready = true
          break
        }
        if (proc.outputBuffer.length !== lastLen) {
          lastLen = proc.outputBuffer.length
          quietSince = Date.now()
        }
      } else {
        lastLen = proc.outputBuffer.length
        quietSince = 0
      }

      await sleep(POLL_INTERVAL_MS, signal)
    }

    if (!proc.chatId) {
      // Final check for newly created chat dir before giving up
      const currentDirs = await listChatDirs(chatsDir)
      const created = [...currentDirs].filter((d) => !beforeDirs.has(d)).sort()
      if (created.length > 0) {
        proc.chatId = created[created.length - 1]
        if (sessionID && proc.chatId) {
          await this.saveChatId(sessionID, proc.chatId)
        }
      }
    }

    if (!proc.chatId) {
      this.dispose(sessionKey)
      throw new Error("Timed out waiting for Freebuff CLI to start a chat session.")
    }

    return proc
  }

  async run(request: RunRequest, signal: AbortSignal): Promise<void> {
    const latestCheck = buildHandoffPrompt(request.prompt, Number.MAX_SAFE_INTEGER)
    if (!latestCheck.text) {
      const translator = FreebuffTranslate.createDeltaTranslator()
      for (const part of translator.finish()) request.emit(part)
      return
    }

    // Auxiliary requests (e.g., title generation) run in a lightweight non-persistent slot or short-circuit cleanly.
    if (request.kind && request.kind !== "primary") {
      const title = deriveTitleFromPrompt(latestCheck.text)
      request.emit({ type: "text-start", id: "freebuff-aux-0" })
      request.emit({ type: "text-delta", id: "freebuff-aux-0", delta: title })
      request.emit({ type: "text-end", id: "freebuff-aux-0" })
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

    const sessionKey = request.sessionID ?? `ephemeral-${crypto.randomUUID()}`

    // Check if this session is answering a cross-tab "Use session here" prompt.
    let takeoverApproved = false
    const pendingSwitch = this.pendingTakeovers.get(sessionKey)
    if (pendingSwitch) {
      const answer = extractToolAnswerText(request.prompt, pendingSwitch.toolCallId)
      if (answer !== undefined) {
        this.pendingTakeovers.delete(sessionKey)
        if (/cancel/i.test(answer) && !/use session here/i.test(answer)) {
          this.emitCancelledNote(request, "Kept the other Freebuff session active.")
          return
        }
        // User chose "Use session here": close the other OpenCode tab's Freebuff PTY and claim the 1-hour session.
        if (this.activeSession && this.activeSession.sessionKey !== sessionKey) {
          this.dispose(this.activeSession.sessionKey)
        }
        this.claimActiveSession(sessionKey)
        takeoverApproved = true
      }
    }

    // If another OpenCode tab currently owns the active 1-hour Freebuff session, ask before taking it over.
    if (
      !takeoverApproved &&
      this.activeSession &&
      this.activeSession.sessionKey !== sessionKey &&
      this.processes.has(this.activeSession.sessionKey) &&
      this.activeSession.expiresAt > Date.now()
    ) {
      const toolCallId = `freebuff-session-${Date.now()}`
      const timerText = formatRemainingTimer(this.activeSession.expiresAt)
      this.pendingTakeovers.set(sessionKey, {
        toolCallId,
        kind: "takeover",
        baselineCount: 0,
        userPrompt: latestCheck.text,
        viaManagerSwitch: true,
      })
      this.emitUseSessionPrompt(request, toolCallId, "takeover", timerText)
      return
    }

    const proc = await this.ensureProcess(sessionKey, request.sessionID, request.modelId, signal, takeoverApproved)
    this.claimActiveSession(sessionKey)

    // Serialize turns on the same Freebuff PTY so two prompts never interleave.
    const executeTurn = async () => {
      const chatId = proc.chatId!
      const pendingAsk = proc.pendingAskUser
      const askAnswer = pendingAsk ? extractToolAnswerText(request.prompt, pendingAsk.toolCallId) : undefined
      const pendingSession = proc.pendingSessionPrompt
      const sessionAnswer = pendingSession
        ? extractToolAnswerText(request.prompt, pendingSession.toolCallId)
        : undefined

      let baselineCount: number
      let submittedPromptText = ""
      if (pendingSession && sessionAnswer !== undefined) {
        proc.pendingSessionPrompt = undefined
        if (/cancel/i.test(sessionAnswer) && !/use session here/i.test(sessionAnswer)) {
          proc.pty.write("\x1b")
          this.emitCancelledNote(request, "Kept the other Freebuff session active.")
          return
        }
        // User confirmed "Use session here" on a CLI-level takeover/renew prompt.
        proc.takeoverApproved = true
        this.claimActiveSession(sessionKey)
        baselineCount = pendingSession.baselineCount
        submittedPromptText = pendingSession.userPrompt
        proc.outputBuffer = ""
        proc.pty.write("\r")
        await sleep(500, signal)
        const afterConfirm = await readChatMessages(proc.chatsDir, chatId)
        if (!afterConfirm || afterConfirm.length <= baselineCount) {
          const normalized = submittedPromptText.replace(/\r\n/g, "\n")
          if (normalized.includes("\n")) {
            proc.pty.write(`\x1b[200~${normalized}\x1b[201~`)
          } else if (normalized) {
            proc.pty.write(normalized)
          }
          await sleep(120, signal)
          proc.pty.write("\r")
        }
        proc.lastActive = Date.now()
      } else if (pendingAsk && askAnswer !== undefined) {
        // Resuming an active Freebuff turn after the user answered OpenCode's interactive Question dock.
        baselineCount = pendingAsk.baselineCount
        proc.answeredAskIds.add(pendingAsk.toolCallId)
        proc.pendingAskUser = undefined
        await submitAskUserAnswerToPty(proc.pty, pendingAsk, askAnswer, signal)
        proc.lastActive = Date.now()
      } else {
        proc.pendingAskUser = undefined
        proc.pendingSessionPrompt = undefined
        const beforeMessages = (await readChatMessages(proc.chatsDir, chatId)) ?? []
        baselineCount = beforeMessages.length
        if (proc.syncedMessageCount === Number.MAX_SAFE_INTEGER) {
          // Resumed via --continue: treat existing Freebuff messages as already synced.
          proc.syncedMessageCount = beforeMessages.filter((m) => m.variant === "user" || m.variant === "ai").length
        }
        const handoff = buildHandoffPrompt(request.prompt, proc.syncedMessageCount)
        const userPrompt = handoff.text
        submittedPromptText = userPrompt

        // Check if Freebuff CLI is already sitting on a takeover/renew screen before typing.
        const initialScreen = stripAnsi(proc.outputBuffer.slice(-2500))
        const initialSessionPrompt = detectSessionPrompt(initialScreen)
        if (initialSessionPrompt && !proc.takeoverApproved) {
          const toolCallId = `freebuff-session-${Date.now()}`
          proc.pendingSessionPrompt = {
            toolCallId,
            kind: initialSessionPrompt.kind,
            baselineCount,
            userPrompt,
          }
          this.emitUseSessionPrompt(request, toolCallId, initialSessionPrompt.kind, initialSessionPrompt.timerText)
          return
        }

        // Submit the user prompt via bracketed paste so multiline text stays one prompt, then press Enter.
        const normalized = userPrompt.replace(/\r\n/g, "\n")
        if (normalized.includes("\n")) {
          proc.pty.write(`\x1b[200~${normalized}\x1b[201~`)
        } else {
          proc.pty.write(normalized)
        }
        await sleep(120, signal)
        proc.pty.write("\r")
        proc.lastActive = Date.now()
        proc.syncedMessageCount = handoff.nextCount
      }

      const translator = FreebuffTranslate.createDeltaTranslator(proc.answeredAskIds)
      const onAbort = () => {
        try {
          proc.pty.write("\x03")
        } catch {}
      }
      signal.addEventListener("abort", onAbort, { once: true })

      const startedAt = Date.now()
      const deadline = startedAt + TURN_TIMEOUT_MS
      let lastTakeoverAt = 0
      let retriedEnter = false
      try {
        while (Date.now() < deadline) {
          if (signal.aborted) break
          if (proc.exited) {
            const clean = stripAnsi(proc.outputBuffer).trim().slice(-400)
            throw new Error(
              `Freebuff CLI exited mid-turn (code ${proc.exitCode ?? "unknown"})${clean ? `: ${clean}` : ""}`,
            )
          }

          const recentScreen = stripAnsi(proc.outputBuffer.slice(-2500))
          this.captureUsageFromScreen(recentScreen)

          // Fail fast if Freebuff reports insufficient daily hours for the selected model.
          const hoursErr = detectNotEnoughHoursError(recentScreen)
          if (hoursErr) {
            proc.outputBuffer = ""
            try {
              proc.pty.write("\x1b")
            } catch {}
            throw new Error(hoursErr)
          }

          // Detect CLI-level "Use session here" / takeover / 1-hour session renewal prompts.
          const sessionPrompt = detectSessionPrompt(recentScreen)
          if (sessionPrompt) {
            if (proc.takeoverApproved) {
              if (Date.now() - lastTakeoverAt > 2_000) {
                lastTakeoverAt = Date.now()
                proc.outputBuffer = ""
                proc.pty.write("\r")
              }
            } else {
              for (const part of translator.closeOpen()) {
                request.emit(part)
              }
              const toolCallId = `freebuff-session-${Date.now()}`
              proc.pendingSessionPrompt = {
                toolCallId,
                kind: sessionPrompt.kind,
                baselineCount,
                userPrompt: submittedPromptText,
              }
              this.emitUseSessionPrompt(request, toolCallId, sessionPrompt.kind, sessionPrompt.timerText)
              return
            }
          }

          const messages = await readChatMessages(proc.chatsDir, chatId)
          if (
            !retriedEnter &&
            (!messages || messages.length <= baselineCount) &&
            Date.now() - startedAt > 3_500 &&
            !/Starting your model session|Processing|thinking/i.test(recentScreen)
          ) {
            // If Freebuff's TUI missed the first Enter while still finishing mount, press Enter once more.
            retriedEnter = true
            proc.pty.write("\r")
          }
          if (messages && messages.length > baselineCount) {
            const tail = messages.slice(baselineCount)
            const aiMsg = [...tail].reverse().find((m) => m.variant === "ai" || m.variant === "error")
            if (aiMsg) {
              if (aiMsg.userError) {
                throw new Error(aiMsg.userError)
              }

              for (const part of translator.update(aiMsg)) {
                request.emit(part)
              }

              // If Freebuff paused on an interactive `ask-user` prompt, close open reasoning/text first,
              // then hand off cleanly to OpenCode's native interactive `question` tool!
              const unanswered = !aiMsg.isComplete
                ? findUnansweredAskUser(aiMsg, proc.answeredAskIds)
                : undefined
              if (unanswered) {
                for (const part of translator.closeOpen()) {
                  request.emit(part)
                }
                proc.pendingAskUser = { ...unanswered, baselineCount }
                request.emit({
                  type: "tool-call",
                  toolCallId: unanswered.toolCallId,
                  toolName: "question",
                  input: JSON.stringify({ questions: unanswered.questions }),
                })
                request.emit({
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool_use" },
                  usage: {
                    inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 0, text: 0, reasoning: 0 },
                  },
                })
                return
              }

              if (aiMsg.isComplete) {
                proc.takeoverApproved = false
                for (const part of translator.finish()) {
                  request.emit(part)
                }
                return
              }
            }
          }

          await sleep(POLL_INTERVAL_MS, signal)
        }

        if (!signal.aborted) {
          throw new Error("Timed out waiting for Freebuff CLI response.")
        }
      } finally {
        signal.removeEventListener("abort", onAbort)
        proc.lastActive = Date.now()
        this.scheduleIdleKill(sessionKey, proc)
        if (!request.sessionID) {
          this.dispose(sessionKey)
        }
      }
    }

    const next = proc.turnQueue.then(executeTurn, executeTurn)
    proc.turnQueue = next.catch(() => undefined)
    await next
  }
}
