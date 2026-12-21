import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const webConsole = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web-console');
const npm = 'npm';
const result = spawnSync(npm, ['run', 'build'], {
  cwd: webConsole,
  stdio: 'inherit',
  shell: process.platform === 'win32'
});
process.exit(result.status ?? 1);
