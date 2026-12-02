import { execFile, spawn, type ChildProcess } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from "node:http"
import { createConnection, createServer as createNetServer, type AddressInfo } from "node:net"
import { networkInterfaces, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { sharedEgress } from "@opencode/util/egress"
import type {
  EgressExit,
  EgressProvider,
  EgressPublicFeed,
  EgressState,
  EgressSupportCheck,
  EgressTier,
  EgressUpdatePayload,
} from "@opencode/protocol/groups/egress"

const execute = promisify(execFile)

export type ManagedProvider = Exclude<EgressProvider, "custom">

type ManagedDaemon = {
  provider: ManagedProvider
  child?: ChildProcess
  server?: HttpServer
  cleanup?: () => Promise<void> | void
  url: string
  port: number
  controlPort?: number
  cookiePath?: string
  dataDir: string
  ephemeralDir?: string
}

function daemonAlive(daemon: ManagedDaemon | undefined): boolean {
  if (!daemon) return false
  if (daemon.server) return daemon.server.listening
  return daemon.child ? daemon.child.exitCode === null : false
}

const DEFAULT_PSIPHON_CONFIG = {
  ClientPlatform: "Windows_10",
  ClientVersion: "1",
  PropagationChannelId: "FFFFFFFFFFFFFFFF",
  SponsorId: "FFFFFFFFFFFFFFFF",
  EgressRegion: "",
  RemoteServerListUrl: "https://s3.amazonaws.com//psiphon/web/mjr4-p23r-puwl/server_list_compressed",
  RemoteServerListDownloadFilename: "remote_server_list",
  RemoteServerListSignaturePublicKey:
    "MIICIDANBgkqhkiG9w0BAQEFAAOCAg0AMIICCAKCAgEAt7Ls+/39r+T6zNW7GiVpJfzq/xvL9SBH5rIFnk0RXYEYavax3WS6HOD35eTAqn8AniOwiH+DOkvgSKF2caqk/y1dfq47Pdymtwzp9ikpB1C5OfAysXzBiwVJlCdajBKvBZDerV1cMvRzCKvKwRmvDmHgphQQ7WfXIGbRbmmk6opMBh3roE42KcotLFtqp0RRwLtcBRNtCdsrVsjiI1Lqz/lH+T61sGjSjQ3CHMuZYSQJZo/KrvzgQXpkaCTdbObxHqb6/+i1qaVOfEsvjoiyzTxJADvSytVtcTjijhPEV6XskJVHE1Zgl+7rATr/pDQkw6DPCNBS1+Y6fy7GstZALQXwEDN/qhQI9kWkHijT8ns+i1vGg00Mk/6J75arLhqcodWsdeG/M/moWgqQAnlZAGVtJI1OgeF5fsPpXu4kctOfuZlGjVZXQNW34aOzm8r8S0eVZitPlbhcPiR4gT/aSMz/wd8lZlzZYsje/Jr8u/YtlwjjreZrGRmG8KMOzukV3lLmMppXFMvl4bxv6YFEmIuTsOhbLTwFgh7KYNjodLj/LsqRVfwz31PgWQFTEPICV7GCvgVlPRxnofqKSjgTWI4mxDhBpVcATvaoBl1L/6WLbFvBsoAUBItWwctO2xalKxF5szhGm8lccoc5MZr8kfE0uxMgsxz4er68iCID+rsCAQM=",
  UseIndistinguishableTLS: true,
  DisableTactics: true,
}

export function resolveNetworkResources(): string | undefined {
  const candidates: string[] = []
  if (process.env.OPENCODE_NETWORK_RESOURCES) candidates.push(process.env.OPENCODE_NETWORK_RESOURCES)
  const execDir = dirname(process.execPath)
  candidates.push(
    join(execDir, "network"),
    join(execDir, "..", "network"),
    join(execDir, "..", "resources", "network"),
  )
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA
    if (localAppData) {
      candidates.push(
        join(localAppData, "Programs", "Ivy", "resources", "network"),
        join(localAppData, "Programs", "IV", "resources", "network"),
      )
    }
    const programFiles = process.env.ProgramFiles
    if (programFiles) {
      candidates.push(join(programFiles, "Ivy", "resources", "network"))
    }
  }
  return candidates.find((dir) => existsSync(dir))
}

function appNetworkDir(...segments: string[]) {
  return join(process.env.LOCALAPPDATA ?? tmpdir(), "Ivy", "network", ...segments)
}

/** Reserve an ephemeral free TCP port on 127.0.0.1 for a spawned local proxy. */
export async function allocatePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer()
    server.unref()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close((err) => {
        if (err) reject(err)
        else if (!port) reject(new Error("Failed to allocate local port."))
        else resolve(port)
      })
    })
  })
}

export function normalizeCountry(raw: string | null | undefined): string | null {
  if (!raw) return null
  const clean = raw.trim().toUpperCase()
  if (!clean || clean === "AUTO") return null
  if (!/^[A-Z]{2}$/.test(clean)) {
    throw new Error(`Invalid country code "${raw}". Expected a 2-letter ISO code like DE, NL, GB, JP, or US.`)
  }
  return clean
}

