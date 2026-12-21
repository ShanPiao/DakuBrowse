import { For, Show, createEffect, createSignal, onCleanup, onMount } from 'solid-js';
import { errorMessage, t } from '../i18n';
import { getControlPlane, type BrowserTab, type PtySession, type ScreencastSession } from '../services';
import { activeEndpoint } from '../stores/endpoints';
import {
  containers, instances, selectedContainerId, selectedInstanceId,
  setSelectedContainerId, setSelectedInstanceId, stageMode, setStageMode, stageAttachTick
} from '../stores/runtime';
import { currentThemeMeta, theme } from '../theme';
import { MonitorIcon, TerminalIcon, UnplugIcon } from './Icons';

function statusText(value: string): string {
  if (value === 'connecting') return t('stage.connecting');
  if (value === 'live') return t('stage.live');
  if (value === 'closed') return t('stage.closed');
  if (value === 'error') return t('stage.error');
  if (value === 'missing endpoint') return t('stage.missingEndpoint');
  if (value === 'loading terminal…') return t('stage.loadingTerminal');
  return value;
}

function dotClass(status: string): string {
  if (status === 'live') return 'bg-[var(--ok)]';
  if (status === 'connecting' || status === 'loading terminal…') return 'bg-[var(--warn)]';
  if (status === 'closed') return 'bg-[var(--text-ghost)]';
  return 'bg-[var(--danger)]';
}

function normalizeAddress(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (/^(https?:\/\/|about:|data:|file:|chrome:)/i.test(trimmed)) return trimmed;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(trimmed)) return `http://${trimmed}`;
  return `https://${trimmed}`;
}

function isBlankUrl(value: string): boolean {
  return !value || value === 'about:blank';
}

