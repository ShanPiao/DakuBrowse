# Run from PowerShell on the Windows host. Only this checkout's WSL disk is exposed for writes.
param(
  [ValidateSet('status','runtime-init','init','source','sync','follow','hooks','baseline','test-baseline','patched','test-patched','stage-bundle','accept-custom','rollback','stop')]
  [string]$Stage = 'status',
  [ValidateRange(1,8)][int]$Jobs = 4,
  [ValidateRange(1,48)][int]$Hours = 12
)
$ErrorActionPreference = 'Stop'
$Stage = $Stage.ToLowerInvariant()
$disk = 'D:\src\chromium-linux\wsl-store'
$mount = '/mnt/wsl/mybrowser-build'
$name = 'mybrowser-kernel'
$label = 'org.mybrowser.role=kernel'
$repo = (Resolve-Path -LiteralPath "$PSScriptRoot\..\..").Path
function Invoke-LinuxCommand {
  param([string[]]$Arguments)
  & wsl.exe -d ubuntu-plain --exec @Arguments
  if ($LASTEXITCODE -ne 0) { throw "WSL command failed ($LASTEXITCODE)" }
}
function Invoke-WslScript {
  param(
    [string]$Distribution,
    [string]$Script,
    [switch]$Root,
    [switch]$StdinOnly,
    [int]$TimeoutSeconds = 0
  )
  $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Script))
  $flags = if ($StdinOnly) { '-s' } else { '-se' }
  $bashCommand = "printf %s $encoded | base64 -d | bash $flags"
  $arguments = @('-d', $Distribution)
  if ($Root) { $arguments += @('-u', 'root') }
  if ($TimeoutSeconds -gt 0) {
    $arguments += @('--exec', 'timeout', "${TimeoutSeconds}s", 'bash', '-c', $bashCommand)
  } else {
    $arguments += @('--exec', 'bash', '-c', $bashCommand)
  }
  & wsl.exe @arguments
}
function Get-KernelContainer {
  $rows = @(Invoke-LinuxCommand -Arguments @('docker','ps','-a','--no-trunc','--filter',"label=$label",'--format','{{.ID}} {{.Names}} {{.Status}}'))
  return $rows
}
$active = @(Get-KernelContainer)
if ($Stage -eq 'stop') {
  foreach ($row in $active) {
    if ($row -match '^([a-f0-9]{64}) mybrowser-kernel ') {
      Invoke-LinuxCommand -Arguments @('docker','stop','--timeout','45',$Matches[1])
    }
  }
  return
}
$distribution = @(Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss' |
  Get-ItemProperty | Where-Object DistributionName -eq MyBrowserBuild)
