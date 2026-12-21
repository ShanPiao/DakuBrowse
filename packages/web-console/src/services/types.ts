import type { Endpoint } from '../stores/endpoints';

export interface HealthResult {
  status?: string;
  pid?: number;
  automatic?: boolean;
}

export interface NodeMetrics {
  cpuLoad1m: number;
  memAvailableMb: number;
  memTotalMb: number;
  activeInstances: number;
  maxInstances: number;
  idleTtlMs: number;
}

export interface InstanceSummary {
  id: string;
  kind?: string;
  connected?: boolean;
  pageCount?: number;
  stealth?: { userAgent?: string };
}

export interface ContainerSummary {
  id: string;
  name?: string;
  image?: string;
  state?: string;
  kind?: string;
}

export interface RuntimeSnapshot {
  instances: InstanceSummary[];
  containers: ContainerSummary[];
}

export interface BrowserTab {
  tabId: string;
  url: string;
  title: string;
  active: boolean;
}

export interface TabSnapshot {
  tabs: BrowserTab[];
  activeTabId?: string;
  reset?: boolean;
}

export interface NavigateResult {
  url: string;
  title: string;
  status: number | null;
}

export type BrowserNavAction = 'back' | 'forward' | 'reload';

export interface Persona {
  id: string;
  label: string;
  locale: string;
  timezone: string;
  egress: { mode: string; country: string; endpoint?: string };
}

export interface PersonaCheckpoint {
  ckptId: string;
  personaId: string;
  label?: string;
  createdAt: string;
  sha256: string;
  sizeBytes: number;
}

export interface Handoff {
  handoffId: string;
  instanceId: string;
  status: 'pending' | 'resumed' | 'aborted' | 'timed_out';
  reason: string;
  createdAt: string;
  expiresAt: string;
  timeoutMs?: number;
  note?: string;
  resolvedAt?: string;
}

export interface PersonaCreatePayload {
  label: string;
  engineMajor: number;
  locale: string;
  acceptLanguage: string;
  timezone: string;
  egress: {
    mode: 'proxy' | 'netns-tun';
    country: string;
    sticky: boolean;
    endpoint?: string;
  };
}

export interface CheckResult {
  ok: boolean;
  checks?: Array<{ name: string; ok: boolean; detail?: string }>;
  errors?: string[];
  networkIsolation?: string;
}

export interface LaunchPersonaOptions {
  headless: boolean;
  geoip?: boolean;
}

export interface LaunchPersonaResult {
  instance: { id: string };
}

export interface FlightEvent {
  type?: string;
  at?: string;
  action?: string;
  route?: string;
  status?: number;
  personaId?: string;
  instanceId?: string;
  externalTaskId?: string;
  externalNodeId?: string;
  result?: Record<string, unknown>;
  tabs?: BrowserTab[];
  activeTabId?: string;
}

export interface SseFilter {
  externalTaskId?: string;
  externalNodeId?: string;
}

export type SseStatus = 'connecting' | 'open' | 'retrying' | 'closed';

export interface ScreencastSession {
  send(message: Record<string, unknown>): void;
  close(): void;
}

export interface ScreencastHandlers {
  onStatus(status: string): void;
  onFrame(base64Jpeg: string): void;
}

export interface PtySession {
  sendInput(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

export interface PtyHandlers {
  onStatus(status: string): void;
  onData(chunk: string | Uint8Array): void;
}

export interface GatewayTunnel {
  id: string;
  host: string;
  username: string;
  remotePort: number;
  localUrl: string;
  hostHash?: string;
  status: string;
}

export interface TunnelCreatePayload {
  host: string;
  port: number;
  username: string;
  privateKeyPath: string;
  remotePort: number;
  hostHash?: string;
}

/**
 * Decoupled control-plane port. UI components only depend on this contract,
 * never on raw HTTP paths, WebSockets, or Manager transport internals.
 */
export interface ControlPlaneAdapter {
  health(endpoint: Endpoint): Promise<HealthResult>;
  getNodeMetrics(endpoint: Endpoint): Promise<NodeMetrics>;
  getRuntime(endpoint: Endpoint): Promise<RuntimeSnapshot>;
  listPersonas(endpoint: Endpoint): Promise<Persona[]>;
  createPersona(endpoint: Endpoint, payload: PersonaCreatePayload): Promise<Persona>;
  validatePersona(endpoint: Endpoint, id: string): Promise<CheckResult>;
  auditPersona(endpoint: Endpoint, id: string): Promise<CheckResult>;
  launchPersona(endpoint: Endpoint, id: string, options: LaunchPersonaOptions): Promise<LaunchPersonaResult>;
  listCheckpoints(endpoint: Endpoint, personaId: string): Promise<PersonaCheckpoint[]>;
  createCheckpoint(endpoint: Endpoint, personaId: string, label?: string): Promise<PersonaCheckpoint>;
  restoreCheckpoint(endpoint: Endpoint, personaId: string, ckptId: string): Promise<PersonaCheckpoint>;
  cloneCheckpoint(endpoint: Endpoint, personaId: string, ckptId: string, label?: string): Promise<Persona>;
  deleteCheckpoint(endpoint: Endpoint, personaId: string, ckptId: string): Promise<void>;
  listHandoffs(endpoint: Endpoint): Promise<Handoff[]>;
  resolveHandoff(endpoint: Endpoint, instanceId: string, handoffId: string, decision: 'resume' | 'abort'): Promise<Handoff>;
  navigate(endpoint: Endpoint, instanceId: string, url: string): Promise<NavigateResult>;
  navigateAction(endpoint: Endpoint, instanceId: string, action: BrowserNavAction): Promise<{ action: string; url: string; title: string }>;
  listTabs(endpoint: Endpoint, instanceId: string): Promise<BrowserTab[]>;
  createTab(endpoint: Endpoint, instanceId: string, url?: string): Promise<TabSnapshot>;
  activateTab(endpoint: Endpoint, instanceId: string, tabId: string): Promise<TabSnapshot>;
  closeTab(endpoint: Endpoint, instanceId: string, tabId: string): Promise<TabSnapshot>;
  subscribeEvents(
    endpoint: Endpoint,
    filter: SseFilter,
    onEvent: (event: FlightEvent) => void,
    onStatus?: (status: SseStatus) => void
  ): () => void;
  openScreencast(endpoint: Endpoint, instanceId: string, handlers: ScreencastHandlers): Promise<ScreencastSession>;
  openPty(endpoint: Endpoint, containerId: string, handlers: PtyHandlers): Promise<PtySession>;
}

/**
 * Decoupled local/remote SSH tunnel gateway port. Supports same-origin hosting
 * as well as fully standalone frontend deployments with a custom gateway URL.
 */
export interface GatewayAdapter {
  listTunnels(): Promise<GatewayTunnel[]>;
  createTunnel(payload: TunnelCreatePayload): Promise<{ id?: string; localUrl: string; hostHash?: string }>;
  closeTunnel(id: string): Promise<void>;
}
