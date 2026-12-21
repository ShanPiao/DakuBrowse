import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { BrowserContext } from 'playwright';
import { verifyBuildIdentity, standardVersion, type LaunchRuntime } from '../src/runtime.js';

test('custom identity must match both pinned manifests, actual revision and executable', async () => {
  const load = (name: string) => JSON.parse(readFileSync(new URL('../../../kernel/manifests/' + name, import.meta.url), 'utf8'));
  const pin = load('chromium.json');
  const patch = load('patches.json').patches[0];
  assert.equal(standardVersion, pin.tag);
  const runtime: LaunchRuntime = { source: 'mybrowser-custom', integrity: 'verified',
    executablePath: process.execPath, upstreamRevision: pin.revision, patchVersion: patch.id };
  const label = `MyBrowser ${patch.projectVersion} (${patch.channel}, ${patch.id}) upstream ${pin.revision}`;
  let closed = 0;
  const fake = (text: string, revision = pin.revision, path = process.execPath) => ({
    newPage: async () => ({
      goto: async (url: string) => assert.equal(url, 'chrome://version/'),
      locator: (selector: string) => ({
        innerText: async () => selector === '#mybrowser-build' ? text : selector === '#executable_path' ? path : revision
      }),
      close: async () => { closed++; }
    })
  }) as unknown as BrowserContext;
  await verifyBuildIdentity(fake(label), runtime);
  await assert.rejects(verifyBuildIdentity(fake(label.replace(patch.channel, 'other')), runtime), /build identity/);
  await assert.rejects(verifyBuildIdentity(fake(label, 'b'.repeat(40)), runtime), /build identity/);
  await assert.rejects(verifyBuildIdentity(fake(label, pin.revision, process.cwd()), runtime), /build identity/);
  await assert.rejects(verifyBuildIdentity(fake(label), { ...runtime, patchVersion: 'other' }), /build identity/);
  assert.equal(closed, 5);
});