export function normalizeProxyUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error("Proxy URL cannot be empty.")
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`
  let parsed: URL
  try {
    parsed = new URL(withScheme)
  } catch {
    throw new Error(`Invalid proxy URL: ${raw}`)
  }
  if (!["http:", "https:", "socks4:", "socks5:", "socks5h:"].includes(parsed.protocol)) {
    throw new Error(`Unsupported proxy scheme: ${parsed.protocol}`)
  }
  if (!parsed.hostname || !parsed.port) {
    throw new Error(`Proxy URL must include host and port: ${raw}`)
  }
  return parsed.toString().replace(/\/$/, "")
}

function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port })
    const finish = (ready: boolean) => {
      socket.destroy()
      resolve(ready)
    }
    socket.setTimeout(1000)
    socket.once("connect", () => finish(true))
    socket.once("error", () => finish(false))
    socket.once("timeout", () => finish(false))
  })
}

function probeHttpConnect(port: number, timeoutMs = 10_000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port })
    let settled = false
    const finish = (ready: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ready)
    }
    socket.setTimeout(timeoutMs)
    socket.once("connect", () => socket.write("CONNECT api.ipify.org:443 HTTP/1.1\r\nHost: api.ipify.org:443\r\n\r\n"))
    socket.once("data", (chunk) => finish(/^HTTP\/1\.[01] 200/.test(chunk.toString("latin1"))))
    socket.once("timeout", () => finish(false))
    socket.once("error", () => finish(false))
    socket.once("close", () => finish(false))
  })
}

async function stopChild(daemon: ManagedDaemon) {
  if (daemon.server) {
    await new Promise<void>((resolve) => daemon.server!.close(() => resolve()))
  }
  if (daemon.child) {
    const child = daemon.child
    const exited =
      child.exitCode !== null
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 5_000)
            child.once("exit", () => {
              clearTimeout(timer)
              resolve()
            })
          })
    child.kill()
    await exited
  }
  if (daemon.cleanup) {
    await Promise.resolve(daemon.cleanup()).catch(() => undefined)
  }
  if (daemon.ephemeralDir) {
    void rm(daemon.ephemeralDir, { recursive: true, force: true }).catch(() => {})
  }
}

function torControl(commands: string[], port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port })
    const pending = [...commands]
    let buffer = ""
    const fail = (error: Error) => {
      socket.destroy()
      reject(error)
    }
    const next = () => {
      const command = pending.shift()
      if (command) {
        socket.write(`${command}\r\n`)
        return
      }
      socket.destroy()
      resolve()
    }
    socket.setTimeout(5000)
    socket.once("connect", next)
    socket.once("error", fail)
    socket.once("timeout", () => fail(new Error("Tor control request timed out.")))
    socket.once("end", () => fail(new Error("Tor closed the control connection before completing the request.")))
    socket.on("data", (chunk) => {
      buffer += chunk.toString()
      const lines = buffer.split("\r\n")
      buffer = lines.pop() ?? ""
      for (const line of lines) {
        if (line.startsWith("250 ")) {
          next()
          return
        }
        if (/^[45]\d\d[ -]/.test(line)) fail(new Error(`Tor control: ${line}`))
      }
    })
  })
}

async function spawnAndWait(
  binary: string,
  args: string[],
  cwd?: string,
  env?: NodeJS.ProcessEnv,
): Promise<ChildProcess> {
  const child = spawn(binary, args, { cwd, env: env ? { ...process.env, ...env } : undefined, windowsHide: true, stdio: "ignore" })
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve)
    child.once("error", reject)
  })
  return child
}

function waitDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

async function startTor(bridges: boolean, country: string | null, signal?: AbortSignal): Promise<ManagedDaemon> {
  const resources = resolveNetworkResources()
  const binary =
    process.env.OPENCODE_TOR_BINARY ??
    join(resources ?? appNetworkDir("tor"), "tor", process.platform === "win32" ? "tor.exe" : "tor")
  if (!existsSync(binary)) {
    throw new Error(`Tor binary not found at ${binary}. Run desktop network-dependencies or set OPENCODE_TOR_BINARY.`)
  }

  const dataDir = appNetworkDir("tor-data")
  await mkdir(dataDir, { recursive: true })
  const httpPort = await allocatePort()
  const socksPort = await allocatePort()
  const controlPort = await allocatePort()
  const configPath = join(dataDir, "torrc")
  const cookiePath = join(dataDir, "control_auth_cookie")

  const lines = [
    `SocksPort 127.0.0.1:${socksPort}`,
    `HTTPTunnelPort 127.0.0.1:${httpPort} IsolateSOCKSAuth`,
    `ControlPort 127.0.0.1:${controlPort}`,
    "CookieAuthentication 1",
    `DataDirectory ${JSON.stringify(dataDir.replaceAll("\\", "/"))}`,
  ]
  if (resources) {
    const geoip = join(resources, "data", "geoip")
    const geoip6 = join(resources, "data", "geoip6")
    if (existsSync(geoip)) lines.push(`GeoIPFile ${JSON.stringify(geoip.replaceAll("\\", "/"))}`)
    if (existsSync(geoip6)) lines.push(`GeoIPv6File ${JSON.stringify(geoip6.replaceAll("\\", "/"))}`)
  }
  if (bridges) {
    const ptDir = join(dirname(binary), "pluggable_transports")
    const lyrebird = join(ptDir, process.platform === "win32" ? "lyrebird.exe" : "lyrebird")
    const snowflake = join(ptDir, process.platform === "win32" ? "snowflake-client.exe" : "snowflake-client")
    const obfs4 = join(ptDir, process.platform === "win32" ? "obfs4proxy.exe" : "obfs4proxy")
    const snowflakeBridge =
      "Bridge snowflake 192.0.2.3:80 2B280B23E1107BB62ABFC40DDCC8824814F80A72 fingerprint=2B280B23E1107BB62ABFC40DDCC8824814F80A72 url=https://1098762253.rsc.cdn77.org/ fronts=www.cdn77.com,www.phpmyadmin.net ice=stun:stun.l.google.com:19302,stun:stun.antisip.com:3478,stun:stun.bluesip.net:3478,stun:stun.dus.net:3478,stun:stun.epygi.com:3478,stun:stun.sonetel.com:3478,stun:stun.uls.co.za:3478,stun:stun.voipgate.com:3478,stun:stun.voys.nl:3478 utls-imitate=hellorandomizedalpn"
    if (existsSync(lyrebird)) {
      lines.push(
        "UseBridges 1",
        `ClientTransportPlugin snowflake,obfs4 exec ${JSON.stringify(lyrebird.replaceAll("\\", "/"))}`,
        snowflakeBridge,
      )
    } else if (existsSync(snowflake)) {
      lines.push(
        "UseBridges 1",
        `ClientTransportPlugin snowflake exec ${JSON.stringify(snowflake.replaceAll("\\", "/"))}`,
        snowflakeBridge,
      )
    } else if (existsSync(obfs4)) {
      lines.push("UseBridges 1", `ClientTransportPlugin obfs4 exec ${JSON.stringify(obfs4.replaceAll("\\", "/"))}`)
    }
  }

  if (country) {
    lines.push(`ExitNodes {${country.toLowerCase()}}`, "StrictNodes 0")
  }
  await writeFile(configPath, `${lines.join("\n")}\n`)
  const child = await spawnAndWait(binary, ["-f", configPath])
  const deadline = Date.now() + 45_000
  while (Date.now() < deadline) {
    if (signal?.aborted || child.exitCode !== null) break
    if ((await listening(httpPort)) && (await probeHttpConnect(httpPort, 6000))) {
      if (signal?.aborted) break
      return {
        provider: "tor",
        child,
        url: `http://127.0.0.1:${httpPort}`,
        port: httpPort,
        controlPort,
        cookiePath,
        dataDir,
      }
    }
    await waitDelay(500, signal)
  }
  child.kill()
  if (signal?.aborted) throw new Error("Tor connection cancelled.")
  throw new Error("Tor did not establish a circuit within 45 seconds.")
}