if ($distribution.Count -ne 1 -or ($distribution[0].BasePath -replace '^\\\\\?\\','').TrimEnd('\') -ne $disk) {
  throw 'MyBrowserBuild must be registered at the dedicated D: disk. See docs/KERNEL_BUILD.md.'
}
if ($Stage -notin 'status','runtime-init','follow' -and $active.Count) { throw "Kernel task present: $active" }
if ($Stage -ne 'status' -and (Get-PSDrive D).Free -le 105GB) { throw 'D: reserve reached' }
# A shared bind mount can survive WSL distro idle shutdown. Compare the device and inode on both sides.
$prepare = @'
set -eu
if [ ! -e /mybrowser ]; then install -d -o 1000 -g 1000 -m 0755 /mybrowser; fi
test -d /mybrowser && test ! -L /mybrowser || exit 2
p=/mnt/wsl/mybrowser-build
test ! -L "$p"
mkdir -p "$p"
if ! mountpoint -q "$p"; then
  test -z "$(ls -A "$p")"
  mount --bind /mybrowser "$p"
fi
test "$(stat -c %d:%i /mybrowser)" = "$(stat -c %d:%i "$p")"
stat -c %d:%i /mybrowser
# PowerShell appends a CRLF when piping this here-string to WSL.
'@
$identity = (Invoke-WslScript -Distribution MyBrowserBuild -Script $prepare.Replace([string][char]13,'')) -join "`n"
if ($LASTEXITCODE -ne 0 -or $identity.Trim() -notmatch '^\d+:\d+$') { throw 'Invalid project mount' }
$visible = Invoke-LinuxCommand -Arguments @('stat','-c','%d:%i',$mount)
if ($visible -ne $identity) { throw 'WSL storage identity mismatch' }
if ($Stage -eq 'runtime-init') {
  # Only the dedicated Ubuntu distribution receives runtime libraries. No changes to Docker or other distros.
  $install = @'
set -eu
test "$(id -u ubuntu)" = 1000
if [ ! -e /work ] && [ ! -L /work ]; then ln -s /mybrowser /work; fi
test "$(readlink -f /work)" = /mybrowser
export DEBIAN_FRONTEND=noninteractive
# Finish any interrupted package configuration before apt takes the frontend lock.
dpkg --configure -a
apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=45 update
apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=45 install -y --no-install-recommends \
  ca-certificates git python3-venv fonts-liberation libasound2t64 libatomic1 libatk-bridge2.0-0t64 \
  libatk1.0-0t64 libcups2t64 libdbus-1-3 libdrm2 libgbm1 libnss3 libnspr4 libpango-1.0-0 procps \
  libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 libxtst6 libcairo2
apt-get clean
# absorb CRLF
'@
  Invoke-WslScript -Distribution MyBrowserBuild -Root -TimeoutSeconds 10800 -Script $install.Replace([string][char]13,'')
  if ($LASTEXITCODE -ne 0) { throw 'Dedicated WSL runtime dependency installation failed' }
  & wsl.exe -d MyBrowserBuild -u ubuntu --exec unshare --user --map-current-user --pid --net --fork true
  if ($LASTEXITCODE -ne 0) { throw 'WSL user namespace test failed' }
  & wsl.exe -d MyBrowserBuild -u ubuntu --exec python3 -c 'import venv, ensurepip, sys; print(sys.version)'
  if ($LASTEXITCODE -ne 0) { throw 'Missing WSL Python runtime' }
  return
}
if ($Stage -eq 'status') {
  if ($active) { $active } else { 'No project container' }
  Get-PSDrive C,D | Select-Object Name,Free | Format-Table
  & wsl.exe -d ubuntu-plain --exec test -f "$mount/logs/state.json"
  if ($LASTEXITCODE -eq 0) { Invoke-LinuxCommand -Arguments @('cat',"$mount/logs/state.json") }
  else { Write-Output 'No stage record yet' }
  # Count only visible checkout markers. DEPS also includes conditional projects, GCS and CIPD.
  $count = @'
cd /mnt/wsl/mybrowser-build/checkout/src || exit 0
if [ -f .gitmodules ]; then
  grep -F "path = " .gitmodules | cut -d " " -f3- | while read -r p; do
    case "$p" in /*|*..*) continue ;; esac
    if [ -f "$p/.git/HEAD" ]; then echo 1; fi
  done | wc -l
fi
# absorb CRLF
'@
  $markers = Invoke-WslScript -Distribution ubuntu-plain -StdinOnly -Script $count.Replace([string][char]13,'')
  if ($null -ne $markers) { "Dependency Git HEAD files (not a completion percentage): $markers" }
  return
}
if ($Stage -eq 'follow') {
  # Attach to this exact sync job, never take over a stale record or a replacement job.
  if ($active.Count -ne 1 -or $active[0] -notmatch '^([a-f0-9]{64}) mybrowser-kernel Up ') {
    throw 'Follow requires one live MyBrowser sync container.'
  }
  $id = $Matches[1]
  $record = "$mount/logs/state.json"
  $before = (Invoke-LinuxCommand -Arguments @('cat',$record)) -join "`n" | ConvertFrom-Json
  if ($before.stage -ne 'sync' -or $before.status -ne 'running') { throw 'Expected a sync job' }
  "Following $id ($($before.log)) until sync finishes"
  $code = Invoke-LinuxCommand -Arguments @('docker','wait',$id)
  $after = (Invoke-LinuxCommand -Arguments @('cat',$record)) -join "`n" | ConvertFrom-Json
  if ($code -ne '0' -or $after.status -ne 'passed' -or $after.log -ne $before.log -or !$after.dependenciesSha256) {
    throw 'Sync stopped or evidence changed. Do not advance.'
  }
  foreach ($next in 'hooks','baseline','test-baseline') {
    & $PSCommandPath -Stage $next -Hours $Hours -Jobs $Jobs
    if ($LASTEXITCODE -ne 0) { throw "Stopped after $next" }
  }
  return
}
$linuxRepo = Invoke-LinuxCommand -Arguments @('wslpath','-a',$repo)
if ($linuxRepo -match '[,\r\n]') { throw 'Unsupported mount path' }
$meter = 'D:\src\chromium-linux\disk-meter'
if (!(Test-Path -LiteralPath $meter)) { New-Item -ItemType Directory -Path $meter | Out-Null }
if ((Get-Item -LiteralPath $meter).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected disk meter link' }
if ($Stage -in 'test-baseline','test-patched','accept-custom') {
  # Docker's default policy blocks creation of user namespaces on this machine.
  # Use the unprivileged user of the project distro for the actual Chromium sandbox.
  & wsl.exe -d MyBrowserBuild -u ubuntu --exec env 'HOME=/work/home' 'DEPOT_TOOLS_UPDATE=0' `
    "PYTHONPATH=$linuxRepo/packages/python-sdk/src" 'PYTHONDONTWRITEBYTECODE=1' `
    'MYBROWSER_WSL_RUNTIME=1' timeout -k 60 $(if ($Stage -eq 'accept-custom') { '45m' } else { '30m' }) `
    python3 -u "$linuxRepo/kernel/scripts/linux_task.py" $Stage "$Jobs"
  if ($LASTEXITCODE -ne 0) { throw "WSL runtime test failed ($LASTEXITCODE)" }
  return
}
$image = if ($Stage -in 'init','source','sync','rollback') {
  'golang@sha256:ea47ee45f1284d60f9cc09cb2c3bb4f508c256b640bd8bb30342ff13d1adcb52'
} else {
  $builder = (Invoke-LinuxCommand -Arguments @('docker','image','inspect','mybrowser/linux-build:159')) -join "`n" | ConvertFrom-Json
  if ($builder.Config.Labels.'org.mybrowser.role' -ne 'linux-build-env') { throw 'Unexpected build environment' }
  $builder.Id
}
$releaseEnv = @()
foreach ($envName in 'MYBROWSER_OUT_DIR','MYBROWSER_LOGS_DIR','MYBROWSER_GN_CONFIG') {
  $envValue = [Environment]::GetEnvironmentVariable($envName)
  if ($envValue) { $releaseEnv += @('-e', "$envName=$envValue") }
}
$run = @('docker','run','--pull','never','--rm','--init','--stop-timeout','45','--name',$name,'--label',$label,
  '--cpus',"$Jobs",'--memory','12g','--memory-swap','16g','--pids-limit','4096','--user','1000:1000',
  '--mount',"type=bind,source=$mount,target=/work",
  '--mount','type=bind,source=/mnt/d/src/chromium-linux/disk-meter,target=/host-d,readonly',
  '--mount',"type=bind,source=$linuxRepo/kernel,target=/kernel,readonly",
  '--mount',"type=bind,source=$linuxRepo/packages/python-sdk/src,target=/sdk,readonly",
  '--workdir','/work','-e','HOME=/work/home','-e','DEPOT_TOOLS_UPDATE=0','-e','PYTHONPATH=/sdk') + $releaseEnv + @(
  '-e','PYTHONDONTWRITEBYTECODE=1',$image,'timeout','-k','60',"$($Hours)h",'python3','-u','/kernel/scripts/linux_task.py',$Stage,"$Jobs")
Invoke-LinuxCommand -Arguments $run
