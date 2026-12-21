export interface TabState {
  id: string;
  title: string;
  url: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: string;
}

export interface PageRecord {
  url: string;
  title: string;
  visitedAt: number;
}

export interface Bookmark {
  url: string;
  title: string;
  createdAt: number;
}

export interface BrowserState {
  tabs: TabState[];
  activeTabId: string;
  bookmarks: Bookmark[];
  history: PageRecord[];
}

export type BrowserCommand =
  | { type: 'new-tab'; input?: string }
  | { type: 'activate-tab'; id: string }
  | { type: 'close-tab'; id: string }
  | { type: 'navigate'; input: string }
  | { type: 'back' | 'forward' | 'reload' | 'stop' | 'home' | 'toggle-bookmark' | 'clear-history' };

export interface ComponentInfo {
  id: string;
  title: string;
  description: string;
  kind: 'url' | 'process';
  width: number;
  active: boolean;
  status: 'idle' | 'running' | 'error';
  error?: string;
}

export interface ComponentsState {
  components: ComponentInfo[];
  activeId?: string;
  error?: string;
}

export interface BrowserApi {
  initialState(): Promise<BrowserState>;
  command(command: BrowserCommand): Promise<void>;
  setViewport(bounds: { x: number; y: number; width: number; height: number }): void;
  onState(listener: (state: BrowserState) => void): () => void;
  managerState(): Promise<ManagerState>;
  managerActivate(version: string): Promise<ManagerState>;
  managerLaunch(headless: boolean): Promise<ManagerState>;
  managerLaunchRemote(headless: boolean): Promise<ManagerState>;
  managerStop(id: string): Promise<ManagerState>;
  flightEvents(target: 'local' | 'wsl'): Promise<Array<Record<string, unknown>> | undefined>;
  flightKeyframe(name: string, target: 'local' | 'wsl'): Promise<string | undefined>;
  managerPersonas(): Promise<PersonaPublic[]>;
  managerCreatePersona(spec: PersonaCreateInput): Promise<PersonaPublic>;
  managerValidatePersona(id: string): Promise<PersonaValidationResult>;
  managerLaunchPersona(id: string, headless?: boolean): Promise<ManagerState>;
  managerAuditPersona(id: string): Promise<PersonaAuditReport>;
  managerDeletePersona(id: string): Promise<ManagerState>;
  managerLaunchContainer(spec: ContainerSpecInput, source?: ContainerSource): Promise<ManagerState>;
  managerContainerSnapshot(id: string): Promise<ManagerState>;
  managerContainerSnapshots(id: string): Promise<ContainerSnapshot[]>;
  managerContainerRestoreLatest(id: string): Promise<ManagerState>;
  managerContainerRestore(id: string, snapshotId: string): Promise<ManagerState>;
  managerContainerShape(id: string, options: NetworkShapeInput): Promise<ManagerState>;
  componentsState(): Promise<ComponentsState>;
  componentStart(id: string): Promise<ComponentsState>;
  componentStop(): Promise<ComponentsState>;
  onComponents(listener: (state: ComponentsState) => void): () => void;
}

export type ManagedInstance = import('../../../../packages/typescript-sdk/src/index').BrowserInfo;
export type ContainerSource = 'local' | 'wsl';
export type ContainerSpecInput = import('../../../../packages/typescript-sdk/src/node-registry').ContainerSpec;
export interface NetworkShapeInput { delayMs?: number; jitterMs?: number; lossPct?: number; }
export type ManagedContainer = import('../../../../packages/typescript-sdk/src/node-registry').ContainerInfo & { source: ContainerSource };
export type ContainerSnapshot = import('../../../../packages/typescript-sdk/src/node-registry').ContainerSnapshotInfo;
export type PersonaPublic = import('../../../../packages/typescript-sdk/src/persona').PersonaPublic;
export type PersonaCreateInput = import('../../../../packages/typescript-sdk/src/persona').PersonaCreateInput;
export type PersonaValidationResult = import('../../../../packages/typescript-sdk/src/persona').PersonaValidationResult;
export type PersonaAuditReport = import('../../../../packages/typescript-sdk/src/persona').PersonaAuditReport;

export interface ManagerState {
  embedded: { source: 'electron-embedded'; executablePath: string; version: string; electronVersion: string };
  defaultExecutablePath: string;
  binary?: import('../../../../packages/typescript-sdk/src/manager-client').BinaryInfo;
  bundles?: import('../../../../packages/typescript-sdk/src/manager-client').BundleInfo[];
  instances: ManagedInstance[];
  containers?: ManagedContainer[];
  personas?: Array<PersonaPublic & { target?: 'windows' | 'wsl2'; validation?: PersonaValidationResult }>;
  remote?: { available: boolean; error?: string };
  error?: string;
}
