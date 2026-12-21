import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ManagerClient } from '../../../../packages/typescript-sdk/src/manager-client';
import type { ContainerSnapshot, ContainerSource, ContainerSpecInput, ManagedContainer, ManagedInstance, ManagerState, NetworkShapeInput, PersonaAuditReport, PersonaCreateInput, PersonaPublic, PersonaValidationResult } from '../shared/types';

const localRoot = process.env.LOCALAPPDATA ?? join(homedir(), '.local', 'share');
const remoteDirectory = process.env.MYBROWSER_WSL_MANAGER_DIR ??
  (process.env.MYBROWSER_SMOKE === '1' ? undefined : join(localRoot, 'MyBrowser', 'wsl'));

/** Client ownership is separate from the service's registry of all live instances. */
export class DesktopManager {
  readonly client = new ManagerClient();
  readonly remote = remoteDirectory ? new ManagerClient(remoteDirectory) : undefined;
  private connecting?: Promise<void>;
  private readonly owned = new Set<string>();
  private readonly remoteOwned = new Set<string>();
  private remoteIds = new Set<string>();
  private containerSources = new Map<string, 'local' | 'wsl'>();
  private personaSources = new Map<string, 'local' | 'wsl'>();
  private readonly ownedContainers = new Map<string, ContainerSource>();
  private readonly pending = new Set<Promise<unknown>>();
  private closing?: Promise<void>;
  private active = false;

  private async connect(): Promise<void> {
    try { await this.client.health(); return; }
    catch { /* A dead manager or a missing record can be recovered by serve. */ }
    const helper = spawn(process.execPath, [join(__dirname, 'manager.cjs'), 'serve', '--auto'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, detached: true, windowsHide: true, stdio: 'ignore'
    });
    let failed = false;
    helper.once('error', () => { failed = true; });
    helper.unref();
    for (let attempt = 0; attempt < 80; attempt++) {
      await delay(100);
      try { await this.client.health(); return; }
      catch { if (failed) break; }
    }
    throw new Error('Could not connect to the shared browser manager.');
  }

  private ready(): Promise<void> {
    if (this.closing) throw new Error('This window is closing.');
    this.active = true;
    return this.connecting ??= this.connect().finally(() => { this.connecting = undefined; });
  }

  // Verifying a full browser directory can still be in flight when the panel closes.
  // The service accepts an idle exit only after every outstanding request has settled.
  private async track<T>(operation: Promise<T>): Promise<T> {
    this.pending.add(operation);
    try { return await operation; }
    finally { this.pending.delete(operation); }
  }

  snapshot(error?: string): Promise<ManagerState> {
    return this.track(this.loadSnapshot(error));
  }

  private async loadSnapshot(error?: string): Promise<ManagerState> {
    const embedded: ManagerState['embedded'] = {
      source: 'electron-embedded', executablePath: process.execPath,
      version: process.versions.chrome!, electronVersion: process.versions.electron!
    };
    let instances: ManagedInstance[] = [];
    let containers: ManagedContainer[] = [];
    let personas: ManagerState['personas'] = [];
    let bundles: ManagerState['bundles'];
    let remote: ManagerState['remote'] = { available: false, error: 'WSL2 manager not connected' };
    try {
      await this.ready();
      instances = await this.client.list();
      containers = (await this.client.containers().catch(() => []))
        .map(container => ({ ...container, source: 'local' as const }));
      this.personaSources = new Map();
      personas = await Promise.all((await this.client.personas().catch(() => [])).map(async persona => {
        this.personaSources.set(persona.id, 'local');
        return { ...persona, target: 'windows' as const,
          validation: await this.client.validatePersona(persona.id).catch(() => undefined) };
      }));
      bundles = await this.client.bundles();
      const binary = await this.client.binary();
      if (this.remote) {
        try {
          const remoteInstances = await this.remote.list();
          this.remoteIds = new Set(remoteInstances.map(instance => instance.id));
          instances = [...instances, ...remoteInstances];
          const remoteContainers = await this.remote.containers().catch(() => []);
          containers = [...containers, ...remoteContainers.map(container => ({ ...container, source: 'wsl' as const }))];
          const remotePersonas = await this.remote.personas().catch(() => []);
          const validatedRemote = await Promise.all(remotePersonas.map(async persona => {
            this.personaSources.set(persona.id, 'wsl');
            return { ...persona, target: 'wsl2' as const,
              validation: await this.remote!.validatePersona(persona.id).catch(() => undefined) };
          }));
          personas = [...personas, ...validatedRemote];
          remote = { available: true };
        } catch (remoteError) {
          this.remoteIds.clear();
          remote = { available: false, error: remoteError instanceof Error ? remoteError.message : 'WSL2 manager unavailable' };
        }
      }
      this.containerSources = new Map(containers.map(container => [container.id, container.source]));
      return { embedded, defaultExecutablePath: binary.defaultExecutablePath, binary, instances, containers, personas, bundles, remote, error };
    } catch {
      this.containerSources = new Map(containers.map(container => [container.id, container.source]));
      return { embedded, defaultExecutablePath: '', instances, containers, bundles, remote, error: error ?? 'Unable to read the manager or verify the selected browser.' };
    }
  }

