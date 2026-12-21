#!/usr/bin/env node
// Run the MyBrowser manager service inside WSL2 and publish its connection record
// into a Windows-visible directory so DesktopManager can list and control Linux
// mybrowser-custom instances alongside local Windows Chromium instances.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..');
const innerScript = fileURLToPath(import.meta.url);

function option(argv, name) {
  const index = argv.indexOf('--' + name);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error('Missing value for --' + name);
  return value;
}

function fail(message) {
  console.error('wsl-daemon: ' + message);
  process.exit(2);
}

async function runInner() {
  const serviceDir = resolve(option(process.argv, 'service-dir') ?? '/work/mybrowser-runtime/manager');
  const recordDir = resolve(option(process.argv, 'record-dir') ?? '/mnt/c/Users/' + process.env.USER + '/AppData/Local/MyBrowser/wsl');
  const sdkRoot = resolve(option(process.argv, 'sdk-root') ?? '/work/sdk-runtime/typescript-sdk');
  const cli = join(sdkRoot, 'cli.js');
  if (!existsSync(cli)) throw new Error(`Missing compiled SDK CLI: ${cli}`);
  await mkdir(serviceDir, { recursive: true, mode: 0o700 });
  await mkdir(recordDir, { recursive: true, mode: 0o700 });
  const serviceFile = join(serviceDir, 'manager.json');
  const recordFile = join(recordDir, 'manager.json');
  await rm(serviceFile, { force: true });
  const child = spawn(process.execPath, [cli, 'serve'], {
    cwd: sdkRoot,
    env: { ...process.env, MYBROWSER_MANAGER_DIR: serviceDir },
    stdio: 'inherit'
  });
  let copiedToken;
  let exited = false;
  let exitCode = 1;
  child.once('exit', (code, signal) => {
    exited = true;
    exitCode = code ?? (signal ? 1 : 0);
  });
  const removeRecord = async () => {
    if (!copiedToken) return;
    try {
      const current = JSON.parse(await readFile(recordFile, 'utf8'));
      if (current.token === copiedToken) await rm(recordFile, { force: true });
    } catch { /* record already removed or replaced */ }
    copiedToken = undefined;
  };
  const terminate = (signal) => { if (!exited) child.kill(signal); };
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => terminate(signal));

  try {
    for (let attempt = 0; attempt < 300 && !exited; attempt++) {
      if (existsSync(serviceFile)) {
        const record = JSON.parse(await readFile(serviceFile, 'utf8'));
        if (!record || record.pid !== child.pid || !Number.isInteger(record.port) || typeof record.token !== 'string' || !record.token) {
          throw new Error('Invalid WSL manager connection record');
        }
        // Use read/write rather than copyFile: WSL drvfs can reject copyfile(2)
        // across the ext4 -> Windows mount with EPERM even when touch works.
        await writeFile(recordFile, await readFile(serviceFile, 'utf8'), { mode: 0o600 });
        copiedToken = record.token;
        console.log(`MyBrowser WSL2 manager listening on 127.0.0.1:${record.port}; record: ${recordFile}`);
        break;
      }
      await delay(100);
    }
    if (!copiedToken) throw new Error(exited ? 'WSL manager exited before publishing a record' : 'Timed out waiting for WSL manager record');
    while (!exited) await delay(250);
    await removeRecord();
    process.exitCode = exitCode;
  } catch (error) {
    terminate('SIGTERM');
    await removeRecord();
    throw error;
  }
}

function wslPath(distro, winPath) {
  const result = spawnSync('wsl.exe', ['-d', distro, '--exec', 'wslpath', '-a', winPath], { encoding: 'utf8' });
  if (result.status !== 0 || !result.stdout.trim()) throw new Error(`Could not convert Windows path for WSL: ${winPath}`);
  return result.stdout.trim();
}

const dockerProxySocket = '/mnt/wsl/mybrowser-docker-proxy.sock';
const dockerHost = 'unix://' + dockerProxySocket;