function dialSocks5(
  socksHost: string,
  socksPort: number,
  targetHost: string,
  targetPort: number,
  timeoutMs = 10_000,
): Promise<ReturnType<typeof createConnection>> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: socksHost, port: socksPort })
    let settled = false
    let stage: "greeting" | "connect" = "greeting"
    let buf: Buffer = Buffer.alloc(0)

    const timer = setTimeout(() => {
      fail(new Error(`SOCKS5 handshake timed out (${socksHost}:${socksPort})`))
    }, timeoutMs)

    const cleanup = () => {
      clearTimeout(timer)
      socket.removeListener("data", onData)
      socket.removeListener("error", onError)
      socket.removeListener("close", onClose)
    }

    const fail = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(err)
    }

    const onError = (err: Error) => fail(err)
    const onClose = () => fail(new Error("SOCKS5 proxy closed connection during handshake"))

    const onData = (chunk: Buffer) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk])
      if (stage === "greeting") {
        if (buf.length < 2) return
        if (buf[0] !== 0x05 || buf[1] !== 0x00) {
          fail(new Error(`SOCKS5 greeting rejected: ${buf[0]}, ${buf[1]}`))
          return
        }
        buf = buf.subarray(2)
        stage = "connect"
        const hostBuf = Buffer.from(targetHost, "utf8")
        if (hostBuf.length > 255) {
          fail(new Error("Target hostname too long for SOCKS5"))
          return
        }
        const req = Buffer.alloc(7 + hostBuf.length)
        req[0] = 0x05
        req[1] = 0x01 // CONNECT
        req[2] = 0x00
        req[3] = 0x03 // DOMAINNAME (remote DNS via WARP)
        req[4] = hostBuf.length
        hostBuf.copy(req, 5)
        req.writeUInt16BE(targetPort, 5 + hostBuf.length)
        socket.write(req)
      }
      if (stage === "connect") {
        if (buf.length < 4) return
        if (buf[0] !== 0x05 || buf[1] !== 0x00) {
          fail(new Error(`SOCKS5 CONNECT failed with reply code 0x${buf[1]!.toString(16)}`))
          return
        }
        const atyp = buf[3]
        let replyLen = 0
        if (atyp === 0x01) replyLen = 4 + 4 + 2
        else if (atyp === 0x04) replyLen = 4 + 16 + 2
        else if (atyp === 0x03) {
          if (buf.length < 5) return
          replyLen = 4 + 1 + buf[4]! + 2
        } else {
          fail(new Error(`SOCKS5 unsupported address type: ${atyp}`))
          return
        }
        if (buf.length < replyLen) return
        const extra = buf.subarray(replyLen)
        settled = true
        cleanup()
        if (extra.length > 0) socket.unshift(extra)
        resolve(socket)
      }
    }

    socket.once("connect", () => {
      socket.write(Buffer.from([0x05, 0x01, 0x00]))
    })
    socket.on("data", onData)
    socket.once("error", onError)
    socket.once("close", onClose)
  })
}

function resolveWarpCli(): string {
  if (process.env.OPENCODE_WARP_CLI?.trim()) return process.env.OPENCODE_WARP_CLI.trim()
  if (process.platform === "win32") {
    const standard = "C:\\Program Files\\Cloudflare\\Cloudflare WARP\\warp-cli.exe"
    if (existsSync(standard)) return standard
  }
  return "warp-cli"
}

async function rotateWarpDesktop(signal?: AbortSignal): Promise<void> {
  const cli = resolveWarpCli()
  const socksPort = Number(process.env.OPENCODE_WARP_PROXY_PORT || 40000)
  await execute(cli, ["disconnect"], { windowsHide: true, timeout: 10_000 }).catch(() => undefined)
  if (signal?.aborted) throw new Error("WARP refresh cancelled.")
  await execute(cli, ["tunnel", "rotate-keys"], { windowsHide: true, timeout: 10_000 }).catch(() => undefined)
  if (signal?.aborted) throw new Error("WARP refresh cancelled.")
  await execute(cli, ["connect"], { windowsHide: true, timeout: 10_000 })

  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("WARP refresh cancelled.")
    try {
      const status = await execute(cli, ["status"], { windowsHide: true, timeout: 5_000 })
      if (/connected/i.test(status.stdout) && !/disconnected|connecting/i.test(status.stdout) && (await listening(socksPort))) {
        return
      }
    } catch {
      // keep polling until connected
    }
    await waitDelay(400, signal)
  }
}

