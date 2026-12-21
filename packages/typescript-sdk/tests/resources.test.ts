import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  InstanceActivityTracker, capacityReason, effectiveMaxInstances, hostMemory, parseConfiguredMaxInstances,
  parseIdleTtlMs, parseMaxInstances, parseMemoryPerInstanceMb, parseMemoryReserveMb, parseMinFreeMemoryMb
} from '../src/resources.js';

test('memory-aware instance limit and idle TTL parsing are bounded', async () => {
  assert.equal(parseMaxInstances('3', 64), 3);
  assert.equal(parseMaxInstances(undefined, 1024), 2);
  assert.equal(parseMaxInstances(undefined, 64), 1);
  assert.equal(parseMaxInstances(undefined, 64 * 1024), 32);
  assert.throws(() => parseMaxInstances('0', 1024));
  assert.throws(() => parseMaxInstances('33', 1024));
  assert.equal(parseIdleTtlMs(undefined), 15 * 60 * 1000);
  assert.equal(parseIdleTtlMs('0'), 0);
  assert.equal(parseMinFreeMemoryMb('128'), 128);
  assert.equal(parseConfiguredMaxInstances(undefined), 32);
  assert.equal(parseConfiguredMaxInstances('3'), 3);
  assert.equal(parseMemoryPerInstanceMb(undefined), 512);
  assert.equal(parseMemoryReserveMb(undefined), 512);
  assert.equal(effectiveMaxInstances(8, 4096, 512, 512), 7);
  assert.equal(effectiveMaxInstances(3, 8192, 512, 512), 3);
  assert.throws(() => parseConfiguredMaxInstances('33'));
  assert.throws(() => parseMemoryPerInstanceMb('32'));
  assert.throws(() => parseMemoryReserveMb('-1'));
  assert.throws(() => parseIdleTtlMs('-1'));
  const memory = await hostMemory();
  assert.ok(memory.totalMb > 0);
  assert.ok(memory.availableMb >= 0);
  assert.ok(memory.availableMb <= memory.totalMb);
  assert.equal(capacityReason({ activeInstances: 0, maxInstances: 1, memAvailableMb: 100, memTotalMb: 1000, reserveMb: 512, memoryPerInstanceMb: 512 }), 'memory');
  assert.equal(capacityReason({ activeInstances: 1, maxInstances: 1, memAvailableMb: 1000, memTotalMb: 2000, reserveMb: 512, memoryPerInstanceMb: 512 }), 'slots');
});

test('idle tracker does not reap an instance with an active stream', () => {
  let now = 1_000;
  const tracker = new InstanceActivityTracker(100, () => now);
  tracker.ensure('instance-a');
  tracker.touch('instance-a');
  now = 1_099;
  assert.deepEqual(tracker.idleIds(), []);
  now = 1_100;
  assert.deepEqual(tracker.idleIds(), ['instance-a']);
  tracker.beginStream('instance-a');
  now = 10_000;
  assert.deepEqual(tracker.idleIds(), []);
  assert.equal(tracker.streams('instance-a'), 1);
  tracker.endStream('instance-a');
  now = 10_100;
  assert.deepEqual(tracker.idleIds(), ['instance-a']);
  tracker.beginStream('instance-a', 'screencast');
  tracker.beginStream('instance-a', 'cdp');
  now = 20_000;
  assert.equal(tracker.streams('instance-a'), 2);
  assert.equal(tracker.screencasts('instance-a'), 1);
  assert.equal(tracker.cdpClients('instance-a'), 1);
  assert.deepEqual(tracker.idleIds(), []);
  tracker.endStream('instance-a', 'screencast');
  tracker.endStream('instance-a', 'cdp');
  tracker.forget('instance-a');
  assert.equal(tracker.last('instance-a'), undefined);
});

test('idle reaper is disabled when TTL is zero', () => {
  const tracker = new InstanceActivityTracker(0, () => 42);
  tracker.ensure('instance-b');
  assert.deepEqual(tracker.idleIds(), []);
});
