import { For, Show, createEffect, createSignal, onCleanup, onMount } from 'solid-js';
import { isDesktopApp } from '../lib/token-vault';
import { errorMessage, locale, t, toggleLocale } from '../i18n';
import {
  adapterReady, gatewayBaseUrl, getControlPlane, getGateway, setGatewayBaseUrl,
  type GatewayTunnel, type NodeMetrics
} from '../services';
import {
  activeEndpoint, addEndpoint, endpoints, removeEndpoint, setActiveId,
  setEndpointToken, updateEndpoint, type EndpointKind
} from '../stores/endpoints';
import { BrandMark, EditIcon, KeyIcon, PlusIcon, ServerIcon, TrashIcon } from './Icons';

const gb = (value: number) => (value / 1024).toFixed(value >= 1024 ? 1 : 2);

export default function Sidebar() {
  const [label, setLabel] = createSignal('');
  const [baseUrl, setBaseUrl] = createSignal('http://127.0.0.1:49152');
  const [kind, setKind] = createSignal<EndpointKind>('local');
  const [probe, setProbe] = createSignal('');
  const [probeOk, setProbeOk] = createSignal<boolean | null>(null);
  const [probing, setProbing] = createSignal(false);
  const [editingId, setEditingId] = createSignal<string | null>(null);
  const [drawer, setDrawer] = createSignal<'none' | 'endpoint' | 'ssh'>('none');

  const [vpsHost, setVpsHost] = createSignal('');
  const [vpsPort, setVpsPort] = createSignal('22');
  const [vpsUser, setVpsUser] = createSignal('mybrowser');
  const [vpsRemotePort, setVpsRemotePort] = createSignal('');
  const [vpsKeyPath, setVpsKeyPath] = createSignal('');
  const [vpsHostHash, setVpsHostHash] = createSignal('');
  const [gatewayMessage, setGatewayMessage] = createSignal('');
  const [gatewayTunnels, setGatewayTunnels] = createSignal<GatewayTunnel[]>([]);
  const [metrics, setMetrics] = createSignal<Record<string, NodeMetrics>>({});

  const refreshMetrics = async (endpoint: { id: string; token: string; baseUrl: string; kind: EndpointKind; label: string }) => {
    if (!endpoint.token || !adapterReady()) return;
    try {
      const value = await getControlPlane().getNodeMetrics(endpoint);
      setMetrics(previous => ({ ...previous, [endpoint.id]: value }));
    } catch { /* node may be offline; keep the last reading */ }
  };

  const refreshAllMetrics = () => {
    if (document.visibilityState === 'hidden' || !adapterReady()) return;
    for (const endpoint of endpoints()) void refreshMetrics(endpoint);
  };

  const loadTunnels = async () => {
    if (!adapterReady()) return;
    try {
      setGatewayTunnels(await getGateway().listTunnels());
    } catch { setGatewayTunnels([]); }
  };

  createEffect(() => {
    if (!adapterReady()) return;
    void gatewayBaseUrl();
    void loadTunnels();
    void refreshAllMetrics();
  });

  onMount(() => {
    const timer = window.setInterval(refreshAllMetrics, 10_000);
    const onVisible = () => { if (document.visibilityState === 'visible') refreshAllMetrics(); };
    document.addEventListener('visibilitychange', onVisible);
    onCleanup(() => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    });
  });

  const addSshVps = async () => {
    if (!vpsHost().trim() || !vpsUser().trim() || !vpsRemotePort().trim() || !vpsKeyPath().trim()) {
      setGatewayMessage(t('sidebar.requiredFields'));
      return;
    }
    setGatewayMessage(t('sidebar.tunnelOpening'));
    try {
      const result = await getGateway().createTunnel({
        host: vpsHost().trim(),
        port: Number(vpsPort()) || 22,
        username: vpsUser().trim(),
        privateKeyPath: vpsKeyPath().trim(),
        remotePort: Number(vpsRemotePort()),
        ...(vpsHostHash().trim() ? { hostHash: vpsHostHash().trim() } : {})
      });
      addEndpoint({ label: `VPS ${vpsHost().trim()}`, baseUrl: result.localUrl, kind: 'ssh' });
      setGatewayMessage(t('sidebar.tunnelReady', { url: result.localUrl }));
      setDrawer('none');
      await loadTunnels();
    } catch (error) { setGatewayMessage(errorMessage(error)); }
  };

  const closeTunnel = async (id: string) => {
    try {
      await getGateway().closeTunnel(id);
      await loadTunnels();
    } catch { /* gateway may be gone */ }
  };

  const current = () => activeEndpoint();
  const kindLabel = (value: EndpointKind) => value === 'local' ? t('sidebar.kind.local') : value === 'wsl2' ? t('sidebar.kind.wsl2') : t('sidebar.kind.ssh');

  const add = () => {
    if (!label().trim() || !baseUrl().trim()) return;
    addEndpoint({ label: label().trim(), baseUrl: baseUrl().trim().replace(/\/+$/, ''), kind: kind() });
    setLabel('');
    setDrawer('none');
  };

  const check = async () => {
    const endpoint = current();
    if (!endpoint) return;
    setProbing(true);
    setProbeOk(null);
    setProbe(t('sidebar.probing'));
    const started = performance.now();
    try {
      const result = await getControlPlane().health(endpoint);
      setProbeOk(true);
      setProbe(`${result.status ?? 'ok'} · ${Math.round(performance.now() - started)} ms`);
      void refreshMetrics(endpoint);
    } catch (error) {
      setProbeOk(false);
      setProbe(errorMessage(error));
    } finally {
      setProbing(false);
    }
  };

  const toggleDrawer = (target: 'endpoint' | 'ssh') => {
    setDrawer(currentDrawer => currentDrawer === target ? 'none' : target);
  };

  return (
    <aside class="flex w-[256px] shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-rail)] lg:w-[280px]">
      {/* Brand header */}
      <div class="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5">
        <div class="flex min-w-0 items-center gap-2">
          <BrandMark class="h-5 w-5 shrink-0 text-[var(--text-primary)]" />
          <span class="truncate text-[13px] font-semibold tracking-tight text-[var(--text-primary)]">{t('sidebar.brand')}</span>
        </div>
        <button
          type="button"
          class="btn-secondary px-2 py-0.5 text-[11px] font-medium"
          onClick={toggleLocale}
        >
          {locale() === 'zh-CN' ? 'EN' : '中文'}
        </button>
      </div>

      {/* Scrollable workspace content */}
      <div class="scroll-pane flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-3">
        {/* Step 1: Execution Nodes */}
        <section class="space-y-2">
          <div class="flex items-center justify-between px-0.5">
            <h2 class="text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--text-muted)]">{t('sidebar.title')}</h2>
            <span class="font-mono text-[10px] tabular-nums text-[var(--text-faint)]">{endpoints().length}</span>
          </div>

          <div class="space-y-1.5">
            <For each={endpoints()}>{(endpoint) => {
              const isSelected = () => activeEndpoint()?.id === endpoint.id;
              const reading = () => metrics()[endpoint.id];
              const isEditing = () => editingId() === endpoint.id;
              return (
                <div class={`p-2.5 ${isSelected() ? 'card-active' : 'card-idle'}`}>
                  <div class="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      class="min-w-0 flex-1 text-left"
                      onClick={() => {
                        setActiveId(endpoint.id);
                        setProbe('');
                        setProbeOk(null);
                      }}
                    >
                      <div class="flex items-center gap-1.5">
                        <span
                          class={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            reading() ? 'bg-[var(--ok)]' : endpoint.token ? 'bg-[var(--warn)]' : 'bg-[var(--text-ghost)]'
                          }`}
                        />
                        <span class="truncate text-[12.5px] font-medium text-[var(--text-primary)]">{endpoint.label}</span>
                      </div>
                      <p class="mt-0.5 truncate pl-3 font-mono text-[10.5px] text-[var(--text-faint)]">
                        {endpoint.baseUrl.replace(/^https?:\/\//, '')}
                      </p>
                    </button>

                    <div class="flex shrink-0 items-center gap-1">
                      <span class="chip rounded px-1.5 py-0.5 text-[9.5px] font-medium">
                        {kindLabel(endpoint.kind)}
                      </span>
                      <Show when={isSelected()}>
                        <button
                          type="button"
                          title={t('sidebar.editUrl')}
                          aria-label={t('sidebar.editUrl')}
                          class="rounded p-1 text-[var(--text-faint)] transition hover:bg-[var(--btn-sec-hover)] hover:text-[var(--text-primary)]"
                          onClick={() => setEditingId(isEditing() ? null : endpoint.id)}
                        >
                          <EditIcon class="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          title={t('sidebar.removeNode')}
                          aria-label={t('sidebar.removeNode')}
                          class="rounded p-1 text-[var(--text-faint)] transition hover:bg-[var(--danger-soft)] hover:text-[var(--danger-text)]"
                          onClick={() => {
                            if (isEditing()) setEditingId(null);
                            removeEndpoint(endpoint.id);
                          }}
                        >
                          <TrashIcon class="h-3 w-3" />
                        </button>
                      </Show>
                    </div>
                  </div>

                  <Show when={isSelected() && isEditing()}>
                    <div class="mt-2 flex gap-1.5">
                      <input
                        class="field min-w-0 flex-1 px-2 py-1 font-mono text-[11px]"
                        value={endpoint.baseUrl}
                        onChange={event => updateEndpoint(endpoint.id, { baseUrl: event.currentTarget.value.trim().replace(/\/+$/, '') })}
                        onKeyDown={event => { if (event.key === 'Enter' || event.key === 'Escape') setEditingId(null); }}
                        aria-label="Endpoint URL"
                      />
                    </div>
                  </Show>

                  <Show when={reading()}>{(r) => {
                    const ratio = () => r().memAvailableMb / Math.max(1, r().memTotalMb);
                    const barColor = () => ratio() < 0.2 ? 'bg-[var(--danger)]' : ratio() < 0.4 ? 'bg-[var(--warn)]' : 'bg-[var(--accent)]';
                    return (
                      <div class="mt-2 border-t border-[var(--border-faint)] pt-1.5">
                        <div class="flex items-center justify-between gap-2 font-mono text-[10px] tabular-nums text-[var(--text-muted)]">
                          <span>{t('metrics.slots', { active: r().activeInstances, max: r().maxInstances })}</span>
                          <span class="truncate text-[var(--text-faint)]">{t('metrics.memory', { free: gb(r().memAvailableMb), total: gb(r().memTotalMb), load: r().cpuLoad1m.toFixed(2) })}</span>
                        </div>
                        <div class="mt-1 h-[3px] overflow-hidden rounded-full bg-[var(--border-subtle)]">
                          <div class={`h-full rounded-full transition-all duration-300 ${barColor()}`} style={{ width: `${Math.max(2, Math.min(100, ratio() * 100))}%` }} />
                        </div>
                      </div>
                    );
                  }}</Show>
                </div>
              );
            }}</For>

            <Show when={!endpoints().length}>
              <div class="rounded-[10px] border border-dashed border-[var(--border-strong)] bg-[var(--chip-bg)] p-3 text-[11px] leading-relaxed text-[var(--text-faint)]">
                {t('sidebar.noEndpoints')}
              </div>
            </Show>
          </div>
        </section>

        {/* Step 2: Active Node Connection */}
        <section class="panel space-y-2.5 p-3">
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.1em] text-[var(--text-muted)]">
              <KeyIcon class="h-3 w-3 text-[var(--text-faint)]" />
              <span>{t('sidebar.connection')}</span>
            </div>
            <span class="chip rounded-full px-1.5 py-0.5 text-[9.5px]">
              {isDesktopApp() ? t('sidebar.keychainActive') : t('sidebar.memoryOnly')}
            </span>
          </div>

          <Show when={current()} fallback={<p class="text-xs text-[var(--text-faint)]">{t('sidebar.selectNode')}</p>}>
            <div class="space-y-2">
              <input
                type="password"
                autocomplete="off"
                class="field w-full px-2.5 py-1.5 font-mono text-xs"
                placeholder={t('sidebar.tokenPlaceholder')}
                value={current()?.token ?? ''}
                onInput={event => {
                  const endpoint = current();
                  if (endpoint) setEndpointToken(endpoint.id, event.currentTarget.value.trim());
                }}
              />
              <div class="flex items-center justify-between gap-2">
                <button
                  type="button"
                  disabled={probing()}
                  class="btn-secondary shrink-0 px-2.5 py-1 text-[11.5px] font-medium disabled:opacity-50"
                  onClick={() => void check()}
                >
                  {t('sidebar.probe')}
                </button>
                <Show when={probe()}>
                  <span
                    class={`truncate font-mono text-[11px] tabular-nums ${
                      probeOk() === true ? 'text-[var(--ok-text)]' : probeOk() === false ? 'text-[var(--danger-text)]' : 'text-[var(--text-muted)]'
                    }`}
                    title={probe()}
                  >
                    {probe()}
                  </span>
                </Show>
              </div>
            </div>
          </Show>
        </section>

        {/* Active SSH Tunnels */}
        <Show when={gatewayTunnels().length > 0}>
          <section class="panel space-y-1.5 p-2.5">
            <p class="px-0.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-[var(--text-faint)]">{t('sidebar.tunnels')}</p>
            <For each={gatewayTunnels()}>{(tunnel) => (
              <div class="flex items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 font-mono text-[10.5px] text-[var(--text-muted)]">
                <span class="truncate">{tunnel.host} → {tunnel.localUrl.replace('http://', '')}</span>
                <button type="button" class="shrink-0 text-[var(--danger-text)] transition hover:opacity-80" onClick={() => void closeTunnel(tunnel.id)}>
                  {t('sidebar.close')}
                </button>
              </div>
            )}</For>
          </section>
        </Show>

        {/* Step 3: Collapsible Add Endpoint / Add SSH VPS Drawers */}
        <section class="mt-auto space-y-2 pt-1">
          <div class="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              class={`flex items-center justify-center gap-1 rounded-lg border px-2 py-1.5 text-[11px] font-medium transition ${
                drawer() === 'endpoint'
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                  : 'btn-secondary'
              }`}
              onClick={() => toggleDrawer('endpoint')}
            >
              <PlusIcon class="h-3 w-3" />
              <span class="truncate">{t('sidebar.addEndpoint')}</span>
            </button>
            <button
              type="button"
              class={`flex items-center justify-center gap-1 rounded-lg border px-2 py-1.5 text-[11px] font-medium transition ${
                drawer() === 'ssh'
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                  : 'btn-secondary'
              }`}
              onClick={() => toggleDrawer('ssh')}
            >
              <ServerIcon class="h-3 w-3" />
              <span class="truncate">{t('sidebar.addSshVps')}</span>
            </button>
          </div>

          <Show when={drawer() === 'endpoint'}>
            <div class="panel space-y-2 p-3">
              <div class="flex items-center justify-between">
                <p class="text-[11px] font-semibold uppercase tracking-[0.1em] text-[var(--text-muted)]">{t('sidebar.addEndpoint')}</p>
                <button type="button" class="text-[10.5px] text-[var(--text-faint)] hover:text-[var(--text-primary)]" onClick={() => setDrawer('none')}>{t('sidebar.cancel')}</button>
              </div>
              <input class="field w-full px-2.5 py-1.5 text-xs" placeholder={t('sidebar.name')} value={label()} onInput={event => setLabel(event.currentTarget.value)} />
              <input class="field w-full px-2.5 py-1.5 font-mono text-xs" placeholder={t('sidebar.urlPlaceholder')} value={baseUrl()} onInput={event => setBaseUrl(event.currentTarget.value)} />
              <select class="field w-full px-2.5 py-1.5 text-xs" value={kind()} onChange={event => setKind(event.currentTarget.value as EndpointKind)}>
                <option value="local">{t('sidebar.kind.local')}</option>
                <option value="wsl2">{t('sidebar.kind.wsl2')}</option>
                <option value="ssh">{t('sidebar.kind.ssh')}</option>
              </select>
              <button type="button" class="btn-primary w-full px-3 py-1.5 text-xs" onClick={add}>{t('sidebar.addNode')}</button>
            </div>
          </Show>

          <Show when={drawer() === 'ssh'}>
            <div class="panel space-y-2 p-3">
              <div class="flex items-center justify-between">
                <p class="text-[11px] font-semibold uppercase tracking-[0.1em] text-[var(--text-muted)]">{t('sidebar.addSshVps')}</p>
                <button type="button" class="text-[10.5px] text-[var(--text-faint)] hover:text-[var(--text-primary)]" onClick={() => setDrawer('none')}>{t('sidebar.cancel')}</button>
              </div>
              <p class="text-[10.5px] leading-4 text-[var(--text-faint)]">{t('sidebar.sshHint')}</p>
              <div class="grid grid-cols-2 gap-1.5">
                <input
                  class="field col-span-2 px-2 py-1 font-mono text-[11px]"
                  placeholder={t('sidebar.gatewayUrl')}
                  value={gatewayBaseUrl()}
                  onChange={e => setGatewayBaseUrl(e.currentTarget.value)}
                />
                <input class="field col-span-2 px-2 py-1 font-mono text-[11px]" placeholder={t('sidebar.vpsHost')} value={vpsHost()} onInput={e => setVpsHost(e.currentTarget.value)} />
                <input class="field px-2 py-1 font-mono text-[11px]" placeholder={t('sidebar.sshPort')} value={vpsPort()} onInput={e => setVpsPort(e.currentTarget.value)} />
                <input class="field px-2 py-1 font-mono text-[11px]" placeholder={t('sidebar.username')} value={vpsUser()} onInput={e => setVpsUser(e.currentTarget.value)} />
                <input class="field px-2 py-1 font-mono text-[11px]" placeholder={t('sidebar.remotePort')} value={vpsRemotePort()} onInput={e => setVpsRemotePort(e.currentTarget.value)} />
                <input class="field px-2 py-1 font-mono text-[11px]" placeholder={t('sidebar.hostHash')} value={vpsHostHash()} onInput={e => setVpsHostHash(e.currentTarget.value)} />
                <input class="field col-span-2 px-2 py-1 font-mono text-[11px]" placeholder={t('sidebar.keyPath')} value={vpsKeyPath()} onInput={e => setVpsKeyPath(e.currentTarget.value)} />
              </div>
              <button type="button" class="btn-primary w-full px-3 py-1.5 text-xs" onClick={() => void addSshVps()}>{t('sidebar.connectVps')}</button>
              <Show when={gatewayMessage()}><p class="text-[10.5px] leading-4 text-[var(--text-muted)]">{gatewayMessage()}</p></Show>
            </div>
          </Show>
        </section>
      </div>
    </aside>
  );
}
