#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';

const root = resolve('.');
const directory = await mkdtemp(join(tmpdir(), 'mybrowser-console-smoke-'));
const manager = spawn(process.execPath, ['packages/typescript-sdk/dist/cli.js', 'serve', '--auto'], {
  cwd: root,
  env: { ...process.env, MYBROWSER_MANAGER_DIR: directory, MYBROWSER_ALLOWED_ORIGINS: 'http://127.0.0.1:4173' },
  stdio: 'ignore', windowsHide: true
});
const preview = spawn(process.execPath, [join(root, 'node_modules', 'vite', 'bin', 'vite.js'), 'preview', '--host', '127.0.0.1', '--port', '4173'], {
  cwd: join(root, 'packages', 'web-console'), stdio: 'ignore', windowsHide: true
});
let browser;
try {
  let address;
  for (let attempt = 0; attempt < 150; attempt++) {
    try { address = JSON.parse(await readFile(join(directory, 'manager.json'), 'utf8')); break; }
    catch { await new Promise(resolveWait => setTimeout(resolveWait, 100)); }
  }
  assert.ok(address?.token, 'manager did not start');
  for (let attempt = 0; attempt < 100; attempt++) {
    try { if ((await fetch('http://127.0.0.1:4173/')).ok) break; }
    catch { await new Promise(resolveWait => setTimeout(resolveWait, 100)); }
    if (attempt === 99) throw new Error('web console preview did not start');
  }
  const url = `http://127.0.0.1:4173/?local=${encodeURIComponent(`http://127.0.0.1:${address.port}`)}`;
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  await page.getByPlaceholder('Bearer token (memory only)').fill(address.token);
  await page.getByRole('button', { name: 'Probe' }).click();
  await page.getByText(/ok · \d+ ms/).waitFor({ timeout: 10_000 });
  await page.getByRole('button', { name: 'Create Persona' }).click();
  await page.getByText(/Created /).waitFor({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Snapshots' }).first().click();
  await page.getByPlaceholder('Snapshot label').fill('smoke checkpoint');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.getByText('Snapshot created').waitFor({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Delete' }).first().click();
  await page.getByText('Snapshot deleted').waitFor({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Validate' }).first().click();
  await page.getByText('Persona audit').waitFor({ timeout: 10_000 });
  await page.getByText(/Pass/).waitFor({ timeout: 10_000 });
  await page.getByRole('button', { name: '×' }).last().click();
  await page.getByRole('button', { name: 'Launch' }).first().click();
  await page.getByText(/Launched /).waitFor({ timeout: 20_000 });
  await page.getByText('persona_launch').waitFor({ timeout: 15_000 });
  await page.waitForFunction(() => /[1-9]\d* frames/.test(document.body.innerText), null, { timeout: 20_000 });
  const live = await (await fetch(`http://127.0.0.1:${address.port}/v1/instances`, {
    headers: { Authorization: `Bearer ${address.token}` }
  })).json();
  assert.ok(live.instances?.[0]?.id, 'no live instance for handoff banner');
  const handoffResponse = await fetch(`http://127.0.0.1:${address.port}/v1/instances/${live.instances[0].id}/handoff`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${address.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: 'Console takeover smoke' })
  });
  assert.equal(handoffResponse.status, 201);
  await page.getByText('Human takeover').waitFor({ timeout: 10_000 });
  await page.getByText('Console takeover smoke').waitFor({ timeout: 10_000 });
  await page.getByRole('button', { name: 'Resume AI' }).click();
  await page.getByText('Human takeover').waitFor({ state: 'hidden', timeout: 10_000 });
  if (process.env.MYBROWSER_CONSOLE_SCREENSHOT) {
    await page.evaluate(() => {
      document.querySelector('aside')?.scrollTo(0, 0);
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    await page.screenshot({ path: process.env.MYBROWSER_CONSOLE_SCREENSHOT, fullPage: true });
  }
  const beforeLocale = page.url();
  await page.getByRole('button', { name: '中文' }).click();
  await page.getByText('执行节点').waitFor({ timeout: 5_000 });
  assert.equal(page.url(), beforeLocale, 'locale switch reloaded the page');
  assert.ok(await page.getByText('persona_launch').isVisible(), 'locale switch dropped the live event panel');
  assert.deepEqual(errors, [], 'console page errors');
  console.log('PASS: web console token/probe, Persona create/validate/launch, SSE and screencast frame');
} finally {
  await browser?.close().catch(() => undefined);
  preview.kill('SIGKILL');
  manager.kill('SIGTERM');
  await new Promise(resolveExit => {
    if (manager.exitCode !== null || manager.signalCode) resolveExit(undefined);
    else manager.once('exit', () => resolveExit(undefined));
  });
  await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
