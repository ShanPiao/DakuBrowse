import type { CDPSession, Page } from 'playwright';
import { WebSocket } from 'ws';
import type { BrowserManager } from '../../index.js';
import type { InstanceActivityTracker } from '../../resources.js';

export async function streamScreencast(
  manager: BrowserManager,
  activity: InstanceActivityTracker,
  ws: WebSocket,
  instanceId: string
): Promise<void> {
  const instance = manager.get(instanceId);
  if (!instance) { ws.close(1008, 'Instance not found'); return; }
  activity.beginStream(instanceId, 'screencast');
  let cdp: CDPSession | undefined;
  let page: Page | undefined;
  let desired: Page | undefined;
  let cleaned = false;
  let switching: Promise<void> = Promise.resolve();
  let unsubscribe: () => void = () => undefined;

  const detach = async () => {
    const current = cdp;
    cdp = undefined;
    page = undefined;
    if (!current) return;
    try { await current.send('Page.stopScreencast'); } catch { /* page may already be closed */ }
    try { await current.detach(); } catch { /* detach is best effort */ }
  };

  const attach = async (next: Page) => {
    if (cleaned || next.isClosed() || next === page) return;
    await detach();
    if (cleaned || next.isClosed()) return;
    const session = await next.context().newCDPSession(next);
    if (cleaned || next.isClosed()) {
      await session.detach().catch(() => undefined);
      return;
    }
    page = next;
    cdp = session;
    session.on('Page.screencastFrame', (event: { data: string; metadata: object; sessionId: number }) => {
      const ack = () => session.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined);
      if (cleaned || cdp !== session || ws.readyState !== WebSocket.OPEN) { void ack(); return; }
      // Weak remote links must not make the manager retain an unbounded frame queue.
      if (ws.bufferedAmount > 512 * 1024) { void ack(); return; }
      ws.send(JSON.stringify({ type: 'frame', format: 'jpeg', data: event.data, metadata: event.metadata }), error => {
        if (error) ws.close(1011, 'Frame delivery failed');
        void ack();
      });
    });
    await session.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 1280, maxHeight: 800 });
  };

  const switchTo = (next: Page) => {
    desired = next;
    switching = switching.then(async () => {
      if (cleaned || desired !== next) return;
      await attach(next);
    }).catch(() => undefined);
    return switching;
  };

  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    unsubscribe();
    try { await switching; } catch { /* already reported by the stream */ }
    await detach();
    activity.endStream(instanceId, 'screencast');
  };

  try {
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      try {
        const message = JSON.parse(String(raw)) as Record<string, unknown>;
        if (message.type === 'mouse') {
          const phase = message.event === 'down' ? 'mousePressed' : message.event === 'up' ? 'mouseReleased' : 'mouseMoved';
          const button = ['none', 'left', 'middle', 'right', 'back', 'forward'].includes(String(message.button))
            ? message.button as 'none' | 'left' | 'middle' | 'right' | 'back' | 'forward' : 'left';
          void cdp?.send('Input.dispatchMouseEvent', {
            type: phase, x: Number(message.x ?? 0), y: Number(message.y ?? 0),
            button, clickCount: Number(message.clickCount ?? 1), buttons: Number(message.buttons ?? 0)
          }).catch(() => undefined);
        } else if (message.type === 'wheel') {
          void cdp?.send('Input.dispatchMouseEvent', {
            type: 'mouseWheel', x: Number(message.x ?? 0), y: Number(message.y ?? 0),
            deltaX: Number(message.deltaX ?? 0), deltaY: Number(message.deltaY ?? 0)
          }).catch(() => undefined);
        } else if (message.type === 'key') {
          const phase = message.event === 'up' ? 'keyUp' : message.event === 'char' ? 'char' : 'keyDown';
          void cdp?.send('Input.dispatchKeyEvent', {
            type: phase, key: typeof message.key === 'string' ? message.key : '',
            ...(typeof message.code === 'string' ? { code: message.code } : {}),
            ...(typeof message.text === 'string' ? { text: message.text } : {}),
            ...(typeof message.windowsVirtualKeyCode === 'number' ? { windowsVirtualKeyCode: message.windowsVirtualKeyCode } : {})
          }).catch(() => undefined);
        }
      } catch { /* ignore malformed client control frames */ }
    });

    unsubscribe = instance.onActivePageChanged(next => {
      if (!cleaned) void switchTo(next);
    });
    const initial = await instance.pageForStream();
    await switchTo(initial);
    ws.on('close', () => { void cleanup(); });
    ws.on('error', () => { void cleanup(); });
  } catch {
    await cleanup();
    if (ws.readyState === WebSocket.OPEN) ws.close(1011, 'Screencast unavailable');
  }
}
