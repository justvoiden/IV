# The installer replaces the staged CLI in userData, but electron-builder only stops
# processes running from the install directory. The background service lives in
# userData, so a same-version reinstall leaves the old binary serving until the next
# reboot. Stop only this channel's staged CLI processes; discovery will spawn the new one.
# Electron's userData is %APPDATA%\rocks.iii.desktop on Windows, not %LOCALAPPDATA%.
$roots = @(
  (Join-Path $env:APPDATA 'rocks.iii.desktop\cli'),
  (Join-Path $env:LOCALAPPDATA 'rocks.iii.desktop\cli')
) | Where-Object { Test-Path $_ }

if ($roots.Count -eq 0) { exit 0 }

try {
  $processes = Get-CimInstance Win32_Process -Filter "Name = 'opencode-cli.exe'" -ErrorAction Stop
} catch {
  exit 0
}

foreach ($process in $processes) {
  $path = $process.ExecutablePath
  if (-not $path) { continue }
  foreach ($root in $roots) {
    $prefix = $root.TrimEnd('\') + '\'
    if ($path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
      Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
      break
    }
  }
}
exit 0
