import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { EventEmitter } from 'node:events';
import type { FlightEvent, FlightRecorder } from '../../flight-recorder.js';
import type { BrowserManager, BrowserInstance } from '../../index.js';
import type { InstanceActivityTracker } from '../../resources.js';
import type { NodeRegistry, ContainerSpec } from '../../node-registry.js';
import type { PersonaManager } from '../../persona-manager.js';
import type { PersonaCheckpointManager } from '../../persona-checkpoints.js';
import type { HandoffManager } from '../handoff.js';
import type { WsTicketStore } from '../../ws-ticket.js';
import type { ServiceContext, LaunchManagedMeta } from '../context.js';
import type { RuntimeStateStore } from '../runtime-state.js';

export interface RouteState {
  event?: FlightEvent;
}

export interface RouteStreams {
  active: number;
  cleanups: Set<() => void>;
}

export interface RouteEnv {
  request: IncomingMessage;
  response: ServerResponse;
  path: string;
  requestUrl: URL;
  address: AddressInfo;
  policy: string | undefined;
  externalContext: Pick<FlightEvent, 'externalTaskId' | 'externalNodeId'>;
  state: RouteState;
  reply: (status: number, value: unknown) => Promise<void>;
  send: (response: ServerResponse, status: number, value: unknown) => void;
  sendPng: (response: ServerResponse, status: number, value: Buffer) => void;
  body: (request: IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown>>;
  manager: BrowserManager;
  activity: InstanceActivityTracker;
  containers: NodeRegistry;
  flight: FlightRecorder;
  personas: PersonaManager;
  checkpoints: PersonaCheckpointManager;
  handoffs: HandoffManager;
  personaInstanceIds: Map<string, string>;
  instancePersonaIds: Map<string, string>;
  instanceNetns: Map<string, string>;
  runtimeState: RuntimeStateStore;
  managerEvents: EventEmitter;
  wsTickets: WsTicketStore;
  nodeMetrics: () => Promise<Record<string, unknown>>;
  refreshCapabilities: () => Promise<import('../context.js').NodeCapabilities>;
  assertCapacity: () => Promise<void>;
  capacityErrorBody: ServiceContext['capacityErrorBody'];
  touchInstance: (id: string) => void;
  releasePersonaInstance: (instanceId: string) => Promise<void>;
  launchManagedInstance: (config: import('../../index.js').BrowserConfig | undefined, meta: LaunchManagedMeta) => Promise<BrowserInstance>;
  profileRoot: string;
  profileIdPattern: RegExp;
  preparePersonaNetns: typeof import('../netns.js').preparePersonaNetns;
  destroyNetns: typeof import('../netns.js').destroyNetns;
  lookupGeoIp: typeof import('../../geoip.js').lookupGeoIp;
  applyExternalInput: (event: FlightEvent | undefined, input: Record<string, unknown>) => void;
  streams: RouteStreams;
  automatic: boolean;
  activeRequests: () => number;
  stop: () => Promise<void>;
  bodyDefaultMaxBytes: number;
  bodyRouteMaxBytes?: number;
}

export type RouteHandler = (env: RouteEnv) => Promise<boolean>;
