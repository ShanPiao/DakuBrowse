import type { BrowserApi, BrowserState, ComponentsState, ContainerSpecInput, ManagerState, PersonaCreateInput } from '../shared/types';

declare global { interface Window { browserApi: BrowserApi; } }

const api = window.browserApi;
const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const tabsEl = byId<HTMLDivElement>('tabs');
const address = byId<HTMLInputElement>('address');
const startAddress = byId<HTMLInputElement>('start-address');
const viewport = byId<HTMLElement>('viewport');
const startPage = byId<HTMLElement>('start-page');
const libraryPanel = byId<HTMLElement>('library-panel');
const managerPanel = byId<HTMLElement>('manager-panel');
const componentsPanel = byId<HTMLElement>('components-panel');
const libraryList = byId<HTMLElement>('library-list');
const status = byId<HTMLElement>('status');
let state: BrowserState = { tabs: [], activeTabId: '', bookmarks: [], history: [] };
let libraryMode: 'bookmarks' | 'history' = 'bookmarks';
let managerState: ManagerState | null = null;
let componentsState: ComponentsState | null = null;
let editingAddress = false;

function command(type: 'back' | 'forward' | 'reload' | 'stop' | 'home' | 'toggle-bookmark' | 'clear-history'): void {
  void api.command({ type });
}

function activeTab() { return state.tabs.find(tab => tab.id === state.activeTabId); }

function updateViewport(): void {
  const rect = viewport.getBoundingClientRect();
  const panel = !libraryPanel.hidden ? libraryPanel : !managerPanel.hidden ? managerPanel : !componentsPanel.hidden ? componentsPanel : null;
  api.setViewport({ x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width - (panel ? panel.getBoundingClientRect().width : 0)), height: Math.round(rect.height) });
}

function renderComponents(): void {
  const list = byId('components-list');
  byId('components-error').textContent = componentsState?.error ?? '';
  list.replaceChildren();
  if (!componentsState?.components.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = componentsState ? 'No components found. Add JSON manifests under components/.' : 'Loading components…';
    list.append(empty);
    return;
  }
  for (const component of componentsState.components) {
    const item = document.createElement('div');
    item.className = 'manager-item';
    const title = document.createElement('strong');
    title.textContent = `${component.title} · ${component.kind}`;
    const description = document.createElement('span');
    description.textContent = component.description || component.id;
    const statusLine = document.createElement('span');
    statusLine.textContent = `${component.id} · ${component.status}${component.error ? ` · ${component.error}` : ''}`;
    const button = document.createElement('button');
    button.textContent = component.active ? 'Stop' : 'Start';
    button.addEventListener('click', () => {
      button.disabled = true;
      button.textContent = component.active ? 'Stopping…' : 'Starting…';
      const action = component.active ? api.componentStop() : api.componentStart(component.id);
      void action.then(next => { if (next) componentsState = next; renderComponents(); updateViewport(); });
    });
    item.append(title, description, statusLine, button);
    list.append(item);
  }
}

