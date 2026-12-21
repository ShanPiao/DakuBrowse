import { app, BrowserWindow, ipcMain, session, WebContentsView } from 'electron';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { BrowserStore, type StoredData } from './storage';
import { resolveInput, validatedHttpUrl } from '../shared/navigation';
import type { BrowserCommand, BrowserState, ContainerSource, ContainerSpecInput, ManagerState, NetworkShapeInput, PersonaAuditReport, PersonaCreateInput, PersonaPublic, TabState } from '../shared/types';
import { DesktopManager } from './desktop-manager';
import { ComponentHost } from './components';

const CHROME_HEIGHT = 132;
const MAX_TABS = 30;
if (process.env.MYBROWSER_SMOKE === '1') {
  const smokeData = process.env.MYBROWSER_SMOKE_USER_DATA ?? mkdtempSync(join(tmpdir(), 'mybrowser-smoke-'));
  app.setPath('userData', smokeData);
  if (!process.env.MYBROWSER_SMOKE_USER_DATA) app.on('quit', () => { try { rmSync(smokeData, { recursive: true, force: true }); } catch { /* Electron may still hold files on Windows. */ } });
}
let window: BrowserWindow;
let store: BrowserStore;
let data: StoredData;
const tabs = new Map<string, { state: TabState; view: WebContentsView }>();
let activeTabId = '';
let viewport = { x: 0, y: CHROME_HEIGHT, width: 1200, height: 668 };
let independentManager: DesktopManager;
let componentHost: ComponentHost;

function snapshot(): BrowserState {
  return {
    tabs: [...tabs.values()].map(tab => ({ ...tab.state })),
    activeTabId,
    bookmarks: [...data.bookmarks],
    history: [...data.history]
  };
}

function broadcast(): void {
  if (!window?.isDestroyed()) window.webContents.send('browser:state', snapshot());
}

function persist(): void {
  data.lastUrls = [...tabs.values()].map(({ state }) => state.url).filter(Boolean);
  void store.write(data).catch(error => console.error('Could not save browser data:', error));
}

function active() { return tabs.get(activeTabId); }

function updateNavigation(tab: { state: TabState; view: WebContentsView }): void {
  const contents = tab.view.webContents;
  tab.state.canGoBack = contents.navigationHistory.canGoBack();
  tab.state.canGoForward = contents.navigationHistory.canGoForward();
  tab.state.loading = contents.isLoading();
  broadcast();
}

function selectTab(id: string): void {
  const next = tabs.get(id);
  if (!next || activeTabId === id) return;
  const previous = active();
  if (previous && window.contentView.children.includes(previous.view)) window.contentView.removeChildView(previous.view);
  activeTabId = id;
  if (next.state.url) {
    window.contentView.addChildView(next.view);
    applyLayout();
  }
  broadcast();
}

function applyLayout(): void {
  const componentWidth = componentHost?.activeWidth() ?? 0;
  const pageBounds = { ...viewport, width: Math.max(0, viewport.width - componentWidth) };
  const tab = active();
  if (tab && window.contentView.children.includes(tab.view)) tab.view.setBounds(pageBounds);
  componentHost?.layout(viewport);
}

function recordVisit(tab: { state: TabState; view: WebContentsView }): void {
  const { url, title } = tab.state;
  if (!url) return;
  data.history.unshift({ url, title: title || url, visitedAt: Date.now() });
  data.history = data.history.slice(0, 5000);
  persist();
}

function attachEvents(tab: { state: TabState; view: WebContentsView }): void {
  const contents = tab.view.webContents;
  contents.on('did-start-loading', () => { tab.state.loading = true; tab.state.error = undefined; broadcast(); });
  contents.on('did-stop-loading', () => updateNavigation(tab));
  contents.on('did-navigate', (_event, url) => {
    if (!isWebUrl(url)) return;
    tab.state.url = url;
    tab.state.title = contents.getTitle() || url;
    updateNavigation(tab);
    recordVisit(tab);
  });
  contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (!isMainFrame || !isWebUrl(url)) return;
    tab.state.url = url;
    updateNavigation(tab);
    recordVisit(tab);
  });
  contents.on('page-title-updated', (_event, title) => {
    tab.state.title = title || tab.state.url || 'New tab';
    const bookmark = data.bookmarks.find(item => item.url === tab.state.url);
    if (bookmark) bookmark.title = tab.state.title;
    broadcast();
    persist();
  });
  contents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    tab.state.error = `${description} (${code})`;
    tab.state.loading = false;
    tab.state.url = isWebUrl(url) ? url : tab.state.url;
    broadcast();
  });
  contents.on('will-navigate', (event, url) => {
    if (!isWebUrl(url)) event.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (isWebUrl(url)) createTab(url);
    return { action: 'deny' };
  });
  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const modifier = process.platform === 'darwin' ? input.meta : input.control;
    if (modifier && input.key.toLowerCase() === 't') { event.preventDefault(); createTab(); return; }
    if (modifier && input.key.toLowerCase() === 'w') { event.preventDefault(); closeTab(activeTabId); return; }
    if (modifier && input.key.toLowerCase() === 'l') { event.preventDefault(); window.focus(); window.webContents.focus(); window.webContents.send('browser:focus-address'); return; }
  });
}

