#!/usr/bin/env node
import { createServer } from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import { join } from 'node:path';
import net from 'node:net';
import { readFileSync, existsSync } from 'node:fs';

const execFileAsync = promisify(execFile);
const argv = process.argv.slice(2);
const option = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const host = option('--host', '127.0.0.1');
const port = Number(option('--port', '8787'));

const detectedAdb = process.platform === 'win32'
  ? join(process.env.LOCALAPPDATA ?? '', 'Android', 'Sdk', 'platform-tools', 'adb.exe') : 'adb';
const adbCommand = process.env.MYBROWSER_ADB || (existsSync(detectedAdb) ? detectedAdb : 'adb');
function adb(args, extra = {}) {
  return execFileAsync(adbCommand, args, { timeout: 20000, maxBuffer: 20 * 1024 * 1024, windowsHide: true, ...extra });
}

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function validSerial(serial) {
  return typeof serial === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(serial);
}

let cache = { at: 0, devices: [] };
async function listDevices(force = false) {
  if (!force && Date.now() - cache.at < 1500) return cache.devices;
  let stdout;
  try { ({ stdout } = await adb(['devices', '-l'])); }
  catch (error) { throw new Error(`adb unavailable: ${error instanceof Error ? error.message : String(error)}`); }
  const devices = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('List of devices')) continue;
    const match = /^(\S+)\s+(\S+)(.*)$/.exec(line.trim());
    if (!match) continue;
    const model = /model:([^\s]+)/.exec(match[3] ?? '')?.[1] ?? '';
    devices.push({ serial: match[1], state: match[2], model });
  }
  cache = { at: Date.now(), devices };
  return devices;
}

function readJson(request, limit = 65536) {
  return new Promise((resolve, reject) => {
    let length = 0;
    const chunks = [];
    request.on('data', chunk => {
      length += chunk.length;
      if (length > limit) { reject(new Error('Request too large')); request.destroy(); return; }
      chunks.push(chunk);
    });
    request.on('end', () => {
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object');
        resolve(value);
      } catch (error) { reject(error); }
    });
    request.on('error', reject);
  });
}

