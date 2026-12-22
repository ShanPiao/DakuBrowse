import { createServer, type IncomingMessage } from 'node:http';
import { EventEmitter } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readFileSync, rmSync } from 'node:fs';
import {
  BrowserLimitError, BrowserProfileInUseError, BrowserCapacityError, configuredBundles, resolveRuntime,
  NavigationError, PolicyBlockedError,
  PersonaLeaseError, PersonaValidationError, type BrowserActInput, type BrowserConfig,
  type BrowserInstance, type PersonaCreateInput
} from './index.js';
import type { FlightEvent } from './flight-recorder.js';
import { acquireManagerLock } from './manager-lock.js';
import { bundlePolicy } from './bundle-policy.js';
import { lookupGeoIp } from './geoip.js';
import { type ContainerSpec } from './node-registry.js';
import { readAddress, serviceDirectory, serviceFile, type ServiceAddress } from './manager-client.js';
import { WebSocketServer, WebSocket } from 'ws';
import { createServiceContext, parseIdleTtl } from './service/context.js';
import { reconcileOnStartup } from './service/reconciler.js';
import {
  sendJson as send, sendPng, readJsonBody as body, consumeStreamAuth, isStreamPath,
  loopbackHostPattern, optionalExternalId, applyExternalInput
} from './service/http-utils.js';
import { preparePersonaNetns, runNetnsHelper, destroyNetns } from './service/netns.js';
import {
  configureProfileRoot, prepareProfileRoot, profileDirectory, readProfile, createProfile,
  listProfiles, profileIdPattern
} from './service/profiles.js';
import { streamScreencast } from './service/streams/screencast.js';
import { streamPty } from './service/streams/pty.js';
import { streamCdp } from './service/streams/cdp.js';
import type { RouteEnv, RouteState } from './service/routes/shared.js';
import { handleSystemRoutes } from './service/routes/system.js';
import { handlePersonaRoutes } from './service/routes/personas.js';
import { handleContainerRoutes } from './service/routes/containers.js';
import { handleInstanceRoutes } from './service/routes/instances.js';
export { serviceRequest, serviceDirectory, serviceFile, type ServiceAddress } from './manager-client.js';

