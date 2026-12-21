interface TauriInternals {
  invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
  }
}

/** Desktop-only adapter. Browser builds keep the token in memory only. */
export function isDesktopApp(): boolean {
  return typeof window !== 'undefined' && typeof window.__TAURI_INTERNALS__?.invoke === 'function';
}

export async function loadStoredToken(endpointId: string): Promise<string | null> {
  if (!isDesktopApp()) return null;
  return window.__TAURI_INTERNALS__!.invoke<string | null>('get_node_token', { endpointId });
}

export async function persistToken(endpointId: string, token: string): Promise<void> {
  if (!isDesktopApp()) return;
  await window.__TAURI_INTERNALS__!.invoke<void>('save_node_token', { endpointId, token });
}

export async function clearStoredToken(endpointId: string): Promise<void> {
  if (!isDesktopApp()) return;
  await window.__TAURI_INTERNALS__!.invoke<void>('delete_node_token', { endpointId });
}
