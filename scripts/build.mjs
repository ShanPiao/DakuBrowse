import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';

await mkdir('dist', { recursive: true });
await build({
  entryPoints: ['packages/typescript-sdk/src/cli.ts'],
  outfile: 'dist/manager.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['playwright', 'ssh2'],
  target: 'node22'
});
