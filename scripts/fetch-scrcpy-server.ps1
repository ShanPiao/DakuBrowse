param(
  [string]$Version = '5.1',
  [string]$Destination = (Join-Path $PSScriptRoot '..\artifacts\route-b\scrcpy-server-v5.1')
)
$ErrorActionPreference = 'Stop'
$resolved = [IO.Path]::GetFullPath($Destination)
$directory = Split-Path -Parent $resolved
New-Item -ItemType Directory -Force -Path $directory | Out-Null
$url = "https://github.com/Genymobile/scrcpy/releases/download/v$Version/scrcpy-server-v$Version"
Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $resolved
Get-Item -LiteralPath $resolved | Select-Object FullName, Length