function isWebUrl(url: string): boolean {
  try { validatedHttpUrl(url); return true; } catch { return false; }
}

function createTab(url = ''): void {
  if (tabs.size >= MAX_TABS) return;
  const id = randomUUID();
  const state: TabState = { id, title: 'New tab', url: '', loading: false, canGoBack: false, canGoForward: false };
  const view = new WebContentsView({ webPreferences: {
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    partition: 'persist:mybrowser'
  } });
  const tab = { state, view };
  tabs.set(id, tab);
  attachEvents(tab);
  selectTab(id);
  if (url) void navigate(url);
  else persist();
}

function closeTab(id: string): void {
  const tab = tabs.get(id);
  if (!tab) return;
  const ids = [...tabs.keys()];
  const index = ids.indexOf(id);
  if (window.contentView.children.includes(tab.view)) window.contentView.removeChildView(tab.view);
  tabs.delete(id);
  tab.view.webContents.close();
  if (activeTabId === id) {
    activeTabId = '';
    const fallback = ids[index + 1] ?? ids[index - 1];
    if (fallback) selectTab(fallback);
    else createTab();
  }
  broadcast();
  persist();
}

async function navigate(input: string): Promise<void> {
  const tab = active();
  if (!tab) return;
  try {
    const url = resolveInput(input);
    if (!url) return;
    tab.state.error = undefined;
    tab.state.url = url;
    tab.state.title = url;
    if (!window.contentView.children.includes(tab.view)) {
      window.contentView.addChildView(tab.view);
      applyLayout();
    }
    broadcast();
    await tab.view.webContents.loadURL(url);
  } catch (error) {
    tab.state.error = error instanceof Error ? error.message : String(error);
    tab.state.loading = false;
    broadcast();
  }
}

function toggleBookmark(): void {
  const tab = active();
  if (!tab?.state.url) return;
  const index = data.bookmarks.findIndex(bookmark => bookmark.url === tab.state.url);
  if (index >= 0) data.bookmarks.splice(index, 1);
  else data.bookmarks.unshift({ url: tab.state.url, title: tab.state.title, createdAt: Date.now() });
  broadcast();
  persist();
}

async function handleCommand(command: BrowserCommand): Promise<void> {
  if (!command || typeof command !== 'object' || typeof command.type !== 'string') return;
  const tab = active();
  switch (command.type) {
    case 'new-tab': createTab(typeof command.input === 'string' ? command.input.slice(0, 2048) : ''); break;
    case 'activate-tab': if (typeof command.id === 'string') selectTab(command.id); break;
    case 'close-tab': if (typeof command.id === 'string') closeTab(command.id); break;
    case 'navigate': if (typeof command.input === 'string') await navigate(command.input.slice(0, 2048)); break;
    case 'back': if (tab?.view.webContents.navigationHistory.canGoBack()) tab.view.webContents.navigationHistory.goBack(); break;
    case 'forward': if (tab?.view.webContents.navigationHistory.canGoForward()) tab.view.webContents.navigationHistory.goForward(); break;
    case 'reload': if (tab?.state.url) tab.view.webContents.reload(); break;
    case 'stop': tab?.view.webContents.stop(); break;
    case 'home': createTab(); break;
    case 'toggle-bookmark': toggleBookmark(); break;
    case 'clear-history': data.history = []; broadcast(); persist(); break;
  }
}

