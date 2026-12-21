$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  & npm run check
  if ($LASTEXITCODE -ne 0) { throw 'Desktop checks failed' }
  & npm run sdk:build
  if ($LASTEXITCODE -ne 0) { throw 'TypeScript SDK build failed' }
  & npm run sdk:test
  if ($LASTEXITCODE -ne 0) { throw 'TypeScript SDK tests failed' }
  & npm run sdk:smoke
  if ($LASTEXITCODE -ne 0) { throw 'TypeScript SDK smoke failed' }
  & npm run orchestrator:build
  if ($LASTEXITCODE -ne 0) { throw 'Orchestrator build failed' }
  & npm run orchestrator:test
  if ($LASTEXITCODE -ne 0) { throw 'Orchestrator tests failed' }
  & npm run mcp:build
  if ($LASTEXITCODE -ne 0) { throw 'MCP server build failed' }
  & npm run mcp:test
  if ($LASTEXITCODE -ne 0) { throw 'MCP server tests failed' }
  & npm run mcp:smoke
  if ($LASTEXITCODE -ne 0) { throw 'MCP end-to-end smoke failed' }
  & npm run web:typecheck
  if ($LASTEXITCODE -ne 0) { throw 'Web console typecheck failed' }
  & npm run web:smoke
  if ($LASTEXITCODE -ne 0) { throw 'Web console smoke failed' }
  & node --import tsx scripts/token-vault-smoke.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Token vault smoke failed' }
  & node scripts/gateway-smoke.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Gateway smoke failed' }
  & node scripts/concurrency-smoke.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Concurrency smoke failed' }
  & node scripts/crash-recovery-smoke.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Crash recovery smoke failed' }
  & npm run integration
  if ($LASTEXITCODE -ne 0) { throw 'Manager integration failed' }
  & node scripts/browser-proxy-smoke.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Proxy integration smoke failed' }
  & node scripts/browser-socks-smoke.mjs
  if ($LASTEXITCODE -ne 0) { throw 'SOCKS5 integration smoke failed' }
  & node scripts/browser-webrtc-smoke.mjs
  if ($LASTEXITCODE -ne 0) { throw 'WebRTC leak smoke failed' }
  & node scripts/persona-smoke.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Persona manager smoke failed' }
  & node scripts/persona-audit-smoke.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Persona audit smoke failed' }
  & node scripts/persona-netns-smoke.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Persona netns smoke failed' }
  & node scripts/page-primitives-smoke.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Page primitives smoke failed' }
  & node scripts/policy-firewall-smoke.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Policy firewall smoke failed' }
  & node scripts/persona-checkpoint-smoke.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Persona checkpoint smoke failed' }
  & node scripts/handoff-smoke.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Human handoff smoke failed' }
  & node scripts/skill-replay-smoke.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Skill replay smoke failed' }
  & node scripts/page-primitives-service-smoke.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Page primitives service smoke failed' }
  & node scripts/tabs-smoke.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Tab navigation smoke failed' }
  & node scripts/geoip-service-smoke.mjs
  if ($LASTEXITCODE -ne 0) { throw 'GeoIP service smoke failed' }
  & node scripts/cdp-dropin-smoke.mjs
  if ($LASTEXITCODE -ne 0) { throw 'CDP drop-in smoke failed' }
  & node scripts/ssh-tunnel-smoke.mjs
  if ($LASTEXITCODE -ne 0) { throw 'SSH tunnel smoke failed' }
  & node scripts/ssh-manager-tunnel-smoke.mjs
  if ($LASTEXITCODE -ne 0) { throw 'SSH Manager tunnel smoke failed' }
  $python = Join-Path $root '.venv\Scripts\python.exe'
  if (-not (Test-Path -LiteralPath $python)) { throw 'Python virtual environment missing; see docs/SDK.md' }
  & $python scripts/python-node-smoke.py
  if ($LASTEXITCODE -ne 0) { throw 'Python node cross-language smoke failed' }
  # Exercise Python's own pinned resolver, even when its Playwright default differs.
  & $python -m unittest discover -s kernel/tests -p 'test_*.py'
  if ($LASTEXITCODE -ne 0) { throw 'Kernel tooling checks failed' }
  $pytestTemp = Join-Path ([IO.Path]::GetTempPath()) ('mybrowser-pytest-' + [guid]::NewGuid().ToString('N'))
  & $python -m pytest packages\python-sdk\tests -q --basetemp $pytestTemp
  $pytestExit = $LASTEXITCODE
  if (Test-Path -LiteralPath $pytestTemp) { Remove-Item -LiteralPath $pytestTemp -Recurse -Force -ErrorAction SilentlyContinue }
  if ($pytestExit -ne 0) { throw 'Python SDK tests failed' }
  & npm audit --registry=https://registry.npmjs.org --audit-level=high
  if ($LASTEXITCODE -ne 0) { throw 'npm audit failed' }
  & $python -m pip_audit --local --progress-spinner off
  if ($LASTEXITCODE -ne 0) { throw 'Python dependency audit failed' }
} finally { Pop-Location }