function renderManager(): void {
  const embedded = managerState?.embedded;
  byId('manager-embedded').textContent = embedded
    ? `Desktop tabs · Electron ${embedded.electronVersion} · Chromium ${embedded.version} · ${embedded.executablePath}`
    : '';
  const binary = managerState?.binary;
  byId('manager-binary').textContent = binary
    ? [binary.source, binary.expectedVersion, binary.integrity, binary.defaultExecutablePath,
       binary.upstreamRevision, binary.patchVersion, binary.buildRecord].filter(Boolean).join(' · ')
    : managerState ? 'Browser information unavailable' : 'Loading browser information…';
  byId('manager-error').textContent = managerState?.error ?? '';
  const select = byId<HTMLSelectElement>('bundle-version');
  const previous = select.value;
  select.replaceChildren();
  const bundles = managerState?.bundles ?? [];
  byId('manager-bundles').hidden = !bundles.length;
  for (const entry of bundles) {
    const option = document.createElement('option');
    option.value = entry.version;
    option.disabled = !!entry.error;
    const active = binary?.defaultExecutablePath === entry.executablePath;
    option.textContent = entry.error ? `${entry.version} · unavailable: ${entry.error}` :
      [entry.version, entry.provenance?.source, entry.provenance?.purpose, active && 'active'].filter(Boolean).join(' · ');
    option.selected = previous ? entry.version === previous : active;
    select.append(option);
  }
  const launchRemote = byId('launch-wsl') as HTMLButtonElement;
  launchRemote.disabled = !managerState?.remote?.available;
  launchRemote.title = managerState?.remote?.available ? 'Launch a browser through the WSL2 manager' :
    managerState?.remote?.error ?? 'WSL2 manager unavailable';
  const list = byId('manager-list');
  list.replaceChildren();
  if (!managerState?.instances.length && !managerState?.containers?.length) { const empty = document.createElement('p'); empty.className = 'empty'; empty.textContent = 'No independent browser or container nodes running.'; list.append(empty); }
  for (const container of managerState?.containers ?? []) {
    const item = document.createElement('div'); item.className = 'manager-item';
    const title = document.createElement('strong');
    title.textContent = `${container.kind} container · ${container.state} · ${container.source === 'wsl' ? 'WSL2' : 'local'}`;
    const detail = document.createElement('span');
    detail.textContent = `ID ${container.id} · ${container.image}${container.ip ? ` · ${container.ip}` : ''}`;
    const instanceDetail = document.createElement('span');
    instanceDetail.textContent = `Instance ${container.instanceId} · ${container.status}`;
    const refresh = (pending: Promise<ManagerState>) => void pending.then(next => {
      managerState = next; renderManager();
    });
    const actions = document.createElement('div'); actions.className = 'manager-actions';
    const stop = document.createElement('button'); stop.textContent = 'Stop';
    stop.addEventListener('click', () => refresh(api.managerStop(container.id)));
    const snapshot = document.createElement('button'); snapshot.textContent = 'Snapshot';
    snapshot.title = 'Create a cold snapshot; the container is left stopped';
    snapshot.addEventListener('click', () => refresh(api.managerContainerSnapshot(container.id)));
    const snapshots = document.createElement('select'); snapshots.className = 'snapshot-select'; snapshots.disabled = true;
    void api.managerContainerSnapshots(container.id).then(list => {
      snapshots.replaceChildren();
      if (!list.length) { snapshots.append(new Option('No snapshots', '')); return; }
      snapshots.disabled = false;
      for (const item of list) snapshots.append(new Option(`${item.createdAt.slice(0, 19)} · ${item.files} files · ${item.bytes} B`, item.id));
    });
    const restore = document.createElement('button'); restore.textContent = 'Restore';
    restore.addEventListener('click', () => { if (snapshots.value) refresh(api.managerContainerRestore(container.id, snapshots.value)); });
    const delay = document.createElement('button'); delay.textContent = 'Delay 200ms';
    delay.addEventListener('click', () => refresh(api.managerContainerShape(container.id, { delayMs: 200 })));
    const clear = document.createElement('button'); clear.textContent = 'Clear delay';
    clear.addEventListener('click', () => refresh(api.managerContainerShape(container.id, { delayMs: 0, jitterMs: 0, lossPct: 0 })));
    actions.append(stop, snapshot, snapshots, restore, delay, clear);
    item.append(title, detail, instanceDetail, actions); list.append(item);
  }
  for (const instance of managerState?.instances ?? []) {
    const item = document.createElement('div'); item.className = 'manager-item';
    const title = document.createElement('strong'); title.textContent = `Chromium ${instance.version} · ${instance.connected ? 'running' : 'disconnected'}`;
    const detail = document.createElement('span'); detail.textContent = `ID ${instance.id} · ${instance.pageCount} pages`;
    const source = document.createElement('span');
    source.textContent = [instance.source, instance.integrity, instance.executablePath, instance.upstreamRevision,
      instance.patchVersion && 'Patch ' + instance.patchVersion, instance.buildRecord].filter(Boolean).join(' · ');
    const resources = document.createElement('span');
    const stats = instance.resources;
    resources.textContent = stats
      ? `${stats.processCount} processes · ${stats.cpuSeconds.toFixed(2)} CPU seconds` +
        (stats.pageHeapBytes !== undefined ? ` · first page JS heap ${(stats.pageHeapBytes / 1048576).toFixed(1)} MiB` : '')
      : 'Resource data unavailable';
    const profile = document.createElement('span'); profile.textContent = instance.profilePath;
    const stop = document.createElement('button'); stop.textContent = 'Stop'; stop.addEventListener('click', () => void api.managerStop(instance.id).then(next => { managerState = next; renderManager(); }));
    item.append(title, detail, source, resources, profile, stop); list.append(item);
  }
  renderPersonas();
}