function ScreencastView(props: { instanceId: string }) {
  let canvas!: HTMLCanvasElement;
  let addressInput!: HTMLInputElement;
  let ctx: CanvasRenderingContext2D | null = null;
  let session: ScreencastSession | undefined;
  let bitmap: ImageBitmap | undefined;
  let disposed = false;
  let decoding = false;
  let pendingFrame: string | null = null;
  const [status, setStatus] = createSignal('connecting');
  const [frames, setFrames] = createSignal(0);
  const [tabs, setTabs] = createSignal<BrowserTab[]>([]);
  const [activeTabId, setActiveTabId] = createSignal('');
  const [address, setAddress] = createSignal('about:blank');
  const [addressFocused, setAddressFocused] = createSignal(false);
  const [guideDismissed, setGuideDismissed] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [tabsError, setTabsError] = createSignal('');

  const activeTab = () => tabs().find(tab => tab.tabId === activeTabId())
    ?? tabs().find(tab => tab.active)
    ?? tabs()[0];

  const tabLabel = (tab: BrowserTab) => tab.title
    || (isBlankUrl(tab.url) ? t('stage.untitledTab') : tab.url.replace(/^https?:\/\//, ''));

  const syncTabs = (list: BrowserTab[]) => {
    const previous = activeTabId();
    const active = list.find(tab => tab.active) ?? list[0];
    const activeChanged = active?.tabId !== previous;
    setTabs(list);
    setActiveTabId(active?.tabId ?? '');
    if (!addressFocused() || !address().trim() || activeChanged) setAddress(active?.url ?? 'about:blank');
    if (activeChanged || (active && isBlankUrl(active.url))) setGuideDismissed(false);
  };

  const refreshTabs = async () => {
    const endpoint = activeEndpoint();
    if (!endpoint) return;
    try {
      syncTabs(await getControlPlane().listTabs(endpoint, props.instanceId));
    } catch (error) { setTabsError(errorMessage(error)); }
  };

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setTabsError('');
    try { await action(); }
    catch (error) { setTabsError(errorMessage(error)); }
    finally { setBusy(false); }
  };

  const navigateTo = async (value = address()) => {
    const target = normalizeAddress(value);
    const endpoint = activeEndpoint();
    if (!target || !endpoint) return;
    setAddress(target);
    setAddressFocused(false);
    setGuideDismissed(false);
    await run(async () => {
      const result = await getControlPlane().navigate(endpoint, props.instanceId, target);
      setAddress(result.url);
      await refreshTabs();
    });
  };

  const navigateAction = (action: 'back' | 'forward' | 'reload') => {
    const endpoint = activeEndpoint();
    if (!endpoint) return Promise.resolve();
    return run(async () => {
      await getControlPlane().navigateAction(endpoint, props.instanceId, action);
      await refreshTabs();
    });
  };

  const activateTab = (tabId: string) => {
    const endpoint = activeEndpoint();
    if (!endpoint) return Promise.resolve();
    return run(async () => {
      await getControlPlane().activateTab(endpoint, props.instanceId, tabId);
      await refreshTabs();
    });
  };

  const newTab = () => {
    const endpoint = activeEndpoint();
    if (!endpoint) return Promise.resolve();
    return run(async () => {
      await getControlPlane().createTab(endpoint, props.instanceId);
      await refreshTabs();
      addressInput?.focus();
    });
  };

  const closeTab = (tabId: string) => {
    const endpoint = activeEndpoint();
    if (!endpoint) return Promise.resolve();
    return run(async () => {
      await getControlPlane().closeTab(endpoint, props.instanceId, tabId);
      await refreshTabs();
    });
  };

  const point = (event: MouseEvent | WheelEvent) => {
    const rect = canvas.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(canvas.width, (event.clientX - rect.left) * canvas.width / Math.max(1, rect.width))),
      y: Math.max(0, Math.min(canvas.height, (event.clientY - rect.top) * canvas.height / Math.max(1, rect.height)))
    };
  };

  const send = (message: Record<string, unknown>) => {
    session?.send(message);
  };

  const mouse = (event: MouseEvent, phase: 'down' | 'up' | 'move') => {
    const { x, y } = point(event);
    send({ type: 'mouse', event: phase, x, y, button: 'left', buttons: event.buttons, clickCount: 1 });
  };

  const decodeLatest = async (b64: string) => {
    if (decoding) {
      pendingFrame = b64;
      return;
    }
    decoding = true;
    let current: string | null = b64;
    while (current && !disposed) {
      try {
        const raw = atob(current);
        const bytes = new Uint8Array(raw.length);
        for (let index = 0; index < raw.length; index++) bytes[index] = raw.charCodeAt(index);
        const next = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
        if (disposed) {
          next.close();
          break;
        }
        bitmap?.close();
        bitmap = next;
        if (canvas.width !== next.width || canvas.height !== next.height) {
          canvas.width = next.width;
          canvas.height = next.height;
        }
        if (!ctx) ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
        ctx?.drawImage(next, 0, 0);
        setFrames(value => value + 1);
      } catch { /* ignore malformed frame */ }
      current = pendingFrame;
      pendingFrame = null;
    }
    decoding = false;
  };

  onMount(async () => {
    const endpoint = activeEndpoint();
    if (!endpoint) { setStatus('missing endpoint'); return; }
    try {
      const opened = await getControlPlane().openScreencast(endpoint, props.instanceId, {
        onStatus: value => { if (!disposed) setStatus(value); },
        onFrame: data => { if (!disposed) void decodeLatest(data); }
      });
      if (disposed) {
        opened.close();
        return;
      }
      session = opened;
    } catch (error) { setStatus(errorMessage(error)); }
  });

  onMount(() => {
    const endpoint = activeEndpoint();
    if (!endpoint) return;
    void refreshTabs();
    const stop = getControlPlane().subscribeEvents(endpoint, {}, event => {
      if (event.type !== 'tabs_updated' || event.instanceId !== props.instanceId) return;
      if (Array.isArray(event.tabs)) syncTabs(event.tabs);
    });
    onCleanup(stop);
  });

  onCleanup(() => {
    disposed = true;
    pendingFrame = null;
    session?.close();
    bitmap?.close();
    bitmap = undefined;
    ctx = null;
  });

  const guideVisible = () => Boolean(activeTab()) && isBlankUrl(activeTab()?.url ?? '') && !guideDismissed();

  return (
    <div class="flex min-h-0 flex-1 flex-col gap-2">
      <div class="flex min-w-0 shrink-0 items-center gap-1 overflow-x-auto pb-1">
        <For each={tabs()}>{tab => (
          <div class={`flex min-w-0 shrink-0 items-center rounded-t-md border border-b-0 ${
            tab.tabId === activeTabId()
              ? 'border-[var(--border-strong)] bg-[var(--bg-panel)]'
              : 'border-transparent bg-transparent'
          }`}>
            <button
              type="button"
              class="max-w-[180px] truncate px-2 py-1 text-left text-[10.5px] text-[var(--text-secondary)]"
              title={tab.title || tab.url}
              onClick={() => void activateTab(tab.tabId)}
            >
              {tabLabel(tab)}
            </button>
            <button
              type="button"
              class="px-1 py-1 text-[12px] leading-none text-[var(--text-faint)] hover:text-[var(--danger-text)]"
              aria-label={t('stage.closeTab')}
              title={t('stage.closeTab')}
              onClick={() => void closeTab(tab.tabId)}
            >
              ×
            </button>
          </div>
        )}</For>
        <button
          type="button"
          class="btn-secondary shrink-0 px-2 py-1 text-[12px] leading-none"
          title={t('stage.newTab')}
          aria-label={t('stage.newTab')}
          onClick={() => void newTab()}
        >
          +
        </button>
      </div>

      <div class="flex shrink-0 items-center gap-1 pb-1">
        <button
          type="button"
          class="btn-secondary px-1.5 py-0.5 text-[11px]"
          title={t('stage.back')}
          aria-label={t('stage.back')}
          disabled={!activeTab() || busy()}
          onClick={() => void navigateAction('back')}
        >
          ←
        </button>
        <button
          type="button"
          class="btn-secondary px-1.5 py-0.5 text-[11px]"
          title={t('stage.forward')}
          aria-label={t('stage.forward')}
          disabled={!activeTab() || busy()}
          onClick={() => void navigateAction('forward')}
        >
          →
        </button>
        <button
          type="button"
          class="btn-secondary px-1.5 py-0.5 text-[11px]"
          title={t('stage.reload')}
          aria-label={t('stage.reload')}
          disabled={!activeTab() || busy()}
          onClick={() => void navigateAction('reload')}
        >
          ↻
        </button>
        <input
          ref={addressInput}
          class="field min-w-0 flex-1 px-2 py-1 font-mono text-[11px]"
          value={address()}
          placeholder={t('stage.addressPlaceholder')}
          spellcheck={false}
          onFocus={() => setAddressFocused(true)}
          onBlur={() => setAddressFocused(false)}
          onInput={event => setAddress(event.currentTarget.value)}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault();
              void navigateTo();
            } else if (event.key === 'Escape') {
              setAddress(activeTab()?.url ?? 'about:blank');
              event.currentTarget.blur();
            }
          }}
        />
        <button
          type="button"
          class="btn-secondary px-2 py-0.5 text-[11px]"
          title={t('stage.go')}
          aria-label={t('stage.go')}
          disabled={!address().trim() || busy()}
          onClick={() => void navigateTo()}
        >
          →
        </button>
      </div>

      <Show when={tabsError()}>
        <p class="truncate text-[10px] text-[var(--danger-text)]">{t('stage.tabError', { message: tabsError() })}</p>
      </Show>

      <div class="flex items-center justify-between gap-2 text-[11px]">
        <div class="flex items-center gap-2 text-[var(--text-muted)]">
          <span class={`h-1.5 w-1.5 rounded-full ${dotClass(status())}`} />
          <span class="font-mono">{t('stage.cdpJpeg', { status: statusText(status()) })}</span>
        </div>
        <span class="font-mono tabular-nums text-[var(--text-muted)]">{t('stage.frames', { count: frames() })}</span>
      </div>

      <div class="stage-grid relative flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-viewport)] p-2">
        <canvas
          ref={canvas}
          class="block max-h-full max-w-full rounded-md bg-black shadow-2xl shadow-black/70 outline-none ring-1 ring-white/[0.1] focus:ring-[var(--accent)]"
          width="1280"
          height="800"
          tabIndex={0}
          onPointerDown={event => { event.currentTarget.focus(); mouse(event, 'down'); }}
          onPointerUp={event => mouse(event, 'up')}
          onPointerMove={event => { if (event.buttons) mouse(event, 'move'); }}
          onWheel={event => {
            event.preventDefault();
            const { x, y } = point(event);
            send({ type: 'wheel', x, y, deltaX: event.deltaX, deltaY: event.deltaY });
          }}
          onKeyDown={event => {
            event.preventDefault();
            send({
              type: 'key', event: 'down', key: event.key, code: event.code,
              text: event.key.length === 1 ? event.key : '', windowsVirtualKeyCode: event.keyCode
            });
          }}
          onKeyUp={event => {
            event.preventDefault();
            send({ type: 'key', event: 'up', key: event.key, code: event.code, windowsVirtualKeyCode: event.keyCode });
          }}
          onContextMenu={event => event.preventDefault()}
        />
        <Show when={guideVisible()}>
          <div
            class="absolute inset-0 z-10 flex items-center justify-center bg-[var(--bg-subtle)] p-4"
            onClick={() => setGuideDismissed(true)}
          >
            <div class="max-w-md text-center" onClick={event => event.stopPropagation()}>
              <p class="text-sm font-medium text-[var(--text-primary)]">{t('stage.blankHint')}</p>
              <div class="mt-3 flex flex-wrap justify-center gap-2">
                <button
                  type="button"
                  class="btn-secondary px-2.5 py-1 text-[11px]"
                  onClick={() => void navigateTo('example.com')}
                >
                  example.com
                </button>
                <button
                  type="button"
                  class="btn-secondary px-2.5 py-1 text-[11px]"
                  onClick={() => void navigateTo('example.org')}
                >
                  example.org
                </button>
              </div>
              <p class="mt-2 text-[10.5px] text-[var(--text-faint)]">{t('stage.blankDismiss')}</p>
            </div>
          </div>
        </Show>
      </div>

      <p class="text-right text-[10.5px] text-[var(--text-ghost)]">{t('stage.interactiveHint')}</p>
    </div>
  );
}

