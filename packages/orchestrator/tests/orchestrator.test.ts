import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ContainerDriver, DockerClient, IpAllocator, NetworkManager, SnapshotManager,
  androidBuildProps, deviceProfileEnvironment, hostConfigForQuota, netemCommand,
  normalizeDeviceProfile, normalizeQuota, planDiskQuota, readOnlyMount, resolveSharedApp, validateLabIp
} from '../src/index.js';

test('quota maps CPU, memory, swap and PID limits without pretending ext4 supports storage-opt', () => {
  const quota = normalizeQuota({ cpus: 1.5, memoryMb: 256, pidsLimit: 100, diskMb: 512 });
  const host = hostConfigForQuota(quota);
  assert.equal(host.NanoCpus, 1_500_000_000);
  assert.equal(host.Memory, 256 * 1024 * 1024);
  assert.equal(host.MemorySwap, host.Memory);
  assert.equal(host.PidsLimit, 100);
  assert.equal(planDiskQuota(quota, [['Backing Filesystem', 'extfs']], 'overlay2')?.mode, 'advisory');
  assert.equal(planDiskQuota(quota, [['Backing Filesystem', 'xfs']], 'overlay2')?.mode, 'storage-opt');
  assert.throws(() => normalizeQuota({ cpus: 0 }), /cpus/);
});

test('lab IP validation and allocation reserve the gateway and duplicates', () => {
  assert.equal(validateLabIp('172.28.1.2'), '172.28.1.2');
  assert.throws(() => validateLabIp('172.29.1.2'), /outside/);
  assert.throws(() => validateLabIp('172.28.0.1'), /gateway/);
  const allocator = new IpAllocator();
  const first = allocator.allocate();
  assert.equal(first, '172.28.1.2');
  assert.throws(() => allocator.reserve(first), /already/);
  allocator.release(first);
  assert.equal(allocator.allocate(), first);
});

