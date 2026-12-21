import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';

export interface SharedAppRequest {
  id: string;
  version: string;
  containerPath?: string;
}

export interface DockerMount {
  Type: 'bind';
  Source: string;
  Target: string;
  ReadOnly: boolean;
}

const idPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const versionPattern = /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,79}$/;

function checkContainerPath(path: string): string {
  if (!isAbsolute(path) || path.includes('\0') || path.split('/').includes('..')) throw new Error('Invalid container mount target: ' + path);
  return path;
}

export async function resolveSharedApp(root: string, id: string, version: string): Promise<string> {
  if (!idPattern.test(id)) throw new Error('Invalid shared app id');
  if (!versionPattern.test(version)) throw new Error('Invalid shared app version');
  const rootPath = await realpath(root);
  const info = await lstat(rootPath);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Shared app root must be a plain directory');
  const candidate = join(rootPath, id, version);
  const resolved = await realpath(candidate);
  const relation = relative(rootPath, resolved);
  if (!relation || relation.startsWith('..') || isAbsolute(relation)) throw new Error('Shared app resolves outside its root');
  const appInfo = await lstat(resolved);
  if (!appInfo.isDirectory() || appInfo.isSymbolicLink()) throw new Error('Shared app must be a directory');
  return resolved;
}

export function readOnlyMount(hostPath: string, targetPath: string): DockerMount {
  if (!isAbsolute(hostPath) || hostPath.includes('\0')) throw new Error('Shared app host path must be absolute');
  return { Type: 'bind', Source: hostPath, Target: checkContainerPath(targetPath), ReadOnly: true };
}

export async function sharedAppMounts(root: string, apps: SharedAppRequest[], containerRoot = '/opt/mybrowser/shared'): Promise<DockerMount[]> {
  checkContainerPath(containerRoot);
  const mounts: DockerMount[] = [];
  const seen = new Set<string>();
  for (const app of apps) {
    const hostPath = await resolveSharedApp(root, app.id, app.version);
    const target = checkContainerPath(app.containerPath ?? `${containerRoot}/${app.id}`);
    if (seen.has(target)) throw new Error('Duplicate shared app mount target: ' + target);
    seen.add(target);
    mounts.push(readOnlyMount(hostPath, target));
  }
  return mounts;
}