function PtyView(props: { containerId: string }) {
  let host!: HTMLDivElement;
  let term: any;
  let fit: any;
  let session: PtySession | undefined;
  let observer: ResizeObserver | undefined;
  let disposed = false;
  const [status, setStatus] = createSignal('loading terminal…');

  // Keep live terminal colors synced with the active UI theme without reconnecting PTY.
  createEffect(() => {
    void theme();
    if (term) term.options.theme = currentThemeMeta().terminal;
  });

  onMount(async () => {
    const endpoint = activeEndpoint();
    if (!endpoint) { setStatus('missing endpoint'); return; }
    try {
      const [{ Terminal }, { FitAddon }, { WebglAddon }] = await Promise.all([
        import('@xterm/xterm'), import('@xterm/addon-fit'), import('@xterm/addon-webgl')
      ]);
      await import('@xterm/xterm/css/xterm.css');
      if (disposed) return;
      term = new Terminal({
        cursorBlink: true,
        convertEol: true,
        fontSize: 13,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
        theme: currentThemeMeta().terminal
      });
      fit = new FitAddon();
      term.loadAddon(fit);
      term.open(host);
      try { term.loadAddon(new WebglAddon()); } catch { /* WebGL terminal is optional */ }
      fit.fit();

      const resize = () => {
        fit?.fit();
        session?.resize(term.cols, term.rows);
      };

      setStatus('connecting');
      const opened = await getControlPlane().openPty(endpoint, props.containerId, {
        onStatus: value => {
          if (disposed) return;
          setStatus(value);
          if (value === 'live') {
            resize();
            term.focus();
          }
        },
        onData: chunk => {
          if (!disposed) term.write(chunk);
        }
      });
      if (disposed) {
        opened.close();
        return;
      }
      session = opened;
      term.onData((data: string) => session?.sendInput(data));
      observer = new ResizeObserver(resize);
      observer.observe(host);
      resize();
    } catch (error) { setStatus(errorMessage(error)); }
  });

  onCleanup(() => {
    disposed = true;
    observer?.disconnect();
    session?.close();
    term?.dispose();
  });

  return (
    <div class="flex min-h-0 flex-1 flex-col gap-2">
      <div class="flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
        <span class={`h-1.5 w-1.5 rounded-full ${dotClass(status())}`} />
        <span class="font-mono">{t('stage.dockerTty', { status: statusText(status()) })}</span>
      </div>
      <div
        ref={host}
        class="min-h-0 flex-1 overflow-hidden rounded-[10px] border border-[var(--border-subtle)] p-1.5"
        style={{ background: currentThemeMeta().terminal.background }}
      />
    </div>
  );
}

