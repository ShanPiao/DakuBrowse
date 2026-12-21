param(
  [Parameter(Mandatory)][string]$SourceRoot,
  [Parameter(Mandatory)][string]$DepotToolsRoot,
  [ValidateSet('Dev', 'Release')][string]$Configuration = 'Dev',
  [switch]$Execute
)
$ErrorActionPreference = 'Stop'
$source = [IO.Path]::GetFullPath($SourceRoot)
$chromiumSrc = Join-Path $source 'src'
$manifest = Get-Content -Raw (Join-Path $PSScriptRoot '..\manifests\chromium.json') | ConvertFrom-Json
$out = if ($Configuration -eq 'Dev') { 'out\MyBrowserDev' } else { 'out\MyBrowserRelease' }
$argsFile = Join-Path $PSScriptRoot "..\configs\$Configuration.gn"
$argsText = (Get-Content -Raw -LiteralPath $argsFile).Trim()
if (-not $Execute) { "gn gen $out --args=`"$argsText`""; "autoninja -C $out chrome"; return }
if (-not (Test-Path -LiteralPath (Join-Path $chromiumSrc 'BUILD.gn'))) { throw 'Chromium source checkout is missing.' }
if (-not (Test-Path -LiteralPath (Join-Path $DepotToolsRoot 'gn.bat'))) { throw 'depot_tools GN launcher is missing.' }
$volume = Get-Volume -DriveLetter ([IO.Path]::GetPathRoot($source).Substring(0, 1))
if ($volume.SizeRemaining -lt 100GB) { throw 'Less than 100 GiB free; build paused.' }
$actual = (& git -C $chromiumSrc rev-parse HEAD).Trim()
if ($actual -ne $manifest.revision) { throw "Source revision mismatch: $actual" }
$dirty = @(& git -C $chromiumSrc status --porcelain --untracked-files=no)
if ($LASTEXITCODE -ne 0 -or $dirty.Count) { throw 'Baseline build requires an unmodified Chromium checkout.' }
$env:PATH = "$DepotToolsRoot;$env:PATH"
$env:DEPOT_TOOLS_WIN_TOOLCHAIN = '0'
$logDir = Join-Path $source 'mybrowser-build-logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir "$(Get-Date -Format yyyyMMdd-HHmmss)-$Configuration.log"
$statePath = Join-Path $logDir "build-$Configuration-state.json"
$state = [ordered]@{ stage = 'starting'; revision = $actual; configuration = $Configuration; args = $argsText; log = $log; updatedAt = ''; error = $null }
function Save-State([string]$stage, [string]$errorText = '') {
  $state.stage = $stage
  $state.updatedAt = (Get-Date).ToUniversalTime().ToString('o')
  $state.error = if ($errorText) { $errorText } else { $null }
  $state | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $statePath -Encoding UTF8
}
Push-Location $chromiumSrc
try {
  Save-State 'generating'
  & (Join-Path $DepotToolsRoot 'gn.bat') gen $out "--args=$argsText" 2>&1 | Tee-Object -FilePath $log
  if ($LASTEXITCODE -ne 0) { throw "GN failed; see $log" }
  Save-State 'building'
  & (Join-Path $DepotToolsRoot 'autoninja.bat') -C $out chrome 2>&1 | Tee-Object -FilePath $log -Append
  if ($LASTEXITCODE -ne 0) { throw "Build failed; see $log" }
  $binary = Join-Path $chromiumSrc "$out\chrome.exe"
  if (-not (Test-Path -LiteralPath $binary)) { throw 'Build completed without chrome.exe' }
  $record = [ordered]@{ revision = $actual; configuration = $Configuration; binary = $binary; sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $binary).Hash; completedAt = (Get-Date).ToUniversalTime().ToString('o') }
  $record | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $logDir "$(Get-Date -Format yyyyMMdd-HHmmss)-$Configuration.json")
  Save-State 'complete'
} catch {
  Save-State 'failed' $_.Exception.Message
  throw
} finally { Pop-Location }