  async activate(version: string): Promise<void> {
    await this.track(this.ready().then(() => this.client.activate(version)));
  }

  async launch(headless: boolean): Promise<ManagedInstance> {
    return this.track(this.ready().then(async () => {
      const instance = await this.client.launch({ headless });
      this.owned.add(instance.id);
      return instance;
    }));
  }

  async launchRemote(headless: boolean): Promise<ManagedInstance> {
    if (!this.remote) throw new Error('WSL2 manager is not configured');
    return this.track(this.remote.launch({ headless }).then(instance => {
      this.remoteOwned.add(instance.id);
      this.remoteIds.add(instance.id);
      return instance;
    }));
  }

  async flightClient(target: 'local' | 'wsl'): Promise<ManagerClient> {
    if (target === 'wsl') {
      if (!this.remote) throw new Error('WSL2 manager unavailable');
      return this.remote;
    }
    await this.ready();
    return this.client;
  }

  private personaClient(id: string): ManagerClient {
    if (this.personaSources.get(id) === 'wsl') {
      if (!this.remote) throw new Error('WSL2 Bridge is offline; start scripts/wsl-daemon.mjs to run netns-tun Personas.');
      return this.remote;
    }
    return this.client;
  }

  private async onlinePersonaClient(spec: PersonaCreateInput): Promise<ManagerClient | undefined> {
    if (spec.egress.mode !== 'netns-tun') return undefined;
    if (!this.remote) throw new Error('WSL2 Bridge is offline; start scripts/wsl-daemon.mjs to run netns-tun Personas.');
    await this.remote.health();
    return this.remote;
  }

  async personas(): Promise<PersonaPublic[]> {
    await this.ready();
    const local = await this.client.personas();
    if (!this.remote) return local;
    try { return [...local, ...await this.remote.personas()]; } catch { return local; }
  }

  async createPersona(spec: PersonaCreateInput): Promise<PersonaPublic> {
    return await this.track(this.ready().then(async () => {
      const target = await this.onlinePersonaClient(spec);
      const persona = await (target ?? this.client).createPersona(spec);
      this.personaSources.set(persona.id, target !== undefined && target === this.remote ? 'wsl' : 'local');
      return persona;
    }));
  }

  async validatePersona(id: string): Promise<PersonaValidationResult> {
    return await this.track(this.ready().then(() => this.personaClient(id).validatePersona(id)));
  }

  async auditPersona(id: string): Promise<PersonaAuditReport> {
    return await this.track(this.ready().then(() => this.personaClient(id).auditPersona(id)));
  }

