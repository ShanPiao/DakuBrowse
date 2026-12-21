#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve('.');
const directory = await mkdtemp(join(tmpdir(), 'mybrowser-page-service-'));
const fixture = createServer((_request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end('<!doctype html><title>Service page</title><article><h1>Service heading</h1><p>Service paragraph</p><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table></article>');
});
await new Promise(resolveListen => fixture.listen(0, '127.0.0.1', resolveListen));
const manager = spawn(process.execPath, ['packages/typescript-sdk/dist/cli.js', 'serve', '--auto'], {
  cwd: root, env: { ...process.env, MYBROWSER_MANAGER_DIR: directory }, stdio: 'ignore', windowsHide: true
});
let browserId;
try {
  let address;
  for (let attempt = 0; attempt < 150; attempt++) {
    try { address = JSON.parse(await readFile(join(directory, 'manager.json'), 'utf8')); break; }
    catch { await new Promise(resolveWait => setTimeout(resolveWait, 100)); }
  }
  assert.ok(address?.token, 'manager did not start');
  const base = `http://127.0.0.1:${address.port}`;
  const request = (path, method = 'GET', body, headers = {}) => fetch(base + path, {
    method, headers: { Authorization: `Bearer ${address.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000)
  });
  const launched = await (await request('/v1/instances', 'POST', { config: { headless: true } })).json();
  browserId = launched.instance.id;
  const url = `http://127.0.0.1:${fixture.address().port}/`;
  assert.equal((await request(`/v1/instances/${browserId}/navigate`, 'POST', { url })).status, 200);
  const read = await (await request(`/v1/instances/${browserId}/page/read`, 'POST', {})).json();
  assert.match(read.markdown, /Service heading/);
  const table = await (await request(`/v1/instances/${browserId}/page/extract-table`, 'POST', {})).json();
  assert.deepEqual(table.tables[0].headers, ['A', 'B']);
  assert.deepEqual(table.tables[0].rows, [['1', '2']]);
  const capture = await (await request(`/v1/instances/${browserId}/page/capture`, 'POST', {}, { 'X-MyBrowser-Task-Id': 'task-page' })).json();
  assert.match(capture.snapshotId, /^snap_/);
  assert.ok(capture.screenshot && Buffer.from(capture.screenshot, 'base64').subarray(0, 8).toString('hex') === '89504e470d0a1a0a');
  const events = await (await request('/v1/flight/events?externalTaskId=task-page')).json();
  assert.ok(events.events.some(event => event.action === 'page_capture' && event.externalTaskId === 'task-page'));
  console.log('PASS: REST page_read/page_extract_table/page_capture and Flight trace');
} finally {
  try {
    if (browserId) {
      const address = JSON.parse(await readFile(join(directory, 'manager.json'), 'utf8'));
      await fetch(`http://127.0.0.1:${address.port}/v1/instances/${browserId}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${address.token}` }
      }).catch(() => undefined);
    }
  } catch { /* manager may be stopping */ }
  manager.kill('SIGTERM');
  fixture.close();
  await new Promise(resolveExit => {
    if (manager.exitCode !== null || manager.signalCode) resolveExit(undefined);
    else manager.once('exit', () => resolveExit(undefined));
  });
  await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