async function startWarpDesktop(signal?: AbortSignal): Promise<ManagedDaemon> {
  if (signal?.aborted) throw new Error("WARP connection cancelled.")
  const rawUrl = process.env.OPENCODE_WARP_PROXY_URL?.trim()
  let socksHost = "127.0.0.1"
  let socksPort = Number(process.env.OPENCODE_WARP_PROXY_PORT || 40000)
  if (rawUrl) {
    const parsed = new URL(rawUrl)
    socksHost = parsed.hostname || "127.0.0.1"
    socksPort = Number(parsed.port || 40000)
    // If the user explicitly configured an HTTP proxy URL, use it directly.
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      if (!(await listening(socksPort))) {
        throw new Error(`WARP proxy is not listening on ${socksHost}:${socksPort}.`)
      }
      return {
        provider: "warp",
        url: rawUrl,
        port: socksPort,
        dataDir: appNetworkDir("warp-desktop"),
      }
    }
  }

  if (!(await listening(socksPort))) {
    throw new Error(
      `Cloudflare WARP desktop local proxy is not listening on ${socksHost}:${socksPort}. Enable Proxy mode in the WARP app (or run 'warp-cli mode proxy && warp-cli connect') or set OPENCODE_WARP_PROXY_PORT.`,
    )
  }

  // Bun's fetch({ proxy }) only speaks HTTP/CONNECT, while Cloudflare WARP's local proxy
  // speaks SOCKS5. Bridge local HTTP/CONNECT -> WARP SOCKS5 in-process.
  const server = createHttpServer((req, res) => {
    if (!req.url) {
      res.writeHead(400)
      res.end()
      return
    }
    let target: URL
    try {
      target = new URL(req.url)
    } catch {
      res.writeHead(400)
      res.end()
      return
    }
    const targetPort = Number(target.port || (target.protocol === "https:" ? 443 : 80))
    void dialSocks5(socksHost, socksPort, target.hostname, targetPort)
      .then((socksSocket) => {
        const upstream = httpRequest(
          {
            hostname: target.hostname,
            port: targetPort,
            path: `${target.pathname}${target.search}`,
            method: req.method,
            headers: req.headers,
            createConnection: () => socksSocket,
          },
          (upRes) => {
            res.writeHead(upRes.statusCode ?? 502, upRes.headers)
            upRes.pipe(res)
          },
        )
        upstream.on("error", () => {
          if (!res.headersSent) res.writeHead(502)
          res.end()
        })
        req.pipe(upstream)
      })
      .catch(() => {
        if (!res.headersSent) res.writeHead(502)
        res.end()
      })
  })

  server.on("connect", (req, clientSocket, head) => {
    const raw = req.url ?? ""
    const lastColon = raw.lastIndexOf(":")
    const host = (lastColon > 0 ? raw.slice(0, lastColon) : raw).replace(/^\[|\]$/g, "")
    const targetPort = Number(lastColon > 0 ? raw.slice(lastColon + 1) : 443) || 443

    void dialSocks5(socksHost, socksPort, host, targetPort)
      .then((upstream) => {
        if (clientSocket.destroyed) {
          upstream.destroy()
          return
        }
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
        if (head.length > 0) upstream.write(head)
        upstream.pipe(clientSocket)
        clientSocket.pipe(upstream)
        upstream.once("error", () => {
          if (!clientSocket.destroyed) clientSocket.destroy()
        })
        upstream.once("close", () => {
          if (!clientSocket.destroyed) clientSocket.destroy()
        })
        clientSocket.once("error", () => upstream.destroy())
        clientSocket.once("close", () => upstream.destroy())
      })
      .catch(() => {
        if (!clientSocket.destroyed) {
          clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n")
          clientSocket.destroy()
        }
      })
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const localPort = (server.address() as AddressInfo).port

  if (signal?.aborted) {
    server.close()
    throw new Error("WARP connection cancelled.")
  }

  return {
    provider: "warp",
    server,
    url: `http://127.0.0.1:${localPort}`,
    port: localPort,
    dataDir: appNetworkDir("warp-desktop"),
  }
}

async function startPsiphon(country: string | null, signal?: AbortSignal): Promise<ManagedDaemon> {
  const resources = resolveNetworkResources()
  const name = process.platform === "win32" ? "ptc.exe" : "psiphon-tunnel-core"
  const binary =
    process.env.OPENCODE_PSIPHON_BINARY ??
    [appNetworkDir("psiphon", name), ...(resources ? [join(resources, "psiphon", name)] : [])].find((p) =>
      existsSync(p),
    ) ??
    appNetworkDir("psiphon", name)
  if (!existsSync(binary)) {
    throw new Error(
      `Psiphon tunnel core not found at ${binary}. Run desktop network-dependencies or set OPENCODE_PSIPHON_BINARY.`,
    )
  }

  const httpPort = await allocatePort()
  const socksPort = await allocatePort()
  const dataDir = await mkdtemp(join(tmpdir(), "ivy-psiphon-"))
  const configPath = join(dataDir, "config.json")
  const customConfig = process.env.OPENCODE_PSIPHON_CONFIG
  const base =
    customConfig && existsSync(customConfig)
      ? (JSON.parse(readFileSync(customConfig, "utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>)
      : DEFAULT_PSIPHON_CONFIG

  await writeFile(
    configPath,
    JSON.stringify({
      ...base,
      EgressRegion: country ?? "",
      LocalHttpProxyPort: httpPort,
      LocalSocksProxyPort: socksPort,
    }),
  )
  const child = await spawnAndWait(binary, ["-config", configPath, "-dataRootDirectory", dataDir])
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (signal?.aborted || child.exitCode !== null) break
    if ((await listening(httpPort)) && (await probeHttpConnect(httpPort, 2500))) {
      if (signal?.aborted) break
      return {
        provider: "psiphon",
        child,
        url: `http://127.0.0.1:${httpPort}`,
        port: httpPort,
        dataDir,
        ephemeralDir: dataDir,
      }
    }
    await waitDelay(500, signal)
  }
  child.kill()
  void rm(dataDir, { recursive: true, force: true }).catch(() => {})
  if (signal?.aborted) throw new Error("Psiphon connection cancelled.")
  throw new Error("Psiphon did not establish a tunnel within 60 seconds.")
}

async function startLantern(signal?: AbortSignal): Promise<ManagedDaemon> {
  const resources = resolveNetworkResources()
  const name = process.platform === "win32" ? "lantern-headless.exe" : "lantern-headless"
  const binary =
    process.env.OPENCODE_LANTERN_BINARY ??
    [appNetworkDir("lantern", name), ...(resources ? [join(resources, "lantern", name)] : [])].find((p) =>
      existsSync(p),
    ) ??
    appNetworkDir("lantern", name)
  if (!existsSync(binary)) {
    throw new Error(
      `Lantern headless binary not found at ${binary}. Run desktop network-dependencies or set OPENCODE_LANTERN_BINARY.`,
    )
  }

  const httpPort = await allocatePort()
  const socksPort = await allocatePort()
  const dataDir = await mkdtemp(join(tmpdir(), "ivy-lantern-"))
  const child = await spawnAndWait(
    binary,
    [
      "--data-path",
      dataDir,
      "start",
      "--http-proxy-addr",
      `127.0.0.1:${httpPort}`,
      "--socks-proxy-addr",
      `127.0.0.1:${socksPort}`,
    ],
    dataDir,
    { APPDATA: dataDir },
  )
  const deadline = Date.now() + 45_000
  while (Date.now() < deadline) {
    if (signal?.aborted || child.exitCode !== null) break
    if ((await listening(httpPort)) && (await probeHttpConnect(httpPort, 6000))) {
      if (signal?.aborted) break
      return {
        provider: "lantern",
        child,
        url: `http://127.0.0.1:${httpPort}`,
        port: httpPort,
        dataDir,
        ephemeralDir: dataDir,
      }
    }
    await waitDelay(500, signal)
  }
  child.kill()
  void rm(dataDir, { recursive: true, force: true }).catch(() => {})
  if (signal?.aborted) throw new Error("Lantern connection cancelled.")
  throw new Error("Lantern did not establish a tunnel within 45 seconds.")
}

const DEFAULT_I2P_OUTPROXY = "5d4s7pcvfdpftfk7npc7hllyujhufsdprtrf4o53i44rgsa2xbwa.b32.i2p"

async function startI2p(signal?: AbortSignal): Promise<ManagedDaemon> {
  const resources = resolveNetworkResources()
  const name = process.platform === "win32" ? "emissary-cli.exe" : "emissary-cli"
  const binary =
    process.env.OPENCODE_I2P_BINARY ??
    [appNetworkDir("i2p", name), ...(resources ? [join(resources, "i2p", name)] : [])].find((p) => existsSync(p)) ??
    appNetworkDir("i2p", name)
  if (!existsSync(binary)) {
    throw new Error(
      `I2P binary (emissary-cli) not found at ${binary}. Run desktop network-dependencies or set OPENCODE_I2P_BINARY.`,
    )
  }

  const dataDir = appNetworkDir("i2p-data")
  await mkdir(dataDir, { recursive: true })
  const httpPort = await allocatePort()
  const socksPort = await allocatePort()
  const outproxy = process.env.OPENCODE_I2P_OUTPROXY ?? DEFAULT_I2P_OUTPROXY
  const child = await spawnAndWait(
    binary,
    [
      "-b",
      dataDir,
      "--overwrite-config",
      "--reseed-hosts",
      "https://i2p.novg.net/,https://reseed.stormycloud.org/",
      "--http-proxy-host",
      "127.0.0.1",
      "--http-proxy-port",
      String(httpPort),
      "--socks-proxy-host",
      "127.0.0.1",
      "--socks-proxy-port",
      String(socksPort),
      "--http-outproxy",
      outproxy,
      "--disable-ui",
      "--disable-metrics",
      "--disable-transit-tunnels",
      "--disable-upnp",
      "--disable-nat-pmp",
    ],
    dataDir,
  )
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (signal?.aborted || child.exitCode !== null) break
    if (await listening(httpPort)) {
      if (signal?.aborted) break
      return {
        provider: "i2p",
        child,
        url: `http://127.0.0.1:${httpPort}`,
        port: httpPort,
        dataDir,
      }
    }
    await waitDelay(500, signal)
  }
  child.kill()
  if (signal?.aborted) throw new Error("I2P connection cancelled.")
  throw new Error("I2P (emissary) did not open its local HTTP proxy within 60 seconds.")
}

async function startVpnGate(country: string | null, signal?: AbortSignal): Promise<ManagedDaemon> {
  const resources = resolveNetworkResources()
  const name = process.platform === "win32" ? "vpngate-proxy.exe" : "vpngate-proxy"
  const binary =
    process.env.OPENCODE_VPNGATE_BINARY ??
    [appNetworkDir("vpngate", name), ...(resources ? [join(resources, "vpngate", name)] : [])].find((p) =>
      existsSync(p),
    ) ??
    appNetworkDir("vpngate", name)
  if (!existsSync(binary)) {
    throw new Error(
      `VPNGate proxy binary not found at ${binary}. Run desktop network-dependencies or set OPENCODE_VPNGATE_BINARY.`,
    )
  }

  const httpPort = await allocatePort()
  const dataDir = appNetworkDir("vpngate-data")
  await mkdir(dataDir, { recursive: true })
  const args = ["-listen", `127.0.0.1:${httpPort}`]
  if (country) args.push("-country", country)
  const child = await spawnAndWait(binary, args, dataDir)
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (signal?.aborted || child.exitCode !== null) break
    if ((await listening(httpPort)) && (await probeHttpConnect(httpPort, 6000))) {
      if (signal?.aborted) break
      return {
        provider: "vpngate",
        child,
        url: `http://127.0.0.1:${httpPort}`,
        port: httpPort,
        dataDir,
      }
    }
    await waitDelay(500, signal)
  }
  child.kill()
  if (signal?.aborted) throw new Error("VPNGate connection cancelled.")
  throw new Error("VPNGate did not establish a tunnel within 60 seconds.")
}

function listGlobalIpv6(): Array<{ iface: string; address: string }> {
  const found: Array<{ iface: string; address: string }> = []
  for (const [iface, entries] of Object.entries(networkInterfaces())) {
    if (!entries) continue
    for (const entry of entries) {
      if (entry.family !== "IPv6" || entry.internal) continue
      const lower = entry.address.toLowerCase()
      if (lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd") || lower === "::1") continue
      found.push({ iface, address: entry.address })
    }
  }
  return found
}

function expandIpv6Hextets(addr: string): string[] | null {
  const clean = addr.split("%")[0] ?? addr
  const parts = clean.split("::")
  if (parts.length > 2) return null
  const left = parts[0] ? parts[0].split(":").filter(Boolean) : []
  const right = parts.length === 2 && parts[1] ? parts[1].split(":").filter(Boolean) : []
  const missing = 8 - (left.length + right.length)
  if (missing < 0) return null
  const full = [...left, ...Array.from({ length: missing }, () => "0"), ...right]
  return full.length === 8 ? full.map((h) => h.padStart(4, "0")) : null
}

async function tryMintEphemeralIpv6(iface: string, sampleAddr: string): Promise<string | null> {
  if (process.platform !== "win32") return null
  const hextets = expandIpv6Hextets(sampleAddr)
  if (!hextets) return null
  const rand = randomBytes(8)
  const suffix = [
    rand.readUInt16BE(0).toString(16),
    rand.readUInt16BE(2).toString(16),
    rand.readUInt16BE(4).toString(16),
    rand.readUInt16BE(6).toString(16),
  ]
  const candidate = [...hextets.slice(0, 4), ...suffix].join(":")
  try {
    await execute("netsh", ["interface", "ipv6", "add", "address", iface, `${candidate}/128`, "store=active"], {
      windowsHide: true,
      timeout: 5_000,
    })
    return candidate
  } catch {
    // Non-elevated session: fall back silently to rotating existing adapter IPv6 addresses.
    return null
  }
}

async function startIpv6(rotateIndex: number, tryMint: boolean): Promise<ManagedDaemon> {
  const candidates = listGlobalIpv6()
  if (candidates.length === 0) {
    throw new Error("No global IPv6 address found on any network adapter. Enable IPv6 on Ethernet or WiFi first.")
  }

  let chosen = candidates[rotateIndex % candidates.length]!
  let minted: { iface: string; address: string } | null = null
  if (tryMint) {
    const fresh = await tryMintEphemeralIpv6(chosen.iface, chosen.address)
    if (fresh) {
      chosen = { iface: chosen.iface, address: fresh }
      minted = chosen
    }
  }

  const localAddress = chosen.address
  const server = createHttpServer((req, res) => {
    if (!req.url) {
      res.writeHead(400)
      res.end()
      return
    }
    let target: URL
    try {
      target = new URL(req.url)
    } catch {
      res.writeHead(400)
      res.end()
      return
    }
    const upstream = httpRequest(
      {
        hostname: target.hostname,
        port: target.port || 80,
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers: req.headers,
        family: 6,
        localAddress,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers)
        upRes.pipe(res)
      },
    )
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
    req.pipe(upstream)
  })

  server.on("connect", (req, clientSocket, head) => {
    const raw = req.url ?? ""
    const lastColon = raw.lastIndexOf(":")
    const host = (lastColon > 0 ? raw.slice(0, lastColon) : raw).replace(/^\[|\]$/g, "")
    const port = Number(lastColon > 0 ? raw.slice(lastColon + 1) : 443) || 443

    let established = false
    const attach = (upstream: ReturnType<typeof createConnection>, onConnectFail?: () => void) => {
      upstream.once("connect", () => {
        established = true
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
        if (head.length > 0) upstream.write(head)
        upstream.pipe(clientSocket)
        clientSocket.pipe(upstream)
      })
      upstream.once("error", () => {
        upstream.destroy()
        if (!established && onConnectFail) {
          onConnectFail()
        } else if (!clientSocket.destroyed) {
          clientSocket.destroy()
        }
      })
      upstream.once("close", () => {
        if (established && !clientSocket.destroyed) clientSocket.destroy()
      })
      clientSocket.once("error", () => upstream.destroy())
      clientSocket.once("close", () => upstream.destroy())
    }

    const v6 = createConnection({ host, port, family: 6, localAddress })
    attach(v6, () => {
      // Fall back to IPv4 if IPv6 is unreachable or the destination host has no AAAA record.
      const v4 = createConnection({ host, port, family: 4 })
      attach(v4)
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const port = (server.address() as AddressInfo).port

  return {
    provider: "ipv6",
    server,
    cleanup: minted
      ? async () => {
          await execute("netsh", ["interface", "ipv6", "delete", "address", minted.iface, minted.address], {
            windowsHide: true,
            timeout: 5_000,
          }).catch(() => undefined)
        }
      : undefined,
    url: `http://127.0.0.1:${port}`,
    port,
    dataDir: appNetworkDir("ipv6"),
  }
}

export async function geonodeServers(
  limit = 30,
  country: string | null = null,
): Promise<Array<{ url: string; label: string }>> {
  const countryParam = country ? `&country=${encodeURIComponent(country)}` : ""
  const url = `https://proxylist.geonode.com/api/proxy-list?limit=${limit}&sort_by=latency&order=asc${countryParam}`
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) })
  if (!response.ok) throw new Error(`Geonode list returned ${response.status}`)
  const body = (await response.json()) as {
    data?: Array<{ ip?: string; port?: number; country?: string; protocols?: string[] }>
  }
  return (body.data ?? [])
    .filter(
      (entry): entry is { ip: string; port: number; country?: string; protocols?: string[] } =>
        !!entry.ip && !!entry.port && Number.isInteger(entry.port),
    )
    .map((entry) => {
      const scheme = entry.protocols?.includes("socks5")
        ? "socks5"
        : entry.protocols?.includes("https")
          ? "https"
          : "http"
      const country = (entry.country ?? "geo").replace(/[^A-Za-z0-9-]/g, "").slice(0, 8) || "geo"
      return { url: `${scheme}://${entry.ip}:${entry.port}`, label: `geonode-${country}` }
    })
}

export async function proxyscrapeServers(
  limit = 30,
  country: string | null = null,
): Promise<Array<{ url: string; label: string }>> {
  const countryParam = country ? encodeURIComponent(country) : "all"
  const url = `https://api.proxyscrape.com/v2/?request=displayproxies&protocol=http&timeout=5000&country=${countryParam}&ssl=all&anonymity=all`
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) })
  if (!response.ok) throw new Error(`ProxyScrape list returned ${response.status}`)
  const lines = (await response.text())
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^\d+\.\d+\.\d+\.\d+:\d+$/.test(line))
    .slice(0, limit)
  return lines.map((hostPort, idx) => ({
    url: `http://${hostPort}`,
    label: `proxyscrape-${idx + 1}`,
  }))
}

