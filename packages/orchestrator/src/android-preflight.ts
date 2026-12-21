import { randomUUID } from 'node:crypto';
import type { DockerClient } from './docker-client.js';

export interface AndroidBinderPreflight {
  supported: boolean;
  reason?: string;
  kernel?: string;
  signal?: string;
}

export class AndroidBinderError extends Error {
  readonly name = 'AndroidBinderError';
}

/**
 * Checks the Docker host kernel for Android binder support using a short-lived
 * privileged helper container. Redroid cannot start without /dev/binderfs or
 * a registered binder filesystem.
 */
export async function probeAndroidBinder(client: DockerClient, helperImage = 'alpine:3.22'): Promise<AndroidBinderPreflight> {
  const name = 'mybrowser-binder-probe-' + randomUUID().slice(0, 8);
  let containerId: string | undefined;
  try {
    const created = await client.createContainer(name, {
      Image: helperImage,
      Cmd: ['sleep', '20'],
      HostConfig: { Privileged: true, AutoRemove: false, NetworkMode: 'none' },
      Labels: { 'mybrowser.probe': 'binder' }
    });
    containerId = created.Id;
    await client.startContainer(containerId);
    const script = 'echo kernel=$(uname -r); if [ -e /dev/binderfs/binder ]; then echo signal=binderfs; exit 0; fi; if grep -qw binder /proc/filesystems; then echo signal=filesystem-binder; exit 0; fi; echo signal=none; exit 1';
    const result = await client.exec(containerId, ['sh', '-c', script]);
    const output = result.output.replace(/\r/g, '');
    const kernel = /kernel=([^\n]+)/.exec(output)?.[1]?.trim();
    const signal = /signal=([^\n]+)/.exec(output)?.[1]?.trim();
    if (result.exitCode === 0) return { supported: true, ...(kernel ? { kernel } : {}), ...(signal ? { signal } : {}) };
    return {
      supported: false,
      reason: 'This Docker host kernel does not expose Android binderfs/binder; Redroid cannot start. Build a kernel with CONFIG_ANDROID_BINDER_IPC/ANDROID_BINDERFS or use an Android-capable host.',
      ...(kernel ? { kernel } : {}),
      ...(signal ? { signal } : {})
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { supported: false, reason: 'Android binder preflight failed: ' + reason };
  } finally {
    if (containerId) {
      await client.stopContainer(containerId, 1).catch(() => undefined);
      await client.removeContainer(containerId, true).catch(() => undefined);
    } else {
      // No ID was returned; the container may still have been created.
      try {
        const containers = await client.listContainers({ label: ['mybrowser.probe=binder'] });
        const probe = containers.find(item => item.Names?.some(value => value === '/' + name));
        if (probe) await client.removeContainer(probe.Id, true).catch(() => undefined);
      } catch { /* best-effort cleanup */ }
    }
  }
}

export function assertAndroidBinder(preflight: AndroidBinderPreflight): void {
  if (!preflight.supported) throw new AndroidBinderError(preflight.reason ?? 'Android binder support is unavailable');
}
