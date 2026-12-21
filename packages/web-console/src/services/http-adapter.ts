import { apiFetch, createWsTicket, fetchNodeMetrics, wsUrl } from '../lib/api';
import { subscribeEvents as openSse } from '../lib/sse';
import type { Endpoint } from '../stores/endpoints';
import type {
  BrowserNavAction, BrowserTab, CheckResult, ControlPlaneAdapter, FlightEvent, GatewayAdapter, GatewayTunnel, Handoff,
  HealthResult, LaunchPersonaOptions, LaunchPersonaResult, NavigateResult, Persona, PersonaCheckpoint, PersonaCreatePayload,
  PtyHandlers, PtySession, RuntimeSnapshot, ScreencastHandlers, ScreencastSession,
  SseFilter, SseStatus, TabSnapshot, TunnelCreatePayload
} from './types';

function gatewayEndpoint(baseUrl: string, path: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  return clean ? `${clean}${path}` : path;
}

export function createHttpControlPlaneAdapter(): ControlPlaneAdapter {
  return {
    health: (endpoint: Endpoint) => apiFetch<HealthResult>(endpoint, '/v1/health'),
    getNodeMetrics: (endpoint: Endpoint) => fetchNodeMetrics(endpoint),
    getRuntime: async (endpoint: Endpoint) => {
      const result = await apiFetch<RuntimeSnapshot>(endpoint, '/v1/instances');
      return { instances: result.instances ?? [], containers: result.containers ?? [] };
    },
    listPersonas: async (endpoint: Endpoint) =>
      (await apiFetch<{ personas: Persona[] }>(endpoint, '/v1/personas')).personas ?? [],
    createPersona: async (endpoint: Endpoint, payload: PersonaCreatePayload) =>
      (await apiFetch<{ persona: Persona }>(endpoint, '/v1/personas', {
        method: 'POST',
        body: JSON.stringify(payload)
      })).persona,
    validatePersona: async (endpoint: Endpoint, id: string) =>
      (await apiFetch<{ report: CheckResult }>(endpoint, `/v1/personas/${encodeURIComponent(id)}/validate`, {
        method: 'POST'
      })).report,
    auditPersona: async (endpoint: Endpoint, id: string) =>
      (await apiFetch<{ report: CheckResult }>(endpoint, `/v1/personas/${encodeURIComponent(id)}/audit`, {
        method: 'POST'
      })).report,
    launchPersona: (endpoint: Endpoint, id: string, options: LaunchPersonaOptions) =>
      apiFetch<LaunchPersonaResult>(endpoint, `/v1/personas/${encodeURIComponent(id)}/launch`, {
        method: 'POST',
        body: JSON.stringify({ headless: options.headless, ...(options.geoip ? { geoip: true } : {}) })
      }),
    listCheckpoints: async (endpoint: Endpoint, personaId: string) =>
      (await apiFetch<{ checkpoints: PersonaCheckpoint[] }>(
        endpoint, `/v1/personas/${encodeURIComponent(personaId)}/checkpoints`
      )).checkpoints ?? [],
    createCheckpoint: async (endpoint: Endpoint, personaId: string, label?: string) =>
      (await apiFetch<{ checkpoint: PersonaCheckpoint }>(
        endpoint, `/v1/personas/${encodeURIComponent(personaId)}/checkpoints`, {
          method: 'POST', body: JSON.stringify(label ? { label } : {})
        }
      )).checkpoint,
    restoreCheckpoint: async (endpoint: Endpoint, personaId: string, ckptId: string) =>
      (await apiFetch<{ checkpoint: PersonaCheckpoint }>(
        endpoint, `/v1/personas/${encodeURIComponent(personaId)}/checkpoints/${encodeURIComponent(ckptId)}/restore`, {
          method: 'POST', body: '{}'
        }
      )).checkpoint,
    cloneCheckpoint: async (endpoint: Endpoint, personaId: string, ckptId: string, label?: string) =>
      (await apiFetch<{ persona: Persona }>(
        endpoint, `/v1/personas/${encodeURIComponent(personaId)}/checkpoints/${encodeURIComponent(ckptId)}/clone`, {
          method: 'POST', body: JSON.stringify(label ? { label } : {})
        }
      )).persona,
    deleteCheckpoint: async (endpoint: Endpoint, personaId: string, ckptId: string) => {
      await apiFetch(endpoint, `/v1/personas/${encodeURIComponent(personaId)}/checkpoints/${encodeURIComponent(ckptId)}`, {
        method: 'DELETE'
      });
    },
    listHandoffs: async (endpoint: Endpoint) =>
      (await apiFetch<{ handoffs: Handoff[] }>(endpoint, '/v1/handoffs')).handoffs ?? [],
    resolveHandoff: (endpoint: Endpoint, instanceId: string, handoffId: string, decision: 'resume' | 'abort') =>
      apiFetch<Handoff>(
        endpoint, `/v1/instances/${encodeURIComponent(instanceId)}/handoff/${encodeURIComponent(handoffId)}/resolve`, {
          method: 'POST', body: JSON.stringify({ decision })
        }
      ),
    navigate: (endpoint: Endpoint, instanceId: string, url: string) =>
      apiFetch<NavigateResult>(endpoint, `/v1/instances/${encodeURIComponent(instanceId)}/navigate`, {
        method: 'POST', body: JSON.stringify({ url })
      }),
    navigateAction: (endpoint: Endpoint, instanceId: string, action: BrowserNavAction) =>
      apiFetch(endpoint, `/v1/instances/${encodeURIComponent(instanceId)}/nav`, {
        method: 'POST', body: JSON.stringify({ action })
      }),
    listTabs: async (endpoint: Endpoint, instanceId: string) =>
      (await apiFetch<{ tabs: BrowserTab[] }>(
        endpoint, `/v1/instances/${encodeURIComponent(instanceId)}/tabs`
      )).tabs ?? [],
    createTab: async (endpoint: Endpoint, instanceId: string, url?: string): Promise<TabSnapshot> => {
      const result = await apiFetch<{ tab: BrowserTab; tabs: BrowserTab[] }>(
        endpoint, `/v1/instances/${encodeURIComponent(instanceId)}/tabs`, {
          method: 'POST', body: JSON.stringify(url ? { url } : {})
        });
      return { tabs: result.tabs ?? [], activeTabId: result.tab?.tabId };
    },
    activateTab: async (endpoint: Endpoint, instanceId: string, tabId: string): Promise<TabSnapshot> => {
      const result = await apiFetch<{ tab: BrowserTab; tabs: BrowserTab[] }>(
        endpoint, `/v1/instances/${encodeURIComponent(instanceId)}/tabs/${encodeURIComponent(tabId)}/activate`, {
          method: 'POST', body: '{}'
        });
      return { tabs: result.tabs ?? [], activeTabId: result.tab?.tabId };
    },
    closeTab: async (endpoint: Endpoint, instanceId: string, tabId: string): Promise<TabSnapshot> => {
      const result = await apiFetch<{ tabs: BrowserTab[]; reset?: boolean }>(
        endpoint, `/v1/instances/${encodeURIComponent(instanceId)}/tabs/${encodeURIComponent(tabId)}`, {
          method: 'DELETE'
        });
      return {
        tabs: result.tabs ?? [],
        reset: result.reset,
        activeTabId: result.tabs?.find(tab => tab.active)?.tabId
      };
    },
    subscribeEvents: (
      endpoint: Endpoint,
      filter: SseFilter,
      onEvent: (event: FlightEvent) => void,
      onStatus?: (status: SseStatus) => void
    ) => openSse(endpoint, filter, event => onEvent(event as FlightEvent), onStatus),

    openScreencast: async (
      endpoint: Endpoint,
      instanceId: string,
      handlers: ScreencastHandlers
    ): Promise<ScreencastSession> => {
      let closed = false;
      const ticket = await createWsTicket(endpoint);
      const socket = new WebSocket(wsUrl(endpoint, `/v1/instances/${encodeURIComponent(instanceId)}/screencast`, ticket));
      socket.onopen = () => handlers.onStatus('live');
      socket.onclose = () => { if (!closed) handlers.onStatus('closed'); };
      socket.onerror = () => { if (!closed) handlers.onStatus('error'); };
      socket.onmessage = event => {
        if (closed) return;
        try {
          const message = JSON.parse(String(event.data)) as { type?: string; data?: string };
          if (message.type === 'frame' && message.data) handlers.onFrame(message.data);
        } catch { /* ignore malformed frame */ }
      };
      return {
        send(message: Record<string, unknown>) {
          if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
        },
        close() {
          closed = true;
          socket.close();
        }
      };
    },

    openPty: async (
      endpoint: Endpoint,
      containerId: string,
      handlers: PtyHandlers
    ): Promise<PtySession> => {
      let closed = false;
      const ticket = await createWsTicket(endpoint);
      const socket = new WebSocket(wsUrl(endpoint, `/v1/containers/${encodeURIComponent(containerId)}/pty`, ticket));
      socket.binaryType = 'arraybuffer';
      socket.onopen = () => handlers.onStatus('live');
      socket.onclose = () => { if (!closed) handlers.onStatus('closed'); };
      socket.onerror = () => { if (!closed) handlers.onStatus('error'); };
      socket.onmessage = event => {
        if (closed) return;
        if (typeof event.data === 'string') handlers.onData(event.data);
        else handlers.onData(new Uint8Array(event.data as ArrayBuffer));
      };
      return {
        sendInput(data: string) {
          if (socket.readyState === WebSocket.OPEN) socket.send(data);
        },
        resize(cols: number, rows: number) {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: 'resize', cols, rows }));
          }
        },
        close() {
          closed = true;
          socket.close();
        }
      };
    }
  };
}

