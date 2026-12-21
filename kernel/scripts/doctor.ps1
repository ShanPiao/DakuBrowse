param(
  [string]$SourceRoot = 'D:\src\chromium',
  [string]$DepotToolsRoot = 'D:\src\depot_tools',
  [string]$ReportPath = ''
)
$ErrorActionPreference = 'Stop'

function Find-Command([string]$Name) {
  $command = Get-Command $Name -ErrorAction SilentlyContinue
  if ($command) { return $command.Source }
  return $null
}

$os = Get-CimInstance Win32_OperatingSystem
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$volume = Get-Volume -DriveLetter ([IO.Path]::GetPathRoot($SourceRoot).Substring(0, 1))
$vswhere = 'C:\Program Files (x86)\Microsoft Visual Studio\Installer\vswhere.exe'
$vs = if (Test-Path -LiteralPath $vswhere) { & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Workload.NativeDesktop -property installationPath } else { $null }
$vsVersion = if ($vs) { & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Workload.NativeDesktop -property installationVersion } else { $null }
$atl = if ($vs) { & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.ATLMFC -property installationPath } else { $null }
$sdkRoot = 'C:\Program Files (x86)\Windows Kits\10\Include'
$sdks = if (Test-Path -LiteralPath $sdkRoot) { @(Get-ChildItem -LiteralPath $sdkRoot -Directory | Select-Object -ExpandProperty Name) } else { @() }
$tools = [ordered]@{}
foreach ($name in @('git', 'gclient', 'gn', 'siso', 'ninja', 'clang-cl', 'python3')) { $tools[$name] = Find-Command $name }
foreach ($name in @('gclient', 'gn', 'autoninja')) {
  $candidate = Join-Path $DepotToolsRoot "$name.bat"
  if (Test-Path -LiteralPath $candidate) { $tools[$name] = $candidate }
}
$report = [ordered]@{
  checkedAt = (Get-Date).ToUniversalTime().ToString('o')
  sourceRoot = $SourceRoot
  windows = [ordered]@{ caption = $os.Caption; version = $os.Version; architecture = $os.OSArchitecture }
  cpu = [ordered]@{ name = $cpu.Name; cores = $cpu.NumberOfCores; threads = $cpu.NumberOfLogicalProcessors }
  memoryGiB = [math]::Round($os.TotalVisibleMemorySize / 1MB, 2)
  storage = [ordered]@{ drive = $volume.DriveLetter; filesystem = $volume.FileSystem; freeGiB = [math]::Round($volume.SizeRemaining / 1GB, 2) }
  visualStudioNativeDesktop = if ($vs) { [string]$vs } else { $null }
  visualStudioVersion = if ($vsVersion) { [string]$vsVersion } else { $null }
  visualStudioAtlMfc = [bool]$atl
  windowsSdkVersions = $sdks
  tools = $tools
  requirements = [ordered]@{
    x64 = $os.OSArchitecture -match '64'
    windows10OrNewer = [version]$os.Version -ge [version]'10.0.0'
    memoryAtLeast8GiB = $os.TotalVisibleMemorySize -ge 8MB
    ntfs = $volume.FileSystem -eq 'NTFS'
    freeAtLeast100GiB = $volume.SizeRemaining -ge 100GB
    visualStudio2026 = [bool]($vsVersion -and [version]$vsVersion -ge [version]'18.0')
    atlMfc = [bool]$atl
    sdk28000 = $sdks -contains '10.0.28000.0'
    depotToolsCheckout = Test-Path -LiteralPath (Join-Path $DepotToolsRoot '.git')
    depotToolsInitialized = $null
  }
}
$json = $report | ConvertTo-Json -Depth 8
if ($ReportPath) {
  $parent = Split-Path -Parent $ReportPath
  if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
  [IO.File]::WriteAllText([IO.Path]::GetFullPath($ReportPath), $json)
}
$json