async function probeTcpReachable(proxyUrl: string, timeoutMs = 3_000): Promise<boolean> {
  const parsed = new URL(proxyUrl)
  const port = Number(parsed.port)
  return new Promise((resolve) => {
    const socket = createConnection({ host: parsed.hostname, port })
    const finish = (ok: boolean) => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once("connect", () => finish(true))
    socket.once("error", () => finish(false))
    socket.once("timeout", () => finish(false))
  })
}

/** Probe exit IP + country code via ipwho.is (fallback to ipify) through direct or active proxy. */
async function probeExit(
  proxyUrl: string | null,
  label: string | null,
  tier: EgressTier | null,
  quotaState: EgressExit["quotaState"],
): Promise<EgressExit> {
  const started = Date.now()
  const requestInit = (timeoutMs: number): RequestInit =>
    proxyUrl
      ? ({ proxy: proxyUrl, signal: AbortSignal.timeout(timeoutMs) } as RequestInit)
      : { signal: AbortSignal.timeout(timeoutMs) }

  if (label === "ipv6") {
    try {
      const res = await fetch("https://api64.ipify.org?format=json", requestInit(8_000))
      if (res.ok) {
        const data = (await res.json()) as { ip?: string }
        if (data.ip) {
          return { ip: data.ip, country: null, via: label, tier, quotaState, ms: Date.now() - started }
        }
      }
    } catch {
      // Fall through to standard probe below.
    }
  }

  try {
    const res = await fetch("https://ipwho.is/", requestInit(proxyUrl ? 12_000 : 8_000))
    if (res.ok) {
      const data = (await res.json()) as { ip?: string; country_code?: string; success?: boolean }
      if (data.ip) {
        return {
          ip: data.ip,
          country: data.country_code ? data.country_code.toUpperCase() : null,
          via: label,
          tier,
          quotaState,
          ms: Date.now() - started,
        }
      }
    }
  } catch {
    // Fall back to ipify below.
  }

  try {
    const res = await fetch("https://api.ipify.org?format=json", requestInit(proxyUrl ? 12_000 : 8_000))
    const data = (await res.json()) as { ip?: string }
    return { ip: data.ip ?? null, country: null, via: label, tier, quotaState, ms: Date.now() - started }
  } catch {
    return { ip: null, country: null, via: label, tier, quotaState, ms: Date.now() - started }
  }
}

