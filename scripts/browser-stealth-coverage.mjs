#!/usr/bin/env node
// Exercise the source/JS split on an installed MB-0002 signed bundle.
// Run inside WSL with MYBROWSER_BUNDLE_ROOT/KEY/PURPOSE set.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { BrowserManager } from '../packages/typescript-sdk/dist/index.js';

const seed = 'c'.repeat(64);
const server = createServer((_request, response) => {
  response.setHeader('Content-Type', 'text/html');
  response.end('<!doctype html><title>coverage</title>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const manager = new BrowserManager(1);
let instance;
try {
  instance = await manager.launch({
    headless: true,
    stealth: {
      mode: 'cloak',
      seed,
      platformProfile: 'win11-chrome159',
      locale: 'en-US',
      timezoneId: 'Asia/Singapore',
      screen: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1032 },
      devicePixelRatio: 1,
      hardwareConcurrency: 8,
      deviceMemory: 8,
      maxTouchPoints: 0,
      webgl: {
        vendor: 'Google Inc. (NVIDIA)',
        renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11 vs_5_0 ps_5_0, D3D11)'
      }
    }
  });
  const page = await instance.newPage();
  await page.goto(`http://localhost:${port}/`);
  const observed = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl');
    const debug = gl?.getExtension('WEBGL_debug_renderer_info');
    return {
      webdriver: navigator.webdriver,
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      vendor: navigator.vendor,
      language: navigator.language,
      languages: [...navigator.languages],
      hardware: navigator.hardwareConcurrency,
      memory: navigator.deviceMemory ?? null,
      touch: navigator.maxTouchPoints,
      screen: [screen.width, screen.height, screen.availWidth, screen.availHeight],
      dpr: devicePixelRatio,
      uaPlatform: navigator.userAgentData?.platform ?? null,
      uaBrands: navigator.userAgentData?.brands?.map(item => item.brand) ?? null,
      plugins: navigator.plugins.length,
      mimeTypes: navigator.mimeTypes.length,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      chrome: typeof window.chrome,
      webglVendor: gl && debug ? gl.getParameter(debug.UNMASKED_VENDOR_WEBGL) : null,
      webglRenderer: gl && debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : null
    };
  });
  const info = instance.info().stealth;
  assert.ok(info, 'SDK did not expose stealth info');
  assert.equal(observed.webdriver, false, 'webdriver');
  assert.equal(observed.userAgent, info.userAgent, 'userAgent');
  assert.equal(observed.platform, info.platform, 'platform');
  assert.deepEqual(observed.languages, info.languages, 'languages');
  assert.equal(observed.hardware, 8, 'hardwareConcurrency');
  assert.equal(observed.memory, 8, 'deviceMemory');
  assert.deepEqual(observed.screen, [1920, 1080, 1920, 1032], 'screen');
  assert.equal(observed.dpr, 1, 'devicePixelRatio');
  assert.equal(observed.uaPlatform, 'Windows', 'userAgentData.platform');
  assert.equal(observed.plugins, 5, 'plugins');
  assert.equal(observed.mimeTypes, 2, 'mimeTypes');
  assert.equal(observed.timezone, 'Asia/Singapore', 'timezone');
  assert.equal(observed.chrome, 'object', 'window.chrome');
  assert.equal(observed.vendor, 'Google Inc.', 'navigator.vendor');
  if (observed.webglRenderer !== null) {
    assert.equal(observed.webglVendor, info.gpu.vendor, 'WebGL vendor');
    assert.equal(observed.webglRenderer, info.gpu.renderer, 'WebGL renderer');
  }
  console.log('PASS: MB-0002 source coverage + JS UA/CH/screen/plugins/chrome split', JSON.stringify(observed));
} finally {
  if (instance) await instance.close().catch(() => undefined);
  await manager.close().catch(() => undefined);
  await new Promise(resolve => server.close(resolve));
}