function renderPersonas(): void {
  const list = byId('persona-list');
  list.replaceChildren();
  const personas = managerState?.personas ?? [];
  if (!personas.length) {
    const empty = document.createElement('p'); empty.className = 'empty'; empty.textContent = 'No Personas yet.'; list.append(empty); return;
  }
  for (const persona of personas) {
    const item = document.createElement('div'); item.className = 'manager-item persona-card';
    const title = document.createElement('strong');
    title.textContent = `${persona.label} · ${persona.egress.mode === 'netns-tun' ? 'WSL2 netns-tun' : 'Windows proxy'}`;
    const detail = document.createElement('span');
    detail.textContent = `${persona.egress.country} · ${persona.timezone} · ${persona.locale}`;
    const validation = document.createElement('span');
    const ok = persona.validation?.ok === true;
    validation.textContent = `${ok ? '●' : '●'} ${ok ? 'valid' : 'invalid'}${persona.validation?.errors?.length ? ' · ' + persona.validation.errors.join('; ') : ''}`;
    validation.style.color = ok ? '#44c47a' : '#e06c75';
    const actions = document.createElement('div'); actions.className = 'manager-actions';
    const launch = document.createElement('button'); launch.textContent = 'Launch';
    launch.disabled = !ok;
    launch.addEventListener('click', () => void api.managerLaunchPersona(persona.id, true).then(next => { managerState = next; renderManager(); }));
    const validate = document.createElement('button'); validate.textContent = 'Validate';
    validate.addEventListener('click', () => void api.managerValidatePersona(persona.id).then(report => {
      const target = byId('persona-report');
      target.textContent = report ? (report.ok ? 'Persona validation passed.' : 'Persona validation failed: ' + report.errors.join('; ')) : 'Persona validation failed.';
    }));
    const audit = document.createElement('button'); audit.textContent = 'Audit';
    audit.addEventListener('click', () => void api.managerAuditPersona(persona.id).then(report => {
      if (!report) { byId('persona-report').textContent = 'Persona audit failed.'; return; }
      const modal = byId('audit-modal'); const content = byId('audit-modal-content');
      content.textContent = JSON.stringify(report, null, 2);
      content.dataset.report = JSON.stringify(report);
      modal.hidden = false;
    }));
    const remove = document.createElement('button'); remove.textContent = 'Delete';
    remove.addEventListener('click', () => void api.managerDeletePersona(persona.id).then(next => { managerState = next; renderManager(); }));
    actions.append(launch, validate, audit, remove);
    item.append(title, detail, validation, actions);
    list.append(item);
  }
}

