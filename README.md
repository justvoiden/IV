```text
.-==-. .-==-.      .-==-.
:#@@#:  :#@@#:    :#@@#:
.*@@*.   .*@@*.  .*@@*.
.*@@*.    .*@@*..*@@*.
.*@@*.     .*@@@@@@*.
:#@@#:      .*@@@@*.
'-==-'       '-==-'
```

# IV (Ivy)

Privacy-first Windows desktop coding agent built on [OpenCode](https://github.com/anomalyco/opencode) (`v2.4.1`). Zero telemetry, built-in egress routing, session renewal, Markdown rules, and support for free, local, and BYOK models.

- **Website & Download:** [iii.rocks/app](https://iii.rocks/app/)
- **Changelog:** [iii.rocks/app/changelog](https://iii.rocks/app/changelog/)

---

## Features

- **Telemetry stripped out** — Sentry crash reporting, OpenTelemetry trace export, error-report phone-home, and upstream auto-updater calls are removed at the source.
- **Built-in egress routing** — route outbound requests through **Direct (IPv6/IPv4)**, a **Custom** HTTP/HTTPS/SOCKS5 proxy, or bundled portable userspace tunnels (**Psiphon**, **Lantern**, **WARP**, **Tor** with bridges, **I2P**, **VPNGate**) — no admin rights or system VPN install required.
- **Device support check & VPN detection** — inspects Windows IPv6 adapter bindings, global IPv6 prefix availability, active VPN adapters, and live exit ASN directly in the egress panel, with a one-click IPv6 enabler and Split Tunneling guidance.
- **Session renewal & free-limit recovery** — removes the composer lockout panel and upsell modal, supports one-click session revival, and persists Auto-renew and last-used egress preferences across restarts.
- **Plain Markdown rules & local usage tracker** — manage repository rules from the composer and track local 1h/24h session usage and rate limits.
- **OpenCode v2.4.1 foundation** — includes the refreshed v2.4.1 UI, Code Mode, Automations, remote Machines, session search, and Windows taskbar badges/jump lists.

---

## Download (Windows)

Grab the latest signed Windows x64 installer from [iii.rocks/app/#install](https://iii.rocks/app/#install).

SHA-256 checksums for every release are published at `https://iii.rocks/downloads/SHA256SUMS.txt`.

---

## Building from Source

### Prerequisites

- [Bun](https://bun.sh/) `1.4+`
- [Go](https://go.dev/) `1.22+` *(optional — only needed to rebuild `vpngate-proxy`)*
- Windows x64 (for packaging the NSIS desktop installer)

### Install dependencies

```bash
bun install
```

### Run Desktop in Dev Mode

```bash
cd packages/desktop
bun run dev
```

### Download Portable Network Dependencies (Windows)

Bundled binaries (`tor`, `usque`, `ptc`, `lantern-headless`, `emissary-cli`, `vpngate-proxy`) are excluded from git and fetched into `packages/desktop/resources/network/` before packaging:

```bash
cd packages/desktop
bun run script/network-dependencies.ts
```

### Build CLI + Windows Installer

```powershell
$env:OPENCODE_CHANNEL = "prod"
$env:OPENCODE_VERSION = "1.1.1"

# 1. Build CLI
cd packages/cli
bun run script/build.ts --single
Copy-Item -Recurse -Force dist\cli-windows-x64 dist\cli-windows-x64-baseline

# 2. Build & pack Desktop
cd ..\desktop
bun run build
Set-Content -NoNewline resources\opencode-cli.version "1.1.1"
bun run pack

# 3. Pack NSIS installer
$stage = "$PWD\dist-stage-app"
Copy-Item -Recurse -Force ..\..\dist\desktop\app $stage
$env:OPENCODE_DESKTOP_APP = $stage
bun run pack
Remove-Item -Recurse -Force $stage
```

The installer outputs to `dist/desktop/opencode-desktop-win-x64.exe`.

---

## Credits & License

Built on top of [anomalyco/opencode](https://github.com/anomalyco/opencode). Released under the [MIT License](LICENSE).
