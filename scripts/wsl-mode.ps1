param(
  [ValidateSet('default', 'android')]
  [string]$Mode = 'default',
  [string]$Distribution = 'MyBrowserBuild',
  [string]$KernelPath = (Join-Path $env:USERPROFILE '.wsl-kernels\bzImage-binder')
)

$ErrorActionPreference = 'Stop'
$config = Join-Path $env:USERPROFILE '.wslconfig'
$lines = @()
if (Test-Path -LiteralPath $config) {
  $lines = @(Get-Content -LiteralPath $config)
}
$filtered = @($lines | Where-Object { $_ -notmatch '^\s*kernel\s*=' })

if ($Mode -eq 'android') {
  if (-not (Test-Path -LiteralPath $KernelPath)) {
    throw "Binder kernel not found: $KernelPath. Run scripts/build-wsl-binder-kernel.sh first."
  }
  if (-not ($filtered | Where-Object { $_ -match '^\s*\[wsl2\]\s*$' })) {
    $filtered = @('[wsl2]') + $filtered
  }
  # WSL's INI parser treats backslashes as escapes; VMs with a single
  # backslash silently fall back to the default kernel.
  $filtered += "kernel=$($KernelPath.Replace('\', '\\'))"
  Set-Content -LiteralPath $config -Value $filtered -Encoding ascii
} else {
  if ($filtered.Count -gt 0) {
    Set-Content -LiteralPath $config -Value $filtered -Encoding ascii
  } elseif (Test-Path -LiteralPath $config) {
    Remove-Item -LiteralPath $config -Force
  }
}

wsl.exe --shutdown
Start-Sleep -Seconds 5
$release = (& wsl.exe -d $Distribution -u ubuntu --exec uname -r | Out-String).Trim()
Write-Output "mode=$Mode kernel=$release"

if ($Mode -eq 'android') {
  & wsl.exe -d $Distribution -u root --exec sh -c 'mkdir -p /dev/binderfs; mountpoint -q /dev/binderfs || mount -t binder binder /dev/binderfs; grep -qw binder /proc/filesystems && echo binderfs-ok; ls /dev/binderfs | head -5'
  if ($LASTEXITCODE -ne 0) { throw 'Binder preflight failed' }

  $docker = Start-Process -FilePath 'wsl.exe' -ArgumentList @(
    '-d', $Distribution, '-u', 'root', '--exec', 'dockerd',
    '--host=unix:///var/run/docker.sock', '--iptables=false'
  ) -WindowStyle Hidden -PassThru
  for ($attempt = 0; $attempt -lt 30; $attempt++) {
    Start-Sleep -Seconds 2
    $version = (& wsl.exe -d $Distribution -u root --exec docker info --format '{{.ServerVersion}}' 2>$null | Out-String).Trim()
    if ($LASTEXITCODE -eq 0 -and $version) {
      Write-Output "native-docker=$version dockerd-pid=$($docker.Id)"
      exit 0
    }
  }
  throw 'Native Docker daemon did not become ready in android mode'
}

Write-Output 'Docker Desktop can now use the default kernel. Start it from the desktop app if needed.'
