import { WebSocket, type RawData } from 'ws';
import type { BrowserManager } from '../../index.js';
import type { InstanceActivityTracker } from '../../resources.js';

export async function streamCdp(
  manager: BrowserManager,
  activity: InstanceActivityTracker,
  ws: WebSocket,
  instanceId: string
): Promise<void> {
  const instance = manager.get(instanceId);
  const endpoint = instance?.cdpEndpoint();
  if (!endpoint) {
    if (ws.readyState === WebSocket.OPEN) ws.close(1011, 'CDP unavailable');
    return;
  }
  activity.beginStream(instanceId, 'cdp');
  let released = false;
  const releaseStream = () => {
    if (released) return;
    released = true;
    activity.endStream(instanceId, 'cdp');
  };
  const upstream = new WebSocket(endpoint);
  const queued: Array<{ data: RawData; isBinary: boolean }> = [];
  let open = false;
  upstream.on('open', () => {
    open = true;
    for (const item of queued) upstream.send(item.data, { binary: item.isBinary });
    queued.length = 0;
  });
  upstream.on('message', (data, isBinary) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(data, { binary: isBinary });
  });
  upstream.on('close', () => {
    releaseStream();
    if (ws.readyState === WebSocket.OPEN) ws.close(1000, 'CDP closed');
  });
  upstream.on('error', () => {
    releaseStream();
    if (ws.readyState === WebSocket.OPEN) ws.close(1011, 'CDP unavailable');
  });
  ws.on('message', (data, isBinary) => {
    if (open && upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary });
    else if (!open) queued.push({ data, isBinary });
  });
  ws.on('close', () => { releaseStream(); if (upstream.readyState === WebSocket.OPEN) upstream.close(); });
  ws.on('error', () => { releaseStream(); if (upstream.readyState === WebSocket.OPEN) upstream.close(); });
}
