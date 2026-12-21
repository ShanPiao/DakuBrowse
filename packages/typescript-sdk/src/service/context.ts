import { EventEmitter } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import {
  BrowserManager, BrowserCapacityError, resolveRuntime, type BrowserConfig, type BrowserInstance
} from '../index.js';
import { FlightRecorder, type FlightEvent } from '../flight-recorder.js';
import { WsTicketStore } from '../ws-ticket.js';
import {
  hostMemory, parseConfiguredMaxInstances, parseMemoryPerInstanceMb, parseMemoryReserveMb,
  parseIdleTtlMs, effectiveMaxInstances, InstanceActivityTracker, capacityReason,
  type CapacitySnapshot
} from '../resources.js';
import { NodeRegistry, containerRoot } from '../node-registry.js';
import { PersonaManager } from '../persona-manager.js';
import { PersonaCheckpointManager } from '../persona-checkpoints.js';
import { HandoffManager, handoffFlightEvent } from './handoff.js';
import { destroyNetns, netnsHelperPath, parseNetnsTransparentProxy } from './netns.js';
import { RuntimeStateStore } from './runtime-state.js';
import { serviceDirectory as defaultServiceDirectory } from '../manager-client.js';

export interface NodeCapabilities {
  engine: 'mb-0002' | 'standard';
  netns: boolean;
  docker: boolean;
  geoip: boolean;
  transparentProxy: boolean;
}

export interface LaunchManagedMeta {
  route: string;
  action: string;
  personaId?: string;
  netnsName?: string;
  profilePath?: string;
  event?: FlightEvent;
}

export interface ServiceContext {
  readonly serviceDirectory: string;
  readonly profileRoot: string;
  readonly policy: string | undefined;
  readonly manager: BrowserManager;
  readonly activity: InstanceActivityTracker;
  readonly containers: NodeRegistry;
  readonly flight: FlightRecorder;
  readonly personas: PersonaManager;
  readonly checkpoints: PersonaCheckpointManager;
  readonly handoffs: HandoffManager;
  readonly personaInstanceIds: Map<string, string>;
  readonly instancePersonaIds: Map<string, string>;
  readonly instanceNetns: Map<string, string>;
  readonly runtimeState: RuntimeStateStore;
  readonly managerEvents: EventEmitter;
  readonly wsTickets: WsTicketStore;
  readonly idleTtlMs: number;
  readonly orchestratorRoot: string;
  readonly nodeMetrics: () => Promise<Record<string, unknown>>;
  readonly capabilities: () => Promise<NodeCapabilities>;
  readonly refreshCapabilities: () => Promise<NodeCapabilities>;
  readonly capacitySnapshot: () => Promise<CapacitySnapshot>;
  readonly assertCapacity: () => Promise<void>;
  readonly capacityErrorBody: (error: BrowserCapacityError) => Record<string, unknown>;
  readonly touchInstance: (id: string) => void;
  readonly releasePersonaInstance: (instanceId: string) => Promise<void>;
  readonly launchManagedInstance: (config: BrowserConfig | undefined, meta: LaunchManagedMeta) => Promise<BrowserInstance>;
}

export interface CreateServiceContextOptions {
  serviceDirectory?: string;
  profileRoot?: string;
  policy?: string;
}

function parseIdleTtl(): number {
  return parseIdleTtlMs(process.env.MYBROWSER_IDLE_TTL_MS);
}

