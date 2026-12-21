import { randomUUID } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
  DockerClient, DockerError, type DockerContainerInspect, type DockerContainerStats
} from './docker-client.js';
import { deviceProfileEnvironment, normalizeDeviceProfile, type DeviceProfile } from './device-profile.js';
import { hostConfigForQuota, normalizeQuota, planDiskQuota, type ResourceQuota } from './quota.js';
import { LAB_NETWORK, IpAllocator, NetworkManager } from './network.js';
import { sharedAppMounts, type DockerMount, type SharedAppRequest } from './shared-app-mount.js';

export type ContainerKind = 'linux' | 'android';

export interface ContainerPortBinding {
  containerPort: number;
  hostPort?: number;
  protocol?: 'tcp' | 'udp';
  hostIp?: string;
}

export interface ContainerLaunchSpec {
  image: string;
  kind: ContainerKind;
  command?: string[];
  env?: Record<string, string>;
  resources?: ResourceQuota;
  ip?: string;
  ports?: ContainerPortBinding[];
  dataDirectory?: string;
  dataTarget?: string;
  sharedApps?: SharedAppRequest[];
  deviceProfile?: DeviceProfile;
  privileged?: boolean;
  capAdd?: string[];
  labels?: Record<string, string>;
}

export interface ManagedContainer {
  id: string;
  instanceId: string;
  name: string;
  image: string;
  kind: ContainerKind;
  state: string;
  status: string;
  ip?: string;
  labels: Record<string, string>;
}

export interface ContainerStats {
  cpuPercent: number;
  memoryBytes: number;
  memoryLimit?: number;
  pids: number;
}

export interface ContainerDriverOptions {
  dataRoot: string;
  sharedAppsRoot?: string;
  network?: NetworkManager;
  allocator?: IpAllocator;
  ownerPid?: number;
  networkName?: string;
}

const defaultDataTarget = '/workspace';

function validateEnvironment(input: unknown): Record<string, string> {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('env must be an object');
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || value.includes('\0')) {
      throw new Error('Invalid environment entry: ' + key);
    }
    result[key] = value;
  }
  return result;
}

function validateLabels(input: unknown): Record<string, string> {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('labels must be an object');
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (key.startsWith('mybrowser.') || typeof value !== 'string' || key.length > 128 || value.length > 512 || key.includes('\0') || value.includes('\0')) {
      throw new Error('Invalid user label: ' + key);
    }
    result[key] = value;
  }
  return result;
}

function portConfiguration(ports: unknown): { ExposedPorts?: Record<string, Record<string, never>>; PortBindings?: Record<string, Array<{ HostIp: string; HostPort: string }>> } {
  if (ports === undefined) return {};
  if (!Array.isArray(ports)) throw new Error('ports must be an array');
  const exposed: Record<string, Record<string, never>> = {};
  const bindings: Record<string, Array<{ HostIp: string; HostPort: string }>> = {};
  const seen = new Set<string>();
  for (const entry of ports as Array<Record<string, unknown>>) {
    const containerPort = entry?.containerPort;
    const hostPort = entry?.hostPort;
    const protocol = entry?.protocol === 'udp' ? 'udp' : 'tcp';
    const hostIp = typeof entry?.hostIp === 'string' ? entry.hostIp : '127.0.0.1';
    if (!Number.isSafeInteger(containerPort) || (containerPort as number) < 1 || (containerPort as number) > 65535) throw new Error('containerPort must be 1..65535');
    if (hostPort !== undefined && (!Number.isSafeInteger(hostPort) || (hostPort as number) < 1 || (hostPort as number) > 65535)) throw new Error('hostPort must be 1..65535');
    if (!/^[A-Za-z0-9.:-]+$/.test(hostIp)) throw new Error('Invalid hostIp');
    const key = `${containerPort}/${protocol}`;
    if (seen.has(key)) throw new Error('Duplicate container port: ' + key);
    seen.add(key);
    exposed[key] = {};
    bindings[key] = [{ HostIp: hostIp, HostPort: hostPort === undefined ? '' : String(hostPort) }];
  }
  return { ExposedPorts: exposed, PortBindings: bindings };
}

