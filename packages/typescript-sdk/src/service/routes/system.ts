import { exportSkillFromEvents, SkillReplayError } from '../../skill-replay.js';
import type { RouteEnv } from './shared.js';

export async function handleSystemRoutes(env: RouteEnv): Promise<boolean> {
  const {
    request, response, path, requestUrl, manager, managerEvents, flight, wsTickets, body,
    nodeMetrics, streams, automatic, activeRequests, containers, stop
  } = env;
  if (request.method === 'GET' && path === '/v1/health') {
    env.send(response, 200, { status: 'ok', pid: process.pid, automatic });
    return true;
  }
  if (request.method === 'GET' && path === '/v1/node/metrics') {
    env.send(response, 200, await nodeMetrics());
    return true;
  }
  if (request.method === 'POST' && path === '/v1/ws-ticket') {
    const issued = wsTickets.issue();
    env.send(response, 200, { ticket: issued.ticket, expiresAt: new Date(issued.expiresAt).toISOString() });
    return true;
  }
  if (request.method === 'GET' && path === '/v1/events') {
    streams.active++;
    response.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    const filterTask = requestUrl.searchParams.get('externalTaskId');
    const filterNode = requestUrl.searchParams.get('externalNodeId');
    const sendEvent = (payload: Record<string, unknown>) => {
      if (response.destroyed || response.writableEnded) return;
      response.write(`event: ${String(payload.type ?? 'message')}\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    const listener = (payload: Record<string, unknown>) => {
      if (filterTask && payload.externalTaskId !== filterTask) return;
      if (filterNode && payload.externalNodeId !== filterNode) return;
      sendEvent(payload);
    };
    managerEvents.on('event', listener);
    const heartbeat = setInterval(() => {
      if (response.destroyed || response.writableEnded) return;
      void nodeMetrics().then(metrics => sendEvent({ type: 'node_metrics', at: new Date().toISOString(), ...metrics }))
        .catch(() => undefined);
      response.write(': ping\n\n');
    }, 15_000);
    heartbeat.unref?.();
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      managerEvents.off('event', listener);
      if (!response.writableEnded) response.end();
      streams.cleanups.delete(cleanup);
      streams.active = Math.max(0, streams.active - 1);
    };
    streams.cleanups.add(cleanup);
    request.on('close', cleanup);
    response.on('close', cleanup);
    sendEvent({ type: 'ready', at: new Date().toISOString(), instances: manager.list().map(instance => ({
      id: instance.id, kind: instance.kind, connected: instance.connected, pageCount: instance.pageCount
    })) });
    return true;
  }
  if (request.method === 'GET' && path === '/v1/flight/events') {
    const filter = requestUrl.searchParams.get('externalTaskId');
    const reported = await flight.readEvents();
    env.send(response, 200, { events: filter ? reported.filter(item => item.externalTaskId === filter) : reported });
    return true;
  }
  if (request.method === 'POST' && path === '/v1/flight/export-skill') {
    const input = await body(request);
    if (Object.keys(input).some(key => !['externalTaskId', 'name'].includes(key)) ||
        typeof input.externalTaskId !== 'string' || !input.externalTaskId ||
        (input.name !== undefined && typeof input.name !== 'string')) {
      env.send(response, 400, { error: 'Expected externalTaskId and optional name' });
      return true;
    }
    try {
      const skill = exportSkillFromEvents(await flight.readEvents(1000), {
        externalTaskId: input.externalTaskId, ...(typeof input.name === 'string' ? { name: input.name } : {})
      });
      await flight.record({
        action: 'skill_export', route: path, status: 200,
        result: { name: skill.name, steps: skill.steps.length, variables: skill.variables.length }
      });
      env.send(response, 200, skill);
    } catch (error) {
      if (error instanceof SkillReplayError) { env.send(response, error.statusCode, error.body); return true; }
      throw error;
    }
    return true;
  }
  const screenshotPath = /^\/v1\/flight\/screenshots\/([A-Za-z0-9_.-]+\.png)$/.exec(path);
  if (request.method === 'GET' && screenshotPath) {
    const screenshot = await flight.readScreenshot(screenshotPath[1]);
    if (!screenshot) { env.send(response, 404, { error: 'Not found' }); return true; }
    env.sendPng(response, 200, screenshot);
    return true;
  }
  if (request.method === 'POST' && path === '/v1/idle-exit') {
    const idle = automatic && activeRequests() === 1 && streams.active === 0 && manager.idle && containers.idle;
    env.send(response, 200, { stopped: idle });
    if (idle) void stop();
    return true;
  }
  return false;
}
