param(
  [Parameter(Mandatory)][string]$SourceRoot,
  [Parameter(Mandatory)][string]$DepotToolsRoot,
  [switch]$Execute
)
$ErrorActionPreference = 'Stop'
$manifest = Get-Content -Raw (Join-Path $PSScriptRoot '..\manifests\chromium.json') | ConvertFrom-Json
if ($manifest.revision -notmatch '^[a-f0-9]{40}$') { throw 'Manifest must contain a pinned Chromium revision.' }
$source = [IO.Path]::GetFullPath($SourceRoot)
$depot = [IO.Path]::GetFullPath($DepotToolsRoot)
if ($source.Contains(' ') -or $depot.Contains(' ')) { throw 'Chromium paths cannot contain spaces.' }
if ($source -eq $depot -or $source.StartsWith($depot + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Source and depot_tools directories must be separate.' }
$volume = Get-Volume -DriveLetter ([IO.Path]::GetPathRoot($source).Substring(0, 1))
if ($volume.FileSystem -ne 'NTFS' -or $volume.SizeRemaining -lt 100GB) { throw 'Chromium checkout requires NTFS and at least 100 GiB free.' }
$src = Join-Path $source 'src'
if (Test-Path -LiteralPath $source) {
  $unexpected = @(Get-ChildItem -LiteralPath $source -Force | Where-Object { $_.Name -notin @('src', '.gclient', '.gclient_entries', 'mybrowser-build-logs') })
  if ($unexpected.Count) { throw "Source directory contains unrecognized data: $($unexpected[0].FullName)" }
  if ((Test-Path -LiteralPath $src) -and -not (Test-Path -LiteralPath (Join-Path $src '.git'))) { throw 'Existing src is not a Git checkout.' }
}
$steps = @('fetch chromium --no-history (only if checkout absent)', "git -C src fetch origin tag $($manifest.tag)", "git -C src checkout $($manifest.revision) (only if clean)", 'gclient sync', 'verify HEAD and source status')
if (-not $Execute) { $steps; return }
foreach ($tool in @('fetch.bat', 'gclient.bat')) { if (-not (Test-Path -LiteralPath (Join-Path $depot $tool))) { throw "Missing depot_tools $tool" } }
if (-not (Test-Path -LiteralPath $source)) { New-Item -ItemType Directory -Path $source | Out-Null }
$logDir = Join-Path $source 'mybrowser-build-logs'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null
$log = Join-Path $logDir "fetch-$(Get-Date -Format yyyyMMdd-HHmmss).log"
$statePath = Join-Path $logDir 'fetch-state.json'
$state = [ordered]@{ stage = 'starting'; revision = $manifest.revision; source = $src; log = $log; updatedAt = ''; error = $null }
function Save-State([string]$stage, [string]$errorText = '') {
  $state.stage = $stage
  $state.updatedAt = (Get-Date).ToUniversalTime().ToString('o')
  $state.error = if ($errorText) { $errorText } else { $null }
  $state | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $statePath -Encoding UTF8
}
function Run-Step([string]$stage, [scriptblock]$command) {
  Save-State $stage
  & $command 2>&1 | Tee-Object -FilePath $log -Append
  if ($LASTEXITCODE -ne 0) { throw "$stage failed with exit code $LASTEXITCODE; see $log" }
}
$env:PATH = "$depot;$env:PATH"
$env:DEPOT_TOOLS_WIN_TOOLCHAIN = '0'
Push-Location $source
try {
  if (-not (Test-Path -LiteralPath (Join-Path $src '.git'))) {
    Run-Step 'fetching' { & (Join-Path $depot 'fetch.bat') chromium --no-history }
  }
  $dirty = @(& git -C $src status --porcelain --untracked-files=no)
  if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect Chromium source status.' }
  if ($dirty.Count) { throw 'Chromium source has local changes; checkout would overwrite them.' }
  Run-Step 'fetching-tag' { & git -C $src fetch origin tag $manifest.tag }
  Run-Step 'checking-out' { & git -C $src checkout --detach $manifest.revision }
  Run-Step 'syncing-deps' { & (Join-Path $depot 'gclient.bat') sync }
  $actual = (& git -C $src rev-parse HEAD).Trim()
  if ($LASTEXITCODE -ne 0 -or $actual -ne $manifest.revision) { throw "Unexpected source revision: $actual" }
  Save-State 'complete'
} catch {
  Save-State 'failed' $_.Exception.Message
  throw
} finally { Pop-Location }
