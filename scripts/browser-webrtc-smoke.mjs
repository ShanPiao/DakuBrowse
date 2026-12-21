#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir, networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { ManagerClient } from '../packages/typescript-sdk/dist/index.js';

const udp = createSocket('udp4');
let udpPackets = 0;
udp.on('message', () => { udpPackets++; });
await new Promise((resolveListen, reject) => {
  udp.once('error', reject);
  udp.bind(0, '0.0.0.0', resolveListen);
});
const udpPort = udp.address().port;
const stunHost = process.env.MYBROWSER_STUN_HOST ||
  Object.values(networkInterfaces()).flat().find(item => item && item.family === 'IPv4' && !item.internal)?.address ||
  '127.0.0.1';
const page = `<!doctype html><meta charset="utf-8"><title>collecting</title>
<script>
(async () => {
  const candidates = [];
  const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:${stunHost}:${udpPort}' }] });
  pc.createDataChannel('probe');
  pc.onicecandidate = event => {
    if (event.candidate?.candidate) candidates.push(event.candidate.candidate);
  };
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  const complete = new Promise(resolveDone => {
    if (pc.iceGatheringState === 'complete') resolveDone();
    else pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'complete') resolveDone();
    });
    setTimeout(resolveDone, 2500);
  });
  await complete;
  document.title = JSON.stringify({ state: pc.iceGatheringState, candidates });
  pc.close();
})();
</script>`;
const server = createServer((_request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end(page);
});
await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
const proxyPort = server.address().port;
const url = 'http://webrtc.invalid/';
const managerDirectory = await mkdtemp(join(tmpdir(), 'mybrowser-webrtc-manager-'));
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
  const instance = await client.launch({
    headless: true,
    stealth: { mode: 'cloak' },
    proxy: { server: `http://127.0.0.1:${proxyPort}` }
  });
  await client.navigate(instance.id, url);
  let observed;
  for (let attempt = 0; attempt < 80; attempt++) {
    observed = await client.observe(instance.id);
    if (observed.title && observed.title.startsWith('{')) break;
    await new Promise(resolveWait => setTimeout(resolveWait, 100));
  }
  assert(observed?.title?.startsWith('{'), 'WebRTC page did not publish candidate results');
  const result = JSON.parse(observed.title);
  assert(result.candidates.length > 0, 'no ICE candidates were collected');
  assert(!result.candidates.some(candidate => /\btyp srflx\b/.test(candidate)), 'server-reflexive candidates leaked');
  const leakedHost = result.candidates.find(candidate =>
    /\btyp host\b/.test(candidate) && !/\b[a-f0-9-]+\.local\b/i.test(candidate));
  assert(!leakedHost, `host candidate was not an mDNS .local address: ${leakedHost}`);
  console.log(`PASS: WebRTC gathered only mDNS host candidates (no srflx; STUN probes ${udpPackets})`);
  await client.stop(instance.id);
} finally {
  child.kill();
  udp.close();
  server.close();
  await rm(managerDirectory, { recursive: true, force: true });
}
