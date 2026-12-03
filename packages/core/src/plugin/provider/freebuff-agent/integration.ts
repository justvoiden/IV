export * as FreebuffIntegration from "./integration.js"

import type { IntegrationOAuthMethodRegistration } from "@opencode/plugin/effect/integration"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { spawn as spawnChild } from "node:child_process"
import * as FsSync from "node:fs"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import { fileURLToPath } from "node:url"
import { Credential } from "../../../credential.js"
import { Integration } from "../../../integration.js"
import type { IntegrationConnection } from "../../../integration/connection.js"
import { FreebuffProvider } from "./provider.js"

export const METHOD_ID = Integration.MethodID.make("freebuff-login")

export function configDir(): string {
  const override = process.env.FREEBUFF_CONFIG_DIR?.trim()
  if (override) return override
  return Path.join(Os.homedir(), ".config", "manicode")
}

export function credentialsPath(): string {
  return Path.join(configDir(), "credentials.json")
}

function candidateCliToolsDirs(): string[] {
  const dirs: string[] = []
  const envDir = process.env.OPENCODE_CLI_TOOLS_DIR?.trim()
  if (envDir) dirs.push(envDir)
  dirs.push(Path.join(Path.dirname(process.execPath), "cli-tools"))
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? Path.join(Os.homedir(), "AppData", "Local")
    for (const appName of ["IV", "Ivy", "OpenCode"]) {
      dirs.push(Path.join(localAppData, "Programs", appName, "resources", "cli-tools"))
    }
  }
  return dirs
}

function resolveNodeRuntime(cliToolsDir: string): string {
  const bundled = Path.join(cliToolsDir, process.platform === "win32" ? "node.exe" : "node")
  if (FsSync.existsSync(bundled)) return bundled
  return "node"
}

export function resolveFreebuffCommand(): { command: string; prefixArgs: string[]; useShell: boolean } {
  const isWin = process.platform === "win32"
  const nativeBin = Path.join(configDir(), isWin ? "freebuff.exe" : "freebuff")
  if (FsSync.existsSync(nativeBin)) {
    return { command: nativeBin, prefixArgs: [], useShell: false }
  }
  for (const toolsDir of candidateCliToolsDirs()) {
    const packagedEntry = Path.join(toolsDir, "freebuff", "index.js")
    if (FsSync.existsSync(packagedEntry)) {
      return { command: resolveNodeRuntime(toolsDir), prefixArgs: [packagedEntry], useShell: false }
    }
  }
  const binName = isWin ? "freebuff.exe" : "freebuff"
  let dir = Path.dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 8; i++) {
    const candidate = Path.join(dir, "node_modules", ".bin", binName)
    if (FsSync.existsSync(candidate)) return { command: candidate, prefixArgs: [], useShell: false }
    const parent = Path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return { command: "freebuff", prefixArgs: [], useShell: isWin }
}

export async function readAuthToken(): Promise<string | undefined> {
  try {
    const raw = await Fs.readFile(credentialsPath(), "utf8")
    const parsed = JSON.parse(raw) as { authToken?: unknown; default?: { authToken?: unknown } }
    const token = typeof parsed?.authToken === "string" ? parsed.authToken : parsed?.default?.authToken
    return typeof token === "string" && token.trim().length > 0 ? token.trim() : undefined
  } catch {
    return undefined
  }
}

export const checkLocalAuth = Effect.fn("FreebuffIntegration.checkLocalAuth")(function* () {
  const token = yield* Effect.promise(readAuthToken).pipe(Effect.orElseSucceed(() => undefined))
  return Boolean(token)
})

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07/g, "")
}

export function openInBrowser(url: string): void {
  try {
    if (process.platform === "win32") {
      spawnChild("rundll32.exe", ["url.dll,FileProtocolHandler", url], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      }).unref()
    } else if (process.platform === "darwin") {
      spawnChild("open", [url], { detached: true, stdio: "ignore" }).unref()
    } else {
      spawnChild("xdg-open", [url], { detached: true, stdio: "ignore" }).unref()
    }
  } catch {}
}

