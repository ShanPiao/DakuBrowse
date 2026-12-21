import { build } from 'esbuild';
import { cp, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const dist = join(root, 'dist');
await mkdir(dist, { recursive: true });
await Promise.all([
  build({
    entryPoints: [join(root, 'src', 'main', 'index.ts')],
    outfile: join(dist, 'main.cjs'),
    bundle: true, platform: 'node', format: 'cjs',
    external: ['electron', 'playwright', 'ssh2'], target: 'node22'
  }),
  build({
    entryPoints: [join(root, '..', '..', 'packages', 'typescript-sdk', 'src', 'cli.ts')],
    outfile: join(dist, 'manager.cjs'),
    bundle: true, platform: 'node', format: 'cjs',
    external: ['playwright', 'ssh2'], target: 'node22'
  }),
  build({
    entryPoints: [join(root, 'src', 'preload', 'index.ts')],
    outfile: join(dist, 'preload.cjs'),
    bundle: true, platform: 'node', format: 'cjs',
    external: ['electron'], target: 'node22'
  }),
  build({
    entryPoints: [join(root, 'src', 'renderer', 'index.ts')],
    outfile: join(dist, 'renderer.js'),
    bundle: true, platform: 'browser', format: 'iife', target: 'chrome130'
  }),
  cp(join(root, 'src', 'renderer', 'index.html'), join(dist, 'index.html')),
  cp(join(root, 'src', 'renderer', 'style.css'), join(dist, 'style.css'))
]);
