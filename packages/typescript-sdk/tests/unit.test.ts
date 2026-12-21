import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BrowserConfigError, BrowserManager, normalizeConfig } from '../src/index.js';

test('config defaults and rejects unsafe or ambiguous shapes', () => {
  assert.deepEqual(normalizeConfig(), {
    headless: true, persistent: false, timeoutMs: 30000, executablePath: undefined, profilePath: undefined,
    environment: { viewport: { width: 1280, height: 800 } }
  });
  assert.deepEqual(normalizeConfig({
    locale: 'en-US', timezoneId: 'Asia/Singapore', colorScheme: 'dark', viewport: { width: 1024, height: 720 }
  }).environment, {
    locale: 'en-US', timezoneId: 'Asia/Singapore', colorScheme: 'dark', viewport: { width: 1024, height: 720 }
  });
  assert.throws(() => normalizeConfig({ persistent: true }), BrowserConfigError);
  assert.throws(() => normalizeConfig({ timeoutMs: 1 }), BrowserConfigError);
  assert.throws(() => normalizeConfig({ noSandbox: true } as never), BrowserConfigError);
  assert.throws(() => normalizeConfig({ locale: 'not a locale' }), BrowserConfigError);
  assert.throws(() => normalizeConfig({ timezoneId: '../UTC' }), BrowserConfigError);
  assert.throws(() => normalizeConfig({ colorScheme: 'no-preference' } as never), BrowserConfigError);
  assert.throws(() => normalizeConfig({ viewport: { width: 100, height: 720 } }), BrowserConfigError);
  assert.throws(() => normalizeConfig({ viewport: { width: 1024, height: 720, scale: 1 } as never }), BrowserConfigError);
  assert.deepEqual(normalizeConfig({ proxy: { server: 'socks5://127.0.0.1:1080', bypass: '<local>' } }).proxy, {
    server: 'socks5://127.0.0.1:1080', bypass: '<local>'
  });
  assert.throws(() => normalizeConfig({ proxy: { server: 'file:///tmp/proxy' } }), BrowserConfigError);
  assert.throws(() => normalizeConfig({ proxy: { server: 'http://127.0.0.1:8080', secret: 'x' } as never }), BrowserConfigError);
  assert.equal(normalizeConfig({ networkNamespace: 'mb-p-persona-a' }).networkNamespace, 'mb-p-persona-a');
  assert.throws(() => normalizeConfig({ networkNamespace: 'mb-p-bad;rm' }), BrowserConfigError);
});

test('manager enforces instance budget', () => {
  assert.throws(() => new BrowserManager(0), BrowserConfigError);
});