type PersistedEgress = {
  mode: EgressProvider
  url?: string
  bridges?: boolean
  country?: string | null
  standby?: EgressProvider | null
  warpPoolSize?: number
  autoRotate429?: boolean
}

const EGRESS_STATE_FILE = () => appNetworkDir("egress-last.json")

function loadPersistedEgress(): PersistedEgress | null {
  try {
    const file = EGRESS_STATE_FILE()
    if (!existsSync(file)) return null
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<PersistedEgress>
    if (!parsed || typeof parsed.mode !== "string") return null
    return {
      mode: parsed.mode as EgressProvider,
      url: typeof parsed.url === "string" ? parsed.url : undefined,
      bridges: typeof parsed.bridges === "boolean" ? parsed.bridges : undefined,
      country: parsed.country === null || typeof parsed.country === "string" ? parsed.country : undefined,
      standby: parsed.standby === null || typeof parsed.standby === "string" ? (parsed.standby as EgressProvider | null) : undefined,
      warpPoolSize: typeof parsed.warpPoolSize === "number" ? parsed.warpPoolSize : undefined,
      autoRotate429: typeof parsed.autoRotate429 === "boolean" ? parsed.autoRotate429 : undefined,
    }
  } catch {
    return null
  }
}

async function savePersistedEgress(state: PersistedEgress | null) {
  try {
    const file = EGRESS_STATE_FILE()
    if (!state) {
      await rm(file, { force: true })
      return
    }
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify(state, null, 2))
  } catch {
    // Best-effort persistence; never block egress operations.
  }
}

export class EgressPool {
  private daemons = new Map<ManagedProvider, ManagedDaemon>()
  private warpExtras: ManagedDaemon[] = []
  private torBridges = false
  private country: string | null = null
  private standbyProvider: ManagedProvider | null = null
  private warpPoolSize = 1
  private autoRotate429 = true
  private lastFailover: { from: string; to: string | null; status: number; at: number } | null = null
  private lastAutoRefreshAt = 0
  private pendingSelect: AbortController | null = null
  private lastCustomUrl: string | undefined
  private ipv6RotateCursor = 0
  private router = sharedEgress()

  constructor() {
    this.router.setOnFailover((info) => {
      const now = Date.now()
      this.lastFailover = {
        from: info.from.label,
        to: info.to?.label ?? null,
        status: info.status,
        at: now,
      }
      if (this.autoRotate429 && info.status === 429 && !info.to && now - this.lastAutoRefreshAt > 15_000) {
        this.lastAutoRefreshAt = now
        void this.refresh().catch(() => undefined)
      }
    })

    const skipAutoConnect =
      process.env.OPENCODE_EGRESS_NO_AUTOCONNECT === "1" ||
      process.env.NODE_ENV === "test" ||
      process.env.BUN_ENV === "test" ||
      Boolean(process.env.VITEST)
    if (!skipAutoConnect) {
      queueMicrotask(() => {
        void this.restoreLast().catch(() => undefined)
      })
    }
  }

  private async restoreLast() {
    const saved = loadPersistedEgress()
    if (!saved) return
    if (typeof saved.warpPoolSize === "number" && Number.isFinite(saved.warpPoolSize)) {
      this.warpPoolSize = Math.min(4, Math.max(1, Math.round(saved.warpPoolSize)))
    }
    if (typeof saved.autoRotate429 === "boolean") {
      this.autoRotate429 = saved.autoRotate429
    }
    await this.select(saved.mode, saved.url, saved.bridges, saved.country, saved.standby)
  }

  private persistCurrent() {
    const snap = this.router.snapshot()
    if (!snap.activeProvider) {
      void savePersistedEgress(null)
      return
    }
    void savePersistedEgress({
      mode: snap.activeProvider,
      url: snap.activeProvider === "custom" ? (this.lastCustomUrl ?? snap.active ?? undefined) : undefined,
      bridges: this.torBridges,
      country: this.country,
      standby: this.standbyProvider,
      warpPoolSize: this.warpPoolSize,
      autoRotate429: this.autoRotate429,
    })
  }

  state(): EgressState {
    const snap = this.router.snapshot()
    const standbyDaemon = this.standbyProvider ? this.daemons.get(this.standbyProvider) : undefined
    return {
      enabled: snap.enabled,
      active: snap.active,
      activeTier: snap.activeTier,
      activeProvider: snap.activeProvider,
      standbyProvider: this.standbyProvider,
      standbyReady: daemonAlive(standbyDaemon),
      warpPoolSize: this.warpPoolSize,
      autoRotate429: this.autoRotate429,
      lastFailover: this.lastFailover,
      country: this.country,
      strategy: snap.strategy,
      torBridges: this.torBridges,
      proxies: snap.proxies,
      spoof: snap.spoof,
      stickyTTL: snap.stickyTTL,
      maxAttempts: snap.maxAttempts,
      stats: snap.stats,
    }
  }