function integer(value, name, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer ${min}..${max}`);
  return value;
}

function commandFor(body) {
  const action = body.action;
  if (action === 'home') return 'input keyevent KEYCODE_HOME';
  if (action === 'back') return 'input keyevent KEYCODE_BACK';
  if (action === 'recents') return 'input keyevent KEYCODE_APP_SWITCH';
  if (action === 'key') {
    if (typeof body.key !== 'string' || !/^[A-Z0-9_]{1,40}$/.test(body.key)) throw new Error('key must be an Android key name');
    return `input keyevent ${body.key}`;
  }
  if (action === 'tap') {
    return `input tap ${integer(body.x, 'x', 0, 20000)} ${integer(body.y, 'y', 0, 20000)}`;
  }
  if (action === 'swipe') {
    const x1 = integer(body.x1, 'x1', 0, 20000), y1 = integer(body.y1, 'y1', 0, 20000);
    const x2 = integer(body.x2, 'x2', 0, 20000), y2 = integer(body.y2, 'y2', 0, 20000);
    const duration = body.duration === undefined ? 300 : integer(body.duration, 'duration', 1, 10000);
    return `input swipe ${x1} ${y1} ${x2} ${y2} ${duration}`;
  }
  if (action === 'text') {
    if (typeof body.text !== 'string' || body.text.length > 2000) throw new Error('text must be a string of at most 2000 characters');
    const text = body.text.replace(/[\r\n]+/g, ' ').replace(/ /g, '%s');
    return `input text ${shellQuote(text)}`;
  }
  if (action === 'shell') {
    if (typeof body.command !== 'string' || !body.command.trim() || body.command.length > 2000) throw new Error('command is required');
    return body.command;
  }
  throw new Error('Unsupported action');
}

function json(response, status, value) {
  const data = JSON.stringify(value);
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(data) });
  response.end(data);
}

const page = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Phone swarm</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { margin: 0; padding: 12px; background: #111827; color: #e5e7eb; }
  h1 { font-size: 18px; margin: 0 0 8px; display: flex; align-items: center; gap: 8px; }
  button, input, select { font: inherit; border-radius: 6px; border: 1px solid #4b5563; background: #1f2937; color: inherit; padding: 5px 8px; }
  button { cursor: pointer; }
  button:hover { background: #374151; }
  .row { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin: 8px 0; }
  #devices { display: flex; flex-direction: column; gap: 4px; max-height: 180px; overflow: auto; border: 1px solid #374151; border-radius: 6px; padding: 6px; }
  label.device { display: flex; gap: 8px; align-items: center; font-size: 12px; }
  #screenWrap { position: relative; margin-top: 8px; text-align: center; background: #030712; border-radius: 8px; min-height: 180px; }
  #screen { max-width: 100%; max-height: 58vh; display: none; cursor: crosshair; touch-action: none; }
  #empty { padding: 24px 8px; color: #9ca3af; font-size: 12px; }
  #log { font-family: ui-monospace, monospace; font-size: 11px; white-space: pre-wrap; max-height: 120px; overflow: auto; border: 1px solid #374151; border-radius: 6px; padding: 6px; margin-top: 8px; }
  .muted { color: #9ca3af; font-size: 12px; }
</style></head>
<body>
<h1>Phone swarm <span id="count" class="muted"></span></h1>
<div class="row"><button id="refresh">刷新设备</button><button id="home">Home</button><button id="back">Back</button><button id="recents">Recents</button><button id="shot">刷新画面</button><a href="/stream" style="color:#93c5fd">WebCodecs 实时流</a><a href="/grid" style="color:#93c5fd">多设备网格</a><label class="muted"><input id="all" type="checkbox" checked> 操作所有已选设备</label></div>
<div id="devices"><span class="muted">正在读取 adb devices…</span></div>
<div class="row"><input id="text" placeholder="输入文本" style="flex:1;min-width:120px"><button id="sendText">发送文本</button></div>
<div class="row"><input id="shell" placeholder="adb shell 命令" style="flex:1;min-width:120px"><button id="sendShell">执行</button></div>
<div id="screenWrap"><div id="empty">选择设备后刷新画面；点击图片执行 tap，拖动执行 swipe。</div><img id="screen" alt="device screen"></div>
<div id="log"></div>
<script>
let devices = [];
let selected = new Set();
let primary = null;
let drag = null;
const $ = id => document.getElementById(id);
function log(message) { const el = $('log'); el.textContent = (message + '\\n' + el.textContent).slice(0, 6000); }
function selectedSerials() { return [...selected]; }
async function api(path, options) {
  const response = await fetch(path, options);
  const text = await response.text();
  let value; try { value = JSON.parse(text); } catch { value = { error: text }; }
  if (!response.ok) throw new Error(value.error || ('HTTP ' + response.status));
  return value;
}
async function loadDevices(refresh) {
  try {
    const value = await api('/api/devices' + (refresh ? '?refresh=1' : ''));
    devices = value.devices;
    const available = new Set(devices.map(device => device.serial));
    selected = new Set([...selected].filter(serial => available.has(serial)));
    const box = $('devices'); box.replaceChildren();
    $('count').textContent = devices.filter(device => device.state === 'device').length + ' online';
    if (!devices.length) { const span = document.createElement('span'); span.className = 'muted'; span.textContent = '没有检测到设备'; box.append(span); }
    for (const device of devices) {
      const label = document.createElement('label'); label.className = 'device';
      const input = document.createElement('input'); input.type = 'checkbox'; input.checked = selected.has(device.serial);
      input.addEventListener('change', () => { if (input.checked) selected.add(device.serial); else selected.delete(device.serial); if (input.checked) primary = device.serial; });
      const text = document.createElement('span'); text.textContent = device.serial + ' · ' + device.state + (device.model ? ' · ' + device.model : '');
      label.append(input, text); box.append(label);
    }
    if (!primary || !available.has(primary)) primary = devices.find(device => selected.has(device.serial))?.serial || devices[0]?.serial || null;
    if (primary && selected.size === 0) selected.add(primary);
  } catch (error) { log('设备读取失败: ' + error.message); }
}
async function action(payload) {
  const serials = selectedSerials();
  if (!serials.length) { log('请先选择设备'); return; }
  try {
    const value = await api('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ serials, ...payload }) });
    for (const result of value.results) log(result.serial + ' ' + (result.ok ? 'OK' : 'ERR ' + result.error));
  } catch (error) { log('操作失败: ' + error.message); }
}
async function shot() {
  const serial = primary || selectedSerials()[0];
  if (!serial) { log('请先选择设备'); return; }
  $('screen').src = '/api/screenshot/' + encodeURIComponent(serial) + '?t=' + Date.now();
  $('screen').style.display = 'block'; $('empty').style.display = 'none';
}
$('refresh').addEventListener('click', () => loadDevices(true).then(shot));
$('shot').addEventListener('click', shot);
$('home').addEventListener('click', () => action({ action: 'home' }).then(() => setTimeout(shot, 400)));
$('back').addEventListener('click', () => action({ action: 'back' }).then(() => setTimeout(shot, 400)));
$('recents').addEventListener('click', () => action({ action: 'recents' }).then(() => setTimeout(shot, 400)));
$('sendText').addEventListener('click', () => action({ action: 'text', text: $('text').value }).then(() => setTimeout(shot, 400)));
$('sendShell').addEventListener('click', () => action({ action: 'shell', command: $('shell').value }).then(() => setTimeout(shot, 400)));
function point(event) {
  const image = $('screen'); const rect = image.getBoundingClientRect();
  return { x: Math.round((event.clientX - rect.left) / rect.width * image.naturalWidth), y: Math.round((event.clientY - rect.top) / rect.height * image.naturalHeight) };
}
$('screen').addEventListener('pointerdown', event => { drag = point(event); $('screen').setPointerCapture(event.pointerId); });
$('screen').addEventListener('pointerup', event => {
  if (!drag) return;
  const end = point(event);
  const start = drag; drag = null;
  if (Math.hypot(end.x - start.x, end.y - start.y) < 20) action({ action: 'tap', x: start.x, y: start.y });
  else action({ action: 'swipe', x1: start.x, y1: start.y, x2: end.x, y2: end.y, duration: 300 });
  setTimeout(shot, 500);
});
loadDevices(false).then(shot);
</script>
</body></html>`;

const scrcpyJar = process.env.MYBROWSER_SCRCPY_SERVER || join(process.cwd(), 'artifacts', 'route-b', 'scrcpy-server-v5.1');
const scrcpyVersion = process.env.MYBROWSER_SCRCPY_VERSION || '5.1';
const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const selected = probe.address().port;
      probe.close(() => resolve(selected));
    });
  });
}

