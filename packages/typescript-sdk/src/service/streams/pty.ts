import type { DockerPty } from '@mybrowser/orchestrator';
import { WebSocket } from 'ws';

export async function streamPty(ws: WebSocket, containerId: string): Promise<void> {
  let pty: DockerPty | undefined;
  try {
    const { DockerClient } = await import('@mybrowser/orchestrator');
    const client = new DockerClient();
    pty = await client.startPty(containerId, ['sh']);
    pty.onData(chunk => {
      if (ws.readyState === WebSocket.OPEN) ws.send(chunk, { binary: true });
    });
    pty.onClose(() => {
      if (ws.readyState === WebSocket.OPEN) ws.close(1000, 'PTY closed');
    });
    ws.on('message', (raw, isBinary) => {
      try {
        if (isBinary) { pty?.write(Buffer.from(raw as Buffer)); return; }
        const text = String(raw);
        const message = JSON.parse(text) as Record<string, unknown>;
        if (message.type === 'resize') {
          const cols = Number(message.cols ?? 80);
          const rows = Number(message.rows ?? 24);
          if (Number.isInteger(cols) && Number.isInteger(rows)) void pty?.resize(cols, rows).catch(() => undefined);
          return;
        }
        pty?.write(text);
      } catch {
        pty?.write(String(raw));
      }
    });
    ws.on('close', () => { void pty?.close(); });
    ws.on('error', () => { void pty?.close(); });
  } catch {
    await pty?.close().catch(() => undefined);
    if (ws.readyState === WebSocket.OPEN) ws.close(1011, 'PTY unavailable');
  }
}