  private async syncWarpExtras(_signal?: AbortSignal) {
    // WARP desktop app exposes a single local SOCKS5 proxy; no extra processes to spawn.
    return
  }

  private async startProvider(
    provider: ManagedProvider,
    forceRestart = false,
    signal?: AbortSignal,
    standby = false,
  ): Promise<ManagedDaemon> {
    const existing = this.daemons.get(provider)
    if (!forceRestart && daemonAlive(existing) && (await listening(existing!.port))) {
      this.router.upsertProxy({
        url: existing!.url,
        label: provider,
        tier: "encrypted",
        provider,
        weight: 1,
        healthy: true,
        standby,
      })
      return existing!
    }
    if (signal?.aborted) throw new Error(`${provider} connection cancelled.`)
    // Start the replacement daemon BEFORE stopping the old one so active traffic
    // never drops to the direct/personal IP during refresh or restart.
    let started: ManagedDaemon
    if (provider === "tor") started = await startTor(this.torBridges, this.country, signal)
    else if (provider === "warp") started = await startWarpDesktop(signal)
    else if (provider === "psiphon") started = await startPsiphon(this.country, signal)
    else if (provider === "lantern") started = await startLantern(signal)
    else if (provider === "i2p") started = await startI2p(signal)
    else if (provider === "ipv6") started = await startIpv6(this.ipv6RotateCursor++, forceRestart)
    else started = await startVpnGate(this.country, signal)

    if (signal?.aborted) {
      await stopChild(started)
      throw new Error(`${provider} connection cancelled.`)
    }

    this.daemons.set(provider, started)
    this.router.upsertProxy({
      url: started.url,
      label: provider,
      tier: "encrypted",
      provider,
      weight: 1,
      healthy: true,
      standby,
    })
    if (existing) {
      if (!standby && this.router.snapshot().active === existing.url) {
        this.router.setActive(started.url, "encrypted", provider)
      }
      this.router.removeProxy(existing.url)
      void stopChild(existing).catch(() => undefined)
    }
    return started
  }

  /** Warm a secondary encrypted daemon in the background for instant manual switching (never auto-selected). */
  private warmStandby(provider: ManagedProvider | null) {
    if (!provider) return
    void this.startProvider(provider, false, undefined, true).catch(() => undefined)
  }

  async select(
    mode: EgressProvider,
    url?: string,
    bridges?: boolean,
    country?: string | null,
    standby?: EgressProvider | null,
  ): Promise<EgressState> {
    this.pendingSelect?.abort()
    const controller = new AbortController()
    this.pendingSelect = controller
    const { signal } = controller

    const countryChanged = country !== undefined && normalizeCountry(country) !== this.country
    if (country !== undefined) this.country = normalizeCountry(country)
    const bridgesChanged = typeof bridges === "boolean" && bridges !== this.torBridges
    if (typeof bridges === "boolean") this.torBridges = bridges
    if (standby !== undefined) {
      this.standbyProvider = standby && standby !== "custom" && standby !== mode ? standby : null
    } else if (this.standbyProvider === mode) {
      // Keep backup enabled by rotating standby to another encrypted provider instead of turning it off.
      this.standbyProvider = mode === "warp" ? "psiphon" : "warp"
    }

    try {
      if (mode === "custom") {
        if (!url) throw new Error("Custom mode requires a proxy URL.")
        const normalized = normalizeProxyUrl(url)
        this.router.upsertProxy({
          url: normalized,
          label: normalized,
          tier: "custom",
          provider: "custom",
          weight: 1,
          healthy: true,
        })
        this.lastCustomUrl = normalized
        this.router.setActive(normalized, "custom", "custom")
        this.persistCurrent()
        return this.state()
      }
      const forceRestart =
        (mode === "tor" && (bridgesChanged || countryChanged)) ||
        ((mode === "psiphon" || mode === "vpngate") && countryChanged)
      const daemon = await this.startProvider(mode, forceRestart, signal, false)
      if (signal.aborted) throw new Error(`${mode} connection cancelled.`)
      this.router.setActive(daemon.url, "encrypted", mode)
      if (mode === "warp" && this.warpPoolSize > 1) {
        void this.syncWarpExtras(signal)
      }
      this.warmStandby(this.standbyProvider)
      this.persistCurrent()
      return this.state()
    } finally {
      if (this.pendingSelect === controller) this.pendingSelect = null
    }
  }

  async refresh(): Promise<{ state: EgressState; exit: EgressExit; changed: boolean | null }> {
    const before = await this.ip()
    const snap = this.router.snapshot()
    if (snap.activeProvider && snap.activeProvider !== "custom") {
      const daemon = this.daemons.get(snap.activeProvider)
      if (snap.activeProvider === "tor" && daemon?.controlPort) {
        const auth = daemon.cookiePath && existsSync(daemon.cookiePath) ? readFileSync(daemon.cookiePath).toString("hex") : '""'
        await torControl([`AUTHENTICATE ${auth}`, "SIGNAL NEWNYM"], daemon.controlPort)
        await new Promise((r) => setTimeout(r, 1_500))
      } else if (snap.activeProvider === "warp") {
        await rotateWarpDesktop()
      } else {
        const restarted = await this.startProvider(snap.activeProvider, true)
        this.router.setActive(restarted.url, "encrypted", snap.activeProvider)
      }
    }
    const after = await this.ip()
    const changed = before.ip && after.ip ? before.ip !== after.ip : null
    return { state: this.state(), exit: after, changed }
  }

  update(payload: EgressUpdatePayload): EgressState {
    this.router.configure({
      strategy: payload.strategy,
      stickyTTL: payload.stickyTTL,
      maxAttempts: payload.maxAttempts,
      spoof: payload.spoof,
    })
    if (typeof payload.torBridges === "boolean") this.torBridges = payload.torBridges
    if (payload.country !== undefined) this.country = normalizeCountry(payload.country)
    if (typeof payload.autoRotate429 === "boolean") this.autoRotate429 = payload.autoRotate429
    if (typeof payload.warpPoolSize === "number" && Number.isFinite(payload.warpPoolSize)) {
      this.warpPoolSize = Math.min(4, Math.max(1, Math.round(payload.warpPoolSize)))
      if (this.daemons.has("warp")) {
        void this.syncWarpExtras()
      }
    }
    if (payload.standbyProvider !== undefined) {
      const next = payload.standbyProvider
      this.standbyProvider =
        next && next !== "custom" && next !== this.router.snapshot().activeProvider ? next : null
      this.warmStandby(this.standbyProvider)
    }
    if (this.router.snapshot().activeProvider) this.persistCurrent()
    return this.state()
  }

  addCustomProxy(rawUrl: string): EgressState {
    const normalized = normalizeProxyUrl(rawUrl)
    const existing = this.router.snapshot().proxies.find((p) => p.url === normalized)
    if (!existing) {
      this.router.upsertProxy({
        url: normalized,
        label: normalized,
        tier: "custom",
        provider: "custom",
        weight: 1,
        healthy: true,
      })
    }
    return this.state()
  }

