import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(root, 'scripts', 'verify.ps1');
const candidates = process.platform === 'win32' ? ['pwsh', 'powershell'] : ['pwsh'];

for (const shell of candidates) {
  const probe = spawnSync(shell, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], {
    stdio: 'ignore', windowsHide: true
  });
  if (probe.error || probe.status !== 0) continue;
  const args = ['-NoProfile', ...(shell === 'powershell' && process.platform === 'win32' ? ['-ExecutionPolicy', 'Bypass'] : []), '-File', script];
  const result = spawnSync(shell, args, { cwd: root, stdio: 'inherit', windowsHide: true });
  process.exit(result.status ?? 1);
}

console.error('PowerShell 7 (pwsh) or Windows PowerShell (powershell) is required to run verify.');
process.exit(1);
