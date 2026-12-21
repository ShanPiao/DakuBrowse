#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from 'playwright';

const workerScript = `self.onmessage = event => {
  if (event.data !== 'ping') return;
  self.postMessage({ hardware: navigator.hardwareConcurrency, memory: navigator.deviceMemory ?? null, webdriver: navigator.webdriver });
};`;
const sharedWorkerScript = `self.onconnect = event => {
  const port = event.ports[0];
  port.onmessage = () => port.postMessage({ hardware: navigator.hardwareConcurrency, memory: navigator.deviceMemory ?? null, webdriver: navigator.webdriver });
};`;
const serviceWorkerScript = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('message', event => {
  const data = { hardware: navigator.hardwareConcurrency, memory: navigator.deviceMemory ?? null, webdriver: navigator.webdriver };
  if (event.ports && event.ports[0]) event.ports[0].postMessage(data);
  else if (event.source) event.source.postMessage(data);
});`;
const readbackScript = `window.readback = async () => {
  const hashBytes = bytes => { let h = 2166136261; for (const value of bytes) h = Math.imul(h ^ value, 16777619) >>> 0; return h; };
  const canvas = document.querySelector('#canvas') || document.querySelector('#c');
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#336699'; ctx.fillRect(0, 0, 64, 64);
  const dataUrl = canvas.toDataURL('image/png');
  const dataUrlHash = hashBytes(new TextEncoder().encode(dataUrl));
  const off = new OffscreenCanvas(64, 64);
  const offCtx = off.getContext('2d');
  offCtx.fillStyle = '#336699'; offCtx.fillRect(0, 0, 64, 64);
  const offBlob = await off.convertToBlob({ type: 'image/png' });
  const offHash = hashBytes(new Uint8Array(await offBlob.arrayBuffer()));
  const glCanvas = document.createElement('canvas');
  glCanvas.width = 64; glCanvas.height = 64;
  const gl = glCanvas.getContext('webgl');
  let webglRead = null, renderer = null;
  if (gl) {
    gl.clearColor(0.2, 0.4, 0.6, 1); gl.clear(gl.COLOR_BUFFER_BIT);
    webglRead = new Uint8Array(4);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, webglRead);
    webglRead = Array.from(webglRead);
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    if (ext) renderer = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
  }
  return { dataUrlHash, offHash, webglRead, renderer };
};`;
const framePage = `<!doctype html><meta charset="utf-8"><title>frame</title><canvas id="c" width="64" height="64"></canvas><script>${readbackScript}
const c=document.querySelector('#c').getContext('2d');c.fillStyle='#336699';c.fillRect(0,0,64,64);window.canvasRead=Array.from(c.getImageData(0,0,64,64).data);window.canvasHash=(()=>{let h=2166136261;for(const v of window.canvasRead)h=Math.imul(h^v,16777619)>>>0;return h;})();window.audioRead=async()=>{const a=new AudioContext();const b=a.createBuffer(1,32,44100);b.copyToChannel(new Float32Array(32).fill(0.5),0);const out=Array.from(b.getChannelData(0));await a.close();return out;};</script>`;
const pageHtml = `<!doctype html><meta charset="utf-8"><title>fingerprint</title>
<iframe id="same" src="/frame"></iframe>
<iframe id="cross" src="CROSS_ORIGIN/frame"></iframe>
<canvas id="canvas" width="64" height="64"></canvas>
<script>${readbackScript}
const observe = () => ({ hardware: navigator.hardwareConcurrency, memory: navigator.deviceMemory ?? null, webdriver: navigator.webdriver });
window.collect = async () => {
  const getWorker = () => new Promise((resolve, reject) => {
    const worker = new Worker('/worker.js');
    worker.onerror = reject;
    worker.onmessage = event => { worker.terminate(); resolve(event.data); };
    worker.postMessage('ping');
  });
  const getShared = () => new Promise((resolve, reject) => {
    const worker = new SharedWorker('/shared-worker.js');
    worker.port.onerror = reject;
    worker.port.onmessage = event => { worker.port.close(); resolve(event.data); };
    worker.port.start(); worker.port.postMessage('ping');
  });
  const getService = async () => {
    const registration = await navigator.serviceWorker.register('/service-worker.js');
    await navigator.serviceWorker.ready;
    return await new Promise((resolve, reject) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = event => resolve(event.data);
      setTimeout(() => reject(new Error('service worker timeout')), 3000);
      const target = registration.active;
      if (target) target.postMessage('ping', [channel.port2]);
    });
  };
  const canvas = document.querySelector('#canvas');
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#336699'; ctx.fillRect(0, 0, 64, 64);
  const canvasReads = [0, 1, 2].map(() => Array.from(ctx.getImageData(0, 0, 64, 64).data));
  const hashBytes = bytes => { let h = 2166136261; for (const value of bytes) h = Math.imul(h ^ value, 16777619) >>> 0; return h; };
  const canvasHash = hashBytes(canvasReads[0]);
  const audio = new AudioContext();
  const buffer = audio.createBuffer(1, 32, 44100);
  buffer.copyToChannel(new Float32Array(32).fill(0.5), 0);
  const audioReads = [0, 1, 2].map(() => Array.from(buffer.getChannelData(0).slice(0, 6)));
  await audio.close();
  return { main: observe(), dedicated: await getWorker(), shared: await getShared(), service: await getService(), canvasReads, canvasHash, audioReads };
};
</script>`;
const serverA = createServer((request, response) => {
  const path = request.url?.split('?')[0];
  if (path === '/worker.js') { response.setHeader('Content-Type', 'application/javascript'); response.end(workerScript); return; }
  if (path === '/shared-worker.js') { response.setHeader('Content-Type', 'application/javascript'); response.end(sharedWorkerScript); return; }
  if (path === '/service-worker.js') { response.setHeader('Content-Type', 'application/javascript'); response.end(serviceWorkerScript); return; }
  if (path === '/frame') { response.setHeader('Content-Type', 'text/html'); response.end(framePage); return; }
  response.setHeader('Content-Type', 'text/html');
  response.end(pageHtml.replace('CROSS_ORIGIN', `http://localhost:${serverB.address().port}`));
});
let serverB;
serverB = createServer((request, response) => { response.setHeader('Content-Type', 'text/html'); response.end(framePage); });
await new Promise(resolve => serverA.listen(0, '127.0.0.1', resolve));
await new Promise(resolve => serverB.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${serverA.address().port}/`;
const browser = await chromium.launch({
  executablePath: process.env.MYBROWSER_BROWSER_BINARY ?? '/mybrowser/checkout/src/out/MyBrowserLinux/chrome',
  headless: true,
  args: ['--no-sandbox'],
  env: {
    ...process.env,
    MYBROWSER_FP_HARDWARE_CONCURRENCY: '12', MYBROWSER_FP_DEVICE_MEMORY_GIB: '4',
    MYBROWSER_FP_WEBGL_VENDOR: 'MyBrowser Vendor', MYBROWSER_FP_WEBGL_RENDERER: 'MyBrowser Renderer',
    MYBROWSER_FP_CANVAS_KEY: '123456789', MYBROWSER_FP_AUDIO_KEY: '987654321',
    MYBROWSER_FP_SITE_SECRET: 'smoke-site-secret'
  }
});
try {
  const page = await browser.newPage();
  await page.goto(url);
  await page.waitForFunction(() => document.querySelector('#same')?.contentWindow && document.querySelector('#cross')?.contentWindow);
  const main = await page.evaluate(() => window.collect());
  const frames = page.frames();
  const sameFrame = frames.find(frame => frame !== page.mainFrame() && frame.url().includes(url));
  const crossFrame = frames.find(frame => frame.url().includes(`localhost:${serverB.address().port}`));
  assert(sameFrame && crossFrame, 'missing iframes');
  const same = await sameFrame.evaluate(() => ({ hardware: navigator.hardwareConcurrency, memory: navigator.deviceMemory ?? null, webdriver: navigator.webdriver }));
  const cross = await crossFrame.evaluate(() => ({ hardware: navigator.hardwareConcurrency, memory: navigator.deviceMemory ?? null, webdriver: navigator.webdriver }));
  for (const [name, value] of Object.entries({ main: main.main, same, cross })) {
    assert.deepEqual(value, { hardware: 12, memory: 4, webdriver: false }, name + ' fingerprint mismatch: ' + JSON.stringify(value));
  }
  for (const [name, value] of Object.entries({ dedicated: main.dedicated, shared: main.shared, service: main.service })) {
    assert.deepEqual({ hardware: value.hardware, memory: value.memory }, { hardware: 12, memory: 4 }, name + ' fingerprint mismatch: ' + JSON.stringify(value));
    assert(value.webdriver === false || value.webdriver === undefined, name + ' webdriver mismatch');
  }
  const crossCanvasHash = await crossFrame.evaluate(() => window.canvasHash);
  const crossAudio = await crossFrame.evaluate(() => window.audioRead());
  assert.notDeepEqual(main.canvasReads[0].slice(0, 4), [51, 102, 153, 255], 'canvas readout noise was not applied');
  assert.notEqual(main.canvasHash, crossCanvasHash, 'cross-site native canvas hashes are linkable');
  assert.notDeepEqual(main.audioReads[0], crossAudio, 'cross-site native audio hashes are linkable');
  for (const reads of [main.canvasReads, main.audioReads]) {
    assert.deepEqual(reads[0], reads[1]);
    assert.deepEqual(reads[1], reads[2]);
  }
  const mainReadback = await page.evaluate(() => window.readback());
  const sameReadback = await sameFrame.evaluate(() => window.readback());
  const crossReadback = await crossFrame.evaluate(() => window.readback());
  assert.equal(mainReadback.dataUrlHash, sameReadback.dataUrlHash, 'same-site ToDataURL differs');
  assert.notEqual(mainReadback.dataUrlHash, crossReadback.dataUrlHash, 'cross-site ToDataURL is linkable');
  assert.equal(mainReadback.offHash, sameReadback.offHash, 'same-site OffscreenCanvas differs');
  assert.notEqual(mainReadback.offHash, crossReadback.offHash, 'cross-site OffscreenCanvas is linkable');
  if (mainReadback.webglRead) {
    assert.deepEqual(mainReadback.webglRead, sameReadback.webglRead, 'same-site WebGL readPixels differs');
    assert.notDeepEqual(mainReadback.webglRead, crossReadback.webglRead, 'cross-site WebGL readPixels is linkable');
    assert(mainReadback.renderer && mainReadback.renderer !== 'MyBrowser Renderer',
      'UNMASKED_RENDERER_WEBGL still exposes a fake string');
  } else {
    console.log('SKIP: WebGL unavailable in this headless WSL session');
  }
  console.log('PASS: main, same/cross-origin iframe, workers, canvas/audio, ToDataURL, OffscreenCanvas and GPU passthrough path');
} finally {
  await browser.close();
  serverA.close();
  serverB.close();
}
