#!/usr/bin/env node
// Optional end-to-end manager API test for the container NodeRegistry.
// Requires Docker Desktop/Engine and a built root bundle (npm run build).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ManagerClient } from '../packages/typescript-sdk/dist/index.js';

const root = resolve('.');
const managerDir = await mkdtemp(join(tmpdir(), 'mybrowser-container-manager-'));
const orchestratorRoot = await mkdtemp(join(tmpdir(), 'mybrowser-container-root-'));
const child = spawn(process.execPath, ['dist/manager.cjs', 'serve'], {
  cwd: root,
  env: { ...process.env, MYBROWSER_MANAGER_DIR: managerDir, MYBROWSER_ORCHESTRATOR_ROOT: orchestratorRoot },
  stdio: ['ignore', 'pipe', 'pipe']
});
let log = '';
child.stdout.on('data', chunk => { log += chunk; });
child.stderr.on('data', chunk => { log += chunk; });
try {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { await readFile(join(managerDir, 'manager.json')); break; }
    catch { await new Promise(resolveWait => setTimeout(resolveWait, 100)); }
  }
  const client = new ManagerClient(managerDir);
  const instance = await client.launchNode({
    kind: 'linux', image: 'alpine:3.22', command: ['sleep', '600'],
    resources: { cpus: 0.25, memoryMb: 96, pidsLimit: 32 }
  });
  assert.match(instance.id, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/);
  assert.match(instance.instanceId, /^[0-9a-f-]{36}$/);
  assert.equal(instance.kind, 'linux');
  await client.containerExec(instance.id, ['sh', '-c', 'echo before > /workspace/state.txt']);
  const snapshot = await client.createContainerSnapshot(instance.id);
  assert.equal(snapshot.format, 'tar.zst');
  await writeFile(join(orchestratorRoot, instance.instanceId, 'state.txt'), 'after');
  await client.restoreContainerSnapshot(instance.id, snapshot.id);
  const restored = await client.containerExec(instance.id, ['cat', '/workspace/state.txt']);
  assert.equal(restored.output.trim(), 'before');
  const stats = await client.containerStats(instance.id);
  assert.ok(stats.memoryLimit <= 96 * 1024 * 1024);
  assert.equal(await client.stopContainer(instance.id), true);
  assert.equal((await client.containers()).length, 0);
  console.log('PASS: manager API launches a kind=linux node, snapshots, restores, samples and stops it');
} catch (error) {
  console.error(log);
  throw error;
} finally {
  child.kill();
  await rm(managerDir, { recursive: true, force: true });
  await rm(orchestratorRoot, { recursive: true, force: true });
}
