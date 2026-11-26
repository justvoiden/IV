export * as PortReclaim from "./port-reclaim"

// A packaged app stages one CLI per version under <userData>/cli. An update can leave the
// previous stage serving on the fixed port while the new client looks in a new state root,
// sees no registration and waits for a bind that cannot succeed. Reclaim only that exact
// case: a listener whose executable is a staged opencode-cli under the same userData root.
// Anything else keeps the existing slow-fail path with its explicit port message.
import { AppProcess } from "@opencode/util/process"
import { ChildProcess } from "effect/process"
import { Effect } from "effect"
import path from "node:path"

export function listenerPid(output: string, port: number, hostname?: string): number | undefined {
  for (const line of output.split(/\r?\n/)) {
    const cells = line.trim().split(/\s+/)
    const local = cells.find((cell) => cell.endsWith(`:${port}`) && /^\d+\.\d+\.\d+\.\d+:/.test(cell))
    if (!local) continue
    const address = local.slice(0, local.lastIndexOf(":"))
    if (hostname && hostname !== "0.0.0.0" && hostname !== "::" && address !== hostname && address !== "127.0.0.1")
      continue
    if (cells.some((cell) => /^\d+$/.test(cell) && Number(cell) > 0))
      return Number(cells.find((cell) => /^\d+$/.test(cell)))
  }
  return undefined
}

export function isStagedCli(executable: string | undefined, stateHome: string | undefined) {
  if (!executable || !stateHome) return false
  const normalize = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
  const root = `${normalize(path.join(stateHome, "cli"))}/`
  const file = normalize(executable)
  return file.startsWith(root) && /\/[^/]+\/opencode-cli(\.exe)?$/.test(file)
}

const run = (command: string, args: ReadonlyArray<string>) =>
  AppProcess.Service.pipe(
    Effect.flatMap((appProcess) =>
      appProcess.run(ChildProcess.make(command, args, { stdin: "ignore" }), {
        timeout: "3 seconds",
        maxOutputBytes: 8192,
      }),
    ),
    Effect.map((result) => (result.exitCode === 0 ? result.stdout.toString("utf8").trim() : "")),
    Effect.orElseSucceed(() => ""),
  )

/** Terminate a stale staged CLI holding the port. Returns false for every other owner. */
export const reclaim = Effect.fnUntraced(function* (port: number, hostname: string) {
  const pid = listenerPid(
    yield* run(
      process.platform === "win32" ? "netstat.exe" : "lsof",
      process.platform === "win32" ? ["-ano", "-p", "TCP"] : ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"],
    ),
    port,
    hostname,
  )
  if (pid === undefined || pid === process.pid) return false
  const executable = yield* run(
    process.platform === "win32" ? "powershell.exe" : "ps",
    process.platform === "win32"
      ? ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').ExecutablePath`]
      : ["-o", "command=", "-p", String(pid)],
  )
  if (!isStagedCli(executable, process.env.XDG_STATE_HOME)) return false
  return yield* Effect.try(() => process.kill(pid, "SIGTERM")).pipe(
    Effect.map(() => true),
    Effect.orElseSucceed(() => false),
  )
})
