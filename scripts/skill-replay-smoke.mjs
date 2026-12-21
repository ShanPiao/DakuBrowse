#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const managerDirectory = await mkdtemp(join(tmpdir(), 'mybrowser-replay-smoke-'));
const manager = spawn(process.execPath, ['dist/manager.cjs', 'serve'], {
  cwd: resolve('.'), env: { ...process.env, MYBROWSER_MANAGER_DIR: managerDirectory }, stdio: 'ignore'
});
const pageServer = createServer((_request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end(`<!doctype html><title>replay fixture</title>
    <input id="q" type="text"><input id="pw" type="password">
    <button id="go" onclick="document.title='clicked'">Go</button>`);
});
let address;
const instances = [];
try {
  await new Promise(listen => pageServer.listen(0, '127.0.0.1', listen));
  for (let attempt = 0; attempt < 150; attempt++) {
    try { address = JSON.parse(await readFile(join(managerDirectory, 'manager.json'), 'utf8')); break; }
    catch { await delay(100); }
  }
  assert.ok(address?.token, 'manager did not start');
  const base = `http://127.0.0.1:${address.port}`;
  const task = 'task-skill-smoke';
  const request = async (path, method = 'GET', body, extra = {}) => fetch(base + path, {
    method,
    headers: {
      Authorization: `Bearer ${address.token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(method === 'POST' ? { 'X-MyBrowser-Task-Id': task } : {}),
      ...extra
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(180_000)
  });
  const value = async response => {
    const result = await response.json();
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${JSON.stringify(result)}`);
    return result;
  };
  const launch = async (config = {}) => {
    const response = await request('/v1/instances', 'POST', { config: { headless: true, ...config } });
    assert.equal(response.status, 201);
    const id = (await response.json()).instance.id;
    instances.push(id);
    return id;
  };
  const pageUrl = `http://127.0.0.1:${pageServer.address().port}/form`;
  const instanceId = await launch();
  assert.equal((await request(`/v1/instances/${instanceId}/navigate`, 'POST', { url: pageUrl })).status, 200);
  assert.equal((await request(`/v1/instances/${instanceId}/act`, 'POST', {
    action: 'type', selector: '#q', text: 'hello'
  })).status, 200);
  assert.equal((await request(`/v1/instances/${instanceId}/act`, 'POST', {
    action: 'type', selector: '#pw', text: 'secret-password'
  })).status, 200);
  assert.equal((await request(`/v1/instances/${instanceId}/act`, 'POST', {
    action: 'click', selector: '#go'
  })).status, 200);

  const exported = await request('/v1/flight/export-skill', 'POST', { externalTaskId: task, name: 'smoke' });
  assert.equal(exported.status, 200);
  const skill = await exported.json();
  assert.equal(skill.name, 'smoke');
  assert.deepEqual(skill.variables, ['input_1']);
  assert.equal(skill.steps.length, 3);
  assert.equal(JSON.stringify(skill).includes('secret-password'), false);
  assert.equal(JSON.stringify(skill).includes('password'), false);
  assert.equal(skill.steps[1].textTemplate, '{{input_1}}');

  const replayId = await launch();
  const replayed = await request(`/v1/instances/${replayId}/replay`, 'POST', {
    skill, variables: { input_1: 'hello' }
  });
  assert.equal(replayed.status, 200);
  const replay = await replayed.json();
  assert.equal(replay.ok, true, JSON.stringify(replay));

  const broken = structuredClone(skill);
  broken.steps = [
    { op: 'navigate', url: pageUrl },
    { op: 'act', action: 'click', selector: '#missing' }
  ];
  const failedResponse = await request(`/v1/instances/${replayId}/replay`, 'POST', { skill: broken });
  assert.equal(failedResponse.status, 200);
  const failed = await failedResponse.json();
  assert.equal(failed.ok, false);
  assert.equal(failed.failedAtStep, 1);
  assert.ok(failed.distilledState);
  assert.ok(failed.screenshot && Buffer.from(failed.screenshot, 'base64').subarray(0, 8).toString('hex') === '89504e470d0a1a0a');

  const policyId = await launch({ policy: { allowedDomains: ['127.0.0.1'] } });
  const blocked = await request(`/v1/instances/${policyId}/replay`, 'POST', {
    skill: { ...skill, steps: [{ op: 'navigate', url: 'http://blocked.test/' }], variables: [] }
  });
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json()).error, 'POLICY_BLOCKED');

  const gatedId = await launch({ policy: { requireHumanFor: ['password_input'] } });
  const gatedSkill = {
    schema: 1, name: 'password gate', exportedAt: new Date().toISOString(), sourceTaskId: 'manual', variables: ['pw'],
    steps: [
      { op: 'navigate', url: pageUrl },
      { op: 'act', action: 'type', selector: '#pw', textTemplate: '{{pw}}' }
    ]
  };
  const gated = await request(`/v1/instances/${gatedId}/replay`, 'POST', {
    skill: gatedSkill, variables: { pw: 'secret' }
  });
  assert.equal(gated.status, 423);
  const gate = await gated.json();
  assert.equal(gate.status, 'handoff_required');
  assert.equal(gate.pausedAtStep, 1);
  await request(`/v1/instances/${gatedId}/handoff/${gate.handoff.handoffId}/resolve`, 'POST', { decision: 'resume' });
  const resumed = await request(`/v1/instances/${gatedId}/replay`, 'POST', {
    skill: gatedSkill, variables: { pw: 'secret' }, startFromStep: gate.pausedAtStep + 1
  });
  assert.equal(resumed.status, 200);
  assert.equal((await resumed.json()).ok, true);

  const events = (await value(await request('/v1/flight/events'))).events;
  assert.ok(events.some(event => event.action === 'skill_export'));
  assert.ok(events.some(event => event.action === 'skill_replay' && event.result?.ok === true));
  assert.ok(events.some(event => event.action === 'skill_replay' && event.result?.status === 'failed'));
  console.log('PASS: skill export, deterministic replay, sanitized failure, policy 403 and handoff resume');
} finally {
  for (const id of instances) {
    if (address?.token) await fetch(`http://127.0.0.1:${address.port}/v1/instances/${id}`, {
      method: 'DELETE', headers: { Authorization: `Bearer ${address.token}` }
    }).catch(() => undefined);
  }
  manager.kill('SIGTERM');
  await new Promise(resolveExit => {
    if (manager.exitCode !== null || manager.signalCode) resolveExit(undefined);
    else manager.once('exit', () => resolveExit(undefined));
  });
  pageServer.close();
  await rm(managerDirectory, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
