import { app, session, WebContentsView, type BrowserWindow } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { isAbsolute, join, resolve } from 'node:path';
import type { ComponentInfo, ComponentsState } from '../shared/types';

export interface ComponentBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ComponentManifest {
  id: string;
  title: string;
  description: string;
  kind: 'url' | 'process';
  url: string;
  width: number;
  startupTimeoutMs: number;
  command?: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
  file: string;
}

const idPattern = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const envKeyPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const sleep = (ms: number) => new Promise<void>(resolvePromise => setTimeout(resolvePromise, ms));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value.replaceAll('{port}', '1'));
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
}

function validateManifest(raw: unknown, file: string, root: string): ComponentManifest {
  if (!isRecord(raw)) throw new Error('manifest must be a JSON object');
  const allowed = ['id', 'title', 'description', 'kind', 'url', 'width', 'startupTimeoutMs', 'command', 'args', 'cwd', 'env'];
  const unknown = Object.keys(raw).filter(key => !allowed.includes(key));
  if (unknown.length) throw new Error(`unknown fields: ${unknown.join(', ')}`);
  const fallbackId = file.replace(/\.json$/i, '').toLowerCase();
  const id = typeof raw.id === 'string' ? raw.id : fallbackId;
  if (!idPattern.test(id)) throw new Error('id must match [a-z0-9][a-z0-9_-]{0,39}');
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 80) : id;
  const description = typeof raw.description === 'string' ? raw.description.slice(0, 400) : '';
  const kind = raw.kind;
  if (kind !== 'url' && kind !== 'process') throw new Error('kind must be url or process');
  if (typeof raw.url !== 'string' || !isHttpUrl(raw.url)) throw new Error('url must be an HTTP(S) URL');
  const width = raw.width === undefined ? 420 : raw.width;
  if (!Number.isInteger(width) || (width as number) < 240 || (width as number) > 800) throw new Error('width must be 240..800');
  const startupTimeoutMs = raw.startupTimeoutMs === undefined ? 30_000 : raw.startupTimeoutMs;
  if (!Number.isInteger(startupTimeoutMs) || (startupTimeoutMs as number) < 1000 || (startupTimeoutMs as number) > 180_000) {
    throw new Error('startupTimeoutMs must be 1000..180000');
  }
  const manifest: ComponentManifest = {
    id, title, description, kind, url: raw.url, width: width as number,
    startupTimeoutMs: startupTimeoutMs as number, args: [], env: {}, file
  };
  if (kind === 'process') {
    if (typeof raw.command !== 'string' || !raw.command.trim() || raw.command.length > 260) throw new Error('process components require a command');
    manifest.command = raw.command.trim();
    if (raw.args !== undefined) {
      if (!Array.isArray(raw.args) || raw.args.some(arg => typeof arg !== 'string' || arg.length > 200) || raw.args.length > 40) {
        throw new Error('args must be an array of at most 40 short strings');
      }
      manifest.args = raw.args as string[];
    }
    if (raw.cwd !== undefined) {
      if (typeof raw.cwd !== 'string' || !raw.cwd.trim() || raw.cwd.length > 300) throw new Error('cwd must be a nonempty path');
      manifest.cwd = isAbsolute(raw.cwd) ? raw.cwd : resolve(root, raw.cwd);
    }
    if (raw.env !== undefined) {
      if (!isRecord(raw.env)) throw new Error('env must be an object');
      for (const [key, value] of Object.entries(raw.env)) {
        if (!envKeyPattern.test(key) || typeof value !== 'string' || value.length > 500) throw new Error(`invalid env entry: ${key}`);
        manifest.env[key] = value;
      }
    }
  } else {
    if (raw.command !== undefined || raw.args !== undefined || raw.cwd !== undefined || raw.env !== undefined) {
      throw new Error('url components cannot set process fields');
    }
  }
  return manifest;
}

export class ComponentHost {
  private readonly manifests: ComponentManifest[] = [];
  private readonly errors = new Map<string, string>();
  private active?: { manifest: ComponentManifest; view: WebContentsView; child?: ChildProcess; url: string };
  private loadError?: string;