export async function createServiceContext(options: CreateServiceContextOptions = {}): Promise<ServiceContext> {
  const serviceDirectory = options.serviceDirectory ?? defaultServiceDirectory;
  const profileRoot = options.profileRoot ?? join(serviceDirectory, 'profiles');
  const policy = options.policy;
  const configuredMaxInstances = parseConfiguredMaxInstances(process.env.MYBROWSER_MAX_INSTANCES);
  const memoryPerInstanceMb = parseMemoryPerInstanceMb(process.env.MYBROWSER_MEM_PER_INSTANCE_MB);
  const memoryReserveMb = parseMemoryReserveMb(process.env.MYBROWSER_MEM_RESERVE_MB ?? process.env.MYBROWSER_MIN_FREE_MB);
  const idleTtlMs = parseIdleTtl();
  const flight = new FlightRecorder(process.env.MYBROWSER_FLIGHT_DIR ?? join(serviceDirectory, 'flight'));
  const managerEvents = new EventEmitter();
  managerEvents.setMaxListeners(64);
  const manager = new BrowserManager(configuredMaxInstances, policy ?? null, event => {
    const recorded = {
      action: 'policy_blocked', route: '/policy', instanceId: event.instanceId, status: 403,
      result: { rule: event.rule, target: event.target, method: event.method }
    };
    void flight.record(recorded);
    managerEvents.emit('event', {
      type: 'flight', at: new Date().toISOString(), action: recorded.action, route: recorded.route,
      instanceId: recorded.instanceId, status: 403, result: recorded.result
    });
  });
  const activity = new InstanceActivityTracker(idleTtlMs);
  const handoffs = new HandoffManager({
    activity,
    onEvent: event => {
      const recorded = handoffFlightEvent(event);
      void flight.record(recorded);
      managerEvents.emit('event', { type: 'flight', at: new Date().toISOString(), ...recorded });
    }
  });
  const orchestratorRoot = containerRoot(serviceDirectory);
  const containers = new NodeRegistry({
    dataRoot: orchestratorRoot,
    sharedAppsRoot: process.env.MYBROWSER_SHARED_APPS_DIR ?? join(orchestratorRoot, 'shared-apps'),
    snapshotRoot: join(orchestratorRoot, 'snapshots')
  });
  const personas = new PersonaManager(serviceDirectory);
  const checkpoints = new PersonaCheckpointManager(personas, join(serviceDirectory, 'checkpoints'));
  const personaInstanceIds = new Map<string, string>();
  const instancePersonaIds = new Map<string, string>();
  const instanceNetns = new Map<string, string>();
  const runtimeState = new RuntimeStateStore(serviceDirectory);
  const wsTickets = new WsTicketStore(10_000);
  parseNetnsTransparentProxy(process.env.MYBROWSER_NETNS_TRANSPARENT_PROXY);
  let cachedCapabilities: NodeCapabilities | undefined;
  let capabilitiesExpiresAt = 0;

  const refreshCapabilities = async (): Promise<NodeCapabilities> => {
    let engine: NodeCapabilities['engine'] = 'standard';
    let runtime: Awaited<ReturnType<typeof resolveRuntime>> | undefined;
    try {
      runtime = await resolveRuntime(undefined, policy ?? null);
      if (runtime.source === 'mybrowser-custom' || runtime.patchVersion?.includes('MB-0002')) engine = 'mb-0002';
    } catch { /* capability reporting must not break the metrics endpoint */ }
    finally { await runtime?.release?.().catch(() => undefined); }
    let netns = false;
    if (process.platform === 'linux') {
      try {
        const helper = netnsHelperPath();
        netns = existsSync(helper) && statSync(helper).isFile();
      } catch { netns = false; }
    }
    cachedCapabilities = {
      engine,
      netns,
      docker: containers.available,
      geoip: process.env.MYBROWSER_GEOIP_DISABLED !== '1',
      transparentProxy: Boolean(parseNetnsTransparentProxy(process.env.MYBROWSER_NETNS_TRANSPARENT_PROXY))
    };
    capabilitiesExpiresAt = Date.now() + 60_000;
    return cachedCapabilities;
  };
  const capabilitiesSnapshot = async (): Promise<NodeCapabilities> => {
    if (cachedCapabilities && Date.now() < capabilitiesExpiresAt) return cachedCapabilities;
    return await refreshCapabilities();
  };

  const nodeMetrics = async (): Promise<Record<string, unknown>> => {
    const memory = await hostMemory();
    return {
      cpuLoad1m: Math.round(loadavg()[0] * 100) / 100,
      memAvailableMb: memory.availableMb,
      memTotalMb: memory.totalMb,
      activeInstances: manager.activeCount,
      maxInstances: effectiveMaxInstances(configuredMaxInstances, memory.availableMb, memoryPerInstanceMb, memoryReserveMb),
      idleTtlMs,
      capabilities: await capabilitiesSnapshot()
    };
  };

  const capacitySnapshot = async (): Promise<CapacitySnapshot> => {
    const memory = await hostMemory();
    return {
      activeInstances: manager.activeCount,
      maxInstances: effectiveMaxInstances(configuredMaxInstances, memory.availableMb, memoryPerInstanceMb, memoryReserveMb),
      memAvailableMb: memory.availableMb,
      memTotalMb: memory.totalMb,
      reserveMb: memoryReserveMb,
      memoryPerInstanceMb
    };
  };

  const assertCapacity = async (): Promise<void> => {
    const snapshot = await capacitySnapshot();
    const reason = capacityReason(snapshot);
    if (reason) throw new BrowserCapacityError(reason, snapshot);
  };

  const capacityErrorBody = (error: BrowserCapacityError): Record<string, unknown> => ({
    error: 'NODE_CAPACITY_EXCEEDED',
    message: error.message,
    reason: error.reason,
    ...error.snapshot,
    retryAfterSeconds: error.retryAfterSeconds
  });

  const touchInstance = (id: string): void => {
    if (manager.get(id)) activity.touch(id);
  };

  const releasePersonaInstance = async (instanceId: string): Promise<void> => {
    handoffs.abortInstance(instanceId);
    activity.forget(instanceId);
    const netns = instanceNetns.get(instanceId);
    if (netns) {
      instanceNetns.delete(instanceId);
      await destroyNetns(netns);
    }
    const personaId = instancePersonaIds.get(instanceId);
    if (personaId) {
      instancePersonaIds.delete(instanceId);
      personaInstanceIds.delete(personaId);
      await personas.releaseLease(personaId).catch(() => undefined);
    }
    await runtimeState.remove(instanceId).catch(() => undefined);
  };

  const launchManagedInstance = async (
    config: BrowserConfig | undefined,
    meta: LaunchManagedMeta
  ): Promise<BrowserInstance> => {
    await assertCapacity();
    let instance: BrowserInstance;
    try {
      instance = await manager.launch(config);
    } catch (error) {
      if (meta.netnsName) await destroyNetns(meta.netnsName);
      throw error;
    }
    activity.ensure(instance.id);
    const emitTabs = () => {
      void instance.tabs().then(tabs => {
        managerEvents.emit('event', {
          type: 'tabs_updated', at: new Date().toISOString(), instanceId: instance.id,
          tabs, activeTabId: tabs.find(tab => tab.active)?.tabId
        });
      }).catch(() => undefined);
    };
    instance.onTabsChanged(emitTabs);
    emitTabs();
    if (meta.personaId) {
      personaInstanceIds.set(meta.personaId, instance.id);
      instancePersonaIds.set(instance.id, meta.personaId);
    }
    if (meta.netnsName) instanceNetns.set(instance.id, meta.netnsName);
    if (meta.event) meta.event.instanceId = instance.id;
    const browserPid = await instance.browserProcessId().catch(() => undefined);
    await runtimeState.add({
      instanceId: instance.id,
      browserPid,
      personaId: meta.personaId,
      netnsName: meta.netnsName,
      profilePath: meta.profilePath ?? instance.profilePath,
      createdAt: new Date().toISOString()
    }).catch(() => undefined);
    return instance;
  };

  return {
    serviceDirectory, profileRoot, policy, manager, activity, containers, flight, personas, checkpoints, handoffs,
    personaInstanceIds, instancePersonaIds, instanceNetns, runtimeState, managerEvents, wsTickets,
    idleTtlMs, orchestratorRoot, nodeMetrics, capabilities: capabilitiesSnapshot, refreshCapabilities,
    capacitySnapshot, assertCapacity, capacityErrorBody, touchInstance,
    releasePersonaInstance, launchManagedInstance
  };
}

export { parseIdleTtl };