let flightRevision = 0;
async function refreshFlight(): Promise<void> {
  const revision = ++flightRevision;
  const target = byId<HTMLSelectElement>('flight-target').value === 'wsl' ? 'wsl' : 'local';
  const list = byId('flight-list');
  const detail = byId('flight-detail');
  const image = byId<HTMLImageElement>('flight-image');
  const clearImage = () => { image.hidden = true; image.removeAttribute('src'); };
  list.textContent = 'Loading…';
  detail.textContent = '';
  clearImage();
  const events = await api.flightEvents(target).catch(() => undefined);
  if (revision !== flightRevision) return;
  list.replaceChildren();
  if (!events?.length) {
    list.textContent = events ? 'No Flight Recorder events yet.' : 'Manager unavailable. Refresh to retry.';
    return;
  }
  let selected: HTMLButtonElement | undefined;
  for (const event of [...events].reverse()) {
    const item = document.createElement('button');
    item.className = 'manager-item';
    item.setAttribute('aria-pressed', 'false');
    item.textContent = `${String(event.at ?? '')} · ${String(event.action ?? 'event')} · ${String(event.status ?? '')}`;
    item.addEventListener('click', async () => {
      const selection = ++flightRevision;
      selected?.setAttribute('aria-pressed', 'false');
      selected = item;
      item.setAttribute('aria-pressed', 'true');
      clearImage();
      detail.textContent = JSON.stringify(event, null, 2);
      detail.scrollTop = 0;
      const name = typeof event.screenshotPath === 'string' ? event.screenshotPath.split(/[\\/]/).pop() : undefined;
      if (!name) return;
      const source = await api.flightKeyframe(name, target).catch(() => undefined);
      if (selection !== flightRevision) return;
      if (!source) { detail.textContent += '\nKeyframe unavailable.'; return; }
      image.src = source;
      image.hidden = false;
    });
    list.append(item);
  }
}

function renderTabs(): void {
  tabsEl.replaceChildren();
  for (const tab of state.tabs) {
    const button = document.createElement('button');
    button.className = `tab${tab.id === state.activeTabId ? ' active' : ''}`;
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-selected', String(tab.id === state.activeTabId));
    button.title = tab.title;
    const label = document.createElement('span');
    label.className = 'tab-label';
    label.textContent = `${tab.loading ? '◌ ' : ''}${tab.title}`;
    const close = document.createElement('span');
    close.className = 'tab-close';
    close.textContent = '×';
    close.setAttribute('role', 'button');
    close.setAttribute('aria-label', `Close ${tab.title}`);
    close.addEventListener('click', event => { event.stopPropagation(); void api.command({ type: 'close-tab', id: tab.id }); });
    button.addEventListener('click', () => void api.command({ type: 'activate-tab', id: tab.id }));
    button.append(label, close);
    tabsEl.append(button);
  }
}

function renderLibrary(): void {
  byId('show-bookmarks').classList.toggle('selected', libraryMode === 'bookmarks');
  byId('show-history').classList.toggle('selected', libraryMode === 'history');
  byId('clear-history').hidden = libraryMode !== 'history' || state.history.length === 0;
  libraryList.replaceChildren();
  const items = libraryMode === 'bookmarks' ? state.bookmarks : state.history;
  if (!items.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = libraryMode === 'bookmarks' ? 'No bookmarks yet. Save a page with the star button.' : 'No history yet.';
    libraryList.append(empty);
  }
  for (const item of items) {
    const button = document.createElement('button');
    button.className = 'library-item';
    const title = document.createElement('strong');
    title.textContent = item.title || item.url;
    const url = document.createElement('span');
    url.textContent = item.url;
    button.append(title, url);
    button.addEventListener('click', () => { libraryPanel.hidden = true; updateViewport(); void api.command({ type: 'navigate', input: item.url }); });
    libraryList.append(button);
  }
}

function renderQuickLinks(): void {
  const container = byId('quick-links');
  container.replaceChildren();
  for (const item of state.bookmarks.slice(0, 8)) {
    const button = document.createElement('button');
    button.textContent = item.title || item.url;
    button.title = item.url;
    button.addEventListener('click', () => void api.command({ type: 'navigate', input: item.url }));
    container.append(button);
  }
}

