import { join } from 'node:path';
import {
  configuredBundles, resolveRuntime, type BrowserActInput, type BrowserConfig
} from '../../index.js';
import { createProfile, listProfiles, profileDirectory, readProfile } from '../profiles.js';
import type { ContainerSpec } from '../../node-registry.js';
import {
  replaySkill, sanitizeUrlForSkill, SkillReplayError, type ReplayRequest
} from '../../skill-replay.js';
import {
  HandoffConflictError, HandoffNotFoundError, HandoffValidationError
} from '../handoff.js';
import type { RouteEnv } from './shared.js';

export async function handleInstanceRoutes(env: RouteEnv): Promise<boolean> {
  const {
    request, response, path, address, policy, state, reply, send, body, manager, containers,
    flight, profileRoot, profileIdPattern, applyExternalInput, launchManagedInstance,
    releasePersonaInstance, wsTickets, touchInstance, handoffs, refreshCapabilities
  } = env;

  if (request.method === 'GET' && path === '/v1/instances') {
    const instances = await manager.sample();
    let containerNodes: unknown[] = [];
    try { containerNodes = await containers.list(); } catch { /* Docker is optional */ }
    send(response, 200, { instances, containers: containerNodes });
    return true;
  }
  if (request.method === 'GET' && path === '/v1/binary') {
    const { release, executablePath, ...runtime } = await resolveRuntime(undefined, policy ?? null);
    await release?.();
    send(response, 200, { defaultExecutablePath: executablePath, ...runtime });
    return true;
  }
  if (request.method === 'GET' && path === '/v1/bundles') {
    const catalog = await configuredBundles(policy ?? null);
    const installed = catalog ? await catalog.listDetailed() : [];
    send(response, 200, { bundles: installed.map(({ version, bundle, error }) => ({
      version: bundle?.manifest.version ?? version, provenance: bundle?.manifest.provenance,
      executablePath: bundle?.executablePath, integrity: bundle?.integrity, error
    })) });
    return true;
  }
  if (request.method === 'GET' && path === '/v1/profiles') {
    response.setHeader('Deprecation', 'true');
    response.setHeader('Sunset', 'Fri, 31 Dec 2027 23:59:59 GMT');
    send(response, 200, { profiles: await listProfiles(profileRoot) });
    return true;
  }
  if (request.method === 'POST' && path === '/v1/profiles') {
    response.setHeader('Deprecation', 'true');
    response.setHeader('Sunset', 'Fri, 31 Dec 2027 23:59:59 GMT');
    const input = await body(request);
    if (Object.keys(input).some(key => !['name', 'environment', 'stealth'].includes(key))) throw new Error('Unknown fields');
    const profile = await createProfile(profileRoot, input.name, input.environment, input.stealth);
    send(response, 201, { profile });
    return true;
  }
  const profileLaunch = /^\/v1\/profiles\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/launch$/.exec(path);
  if (profileLaunch && request.method === 'POST') {
    response.setHeader('Deprecation', 'true');
    response.setHeader('Sunset', 'Fri, 31 Dec 2027 23:59:59 GMT');
    const input = await body(request);
    if (Object.keys(input).some(key => key !== 'headless') ||
        (input.headless !== undefined && typeof input.headless !== 'boolean')) throw new Error('Expected headless boolean');
    const record = await readProfile(profileRoot, profileLaunch[1]);
    const profile = record.info;
    const profilePath = join(profileDirectory(profileRoot, profile.id), 'state');
    state.event = { action: 'profile_launch', route: path };
    const instance = await launchManagedInstance({
      headless: input.headless ?? true,
      persistent: true,
      profilePath,
      ...profile.environment,
      ...(record.stealthInput ? { stealth: record.stealthInput } : {})
    }, { route: path, action: 'profile_launch', profilePath, event: state.event });
    if (response.destroyed) {
      await manager.stop(instance.id).catch(() => undefined);
      await releasePersonaInstance(instance.id);
      return true;
    }
    await reply(201, { instance: instance.info() });
    return true;
  }
  if (request.method === 'POST' && path === '/v1/bundles/activate') {
    const input = await body(request);
    if (Object.keys(input).length !== 1 || typeof input.version !== 'string') throw new Error('Expected version');
    const catalog = await configuredBundles(policy ?? null);
    if (!catalog) throw new Error('No trusted signing key configured');
    const selected = await catalog.activate(input.version);
    await refreshCapabilities().catch(() => undefined);
    send(response, 200, { active: selected.manifest.version });
    return true;
  }
  if (request.method === 'POST' && path === '/v1/instances') {
    const input = await body(request);
    if (input.kind === 'linux' || input.kind === 'android') {
      const container = await containers.launch(input as unknown as ContainerSpec);
      send(response, 201, { instance: container, container });
      return true;
    }
    if (input.kind !== undefined && input.kind !== 'chromium') throw new Error('Unsupported node kind');
    if (Object.keys(input).some(key => !['config', 'kind', 'externalTaskId', 'externalNodeId'].includes(key))) throw new Error('Unknown fields');
    state.event = { action: 'browser_launch', route: path };
    applyExternalInput(state.event, input);
    const instance = await launchManagedInstance(input.config as BrowserConfig | undefined, {
      route: path, action: 'browser_launch', event: state.event
    });
    if (response.destroyed) {
      await manager.stop(instance.id).catch(() => undefined);
      await releasePersonaInstance(instance.id);
      return true;
    }
    await reply(201, { instance: instance.info() });
    return true;
  }
  if (request.method === 'GET' && path === '/v1/handoffs') {
    await reply(200, { handoffs: handoffs.listPending() });
    return true;
  }
  const handoffPath = /^\/v1\/instances\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/handoff(?:\/(hoff_[0-9a-f]{16})\/resolve)?$/.exec(path);
  if (handoffPath) {
    const instanceId = handoffPath[1];
    const handoffId = handoffPath[2];
    try {
      if (!handoffId && request.method === 'POST') {
        if (!manager.get(instanceId)) { await reply(404, { error: 'Instance not found' }); return true; }
        const input = await body(request);
        if (Object.keys(input).some(key => !['reason', 'timeoutMs', 'externalTaskId', 'externalNodeId'].includes(key))) {
          throw new HandoffValidationError('Unknown handoff fields');
        }
        if (typeof input.reason !== 'string') throw new HandoffValidationError('reason is required');
        const handoff = handoffs.request(instanceId, {
          reason: input.reason,
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs as number } : {}),
          ...(typeof input.externalTaskId === 'string' ? { externalTaskId: input.externalTaskId } : {}),
          ...(typeof input.externalNodeId === 'string' ? { externalNodeId: input.externalNodeId } : {})
        });
        await reply(201, handoff);
        return true;
      }
      if (!handoffId && request.method === 'GET') {
        await reply(200, { handoff: handoffs.get(instanceId) });
        return true;
      }
      if (handoffId && request.method === 'POST') {
        const input = await body(request);
        if (Object.keys(input).some(key => !['decision', 'note'].includes(key)) ||
            (input.decision !== 'resume' && input.decision !== 'abort') ||
            (input.note !== undefined && typeof input.note !== 'string')) {
          throw new HandoffValidationError('Expected decision resume|abort and optional note');
        }
        const resolved = handoffs.resolve(instanceId, handoffId, input.decision, input.note as string | undefined);
        await reply(200, resolved);
        return true;
      }
      await reply(405, { error: 'Method not allowed for handoff route' });
      return true;
    } catch (error) {
      if (error instanceof HandoffConflictError) { await reply(409, { error: error.message }); return true; }
      if (error instanceof HandoffNotFoundError) { await reply(404, { error: error.message }); return true; }
      if (error instanceof HandoffValidationError) { await reply(400, { error: error.message }); return true; }
      throw error;
    }
  }
  const replayPath = /^\/v1\/instances\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/replay$/.exec(path);
  if (replayPath && request.method === 'POST') {
    if (!manager.get(replayPath[1])) { await reply(404, { error: 'Instance not found' }); return true; }
    const input = await body(request, 256 * 1024) as unknown as ReplayRequest;
    state.event = { action: 'skill_replay', route: path, instanceId: replayPath[1] };
    applyExternalInput(state.event, input as unknown as Record<string, unknown>);
    try {
      const result = await replaySkill(env, manager.get(replayPath[1])!, input);
      if (state.event) state.event.result = {
        name: input.skill?.name, ok: result.ok, status: result.status,
        completedSteps: result.completedSteps,
        ...(result.ok ? {} : { failedAtStep: result.failedAtStep })
      };
      await reply(200, result);
    } catch (error) {
      if (error instanceof SkillReplayError) {
        if (state.event) state.event.result = {
          name: input.skill?.name, ...error.body
        };
        await reply(error.statusCode, error.body);
        return true;
      }
      throw error;
    }
    return true;
  }
  const cdpEndpointPath = /^\/v1\/instances\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/cdp-endpoint$/.exec(path);
  if (cdpEndpointPath && request.method === 'POST') {
    const instance = manager.get(cdpEndpointPath[1]);
    if (!instance) { await reply(404, { error: 'Instance not found' }); return true; }
    if (!instance.cdpEndpoint()) { await reply(501, { error: 'CDP endpoint is unavailable for this instance' }); return true; }
    const pendingHandoff = handoffs.pendingFor(instance.id);
    if (pendingHandoff) {
      await reply(423, { error: 'HUMAN_HANDOFF_ACTIVE', handoffId: pendingHandoff.handoffId,
        reason: pendingHandoff.reason, expiresAt: pendingHandoff.expiresAt });
      return true;
    }
    touchInstance(instance.id);
    const issued = wsTickets.issue();
    const host = String(request.headers.host ?? `127.0.0.1:${address.port}`);
    state.event = { action: 'browser_cdp_endpoint', route: path, instanceId: instance.id };
    await reply(200, {
      wsEndpoint: `ws://${host}/v1/instances/${instance.id}/cdp?ticket=${issued.ticket}`,
      expiresInMs: 10_000
    });
    return true;
  }
  const nonUuidInstance = /^\/v1\/instances\/([a-f0-9]{64})$/.exec(path);
  if (nonUuidInstance && request.method === 'DELETE' && !profileIdPattern.test(nonUuidInstance[1])) {
    await containers.delete(nonUuidInstance[1]);
    send(response, 200, { stopped: true });
    return true;
  }
  const tabsBase = /^\/v1\/instances\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/tabs$/.exec(path);
  if (tabsBase) {
    const instance = manager.get(tabsBase[1]);
    if (!instance) { await reply(404, { error: 'Instance not found' }); return true; }
    touchInstance(instance.id);
    if (request.method === 'GET') {
      await reply(200, { tabs: await instance.tabs() });
      return true;
    }
    if (request.method === 'POST') {
      const input = await body(request);
      if (Object.keys(input).some(key => key !== 'url') ||
          (input.url !== undefined && typeof input.url !== 'string')) throw new Error('Expected optional url string');
      state.event = { action: 'browser_tab_create', route: path, instanceId: instance.id };
      const tab = await instance.createTab(typeof input.url === 'string' ? input.url : undefined);
      await reply(201, { tab, tabs: await instance.tabs() });
      return true;
    }
  }
  const tabItem = /^\/v1\/instances\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/tabs\/([A-Za-z0-9_-]{1,64})(\/activate)?$/.exec(path);
  if (tabItem) {
    const instance = manager.get(tabItem[1]);
    if (!instance) { await reply(404, { error: 'Instance not found' }); return true; }
    touchInstance(instance.id);
    if (tabItem[3] === '/activate' && request.method === 'POST') {
      state.event = { action: 'browser_tab_activate', route: path, instanceId: instance.id };
      const tab = await instance.activateTab(tabItem[2]);
      await reply(200, { tab, tabs: await instance.tabs() });
      return true;
    }
    if (!tabItem[3] && request.method === 'DELETE') {
      state.event = { action: 'browser_tab_close', route: path, instanceId: instance.id };
      const result = await instance.closeTab(tabItem[2]);
      await reply(200, { closed: tabItem[2], reset: result.reset, tabs: await instance.tabs() });
      return true;
    }
  }
  const navPath = /^\/v1\/instances\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/nav$/.exec(path);
  if (navPath && request.method === 'POST') {
    const instance = manager.get(navPath[1]);
    if (!instance) { await reply(404, { error: 'Instance not found' }); return true; }
    const input = await body(request);
    if (Object.keys(input).length !== 1 ||
        !['back', 'forward', 'reload'].includes(String(input.action))) throw new Error('Expected nav action back|forward|reload');
    touchInstance(instance.id);
    state.event = { action: 'browser_nav', route: path, instanceId: instance.id };
    await reply(200, await instance.navigateAction(input.action as 'back' | 'forward' | 'reload'));
    return true;
  }
  const match = /^\/v1\/instances\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})(\/(navigate|environment|stealth|challenge(?:\/solve)?|observe|act|page\/read|page\/extract-table|page\/capture))?$/.exec(path);
  if (!match) return false;
  const operation = match[3] ?? (request.method === 'DELETE' ? 'stop' : '');
  if (match[3]) touchInstance(match[1]);
  const personaId = env.instancePersonaIds.get(match[1]);
  if (['navigate', 'act', 'observe', 'stop', 'page/read', 'page/extract-table', 'page/capture'].includes(operation)) {
    const prefix = personaId && operation !== 'navigate' ? 'persona_' : 'browser_';
    const pageAction = operation.startsWith('page/') ? operation.replace('/', '_') : prefix + operation;
    state.event = { action: pageAction, route: path, personaId, instanceId: match[1] };
  }
  if ((operation === 'navigate' || operation === 'act') && handoffs.isPending(match[1])) {
    const pending = handoffs.pendingFor(match[1])!;
    await reply(423, { error: 'HUMAN_HANDOFF_ACTIVE', handoffId: pending.handoffId,
      reason: pending.reason, expiresAt: pending.expiresAt });
    return true;
  }
  if (!match[2] && request.method === 'DELETE') {
    const stopped = await manager.stop(match[1]);
    await releasePersonaInstance(match[1]);
    await reply(stopped ? 200 : 404, { stopped });
    return true;
  }
  const instance = manager.get(match[1]);
  if (match[3] === 'environment' && request.method === 'GET') {
    if (!instance) { send(response, 404, { error: 'Instance not found' }); return true; }
    send(response, 200, await instance.environmentReport());
    return true;
  }
  if (match[3] === 'stealth' && request.method === 'GET') {
    if (!instance) { send(response, 404, { error: 'Instance not found' }); return true; }
    send(response, 200, await instance.stealthReport());
    return true;
  }
  if (match[3] === 'challenge' && request.method === 'GET') {
    if (!instance) { send(response, 404, { error: 'Instance not found' }); return true; }
    send(response, 200, { challenge: await instance.detectChallenge() });
    return true;
  }
  if (match[3] === 'challenge/solve' && request.method === 'POST') {
    if (!instance) { send(response, 404, { error: 'Instance not found' }); return true; }
    send(response, 200, await instance.solveChallenge());
    return true;
  }
  if (match[3] === 'observe' && request.method === 'GET') {
    if (!instance) { await reply(404, { error: 'Instance not found' }); return true; }
    const observed = await instance.distilledState({ includeScreenshot: true });
    if (state.event) state.event.result = {
      nodes: observed.nodes.length, links: observed.links.length, characters: observed.bodyText.length
    };
    await reply(200, observed);
    return true;
  }
  if (match[3] === 'page/read' && request.method === 'POST') {
    if (!instance) { await reply(404, { error: 'Instance not found' }); return true; }
    const input = await body(request);
    const result = await instance.pageRead(input as Parameters<import('../../index.js').BrowserInstance['pageRead']>[0]);
    if (state.event) state.event.result = {
      title: result.title, textLength: result.textLength, truncated: result.truncated,
      redactedCount: result.redactedCount ?? 0
    };
    await reply(200, result);
    return true;
  }
  if (match[3] === 'page/extract-table' && request.method === 'POST') {
    if (!instance) { await reply(404, { error: 'Instance not found' }); return true; }
    const input = await body(request);
    const result = await instance.pageExtractTable(input as Parameters<import('../../index.js').BrowserInstance['pageExtractTable']>[0]);
    if (state.event) state.event.result = {
      tables: result.tables.length, rows: result.tables.reduce((sum, table) => sum + table.rowCount, 0)
    };
    await reply(200, result);
    return true;
  }
  if (match[3] === 'page/capture' && request.method === 'POST') {
    if (!instance) { await reply(404, { error: 'Instance not found' }); return true; }
    const input = await body(request);
    applyExternalInput(state.event, input);
    const result = await instance.pageCapture(input as Parameters<import('../../index.js').BrowserInstance['pageCapture']>[0]);
    if (state.event) {
      state.event.result = {
        snapshotId: result.snapshotId, title: result.title, contentHash: result.contentHash, capturedAt: result.capturedAt,
        redactedCount: result.redactedCount ?? 0
      };
      state.event.screenshot = result.screenshot;
      if (result.externalTaskId) state.event.externalTaskId = result.externalTaskId;
      if (result.externalNodeId) state.event.externalNodeId = result.externalNodeId;
    }
    await reply(200, result);
    return true;
  }
  if (match[3] === 'act' && request.method === 'POST') {
    if (!instance) { await reply(404, { error: 'Instance not found' }); return true; }
    const input = await body(request);
    if (!['click', 'type', 'scroll', 'key'].includes(String(input.action))) throw new Error('Unsupported browser action');
    applyExternalInput(state.event, input);
    if (state.event) state.event.input = await instance.auditAction(input as unknown as BrowserActInput);
    const handoffReason = await instance.handoffRequiredFor(input as unknown as BrowserActInput);
    if (handoffReason) {
      const handoff = handoffs.request(instance.id, {
        reason: handoffReason,
        ...(state.event?.externalTaskId ? { externalTaskId: state.event.externalTaskId } : {}),
        ...(state.event?.externalNodeId ? { externalNodeId: state.event.externalNodeId } : {})
      });
      await reply(423, { error: 'HUMAN_HANDOFF_ACTIVE', handoffId: handoff.handoffId,
        reason: handoff.reason, expiresAt: handoff.expiresAt });
      return true;
    }
    const result = await instance.act(input as unknown as BrowserActInput);
    if (state.event && (input.action === 'scroll' || input.action === 'click')) {
      state.event.screenshot = await instance.keyframe().catch(() => undefined);
    }
    await reply(200, result);
    return true;
  }
  if (match[3] === 'navigate' && request.method === 'POST') {
    if (!instance) { await reply(404, { error: 'Instance not found' }); return true; }
    const input = await body(request);
    const keys = Object.keys(input).filter(key => !['externalTaskId', 'externalNodeId'].includes(key));
    if (keys.length !== 1 || typeof input.url !== 'string') throw new Error('Expected URL');
    applyExternalInput(state.event, input);
    if (state.event) state.event.target = sanitizeUrlForSkill(input.url);
    const result = await instance.goto(input.url);
    if (state.event) state.event.screenshot = await instance.keyframe().catch(() => undefined);
    await reply(200, result);
    return true;
  }
  return false;
}