  async launchPersona(id: string, headless = true): Promise<void> {
    await this.track(this.ready().then(async () => {
      const launched = await this.personaClient(id).launchPersona(id, headless);
      if (this.personaSources.get(id) === 'wsl') { this.remoteOwned.add(launched.instance.id); this.remoteIds.add(launched.instance.id); }
      else this.owned.add(launched.instance.id);
    }));
  }

  async deletePersona(id: string): Promise<void> {
    await this.track(this.ready().then(async () => {
      await this.personaClient(id).deletePersona(id);
      this.personaSources.delete(id);
    }));
  }

  async launchContainer(spec: ContainerSpecInput, source: ContainerSource = 'local'): Promise<void> {
    const client = source === 'wsl' ? this.remote : this.client;
    if (!client) throw new Error('WSL2 manager is not configured');
    const instance = await this.track(client.launchNode(spec));
    this.ownedContainers.set(instance.id, source);
    this.containerSources.set(instance.id, source);
  }

  async containerSnapshot(id: string): Promise<void> {
    const source = this.containerSources.get(id);
    if (!source) throw new Error('Unknown container');
    const client = source === 'wsl' ? this.remote : this.client;
    if (!client) throw new Error('WSL2 manager is not configured');
    await this.track(client.createContainerSnapshot(id));
  }

  async containerSnapshots(id: string): Promise<ContainerSnapshot[]> {
    const source = this.containerSources.get(id);
    if (!source) throw new Error('Unknown container');
    const client = source === 'wsl' ? this.remote : this.client;
    if (!client) throw new Error('WSL2 manager is not configured');
    return await this.track(client.containerSnapshots(id));
  }

  async containerRestore(id: string, snapshotId: string): Promise<void> {
    const source = this.containerSources.get(id);
    if (!source) throw new Error('Unknown container');
    const client = source === 'wsl' ? this.remote : this.client;
    if (!client) throw new Error('WSL2 manager is not configured');
    await this.track(client.restoreContainerSnapshot(id, snapshotId));
  }

  async containerRestoreLatest(id: string): Promise<void> {
    const snapshots = await this.containerSnapshots(id);
    if (!snapshots.length) throw new Error('No snapshot for this container');
    await this.containerRestore(id, snapshots[0].id);
  }

  async shapeContainer(id: string, options: NetworkShapeInput): Promise<void> {
    const source = this.containerSources.get(id);
    if (!source) throw new Error('Unknown container');
    const client = source === 'wsl' ? this.remote : this.client;
    if (!client) throw new Error('WSL2 manager is not configured');
    await this.track(client.shapeContainerNetwork(id, options));
  }

  async stop(id: string): Promise<void> {
    const containerSource = this.containerSources.get(id);
    if (containerSource === 'wsl') {
      if (!this.remote) throw new Error('WSL2 manager is not configured');
      await this.track(this.remote.stopContainer(id));
      this.containerSources.delete(id);
      this.ownedContainers.delete(id);
      return;
    }
    if (containerSource === 'local') {
      await this.track(this.client.stopContainer(id));
      this.containerSources.delete(id);
      this.ownedContainers.delete(id);
      return;
    }
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id)) throw new Error('Invalid instance ID');
    if (this.remote && (this.remoteIds.has(id) || this.remoteOwned.has(id))) {
      await this.track(this.remote.stop(id));
      this.remoteIds.delete(id);
      this.remoteOwned.delete(id);
      return;
    }
    await this.track(this.client.stop(id));
    this.owned.delete(id);
  }

  close(): Promise<void> {
    return this.closing ??= (async () => {
      if (!this.active) return;
      await Promise.allSettled([this.connecting, ...this.pending]);
      await Promise.allSettled([...this.owned].map(id => this.stop(id)));
      await Promise.allSettled([...this.ownedContainers.keys()].map(id => this.stop(id)));
      this.ownedContainers.clear();
      if (this.remote) await Promise.allSettled([...this.remoteOwned].map(id => this.remote!.stop(id)));
      this.remoteOwned.clear();
      await this.client.stopAutomaticIfIdle().catch(() => {});
    })();
  }
}
