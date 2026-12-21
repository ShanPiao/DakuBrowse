import { DockerError, type DockerClient, type DockerNetwork } from './docker-client.js';

export interface NetworkConfig {
  name: string;
  subnet: string;
  gateway: string;
}

export const LAB_NETWORK: NetworkConfig = {
  name: 'mybrowser-lab-net',
  subnet: '172.28.0.0/16',
  gateway: '172.28.0.1'
};

const fallbackNetworks: NetworkConfig[] = [
  { name: LAB_NETWORK.name, subnet: '172.32.0.0/16', gateway: '172.32.0.1' },
  { name: LAB_NETWORK.name, subnet: '172.33.0.0/16', gateway: '172.33.0.1' },
  { name: LAB_NETWORK.name, subnet: '10.250.0.0/16', gateway: '10.250.0.1' },
  { name: LAB_NETWORK.name, subnet: '10.251.0.0/16', gateway: '10.251.0.1' }
];

function ipv4ToNumber(value: string): number {
  const parts = value.split('.');
  if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/.test(part) || Number(part) > 255)) {
    throw new Error('Invalid IPv4 address: ' + value);
  }
  return parts.reduce((result, part) => ((result << 8) | Number(part)) >>> 0, 0);
}

function numberToIpv4(value: number): string {
  return [24, 16, 8, 0].map(shift => (value >>> shift) & 255).join('.');
}

function cidrRange(cidr: string): { start: number; end: number; network: number; broadcast: number } {
  const [address, bitsText] = cidr.split('/');
  const bits = Number(bitsText);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) throw new Error('Invalid CIDR: ' + cidr);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  const network = (ipv4ToNumber(address) & mask) >>> 0;
  const broadcast = (network | (~mask >>> 0)) >>> 0;
  return { start: network + 1, end: broadcast - 1, network, broadcast };
}

export function isIpv4InSubnet(ip: string, cidr = LAB_NETWORK.subnet): boolean {
  const value = ipv4ToNumber(ip);
  const range = cidrRange(cidr);
  return value > range.network && value < range.broadcast;
}

export function validateLabIp(ip: string, subnet = LAB_NETWORK.subnet, gateway = LAB_NETWORK.gateway): string {
  const value = ipv4ToNumber(ip);
  if (!isIpv4InSubnet(ip, subnet)) throw new Error('IP is outside ' + subnet);
  if (value === ipv4ToNumber(gateway)) throw new Error('IP conflicts with the lab gateway');
  if (value === 0 || value === 0xffffffff) throw new Error('IP is not assignable');
  return numberToIpv4(value);
}

export class IpAllocator {
  private readonly used = new Set<number>();
  private readonly range: { start: number; end: number };

  constructor(private readonly subnet = LAB_NETWORK.subnet, private readonly gateway = LAB_NETWORK.gateway) {
    this.range = cidrRange(subnet);
  }

  reserve(ip: string): string {
    const value = ipv4ToNumber(validateLabIp(ip, this.subnet, this.gateway));
    if (this.used.has(value)) throw new Error('IP is already allocated: ' + ip);
    this.used.add(value);
    return numberToIpv4(value);
  }

  release(ip: string): void { this.used.delete(ipv4ToNumber(ip)); }

  allocate(): string {
    const first = Math.max(this.range.start, ipv4ToNumber('172.28.1.2'));
    for (let value = first; value <= this.range.end; value++) {
      if (value === ipv4ToNumber(this.gateway) || this.used.has(value)) continue;
      this.used.add(value);
      return numberToIpv4(value);
    }
    throw new Error('No free lab IP addresses');
  }
}

export class NetworkManager {
  private ensured?: Promise<DockerNetwork>;
  private readonly candidates: NetworkConfig[];
  config: NetworkConfig;

  constructor(private readonly client: DockerClient, config: NetworkConfig = LAB_NETWORK, candidates?: NetworkConfig[]) {
    this.config = { ...config };
    this.candidates = candidates ?? (config.name === LAB_NETWORK.name && config.subnet === LAB_NETWORK.subnet
      ? [config, ...fallbackNetworks]
      : [config]);
  }

  async ensure(): Promise<DockerNetwork> {
    if (this.ensured) return this.ensured;
    this.ensured = (async () => {
      const networks = await this.client.listNetworks();
      const existing = networks.find(network => network.Name === this.config.name);
      if (existing) {
        const configured = existing.IPAM?.Config?.[0];
        if (configured?.Subnet) {
          this.config = {
            name: existing.Name,
            subnet: configured.Subnet,
            gateway: configured.Gateway ?? this.config.gateway
          };
        }
        return existing;
      }
      let lastError: unknown;
      for (const candidate of this.candidates) {
        try {
          const created = await this.client.createNetwork({
            Name: candidate.name,
            Driver: 'bridge',
            CheckDuplicate: true,
            IPAM: { Driver: 'default', Config: [{ Subnet: candidate.subnet, Gateway: candidate.gateway }] },
            Labels: { 'mybrowser.managed': 'true', 'mybrowser.network': candidate.name }
          });
          this.config = { ...candidate };
          return { Name: candidate.name, Id: created.Id, IPAM: { Config: [{ Subnet: candidate.subnet, Gateway: candidate.gateway }] } };
        } catch (error) {
          lastError = error;
          if (!(error instanceof DockerError && error.statusCode === 403 && /overlap/i.test(error.message))) throw error;
        }
      }
      throw lastError instanceof Error ? lastError : new Error('Could not create the lab network');
    })();
    return this.ensured;
  }

  endpoint(ip: string, macAddress?: string): Record<string, unknown> {
    validateLabIp(ip, this.config.subnet, this.config.gateway);
    return {
      IPAMConfig: { IPv4Address: ip },
      ...(macAddress ? { MacAddress: macAddress } : {})
    };
  }
}
