import type { ContainerSpec } from '../../node-registry.js';
import type { RouteEnv } from './shared.js';

export async function handleContainerRoutes(env: RouteEnv): Promise<boolean> {
  const { request, path, body, containers, flight, externalContext, send, response } = env;
  if (request.method === 'GET' && path === '/v1/containers') {
    send(response, 200, { containers: await containers.list() });
    return true;
  }
  if (request.method === 'POST' && path === '/v1/containers') {
    const input = await body(request);
    send(response, 201, { container: await containers.launch(input as unknown as ContainerSpec) });
    return true;
  }
  const containerPath = /^\/v1\/containers\/([A-Za-z0-9][A-Za-z0-9_.-]{0,127})(\/(stats|snapshots|network\/shaping|exec))?$/.exec(path);
  if (containerPath) {
    const id = containerPath[1];
    const action = containerPath[3];
    if (!action && request.method === 'DELETE') {
      await containers.delete(id);
      send(response, 200, { stopped: true });
      return true;
    }
    if (action === 'stats' && request.method === 'GET') {
      send(response, 200, await containers.stats(id));
      return true;
    }
    if (action === 'exec' && request.method === 'POST') {
      const input = await body(request);
      if (!Array.isArray(input.command) || !input.command.length || input.command.some(part => typeof part !== 'string')) {
        throw new Error('Expected command array');
      }
      const result = await containers.exec(id, input.command as string[]);
      void flight.record({
        action: 'container_exec', route: `/v1/containers/${id}/exec`, instanceId: id, input, result, ...externalContext
      });
      send(response, 200, result);
      return true;
    }
    if (action === 'snapshots' && request.method === 'GET') {
      send(response, 200, { snapshots: await containers.listSnapshots(id) });
      return true;
    }
    if (action === 'snapshots' && request.method === 'POST') {
      const input = await body(request);
      const overlay = input.backend === 'overlay' || input.backend === 'overlay2';
      send(response, 201, { snapshot: overlay ? await containers.snapshotOverlay(id) : await containers.snapshot(id) });
      return true;
    }
    if (action === 'network/shaping' && request.method === 'PUT') {
      const input = await body(request);
      await containers.shapeNetwork(id, input);
      send(response, 200, { shaped: true });
      return true;
    }
  }
  const restorePath = /^\/v1\/containers\/([A-Za-z0-9][A-Za-z0-9_.-]{0,127})\/snapshots\/([A-Za-z0-9][A-Za-z0-9_.-]{0,79})\/restore$/.exec(path);
  if (restorePath && request.method === 'POST') {
    await containers.restore(restorePath[1], restorePath[2]);
    send(response, 200, { restored: true });
    return true;
  }
  return false;
}
