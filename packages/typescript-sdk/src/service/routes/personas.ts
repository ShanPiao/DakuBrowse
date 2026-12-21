import { BrowserCapacityError, PersonaCheckpointError, type PersonaCreateInput } from '../../index.js';
import { PersonaValidationError } from '../../index.js';
import type { RouteEnv } from './shared.js';

export async function handlePersonaRoutes(env: RouteEnv): Promise<boolean> {
  const {
    request, response, path, state, reply, body, personas, checkpoints, personaInstanceIds,
    preparePersonaNetns, destroyNetns, lookupGeoIp, launchManagedInstance,
    capacityErrorBody, applyExternalInput
  } = env;

  if (request.method === 'GET' && path === '/v1/personas') {
    state.event = { action: 'persona_list', route: path };
    const list = await personas.list();
    if (state.event) state.event.result = { count: list.length };
    await reply(200, { personas: list });
    return true;
  }
  if (request.method === 'POST' && path === '/v1/personas') {
    state.event = { action: 'persona_create', route: path };
    const input = await body(request);
    const record = await personas.create(input as unknown as PersonaCreateInput);
    if (state.event) state.event.personaId = record.id;
    await reply(201, { persona: await personas.getPublic(record.id) });
    return true;
  }
  const checkpointPath = /^\/v1\/personas\/([A-Za-z0-9][A-Za-z0-9_.-]{0,79})\/checkpoints(?:\/(ckpt_[0-9a-f]{16})(?:\/(restore|clone))?)?$/.exec(path);
  if (checkpointPath) {
    const personaId = checkpointPath[1];
    const ckptId = checkpointPath[2];
    const action = checkpointPath[3];
    state.event = {
      action: 'persona_checkpoint_' + (action ?? (!ckptId ? (request.method === 'GET' ? 'list' : 'create') : 'delete')),
      route: path,
      personaId
    };
    try {
      if (!ckptId && request.method === 'POST') {
        const input = await body(request);
        if (Object.keys(input).some(key => !['label'].includes(key)) ||
            (input.label !== undefined && typeof input.label !== 'string')) {
          throw new PersonaCheckpointError('Expected an optional string label');
        }
        const checkpoint = await checkpoints.create(personaId, input.label as string | undefined);
        if (state.event) state.event.result = { ckptId: checkpoint.ckptId, sha256: checkpoint.sha256, sizeBytes: checkpoint.sizeBytes };
        await reply(201, { checkpoint });
        return true;
      }
      if (!ckptId && request.method === 'GET') {
        const list = await checkpoints.list(personaId);
        if (state.event) state.event.result = { count: list.length };
        await reply(200, { checkpoints: list });
        return true;
      }
      if (ckptId && !action && request.method === 'DELETE') {
        await checkpoints.remove(personaId, ckptId);
        if (state.event) state.event.result = { ckptId };
        await reply(200, { deleted: true });
        return true;
      }
      if (ckptId && action === 'restore' && request.method === 'POST') {
        const checkpoint = await checkpoints.restore(personaId, ckptId);
        if (state.event) state.event.result = { ckptId, restored: true, sha256: checkpoint.sha256 };
        await reply(200, { checkpoint, restored: true });
        return true;
      }
      if (ckptId && action === 'clone' && request.method === 'POST') {
        const input = await body(request);
        if (Object.keys(input).some(key => !['label', 'preserveFingerprint'].includes(key)) ||
            (input.label !== undefined && typeof input.label !== 'string') ||
            (input.preserveFingerprint !== undefined && typeof input.preserveFingerprint !== 'boolean')) {
          throw new PersonaCheckpointError('Expected optional label and preserveFingerprint booleans');
        }
        const clone = await checkpoints.clone(personaId, ckptId, {
          ...(input.label !== undefined ? { label: input.label as string } : {}),
          ...(input.preserveFingerprint !== undefined ? { preserveFingerprint: input.preserveFingerprint as boolean } : {})
        });
        if (state.event) state.event.result = { ckptId, clonePersonaId: clone.id };
        await reply(201, { persona: await personas.getPublic(clone.id) });
        return true;
      }
      await reply(405, { error: 'Method not allowed for checkpoint route' });
      return true;
    } catch (error) {
      if (error instanceof PersonaCheckpointError) {
        await reply(error.statusCode, { error: error.message });
        return true;
      }
      throw error;
    }
  }
  const personaPath = /^\/v1\/personas\/([A-Za-z0-9][A-Za-z0-9_.-]{0,79})(\/(validate|launch|audit))?$/.exec(path);
  if (!personaPath) return false;
  const id = personaPath[1];
  const action = personaPath[3];
  state.event = {
    action: 'persona_' + (action ?? (request.method === 'DELETE' ? 'delete' : 'get')),
    route: path,
    personaId: id,
    instanceId: personaInstanceIds.get(id)
  };
  if (!action && request.method === 'GET') {
    await reply(200, { persona: await personas.getPublic(id) });
    return true;
  }
  if (!action && request.method === 'DELETE') {
    await personas.delete(id);
    await reply(200, { deleted: true });
    return true;
  }
  if (action === 'validate' && request.method === 'POST') {
    const report = await personas.validate(id);
    if (state.event) state.event.result = { ok: report.ok };
    await reply(200, { report });
    return true;
  }
  if (action === 'audit' && request.method === 'POST') {
    const report = await personas.audit(id);
    if (state.event) state.event.result = { ok: report.ok };
    await reply(200, { report });
    return true;
  }
  if (action === 'launch' && request.method === 'POST') {
    const input = await body(request);
    if (Object.keys(input).some(key => !['headless', 'geoip', 'externalTaskId', 'externalNodeId'].includes(key)) ||
        (input.headless !== undefined && typeof input.headless !== 'boolean') ||
        (input.geoip !== undefined && typeof input.geoip !== 'boolean')) {
      throw new Error('Expected headless and optional geoip booleans');
    }
    applyExternalInput(state.event, input);
    let record = await personas.get(id);
    let netnsName: string | undefined;
    if (record.egress.mode === 'netns-tun') {
      try { netnsName = await preparePersonaNetns(record); }
      catch (error) {
        await reply(422, { error: error instanceof Error ? error.message : 'netns-tun setup failed' });
        return true;
      }
    }
    const cleanupNetns = async () => {
      if (netnsName) await destroyNetns(netnsName);
      netnsName = undefined;
    };
    let geo: Awaited<ReturnType<typeof lookupGeoIp>> | undefined;
    let leased = false;
    try {
      if (input.geoip === true) {
        geo = await lookupGeoIp({
          ...(record.egress.mode === 'proxy' ? { proxy: record.egress.endpoint } : {}),
          ...(netnsName ? { netns: netnsName } : {}),
          ...(process.env.MYBROWSER_GEOIP_URL ? { endpoint: process.env.MYBROWSER_GEOIP_URL } : {})
        });
        record = await personas.updateGeo(id, {
          timezone: geo.timezone, locale: geo.locale, acceptLanguage: geo.locale, country: geo.country
        });
      }
      const report = await personas.validate(id);
      if (!report.ok) {
        await cleanupNetns();
        await reply(422, { error: 'Persona validation failed', report });
        return true;
      }
      await personas.acquireLease(id);
      leased = true;
      let instance;
      try {
        instance = await launchManagedInstance({
          headless: input.headless ?? true,
          persistent: true,
          profilePath: record.profileDir,
          locale: record.locale,
          timezoneId: record.timezone,
          ...(record.egress.mode === 'proxy' ? { proxy: { server: record.egress.endpoint! } } : {}),
          ...(netnsName ? { networkNamespace: netnsName } : {}),
          ...(record.policy ? { policy: record.policy } : {}),
          stealth: {
            mode: 'cloak', seed: record.fingerprintSeed ?? record.profileSecret,
            canvas: { mode: 'noise', amplitude: 1 },
            audio: { mode: 'noise', amplitude: 0.001 },
            ...(record.userAgent ? { userAgent: record.userAgent } : {})
          }
        }, { route: path, action: 'persona_launch', personaId: id, netnsName, event: state.event });
      } catch (error) {
        await cleanupNetns();
        if (leased) await personas.releaseLease(id).catch(() => undefined);
        leased = false;
        throw error;
      }
      if (state.event) {
        state.event.result = geo
          ? { geo: { country: geo.country, city: geo.city, timezone: geo.timezone, locale: geo.locale } }
          : state.event.result;
      }
      const info = instance.info();
      if (record.egress.mode === 'proxy') info.networkIsolation = 'proxy-only';
      await reply(201, { instance: info, persona: await personas.getPublic(id), report, ...(geo ? { geo } : {}) });
      return true;
    } catch (error) {
      await cleanupNetns();
      if (leased) await personas.releaseLease(id).catch(() => undefined);
      if (error instanceof BrowserCapacityError) {
        response.setHeader('Retry-After', String(error.retryAfterSeconds));
        await reply(429, capacityErrorBody(error));
      } else if (error instanceof PersonaValidationError) {
        await reply(422, { error: error.message, report: error.report });
      } else {
        await reply(422, { error: error instanceof Error ? error.message : 'Persona launch preparation failed' });
      }
      return true;
    }
  }
  return false;
}