async function screenSize(serial) {
  try {
    const { stdout } = await adb(['-s', serial, 'shell', 'wm', 'size']);
    const match = /(?:Physical size|Override size):\s*(\d+)x(\d+)/.exec(stdout);
    if (match) return { width: Number(match[1]), height: Number(match[2]) };
  } catch { /* use a safe default */ }
  return { width: 720, height: 1280 };
}

async function connectPort(port, label) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const socket = await new Promise(resolve => {
      const candidate = net.connect({ host: '127.0.0.1', port });
      candidate.once('connect', () => resolve(candidate));
      candidate.once('error', () => { candidate.destroy(); resolve(null); });
    });
    if (socket) return socket;
    await wait(100);
  }
  throw new Error(`scrcpy ${label} socket did not accept a connection`);
}

function writeInt32(buffer, value, offset) { buffer.writeInt32BE(value >>> 0, offset); }

function keyMessage(action, keycode, repeat = 0, metaState = 0) {
  const message = Buffer.alloc(14);
  message[0] = 0; message[1] = action;
  writeInt32(message, keycode, 2); writeInt32(message, repeat, 6); writeInt32(message, metaState, 10);
  return message;
}

function textMessage(text) {
  const bytes = Buffer.from(String(text).slice(0, 3000), 'utf8');
  const message = Buffer.alloc(5 + bytes.length);
  message[0] = 1; message.writeUInt32BE(bytes.length, 1); bytes.copy(message, 5);
  return message;
}