async function publish(address: ServiceAddress): Promise<void> {
  // The OS lease serializes startup, including stale-record takeover after a crash.
  let previous: ServiceAddress | undefined;
  try { previous = await readAddress(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (previous) {
    let alive = true;
    try { process.kill(previous.pid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') alive = false; }
    if (alive) throw new Error('Manager record belongs to a live or inaccessible process');
  }
  const temp = join(serviceDirectory, `manager-${randomUUID()}.tmp`);
  try {
    await writeFile(temp, JSON.stringify(address), { mode: 0o600, flag: 'wx' });
    await rename(temp, serviceFile);
  } finally { await rm(temp, { force: true }); }
}

export async function serve(automatic = false): Promise<void> {
  const policy = (await bundlePolicy())?.digest;
  await mkdir(serviceDirectory, { recursive: true, mode: 0o700 });
  if (!(await lstat(serviceDirectory)).isDirectory()) throw new Error('Unsafe manager directory');
  const profileRoot = await prepareProfileRoot(configureProfileRoot());
  const unlock = await acquireManagerLock('service:' + await realpath(serviceDirectory), 'Browser manager is already running');
  const context = await createServiceContext({ serviceDirectory, profileRoot, policy });
  await reconcileOnStartup(serviceDirectory, context.flight);
  const {
    manager, activity, containers, flight, personas, checkpoints, handoffs, personaInstanceIds, instancePersonaIds, instanceNetns,
    runtimeState, managerEvents, wsTickets, idleTtlMs, nodeMetrics, refreshCapabilities, assertCapacity, capacityErrorBody,
    touchInstance, releasePersonaInstance, launchManagedInstance
  } = context;
  void containers.initialize()
    .then(() => context.refreshCapabilities())
    .catch(() => { /* optional Docker backend */ });
  const configuredToken = process.env.MYBROWSER_MANAGER_TOKEN;
  const token = configuredToken && /^[0-9a-f]{64}$/.test(configuredToken)
    ? configuredToken : randomBytes(32).toString('hex');
  const allowedOrigins = new Set((process.env.MYBROWSER_ALLOWED_ORIGINS ?? '')
    .split(',').map(value => value.trim()).filter(Boolean));
  const streams = { active: 0, cleanups: new Set<() => void>() };
  let lastRequest = Date.now();
  let activeRequests = 0;
  let closing = false;
  let timer: NodeJS.Timeout | undefined;
  let reaperTimer: NodeJS.Timeout | undefined;
  let reaping = false;
  const reapIdle = async () => {
    for (const id of activity.idleIds()) {
      if (closing) return;
      const personaId = instancePersonaIds.get(id);
      const last = activity.last(id);
      const idleForMs = last === undefined ? idleTtlMs : Math.max(0, Date.now() - last);
      const stopped = await manager.stop(id).catch(() => false);
      if (stopped) {
        await releasePersonaInstance(id);
        const recorded: FlightEvent = {
          action: 'instance_reaped', route: '/internal/idle-reaper', instanceId: id, personaId, status: 200,
          result: { reason: 'idle', idleTtlMs, idleForMs }
        };
        await flight.record(recorded);
        managerEvents.emit('event', {
          type: 'flight', at: new Date().toISOString(), action: recorded.action, route: recorded.route,
          instanceId: id, personaId, status: 200, result: recorded.result
        });
      } else {
        activity.forget(id);
      }
    }
  };
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (request, response) => {
    const address = server.address();
    if (closing || !address || typeof address === 'string') { send(response, 503, { error: 'Service unavailable' }); return; }
    const requestUrl = new URL(request.url ?? '/', 'http://localhost');
    const path = requestUrl.pathname;
    const origin = request.headers.origin;
    const corsAllowed = origin !== undefined && allowedOrigins.has(origin);
    if (corsAllowed) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Vary', 'Origin');
      response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-MyBrowser-Bundle-Policy, X-MyBrowser-Task-Id, X-MyBrowser-Node-Id');
      response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    }
    if (request.method === 'OPTIONS') {
      if (!corsAllowed) { send(response, 403, { error: 'Forbidden' }); return; }
      response.writeHead(204); response.end(); return;
    }
    const streamHandshake = isStreamPath(path);
    const streamAuthStatus = streamHandshake
      ? consumeStreamAuth(request, address.port, allowedOrigins, wsTickets)
      : null;
    if (streamHandshake
      ? streamAuthStatus !== null
      : !loopbackHostPattern.test(String(request.headers.host ?? '')) ||
        request.headers.authorization !== `Bearer ${token}` ||
        (origin !== undefined && !allowedOrigins.has(origin))) {
      send(response, streamAuthStatus ?? 403, { error: streamAuthStatus === 401 ? 'Unauthorized' : 'Forbidden' }); return;
    }
    const externalContext: Pick<FlightEvent, 'externalTaskId' | 'externalNodeId'> = {
      ...(optionalExternalId(request.headers['x-mybrowser-task-id'])
        ? { externalTaskId: optionalExternalId(request.headers['x-mybrowser-task-id']) } : {}),
      ...(optionalExternalId(request.headers['x-mybrowser-node-id'])
        ? { externalNodeId: optionalExternalId(request.headers['x-mybrowser-node-id']) } : {})
    };
    const requested = request.headers['x-mybrowser-bundle-policy'];
    if (requested !== undefined && requested !== policy) {
      send(response, 409, { error: 'Manager bundle policy mismatch' }); return;
    }
    lastRequest = Date.now();
    activeRequests++;
    // Only allowlisted metadata goes to disk, including on failed requests.
    const routeState: RouteState = {};
    const reply = async (status: number, value: unknown) => {
      if (routeState.event) {
        const current = routeState.event;
        routeState.event = undefined;
        const recorded = { ...current, ...externalContext, status: response.destroyed ? 499 : status };
        await flight.record(recorded);
        managerEvents.emit('event', {
          type: 'flight', at: new Date().toISOString(), action: recorded.action, route: recorded.route,
          instanceId: recorded.instanceId, personaId: recorded.personaId, target: recorded.target,
          status: recorded.status, externalTaskId: recorded.externalTaskId, externalNodeId: recorded.externalNodeId
        });
      }
      send(response, status, value);
    };
    const routeEnv: RouteEnv = {
      request, response, path, requestUrl, address, policy, externalContext, state: routeState, reply,
      send, sendPng, body, manager, activity, containers, flight, personas, checkpoints, handoffs,
      personaInstanceIds, instancePersonaIds, instanceNetns, runtimeState, managerEvents, wsTickets,
      nodeMetrics, refreshCapabilities, assertCapacity, capacityErrorBody, touchInstance, releasePersonaInstance,
      launchManagedInstance, profileRoot, profileIdPattern, preparePersonaNetns, destroyNetns, lookupGeoIp,
      applyExternalInput, streams, automatic, activeRequests: () => activeRequests, stop,
      bodyDefaultMaxBytes: 65_536
    };
    try {
      if (await handleSystemRoutes(routeEnv)) return;
      if (await handlePersonaRoutes(routeEnv)) return;
      if (await handleContainerRoutes(routeEnv)) return;
      if (await handleInstanceRoutes(routeEnv)) return;
      await reply(404, { error: 'Not found' });
    } catch (error) {
      if (response.headersSent || response.destroyed) {
        if (routeState.event) await flight.record({ ...routeState.event, ...externalContext, status: 499 });
        return;
      }
      if (error instanceof BrowserCapacityError) {
        response.setHeader('Retry-After', String(error.retryAfterSeconds));
        await reply(429, capacityErrorBody(error));
      } else if (error instanceof BrowserLimitError) {
        const snapshot = await context.capacitySnapshot();
        const capacity = new BrowserCapacityError('slots', snapshot);
        response.setHeader('Retry-After', String(capacity.retryAfterSeconds));
        await reply(429, capacityErrorBody(capacity));
      }
      else if (error instanceof NavigationError) await reply(error.statusCode, {
        error: error.message, code: error.code
      });
      else if (error instanceof PolicyBlockedError) await reply(403, {
        error: 'POLICY_BLOCKED', rule: error.rule, target: error.target
      });
      else if (error instanceof PersonaValidationError) await reply(422, { error: error.message, report: error.report });
      else if (error instanceof PersonaLeaseError) await reply(409, { error: error.message });
      else if (error instanceof BrowserProfileInUseError) await reply(409, { error: error.message });
      else if (error instanceof Error && error.name === 'AndroidBinderError') await reply(409, { error: error.message });
      else {
        if (process.env.MYBROWSER_DEBUG_ERRORS === '1') console.error('[mybrowser-manager]', error);
        await reply(400, { error: 'Invalid request or browser operation failed' });
      }
    } finally { lastRequest = Date.now(); activeRequests--; }
  });
  server.on('upgrade', (request, socket, head) => {
    const address = server.address();
    if (closing || !address || typeof address === 'string') { socket.destroy(); return; }
    const status = consumeStreamAuth(request, address.port, allowedOrigins, wsTickets);
    if (status !== null) {
      socket.write(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Forbidden'}\r\nConnection: close\r\n\r\n`);
      socket.destroy(); return;
    }
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    const screencast = /^\/v1\/instances\/([A-Za-z0-9-]+)\/screencast$/.exec(path);
    if (screencast) {
      wss.handleUpgrade(request, socket, head, ws => { void streamScreencast(manager, activity, ws, screencast[1]); });
      return;
    }
    const cdp = /^\/v1\/instances\/([A-Za-z0-9-]+)\/cdp$/.exec(path);
    if (cdp) {
      wss.handleUpgrade(request, socket, head, ws => { void streamCdp(manager, activity, ws, cdp[1]); });
      return;
    }
    const pty = /^\/v1\/containers\/([A-Za-z0-9][A-Za-z0-9_.-]{0,127})\/pty$/.exec(path);
    if (pty) {
      wss.handleUpgrade(request, socket, head, ws => { void streamPty(ws, pty[1]); });
      return;
    }
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });

  const removeRecord = () => {
    try {
      const current = JSON.parse(readFileSync(serviceFile, 'utf8')) as ServiceAddress;
      if (current.pid === process.pid && current.token === token) rmSync(serviceFile, { force: true });
    } catch { /* Never delete a record we cannot identify as ours. */ }
  };
  async function stop(): Promise<void> {
    if (closing) return;
    closing = true;
    clearInterval(timer);
    clearInterval(reaperTimer);
    handoffs.shutdown();
    for (const cleanup of [...streams.cleanups]) cleanup();
    for (const client of wss.clients) client.close(1001, 'Service shutting down');
    wss.close();
    server.close();
    try { await containers.close(); } catch { /* optional Docker backend */ }
    try { await manager.close(); }
    catch { process.exitCode = 1; }
    finally {
      for (const netns of instanceNetns.values()) await runNetnsHelper(['destroy', '--id', netns.replace(/^mb-p-/, '')]).catch(() => undefined);
      instanceNetns.clear();
      for (const id of [...personaInstanceIds.keys()]) await personas.releaseLease(id).catch(() => undefined);
      personas.close();
      await runtimeState.reset().catch(() => undefined);
      removeRecord();
      process.removeListener('exit', removeRecord);
      await unlock();
    }
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Could not bind local service');
    await publish({ port: address.port, token, pid: process.pid, bundlePolicy: policy });
    process.once('exit', removeRecord);
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    if (idleTtlMs > 0) reaperTimer = setInterval(() => {
      if (reaping || closing) return;
      reaping = true;
      void reapIdle().finally(() => { reaping = false; });
    }, Math.max(100, Math.min(30_000, Math.floor(idleTtlMs / 4))));
    if (automatic) timer = setInterval(() => { if (!activeRequests && streams.active === 0 && manager.idle && containers.idle && Date.now() - lastRequest >= 15_000) void stop(); }, 1000);
    console.log(`MyBrowser manager listening on 127.0.0.1:${address.port}`);
  } catch (error) {
    server.close();
    await unlock();
    throw error;
  }
}