function setViewport(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  const bounds = value as Record<string, unknown>;
  if (!['x', 'y', 'width', 'height'].every(key => typeof bounds[key] === 'number' && Number.isFinite(bounds[key]))) return;
  const size = window.getContentBounds();
  viewport = {
    x: Math.max(0, Math.min(Number(bounds.x), size.width)),
    y: Math.max(CHROME_HEIGHT, Math.min(Number(bounds.y), size.height)),
    width: Math.max(0, Math.min(Number(bounds.width), size.width)),
    height: Math.max(0, Math.min(Number(bounds.height), size.height))
  };
  applyLayout();
}

async function start(): Promise<void> {
  independentManager = new DesktopManager();
  store = new BrowserStore(join(app.getPath('userData'), 'browser-data.json'));
  try { data = await store.read(); }
  catch (error) { console.error('Could not read browser data:', error); data = { bookmarks: [], history: [], lastUrls: [] }; }
  if (store.recoveredFrom) console.error(`Corrupt browser data was preserved at ${store.recoveredFrom}`);

  const browserSession = session.fromPartition('persist:mybrowser');
  browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  browserSession.setPermissionCheckHandler(() => false);

  window = new BrowserWindow({
    width: 1280, height: 850, minWidth: 720, minHeight: 480,
    title: 'MyBrowser',
    show: process.env.MYBROWSER_SMOKE !== '1' || process.env.MYBROWSER_SMOKE_VISIBLE === '1',
    backgroundColor: '#f5f7fa',
    webPreferences: { preload: join(__dirname, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true }
  });
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const modifier = process.platform === 'darwin' ? input.meta : input.control;
    if (modifier && input.key.toLowerCase() === 't') { event.preventDefault(); createTab(); }
    if (modifier && input.key.toLowerCase() === 'w') { event.preventDefault(); closeTab(activeTabId); }
    if (modifier && input.key.toLowerCase() === 'l') { event.preventDefault(); window.webContents.send('browser:focus-address'); }
  });

  const isShell = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) =>
    !window.isDestroyed() && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame;

  componentHost = new ComponentHost(window, () => {
    if (!window.isDestroyed()) window.webContents.send('components:state', componentHost.state());
    applyLayout();
  });

  ipcMain.handle('browser:state', event => isShell(event) ? snapshot() : undefined);
  ipcMain.handle('browser:command', async (event, command: BrowserCommand) => {
    if (!isShell(event)) return;
    await handleCommand(command);
  });
  ipcMain.on('browser:viewport', (event, bounds) => { if (isShell(event)) setViewport(bounds); });
  ipcMain.handle('manager:state', event => isShell(event) ? independentManager.snapshot() : undefined);
  ipcMain.handle('manager:activate', async (event, version: unknown) => {
    if (!isShell(event)) return undefined;
    if (typeof version !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(version)) return independentManager.snapshot('Invalid version');
    try { await independentManager.activate(version); return independentManager.snapshot(); }
    catch { return independentManager.snapshot('Could not verify or activate the selected browser.'); }
  });
  ipcMain.handle('manager:launch', async (event, headless: unknown) => {
    if (!isShell(event)) return undefined;
    if (typeof headless !== 'boolean') return independentManager.snapshot('Invalid headless option');
    try { await independentManager.launch(headless); return independentManager.snapshot(); }
    catch { return independentManager.snapshot('Launch failed. Check the selected browser and instance limit.'); }
  });
  ipcMain.handle('manager:launch-remote', async (event, headless: unknown) => {
    if (!isShell(event)) return undefined;
    if (typeof headless !== 'boolean') return independentManager.snapshot('Invalid headless option');
    try { await independentManager.launchRemote(headless); return independentManager.snapshot(); }
    catch { return independentManager.snapshot('WSL2 launch failed. Check the remote manager and signed bundle.'); }
  });
  ipcMain.handle('manager:stop', async (event, id: unknown) => {
    if (!isShell(event)) return undefined;
    if (typeof id !== 'string') return independentManager.snapshot('Invalid instance ID');
    try { await independentManager.stop(id); return independentManager.snapshot(); }
    catch { return independentManager.snapshot('Instance not found or already closed.'); }
  });
  ipcMain.handle('flight:events', async (event, target: unknown) => {
    if (!isShell(event) || (target !== 'local' && target !== 'wsl')) return undefined;
    try { return await (await independentManager.flightClient(target)).flightEvents(); } catch { return undefined; }
  });
  ipcMain.handle('flight:keyframe', async (event, name: unknown, target: unknown) => {
    if (!isShell(event) || (target !== 'local' && target !== 'wsl') ||
        typeof name !== 'string' || !/^[A-Za-z0-9_.-]+\.png$/.test(name)) return undefined;
    try { return await (await independentManager.flightClient(target)).flightKeyframe(name); } catch { return undefined; }
  });
  ipcMain.handle('manager:personas', async event => {
    if (!isShell(event)) return [] as PersonaPublic[];
    try { return await independentManager.personas(); } catch { return [] as PersonaPublic[]; }
  });
  ipcMain.handle('manager:create-persona', async (event, spec: unknown) => {
    if (!isShell(event)) return undefined;
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return undefined;
    try { return await independentManager.createPersona(spec as PersonaCreateInput); } catch { return undefined; }
  });
  ipcMain.handle('manager:validate-persona', async (event, id: unknown) => {
    if (!isShell(event)) return undefined;
    if (typeof id !== 'string') return undefined;
    try { return await independentManager.validatePersona(id); } catch { return undefined; }
  });
  ipcMain.handle('manager:launch-persona', async (event, id: unknown, headless: unknown) => {
    if (!isShell(event)) return undefined;
    if (typeof id !== 'string') return independentManager.snapshot('Invalid Persona ID');
    try { await independentManager.launchPersona(id, typeof headless === 'boolean' ? headless : true); return independentManager.snapshot(); }
    catch (error) { return independentManager.snapshot(error instanceof Error ? error.message : 'Persona launch failed'); }
  });
  ipcMain.handle('manager:audit-persona', async (event, id: unknown) => {
    if (!isShell(event)) return undefined;
    if (typeof id !== 'string') return undefined;
    try { return await independentManager.auditPersona(id); } catch { return undefined as PersonaAuditReport | undefined; }
  });
  ipcMain.handle('manager:delete-persona', async (event, id: unknown) => {
    if (!isShell(event)) return undefined;
    if (typeof id !== 'string') return independentManager.snapshot('Invalid Persona ID');
    try { await independentManager.deletePersona(id); return independentManager.snapshot(); }
    catch (error) { return independentManager.snapshot(error instanceof Error ? error.message : 'Persona delete failed'); }
  });
  ipcMain.handle('manager:launch-container', async (event, spec: unknown, source: unknown) => {
    if (!isShell(event)) return undefined;
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return independentManager.snapshot('Invalid container spec');
    const candidate = spec as Partial<ContainerSpecInput>;
    if ((candidate.kind !== 'linux' && candidate.kind !== 'android') || typeof candidate.image !== 'string' || !candidate.image.trim()) {
      return independentManager.snapshot('Invalid container spec');
    }
    const target: ContainerSource = source === 'wsl' ? 'wsl' : 'local';
    try { await independentManager.launchContainer(candidate as ContainerSpecInput, target); return independentManager.snapshot(); }
    catch (error) { return independentManager.snapshot(error instanceof Error ? error.message : 'Container launch failed'); }
  });
  ipcMain.handle('manager:container-snapshot', async (event, id: unknown) => {
    if (!isShell(event)) return undefined;
    if (typeof id !== 'string') return independentManager.snapshot('Invalid container ID');
    try { await independentManager.containerSnapshot(id); return independentManager.snapshot(); }
    catch (error) { return independentManager.snapshot(error instanceof Error ? error.message : 'Container snapshot failed'); }
  });
  ipcMain.handle('manager:container-snapshots', async (event, id: unknown) => {
    if (!isShell(event)) return undefined;
    if (typeof id !== 'string') return [];
    try { return await independentManager.containerSnapshots(id); }
    catch { return []; }
  });
  ipcMain.handle('manager:container-restore', async (event, id: unknown, snapshotId: unknown) => {
    if (!isShell(event)) return undefined;
    if (typeof id !== 'string' || typeof snapshotId !== 'string') return independentManager.snapshot('Invalid container snapshot');
    try { await independentManager.containerRestore(id, snapshotId); return independentManager.snapshot(); }
    catch (error) { return independentManager.snapshot(error instanceof Error ? error.message : 'Container restore failed'); }
  });
  ipcMain.handle('manager:container-restore-latest', async (event, id: unknown) => {
    if (!isShell(event)) return undefined;
    if (typeof id !== 'string') return independentManager.snapshot('Invalid container ID');
    try { await independentManager.containerRestoreLatest(id); return independentManager.snapshot(); }
    catch (error) { return independentManager.snapshot(error instanceof Error ? error.message : 'Container restore failed'); }
  });
  ipcMain.handle('manager:container-shape', async (event, id: unknown, options: unknown) => {
    if (!isShell(event)) return undefined;
    if (typeof id !== 'string' || !options || typeof options !== 'object' || Array.isArray(options)) {
      return independentManager.snapshot('Invalid container network options');
    }
    try { await independentManager.shapeContainer(id, options as NetworkShapeInput); return independentManager.snapshot(); }
    catch (error) { return independentManager.snapshot(error instanceof Error ? error.message : 'Container shaping failed'); }
  });
  ipcMain.handle('components:state', event => isShell(event) ? componentHost.state() : undefined);
  ipcMain.handle('components:start', async (event, id: unknown) => {
    if (!isShell(event)) return undefined;
    if (typeof id !== 'string') return componentHost.state();
    await componentHost.start(id);
    return componentHost.state();
  });
  ipcMain.handle('components:stop', async event => {
    if (!isShell(event)) return undefined;
    await componentHost.stop();
    return componentHost.state();
  });

  await window.loadFile(join(__dirname, 'index.html'));
  const restore = data.lastUrls;
  data.lastUrls = [];
  if (restore.length) for (const url of restore) createTab(url);
  else createTab();
  let closingManagedBrowsers = false;
  window.on('close', event => {
    event.preventDefault();
    if (closingManagedBrowsers) return;
    closingManagedBrowsers = true;
    void independentManager.close().finally(() => { if (!window.isDestroyed()) window.destroy(); });
  });
  window.on('closed', () => {
    for (const channel of ['browser:state', 'browser:command', 'manager:state', 'manager:activate', 'manager:launch', 'manager:stop',
      'manager:launch-container', 'manager:container-snapshot', 'manager:container-snapshots', 'manager:container-restore', 'manager:container-restore-latest', 'manager:container-shape',
      'components:state', 'components:start', 'components:stop']) ipcMain.removeHandler(channel);
    ipcMain.removeAllListeners('browser:viewport');
    void componentHost?.dispose();
    for (const { view } of tabs.values()) if (!view.webContents.isDestroyed()) view.webContents.close();
    tabs.clear();
    activeTabId = '';
    void independentManager.close();
  });
  if (process.env.MYBROWSER_SMOKE === '1') await runSmoke();
}