function touchMessage(action, x, y, width, height, buttons) {
  const message = Buffer.alloc(32);
  message[0] = 2; message[1] = action;
  message.writeBigUInt64BE(1n, 2);
  writeInt32(message, Math.round(x), 10); writeInt32(message, Math.round(y), 14);
  message.writeUInt16BE(width, 18); message.writeUInt16BE(height, 20); message.writeUInt16BE(0xffff, 22);
  writeInt32(message, buttons, 24); writeInt32(message, buttons, 28);
  return message;
}

function sendControl(session, message) {
  if (!session.controlSocket || session.controlSocket.destroyed) return;
  session.controlSocket.write(message);
}

function controlTap(session, x, y) {
  const width = session.width, height = session.height;
  sendControl(session, touchMessage(0, x, y, width, height, 1));
  setTimeout(() => sendControl(session, touchMessage(1, x, y, width, height, 0)), 60);
}

function controlSwipe(session, x1, y1, x2, y2, duration = 250) {
  const width = session.width, height = session.height;
  sendControl(session, touchMessage(0, x1, y1, width, height, 1));
  const steps = 12;
  for (let step = 1; step <= steps; step++) {
    setTimeout(() => {
      const ratio = step / steps;
      const x = x1 + (x2 - x1) * ratio, y = y1 + (y2 - y1) * ratio;
      sendControl(session, touchMessage(step === steps ? 1 : 2, x, y, width, height, step === steps ? 0 : 1));
    }, Math.max(1, Math.round(duration * step / steps)));
  }
}

function controlKey(session, keycode) {
  sendControl(session, keyMessage(0, keycode));
  setTimeout(() => sendControl(session, keyMessage(1, keycode)), 40);
}

function controlBack(session) {
  sendControl(session, Buffer.from([4, 1]));
}

async function startScrcpySession(serial) {
  if (!validSerial(serial)) throw new Error('Invalid serial');
  const port = await freePort();
  const scid = (Math.floor(Math.random() * 0x7fffffff) + 1).toString(16).padStart(8, '0');
  const socketName = `scrcpy_${scid}`;
  const dimensions = await screenSize(serial);
  await adb(['-s', serial, 'push', scrcpyJar, '/data/local/tmp/scrcpy-server.jar']);
  await adb(['-s', serial, 'forward', `tcp:${port}`, `localabstract:${socketName}`]);
  const command = `CLASSPATH=/data/local/tmp/scrcpy-server.jar app_process / com.genymobile.scrcpy.Server ${scrcpyVersion}` +
    ` scid=${scid} tunnel_forward=true audio=false control=true cleanup=false raw_stream=true max_size=1280`;
  const child = spawn(adbCommand, ['-s', serial, 'shell', command], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let serverOutput = '';
  child.stderr.on('data', chunk => { serverOutput = (serverOutput + String(chunk)).slice(-4000); });
  child.on('exit', code => { if (code) console.error(`scrcpy-server exited ${code}: ${serverOutput}`); });
  await wait(800);
  let socket, controlSocket;
  try {
    socket = await connectPort(port, 'video');
    controlSocket = await connectPort(port, 'control');
  } catch (error) {
    socket?.destroy(); controlSocket?.destroy(); child.kill();
    await adb(['-s', serial, 'forward', '--remove', `tcp:${port}`]).catch(() => undefined);
    throw error;
  }
  return {
    serial, width: dimensions.width, height: dimensions.height, socket, controlSocket,
    async close() {
      socket.destroy(); controlSocket.destroy();
      child.kill();
      await adb(['-s', serial, 'forward', '--remove', `tcp:${port}`]).catch(() => undefined);
    }
  };
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? '/', `http://${host}:${port}`);
    if (request.method === 'GET' && url.pathname === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(page);
      return;
    }
    if (request.method === 'GET' && url.pathname === '/stream') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(readFileSync(new URL('./stream.html', import.meta.url), 'utf8'));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/grid') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(readFileSync(new URL('./grid.html', import.meta.url), 'utf8'));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/devices') {
      json(response, 200, { devices: await listDevices(url.searchParams.get('refresh') === '1') });
      return;
    }
    const screenshot = /^\/api\/screenshot\/([^/]+)$/.exec(url.pathname);
    if (request.method === 'GET' && screenshot) {
      const serial = decodeURIComponent(screenshot[1]);
      if (!validSerial(serial)) { json(response, 400, { error: 'Invalid serial' }); return; }
      const devices = await listDevices(false);
      if (!devices.some(device => device.serial === serial)) { json(response, 404, { error: 'Device not found' }); return; }
      try {
        const { stdout } = await adb(['-s', serial, 'exec-out', 'screencap', '-p'], { encoding: 'buffer', maxBuffer: 30 * 1024 * 1024 });
        response.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Content-Length': stdout.length });
        response.end(stdout);
      } catch (error) { json(response, 500, { error: `screencap failed: ${error instanceof Error ? error.message : String(error)}` }); }
      return;
    }
    if (request.method === 'POST' && url.pathname === '/api/action') {
      const body = await readJson(request);
      if (!Array.isArray(body.serials) || !body.serials.length || body.serials.length > 64 || body.serials.some(value => !validSerial(value))) {
        json(response, 400, { error: 'serials must be a non-empty array of valid serials' }); return;
      }
      const command = commandFor(body);
      const devices = await listDevices(false);
      const online = new Set(devices.filter(device => device.state === 'device').map(device => device.serial));
      const results = await Promise.all(body.serials.map(async serial => {
        if (!online.has(serial)) return { serial, ok: false, error: 'device offline or not found' };
        try {
          const { stdout, stderr } = await adb(['-s', serial, 'shell', command]);
          return { serial, ok: true, output: (stdout + stderr).slice(0, 4000) };
        } catch (error) { return { serial, ok: false, error: error instanceof Error ? error.message : String(error) }; }
      }));
      json(response, 200, { results });
      return;
    }
    json(response, 404, { error: 'Not found' });
  } catch (error) {
    json(response, 500, { error: error instanceof Error ? error.message : String(error) });
  }
});

