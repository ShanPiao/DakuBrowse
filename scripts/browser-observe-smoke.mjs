#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ManagerClient } from '../packages/typescript-sdk/dist/index.js';

const page = `<!doctype html><meta charset="utf-8"><title>Observe smoke</title>
<button id="go" onclick="document.title='clicked'">Click me</button>
<input aria-label="Name"><input type="password" aria-label="Password">`;
const server = createServer((_request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end(page);
});
await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
const address = server.address();
const url = `http://127.0.0.1:${address.port}/`;
const managerDirectory = await mkdtemp(join(tmpdir(), 'mybrowser-observe-manager-'));
const child = spawn(process.execPath, ['dist/manager.cjs', 'serve'], {
  cwd: resolve('.'),
  env: { ...process.env, MYBROWSER_MANAGER_DIR: managerDirectory },
  stdio: 'ignore'
});
try {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { await readFile(join(managerDirectory, 'manager.json')); break; }
    catch { await new Promise(resolveWait => setTimeout(resolveWait, 100)); }
  }
  const client = new ManagerClient(managerDirectory);
  const instance = await client.launch({ headless: true });
  await client.navigate(instance.id, url);
  const observed = await client.observe(instance.id);
  const button = observed.nodes.find(node => node.role === 'button' && node.name === 'Click me');
  assert(button, 'button not found in distilled nodes');
  assert(observed.screenshot, 'SoM screenshot missing');
  await client.act(instance.id, { action: 'click', refId: button.refId });
  const after = await client.observe(instance.id);
  assert.equal(after.title, 'clicked');
  await client.act(instance.id, { action: 'type', selector: 'input[type=password]', text: 'top-secret-password' });
  await client.stop(instance.id);
  const events = (await readFile(join(managerDirectory, 'flight', 'events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert(events.some(event => event.action === 'browser_navigate'));
  assert(events.some(event => event.action === 'browser_act'));
  const typed = events.find(event => event.action === 'browser_act' && event.input?.action === 'type');
  assert.deepEqual(typed?.input, { action: 'type' });
  assert(!typed.screenshotPath);
  assert(!JSON.stringify(events).includes('top-secret-password'));
  assert.equal(events.at(-1).action, 'browser_stop');
  console.log('PASS: observe/act and redacted flight recorder work');
} finally {
  child.kill();
  server.close();
  await rm(managerDirectory, { recursive: true, force: true });
}