function render(): void {
  renderTabs();
  const tab = activeTab();
  const isStart = !tab?.url;
  startPage.hidden = !isStart;
  if (!editingAddress) address.value = tab?.url ?? '';
  byId<HTMLButtonElement>('back').disabled = !tab?.canGoBack;
  byId<HTMLButtonElement>('forward').disabled = !tab?.canGoForward;
  byId('reload').textContent = tab?.loading ? '×' : '↻';
  const saved = !!tab?.url && state.bookmarks.some(bookmark => bookmark.url === tab.url);
  byId('bookmark').classList.toggle('saved', saved);
  byId('bookmark').textContent = saved ? '★' : '☆';
  status.textContent = tab?.error ?? (tab?.loading ? `Loading ${tab.url}` : '');
  renderLibrary();
  renderQuickLinks();
  if (!managerPanel.hidden) renderManager();
  updateViewport();
}

byId('new-tab').addEventListener('click', () => void api.command({ type: 'new-tab' }));
byId('back').addEventListener('click', () => command('back'));
byId('forward').addEventListener('click', () => command('forward'));
byId('reload').addEventListener('click', () => command(activeTab()?.loading ? 'stop' : 'reload'));
byId('home').addEventListener('click', () => command('home'));
byId('bookmark').addEventListener('click', () => command('toggle-bookmark'));
byId('library').addEventListener('click', () => { libraryPanel.hidden = !libraryPanel.hidden; if (!libraryPanel.hidden) { managerPanel.hidden = true; componentsPanel.hidden = true; } renderLibrary(); updateViewport(); });
byId('components').addEventListener('click', () => {
  componentsPanel.hidden = !componentsPanel.hidden;
  if (!componentsPanel.hidden) {
    libraryPanel.hidden = true;
    managerPanel.hidden = true;
    void api.componentsState().then(next => { componentsState = next; renderComponents(); });
  }
  updateViewport();
});
byId('manager').addEventListener('click', () => {
  managerPanel.hidden = !managerPanel.hidden;
  if (!managerPanel.hidden) { libraryPanel.hidden = true; componentsPanel.hidden = true; void api.managerState().then(next => { managerState = next; renderManager(); }); }
  updateViewport();
});
byId('close-library').addEventListener('click', () => { libraryPanel.hidden = true; updateViewport(); });
byId('close-components').addEventListener('click', () => { componentsPanel.hidden = true; updateViewport(); });
byId('close-manager').addEventListener('click', () => { managerPanel.hidden = true; updateViewport(); });
byId('manager-refresh').addEventListener('click', () => void api.managerState().then(next => { managerState = next; renderManager(); }));
byId('activate-bundle').addEventListener('click', () => {
  const selection = byId<HTMLSelectElement>('bundle-version').value;
  if (selection) void api.managerActivate(selection).then(next => { managerState = next; renderManager(); });
});
byId('launch-headless').addEventListener('click', () => void api.managerLaunch(true).then(next => { managerState = next; renderManager(); }));
byId('launch-headed').addEventListener('click', () => void api.managerLaunch(false).then(next => { managerState = next; renderManager(); }));
byId('launch-wsl').addEventListener('click', () => void api.managerLaunchRemote(true).then(next => { managerState = next; renderManager(); }));
byId('create-persona').addEventListener('click', () => {
  const locale = byId<HTMLInputElement>('persona-locale').value.trim();
  const timezone = byId<HTMLInputElement>('persona-timezone').value.trim();
  const country = byId<HTMLInputElement>('persona-country').value.trim().toUpperCase();
  const mode = byId<HTMLSelectElement>('persona-egress-mode').value === 'netns-tun' ? 'netns-tun' : 'proxy';
  const endpoint = byId<HTMLInputElement>('persona-endpoint').value.trim();
  const spec: PersonaCreateInput = {
    label: byId<HTMLInputElement>('persona-label').value.trim() || 'Persona',
    engineMajor: 159, locale, acceptLanguage: `${locale},${locale.split('-')[0]};q=0.9`, timezone,
    egress: { mode, country, sticky: true, ...(endpoint ? { endpoint } : {}) }
  };
  const target = byId('persona-report');
  target.textContent = 'Creating Persona…';
  void api.managerCreatePersona(spec).then(persona => {
    if (!persona) { target.textContent = 'Persona creation failed: validation or catalog conflict.'; return; }
    return api.managerState().then(next => { managerState = next; renderManager(); target.textContent = `Created ${persona.id}.`; });
  }).catch(() => { target.textContent = 'Persona creation failed.'; });
});
byId('audit-close').addEventListener('click', () => { byId('audit-modal').hidden = true; });
byId('audit-export').addEventListener('click', () => {
  const content = byId('audit-modal-content');
  const blob = new Blob([content.dataset.report ?? content.textContent ?? '{}'], { type: 'application/json' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob); link.download = 'persona-audit.json'; link.click();
  URL.revokeObjectURL(link.href);
});
byId('flight-refresh').addEventListener('click', () => void refreshFlight());
byId('flight-target').addEventListener('change', () => void refreshFlight());
byId('launch-container').addEventListener('click', () => {
  const kind = byId<HTMLSelectElement>('container-kind').value === 'android' ? 'android' : 'linux';
  const image = byId<HTMLInputElement>('container-image').value.trim();
  const cpus = Number(byId<HTMLInputElement>('container-cpus').value);
  const memoryMb = Number(byId<HTMLInputElement>('container-memory').value);
  const pidsLimit = Number(byId<HTMLInputElement>('container-pids').value);
  const source = byId<HTMLSelectElement>('container-target').value === 'wsl' ? 'wsl' : 'local';
  if (!image) return;
  const spec: ContainerSpecInput = { kind, image, resources: { cpus, memoryMb, pidsLimit } };
  void api.managerLaunchContainer(spec, source).then(next => { managerState = next; renderManager(); });
});
byId('show-bookmarks').addEventListener('click', () => { libraryMode = 'bookmarks'; renderLibrary(); });
byId('show-history').addEventListener('click', () => { libraryMode = 'history'; renderLibrary(); });
byId('clear-history').addEventListener('click', () => command('clear-history'));

byId<HTMLFormElement>('address-form').addEventListener('submit', event => {
  event.preventDefault();
  editingAddress = false;
  void api.command({ type: 'navigate', input: address.value });
  address.blur();
});
byId<HTMLFormElement>('start-form').addEventListener('submit', event => {
  event.preventDefault();
  void api.command({ type: 'navigate', input: startAddress.value });
  startAddress.value = '';
});
address.addEventListener('focus', () => { editingAddress = true; address.select(); });
address.addEventListener('blur', () => { editingAddress = false; address.value = activeTab()?.url ?? ''; });
address.addEventListener('keydown', event => { if (event.key === 'Escape') address.blur(); });
window.addEventListener('browser:focus-address', () => { address.focus(); address.select(); });
window.addEventListener('resize', updateViewport);
window.addEventListener('keydown', event => {
  if (event.ctrlKey || event.metaKey) {
    if (event.key.toLowerCase() === 'l') { event.preventDefault(); address.focus(); address.select(); }
    if (event.key.toLowerCase() === 't') { event.preventDefault(); void api.command({ type: 'new-tab' }); }
    if (event.key.toLowerCase() === 'w') { event.preventDefault(); void api.command({ type: 'close-tab', id: state.activeTabId }); }
  }
});

api.onState(next => { state = next; render(); });
api.onComponents(next => { componentsState = next; if (!componentsPanel.hidden) renderComponents(); });
void api.initialState().then(initial => { if (initial) { state = initial; render(); } });