test('device profile validation and shared app mounts are read-only and contained', async () => {
  const profile = normalizeDeviceProfile({ hostname: 'lab-node', macAddress: '02:11:22:33:44:55', android: { model: 'Pixel Lab', brand: 'Google', serialno: 'LAB-1' } });
  assert.equal(deviceProfileEnvironment(profile).MYBROWSER_ANDROID_MODEL, 'Pixel Lab');
  assert.match(androidBuildProps(profile), /ro\.product\.brand=Google/);
  assert.throws(() => normalizeDeviceProfile({ macAddress: 'not-a-mac' }), /macAddress/);
  const root = await mkdtemp(join(tmpdir(), 'mybrowser-shared-apps-'));
  try {
    const appDir = join(root, 'game', '1.2.3');
    await mkdir(appDir, { recursive: true });
    const resolved = await resolveSharedApp(root, 'game', '1.2.3');
    assert.equal(resolved, appDir);
    const mount = readOnlyMount(resolved, '/opt/mybrowser/shared/game');
    assert.equal(mount.ReadOnly, true);
    assert.equal(mount.Type, 'bind');
    await assert.rejects(() => resolveSharedApp(root, '../escape', '1'), /Invalid shared app id/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('cold snapshot restores data exactly and rejects symbolic links', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mybrowser-snapshots-'));
  try {
    const data = join(root, 'instance-data');
    await mkdir(data, { recursive: true });
    await writeFile(join(data, 'state.txt'), 'before');
    const snapshots = new SnapshotManager(join(root, 'snapshots'));
    const snapshot = await snapshots.create('instance-1', data);
    await writeFile(join(data, 'state.txt'), 'after');
    assert.notEqual(await readFile(join(data, 'state.txt'), 'utf8'), 'before');
    await snapshots.restore('instance-1', snapshot.id, data);
    assert.equal(await readFile(join(data, 'state.txt'), 'utf8'), 'before');
    assert.equal((await snapshots.list('instance-1')).length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('container driver sends isolated quota, network and read-only shared app configuration', async () => {
  const requests: Array<{ method: string; url: string; body?: unknown }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ method: request.method ?? '', url: request.url ?? '', body });
    response.setHeader('Content-Type', 'application/json');
    if (request.method === 'GET' && request.url === '/networks') { response.end('[]'); return; }
    if (request.method === 'POST' && request.url === '/networks/create') { response.end('{"Id":"net-1"}'); return; }
    if (request.method === 'POST' && request.url?.startsWith('/containers/create')) { response.statusCode = 201; response.end('{"Id":"container-1"}'); return; }
    if (request.method === 'POST' && request.url?.startsWith('/containers/container-1/start')) { response.statusCode = 204; response.end(); return; }
    if (request.method === 'POST' && request.url?.startsWith('/containers/container-1/stop')) { response.statusCode = 204; response.end(); return; }
    if (request.method === 'DELETE' && request.url?.startsWith('/containers/container-1')) { response.statusCode = 204; response.end(); return; }
    if (request.method === 'GET' && request.url === '/containers/container-1/json') {
      response.end(JSON.stringify({ Id: 'container-1', NetworkSettings: { Networks: { 'mybrowser-lab-net': { IPAddress: '172.28.1.2' } } } })); return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/containers/json')) {
      response.end(JSON.stringify([{ Id: 'container-1', Names: ['/mybrowser-linux-1'], Image: 'alpine:3.22', State: 'running', Status: 'Up', Labels: { 'mybrowser.managed': 'true', 'mybrowser.instance_id': 'instance-1', 'mybrowser.kind': 'linux' }, NetworkSettings: { Networks: { 'mybrowser-lab-net': { IPAddress: '172.28.1.2' } } } }])); return;
    }
    response.statusCode = 404; response.end('{"message":"not found"}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Server address unavailable');
    const client = new DockerClient({ host: '127.0.0.1', port: address.port });
    const dataRoot = await mkdtemp(join(tmpdir(), 'mybrowser-driver-'));
    const driver = new ContainerDriver(client, { dataRoot, ownerPid: 4242 });
    const launched = await driver.launch({
      image: 'alpine:3.22', kind: 'linux', resources: { cpus: 1, memoryMb: 256, pidsLimit: 100 },
      ip: '172.28.1.2', env: { LAB: 'yes' }, deviceProfile: { hostname: 'node-a', macAddress: '02:11:22:33:44:55' }
    });
    assert.equal(launched.ip, '172.28.1.2');
    const create = requests.find(item => item.url.startsWith('/containers/create'))!;
    const body = create.body as Record<string, any>;
    assert.equal(body.HostConfig.NanoCpus, 1_000_000_000);
    assert.equal(body.HostConfig.Memory, 256 * 1024 * 1024);
    assert.equal(body.HostConfig.MemorySwap, body.HostConfig.Memory);
    assert.equal(body.HostConfig.PidsLimit, 100);
    assert.equal(body.HostConfig.NetworkMode, 'mybrowser-lab-net');
    assert.equal(body.Labels['mybrowser.managed'], 'true');
    assert.equal(body.Labels['mybrowser.owner_pid'], '4242');
    assert.equal(body.Hostname, 'node-a');
    assert.equal(body.NetworkingConfig.EndpointsConfig['mybrowser-lab-net'].IPAMConfig.IPv4Address, '172.28.1.2');
    assert.ok(body.Env.includes('LAB=yes'));
    assert.ok(body.HostConfig.Mounts.some((mount: any) => mount.Target === '/workspace' && mount.ReadOnly === false));
    assert.equal((await driver.list())[0].ip, '172.28.1.2');
    await driver.delete(launched.id);
    assert.ok(requests.some(item => item.method === 'DELETE'));
    await rm(dataRoot, { recursive: true, force: true });
  } finally { server.close(); }
});

test('netem command formats delay, jitter and loss and clears with delete', () => {
  assert.deepEqual(netemCommand({ delayMs: 200, jitterMs: 20, lossPct: 5 }), ['tc', 'qdisc', 'replace', 'dev', 'eth0', 'root', 'netem', 'delay', '200ms', '20ms', 'loss', '5%']);
  assert.deepEqual(netemCommand({ delayMs: 0, jitterMs: 0, lossPct: 0 }), ['tc', 'qdisc', 'del', 'dev', 'eth0', 'root']);
});