export default function LiveStage() {
  const mode = stageMode;
  const setMode = setStageMode;
  const [attached, setAttached] = createSignal(true);
  const endpoint = () => activeEndpoint();

  createEffect(() => {
    if (mode() === 'screencast' && selectedInstanceId()) setAttached(true);
  });
  createEffect(() => {
    if (mode() === 'pty' && selectedContainerId()) setAttached(true);
  });
  createEffect(() => {
    if (stageAttachTick() > 0) setAttached(true);
  });

  const hasTarget = () => mode() === 'screencast' ? Boolean(selectedInstanceId()) : Boolean(selectedContainerId());

  return (
    <section class="panel flex min-h-[360px] flex-col gap-3 p-3 min-[880px]:min-h-0">
      {/* Unified Stage Header & Controls */}
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2.5">
        <div class="flex items-center gap-2.5">
          <div class="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-input)] p-0.5">
            <button
              type="button"
              class={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition ${
                mode() === 'screencast'
                  ? 'bg-[var(--seg-active-bg)] text-[var(--text-primary)] shadow-sm'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
              onClick={() => setMode('screencast')}
            >
              <MonitorIcon class="h-3.5 w-3.5" />
              <span>{t('stage.screencast')}</span>
            </button>
            <button
              type="button"
              class={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition ${
                mode() === 'pty'
                  ? 'bg-[var(--seg-active-bg)] text-[var(--text-primary)] shadow-sm'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
              onClick={() => setMode('pty')}
            >
              <TerminalIcon class="h-3.5 w-3.5" />
              <span>{t('stage.pty')}</span>
            </button>
          </div>
          <h2 class="sr-only">{t('stage.title')}</h2>
        </div>

        <div class="flex min-w-0 flex-1 items-center justify-end gap-2">
          <Show
            when={mode() === 'screencast'}
            fallback={
              <select
                class="field max-w-[240px] flex-1 px-2.5 py-1 font-mono text-xs"
                value={selectedContainerId()}
                onChange={e => setSelectedContainerId(e.currentTarget.value)}
              >
                <option value="">{t('stage.selectContainer')}</option>
                <For each={containers()}>{(item) => (
                  <option value={item.id}>{(item.name ?? item.image ?? item.id).slice(0, 28)}</option>
                )}</For>
              </select>
            }
          >
            <select
              class="field max-w-[240px] flex-1 px-2.5 py-1 font-mono text-xs"
              value={selectedInstanceId()}
              onChange={e => setSelectedInstanceId(e.currentTarget.value)}
            >
              <option value="">{t('stage.selectInstance')}</option>
              <For each={instances()}>{(item) => (
                <option value={item.id}>{item.id.slice(0, 8)} · {item.kind ?? 'chromium'}</option>
              )}</For>
            </select>
          </Show>

          <Show when={endpoint() && hasTarget()}>
            <button
              type="button"
              class={`inline-flex shrink-0 items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                attached()
                  ? 'btn-secondary hover:border-[var(--danger-border)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger-text)]'
                  : 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
              }`}
              onClick={() => setAttached(value => !value)}
            >
              <UnplugIcon class="h-3 w-3" />
              <span>{attached() ? t('stage.detach') : t('stage.attach')}</span>
            </button>
          </Show>
        </div>
      </div>

      {/* Stage Body */}
      <Show
        when={endpoint()?.token}
        fallback={
          <div class="stage-grid flex min-h-0 flex-1 flex-col items-center justify-center rounded-[10px] border border-dashed border-[var(--border-strong)] bg-[var(--bg-subtle)] p-6 text-center">
            <div class="chip mb-2.5 flex h-9 w-9 items-center justify-center rounded-xl text-[var(--text-muted)]">
              <MonitorIcon class="h-4 w-4" />
            </div>
            <p class="text-xs font-medium text-[var(--text-secondary)]">{t('stage.selectEndpoint')}</p>
            <p class="mt-1 max-w-xs text-[11px] leading-relaxed text-[var(--text-faint)]">{t('stage.description')}</p>
          </div>
        }
      >
        <Show
          when={hasTarget()}
          fallback={
            <div class="stage-grid flex min-h-0 flex-1 flex-col items-center justify-center rounded-[10px] border border-dashed border-[var(--border-strong)] bg-[var(--bg-subtle)] p-6 text-center">
              <div class="chip mb-2.5 flex h-9 w-9 items-center justify-center rounded-xl text-[var(--text-muted)]">
                <Show when={mode() === 'screencast'} fallback={<TerminalIcon class="h-4 w-4" />}>
                  <MonitorIcon class="h-4 w-4" />
                </Show>
              </div>
              <p class="text-xs font-medium text-[var(--text-secondary)]">
                {mode() === 'screencast' ? t('stage.selectInstanceForScreencast') : t('stage.selectContainerForPty')}
              </p>
              <p class="mt-1 max-w-xs text-[11px] leading-relaxed text-[var(--text-faint)]">{t('stage.description')}</p>
            </div>
          }
        >
          <Show
            when={attached()}
            fallback={
              <div class="stage-grid flex min-h-0 flex-1 flex-col items-center justify-center rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-6 text-center">
                <p class="text-xs text-[var(--text-muted)]">{t('stage.detached')}</p>
                <button type="button" class="btn-secondary mt-3 px-3 py-1.5 text-xs" onClick={() => setAttached(true)}>
                  {t('stage.attach')}
                </button>
              </div>
            }
          >
            <Show
              when={mode() === 'screencast'}
              fallback={
                <Show when={selectedContainerId()} keyed>
                  {(id) => <PtyView containerId={id} />}
                </Show>
              }
            >
              <Show when={selectedInstanceId()} keyed>
                {(id) => <ScreencastView instanceId={id} />}
              </Show>
            </Show>
          </Show>
        </Show>
      </Show>
    </section>
  );
}
