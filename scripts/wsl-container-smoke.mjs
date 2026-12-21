#!/usr/bin/env node
// Run with a WSL daemon already started (node scripts/wsl-daemon.mjs).
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ManagerClient } from '../packages/typescript-sdk/dist/index.js';

const recordDirectory = resolve(process.env.MYBROWSER_WSL_MANAGER_DIR ?? join(process.env.LOCALAPPDATA ?? join(homedir(), '.local', 'share'), 'MyBrowser', 'wsl'));
const client = new ManagerClient(recordDirectory);
let containerId;
try {
  const instance = await client.launchNode({
    kind: 'linux', image: 'alpine:3.22', command: ['sleep', '600'],
    resources: { cpus: 0.25, memoryMb: 96, pidsLimit: 32 }
  });
  containerId = instance.id;
  await client.containerExec(containerId, ['sh', '-c', 'echo before > /workspace/state.txt']);
  const snapshot = await client.createContainerSnapshot(containerId);
  assert.equal(snapshot.format, 'tar.zst');
  await writeFile(join(recordDirectory, 'containers', instance.instanceId, 'state.txt'), 'after');
  await client.restoreContainerSnapshot(containerId, snapshot.id);
  const restored = await client.containerExec(containerId, ['cat', '/workspace/state.txt']);
  assert.equal(restored.output.trim(), 'before');
  assert.equal(await client.stopContainer(containerId), true);
  containerId = undefined;
  console.log('PASS: WSL2 manager launches, snapshots, restores and stops a container');
} finally {
  if (containerId) await client.stopContainer(containerId).catch(() => undefined);
}