function wslRun(distro, user, args, options = {}) {
  return spawnSync('wsl.exe', ['-d', distro, '-u', user, '--exec', ...args], {
    encoding: 'utf8', ...options
  });
}

function dockerProbe(distro, user, node) {
  const probe = "const http=require('http');const r=http.request({socketPath:'/mnt/wsl/mybrowser-docker-proxy.sock',path:'/version',method:'GET'},x=>{x.resume();process.exit(x.statusCode===200?0:1)});r.on('error',()=>process.exit(1));r.end();";
  return wslRun(distro, user, ['env', 'DOCKER_HOST=' + dockerHost, node, '-e', probe], { timeout: 8000 }).status === 0;
}

async function ensureDockerProxy(distro, user, node) {
  if (dockerProbe(distro, user, node)) {
    console.log(`Docker socket proxy available at ${dockerProxySocket}`);
    return undefined;
  }
  const proxyDistro = process.env.MYBROWSER_WSL_DOCKER_DISTRO ?? 'ubuntu-plain';
  const proxyUser = process.env.MYBROWSER_WSL_DOCKER_USER ?? 'root';
  let script;
  try { script = wslPath(proxyDistro, join(repo, 'scripts', 'wsl-docker-proxy.py')); }
  catch (error) {
    console.warn('Docker socket proxy unavailable: ' + (error instanceof Error ? error.message : String(error)));
    return undefined;
  }
  if (wslRun(proxyDistro, proxyUser, ['python3', '--version']).status !== 0) {
    console.warn(`Docker socket proxy unavailable: python3 not found in ${proxyDistro}`);
    return undefined;
  }
  if (wslRun(proxyDistro, proxyUser, ['docker', 'version'], { timeout: 10000 }).status !== 0) {
    console.warn(`Docker socket proxy unavailable: docker is not integrated in ${proxyDistro}`);
    return undefined;
  }
  const proxy = spawn('wsl.exe', ['-d', proxyDistro, '-u', proxyUser, '--exec', 'python3', script], { stdio: 'ignore' });
  proxy.once('error', error => console.warn('Docker socket proxy failed: ' + error.message));
  for (let attempt = 0; attempt < 100; attempt++) {
    if (dockerProbe(distro, user, node)) {
      console.log(`Started Docker socket proxy in ${proxyDistro}`);
      return proxy;
    }
    await delay(100);
  }
  proxy.kill();
  console.warn(`Docker socket proxy did not become ready in ${proxyDistro}`);
  return undefined;
}

function stageRuntime(distro, user, sdkRoot) {
  if (process.env.MYBROWSER_WSL_STAGE_RUNTIME === '0') return;
  const sdkDist = join(repo, 'packages', 'typescript-sdk', 'dist');
  if (!existsSync(join(sdkDist, 'cli.js'))) {
    console.warn('TypeScript SDK dist is missing; WSL manager may not start');
    return;
  }
  const copies = [
    ['mkdir', ['-p', sdkRoot]],
    ['cp', ['-r', wslPath(distro, sdkDist) + '/.', sdkRoot]],
    ['cp', [wslPath(distro, join(repo, 'packages', 'typescript-sdk', 'package.json')), posix.join(sdkRoot, 'package.json')]]
  ];
  const orchestratorDist = join(repo, 'packages', 'orchestrator', 'dist');
  if (existsSync(join(orchestratorDist, 'index.js'))) {
    const target = posix.join(sdkRoot, 'node_modules', '@mybrowser', 'orchestrator');
    copies.push(
      ['mkdir', ['-p', target]],
      ['rm', ['-rf', posix.join(target, 'dist')]],
      ['cp', ['-r', wslPath(distro, orchestratorDist) + '/.', posix.join(target, 'dist')]],
      ['cp', [wslPath(distro, join(repo, 'packages', 'orchestrator', 'package.json')), posix.join(target, 'package.json')]]
    );
  } else {
    console.warn('Orchestrator dist is missing; run npm run orchestrator:build for WSL container support');
  }
  for (const [command, args] of copies) {
    const result = wslRun(distro, user, [command, ...args]);
    if (result.status !== 0) throw new Error(`Could not stage WSL runtime (${command}): ${result.stderr || result.stdout}`);
  }
}

