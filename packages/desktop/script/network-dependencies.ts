import { $ } from "bun"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { copyFile, mkdir, readdir, rm } from "node:fs/promises"
import path from "node:path"
import { getCurrentCli } from "./utils"

// Only portable userspace binaries, geo-IP data, and licenses enter the bundle.
// No MSI installs, Windows services, or TUN drivers are used.
const cli = getCurrentCli()
if (cli.os !== "win32" || cli.cpu !== "x64") {
  throw new Error(`Bundled network dependencies currently target windows-x64 only, not ${cli.target}`)
}

const root = path.resolve(import.meta.dir, "../resources/network")
await mkdir(root, { recursive: true })

async function fetchVerified(url: string, dest: string, expectedSha256: string, label: string) {
  if (!(await Bun.file(dest).exists())) {
    const response = await fetch(url)
    if (!response.ok) throw new Error(`${label} download failed: ${response.status}`)
    await Bun.write(dest, await response.arrayBuffer())
  }
  const bytes = new Uint8Array(await Bun.file(dest).arrayBuffer())
  const actual = createHash("sha256").update(bytes).digest("hex")
  if (actual !== expectedSha256) {
    throw new Error(`${label} checksum mismatch: expected ${expectedSha256}, got ${actual}`)
  }
}

// 1. Tor Expert Bundle (includes tor.exe + pluggable_transports: snowflake/lyrebird/obfs4)
const torArchive = path.join(root, "tor-bundle.tar.gz")
await fetchVerified(
  "https://archive.torproject.org/tor-package-archive/torbrowser/15.0.26/tor-expert-bundle-windows-x86_64-15.0.26.tar.gz",
  torArchive,
  "c1988c701de2f24f7d098d1d6d7f507b58f27740d097f29c246e0524d639b252",
  "Tor expert bundle",
)
await $`tar -xf ${torArchive} tor data/geoip data/geoip6 docs`.cwd(root)

// 2. usque (pure userspace Cloudflare MASQUE -> local SOCKS5/HTTP proxy)
const usqueDir = path.join(root, "usque")
const usqueZip = path.join(root, "usque-windows-amd64.zip")
await mkdir(usqueDir, { recursive: true })
await fetchVerified(
  "https://github.com/Diniboy1123/usque/releases/download/v4.2.1/usque_4.2.1_windows_amd64.zip",
  usqueZip,
  "f6f7f0a1a2bc9bcc15cf563ec1f892d00690a92c086b23ed3211b802209099e7",
  "usque",
)
await $`tar -xf ${usqueZip} -C ${usqueDir}`

// 3. Psiphon Tunnel Core (standalone console client exposing local HTTP/SOCKS proxy)
const psiphonDir = path.join(root, "psiphon")
await mkdir(psiphonDir, { recursive: true })
await fetchVerified(
  "https://raw.githubusercontent.com/Psiphon-Labs/psiphon-tunnel-core-binaries/a2d060359347de09aa0ca8b30bd7060d0e05845e/windows/psiphon-tunnel-core-i686.exe",
  path.join(psiphonDir, "ptc.exe"),
  "1dddb142e489b604a5ef27e0ae1edf6b58aa67c40ce7122387af0f1d45f3f8c4",
  "Psiphon tunnel core",
)

// 4. Lantern Headless (extracted portably from MSI via administrative unpack — never installed)
const lanternDir = path.join(root, "lantern")
const lanternMsi = path.join(root, "lantern-headless-x64.msi")
await mkdir(lanternDir, { recursive: true })
await fetchVerified(
  "https://github.com/getlantern/lantern-headless-client/releases/download/v1.2.8/lantern-headless-x64.msi",
  lanternMsi,
  "6d9a98269ddfecdba10e8944194a3ad4fdb908e002341a979fabb09ed9b038fa",
  "Lantern headless",
)
const lanternExe = path.join(lanternDir, "lantern-headless.exe")
if (!existsSync(lanternExe)) {
  const stage = path.join(root, "_lantern_stage")
  await rm(stage, { recursive: true, force: true })
  await mkdir(stage, { recursive: true })
  await $`msiexec /a ${lanternMsi} /quiet TARGETDIR=${stage}`
  // Locate extracted executable inside administrative unpack tree
  const stack = [stage]
  let found: string | undefined
  while (stack.length > 0 && !found) {
    const current = stack.pop()!
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.name.toLowerCase().endsWith(".exe")) {
        found = full
        break
      }
    }
  }
  if (!found) throw new Error("Failed to locate lantern-headless executable inside MSI unpack")
  await copyFile(found, lanternExe)
  await rm(stage, { recursive: true, force: true })
}

// 5. I2P via emissary-cli v0.3.1 (Rust I2P stack — headless-safe, portable userspace binary, Defender-clean)
const i2pDir = path.join(root, "i2p")
await mkdir(i2pDir, { recursive: true })
await fetchVerified(
  "https://github.com/eepnet/emissary/releases/download/v0.3.1/emissary-cli.exe",
  path.join(i2pDir, "emissary-cli.exe"),
  "a6c8d7764ffa518c0a8ac1f0e6cbe4b04ea401db99f1e56fbb6cd37f2647fab1",
  "emissary-cli (I2P)",
)

// 6. VPNGate via vpngate-proxy (pure-Go userspace OpenVPN + gVisor netstack -> HTTP proxy)
const vpngateDir = path.join(root, "vpngate")
const vpngateExe = path.join(vpngateDir, "vpngate-proxy.exe")
await mkdir(vpngateDir, { recursive: true })
if (!existsSync(vpngateExe)) {
  const goBin = process.env.GO_BINARY ?? (existsSync(path.join(process.env.USERPROFILE ?? "", ".local", "go", "bin", "go.exe"))
    ? path.join(process.env.USERPROFILE ?? "", ".local", "go", "bin", "go.exe")
    : "go")
  await $`${goBin} build -trimpath -ldflags=-s -w -o ${vpngateExe} .`
    .cwd(path.resolve(import.meta.dir, "vpngate-proxy"))
    .env({ ...process.env, CGO_ENABLED: "0" })
}

console.log(`Portable network dependencies prepared in ${root}`)
