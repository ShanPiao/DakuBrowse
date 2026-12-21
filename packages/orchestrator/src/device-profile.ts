export interface AndroidDeviceProfile {
  model?: string;
  brand?: string;
  serialno?: string;
  androidId?: string;
  width?: number;
  height?: number;
  dpi?: number;
}

export interface DeviceProfile {
  hostname?: string;
  macAddress?: string;
  android?: AndroidDeviceProfile;
}

export interface NormalizedDeviceProfile {
  hostname?: string;
  macAddress?: string;
  android: AndroidDeviceProfile;
}

const hostnamePattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const macPattern = /^(?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/;
const androidValue = /^[A-Za-z0-9._ +/@:-]{1,80}$/;

function text(value: unknown, name: string, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error('Invalid ' + name);
  return value;
}

function dimension(value: unknown, name: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0 || (value as number) > maximum) {
    throw new Error(`${name} must be a positive integer no greater than ${maximum}`);
  }
  return value as number;
}

export function normalizeDeviceProfile(input: unknown): NormalizedDeviceProfile {
  if (input === undefined) return { android: {} };
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Device profile must be an object');
  const value = input as Record<string, unknown>;
  const unknown = Object.keys(value).filter(key => !['hostname', 'macAddress', 'android'].includes(key));
  if (unknown.length) throw new Error('Unknown device profile fields: ' + unknown.join(', '));
  const android = value.android;
  if (android !== undefined && (!android || typeof android !== 'object' || Array.isArray(android))) throw new Error('android profile must be an object');
  const a = (android ?? {}) as Record<string, unknown>;
  const androidKeys = ['model', 'brand', 'serialno', 'androidId', 'width', 'height', 'dpi'];
  const unknownAndroid = Object.keys(a).filter(key => !androidKeys.includes(key));
  if (unknownAndroid.length) throw new Error('Unknown android fields: ' + unknownAndroid.join(', '));
  return {
    ...(value.hostname !== undefined ? { hostname: text(value.hostname, 'hostname', hostnamePattern) } : {}),
    ...(value.macAddress !== undefined ? { macAddress: text(value.macAddress, 'macAddress', macPattern) } : {}),
    android: {
      ...(a.model !== undefined ? { model: text(a.model, 'android.model', androidValue) } : {}),
      ...(a.brand !== undefined ? { brand: text(a.brand, 'android.brand', androidValue) } : {}),
      ...(a.serialno !== undefined ? { serialno: text(a.serialno, 'android.serialno', androidValue) } : {}),
      ...(a.androidId !== undefined ? { androidId: text(a.androidId, 'android.androidId', /^[A-Za-z0-9._-]{1,64}$/) } : {}),
      ...(a.width !== undefined ? { width: dimension(a.width, 'android.width', 10000) } : {}),
      ...(a.height !== undefined ? { height: dimension(a.height, 'android.height', 10000) } : {}),
      ...(a.dpi !== undefined ? { dpi: dimension(a.dpi, 'android.dpi', 1000) } : {})
    }
  };
}

export function deviceProfileEnvironment(profile: NormalizedDeviceProfile): Record<string, string> {
  const env: Record<string, string> = {};
  if (profile.hostname) env.MYBROWSER_DEVICE_HOSTNAME = profile.hostname;
  if (profile.macAddress) env.MYBROWSER_DEVICE_MAC = profile.macAddress;
  if (profile.android.model) env.MYBROWSER_ANDROID_MODEL = profile.android.model;
  if (profile.android.brand) env.MYBROWSER_ANDROID_BRAND = profile.android.brand;
  if (profile.android.serialno) env.MYBROWSER_ANDROID_SERIALNO = profile.android.serialno;
  if (profile.android.androidId) env.MYBROWSER_ANDROID_ID = profile.android.androidId;
  if (profile.android.width !== undefined) env.MYBROWSER_ANDROID_WIDTH = String(profile.android.width);
  if (profile.android.height !== undefined) env.MYBROWSER_ANDROID_HEIGHT = String(profile.android.height);
  if (profile.android.dpi !== undefined) env.MYBROWSER_ANDROID_DPI = String(profile.android.dpi);
  return env;
}

export function androidBuildProps(profile: NormalizedDeviceProfile): string {
  const android = profile.android;
  const lines: string[] = [];
  if (android.model) lines.push(`ro.product.model=${android.model}`);
  if (android.brand) lines.push(`ro.product.brand=${android.brand}`);
  if (android.serialno) lines.push(`ro.serialno=${android.serialno}`);
  if (android.androidId) lines.push(`ro.mybrowser.android_id=${android.androidId}`);
  if (android.width) lines.push(`ro.mybrowser.display_width=${android.width}`);
  if (android.height) lines.push(`ro.mybrowser.display_height=${android.height}`);
  if (android.dpi) lines.push(`ro.mybrowser.display_dpi=${android.dpi}`);
  return lines.join('\n');
}
