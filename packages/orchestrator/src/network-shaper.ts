import type { DockerClient } from './docker-client.js';

export interface NetemOptions {
  delayMs?: number;
  jitterMs?: number;
  lossPct?: number;
  interfaceName?: string;
}

function bounded(value: unknown, name: string, maximum: number): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > maximum) {
    throw new Error(`${name} must be a finite number between 0 and ${maximum}`);
  }
  return value;
}

export function netemCommand(options: NetemOptions): string[] {
  const interfaceName = options.interfaceName ?? 'eth0';
  if (!/^[A-Za-z0-9_.:-]{1,32}$/.test(interfaceName)) throw new Error('Invalid network interface name');
  const delayMs = bounded(options.delayMs, 'delayMs', 60_000);
  const jitterMs = bounded(options.jitterMs, 'jitterMs', 10_000);
  const lossPct = bounded(options.lossPct, 'lossPct', 100);
  if (delayMs === 0 && jitterMs === 0 && lossPct === 0) {
    return ['tc', 'qdisc', 'del', 'dev', interfaceName, 'root'];
  }
  const command = ['tc', 'qdisc', 'replace', 'dev', interfaceName, 'root', 'netem'];
  if (delayMs !== 0 || jitterMs !== 0) {
    command.push('delay', `${delayMs}ms`);
    if (jitterMs !== 0) command.push(`${jitterMs}ms`);
  }
  if (lossPct !== 0) command.push('loss', `${lossPct}%`);
  return command;
}

/** Applies egress shaping inside the container network namespace via tc netem. */
export class NetworkShaper {
  constructor(private readonly client: DockerClient) {}

  async apply(containerId: string, options: NetemOptions): Promise<void> {
    const result = await this.client.exec(containerId, netemCommand(options));
    if (result.exitCode !== 0) throw new Error(`tc netem failed (${result.exitCode}): ${result.output.slice(-500)}`);
  }

  async clear(containerId: string, interfaceName = 'eth0'): Promise<void> {
    const result = await this.client.exec(containerId, netemCommand({ interfaceName }));
    if (result.exitCode !== 0 && result.exitCode !== 2) {
      throw new Error(`tc netem clear failed (${result.exitCode}): ${result.output.slice(-500)}`);
    }
  }
}