function wslExecutable(distro) {
  const candidates = [
    process.env.MYBROWSER_WSL_NODE,
    '/work/checkout/src/third_party/node/linux/node-linux-x64/bin/node',
    '/usr/bin/node',
    '/usr/local/bin/node'
  ].filter(Boolean);
  for (const candidate of candidates) {
    const probe = spawnSync('wsl.exe', ['-d', distro, '--exec', 'test', '-x', candidate], { encoding: 'utf8' });
    if (probe.status === 0) return candidate;
  }
  const which = spawnSync('wsl.exe', ['-d', distro, '--exec', 'sh', '-c', 'command -v node'], { encoding: 'utf8' });
  if (which.status === 0 && which.stdout.trim()) return which.stdout.trim();
  throw new Error('No Node.js runtime found in the WSL distribution');
}

async function runOuter() {
  const distro = process.env.MYBROWSER_WSL_DISTRO ?? 'MyBrowserBuild';
  const user = process.env.MYBROWSER_WSL_USER ?? 'ubuntu';
  const localRoot = process.env.LOCALAPPDATA ?? join(homedir(), '.local', 'share');
  const managerDirectory = resolve(process.env.MYBROWSER_WSL_MANAGER_DIR ?? join(localRoot, 'MyBrowser', 'wsl'));
  await mkdir(managerDirectory, { recursive: true, mode: 0o700 });
  const recordDir = wslPath(distro, managerDirectory);
  const script = wslPath(distro, innerScript);
  const sdkRoot = process.env.MYBROWSER_WSL_SDK ?? '/work/sdk-runtime/typescript-sdk';
  const serviceDir = process.env.MYBROWSER_WSL_SERVICE_DIR ?? '/work/mybrowser-runtime/manager';
  const node = wslExecutable(distro);
  stageRuntime(distro, process.env.MYBROWSER_WSL_STAGE_USER ?? 'root', sdkRoot);
  const dockerProxy = await ensureDockerProxy(distro, user, node);
  const pathVariables = ['MYBROWSER_BUNDLE_ROOT', 'MYBROWSER_BUNDLE_KEY', 'MYBROWSER_PROFILES_DIR'];
  const environment = ['MYBROWSER_BUNDLE_PURPOSE', 'MYBROWSER_BUNDLE_ROOT', 'MYBROWSER_BUNDLE_KEY', 'MYBROWSER_PROFILES_DIR']
    .filter(name => process.env[name] !== undefined)
    .map(name => {
      const value = process.env[name];
      const looksLikeWindowsPath = /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
      if (pathVariables.includes(name) && looksLikeWindowsPath) return `${name}=${wslPath(distro, value)}`;
      return `${name}=${value}`;
    });
  const serviceEnvironment = [
    ...environment,
    `DOCKER_HOST=${dockerHost}`,
    `MYBROWSER_ORCHESTRATOR_ROOT=${recordDir}/containers`
  ];
  const args = ['-d', distro, '-u', user, '--exec', 'env', ...serviceEnvironment, node, script,
    '--service-dir', serviceDir, '--record-dir', recordDir, '--sdk-root', sdkRoot];
  console.log(`Starting WSL2 manager in ${distro} (${user}); Windows record directory: ${managerDirectory}`);
  const child = spawn('wsl.exe', args, { stdio: 'inherit' });
  child.once('error', error => fail(error.message));
  child.once('exit', code => { dockerProxy?.kill(); process.exitCode = code ?? 1; });
}

if (process.platform === 'win32') {
  runOuter().catch(error => fail(error instanceof Error ? error.message : String(error)));
} else {
  runInner().catch(error => fail(error instanceof Error ? error.message : String(error)));
}