export async function startBundledFreebuffLogin(signal?: AbortSignal): Promise<{
  url: string
  waitForCompletion: () => Promise<string>
}> {
  const resolved = resolveFreebuffCommand()

  const child = spawnChild(resolved.command, [...resolved.prefixArgs, "login"], {
    cwd: Os.homedir(),
    shell: resolved.useShell,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: { ...process.env },
  })

  let output = ""
  let lineBuffer = ""
  let resolvedUrl: string | undefined
  let resolveUrl!: (url: string) => void
  const urlPromise = new Promise<string>((resolve) => {
    resolveUrl = resolve
  })

  let resolveExit!: (code: number) => void
  const exitPromise = new Promise<number>((resolve) => {
    resolveExit = resolve
  })

  const onChunk = (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8")
    output = (output + text).slice(-16_000)
    if (!resolvedUrl) {
      lineBuffer += text
      const lines = lineBuffer.split(/\r?\n/)
      lineBuffer = lines.pop() ?? ""
      for (const line of lines) {
        const plain = stripAnsi(line)
        const match = plain.match(/https?:\/\/[^\s"'<>)\]]+/i)
        if (match?.[0]) {
          resolvedUrl = match[0].replace(/[.,;]+$/, "")
          resolveUrl(resolvedUrl)
          break
        }
      }
    }
  }

  child.stdout?.on("data", onChunk)
  child.stderr?.on("data", onChunk)

  child.on("error", () => {
    if (!resolvedUrl) {
      resolvedUrl = "https://www.freebuff.com"
      resolveUrl(resolvedUrl)
    }
    resolveExit(-1)
  })

  child.on("close", (code) => {
    if (!resolvedUrl) {
      const plain = stripAnsi(lineBuffer)
      const match = plain.match(/https?:\/\/[^\s"'<>)\]]+/i)
      resolvedUrl = match?.[0]?.replace(/[.,;]+$/, "") ?? "https://www.freebuff.com"
      resolveUrl(resolvedUrl)
    }
    resolveExit(code ?? -1)
  })

  const url = await Promise.race([
    urlPromise,
    new Promise<string>((resolve) => setTimeout(() => resolve("https://www.freebuff.com"), 5_000)),
  ])

  const waitForCompletion = async (): Promise<string> => {
    const deadline = Date.now() + 5 * 60_000
    const onAbort = () => {
      try {
        child.kill()
      } catch {}
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    try {
      const exitCode = await Promise.race([
        exitPromise,
        new Promise<number>((resolve) => setTimeout(() => resolve(-1), Math.max(1000, deadline - Date.now()))),
      ])
      try {
        child.kill()
      } catch {}
      if (signal?.aborted) {
        throw signal.reason ?? new Error("Freebuff login cancelled.")
      }
      const token = await readAuthToken()
      if (token) return token
      if (exitCode !== 0) {
        const snippet = stripAnsi(output).trim().slice(-300)
        throw new Error(`Freebuff login did not complete (code ${exitCode})${snippet ? `: ${snippet}` : ""}`)
      }
      throw new Error("Freebuff login finished but no credentials were saved.")
    } finally {
      signal?.removeEventListener("abort", onAbort)
    }
  }

  return { url, waitForCompletion }
}

function createOAuthMethod(): IntegrationOAuthMethodRegistration {
  return {
    integrationID: FreebuffProvider.ID,
    method: {
      id: METHOD_ID,
      type: "oauth",
      label: "Sign in to Freebuff",
    },
    authorize: () =>
      Effect.gen(function* () {
        const existing = yield* Effect.promise(readAuthToken)
        if (existing) {
          return {
            mode: "auto" as const,
            url: "https://www.freebuff.com",
            instructions: "Freebuff CLI credentials detected locally. Completing sign-in...",
            callback: Effect.succeed(
              Credential.OAuth.make({
                type: "oauth",
                methodID: METHOD_ID,
                access: existing,
                refresh: existing,
                expires: 0,
              }),
            ),
          }
        }

        const flow = yield* Effect.tryPromise(() => startBundledFreebuffLogin())
        return {
          mode: "auto" as const,
          url: flow.url,
          instructions: "Complete sign-in in your browser. OpenCode will connect automatically once finished.",
          callback: Effect.tryPromise(() => flow.waitForCompletion()).pipe(
            Effect.map((token) =>
              Credential.OAuth.make({
                type: "oauth",
                methodID: METHOD_ID,
                access: token,
                refresh: token,
                expires: 0,
              }),
            ),
          ),
        }
      }),
  }
}

export const register = Effect.fn("FreebuffIntegration.register")(function* (ctx: Context) {
  yield* ctx.integration.transform((editor) => {
    editor.update(FreebuffProvider.ID, (integration) => {
      integration.name = "Freebuff"
    })
    editor.method.update(createOAuthMethod())
  })

  const connection = yield* ctx.integration.connection.active(FreebuffProvider.ID)
  if (!connection) return
  const loggedIn = yield* checkLocalAuth()
  const status: IntegrationConnection.Status | undefined = loggedIn
    ? undefined
    : {
        status: "needs_auth",
        message: "Sign in to Freebuff to start using Freebuff models.",
        url: "https://freebuff.com",
      }
  yield* ctx.integration.connection.status({
    integrationID: FreebuffProvider.ID,
    connection,
    status,
  })
})