function validateCommand(command: unknown): string[] | undefined {
  if (command === undefined) return undefined;
  if (!Array.isArray(command) || command.length === 0 || command.some(part => typeof part !== 'string' || part.length > 4096 || part.includes('\0'))) {
    throw new Error('command must be a non-empty array of strings');
  }
  return command as string[];
}

function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

export class ContainerDriver {
  private readonly network: NetworkManager;
  private allocator?: IpAllocator;
  private readonly ownerPid: number;
  private readonly networkName: string;

  constructor(private readonly client: DockerClient, private readonly options: ContainerDriverOptions) {
    this.network = options.network ?? new NetworkManager(client);
    this.allocator = options.allocator;
    this.ownerPid = options.ownerPid ?? process.pid;
    this.networkName = options.networkName ?? this.network.config.name;
  }

  private async ensureDataDirectory(path: string): Promise<string> {
    if (!isAbsolute(path)) throw new Error('Instance data directory must be absolute');
    await mkdir(path, { recursive: true, mode: 0o700 });
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Instance data directory is not a plain directory');
    return path;
  }

  async launch(spec: ContainerLaunchSpec): Promise<ManagedContainer> {
    if (typeof spec.image !== 'string' || !spec.image.trim() || spec.image.includes('\0')) throw new Error('image is required');
    if (spec.kind !== 'linux' && spec.kind !== 'android') throw new Error('Unsupported container kind');
    const instanceId = randomUUID();
    const quota = normalizeQuota(spec.resources);
    const dataDirectory = await this.ensureDataDirectory(spec.dataDirectory ?? join(this.options.dataRoot, instanceId));
    const dataTarget = spec.dataTarget ?? defaultDataTarget;
    const device = normalizeDeviceProfile(spec.deviceProfile);
    const env = { ...deviceProfileEnvironment(device), ...validateEnvironment(spec.env) };
    const shared = await sharedAppMounts(this.options.sharedAppsRoot ?? join(this.options.dataRoot, 'shared-apps'), spec.sharedApps ?? []);
    const mounts: DockerMount[] = [
      { Type: 'bind', Source: dataDirectory, Target: dataTarget, ReadOnly: false },
      ...shared
    ];
    const targets = new Set<string>();
    for (const mount of mounts) {
      if (targets.has(mount.Target)) throw new Error('Duplicate container mount target: ' + mount.Target);
      targets.add(mount.Target);
    }
    await this.network.ensure();
    this.allocator ??= new IpAllocator(this.network.config.subnet, this.network.config.gateway);
    const ip = spec.ip === undefined ? this.allocator.allocate() : this.allocator.reserve(spec.ip);
    const labels: Record<string, string> = {
      'mybrowser.managed': 'true',
      'mybrowser.instance_id': instanceId,
      'mybrowser.kind': spec.kind,
      'mybrowser.owner_pid': String(this.ownerPid),
      'mybrowser.network': this.networkName,
      ...validateLabels(spec.labels)
    };
    const portConfig = portConfiguration(spec.ports);
    const hostConfig: Record<string, unknown> = {
      ...hostConfigForQuota(quota),
      AutoRemove: false,
      NetworkMode: this.networkName,
      Mounts: mounts,
      ...(portConfig.PortBindings ? { PortBindings: portConfig.PortBindings } : {}),
      ...(spec.privileged ? { Privileged: true } : {}),
      ...(spec.capAdd?.length ? { CapAdd: spec.capAdd.filter(cap => /^[A-Z_]+$/.test(cap)) } : {})
    };
    const disk = planDiskQuota(quota);
    if (disk?.mode === 'storage-opt' && disk.storageOpt) hostConfig.StorageOpt = disk.storageOpt;
    const config = {
      Image: spec.image,
      ...(validateCommand(spec.command) ? { Cmd: validateCommand(spec.command) } : {}),
      ...(Object.keys(env).length ? { Env: Object.entries(env).map(([key, value]) => `${key}=${value}`) } : {}),
      Labels: labels,
      ...(portConfig.ExposedPorts ? { ExposedPorts: portConfig.ExposedPorts } : {}),
      ...(device.hostname ? { Hostname: device.hostname } : {}),
      HostConfig: hostConfig,
      NetworkingConfig: {
        EndpointsConfig: {
          [this.networkName]: this.network.endpoint(ip, device.macAddress)
        }
      }
    };
    let created: { Id: string } | undefined;
    try {
      created = await this.client.createContainer(`mybrowser-${spec.kind}-${instanceId.slice(0, 12)}`, config);
      await this.client.startContainer(created.Id);
    } catch (error) {
      if (created) await this.client.removeContainer(created.Id, true).catch(() => undefined);
      this.allocator.release(ip);
      throw error;
    }
    if (!created) throw new Error('Docker did not return a container ID');
    return {
      id: created.Id, instanceId, name: `mybrowser-${spec.kind}-${instanceId.slice(0, 12)}`, image: spec.image, kind: spec.kind,
      state: 'running', status: 'running', ip, labels
    };
  }

