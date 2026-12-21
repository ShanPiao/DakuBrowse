import { createSignal } from 'solid-js';
import { isDesktopApp } from '../lib/token-vault';
import { createHttpControlPlaneAdapter, createHttpGatewayAdapter } from './http-adapter';
import type { ControlPlaneAdapter, GatewayAdapter } from './types';

export type * from './types';

const GATEWAY_STORAGE_KEY = 'mybrowser.console.gateway.v1';

function detectDemoMode(): boolean {
  try {
    return new URLSearchParams(window.location.search).get('demo') === '1';
  } catch {
    return false;
  }
}

function initialGatewayUrl(): string {
  try {
    const fromQuery = new URLSearchParams(window.location.search).get('gateway');
    if (fromQuery !== null) return fromQuery.trim().replace(/\/+$/, '');
    const fromStorage = window.localStorage.getItem(GATEWAY_STORAGE_KEY);
    if (fromStorage !== null) return fromStorage.trim().replace(/\/+$/, '');
  } catch { /* storage can be disabled */ }
  const fromEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_GATEWAY_URL;
  return (fromEnv ?? '').trim().replace(/\/+$/, '');
}

const demoMode = detectDemoMode();
const [gatewayBaseUrl, setGatewayBaseUrlSignal] = createSignal<string>(initialGatewayUrl());
const [adapterReady, setAdapterReady] = createSignal<boolean>(!demoMode);
let gatewaySecret = '';

/** Per-session secret injected by the Tauri shell; never persisted. */
export function getGatewaySecret(): string {
  return gatewaySecret;
}

let activeControlPlane: ControlPlaneAdapter = createHttpControlPlaneAdapter();
let activeGateway: GatewayAdapter = createHttpGatewayAdapter(gatewayBaseUrl, getGatewaySecret);

if (!demoMode && isDesktopApp()) {
  const tauri = window.__TAURI_INTERNALS__;
  void tauri?.invoke<{ url?: string; secret?: string }>('get_gateway_config')
    .then(config => {
      if (config?.secret) gatewaySecret = config.secret;
      if (config?.url) setGatewayBaseUrlSignal(config.url.trim().replace(/\/+$/, ''));
    })
    .catch(() => { /* gateway is optional; direct Manager use still works */ });
}

if (demoMode) {
  void import('./mock-adapter').then(({ createMockAdapters }) => {
    const mocks = createMockAdapters();
    activeControlPlane = mocks.controlPlane;
    activeGateway = mocks.gateway;
    setAdapterReady(true);
  });
}

export function isDemoMode(): boolean {
  return demoMode;
}

export { adapterReady, gatewayBaseUrl };

export function setGatewayBaseUrl(value: string): void {
  const clean = value.trim().replace(/\/+$/, '');
  setGatewayBaseUrlSignal(clean);
  try {
    if (clean) window.localStorage.setItem(GATEWAY_STORAGE_KEY, clean);
    else window.localStorage.removeItem(GATEWAY_STORAGE_KEY);
  } catch { /* memory only */ }
}

export function getControlPlane(): ControlPlaneAdapter {
  return activeControlPlane;
}

export function getGateway(): GatewayAdapter {
  return activeGateway;
}

/** Allow external hosts (e.g. Tauri sidecar, Daku shell, unit tests) to inject custom adapters. */
export function setControlPlaneAdapter(adapter: ControlPlaneAdapter): void {
  activeControlPlane = adapter;
}

export function setGatewayAdapter(adapter: GatewayAdapter): void {
  activeGateway = adapter;
}