const streams = new WebSocketServer({ noServer: true });
server.on('upgrade', (request, socket, head) => {
  const url = new URL(request.url ?? '/', `http://${host}:${port}`);
  if (url.pathname !== '/stream') { socket.destroy(); return; }
  const serial = url.searchParams.get('serial') ?? '';
  if (!validSerial(serial)) { socket.destroy(); return; }
  streams.handleUpgrade(request, socket, head, ws => {
    let session;
    void (async () => {
      try {
        session = await startScrcpySession(serial);
        if (ws.readyState !== 1) { await session.close(); return; }
        ws.send(JSON.stringify({ type: 'meta', serial, width: session.width, height: session.height, codec: 'avc1.42C029' }));
        session.socket.on('data', chunk => { if (ws.readyState === 1) ws.send(chunk, { binary: true }); });
        session.socket.on('end', () => ws.close());
        session.socket.on('error', error => {
          if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'error', message: error.message }));
        });
      } catch (error) {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'error', message: error instanceof Error ? error.message : String(error) }));
          ws.close();
        }
      }
    })();
    ws.on('message', (data, isBinary) => {
      if (isBinary || !session) return;
      try {
        const input = JSON.parse(String(data));
        if (input.type !== 'control') return;
        const action = input.action;
        const number = value => Number.isFinite(Number(value));
        if (action === 'tap' && number(input.x) && number(input.y)) controlTap(session, Number(input.x), Number(input.y));
        else if (action === 'swipe' && [input.x1, input.y1, input.x2, input.y2].every(number)) {
          controlSwipe(session, Number(input.x1), Number(input.y1), Number(input.x2), Number(input.y2), Number(input.duration) || 250);
        } else if (action === 'back') controlBack(session);
        else if (action === 'home') controlKey(session, 3);
        else if (action === 'recents') controlKey(session, 187);
        else if (action === 'text' && typeof input.text === 'string') sendControl(session, textMessage(input.text));
        else if (action === 'key' && Number.isInteger(Number(input.keycode))) controlKey(session, Number(input.keycode));
      } catch (error) {
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'error', message: 'invalid control: ' + error.message }));
      }
    });
    ws.on('close', () => { if (session) void session.close(); });
  });
});

server.listen(port, host, () => console.log(`Phone swarm bridge listening on http://${host}:${port}/`));
