import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserLimitError, BrowserManager } from '../src/index.js';

const server = createServer((_request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end('<!doctype html><title>SDK test</title><h1>Local page</h1>');
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
assert(address && typeof address !== 'string');
const url = `http://127.0.0.1:${address.port}/`;
const manager = new BrowserManager(1);
const directory = await mkdtemp(join(tmpdir(), 'mybrowser-ts-smoke-'));
try {
  const browser = await manager.launch({
    headless: process.env.MYBROWSER_HEADFUL_TEST !== '1',
    locale: 'en-US', timezoneId: 'Asia/Singapore', colorScheme: 'dark', viewport: { width: 1024, height: 720 }
  });
  await assert.rejects(manager.launch(), BrowserLimitError);
  const environment = await browser.environmentReport();
  assert.equal(environment.matches, true);
  assert.equal(environment.observed.locale, 'en-US');
  assert.equal(environment.observed.timezoneId, 'Asia/Singapore');
  assert.equal(environment.observed.colorScheme, 'dark');
  assert.deepEqual(environment.observed.viewport, { width: 1024, height: 720 });
  const result = await browser.goto(url);
  assert.equal(result.status, 200);
  assert.equal(result.title, 'SDK test');
  assert.match(browser.info().version, /^\d+\./);
  assert.equal(manager.list().length, 1);
  const screenshot = join(directory, 'page.png');
  await browser.screenshot(screenshot);
  assert.equal((await readFile(screenshot)).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  await browser.close();
  assert.equal(manager.list().length, 0);
  console.log(`TS_SDK_SMOKE_PASS Chromium ${browser.info().version}`);
} finally {
  await manager.close();
  server.close();
  await rm(directory, { recursive: true, force: true });
}
