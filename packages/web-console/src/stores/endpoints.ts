import { createSignal } from 'solid-js';
import { clearStoredToken, isDesktopApp, loadStoredToken, persistToken } from '../lib/token-vault';

export type EndpointKind = 'local' | 'wsl2' | 'ssh';

export interface Endpoint {
  id: string;
  label: string;
  kind: EndpointKind;
  baseUrl: string;
  /** Memory-only signal. Desktop builds mirror it into the OS keychain. */
  token: string;
}

const STORAGE_KEY = 'mybrowser.console.endpoints.v1';

interface Bookmark { id: string; label: string; kind: EndpointKind; baseUrl: string }

function initialEndpoints(): Endpoint[] {
  const query = new URLSearchParams(window.location.search);
  if (query.get('demo') === '1') {
    return [
      { id: 'demo-local', label: 'Local (Demo)', kind: 'local', baseUrl: 'http://127.0.0.1:43123', token: 'demo-memory-token' },
      { id: 'demo-vps', label: 'VPS sg-node-01', kind: 'ssh', baseUrl: 'http://127.0.0.1:49152', token: 'demo-memory-token' }
    ];
  }
  const seeded: Array<[string, string, EndpointKind, string | null]> = [
    ['local', 'Local', 'local', query.get('local')],
    ['wsl2', 'WSL2', 'wsl2', query.get('wsl')],
    ['vps', 'Remote VPS (SSH tunnel)', 'ssh', query.get('vps')]
  ];
  let bookmarks: Bookmark[] = [];
  try {
    const raw = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '[]') as unknown;
    if (Array.isArray(raw)) {
      bookmarks = raw.filter((item): item is Bookmark => Boolean(item && typeof item === 'object'
        && typeof (item as Bookmark).id === 'string' && typeof (item as Bookmark).label === 'string'
        && typeof (item as Bookmark).baseUrl === 'string'
        && ['local', 'wsl2', 'ssh'].includes(String((item as Bookmark).kind))));
    }
  } catch { bookmarks = []; }
  if (bookmarks.length) return bookmarks.map(item => ({ ...item, token: '' }));
  return seeded.map(([id, label, kind, baseUrl]) => ({ id, label, kind, baseUrl: baseUrl ?? '', token: '' })).filter(item => item.baseUrl);
}

const [endpoints, setEndpoints] = createSignal<Endpoint[]>(initialEndpoints());
const [activeId, setActiveIdSignal] = createSignal<string>(endpoints()[0]?.id ?? '');
const tokenTimers = new Map<string, number>();

async function hydrateStoredToken(id: string): Promise<void> {
  if (!isDesktopApp()) return;
  const endpoint = endpoints().find(item => item.id === id);
  if (!endpoint || endpoint.token) return;
  try {
    const token = await loadStoredToken(id);
    if (token) {
      setEndpoints(list => list.map(item => item.id === id && !item.token ? { ...item, token } : item));
    }
  } catch { /* keychain can be unavailable on a locked desktop session */ }
}

export function setActiveId(id: string): void {
  setActiveIdSignal(id);
  void hydrateStoredToken(id);
}

function persistBookmarks(): void {
  if (new URLSearchParams(window.location.search).get('demo') === '1') return;
  const bookmarks: Bookmark[] = endpoints().map(({ id, label, kind, baseUrl }) => ({ id, label, kind, baseUrl }));
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(bookmarks));
}

export { endpoints, activeId };

export function activeEndpoint(): Endpoint | undefined {
  return endpoints().find(endpoint => endpoint.id === activeId()) ?? endpoints()[0];
}

export function addEndpoint(input: Omit<Endpoint, 'id' | 'token'>): Endpoint {
  const id = crypto.randomUUID();
  const endpoint: Endpoint = { ...input, id, token: '' };
  setEndpoints(list => [...list, endpoint]);
  setActiveId(id);
  persistBookmarks();
  return endpoint;
}

export function updateEndpoint(id: string, patch: Partial<Pick<Endpoint, 'label' | 'baseUrl' | 'kind'>>): void {
  setEndpoints(list => list.map(endpoint => endpoint.id === id ? { ...endpoint, ...patch } : endpoint));
  persistBookmarks();
}

export function removeEndpoint(id: string): void {
  const timer = tokenTimers.get(id);
  if (timer !== undefined) { window.clearTimeout(timer); tokenTimers.delete(id); }
  setEndpoints(list => list.filter(endpoint => endpoint.id !== id));
  if (activeId() === id) setActiveId(endpoints()[0]?.id ?? '');
  persistBookmarks();
  if (isDesktopApp()) void clearStoredToken(id).catch(() => undefined);
}

/** Browser builds remain memory-only; desktop builds persist through the Rust keychain command. */
export function setEndpointToken(id: string, token: string): void {
  setEndpoints(list => list.map(endpoint => endpoint.id === id ? { ...endpoint, token } : endpoint));
  const timer = tokenTimers.get(id);
  if (timer !== undefined) window.clearTimeout(timer);
  if (!isDesktopApp()) return;
  const next = window.setTimeout(() => {
    tokenTimers.delete(id);
    void persistToken(id, token.trim()).catch(() => undefined);
  }, 200);
  tokenTimers.set(id, next);
}

// Load a desktop-stored token for the initially selected node.
void hydrateStoredToken(activeId());
