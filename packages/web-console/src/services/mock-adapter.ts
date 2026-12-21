import type {
  BrowserNavAction, BrowserTab, CheckResult, ControlPlaneAdapter, FlightEvent, GatewayAdapter, GatewayTunnel, Handoff,
  Persona, PersonaCheckpoint, PersonaCreatePayload, PtyHandlers, PtySession, ScreencastHandlers, ScreencastSession, TabSnapshot
} from './types';

function makeDemoJpeg(frameIndex: number): Promise<string> {
  const canvas = document.createElement('canvas');
  canvas.width = 960;
  canvas.height = 600;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#0c0f16';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#151a24';
    ctx.fillRect(0, 0, canvas.width, 40);
    ctx.fillStyle = '#94a3b8';
    ctx.font = '13px monospace';
    ctx.fillText('https://demo.dakubrowse.local/session · MB-0002 isolated', 20, 25);
    ctx.fillStyle = '#38bdf8';
    ctx.font = 'bold 26px sans-serif';
    ctx.fillText('Standalone Frontend Demo Mode', 40, 120);
    ctx.fillStyle = '#cbd5e1';
    ctx.font = '15px sans-serif';
    ctx.fillText('Running with zero backend via ControlPlaneAdapter (?demo=1).', 40, 158);
    ctx.fillStyle = '#34d399';
    ctx.font = '14px monospace';
    ctx.fillText(`Simulated CDP frame #${frameIndex} · ${new Date().toISOString()}`, 40, 200);
  }
  const url = canvas.toDataURL('image/jpeg', 0.72);
  return Promise.resolve(url.slice(url.indexOf(',') + 1));
}