async function runSmoke(): Promise<void> {
  if (process.env.MYBROWSER_SMOKE_EXPECT_RESTORE) {
    const url = process.env.MYBROWSER_SMOKE_EXPECT_RESTORE;
    assert([...tabs.values()].some(tab => tab.state.url === url));
    assert(data.bookmarks.some(item => item.url === url));
    assert(data.history.some(item => item.url === url));
    const cliId = process.env.MYBROWSER_SMOKE_CLI_ID;
    if (cliId) {
      const state = await window.webContents.executeJavaScript('window.browserApi.managerState()');
      assert.equal(state.instances.length, 1);
      assert.equal(state.instances[0].id, cliId);
      const launched = await window.webContents.executeJavaScript('window.browserApi.managerLaunch(true)');
      assert.equal(launched.instances.length, 2);
      await independentManager.close();
    }
    if (process.env.MYBROWSER_SMOKE_REPORT) writeFileSync(process.env.MYBROWSER_SMOKE_REPORT, 'PASS: tabs, bookmark and history restored after restart');
    app.exit(0);
    return;
  }
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><title>Smoke page</title><h1>Loaded</h1>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert(address && typeof address !== 'string');
    const url = `http://127.0.0.1:${address.port}/`;
    await navigate(url);
    assert.equal(active()?.state.url, url);
    assert.equal(active()?.view.webContents.getTitle(), 'Smoke page');
    assert.equal(data.history[0]?.url, url);
    const geolocationPermission = await active()!.view.webContents.executeJavaScript("navigator.permissions.query({name: 'geolocation'}).then(permission => permission.state)");
    assert.equal(geolocationPermission, 'denied');
    toggleBookmark();
    assert(data.bookmarks.some(item => item.url === url));
    createTab();
    assert.equal(tabs.size, 2);
    assert.equal(active()?.state.url, '');
    closeTab(activeTabId);
    assert.equal(tabs.size, 1);
    assert.equal(active()?.state.url, url);
    assert.equal(await active()!.view.webContents.executeJavaScript('typeof window.browserApi'), 'undefined');
    const signedVersion = process.env.MYBROWSER_SMOKE_SIGNED_VERSION;
    if (signedVersion) {
      const waitForPanel = async (predicate: string) => {
        for (let attempt = 0; attempt < 450; attempt++) {
          if (await window.webContents.executeJavaScript(predicate)) return;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw new Error('Manager panel timed out waiting for ' + predicate);
      };
      await window.webContents.executeJavaScript("document.getElementById('manager').click()");
      await waitForPanel("document.querySelectorAll('#bundle-version option').length === 1");
      assert.equal(await window.webContents.executeJavaScript("document.getElementById('bundle-version').value"), signedVersion);
      await window.webContents.executeJavaScript("document.getElementById('activate-bundle').click()");
      await waitForPanel("document.querySelector('#bundle-version option').textContent.endsWith(' · active')");
      await window.webContents.executeJavaScript("document.getElementById('launch-headless').click()");
      await waitForPanel("document.querySelectorAll('#manager-list .manager-item').length === 1");
      await window.webContents.executeJavaScript("document.getElementById('close-manager').click()");
    }
    const launched = await window.webContents.executeJavaScript(signedVersion
      ? 'window.browserApi.managerState()' : 'window.browserApi.managerLaunch(true)');
    assert.equal(launched.error, undefined);
    assert.equal(launched.embedded.source, 'electron-embedded');
    assert.equal(launched.embedded.version, process.versions.chrome);
    assert.equal(launched.embedded.executablePath, process.execPath);
    assert.equal(launched.instances.length, 1);
    const [independent] = launched.instances;
    if (signedVersion) {
      assert.equal(independent.source, 'external-chromium');
      assert.equal(independent.integrity, 'verified');
      assert.equal(independent.bundleVersion, signedVersion);
      assert.equal(independent.executablePath, process.env.MYBROWSER_SMOKE_SIGNED_PATH);
      assert.equal(independent.version, process.env.MYBROWSER_SMOKE_UPSTREAM_VERSION);
      assert.equal(independent.connected, true);
    }
    const independentPage = await independentManager.client.navigate(independent.id, url);
    assert.equal(independentPage.title, 'Smoke page');
    const stopped = await window.webContents.executeJavaScript(`window.browserApi.managerStop(${JSON.stringify(independent.id)})`);
    assert.equal(stopped.instances.length, 0);
    if (process.env.MYBROWSER_SMOKE_WSL === '1') {
      await window.webContents.executeJavaScript("document.getElementById('manager').click()");
      for (let attempt = 0; attempt < 300; attempt++) {
        if (await window.webContents.executeJavaScript("document.querySelector('#launch-wsl') && !document.querySelector('#launch-wsl').disabled")) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.equal(await window.webContents.executeJavaScript("document.querySelector('#launch-wsl') && !document.querySelector('#launch-wsl').disabled"), true);
      await window.webContents.executeJavaScript("document.getElementById('launch-wsl').click()");
      for (let attempt = 0; attempt < 450; attempt++) {
        if (await window.webContents.executeJavaScript("document.querySelectorAll('#manager-list .manager-item').length === 1")) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const remoteState = await window.webContents.executeJavaScript('window.browserApi.managerState()');
      assert.equal(remoteState.error, undefined);
      assert.equal(remoteState.remote?.available, true);
      assert.equal(remoteState.instances.length, 1);
      assert.equal(remoteState.instances[0].source, 'mybrowser-custom');
      assert.equal(remoteState.instances[0].integrity, 'verified');
      assert.equal(remoteState.instances[0].kind, 'chromium');
      assert.match(remoteState.instances[0].patchVersion ?? '', /MB-0002/);
      const remoteStopped = await window.webContents.executeJavaScript(`window.browserApi.managerStop(${JSON.stringify(remoteState.instances[0].id)})`);
      assert.equal(remoteStopped.instances.length, 0);
      await window.webContents.executeJavaScript("document.getElementById('close-manager').click()");
    }
    if (process.env.MYBROWSER_SMOKE_CONTAINERS === '1') {
      const debugContainer = (message: string) => { if (process.env.MYBROWSER_SMOKE_DEBUG === '1') console.error('SMOKE_CONTAINER ' + message); };
      await window.webContents.executeJavaScript("if (document.getElementById('manager-panel').hidden) document.getElementById('manager').click()");
      for (let attempt = 0; attempt < 450; attempt++) {
        if (await window.webContents.executeJavaScript("!!document.getElementById('launch-container')")) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      await window.webContents.executeJavaScript(`(() => {
        const set = (id, value) => { const el = document.getElementById(id); el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); };
        set('container-kind', 'linux'); set('container-image', 'nginx:stable-alpine');
        set('container-cpus', '0.25'); set('container-memory', '96'); set('container-pids', '32'); set('container-target', 'local');
        document.getElementById('launch-container').click();
      })()`);
      debugContainer('launch clicked');
      let containerState: ManagerState = {
        embedded: { source: 'electron-embedded', executablePath: process.execPath, version: process.versions.chrome!, electronVersion: process.versions.electron! },
        defaultExecutablePath: '', instances: []
      };
      for (let attempt = 0; attempt < 600; attempt++) {
        containerState = await window.webContents.executeJavaScript('window.browserApi.managerState()');
        if (containerState.containers?.length === 1) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.equal(containerState.containers?.length, 1);
      debugContainer('launched state');
      const containerId = containerState.containers?.[0]?.id;
      assert(containerId);
      const clickContainerButton = async (label: string) => {
        let clicked = false;
        for (let attempt = 0; attempt < 100; attempt++) {
          clicked = await window.webContents.executeJavaScript(`(() => {
            const button = [...document.querySelectorAll('#manager-list button')].find(item => item.textContent === ${JSON.stringify(label)});
            if (!button) return false;
            button.click(); return true;
          })()`);
          if (clicked) return;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        assert.equal(clicked, true, `missing container button: ${label}`);
      };
      const waitContainer = async (state: string) => {
        for (let attempt = 0; attempt < 600; attempt++) {
          containerState = await window.webContents.executeJavaScript('window.browserApi.managerState()');
          if (containerState.containers?.find((item: { id: string; state: string }) => item.id === containerId)?.state === state) return;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        assert.equal(containerState.containers?.find((item: { id: string; state: string }) => item.id === containerId)?.state, state);
      };
      const containerExec = async (command: string) => {
        const result = await independentManager.client.containerExec(containerId!, ['sh', '-c', command]);
        assert.equal(result.exitCode, 0, result.output);
        return result.output;
      };
      await waitContainer('running');
      await containerExec('printf v1 > /workspace/snapshot.txt');
      debugContainer('snapshot click');
      await clickContainerButton('Snapshot');
      debugContainer('snapshot clicked');
      await waitContainer('exited');
      debugContainer('snapshot exited');
      let firstSnapshotId: string | undefined;
      for (let attempt = 0; attempt < 100; attempt++) {
        const snapshots = await independentManager.client.containerSnapshots(containerId!);
        if (snapshots.length) { firstSnapshotId = snapshots[0].id; break; }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert(firstSnapshotId, 'first snapshot id missing');
      await clickContainerButton('Restore');
      debugContainer('first restore clicked');
      await waitContainer('running');
      await containerExec('printf v2 > /workspace/snapshot.txt');
      await clickContainerButton('Snapshot');
      debugContainer('second snapshot clicked');
      await waitContainer('exited');
      await new Promise(resolve => setTimeout(resolve, 300));
      const selected = await window.webContents.executeJavaScript(`(() => {
        const select = document.querySelector('.snapshot-select');
        if (!select || !select.options) return false;
        const option = [...select.options].find(item => item.value === ${JSON.stringify(firstSnapshotId)});
        if (!option) return false;
        select.value = option.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);
      assert.equal(selected, true, 'first snapshot was not selectable in the history selector');
      await clickContainerButton('Restore');
      debugContainer('selected snapshot restore clicked');
      await waitContainer('running');
      assert.equal((await containerExec('cat /workspace/snapshot.txt')).trim(), 'v1');
      debugContainer('restored first snapshot content');
      await clickContainerButton('Delay 200ms');
      await new Promise(resolve => setTimeout(resolve, 500));
      debugContainer('delay clicked');
      await clickContainerButton('Clear delay');
      await new Promise(resolve => setTimeout(resolve, 500));
      debugContainer('clear clicked');
      await clickContainerButton('Stop');
      debugContainer('stop clicked');
      for (let attempt = 0; attempt < 600; attempt++) {
        containerState = await window.webContents.executeJavaScript('window.browserApi.managerState()');
        if (containerState.containers?.length === 0) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.equal(containerState.containers?.length, 0);
      console.log('MYBROWSER_SMOKE_CONTAINER_PANEL_PASS');
    }
    if (process.env.MYBROWSER_SMOKE_COMPONENTS === '1') {
      const componentState = await window.webContents.executeJavaScript('window.browserApi.componentsState()');
      assert.equal(componentState.error, undefined);
      assert.equal(componentState.components.length, 1);
      assert.equal(componentState.components[0].id, 'smoke-component');
      const started = await window.webContents.executeJavaScript("window.browserApi.componentStart('smoke-component')");
      assert.equal(started.activeId, 'smoke-component');
      assert.equal(started.components[0].status, 'running');
      await window.webContents.executeJavaScript("document.getElementById('components').click()");
      await new Promise(resolvePromise => setTimeout(resolvePromise, 150));
      const panelState = await window.webContents.executeJavaScript("(() => { const p = document.getElementById('components-panel'); return { hidden: p.hidden, items: p.querySelectorAll('.manager-item').length }; })()");
      assert.equal(panelState.hidden, false);
      assert.equal(panelState.items, 1);
      await window.webContents.executeJavaScript("document.getElementById('close-components').click()");
      const componentStopped = await window.webContents.executeJavaScript('window.browserApi.componentStop()');
      assert.equal(componentStopped.activeId, undefined);
      assert.equal(componentStopped.components[0].status, 'idle');
    }
    if (process.env.MYBROWSER_SMOKE_IDLE === '1') {
      await new Promise(resolve => setTimeout(resolve, 17000));
      await assert.rejects(independentManager.client.health());
      const reconnected = await window.webContents.executeJavaScript('window.browserApi.managerState()');
      assert.equal(reconnected.error, undefined);
      assert.equal(reconnected.instances.length, 0);
    }
    await window.webContents.executeJavaScript("document.getElementById('library').click()");
    await new Promise(resolve => setTimeout(resolve, 100));
    const panel = await window.webContents.executeJavaScript("(() => { const p = document.getElementById('library-panel'); return { hidden: p.hidden, x: p.getBoundingClientRect().x }; })()");
    assert.equal(panel.hidden, false);
    assert(active()!.view.getBounds().x + active()!.view.getBounds().width <= panel.x + 1);
    window.setSize(960, 640);
    let resizedPanel = 0;
    for (let attempt = 0; attempt < 40; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      resizedPanel = await window.webContents.executeJavaScript("document.getElementById('library-panel').getBoundingClientRect().x");
      const view = active()!.view.getBounds();
      if (view.x + view.width <= resizedPanel + 1) break;
    }
    assert(active()!.view.getBounds().x + active()!.view.getBounds().width <= resizedPanel + 1);
    await window.webContents.executeJavaScript("document.getElementById('manager').click()");
    const managerVisible = await window.webContents.executeJavaScript("!document.getElementById('manager-panel').hidden && document.getElementById('library-panel').hidden");
    assert.equal(managerVisible, true);
    if (process.env.MYBROWSER_SMOKE_SCREENSHOT) {
      const capture = await window.capturePage();
      writeFileSync(process.env.MYBROWSER_SMOKE_SCREENSHOT, capture.toPNG());
      const pageCapture = await active()!.view.webContents.capturePage();
      writeFileSync(process.env.MYBROWSER_SMOKE_SCREENSHOT.replace(/\.png$/i, '-page.png'), pageCapture.toPNG());
    }
    await store.write(data);
    await independentManager.close();
    if (process.env.MYBROWSER_SMOKE_REPORT) writeFileSync(process.env.MYBROWSER_SMOKE_REPORT, 'PASS: page load, permission denial, history, bookmark, tabs, persistence, independent Chromium, panel layout, resize');
    console.log('MYBROWSER_SMOKE_PASS: page load, permission denial, history, bookmark, tabs, persistence, independent Chromium, panel layout, resize');
    app.exit(0);
  } finally { server.close(); }
}

app.whenReady().then(start).catch(async error => {
  await independentManager?.close();
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  if (process.env.MYBROWSER_SMOKE_REPORT) writeFileSync(process.env.MYBROWSER_SMOKE_REPORT, `FAIL: ${message}`);
  console.error('MyBrowser startup failed:', error);
  app.exit(1);
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) void start(); });
