#!/usr/bin/env node
// Local, repeatable fingerprint regression. Run against an installed signed
// bundle (MYBROWSER_BUNDLE_ROOT/KEY/PURPOSE) and optionally a GPU runner.
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { BrowserManager } from '../packages/typescript-sdk/dist/index.js';

const seedA = 'a'.repeat(64);
const seedB = 'b'.repeat(64);
const base = {
  mode: 'cloak',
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
  },
  canvas: { mode: 'noise', amplitude: 1 },
  audio: { mode: 'noise', amplitude: 1e-5 }
};

const server = createServer((_request, response) => {
  response.setHeader('Content-Type', 'text/html');
  response.end('<!doctype html><title>MyBrowser fingerprint regression</title>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://localhost:${server.address().port}/`;
const manager = new BrowserManager(3);
const instances = [];

async function launch(seed) {
  const instance = await manager.launch({
    headless: true,
    timeoutMs: 90000,
    stealth: { ...base, seed }
  });
  instances.push(instance);
  const page = await instance.newPage();
  await page.goto(url);
  const observed = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 64;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#336699';
    ctx.fillRect(0, 0, 64, 64);
    const pixels = Array.from(ctx.getImageData(0, 0, 64, 64).data);
    const hashBytes = values => {
      let h = 2166136261;
      for (const value of values) h = Math.imul(h ^ value, 16777619) >>> 0;
      return h;
    };
    const gl = canvas.getContext('webgl');
    const debug = gl?.getExtension('WEBGL_debug_renderer_info');
    const audio = new AudioContext();
    const buffer = audio.createBuffer(1, 64, 44100);
    buffer.copyToChannel(new Float32Array(64).fill(0.5), 0);
    const audioValues = Array.from(buffer.getChannelData(0).slice(0, 16));
    await audio.close();
    const pc = new RTCPeerConnection({ iceServers: [] });
    const candidates = [];
    pc.onicecandidate = event => { if (event.candidate) candidates.push(event.candidate.candidate); };
    pc.createDataChannel('probe');
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise(resolve => setTimeout(resolve, 1000));
    pc.close();
    return {
      webdriver: navigator.webdriver,
      userAgent: navigator.userAgent,
      platform: navigator.platform,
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
      chrome: typeof window.chrome,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      fonts: document.fonts.check('16px Arial'),
      canvasHash: hashBytes(pixels),
      audioHash: hashBytes(audioValues.map(value => Math.round(value * 1e6) & 255)),
      webgl: gl ? {
        vendor: gl.getParameter(gl.VENDOR),
        renderer: gl.getParameter(gl.RENDERER),
        unmaskedVendor: debug ? gl.getParameter(debug.UNMASKED_VENDOR_WEBGL) : null,
        unmaskedRenderer: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : null
      } : null,
      candidates
    };
  });
  return { seed, expected: instance.info().stealth, observed };
}

function stable(a, b) {
  return Object.fromEntries(Object.keys(a).filter(key => key !== 'seed').map(key =>
    [key, JSON.stringify(a[key]) === JSON.stringify(b[key])]));
}

function expectedMatches(sample) {
  const expected = sample.expected ?? {};
  const observed = sample.observed;
  const checks = {
    webdriver: observed.webdriver === false,
    userAgent: observed.userAgent === expected.userAgent,
    platform: observed.platform === expected.platform,
    languages: JSON.stringify(observed.languages) === JSON.stringify(expected.languages),
    hardware: observed.hardware === expected.hardwareConcurrency,
    memory: observed.memory === expected.deviceMemory,
    touch: observed.touch === expected.maxTouchPoints,
    screen: JSON.stringify(observed.screen) === JSON.stringify([expected.screen.width, expected.screen.height, expected.screen.availWidth, expected.screen.availHeight]),
    dpr: observed.dpr === expected.devicePixelRatio,
    uaPlatform: observed.uaPlatform === expected.uaPlatform,
    timezone: observed.timezone === expected.timezoneId,
    plugins: observed.plugins === 5,
    chrome: observed.chrome === 'object'
  };
  if (observed.webgl) {
    checks.webglVendor = observed.webgl.unmaskedVendor === expected.gpu.vendor;
    checks.webglRenderer = observed.webgl.unmaskedRenderer === expected.gpu.renderer;
  }
  return checks;
}

try {
  if (!process.env.MYBROWSER_BUNDLE_ROOT) {
    throw new Error('Set MYBROWSER_BUNDLE_ROOT, MYBROWSER_BUNDLE_KEY and MYBROWSER_BUNDLE_PURPOSE');
  }
  const a1 = await launch(seedA);
  const a2 = await launch(seedA);
  const b1 = await launch(seedB);
  const report = {
    generatedAt: new Date().toISOString(),
    bundle: process.env.MYBROWSER_BUNDLE_ROOT,
    seeds: { a: seedA, b: seedB },
    samples: { a1, a2, b1 },
    matrix: {
      sameSeedStable: stable(a1.observed, a2.observed),
      crossSeedDifferent: Object.fromEntries(Object.keys(a1.observed).map(key =>
        [key, JSON.stringify(a1.observed[key]) !== JSON.stringify(b1.observed[key])])),
      expectedMatch: { a1: expectedMatches(a1), a2: expectedMatches(a2), b1: expectedMatches(b1) }
    }
  };
  const reportPath = resolve(process.env.MYBROWSER_REGRESSION_REPORT ?? 'artifacts/fingerprint-regression.json');
  await mkdir(dirname(reportPath), { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
  const failed = Object.entries(report.matrix.expectedMatch)
    .flatMap(([name, checks]) => Object.entries(checks).filter(([, ok]) => !ok).map(([key]) => `${name}.${key}`));
  console.log(JSON.stringify({ report: reportPath, failed, webglAvailable: a1.observed.webgl !== null }, null, 2));
  if (failed.length) process.exitCode = 1;
} finally {
  for (const instance of instances) await instance.close().catch(() => undefined);
  await manager.close().catch(() => undefined);
  await new Promise(resolve => server.close(resolve));
}