  async loadPublicFeed(feed: EgressPublicFeed = "all", limit = 20): Promise<EgressState> {
    const candidates: Array<{ url: string; label: string }> = []
    if (feed === "geonode" || feed === "all") {
      candidates.push(...(await geonodeServers(limit, this.country)))
    }
    if (feed === "proxyscrape" || feed === "all") {
      candidates.push(...(await proxyscrapeServers(limit, this.country)))
    }
    const checked = await Promise.all(
      candidates.map(async (item) => ({
        ...item,
        ok: await probeTcpReachable(item.url),
      })),
    )
    for (const item of checked) {
      if (!item.ok) continue
      this.router.upsertProxy({
        url: item.url,
        label: item.label,
        tier: "public",
        weight: 1,
        healthy: true,
      })
    }
    return this.state()
  }

  async disconnect(target: string): Promise<EgressState> {
    const entry = this.router.snapshot().proxies.find((p) => p.url === target || p.label === target)
    if (!entry) return this.state()
    this.router.removeProxy(entry.url)
    if (entry.provider && entry.provider !== "custom") {
      const daemon = this.daemons.get(entry.provider)
      if (daemon && daemon.url === entry.url) {
        await stopChild(daemon)
        this.daemons.delete(entry.provider)
      }
      if (this.standbyProvider === entry.provider) this.standbyProvider = null
    }
    this.persistCurrent()
    return this.state()
  }

  async reset(): Promise<EgressState> {
    this.pendingSelect?.abort()
    this.pendingSelect = null
    await Promise.all([...this.daemons.values(), ...this.warpExtras].map(stopChild))
    this.daemons.clear()
    this.warpExtras = []
    this.standbyProvider = null
    this.lastFailover = null
    this.lastCustomUrl = undefined
    this.router.clear()
    this.persistCurrent()
    return this.state()
  }

  async ip(): Promise<EgressExit> {
    const snap = this.router.snapshot()
    const active = snap.active ? snap.proxies.find((p) => p.url === snap.active) : undefined
    const quotaState = this.router.quotaStateFor(snap.active)
    const result = await probeExit(snap.active, active?.label ?? null, snap.activeTier, quotaState)
    this.router.recordProbe(snap.active, result.ip !== null)
    return result
  }

  async supportCheck(): Promise<EgressSupportCheck> {
    const platform = process.platform
    const globalV6 = listGlobalIpv6()
    const ipv6Addresses = globalV6.map((item) => item.address)
    const ipv6Enabled = ipv6Addresses.length > 0

    const vpnRe =
      /windscribe|mullvad|proton|wireguard|openvpn|nordlynx|surfshark|tailscale|zerotier|expressvpn|cyberghost|warp|tun\d|tap/i
    const vpnAdapters = Object.keys(networkInterfaces()).filter((name) => vpnRe.test(name))

    let disabledAdapters: string[] = []
    if (platform === "win32") {
      try {
        const { stdout } = await execute(
          "powershell",
          [
            "-NoProfile",
            "-Command",
            "Get-NetAdapterBinding -ComponentID ms_tcpip6 | Where-Object { -not $_.Enabled -and $_.Name -notmatch 'Bluetooth' } | Select-Object -ExpandProperty Name",
          ],
          { windowsHide: true, timeout: 6_000 },
        )
        disabledAdapters = stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
      } catch {
        // Ignore PowerShell lookup failure.
      }
    }

    const preferredAdapter =
      disabledAdapters.find((a) => /^ethernet$/i.test(a)) ??
      disabledAdapters.find((a) => /^wi-?fi$/i.test(a)) ??
      disabledAdapters[0]
    const enableCommand =
      platform === "win32" && preferredAdapter
        ? `Enable-NetAdapterBinding -Name "${preferredAdapter}" -ComponentID ms_tcpip6`
        : null

    let exitIp: string | null = null
    let exitIsp: string | null = null
    let exitAsn: string | null = null
    let exitIsHosting = false
    let exitIsProxy = false

    try {
      const ipRes = await fetch("https://api64.ipify.org?format=json", { signal: AbortSignal.timeout(6_000) })
      if (ipRes.ok) {
        const data = (await ipRes.json()) as { ip?: string }
        exitIp = data.ip ?? null
      }
    } catch {
      // Ignore probe error.
    }

    if (exitIp) {
      try {
        const metaRes = await fetch(
          `http://ip-api.com/json/${encodeURIComponent(exitIp)}?fields=status,isp,org,as,hosting,proxy`,
          { signal: AbortSignal.timeout(6_000) },
        )
        if (metaRes.ok) {
          const meta = (await metaRes.json()) as {
            status?: string
            isp?: string
            org?: string
            as?: string
            hosting?: boolean
            proxy?: boolean
          }
          if (meta.status === "success") {
            exitIsp = meta.isp ?? meta.org ?? null
            exitAsn = meta.as ?? null
            exitIsHosting = meta.hosting === true
            exitIsProxy = meta.proxy === true
          }
        }
      } catch {
        // Ignore metadata lookup error.
      }
    }

    const vpnDetected = exitIsHosting || exitIsProxy
    const reasons: string[] = []
    if (ipv6Enabled) {
      reasons.push(`Global IPv6 active (${ipv6Addresses.length} address${ipv6Addresses.length === 1 ? "" : "es"})`)
    } else if (disabledAdapters.length > 0) {
      reasons.push(`IPv6 is disabled on ${disabledAdapters.join(", ")}`)
    } else {
      reasons.push("No global IPv6 prefix detected from your ISP/router (IPv4 fallback will be used)")
    }

    if (vpnDetected) {
      reasons.push(
        `Outbound traffic exits through a VPN/datacenter IP (${exitIp ?? "unknown"}${exitIsp ? ` · ${exitIsp}` : ""})`,
      )
    } else if (exitIp) {
      reasons.push(`Clean residential exit (${exitIsp ?? exitIp})`)
    } else {
      reasons.push("Could not probe outbound exit IP")
    }

    const supported = !vpnDetected && (ipv6Enabled || Boolean(exitIp))
    return {
      platform,
      supported,
      ipv6Enabled,
      ipv6Addresses,
      disabledAdapters,
      enableCommand,
      vpnDetected,
      vpnAdapters,
      exitIp,
      exitIsp,
      exitAsn,
      exitIsHosting,
      exitIsProxy,
      reasons,
    }
  }

  async enableIpv6(adapter?: string): Promise<EgressSupportCheck> {
    if (process.platform !== "win32") {
      throw new Error("Automatic IPv6 enabling is only supported on Windows.")
    }
    const current = await this.supportCheck()
    const target =
      adapter?.trim() ||
      current.disabledAdapters.find((a) => /^ethernet$/i.test(a)) ||
      current.disabledAdapters.find((a) => /^wi-?fi$/i.test(a)) ||
      current.disabledAdapters[0]
    if (!target) return current
    if (!/^[A-Za-z0-9 _.-]{1,64}$/.test(target)) {
      throw new Error(`Invalid adapter name: ${target}`)
    }
    const inner = `Enable-NetAdapterBinding -Name '${target}' -ComponentID ms_tcpip6`
    await execute(
      "powershell",
      ["-NoProfile", "-Command", `Start-Process powershell -Verb RunAs -Wait -ArgumentList '-NoProfile -Command ${inner}'`],
      { windowsHide: true, timeout: 45_000 },
    )
    // Wait briefly for IPv6 Router Advertisement to assign a global /64 address.
    await new Promise((r) => setTimeout(r, 2_500))
    return this.supportCheck()
  }
}

export const egressPool = new EgressPool()