export function createHttpGatewayAdapter(
  getBaseUrl: () => string,
  getSecret: () => string = () => ''
): GatewayAdapter {
  const secretHeaders = (): Record<string, string> => {
    const secret = getSecret();
    return secret ? { 'X-MyBrowser-Gateway-Secret': secret } : {};
  };
  return {
    listTunnels: async () => {
      const response = await fetch(gatewayEndpoint(getBaseUrl(), '/gateway/tunnels'), {
        headers: secretHeaders()
      });
      if (!response.ok) throw new Error('gateway unavailable');
      return ((await response.json()) as { tunnels?: GatewayTunnel[] }).tunnels ?? [];
    },
    createTunnel: async (payload: TunnelCreatePayload) => {
      const response = await fetch(gatewayEndpoint(getBaseUrl(), '/gateway/tunnels'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...secretHeaders() },
        body: JSON.stringify(payload)
      });
      const result = (await response.json()) as { id?: string; localUrl?: string; hostHash?: string; error?: string };
      if (!response.ok || !result.localUrl) {
        throw new Error(result.error ?? `Gateway HTTP ${response.status}`);
      }
      return { id: result.id, localUrl: result.localUrl, hostHash: result.hostHash };
    },
    closeTunnel: async (id: string) => {
      await fetch(gatewayEndpoint(getBaseUrl(), `/gateway/tunnels/${encodeURIComponent(id)}`), {
        method: 'DELETE', headers: secretHeaders()
      });
    }
  };
}