  async start(id: string): Promise<void> {
    try { await this.client.startContainer(id); }
    catch (error) { if (!(error instanceof DockerError && error.statusCode === 304)) throw error; }
  }

  async stop(id: string, timeoutSeconds = 10): Promise<void> {
    try { await this.client.stopContainer(id, timeoutSeconds); }
    catch (error) { if (!(error instanceof DockerError && error.statusCode === 304)) throw error; }
  }

  async remove(id: string, force = true): Promise<void> {
    let ip: string | undefined;
    try { ip = (await this.client.inspectContainer(id)).NetworkSettings?.Networks?.[this.networkName]?.IPAddress; } catch { /* removal may already have happened */ }
    try { await this.client.removeContainer(id, force); }
    catch (error) { if (!(error instanceof DockerError && error.statusCode === 404)) throw error; }
    if (ip) this.allocator?.release(ip);
  }

  async delete(id: string): Promise<void> {
    await this.stop(id).catch(() => undefined);
    await this.remove(id, true);
  }

  async exec(id: string, command: string[]): Promise<{ exitCode: number; output: string }> {
    return await this.client.exec(id, command);
  }

  async stats(id: string): Promise<ContainerStats> {
    const stats = await this.client.containerStats(id);
    const current = stats.cpu_stats ?? {};
    const previous = stats.precpu_stats ?? {};
    const cpuDelta = (current.cpu_usage?.total_usage ?? 0) - (previous.cpu_usage?.total_usage ?? 0);
    const systemDelta = (current.system_cpu_usage ?? 0) - (previous.system_cpu_usage ?? 0);
    const onlineCpus = current.online_cpus ?? 1;
    const cpuPercent = cpuDelta > 0 && systemDelta > 0 ? (cpuDelta / systemDelta) * onlineCpus * 100 : 0;
    return {
      cpuPercent,
      memoryBytes: stats.memory_stats?.usage ?? 0,
      ...(stats.memory_stats?.limit !== undefined ? { memoryLimit: stats.memory_stats.limit } : {}),
      pids: stats.pids_stats?.current ?? 0
    };
  }

  async inspect(id: string): Promise<DockerContainerInspect> { return this.client.inspectContainer(id); }

  async list(): Promise<ManagedContainer[]> {
    const containers = await this.client.listContainers({ label: ['mybrowser.managed=true'] });
    return containers.map(container => ({
      id: container.Id,
      instanceId: container.Labels?.['mybrowser.instance_id'] ?? container.Id,
      name: (container.Names?.[0] ?? '').replace(/^\//, ''),
      image: container.Image ?? '',
      kind: container.Labels?.['mybrowser.kind'] === 'android' ? 'android' : 'linux',
      state: container.State ?? 'unknown',
      status: container.Status ?? '',
      ...(container.NetworkSettings?.Networks?.[this.networkName]?.IPAddress ? { ip: container.NetworkSettings.Networks[this.networkName].IPAddress } : {}),
      labels: container.Labels ?? {}
    }));
  }

  async cleanupOrphans(ownerPid = this.ownerPid): Promise<number> {
    const containers = await this.client.listContainers({ label: ['mybrowser.managed=true'] });
    let removed = 0;
    for (const container of containers) {
      const pid = Number(container.Labels?.['mybrowser.owner_pid']);
      if (pid === ownerPid || (Number.isSafeInteger(pid) && pid > 0 && processAlive(pid))) continue;
      await this.delete(container.Id).catch(() => undefined);
      removed += 1;
    }
    return removed;
  }
}
