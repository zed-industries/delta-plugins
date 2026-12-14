// Use the same cross-process lock as delta-claude. Recheck under the lock
// because another plugin may have installed Delta since discovery.
const locations = `
case "$(uname -s)" in
  Darwin) set -- "$HOME/Applications/Delta.app/Contents/MacOS/delta" /Applications/Delta.app/Contents/MacOS/delta ;;
  Linux) set -- "$HOME/.local/delta.app/bin/delta" ;;
  *) echo 'Automatic Delta setup supports macOS and Linux only.' >&2; exit 1 ;;
esac
`;

export const discoverUnix = `
set -eu
: "\${HOME:?HOME is required}"
${locations}
set -f
IFS=:
for directory in $PATH; do
  case "$directory" in
    /*) cli="\${directory%/}/delta"; if [ -f "$cli" ] && [ -x "$cli" ]; then printf 'path %s\\n' "$cli"; fi ;;
  esac
done
unset IFS
for cli; do
  if [ -x "$cli" ]; then printf 'installed %s\\n' "$cli"; fi
done
`;

export const installUnix = `
set -eu
: "\${HOME:?HOME is required}"
mkdir -p "$HOME/.cache"
lock="$HOME/.cache/delta-claude-install.lock"
if ! mkdir "$lock" 2>/dev/null; then
  echo "Another Delta plugin may be installing. Wait and retry. If no installation is running, remove $lock and retry." >&2
  exit 1
fi
work=
cleanup() {
  if [ -n "$work" ]; then rm -rf "$work"; fi
  rmdir "$lock"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
${locations}
for cli; do
  if [ -x "$cli" ]; then printf '%s\\n' "$cli"; exit 0; fi
done
work=$(mktemp -d)
curl --fail --show-error --silent --location --proto '=https' --connect-timeout 30 --max-time 120 https://delta.dev/install.sh -o "$work/install.sh"
if cli=$(sh "$work/install.sh" --locate-cli); then
  printf '%s\\n' "$cli"
else
  sh "$work/install.sh" --non-interactive
fi
`;

// Read the native registry view even from a 32-bit host, without relying
// on a PATH refresh after installation.
const locateWindows = String.raw`
foreach ($hive in @([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryHive]::LocalMachine)) {
  $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, [Microsoft.Win32.RegistryView]::Registry64)
  try {
    $key = $base.OpenSubKey('Software\Zed Industries\Delta')
    if ($key) {
      try {
        $folder = $key.GetValue('InstallFolder')
        if ($folder -is [string] -and [IO.Path]::IsPathRooted($folder)) {
          $cli = Join-Path $folder 'bin\delta.exe'
          if ([IO.File]::Exists($cli)) { Write-Output "installed $cli"; exit 0 }
        }
      } finally { $key.Dispose() }
    }
  } finally { $base.Dispose() }
}
`;

const powershell = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
`;

export const discoverWindows =
  powershell +
  String.raw`
foreach ($directory in $env:PATH.Split(';')) {
  if ($directory -match '^(?:[A-Za-z]:[\\/]|\\\\)') {
    $cli = [IO.Path]::Combine($directory, 'delta.exe')
    if ([IO.File]::Exists($cli)) { Write-Output "path $cli" }
  }
}
` +
  locateWindows;

export const installWindows =
  powershell +
  String.raw`
$lock = $null
$work = $null
$running = $false
$lockPath = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'delta-claude-install.lock'
try {
  try {
    $lock = [IO.File]::Open($lockPath, 'CreateNew', 'Write', 'None')
  } catch {
    throw "Another Delta installation may be running. Let it finish before retrying. If no installer is running, remove $lockPath and retry."
  }
  ${locateWindows}
  $architecture = $env:PROCESSOR_ARCHITEW6432
  if (-not $architecture) { $architecture = $env:PROCESSOR_ARCHITECTURE }
  switch ($architecture) {
    'AMD64' { $architecture = 'x86_64' }
    'ARM64' { $architecture = 'aarch64' }
    default { throw "Unsupported Windows architecture: $architecture" }
  }
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $release = Invoke-RestMethod -TimeoutSec 30 -Uri "https://delta.dev/api/releases/stable/latest/asset?asset=delta&os=windows&arch=$architecture"
  $url = $null
  if ($release.url -isnot [string] -or
      -not [Uri]::TryCreate($release.url, [UriKind]::Absolute, [ref]$url) -or
      $url.Scheme -ne 'https') { throw 'The release API did not return an HTTPS download URL.' }
  $work = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString())
  [void][IO.Directory]::CreateDirectory($work)
  $setup = Join-Path $work 'delta-setup.exe'
  Invoke-WebRequest -UseBasicParsing -TimeoutSec 120 -Uri $url.AbsoluteUri -OutFile $setup
  $process = Start-Process -FilePath $setup -ArgumentList '/passive', '/norestart' -PassThru
  $running = $true
  if (-not $process.WaitForExit(420000)) {
    throw "The Delta installer is still running. Let it finish before retrying. Its files remain at $work. Once it finishes, remove $lockPath before retrying."
  }
  $running = $false
  switch ($process.ExitCode) {
    0 { }
    1602 { throw 'Delta installation was cancelled.' }
    1223 { throw 'Delta installation permission was cancelled.' }
    3010 { throw 'Restart Windows to finish installing Delta, then retry.' }
    1641 { throw 'The Delta installer initiated a Windows restart. Finish restarting before retrying.' }
    default { throw "The Delta installer failed with exit code $($process.ExitCode)." }
  }
} finally {
  if ($lock) {
    $lock.Dispose()
    if (-not $running) {
      Remove-Item -LiteralPath $lockPath -Force
      if ($work) { Remove-Item -LiteralPath $work -Recurse -Force }
    }
  }
}
`;
