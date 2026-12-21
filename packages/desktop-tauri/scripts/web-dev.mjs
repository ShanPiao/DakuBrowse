import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const webConsole = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web-console');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const result = spawnSync(npm, ['run', 'dev'], { cwd: webConsole, stdio: 'inherit' });
process.exit(result.status ?? 1);