  constructor(private readonly window: BrowserWindow, private readonly onChange: () => void) {
    const configured = process.env.MYBROWSER_COMPONENTS_DIR;
    const root = configured ? resolve(configured) : join(app.getAppPath(), 'components');
    try {
      if (!existsSync(root)) { this.loadError = 'Components directory not found'; return; }
      const files = readdirSync(root).filter(name => name.toLowerCase().endsWith('.json')).sort();
      const ids = new Set<string>();
      const problems: string[] = [];
      for (const file of files) {
        try {
          const raw = JSON.parse(readFileSync(join(root, file), 'utf8')) as unknown;
          const manifest = validateManifest(raw, file, root);
          if (ids.has(manifest.id)) throw new Error('duplicate component id');
          ids.add(manifest.id);
          this.manifests.push(manifest);
        } catch (error) {
          problems.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (problems.length) this.loadError = `Ignored invalid component manifest(s): ${problems.join('; ')}`;
    } catch (error) {
      this.loadError = `Could not read components: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  state(): ComponentsState {
    const components: ComponentInfo[] = this.manifests.map(manifest => {
      const active = this.active?.manifest.id === manifest.id;
      const error = this.errors.get(manifest.id);
      return {
        id: manifest.id,
        title: manifest.title,
        description: manifest.description,
        kind: manifest.kind,
        width: manifest.width,
        active,
        status: error ? 'error' : active ? 'running' : 'idle',
        ...(error ? { error } : {})
      };
    });
    return {
      components,
      ...(this.active ? { activeId: this.active.manifest.id } : {}),
      ...(this.loadError ? { error: this.loadError } : {})
    };
  }

  activeWidth(): number {
    return this.active?.manifest.width ?? 0;
  }

  layout(viewport: ComponentBounds): void {
    if (!this.active) return;
    const preferred = Math.max(240, viewport.width - 360);
    const width = Math.max(0, Math.min(this.active.manifest.width, preferred, viewport.width));
    this.active.view.setBounds({
      x: viewport.x + viewport.width - width,
      y: viewport.y,
      width,
      height: viewport.height
    });
  }

  async start(id: string): Promise<void> {
    const manifest = this.manifests.find(item => item.id === id);
    if (!manifest) return;
    if (this.active?.manifest.id === id) return;
    if (this.active) await this.stop();
    this.errors.delete(id);
    let child: ChildProcess | undefined;
    let url = manifest.url;
    try {
      if (manifest.kind === 'process') {
        const port = manifest.url.includes('{port}') || JSON.stringify(manifest.args).includes('{port}') ? await getFreePort() : undefined;
        const replace = (value: string) => value
          .replaceAll('{port}', port === undefined ? '' : String(port))
          .replaceAll('{host}', '127.0.0.1')
          .replaceAll('{node}', process.execPath);
        url = replace(manifest.url);
        const env: NodeJS.ProcessEnv = { ...process.env };
        for (const [key, value] of Object.entries(manifest.env)) env[key] = replace(value);
        if (port !== undefined) { env.PORT = String(port); env.HOST = '127.0.0.1'; }
        let spawnError: Error | undefined;
        child = spawn(replace(manifest.command!), manifest.args.map(replace), {
          cwd: manifest.cwd, env, shell: false, windowsHide: true, stdio: 'ignore'
        });
        child.once('error', error => { spawnError = error; });
        const deadline = Date.now() + manifest.startupTimeoutMs;
        let reachable = false;
        while (Date.now() < deadline) {
          if (spawnError) throw new Error(`could not start ${manifest.command}: ${spawnError.message}`);
          if (child.exitCode !== null || child.signalCode !== null) throw new Error(`component process exited with ${child.exitCode ?? child.signalCode}`);
          try {
            await fetch(url, { signal: AbortSignal.timeout(1500), redirect: 'manual' });
            reachable = true;
            break;
          } catch { await sleep(250); }
        }
        if (!reachable) throw new Error(`component did not become reachable at ${url}`);
      }
      const partition = `persist:mybrowser-component-${manifest.id}`;
      const componentSession = session.fromPartition(partition);
      componentSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      componentSession.setPermissionCheckHandler(() => false);
      const view = new WebContentsView({ webPreferences: {
        nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, partition
      } });
      const contents = view.webContents;
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      contents.on('will-navigate', (event, target) => { if (!['http:', 'https:'].includes(safeProtocol(target))) event.preventDefault(); });
      contents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
        if (isMainFrame && code !== -3) this.fail(manifest.id, `${description} (${code})`);
      });
      this.active = { manifest, view, ...(child ? { child } : {}), url };
      this.window.contentView.addChildView(view);
      this.onChange();
      await contents.loadURL(url).catch(error => {
        this.fail(manifest.id, error instanceof Error ? error.message : String(error));
      });
    } catch (error) {
      if (child) killProcess(child);
      this.errors.set(id, error instanceof Error ? error.message : String(error));
      if (this.active?.manifest.id === id) {
        try { this.window.contentView.removeChildView(this.active.view); } catch { /* Window may be closing. */ }
        if (!this.active.view.webContents.isDestroyed()) this.active.view.webContents.close();
        this.active = undefined;
      }
      this.onChange();
    }
  }

  private fail(id: string, message: string): void {
    this.errors.set(id, message);
    if (this.active?.manifest.id === id) {
      const { view, child } = this.active;
      this.active = undefined;
      try { this.window.contentView.removeChildView(view); } catch { /* Window may be closing. */ }
      if (!view.webContents.isDestroyed()) view.webContents.close();
      if (child) killProcess(child);
    }
    this.onChange();
  }

  async stop(): Promise<void> {
    const active = this.active;
    if (!active) return;
    this.active = undefined;
    try { this.window.contentView.removeChildView(active.view); } catch { /* Window may be closing. */ }
    if (!active.view.webContents.isDestroyed()) active.view.webContents.close();
    if (active.child) killProcess(active.child);
    this.onChange();
    await sleep(50);
  }

  async dispose(): Promise<void> {
    await this.stop();
  }
}

function safeProtocol(value: string): string {
  try { return new URL(value).protocol; } catch { return ''; }
}

async function getFreePort(): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address !== 'string' ? address.port : 0;
      server.close(() => port ? resolvePromise(port) : reject(new Error('Could not allocate a port')));
    });
  });
}

function killProcess(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } else {
    child.kill('SIGTERM');
  }
}
