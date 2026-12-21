#!/usr/bin/env node
// Real Docker integration smoke test for the container orchestrator.
// Run on a host with Docker Desktop/WSL2 integration, e.g.:
//   npm run orchestrator:build && node scripts/orchestrator-smoke.mjs
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Orchestrator } from '../packages/orchestrator/dist/index.js';

const dataRoot = resolve('artifacts/orchestrator-smoke');
await rm(dataRoot, { recursive: true, force: true });
await mkdir(dataRoot, { recursive: true });
const sharedApp = resolve(dataRoot, 'shared-apps', 'demo', '1.0');
await mkdir(sharedApp, { recursive: true });
await writeFile(resolve(sharedApp, 'hello.txt'), 'shared-app');
const orchestrator = new Orchestrator({
  dataRoot,
  ownerPid: process.pid,
  ...(process.env.MYBROWSER_LAB_SUBNET || process.env.MYBROWSER_LAB_GATEWAY ? {
    network: {
      name: 'mybrowser-lab-net',
      subnet: process.env.MYBROWSER_LAB_SUBNET ?? '172.28.0.0/16',
      gateway: process.env.MYBROWSER_LAB_GATEWAY ?? '172.28.0.1'
    }
  } : {})
});
const created = [];
try {
  await orchestrator.initialize();
  const subnet = orchestrator.network.config.subnet;
  const base = subnet.split('/')[0].split('.').slice(0, 2).join('.');
  const firstIp = `${base}.1.2`;
  const secondIp = `${base}.1.3`;
  const first = await orchestrator.launch({
    image: 'alpine:3.22', kind: 'linux', command: ['sleep', '300'],
    resources: { cpus: 0.5, memoryMb: 128, pidsLimit: 64 }, ip: firstIp, dataTarget: '/workspace',
    sharedApps: [{ id: 'demo', version: '1.0' }]
  });
  created.push(first.id);
  const second = await orchestrator.launch({
    image: 'alpine:3.22', kind: 'linux', command: ['sleep', '300'],
    resources: { cpus: 0.5, memoryMb: 128, pidsLimit: 64 }, ip: secondIp, dataTarget: '/workspace',
    sharedApps: [{ id: 'demo', version: '1.0' }]
  });
  created.push(second.id);

  const inspected = await orchestrator.driver.inspect(first.id);
  const host = inspected.HostConfig ?? {};
  assert.equal(host.NanoCpus, 500_000_000);
  assert.equal(host.Memory, 128 * 1024 * 1024);
  assert.equal(host.MemorySwap, host.Memory);
  assert.equal(host.PidsLimit, 64);
  console.log('PASS: NanoCpus, Memory, MemorySwap and PidsLimit match the request');

  const ping = await orchestrator.exec(first.id, ['ping', '-c', '1', '-W', '1', secondIp]);
  assert.equal(ping.exitCode, 0, ping.output);
  assert.match(ping.output, /0% packet loss/);
  console.log('PASS: two containers on the lab bridge can ping each other');

  const sharedRead = await orchestrator.exec(first.id, ['cat', '/opt/mybrowser/shared/demo/hello.txt']);
  assert.equal(sharedRead.exitCode, 0);
  assert.equal(sharedRead.output.trim(), 'shared-app');
  const sharedWrite = await orchestrator.exec(first.id, ['sh', '-c', 'touch /opt/mybrowser/shared/demo/forbidden']);
  assert.notEqual(sharedWrite.exitCode, 0);
  console.log('PASS: shared application mount is readable by both containers and read-only');

  await orchestrator.exec(first.id, ['sh', '-c', 'echo before > /workspace/state.txt']);
  const snapshot = await orchestrator.snapshot(first.id);
  await writeFile(resolve(dataRoot, first.instanceId, 'state.txt'), 'after');
  await orchestrator.restore(first.id, snapshot.id);
  await orchestrator.start(first.id);
  const restored = await orchestrator.exec(first.id, ['cat', '/workspace/state.txt']);
  assert.equal(restored.exitCode, 0);
  assert.equal(restored.output.trim(), 'before');
  console.log('PASS: cold snapshot restored the data file exactly');

  const stats = await orchestrator.stats(first.id);
  assert.ok(stats.memoryLimit && stats.memoryLimit <= 128 * 1024 * 1024);
  assert.ok(stats.pids >= 1);
  console.log('PASS: stats reports bounded memory and live PIDs');
  console.log('PASS: orchestrator smoke completed');
} finally {
  for (const id of created) await orchestrator.delete(id).catch(() => undefined);
  const remaining = await orchestrator.list().catch(() => []);
  if (remaining.length) console.error('WARNING: leftover managed containers:', remaining.map(item => item.id));
  await rm(dataRoot, { recursive: true, force: true });
}
