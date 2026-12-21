import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/** A live listener acts as a lease. Windows and Linux release it even on a crash. */
export async function acquireManagerLock(key: string, busy: string): Promise<() => Promise<void>> {
  const hash = createHash('sha256').update(process.platform === 'win32' ? key.toLowerCase() : key).digest('hex').slice(0, 40);
  const name = 'mybrowser-' + hash;
  const path = process.platform === 'win32' ? '\\\\.\\pipe\\' + name
    : process.platform === 'linux' ? '\0' + name : join(tmpdir(), name + '.sock');
  const listener = createServer(socket => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    listener.once('error', error => reject((error as NodeJS.ErrnoException).code === 'EADDRINUSE' ? new Error(busy) : error));
    listener.listen({ path, exclusive: true }, resolve);
  });
  return () => new Promise<void>(resolve => listener.close(() => resolve()));
}
