#!/usr/bin/env node
import assert from 'node:assert/strict';
import { isDesktopApp, loadStoredToken, persistToken, clearStoredToken } from '../packages/web-console/src/lib/token-vault.ts';

const calls = [];
globalThis.window = {
  __TAURI_INTERNALS__: {
    async invoke(command, args) {
      calls.push([command, args]);
      if (command === 'get_node_token') return 'desktop-secret';
      return undefined;
    }
  }
};
try {
  assert.equal(isDesktopApp(), true);
  assert.equal(await loadStoredToken('node-1'), 'desktop-secret');
  await persistToken('node-1', 'desktop-secret');
  await clearStoredToken('node-1');
  assert.deepEqual(calls.map(([command]) => command), ['get_node_token', 'save_node_token', 'delete_node_token']);
  assert.deepEqual(calls[0][1], { endpointId: 'node-1' });
  assert.deepEqual(calls[1][1], { endpointId: 'node-1', token: 'desktop-secret' });
  globalThis.window = {};
  calls.length = 0;
  assert.equal(isDesktopApp(), false);
  assert.equal(await loadStoredToken('node-1'), null);
  await persistToken('node-1', 'ignored');
  await clearStoredToken('node-1');
  assert.equal(calls.length, 0, 'browser mode must not call Tauri');
  console.log('PASS: token vault uses Tauri invoke only in desktop mode');
} finally {
  delete globalThis.window;
}
