import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContainerDriver, type ContainerLaunchSpec, type ContainerStats, type ManagedContainer } from './container-driver.js';
import { DockerClient } from './docker-client.js';
import { LAB_NETWORK, NetworkManager, type NetworkConfig } from './network.js';
import { NetworkShaper, type NetemOptions } from './network-shaper.js';
import { SnapshotManager, type SnapshotInfo } from './snapshot-manager.js';
import { probeAndroidBinder, type AndroidBinderPreflight } from './android-preflight.js';

export * from './docker-client.js';
export * from './quota.js';
export * from './network.js';
export * from './shared-app-mount.js';
export * from './device-profile.js';
export * from './snapshot-manager.js';
export * from './network-shaper.js';
export * from './container-driver.js';
export * from './android-preflight.js';

export interface OrchestratorOptions {
  client?: DockerClient;
  dataRoot?: string;
  sharedAppsRoot?: string;
  snapshotRoot?: string;
  ownerPid?: number;
  network?: NetworkConfig;
}

/** Facade over the container, network, snapshot and network-shaping primitives. */
export class Orchestrator {
  readonly client: DockerClient;
  readonly network: NetworkManager;
  readonly driver: ContainerDriver;
  readonly snapshots: SnapshotManager;
  readonly shaper: NetworkShaper;
  readonly dataRoot: string;

  constructor(options: OrchestratorOptions = {}) {
    this.client = options.client ?? new DockerClient();
    this.dataRoot = options.dataRoot ?? join(tmpdir(), 'mybrowser-orchestrator');
    this.network = new NetworkManager(this.client, options.network ?? LAB_NETWORK);
    this.driver = new ContainerDriver(this.client, {
      dataRoot: this.dataRoot,
      sharedAppsRoot: options.sharedAppsRoot,
      network: this.network,
      ownerPid: options.ownerPid
    });
    this.snapshots = new SnapshotManager(options.snapshotRoot ?? join(this.dataRoot, 'snapshots'));
    this.shaper = new NetworkShaper(this.client);
  }

  async initialize(): Promise<void> {
    await this.network.ensure();
    await this.driver.cleanupOrphans();
  }

  launch(spec: ContainerLaunchSpec): Promise<ManagedContainer> { return this.driver.launch(spec); }
  list(): Promise<ManagedContainer[]> { return this.driver.list(); }
  start(id: string): Promise<void> { return this.driver.start(id); }
  stop(id: string): Promise<void> { return this.driver.stop(id); }
  delete(id: string): Promise<void> { return this.driver.delete(id); }
  stats(id: string): Promise<ContainerStats> { return this.driver.stats(id); }
  exec(id: string, command: string[]): Promise<{ exitCode: number; output: string }> { return this.driver.exec(id, command); }

  async snapshot(id: string): Promise<SnapshotInfo> {
    const inspected = await this.driver.inspect(id);
    const instanceId = inspected.Config?.Labels?.['mybrowser.instance_id'];
    if (!instanceId) throw new Error('Container is missing its mybrowser.instance_id label');
    const dataDirectory = join(this.dataRoot, instanceId);
    await this.driver.stop(id);
    return await this.snapshots.create(instanceId, dataDirectory, 'data-directory');
  }

  async snapshotOverlay(id: string): Promise<SnapshotInfo> {
    const inspected = await this.driver.inspect(id);
    const instanceId = inspected.Config?.Labels?.['mybrowser.instance_id'];
    if (!instanceId) throw new Error('Container is missing its mybrowser.instance_id label');
    if (inspected.GraphDriver?.Name !== 'overlay2' || !inspected.GraphDriver.Data?.UpperDir) {
      throw new Error('OverlayFS upperdir snapshot is unavailable for this container storage driver');
    }
    await this.driver.stop(id);
    return await this.snapshots.create(instanceId, inspected.GraphDriver.Data.UpperDir, 'overlay2');
  }

  async restore(id: string, snapshotId: string): Promise<void> {
    const inspected = await this.driver.inspect(id);
    const instanceId = inspected.Config?.Labels?.['mybrowser.instance_id'];
    if (!instanceId) throw new Error('Container is missing its mybrowser.instance_id label');
    const dataDirectory = join(this.dataRoot, instanceId);
    await this.driver.stop(id);
    await this.snapshots.restore(instanceId, snapshotId, dataDirectory);
    await this.driver.start(id);
  }

  async restoreOverlay(id: string, snapshotId: string): Promise<void> {
    const inspected = await this.driver.inspect(id);
    const instanceId = inspected.Config?.Labels?.['mybrowser.instance_id'];
    if (!instanceId) throw new Error('Container is missing its mybrowser.instance_id label');
    if (inspected.GraphDriver?.Name !== 'overlay2' || !inspected.GraphDriver.Data?.UpperDir) {
      throw new Error('OverlayFS upperdir restore is unavailable for this container storage driver');
    }
    await this.driver.stop(id);
    await this.snapshots.restore(instanceId, snapshotId, inspected.GraphDriver.Data.UpperDir);
    await this.driver.start(id);
  }

  async shapeNetwork(id: string, options: NetemOptions): Promise<void> {
    await this.shaper.apply(id, options);
  }

  cleanupOrphans(): Promise<number> { return this.driver.cleanupOrphans(); }
  androidPreflight(): Promise<AndroidBinderPreflight> { return probeAndroidBinder(this.client); }
}