export function createMockAdapters(): { controlPlane: ControlPlaneAdapter; gateway: GatewayAdapter } {
  let personas: Persona[] = [
    {
      id: 'persona-demo-us-01',
      label: 'Research profile (Demo)',
      locale: 'en-US',
      timezone: 'America/Los_Angeles',
      egress: { mode: 'proxy', country: 'US', endpoint: 'http://127.0.0.1:1080' }
    },
    {
      id: 'persona-demo-jp-02',
      label: 'Tokyo node (Demo)',
      locale: 'ja-JP',
      timezone: 'Asia/Tokyo',
      egress: { mode: 'proxy', country: 'JP', endpoint: 'http://127.0.0.1:1081' }
    }
  ];
  let instances = [{ id: 'demo-inst-84738e0a', kind: 'chromium', connected: true, pageCount: 1 }];
  const containers = [{ id: 'demo-ctr-alpine322', name: 'sandbox-alpine', image: 'alpine:3.22', state: 'running' }];
  let checkpoints: Record<string, PersonaCheckpoint[]> = {
    'persona-demo-us-01': [{
      ckptId: 'ckpt_0123456789abcdef', personaId: 'persona-demo-us-01', label: 'baseline',
      createdAt: new Date().toISOString(), sha256: 'a'.repeat(64), sizeBytes: 1_250_000
    }]
  };
  let handoffs: Handoff[] = [{
    handoffId: 'hoff_0123456789abcdef', instanceId: 'demo-inst-84738e0a', status: 'pending',
    reason: 'Complete the 2FA prompt in the live stage', createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 300_000).toISOString(), timeoutMs: 300_000
  }];
  const nextCheckpoint = (personaId: string, label?: string): PersonaCheckpoint => ({
    ckptId: `ckpt_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`, personaId,
    ...(label ? { label } : {}), createdAt: new Date().toISOString(),
    sha256: 'b'.repeat(64), sizeBytes: 640_000 + Math.floor(Math.random() * 900_000)
  });
  let tunnels: GatewayTunnel[] = [
    {
      id: 'demo-tunnel-1',
      host: 'sg-vps.example',
      username: 'mybrowser',
      remotePort: 43123,
      localUrl: 'http://127.0.0.1:49152',
      status: 'open'
    }
  ];
  const listeners = new Set<(event: FlightEvent) => void>();
  const emit = (event: FlightEvent) => {
    const stamped = { at: new Date().toISOString(), status: 200, ...event };
    for (const listener of listeners) listener(stamped);
  };

  interface DemoTab extends BrowserTab {
    history: string[];
    historyIndex: number;
  }
  const demoTitle = (url: string) => {
    if (!url || url === 'about:blank') return '';
    try { return new URL(url).hostname; } catch { return url; }
  };
  const tabsByInstance = new Map<string, DemoTab[]>();
  const tabsFor = (instanceId: string): DemoTab[] => {
    let tabs = tabsByInstance.get(instanceId);
    if (!tabs) {
      tabs = [{ tabId: `tab-${crypto.randomUUID().slice(0, 8)}`, url: 'about:blank', title: '', active: true, history: ['about:blank'], historyIndex: 0 }];
      tabsByInstance.set(instanceId, tabs);
    }
    return tabs;
  };
  const tabsSnapshot = (tabs: DemoTab[]): TabSnapshot => ({
    tabs: tabs.map(({ tabId, url, title, active }) => ({ tabId, url, title, active })),
    activeTabId: tabs.find(tab => tab.active)?.tabId
  });
  const emitTabs = (instanceId: string, tabs = tabsFor(instanceId)) => {
    const snapshot = tabsSnapshot(tabs);
    emit({ type: 'tabs_updated', instanceId, tabs: snapshot.tabs, activeTabId: snapshot.activeTabId });
  };
  const activeTab = (tabs: DemoTab[]) => tabs.find(tab => tab.active) ?? tabs[0];
  const goTo = (tab: DemoTab, url: string) => {
    tab.url = url;
    tab.title = demoTitle(url);
    tab.history = tab.history.slice(0, tab.historyIndex + 1);
    tab.history.push(url);
    tab.historyIndex = tab.history.length - 1;
  };

  const controlPlane: ControlPlaneAdapter = {
    health: async () => ({ status: 'ok', pid: 4242, automatic: false }),
    getNodeMetrics: async () => ({
      cpuLoad1m: 0.36,
      memAvailableMb: 5840,
      memTotalMb: 8192,
      activeInstances: instances.length,
      maxInstances: 6,
      idleTtlMs: 900_000
    }),
    getRuntime: async () => ({ instances: [...instances], containers: [...containers] }),
    listPersonas: async () => [...personas],
    createPersona: async (_endpoint, payload: PersonaCreatePayload) => {
      const created: Persona = {
        id: `persona-${crypto.randomUUID().slice(0, 12)}`,
        label: payload.label,
        locale: payload.locale,
        timezone: payload.timezone,
        egress: { mode: payload.egress.mode, country: payload.egress.country, endpoint: payload.egress.endpoint }
      };
      personas = [created, ...personas];
      emit({ type: 'flight', action: 'persona_create', personaId: created.id });
      return created;
    },
    validatePersona: async (_endpoint, id): Promise<CheckResult> => {
      emit({ type: 'flight', action: 'persona_validate', personaId: id });
      return {
        ok: true,
        networkIsolation: 'demo-sandbox',
        checks: [
          { name: 'uuid', ok: true, detail: id },
          { name: 'locale-timezone', ok: true, detail: 'aligned' },
          { name: 'egress-sticky', ok: true, detail: 'verified (demo)' }
        ]
      };
    },
    auditPersona: async (_endpoint, id): Promise<CheckResult> => {
      emit({ type: 'flight', action: 'persona_audit', personaId: id });
      return {
        ok: true,
        networkIsolation: 'demo-sandbox',
        checks: [
          { name: 'mb0002-coverage', ok: true, detail: 'webdriver, canvas, audio, ua-ch' },
          { name: 'dns-leak', ok: true, detail: 'isolated' }
        ]
      };
    },
    launchPersona: async (_endpoint, id) => {
      const nextId = `demo-inst-${crypto.randomUUID().slice(0, 8)}`;
      instances = [{ id: nextId, kind: 'chromium', connected: true, pageCount: 1 }, ...instances];
      emit({ type: 'flight', action: 'persona_launch', personaId: id, instanceId: nextId, externalTaskId: 'demo-task-01' });
      return { instance: { id: nextId } };
    },
    listCheckpoints: async (_endpoint, personaId) => [...(checkpoints[personaId] ?? [])],
    createCheckpoint: async (_endpoint, personaId, label) => {
      const checkpoint = nextCheckpoint(personaId, label);
      checkpoints = { ...checkpoints, [personaId]: [checkpoint, ...(checkpoints[personaId] ?? [])] };
      emit({ type: 'flight', action: 'persona_checkpoint_create', personaId, result: { ckptId: checkpoint.ckptId } });
      return checkpoint;
    },
    restoreCheckpoint: async (_endpoint, personaId, ckptId) => {
      const checkpoint = (checkpoints[personaId] ?? []).find(item => item.ckptId === ckptId);
      if (!checkpoint) throw new Error('Checkpoint not found');
      emit({ type: 'flight', action: 'persona_checkpoint_restore', personaId, result: { ckptId } });
      return checkpoint;
    },
    cloneCheckpoint: async (_endpoint, personaId, _ckptId, label) => {
      const source = personas.find(item => item.id === personaId);
      if (!source) throw new Error('Persona not found');
      const created: Persona = {
        ...source, id: `persona-${crypto.randomUUID().slice(0, 12)}`,
        label: label || `${source.label} clone`
      };
      personas = [created, ...personas];
      checkpoints = { ...checkpoints, [created.id]: checkpoints[personaId] ?? [] };
      emit({ type: 'flight', action: 'persona_checkpoint_clone', personaId, instanceId: created.id });
      return created;
    },
    deleteCheckpoint: async (_endpoint, personaId, ckptId) => {
      checkpoints = { ...checkpoints, [personaId]: (checkpoints[personaId] ?? []).filter(item => item.ckptId !== ckptId) };
      emit({ type: 'flight', action: 'persona_checkpoint_delete', personaId, result: { ckptId } });
    },
    listHandoffs: async () => [...handoffs],
    resolveHandoff: async (_endpoint, instanceId, handoffId, decision) => {
      const current = handoffs.find(item => item.handoffId === handoffId && item.instanceId === instanceId);
      if (!current) throw new Error('Handoff not found');
      const resolved: Handoff = {
        ...current, status: decision === 'resume' ? 'resumed' : 'aborted', resolvedAt: new Date().toISOString()
      };
      handoffs = handoffs.filter(item => item.handoffId !== handoffId);
      emit({ type: 'flight', action: 'human_handoff_resolved', instanceId, result: {
        handoffId, decision, status: resolved.status
      } });
      return resolved;
    },
    navigate: async (_endpoint, instanceId, url) => {
      const tab = activeTab(tabsFor(instanceId));
      goTo(tab, url);
      emitTabs(instanceId);
      return { url: tab.url, title: tab.title, status: 200 };
    },
    navigateAction: async (_endpoint, instanceId, action: BrowserNavAction) => {
      const tabs = tabsFor(instanceId);
      const tab = activeTab(tabs);
      if (action === 'back' && tab.historyIndex > 0) tab.historyIndex--;
      else if (action === 'forward' && tab.historyIndex < tab.history.length - 1) tab.historyIndex++;
      if (action !== 'reload') {
        tab.url = tab.history[tab.historyIndex] ?? 'about:blank';
        tab.title = demoTitle(tab.url);
      }
      emitTabs(instanceId);
      return { action, url: tab.url, title: tab.title };
    },
    listTabs: async (_endpoint, instanceId) => tabsSnapshot(tabsFor(instanceId)).tabs,
    createTab: async (_endpoint, instanceId, url?) => {
      const tabs = tabsFor(instanceId);
      for (const tab of tabs) tab.active = false;
      const created: DemoTab = {
        tabId: `tab-${crypto.randomUUID().slice(0, 8)}`, url: 'about:blank', title: '', active: true,
        history: ['about:blank'], historyIndex: 0
      };
      if (url?.trim()) goTo(created, url.trim());
      tabs.push(created);
      emitTabs(instanceId);
      return tabsSnapshot(tabs);
    },
    activateTab: async (_endpoint, instanceId, tabId) => {
      const tabs = tabsFor(instanceId);
      const target = tabs.find(tab => tab.tabId === tabId);
      if (!target) throw new Error('Tab not found');
      for (const tab of tabs) tab.active = tab === target;
      emitTabs(instanceId);
      return tabsSnapshot(tabs);
    },
    closeTab: async (_endpoint, instanceId, tabId) => {
      const tabs = tabsFor(instanceId);
      const target = tabs.find(tab => tab.tabId === tabId);
      if (!target) throw new Error('Tab not found');
      let reset = false;
      if (tabs.length <= 1) {
        target.url = 'about:blank';
        target.title = '';
        target.active = true;
        target.history = ['about:blank'];
        target.historyIndex = 0;
        reset = true;
      } else {
        const index = tabs.indexOf(target);
        tabs.splice(index, 1);
        if (target.active) {
          const next = tabs[Math.min(index, tabs.length - 1)];
          next.active = true;
        }
      }
      emitTabs(instanceId);
      return { ...tabsSnapshot(tabs), reset };
    },
    subscribeEvents: (_endpoint, filter, onEvent, onStatus) => {
      onStatus?.('open');
      const wrapped = (event: FlightEvent) => {
        if (filter.externalTaskId && event.externalTaskId !== filter.externalTaskId) return;
        onEvent(event);
      };
      listeners.add(wrapped);
      const seedTimer = window.setTimeout(() => {
        wrapped({
          type: 'flight',
          action: 'persona_launch',
          instanceId: instances[0]?.id,
          externalTaskId: 'demo-task-01',
          status: 200,
          at: new Date().toISOString()
        });
      }, 120);
      return () => {
        window.clearTimeout(seedTimer);
        listeners.delete(wrapped);
        onStatus?.('closed');
      };
    },
    openScreencast: async (_endpoint, _instanceId, handlers: ScreencastHandlers): Promise<ScreencastSession> => {
      let frame = 1;
      handlers.onStatus('live');
      void makeDemoJpeg(frame++).then(data => handlers.onFrame(data));
      const timer = window.setInterval(() => {
        void makeDemoJpeg(frame++).then(data => handlers.onFrame(data));
      }, 1500);
      return {
        send: () => undefined,
        close: () => {
          window.clearInterval(timer);
          handlers.onStatus('closed');
        }
      };
    },
    openPty: async (_endpoint, containerId, handlers: PtyHandlers): Promise<PtySession> => {
      handlers.onStatus('live');
      handlers.onData(`DakuBrowse standalone demo shell (${containerId})\r\n$ `);
      return {
        sendInput: (data: string) => handlers.onData(data === '\r' ? '\r\n$ ' : data),
        resize: () => undefined,
        close: () => handlers.onStatus('closed')
      };
    }
  };

  const gateway: GatewayAdapter = {
    listTunnels: async () => [...tunnels],
    createTunnel: async (payload) => {
      const created: GatewayTunnel = {
        id: crypto.randomUUID(),
        host: payload.host,
        username: payload.username,
        remotePort: payload.remotePort,
        localUrl: `http://127.0.0.1:${49200 + tunnels.length}`,
        status: 'open'
      };
      tunnels = [...tunnels, created];
      return { id: created.id, localUrl: created.localUrl };
    },
    closeTunnel: async (id) => {
      tunnels = tunnels.filter(item => item.id !== id);
    }
  };

  return { controlPlane, gateway };
}
