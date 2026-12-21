#!/usr/bin/env node
// Optional real Docker tc netem smoke test. Requires network access inside the
// Alpine test container to install iproute2 and a container with NET_ADMIN.
import assert from 'node:assert/strict';
import { mkdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Orchestrator } from '../packages/orchestrator/dist/index.js';

const dataRoot = resolve('artifacts/orchestrator-netem');
await rm(dataRoot, { recursive: true, force: true });
await mkdir(dataRoot, { recursive: true });
const orchestrator = new Orchestrator({
  dataRoot, ownerPid: process.pid,
  ...(process.env.MYBROWSER_LAB_SUBNET || process.env.MYBROWSER_LAB_GATEWAY ? {
    network: {
      name: 'mybrowser-lab-net',
      subnet: process.env.MYBROWSER_LAB_SUBNET ?? '172.28.0.0/16',
      gateway: process.env.MYBROWSER_LAB_GATEWAY ?? '172.28.0.1'
    }
  } : {})
});
const created = [];
const average = (output) => {
  const match = /min\/avg\/max = ([0-9.]+)\/([0-9.]+)\/([0-9.]+)/.exec(output);
  return match ? Number(match[2]) : Number.NaN;
};
try {
  await orchestrator.initialize();
  const base = orchestrator.network.config.subnet.split('/')[0].split('.').slice(0, 2).join('.');
  const first = await orchestrator.launch({
    image: 'alpine:3.22', kind: 'linux', command: ['sleep', '300'], capAdd: ['NET_ADMIN'],
    ip: `${base}.1.2`, dataTarget: '/workspace'
  });
  created.push(first.id);
  const second = await orchestrator.launch({
    image: 'alpine:3.22', kind: 'linux', command: ['sleep', '300'], capAdd: ['NET_ADMIN'],
    ip: `${base}.1.3`, dataTarget: '/workspace'
  });
  created.push(second.id);
  const installed = await orchestrator.exec(first.id, ['sh', '-c', 'apk add --no-cache iproute2 >/dev/null 2>&1']);
  assert.equal(installed.exitCode, 0, 'Could not install iproute2 in the test container; network access may be offline');
  const ping = () => orchestrator.exec(first.id, ['ping', '-c', '3', '-W', '2', `${base}.1.3`]);
  const before = average((await ping()).output);
  await orchestrator.shapeNetwork(first.id, { delayMs: 200 });
  const during = average((await ping()).output);
  await orchestrator.shaper.clear(first.id);
  const after = average((await ping()).output);
  assert.ok(during - before > 150 && during - before < 300, `expected ~200ms increase, got ${before} -> ${during}`);
  assert.ok(after < 20, `expected latency recovery, got ${after} ms`);
  console.log(`PASS: tc netem delay ${before.toFixed(2)}ms -> ${during.toFixed(2)}ms -> ${after.toFixed(2)}ms`);
} finally {
  for (const id of created) await orchestrator.delete(id).catch(() => undefined);
  await rm(dataRoot, { recursive: true, force: true });
}
