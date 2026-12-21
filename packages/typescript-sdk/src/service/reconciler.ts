import { execFile } from 'node:child_process';
import { readFile, readdir, rm, writeFile, rename, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { FlightRecorder } from '../flight-recorder.js';
import { destroyNetns, runNetnsHelper } from './netns.js';
import { readRuntimeState, runtimeStateFileName as runtimeStateName } from './runtime-state.js';

function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function wait(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function terminatePid(pid: number): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || !processAlive(pid)) return false;
  try { process.kill(pid, 'SIGTERM'); } catch { return false; }
  for (let attempt = 0; attempt < 20; attempt++) {
    await wait(100);
    if (!processAlive(pid)) return true;
  }
  try { process.kill(pid, 'SIGKILL'); } catch { /* already gone or inaccessible */ }
  return true;
}

async function findBrowserPids(profilePath: string | undefined): Promise<number[]> {
  if (process.platform !== 'linux' || !profilePath) return [];
  try {
    const entries = await readdir('/proc');
    const pids: number[] = [];
    for (const entry of entries) {
      if (!/^[0-9]+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid === process.pid) continue;
      try {
        const command = (await readFile(`/proc/${entry}/cmdline`, 'utf8')).replace(/\0/g, ' ');
        if (command.includes(profilePath) && /chrome|chromium|headless_shell/i.test(command)) pids.push(pid);
      } catch { /* process exited */ }
    }
    return pids;
  } catch {
    return [];
  }
}

async function cleanupStalePersonaLocks(serviceDirectory: string): Promise<number> {
  const directory = join(serviceDirectory, 'persona-locks');
  let removed = 0;
  let entries: string[] = [];
  try { entries = await readdir(directory); } catch { return 0; }
  for (const entry of entries) {
    if (!entry.endsWith('.lock')) continue;
    const path = join(directory, entry);
    try {
      const value = JSON.parse(await readFile(path, 'utf8')) as { pid?: number };
      if (typeof value.pid === 'number' && processAlive(value.pid)) continue;
      await rm(path, { force: true });
      removed++;
    } catch {
      await rm(path, { force: true }).catch(() => undefined);
      removed++;
    }
  }
  return removed;
}

async function listOrphanNetns(): Promise<string[]> {
  if (process.platform !== 'linux') return [];
  return await new Promise(resolve => {
    execFile('ip', ['netns', 'list'], { timeout: 5_000, windowsHide: true }, (error, stdout) => {
      if (error) { resolve([]); return; }
      resolve(stdout.split(/\r?\n/).map(line => line.split(/\s+/)[0] ?? '')
        .filter(name => /^mb-p-[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)));
    });
  });
}

async function pathExists(path: string): Promise<boolean> {
  try { await stat(path); return true; } catch { return false; }
}

async function recoverInterruptedProfileSwaps(
  serviceDirectory: string,
  state: Awaited<ReturnType<typeof readRuntimeState>>
): Promise<number> {
  const candidates = new Set<string>();
  for (const record of state?.instances ?? []) if (record.profilePath) candidates.add(record.profilePath);
  const profiles = join(serviceDirectory, 'profiles');
  try {
    for (const entry of await readdir(profiles)) candidates.add(join(profiles, entry));
  } catch { /* no profile root */ }
  const personas = join(serviceDirectory, 'personas');
  try {
    for (const entry of await readdir(personas)) {
      try {
        const value = JSON.parse(await readFile(join(personas, entry, 'persona.json'), 'utf8')) as { profileDir?: string };
        if (typeof value.profileDir === 'string') candidates.add(value.profileDir);
      } catch { /* ignore an incomplete Persona record */ }
    }
  } catch { /* no Persona root */ }
  let recovered = 0;
  for (const profile of candidates) {
    const backup = profile + '.bak';
    const temporary = profile + '.restore-tmp';
    const hasProfile = await pathExists(profile);
    const hasBackup = await pathExists(backup);
    if (!hasProfile && hasBackup) {
      try { await rename(backup, profile); recovered++; } catch { /* leave for the next reconciler */ }
    } else if (hasProfile && hasBackup) {
      await rm(backup, { recursive: true, force: true }).catch(() => undefined);
    }
    await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
  }
  return recovered;
}

export interface ReconcileResult {
  recovered: boolean;
  killedProcesses: number;
  removedNetns: number;
  removedLeases: number;
  recoveredProfiles: number;
}

/**
 * Called after the Manager lock is acquired and before the HTTP listener is
 * published. A dead manager can leave Chromium, netns and lease files behind;
 * this is a best-effort cleanup of metadata that is safe to discard.
 */
export async function reconcileOnStartup(
  serviceDirectory: string,
  flight?: FlightRecorder
): Promise<ReconcileResult> {
  const result: ReconcileResult = { recovered: false, killedProcesses: 0, removedNetns: 0, removedLeases: 0, recoveredProfiles: 0 };
  const state = await readRuntimeState(serviceDirectory);
  if (state && processAlive(state.managerPid)) {
    // The OS lock should make this impossible; never kill a live peer.
    return result;
  }

  const netnsNames = new Set<string>();
  const pids = new Set<number>();
  if (state) {
    for (const record of state.instances) {
      if (record.browserPid) pids.add(record.browserPid);
      if (record.netnsName) netnsNames.add(record.netnsName);
      for (const pid of await findBrowserPids(record.profilePath)) pids.add(pid);
    }
  }
  for (const pid of pids) {
    if (await terminatePid(pid)) result.killedProcesses++;
  }
  for (const netns of netnsNames) {
    await destroyNetns(netns);
    result.removedNetns++;
  }
  for (const netns of await listOrphanNetns()) {
    if (netnsNames.has(netns)) continue;
    await runNetnsHelper(['destroy', '--id', netns.replace(/^mb-p-/, '')]).catch(() => undefined);
    result.removedNetns++;
  }
  result.removedLeases = await cleanupStalePersonaLocks(serviceDirectory);
  result.recoveredProfiles = await recoverInterruptedProfileSwaps(serviceDirectory, state);
  result.recovered = result.killedProcesses + result.removedNetns + result.removedLeases + result.recoveredProfiles > 0;

  const clean = {
    schema: 1 as const,
    managerPid: process.pid,
    updatedAt: new Date().toISOString(),
    instances: []
  };
  const path = join(serviceDirectory, runtimeStateName);
  const temporary = join(serviceDirectory, `.${runtimeStateName}-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(clean, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
  if (result.recovered && flight) {
    await flight.record({
      action: 'reconciler_recovered',
      route: '/internal/reconciler',
      status: 200,
      result: {
        killedProcesses: result.killedProcesses,
        removedNetns: result.removedNetns,
        removedLeases: result.removedLeases,
        recoveredProfiles: result.recoveredProfiles
      }
    });
  }
  return result;
}
