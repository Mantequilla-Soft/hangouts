import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// ── a fake vast.ai account ───────────────────────────────────────────────────
const fake = vi.hoisted(() => ({
  offers: [] as Record<string, unknown>[],
  instances: new Map<number, Record<string, unknown>>(),
  created: [] as { offerId: number; opts: Record<string, unknown> }[],
  destroyed: [] as number[],
  next: 1000,
  searchFails: false,
  /** Searches as vast got them. */
  queries: [] as Record<string, unknown>[],
  volumes: [] as Record<string, unknown>[],
  deletedVolumes: [] as number[],
  /** vast refuses rents that carry a volume. */
  volumeFails: false,
}));

vi.mock('../../src/lib/vastClient.js', () => ({
  VastError: class VastError extends Error {},
  searchOffers: vi.fn(async (q: Record<string, unknown>) => {
    if (fake.searchFails) throw new Error('down');
    fake.queries.push(q);
    const only = (q.machine_id as { in?: number[] } | undefined)?.in;
    return fake.offers.filter((o) => !only || only.includes(o.machine_id as number)).map((o) => ({ ...o }));
  }),
  createInstance: vi.fn(async (offerId: number, opts: Record<string, unknown>) => {
    if (fake.volumeFails && opts.volume) throw new Error('volume_info: bad request');
    const id = ++fake.next;
    fake.created.push({ offerId, opts });
    fake.instances.set(id, { id, label: opts.label, actual_status: 'loading', status_msg: '', public_ipaddr: null, ports: null });
    return id;
  }),
  showInstance: vi.fn(async (id: number) => (fake.instances.has(id) ? { ...fake.instances.get(id) } : null)),
  listInstances: vi.fn(async () => [...fake.instances.values()].map((i) => ({ ...i }))),
  destroyInstance: vi.fn(async (id: number) => { fake.destroyed.push(id); fake.instances.delete(id); return true; }),
  listVolumes: vi.fn(async () => fake.volumes.map((v) => ({ ...v }))),
  deleteVolume: vi.fn(async (id: number) => {
    fake.deletedVolumes.push(id);
    fake.volumes = fake.volumes.filter((v) => v.id !== id);
    return true;
  }),
}));

vi.mock('../../src/lib/users.js', () => ({
  isUserBanned: vi.fn().mockResolvedValue(false),
  isUserPremium: vi.fn().mockResolvedValue(false),
  getUserStatus: vi.fn(async (u: string) => ({ banned: false, premium: u === 'carol' })),
}));

import * as gr from '../../src/lib/gpuRelay.js';
import * as vast from '../../src/lib/vastClient.js';
import { config } from '../../src/config.js';
import { _setRegionTableForTests, _setRegionFetchForTests, parseDelegations } from '../../src/lib/relayRegions.js';

const saved = { ...config };
const fetchMock = vi.fn();

function offer(over: Record<string, unknown> = {}) {
  return {
    id: 1, machine_id: 11, gpu_name: 'RTX 3060 Ti', num_gpus: 1, dph_total: 0.07,
    inet_up_cost: 0, inet_down_cost: 0, inet_up: 900, inet_down: 900,
    geolocation: 'France, FR', reliability2: 0.99, cpu_cores_effective: 8,
    direct_port_count: 50, driver_version: '595.99.02', verification: 'verified',
    ...over,
  };
}

/** The node token the server handed the box (only the box ever has it). */
function tokenOf(i = fake.created.length - 1): string {
  return (fake.created[i].opts.env as Record<string, string>).RELAY_NODE_TOKEN;
}

function bootInstance(id: number, ip = '192.0.2.37') {
  const i = fake.instances.get(id)!;
  i.actual_status = 'running';
  i.public_ipaddr = ip;
  i.ports = {
    '22/tcp': [{ HostIp: '0.0.0.0', HostPort: '38960' }],
    '38921/tcp': [{ HostIp: '0.0.0.0', HostPort: '38921' }],
    '39254/udp': [{ HostIp: '0.0.0.0', HostPort: '39254' }],
  };
}

async function readyNode(owner = 'badadib') {
  gr.ensureNode(owner);
  await gr._settleForTests();
  const n = gr._nodesForTests().find((x) => x.owner === owner)!;
  bootInstance(n.instanceId!);
  expect(await gr.nodeReady(n.id, tokenOf(), 'nvenc')).toBe('ok');
  await gr._tickForTests();
  expect(n.phase).toBe('ready');
  return n;
}

beforeEach(() => {
  gr._resetGpuRelayForTests();
  // Offers are pinged even without a round-trip limit: never the real ping in tests.
  gr._setPingForTests(async () => null);
  Object.assign(config, {
    GPU_RELAY_MODE: 'allowlist', VAST_API_KEY: 'k', GPU_RELAY_USERS: new Set(['badadib']),
    GPU_RELAY_MAX_USD_HOUR: 0.3, GPU_RELAY_COUNTRIES: [], GPU_RELAY_VIDEO_KBPS: 6000,
    GPU_RELAY_IDLE_MIN: 10, GPU_RELAY_BOOT_TIMEOUT_MIN: 6, GPU_RELAY_MAX_HOURS: 6,
    GPU_RELAY_PUBLIC_BASE: '', PUBLIC_WHIP_BASE: 'https://live.example/whip', GPU_RELAY_LABEL: 'hangouts-relay',
    GPU_RELAY_MAX_RTT_MS: 0, GPU_RELAY_MAX_BOXES: 3, GPU_RELAY_MAX_USD_DAY: 5, GPU_RELAY_MAX_RENTS_PER_DAY: 12,
    GPU_RELAY_STREAMS_PER_BOX: 4, GPU_RELAY_REGIONS: [], GPU_RELAY_HOMES: {}, GPU_RELAY_HOME_GB: 8,
    GPU_RELAY_HOME_MAX_USD_GB_MONTH: 0.25, GPU_RELAY_HOME_IDLE_DAYS: 14,
  });
  // No registry downloads in tests.
  _setRegionTableForTests(null);
  fake.offers = [offer()];
  fake.instances.clear(); fake.created.length = 0; fake.destroyed.length = 0; fake.searchFails = false;
  fake.queries.length = 0; fake.volumes = []; fake.deletedVolumes.length = 0; fake.volumeFails = false;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
    const u = String(url);
    if (u.startsWith('http://192.0.2.37:38921/s-') && init?.method === 'POST') {
      return new Response('v=0\r\nnode-answer\r\n', { status: 201, headers: { 'Content-Type': 'application/sdp', Location: `${new URL(u).pathname}/abc-uuid`, ETag: '"n1"' } });
    }
    if (u.startsWith('http://127.0.0.1:8086/w/') && init?.method === 'POST') {
      return new Response('v=0\r\na=candidate:1 1 tcp 2 10.0.0.5 7881 typ host\r\na=candidate:2 1 udp 1 203.0.113.9 7882 typ host\r\n', {
        status: 201, headers: { 'Content-Type': 'application/sdp', Location: '/w/LKKEY/RES9' },
      });
    }
    return new Response('', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  gr._resetGpuRelayForTests();
  Object.assign(config, saved);
});

describe('switches', () => {
  it('is off without a mode or without an API key, and then nobody is eligible', () => {
    Object.assign(config, { GPU_RELAY_MODE: 'off' });
    expect(gr.relayEnabled()).toBe(false);
    expect(gr.isRelayEligible('badadib', true)).toBe(false);
    expect(gr.isRelayTestUser('badadib')).toBe(false);
    expect(gr.ensureNode('badadib')).toBeNull();
    Object.assign(config, { GPU_RELAY_MODE: 'pro', VAST_API_KEY: '' });
    expect(gr.relayEnabled()).toBe(false);
  });

  it('allowlist: only the listed accounts, Pro or not; pro: every Pro account plus the list', () => {
    expect(gr.isRelayEligible('badadib', false)).toBe(true);
    expect(gr.isRelayEligible('BadAdib', false)).toBe(true);
    expect(gr.isRelayEligible('carol', true)).toBe(false);
    expect(gr.isRelayTestUser('badadib')).toBe(true);
    Object.assign(config, { GPU_RELAY_MODE: 'pro' });
    expect(gr.isRelayEligible('carol', true)).toBe(true);
    expect(gr.isRelayEligible('dave', false)).toBe(false);
    expect(gr.isRelayEligible('badadib', false)).toBe(true);
  });

  it('the public base defaults to PUBLIC_WHIP_BASE without /whip', () => {
    expect(gr.relayPublicBase()).toBe('https://live.example');
    Object.assign(config, { GPU_RELAY_PUBLIC_BASE: 'https://relay.example/' });
    expect(gr.relayPublicBase()).toBe('https://relay.example');
  });
});

describe('offers', () => {
  it('counts the host\'s bandwidth charges into the hourly cost', () => {
    const gb = gr.streamGbPerHour(6000);
    expect(gb).toBeCloseTo(2.77, 2);
    expect(gr.offerUsdHour(offer({ dph_total: 0.05, inet_up_cost: 0.05, inet_down_cost: 0.02 }) as never)).toBeCloseTo(0.05 + gb * 0.07, 5);
  });

  it('drops GPUs without an encoder, old drivers, other countries and boxes over budget, cheapest real cost first', () => {
    Object.assign(config, { GPU_RELAY_COUNTRIES: ['FR', 'DE'] });
    const ranked = gr.rankOffers([
      offer({ id: 1, gpu_name: 'A100 PCIE' }),
      offer({ id: 2, driver_version: '560.35.03' }),
      offer({ id: 3, geolocation: 'Nevada, US' }),
      offer({ id: 4, dph_total: 0.05, inet_up_cost: 0.06, inet_down_cost: 0.04 }), // 0.05 + 0.277 > 0.3
      offer({ id: 5, dph_total: 0.12 }),
      offer({ id: 6, dph_total: 0.06, inet_up_cost: 0.01, geolocation: 'Germany, DE' }), // 0.0877
      offer({ id: 7, geolocation: null }),
    ] as never);
    expect(ranked.map((o) => o.id)).toEqual([6, 5]);
  });

  it('asks vast for single-GPU, verified offers under the budget', () => {
    const q = gr.offerQuery();
    expect(q).toMatchObject({ num_gpus: { eq: 1 }, verified: { eq: true }, rentable: { eq: true }, dph_total: { lte: 0.3 } });
  });
});

describe('instance details', () => {
  it('takes the identity tcp/udp ports and ignores ssh and remapped ports', () => {
    expect(gr.nodePorts({
      ports: {
        '22/tcp': [{ HostIp: '0.0.0.0', HostPort: '38960' }],
        '8080/tcp': [{ HostIp: '0.0.0.0', HostPort: '41000' }],
        '38921/tcp': [{ HostIp: '0.0.0.0', HostPort: '38921' }],
        '39254/udp': [{ HostIp: '0.0.0.0', HostPort: '39254' }],
      },
    })).toEqual({ whip: 38921, udp: 39254 });
    expect(gr.nodePorts({ ports: { '8189/udp': [{ HostIp: '0.0.0.0', HostPort: '30887' }] } })).toBeNull();
    expect(gr.nodePorts({ ports: null })).toBeNull();
  });

  it('knows only its own label', () => {
    expect(gr.nodeIdFromLabel('hangouts-relay:abc123')).toBe('abc123');
    expect(gr.nodeIdFromLabel('hangouts-relay-test:abc123')).toBeNull();
    expect(gr.nodeIdFromLabel('3speak-relay-test')).toBeNull();
    expect(gr.nodeIdFromLabel(null)).toBeNull();
  });

  it('puts public IPv4 UDP candidates first, then IPv6, and keeps everything else', () => {
    const sdp = [
      'v=0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111',
      'a=candidate:1 1 tcp 2130706431 203.0.113.9 7881 typ host tcptype passive',
      'a=candidate:6 1 udp 2130706432 2001:db8:c013:9771::1 7882 typ host',
      'a=candidate:2 1 udp 2130706431 10.1.2.3 7882 typ host',
      'a=candidate:3 1 udp 2130706430 203.0.113.9 7882 typ host',
      'a=end-of-candidates', 'm=video 9 UDP/TLS/RTP/SAVPF 96',
      'a=candidate:4 1 udp 1 172.20.0.1 7882 typ host',
      'a=candidate:5 1 udp 1 198.51.100.7 7882 typ host', '',
    ].join('\r\n');
    const out = gr.preferPublicUdpCandidates(sdp).split('\r\n');
    expect(out.filter((l) => l.startsWith('a=candidate:')).map((l) => l.split(' ')[0])).toEqual([
      'a=candidate:3', 'a=candidate:6', 'a=candidate:2', 'a=candidate:1', 'a=candidate:5', 'a=candidate:4',
    ]);
    expect(out.length).toBe(sdp.split('\r\n').length);
    expect(out[out.length - 1]).toBe('');
  });
});

describe('node lifecycle', () => {
  it('rents the cheapest usable offer with identity ports, our label and the box env', async () => {
    fake.offers = [offer({ id: 1, dph_total: 0.2 }), offer({ id: 2, dph_total: 0.08, machine_id: 22 })];
    const n = gr.ensureNode('badadib')!;
    await gr._settleForTests();
    expect(n.phase).toBe('booting');
    expect(fake.created).toHaveLength(1);
    const { offerId, opts } = fake.created[0];
    expect(offerId).toBe(2);
    expect(opts.label).toBe(`hangouts-relay:${n.id}`);
    const env = opts.env as Record<string, string>;
    expect(env['-p 70000:70000/udp']).toBe('1');
    expect(env['-p 70001:70001']).toBe('1');
    expect(env.NVIDIA_DRIVER_CAPABILITIES).toBe('all');
    expect(env.RELAY_PUBLIC_BASE).toBe('https://live.example');
    expect(env.RELAY_NODE_ID).toBe(n.id);
    expect(env.RELAY_NODE_TOKEN.length).toBeGreaterThan(30);
    expect(String(opts.onstart)).toContain('/gpu-relay/node/bootstrap.sh');
    // The same node again, not a second box.
    expect(gr.ensureNode('badadib')).toBe(n);
    expect(fake.created).toHaveLength(1);
  });

  it('is ready only after the box called back with its token AND its WHIP port answers', async () => {
    const n = gr.ensureNode('badadib')!;
    await gr._settleForTests();
    bootInstance(n.instanceId!);
    await gr._tickForTests();
    expect(n.phase).toBe('booting');
    expect(n.ip).toBe('192.0.2.37');
    expect(n.whipPort).toBe(38921);
    expect(await gr.nodeReady(n.id, 'wrong-token', 'nvenc')).toBe('denied');
    expect(await gr.nodeReady('nope', tokenOf(), 'nvenc')).toBe('unknown');
    expect(await gr.nodeReady(n.id, tokenOf(), 'nvenc')).toBe('ok');
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await gr._tickForTests();
    expect(n.phase).toBe('booting');
    await gr._tickForTests();
    expect(n.phase).toBe('ready');
    expect(n.encoder).toBe('nvenc');
    expect(fetchMock).toHaveBeenCalledWith('http://192.0.2.37:38921/', expect.anything());
  });

  it('drops a box that reports ready but cannot be reached from here, and one that is too far away', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    fake.offers = [offer({ id: 1, machine_id: 11 }), offer({ id: 2, machine_id: 22, dph_total: 0.09 }), offer({ id: 3, machine_id: 33, dph_total: 0.1 })];
    const n = gr.ensureNode('badadib')!;
    await gr._settleForTests();
    bootInstance(n.instanceId!);
    await gr.nodeReady(n.id, tokenOf(0), 'nvenc');
    fetchMock.mockImplementation(async () => { throw new Error('ECONNREFUSED'); });
    await gr._tickForTests();
    expect(n.phase).toBe('booting');
    vi.setSystemTime(Date.now() + 61_000);
    await gr._tickForTests();
    expect(fake.destroyed).toHaveLength(1);
    expect(fake.created.map((c) => c.offerId)).toEqual([1, 2]);
    expect(n.phase).toBe('booting');
    // The second box answers, but from the other side of the world.
    Object.assign(config, { GPU_RELAY_MAX_RTT_MS: 50 });
    fetchMock.mockImplementation(async () => new Response('', { status: 404 }));
    const slow = vi.spyOn(performance, 'now');
    let t = 0;
    slow.mockImplementation(() => (t += 200));
    bootInstance(n.instanceId!);
    await gr.nodeReady(n.id, tokenOf(1), 'nvenc');
    await gr._tickForTests();
    slow.mockRestore();
    expect(fake.destroyed).toHaveLength(2);
    expect(fake.created.map((c) => c.offerId)).toEqual([1, 2, 3]);
    expect(n.phase).toBe('booting');
    Object.assign(config, { GPU_RELAY_MAX_RTT_MS: 0 });
  });

  it('drops a box that does not come up in time and rents another machine; gives up after four', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    fake.offers = [1, 2, 3, 4, 5].map((id) => offer({ id, machine_id: id * 11, dph_total: 0.07 + id / 100 }));
    const n = gr.ensureNode('badadib')!;
    await gr._settleForTests();
    const first = n.instanceId!;
    vi.setSystemTime(Date.now() + 7 * 60_000);
    await gr._tickForTests();
    expect(fake.destroyed).toContain(first);
    expect(fake.created.map((c) => c.offerId)).toEqual([1, 2]);
    expect(n.phase).toBe('booting');
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(Date.now() + 7 * 60_000);
      await gr._tickForTests();
    }
    expect(fake.created.map((c) => c.offerId)).toEqual([1, 2, 3, 4]);
    expect(n.phase).toBe('failed');
    expect(n.error).toBe('boot_timeout');
    expect(fake.instances.size).toBe(0);
  });

  it('skips offers whose host answers a ping from too far away before renting anything', async () => {
    Object.assign(config, { GPU_RELAY_MAX_RTT_MS: 60 });
    fake.offers = [
      offer({ id: 1, machine_id: 11, dph_total: 0.05, public_ipaddr: '198.51.100.200' }),
      offer({ id: 2, machine_id: 22, dph_total: 0.06, public_ipaddr: '203.0.113.7' }),
      offer({ id: 3, machine_id: 33, dph_total: 0.07, public_ipaddr: '198.51.100.4' }),
    ];
    const pinged: string[] = [];
    gr._setPingForTests(async (ip) => {
      pinged.push(ip);
      return ip === '198.51.100.200' ? 240 : ip === '203.0.113.7' ? null : 30;
    });
    const n = gr.ensureNode('badadib')!;
    await gr._settleForTests();
    // The far one is skipped; one that does not answer ICMP is still tried (the box's own probe decides).
    expect(fake.created.map((c) => c.offerId)).toEqual([2]);
    expect(pinged.sort()).toEqual(['198.51.100.200', '198.51.100.4', '203.0.113.7']);
    expect(n.phase).toBe('booting');
  });

  it('without a round-trip limit still pings, drops nothing, and weighs the round trip in the order', async () => {
    // The cheapest is a host with a poor line; a cent more buys one 180 ms closer (worth 5.4 cents).
    fake.offers = [
      offer({ id: 1, machine_id: 11, dph_total: 0.062, public_ipaddr: '198.51.100.200' }),
      offer({ id: 2, machine_id: 22, dph_total: 0.072, public_ipaddr: '198.51.100.4' }),
    ];
    const ping = vi.fn(async (ip: string) => (ip === '198.51.100.200' ? 200 : 20));
    gr._setPingForTests(ping);
    gr.ensureNode('badadib');
    await gr._settleForTests();
    expect(ping).toHaveBeenCalledTimes(2);
    expect(fake.created.map((c) => c.offerId)).toEqual([2]);

    // Nothing is dropped for being far: with only the far one, it is rented.
    gr._resetGpuRelayForTests();
    fake.instances.clear(); fake.created.length = 0;
    gr._setPingForTests(async () => 400);
    fake.offers = [offer({ id: 3, machine_id: 33, public_ipaddr: '198.51.100.200' })];
    gr.ensureNode('badadib');
    await gr._settleForTests();
    expect(fake.created.map((c) => c.offerId)).toEqual([3]);
  });

  it("measures a ready box's round trip over an open connection: the request that opens it is not counted", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const n = gr.ensureNode('badadib')!;
    await gr._settleForTests();
    bootInstance(n.instanceId!);
    await gr.nodeReady(n.id, tokenOf(0), 'nvenc');
    const probes = () => fetchMock.mock.calls.filter(([u]) => String(u) === 'http://192.0.2.37:38921/').length;
    const before = probes();
    // performance.now() before and after each timed request: 150, 90 and 120 ms.
    const marks = [0, 150, 1000, 1090, 2000, 2120];
    const slow = vi.spyOn(performance, 'now').mockImplementation(() => marks.shift() ?? 5000);
    try {
      await gr._tickForTests();
    } finally {
      slow.mockRestore();
    }
    expect(probes() - before).toBe(4);
    expect(n.phase).toBe('ready');
    expect(n.rttMs).toBe(90);
  });

  it('logs why the box fell back from the GPU encoder, cleaned of anything odd', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const n = gr.ensureNode('badadib')!;
    await gr._settleForTests();
    await gr.nodeReady(n.id, tokenOf(), 'x264', 'OpenEncodeSessionEx failed: unsupported device (2)\n"; rm -rf /<script>' + 'x'.repeat(400));
    const line = spy.mock.calls.map((c) => c.join(' ')).find((l) => l.includes('box reports ready'))!;
    spy.mockRestore();
    expect(line).toContain('unsupported device (2)');
    expect(line).not.toMatch(/[<>;"]\s*rm|<script>/);
    const note = JSON.parse(line.slice(line.indexOf('{'))).note as string;
    expect(note.length).toBeLessThanOrEqual(200);
    expect(note).not.toMatch(/[<>;\n"]/);
  });

  it('refuses a box without a working GPU encoder unless it has the cores for x264', async () => {
    fake.offers = [offer({ id: 1, machine_id: 11, cpu_cores_effective: 4 }), offer({ id: 2, machine_id: 22, cpu_cores_effective: 4, dph_total: 0.08 })];
    const n = gr.ensureNode('badadib')!;
    await gr._settleForTests();
    bootInstance(n.instanceId!);
    await gr.nodeReady(n.id, tokenOf(), 'x264');
    await gr._tickForTests();
    expect(fake.created.map((c) => c.offerId)).toEqual([1, 2]);
    expect(n.phase).toBe('booting');
  });

  it('fails cleanly when there is no offer or vast is down', async () => {
    fake.offers = [offer({ gpu_name: 'H100 SXM' })];
    const n = gr.ensureNode('badadib')!;
    await gr._settleForTests();
    expect(n.phase).toBe('failed');
    expect(n.error).toBe('no_offer');
    gr._resetGpuRelayForTests();
    fake.searchFails = true;
    const m = gr.ensureNode('badadib')!;
    await gr._settleForTests();
    expect(m.error).toBe('vast_unavailable');
  });

  it('destroys an unused ready box after the idle time, never one that carries a stream', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const n = await readyNode();
    const leg = await gr.openRelayLeg(n, { owner: 'badadib', roomName: 'r1', streamKey: 'LKKEY', offerSdp: 'v=0' });
    expect(leg.ok).toBe(true);
    vi.setSystemTime(Date.now() + 30 * 60_000);
    await gr._tickForTests();
    expect(n.phase).toBe('ready');
    await gr.closeRelayLeg((leg as { rid: string }).rid);
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await gr._tickForTests();
    expect(fake.destroyed).toEqual([n.instanceId ?? fake.destroyed[0]]);
    expect(gr._nodesForTests()).toHaveLength(0);
  });
});

describe('relay legs', () => {
  it('hands OBS\'s offer to the node with its credentials and returns the node\'s answer', async () => {
    const n = await readyNode();
    const r = await gr.openRelayLeg(n, { owner: 'badadib', roomName: 'r1', streamKey: 'LKKEY', offerSdp: 'v=0 obs' });
    if (!r.ok) throw new Error('expected ok');
    expect(r.rid).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(r.answer).toContain('node-answer');
    expect(r.resourceUrl).toBe(`http://192.0.2.37:38921/s-${r.rid}/whip/abc-uuid`);
    const [url, init] = fetchMock.mock.calls.find(([u]) => String(u).includes('/s-'))!;
    expect(url).toBe(`http://192.0.2.37:38921/s-${r.rid}/whip`);
    const auth = (init as { headers: Record<string, string> }).headers.Authorization;
    expect(Buffer.from(auth.replace('Basic ', ''), 'base64').toString()).toBe(`${n.pubUser}:${n.pubPass}`);
  });

  it('a node that refuses twice is replaced, and the caller goes direct', async () => {
    const n = await readyNode();
    fetchMock.mockImplementation(async () => new Response('nope', { status: 500 }));
    expect((await gr.openRelayLeg(n, { owner: 'badadib', roomName: 'r1', streamKey: 'K', offerSdp: 'v=0' })).ok).toBe(false);
    expect(n.phase).toBe('ready');
    expect((await gr.openRelayLeg(n, { owner: 'badadib', roomName: 'r1', streamKey: 'K', offerSdp: 'v=0' })).ok).toBe(false);
    expect(n.phase).toBe('destroying');
    expect(gr._legsForTests()).toHaveLength(0);
  });

  it('forwards the box\'s ffmpeg to the stream\'s ingress, with the node token only', async () => {
    const n = await readyNode();
    const r = await gr.openRelayLeg(n, { owner: 'badadib', roomName: 'r1', streamKey: 'LKKEY', offerSdp: 'v=0' });
    if (!r.ok) throw new Error('expected ok');
    expect(await gr.relayPublish('x'.repeat(24), tokenOf(), 'v=0', null)).toMatchObject({ ok: false, status: 404 });
    expect(await gr.relayPublish(r.rid, 'stolen', 'v=0', null)).toMatchObject({ ok: false, status: 401 });
    const res = await gr.relayPublish(r.rid, tokenOf(), 'v=0 ffmpeg', 'nvenc');
    if (!res.ok) throw new Error('expected ok');
    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:8086/w/LKKEY', expect.objectContaining({ method: 'POST', body: 'v=0 ffmpeg' }));
    // ffmpeg takes the first host candidate: the public UDP one now leads.
    expect(res.answer.indexOf('udp 1 203.0.113.9')).toBeLessThan(res.answer.indexOf('tcp 2 10.0.0.5'));
    expect(gr._legsForTests()[0].encoder).toBe('nvenc');
    // ffmpeg restarted: the old ingress connection is deleted before the new one.
    await gr.relayPublish(r.rid, tokenOf(), 'v=0 again', 'nvenc');
    const methods = fetchMock.mock.calls.filter(([u]) => String(u).startsWith('http://127.0.0.1:8086/')).map(([u, i]) => `${(i as { method: string }).method} ${u}`);
    expect(methods).toEqual([
      'POST http://127.0.0.1:8086/w/LKKEY',
      'DELETE http://127.0.0.1:8086/w/LKKEY/RES9',
      'POST http://127.0.0.1:8086/w/LKKEY',
    ]);
    expect(await gr.relayUnpublish(r.rid, tokenOf())).toBe(200);
    expect(await gr.relayUnpublish(r.rid, 'stolen')).toBe(401);
  });

  it('closing a leg cuts OBS off the node and keeps the node for its idle time', async () => {
    const n = await readyNode();
    const r = await gr.openRelayLeg(n, { owner: 'badadib', roomName: 'r1', streamKey: 'K', offerSdp: 'v=0' });
    if (!r.ok) throw new Error('expected ok');
    expect((await gr.getRelayStatus('badadib')).state).toBe('live');
    await gr.closeRelayLeg(r.rid, { url: r.resourceUrl, auth: r.resourceAuth });
    expect(fetchMock).toHaveBeenCalledWith(r.resourceUrl, expect.objectContaining({ method: 'DELETE', headers: { Authorization: r.resourceAuth } }));
    const st = await gr.getRelayStatus('badadib');
    expect(st.state).toBe('ready');
    expect(st.idleMinutesLeft).toBe(10);
  });

  it('a box that takes OBS but never publishes is replaced after the second such stream; one that publishes is forgiven', async () => {
    const n = await readyNode();
    const open = async () => {
      const r = await gr.openRelayLeg(n, { owner: 'badadib', roomName: 'r1', streamKey: 'LKKEY', offerSdp: 'v=0' });
      if (!r.ok) throw new Error('expected ok');
      return r;
    };
    // A quick Stop is not the box's fault.
    let r = await open();
    await gr.closeRelayLeg(r.rid);
    expect(n.strikes).toBe(0);
    // A minute without the box's ffmpeg publishing is.
    const later = (ms: number) => vi.spyOn(Date, 'now').mockReturnValue(Date.now() + ms);
    r = await open();
    let spy = later(61_000);
    await gr.closeRelayLeg(r.rid);
    spy.mockRestore();
    expect(n.strikes).toBe(1);
    // It carries a stream: forgiven.
    r = await open();
    await gr.relayPublish(r.rid, tokenOf(), 'v=0', 'nvenc');
    expect(n.strikes).toBe(0);
    spy = later(61_000);
    await gr.closeRelayLeg(r.rid);
    spy.mockRestore();
    expect(n.strikes).toBe(0);
    // Two streams in a row it never published: replaced.
    for (let i = 0; i < 2; i++) {
      r = await open();
      spy = later(61_000);
      await gr.closeRelayLeg(r.rid);
      spy.mockRestore();
    }
    expect(n.phase).toBe('destroying');
    expect(n.error).toBe('never_published');
  });

  it('legs know their kind; the studio\'s sweep sees only its own, an adopted leg counts as published', async () => {
    const n = await readyNode();
    await gr.openRelayLeg(n, { owner: 'badadib', roomName: 'tpl-room', streamKey: 'K1', offerSdp: 'v=0' });
    await gr.openRelayLeg(n, { owner: 'badadib', roomName: 'studio-room', streamKey: 'K2', offerSdp: 'v=0', kind: 'studio' });
    expect(gr.relayLegs('studio').map((l) => l.roomName)).toEqual(['studio-room']);
    expect(gr.relayLegs('template').map((l) => l.roomName)).toEqual(['tpl-room']);
    expect(gr.adoptRelayLeg({ rid: 'A'.repeat(24), nodeId: n.id, owner: 'badadib', roomName: 'r9', streamKey: 'K9', kind: 'studio' })).toBe(true);
    expect(gr.relayLegs('studio').find((l) => l.roomName === 'r9')!.publishedAt).not.toBeNull();
    expect(gr.adoptRelayLeg({ rid: 'B'.repeat(24), nodeId: 'nope', owner: 'badadib', roomName: 'r9', streamKey: 'K9' })).toBe(false);
  });
});

describe('status', () => {
  it('tells the streamer what their box is doing, and nothing to anyone else', async () => {
    expect(await gr.getRelayStatus('dave')).toMatchObject({ enabled: true, eligible: false, state: 'off' });
    expect(await gr.getRelayStatus('badadib')).toMatchObject({ eligible: true, state: 'idle' });
    const st = await gr.warmRelay('badadib');
    await gr._settleForTests();
    expect(st.state).toBe('starting');
    const after = await gr.getRelayStatus('badadib');
    expect(after).toMatchObject({ state: 'starting', gpu: 'RTX 3060 Ti', location: 'France, FR' });
    expect(after).not.toHaveProperty('usdHour');
    expect(await gr.warmRelay('dave')).toMatchObject({ eligible: false });
    expect(fake.created).toHaveLength(1);
  });

  it('pro mode asks whether the streamer is Pro', async () => {
    Object.assign(config, { GPU_RELAY_MODE: 'pro' });
    expect(await gr.getRelayStatus('carol')).toMatchObject({ eligible: true, state: 'idle' });
    expect(await gr.getRelayStatus('dave')).toMatchObject({ eligible: false });
  });
});

describe('money guards', () => {
  const PROBE = 'http://192.0.2.37:38921/';

  it('at most GPU_RELAY_MAX_BOXES boxes at once: the next streamer goes direct, nothing is rented for them', async () => {
    Object.assign(config, { GPU_RELAY_MAX_BOXES: 1, GPU_RELAY_STREAMS_PER_BOX: 1, GPU_RELAY_USERS: new Set(['badadib', 'alice']) });
    gr.ensureNode('badadib');
    await gr._settleForTests();
    const alice = gr.ensureNode('alice')!;
    await gr._settleForTests();
    expect(fake.created).toHaveLength(1);
    expect(alice.phase).toBe('failed');
    expect(alice.error).toBe('busy');
    expect((await gr.getRelayStatus('alice')).state).toBe('failed');
  });

  it('two streamers starting at the same moment do not both get the last place', async () => {
    Object.assign(config, { GPU_RELAY_MAX_BOXES: 1, GPU_RELAY_STREAMS_PER_BOX: 1, GPU_RELAY_USERS: new Set(['badadib', 'alice']) });
    gr.ensureNode('badadib');
    gr.ensureNode('alice');
    await gr._settleForTests();
    expect(fake.created).toHaveLength(1);
  });

  it('no new box once the last 24 hours cost GPU_RELAY_MAX_USD_DAY; a box carrying a stream carries on', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    Object.assign(config, { GPU_RELAY_MAX_USD_DAY: 0.05, GPU_RELAY_STREAMS_PER_BOX: 1, GPU_RELAY_USERS: new Set(['badadib', 'alice']) });
    const n = await readyNode();
    await gr.openRelayLeg(n, { owner: 'badadib', roomName: 'r1', streamKey: 'LKKEY', offerSdp: 'v=0' });
    vi.setSystemTime(Date.now() + 50 * 60_000);
    await gr._tickForTests();
    expect(gr.spentLastDayUsd()).toBeCloseTo(0.07 * 50 / 60, 2);
    const alice = gr.ensureNode('alice')!;
    await gr._settleForTests();
    expect(alice.error).toBe('budget');
    expect(fake.created).toHaveLength(1);
    expect(n.phase).toBe('ready');
  });

  it('one streamer gets at most GPU_RELAY_MAX_RENTS_PER_DAY boxes a day, replacements included; the next day again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    Object.assign(config, { GPU_RELAY_MAX_RENTS_PER_DAY: 2 });
    fake.offers = [1, 2, 3].map((id) => offer({ id, machine_id: id * 11 }));
    const n = gr.ensureNode('badadib')!;
    await gr._settleForTests();
    for (let i = 0; i < 2; i++) {
      vi.setSystemTime(Date.now() + 7 * 60_000); // boot timeout: replaced
      await gr._tickForTests();
    }
    expect(fake.created).toHaveLength(2);
    expect(n.phase).toBe('failed');
    expect(n.error).toBe('daily_limit');
    expect(fake.instances.size).toBe(0);
    vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
    gr.ensureNode('badadib');
    await gr._settleForTests();
    expect(fake.created).toHaveLength(3);
  });

  it('a destroyed box stops counting: its cost is what it ran', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await readyNode();
    vi.setSystemTime(Date.now() + 11 * 60_000); // idle: destroyed
    await gr._tickForTests();
    expect(fake.destroyed).toHaveLength(1);
    const spent = gr.spentLastDayUsd();
    expect(spent).toBeCloseTo(0.07 * 11 / 60, 3);
    vi.setSystemTime(Date.now() + 60 * 60_000);
    expect(gr.spentLastDayUsd()).toBeCloseTo(spent, 6);
    vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
    expect(gr.spentLastDayUsd()).toBe(0);
  });

  it('a failed box that vast will not destroy is kept and retried, never forgotten while it exists', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const n = await readyNode();
    const id = n.instanceId!;
    fake.instances.get(id)!.actual_status = 'exited';
    vi.mocked(vast.destroyInstance).mockRejectedValue(new Error('vast down'));
    vi.setSystemTime(Date.now() + 61_000);
    await gr._tickForTests();
    expect(n.phase).toBe('failed');
    expect(n.instanceId).toBe(id);
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(Date.now() + 2 * 60_000);
      await gr._tickForTests();
    }
    expect(gr._nodesForTests()).toContain(n);
    vi.mocked(vast.destroyInstance).mockImplementation(async (x: number) => { fake.destroyed.push(x); fake.instances.delete(x); return true; });
    await gr._tickForTests();
    expect(fake.destroyed).toEqual([id]);
    vi.setSystemTime(Date.now() + 4 * 60_000);
    await gr._tickForTests();
    expect(gr._nodesForTests()).not.toContain(n);
  });

  it('the stray sweep also runs while up: a labelled box nobody owns goes, every 10 minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const n = await readyNode();
    await gr.openRelayLeg(n, { owner: 'badadib', roomName: 'r1', streamKey: 'LKKEY', offerSdp: 'v=0' });
    fake.instances.set(99, { id: 99, label: 'hangouts-relay:ghost1', actual_status: 'running' });
    fake.instances.set(98, { id: 98, label: 'motiongraphics-render', actual_status: 'running' });
    vi.setSystemTime(Date.now() + 60_000);
    await gr._tickForTests();
    expect(fake.destroyed).toEqual([]);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await gr._tickForTests();
    expect(fake.destroyed).toEqual([99]);
    expect(n.phase).toBe('ready');
  });

  it('a ready box its host stopped is replaced after two checks', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const n = await readyNode();
    const id = n.instanceId!;
    fake.instances.get(id)!.actual_status = 'offline';
    vi.setSystemTime(Date.now() + 61_000);
    await gr._tickForTests();
    expect(n.phase).toBe('ready');
    vi.setSystemTime(Date.now() + 61_000);
    await gr._tickForTests();
    expect(n.phase).toBe('failed');
    expect(n.error).toBe('box_lost');
    expect(fake.destroyed).toEqual([id]);
  });

  it('an idle ready box that stops answering is replaced; one carrying a stream is left alone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const base = fetchMock.getMockImplementation()!;
    const n = await readyNode();
    // From now on the box's WHIP port does not answer.
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (String(url) === PROBE) throw new TypeError('fetch failed');
      return base(url, init);
    });
    const leg = await gr.openRelayLeg(n, { owner: 'badadib', roomName: 'r1', streamKey: 'LKKEY', offerSdp: 'v=0' });
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(Date.now() + 61_000);
      await gr._tickForTests();
    }
    expect(n.phase).toBe('ready');
    await gr.closeRelayLeg((leg as { rid: string }).rid);
    vi.setSystemTime(Date.now() + 61_000);
    await gr._tickForTests();
    expect(n.phase).toBe('ready');
    vi.setSystemTime(Date.now() + 61_000);
    await gr._tickForTests();
    expect(n.phase).toBe('failed');
    expect(n.error).toBe('box_lost');
  });
});

describe('heartbeat (the box\'s watchdog)', () => {
  it('keeps a booting or ready box and tells it its instance id', async () => {
    gr.ensureNode('badadib');
    await gr._settleForTests();
    const n = gr._nodesForTests()[0];
    expect(n.phase).toBe('booting');
    expect(gr.nodeHeartbeat(n.id, tokenOf(), n.instanceId)).toEqual({ keep: true, instance: n.instanceId });
    // A box that does not know its own id gets it.
    expect(gr.nodeHeartbeat(n.id, tokenOf(), null)).toEqual({ keep: true, instance: n.instanceId });
    bootInstance(n.instanceId!);
    await gr.nodeReady(n.id, tokenOf(), 'nvenc');
    await gr._tickForTests();
    expect(n.phase).toBe('ready');
    expect(gr.nodeHeartbeat(n.id, tokenOf(), n.instanceId)).toMatchObject({ keep: true });
  });

  it('lets the box go when the node is ending, it is an earlier box of the node, or the token is wrong', async () => {
    gr.ensureNode('badadib');
    await gr._settleForTests();
    const n = gr._nodesForTests()[0];
    const token = tokenOf();
    expect(gr.nodeHeartbeat(n.id, 'wrong-token', n.instanceId)).toEqual({ keep: false, reason: 'denied' });
    expect(gr.nodeHeartbeat(n.id, token, n.instanceId! + 1)).toEqual({ keep: false, reason: 'other_box' });
    n.phase = 'destroying';
    expect(gr.nodeHeartbeat(n.id, token, n.instanceId)).toEqual({ keep: false, reason: 'ending' });
    n.phase = 'failed';
    expect(gr.nodeHeartbeat(n.id, token, null)).toEqual({ keep: false, reason: 'ending' });
  });

  it('a node it has no record of: wait while the records load, then go', async () => {
    expect(gr.nodeHeartbeat('ghost1234', 'whatever', 7)).toBeNull();
    await gr.startGpuRelay();
    expect(gr.nodeHeartbeat('ghost1234', 'whatever', 7)).toEqual({ keep: false, reason: 'unknown_node' });
  });

  it('every box goes while the relay is off', async () => {
    gr.ensureNode('badadib');
    await gr._settleForTests();
    const n = gr._nodesForTests()[0];
    Object.assign(config, { GPU_RELAY_MODE: 'off' });
    expect(gr.nodeHeartbeat(n.id, tokenOf(), n.instanceId)).toEqual({ keep: false, reason: 'relay_off' });
  });

  it('the box\'s onstart starts the watchdog before the setup', () => {
    const wd = gr.ONSTART.indexOf('/gpu-relay/node/watchdog.sh');
    expect(wd).toBeGreaterThan(0);
    expect(gr.ONSTART.indexOf('nohup setsid bash /opt/relay/watchdog.sh')).toBeLessThan(gr.ONSTART.indexOf('exec bash /root/relay-bootstrap.sh'));
  });
});

describe('start', () => {
  it('destroys boxes with our label that it has no record of, and nobody else\'s', async () => {
    fake.instances.set(1, { id: 1, label: 'hangouts-relay:ghost1' });
    fake.instances.set(2, { id: 2, label: 'hangouts-relay-test:other' });
    fake.instances.set(3, { id: 3, label: 'motiongraphics-render' });
    await gr.startGpuRelay();
    expect(fake.destroyed).toEqual([1]);
  });

  it('does nothing at all while off', async () => {
    Object.assign(config, { GPU_RELAY_MODE: 'off' });
    fake.instances.set(1, { id: 1, label: 'hangouts-relay:ghost1' });
    await gr.startGpuRelay();
    expect(fake.destroyed).toEqual([]);
  });
});

describe('shared boxes', () => {
  beforeEach(() => {
    Object.assign(config, { GPU_RELAY_USERS: new Set(['badadib', 'alice', 'bob']) });
  });

  it('a second streamer gets the running box instead of a new one, up to GPU_RELAY_STREAMS_PER_BOX streamers', async () => {
    Object.assign(config, { GPU_RELAY_STREAMS_PER_BOX: 2 });
    fake.offers = [offer(), offer({ id: 2, machine_id: 22 })];
    const n = await readyNode('badadib');
    expect(gr.ensureNode('alice')).toBe(n);
    expect(fake.created).toHaveLength(1);
    const third = gr.ensureNode('bob')!;
    await gr._settleForTests();
    expect(third).not.toBe(n);
    expect(fake.created).toHaveLength(2);
    // The streamers who are on it keep it.
    expect(gr.ensureNode('alice')).toBe(n);
    expect(gr.ensureNode('badadib')).toBe(n);
  });

  it('a box still booting is shared too: the second streamer does not rent a box of their own', async () => {
    const n = gr.ensureNode('badadib')!;
    await gr._settleForTests();
    expect(n.phase).toBe('booting');
    expect(gr.ensureNode('alice')).toBe(n);
    expect(fake.created).toHaveLength(1);
  });

  it('each streamer sees their own state on a shared box: live only with their own stream through it', async () => {
    const n = await readyNode('badadib');
    gr.ensureNode('alice');
    const r = await gr.openRelayLeg(n, { owner: 'badadib', roomName: 'r1', streamKey: 'LKKEY', offerSdp: 'v=0' });
    expect(r.ok).toBe(true);
    expect((await gr.getRelayStatus('badadib')).state).toBe('live');
    expect((await gr.getRelayStatus('alice')).state).toBe('ready');
    expect((await gr.getRelayStatus('bob')).state).toBe('idle');
  });

  it('a full box sends the next stream straight to the ingress', async () => {
    Object.assign(config, { GPU_RELAY_STREAMS_PER_BOX: 2 });
    const n = await readyNode('badadib');
    const open = (owner: string, room: string) => gr.openRelayLeg(n, { owner, roomName: room, streamKey: 'LKKEY', offerSdp: 'v=0' });
    expect((await open('badadib', 'r1')).ok).toBe(true);
    expect((await open('alice', 'r2')).ok).toBe(true);
    expect((await open('bob', 'r3')).ok).toBe(false);
    expect(gr._legsForTests()).toHaveLength(2);
    // A full box is not offered to anyone new.
    const other = gr.ensureNode('bob')!;
    expect(other).not.toBe(n);
  });

  it('a shared box stays while any of its streamers has a stream on it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const n = await readyNode('badadib');
    gr.ensureNode('alice');
    await gr.openRelayLeg(n, { owner: 'alice', roomName: 'r2', streamKey: 'LKKEY', offerSdp: 'v=0' });
    vi.setSystemTime(Date.now() + 30 * 60_000);
    await gr._tickForTests();
    expect(n.phase).toBe('ready');
    expect(fake.destroyed).toEqual([]);
  });

  it('a stream adopted after a restart puts its streamer back on the box', async () => {
    const n = await readyNode('badadib');
    expect(gr.adoptRelayLeg({ rid: 'R'.repeat(24), nodeId: n.id, owner: 'alice', roomName: 'r2', streamKey: 'K' })).toBe(true);
    expect((await gr.getRelayStatus('alice')).state).toBe('live');
  });
});

describe('regions', () => {
  const TABLE = parseDelegations([
    'arin|US|ipv4|198.51.100.0|256|20100101|allocated|x\n',
    'ripencc|DE|ipv4|203.0.113.0|256|20100101|allocated|x\n',
    'apnic|JP|ipv4|192.0.2.0|128|20100101|assigned|x\napnic|JP|ipv6|2001:db8::|32|20100101|allocated|x\n',
  ]);

  beforeEach(() => {
    _setRegionTableForTests(TABLE);
    Object.assign(config, {
      GPU_RELAY_USERS: new Set(['badadib', 'alice']),
      GPU_RELAY_REGIONS: [{ region: 'eu', maxRttMs: 0 }, { region: 'us', maxRttMs: 0 }, { region: 'asia', maxRttMs: 0 }],
    });
    fake.offers = [
      offer({ id: 1, machine_id: 11, geolocation: 'France, FR' }),
      offer({ id: 2, machine_id: 22, geolocation: 'Texas, US', dph_total: 0.09 }),
      offer({ id: 3, machine_id: 33, geolocation: 'Japan, JP', dph_total: 0.1 }),
      offer({ id: 4, machine_id: 44, geolocation: 'China, CN', dph_total: 0.01 }),
    ];
  });

  it('rents near the streamer: their address gives the region, the search asks for its countries', async () => {
    await gr.warmRelay('badadib', '198.51.100.7');
    await gr._settleForTests();
    expect(fake.created[0].offerId).toBe(2);
    expect(gr._nodesForTests()[0].region).toBe('us');
    const geo = fake.queries[0].geolocation as { in: string[] };
    expect(geo.in).toContain('US');
    expect(geo.in).not.toContain('FR');
    expect((await gr.getRelayStatus('badadib')).region).toBe('us');
  });

  it('europe is everything that is not the americas or asia; no boxes in China; IPv6 and mapped addresses work', async () => {
    await gr.warmRelay('badadib', '::ffff:203.0.113.9');
    await gr._settleForTests();
    expect(fake.created[0].offerId).toBe(1);
    const geo = fake.queries[0].geolocation as { notin: string[] };
    expect(geo.notin).toEqual(expect.arrayContaining(['US', 'JP', 'CN']));
    expect(geo.notin).not.toContain('FR');
    await gr.warmRelay('alice', '2001:db8:1::5');
    await gr._settleForTests();
    expect(fake.created[1].offerId).toBe(3);
    expect(fake.created.map((c) => c.offerId)).not.toContain(4);
  });

  it('an address nobody knows, or a region we do not rent in, gets the first region listed', async () => {
    Object.assign(config, { GPU_RELAY_REGIONS: [{ region: 'eu', maxRttMs: 0 }, { region: 'us', maxRttMs: 0 }] });
    expect(gr.streamerRegion('10.1.2.3')).toBe('eu');
    expect(gr.streamerRegion('192.0.2.9')).toBe('eu');
    expect(gr.streamerRegion(undefined)).toBe('eu');
    expect(gr.streamerRegion('198.51.100.1')).toBe('us');
    Object.assign(config, { GPU_RELAY_REGIONS: [] });
    expect(gr.streamerRegion('198.51.100.1')).toBe('any');
  });

  it('one region: every streamer goes there, and the address lists are never downloaded', async () => {
    _setRegionTableForTests(null);
    const registry = vi.fn();
    _setRegionFetchForTests(registry as unknown as typeof fetch, '/nonexistent/relay-regions.json');
    try {
      Object.assign(config, { GPU_RELAY_REGIONS: [{ region: 'us', maxRttMs: 0 }] });
      expect(gr.streamerRegion('203.0.113.9')).toBe('us');
      expect(gr.streamerRegion('192.0.2.9')).toBe('us');
      expect(gr.streamerRegion(undefined)).toBe('us');
      await gr.warmRelay('badadib', '203.0.113.9');
      await gr._settleForTests();
      expect(gr._nodesForTests()[0].region).toBe('us');
      expect(fake.created[0].offerId).toBe(2);
      expect(registry).not.toHaveBeenCalled();
    } finally {
      _setRegionFetchForTests(null);
    }
  });

  it('streamers share only boxes in their own region', async () => {
    await gr.warmRelay('badadib', '198.51.100.7');
    await gr._settleForTests();
    await gr.warmRelay('alice', '203.0.113.9');
    await gr._settleForTests();
    expect(fake.created.map((c) => c.offerId)).toEqual([2, 1]);
  });

  it('each region has its own round-trip limit; the pinged offers go by price plus round trip', async () => {
    Object.assign(config, { GPU_RELAY_REGIONS: [{ region: 'eu', maxRttMs: 60 }] });
    fake.offers = [
      offer({ id: 1, machine_id: 11, dph_total: 0.07, public_ipaddr: '198.18.0.1' }),
      offer({ id: 2, machine_id: 22, dph_total: 0.08, public_ipaddr: '198.18.0.2' }),
      offer({ id: 3, machine_id: 33, dph_total: 0.06, public_ipaddr: '198.18.0.3' }),
    ];
    const rtt: Record<string, number> = { '198.18.0.1': 50, '198.18.0.2': 5, '198.18.0.3': 90 };
    gr._setPingForTests(async (ip) => rtt[ip] ?? null);
    gr.ensureNode('badadib');
    await gr._settleForTests();
    // 3 is too far; 2 costs a cent more than 1 but is 45 ms closer (worth 1.35 cents).
    expect(fake.created[0].offerId).toBe(2);
  });

  it("a box that reports ready is held to its own region's round-trip limit, not GPU_RELAY_MAX_RTT_MS", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const slow = vi.spyOn(performance, 'now');
    let t = 0;
    slow.mockImplementation(() => (t += 100)); // every request to the box: 100 ms
    gr._setPingForTests(async () => 10); // the offers answer the ping from close by
    try {
      // A global limit left from the one-pool days; the us region has none: the box is fine there.
      Object.assign(config, { GPU_RELAY_REGIONS: [{ region: 'us', maxRttMs: 0 }], GPU_RELAY_MAX_RTT_MS: 50 });
      const n = gr.ensureNode('badadib')!;
      await gr._settleForTests();
      bootInstance(n.instanceId!);
      await gr.nodeReady(n.id, tokenOf(0), 'nvenc');
      await gr._tickForTests();
      expect(n.region).toBe('us');
      expect(n.phase).toBe('ready');
      expect(n.rttMs).toBe(100);
      expect(fake.destroyed).toHaveLength(0);

      // The region's own limit is kept: a box past it goes, though the global limit is off.
      gr._resetGpuRelayForTests();
      fake.instances.clear(); fake.created.length = 0;
      Object.assign(config, { GPU_RELAY_REGIONS: [{ region: 'us', maxRttMs: 60 }], GPU_RELAY_MAX_RTT_MS: 0 });
      fake.offers.push(offer({ id: 5, machine_id: 55, geolocation: 'Oregon, US', dph_total: 0.095 }));
      const m = gr.ensureNode('badadib')!;
      await gr._settleForTests();
      bootInstance(m.instanceId!);
      await gr.nodeReady(m.id, tokenOf(0), 'nvenc');
      await gr._tickForTests();
      expect(fake.destroyed).toHaveLength(1);
      expect(fake.created.map((c) => c.offerId)).toEqual([2, 5]);
      expect(m.phase).toBe('booting');
    } finally {
      slow.mockRestore();
      gr._setPingForTests(null);
    }
  });
});

describe('home machines', () => {
  const homeOffer = (over: Record<string, unknown> = {}) => offer({
    avail_vol_ask_id: 500, avail_vol_dph: 0.2 / 730, avail_vol_size: 200, reliability2: 0.995, ...over,
  });

  beforeEach(() => {
    Object.assign(config, {
      GPU_RELAY_USERS: new Set(['badadib', 'alice']),
      GPU_RELAY_REGIONS: [{ region: 'eu', maxRttMs: 0 }], GPU_RELAY_HOMES: { eu: 1 },
    });
    fake.offers = [homeOffer()];
  });

  async function makeHome(): Promise<gr.RelayNode> {
    const n = await readyNode('badadib');
    fake.volumes = [{ id: 77, machine_id: 11, label: 'hangouts_relay_home_eu_11', instances: [n.instanceId], start_date: Date.now() / 1000 }];
    await gr._sweepForTests();
    return n;
  }

  it('a region short of homes makes the rented machine one: the volume comes with the box and the box is told to use it', async () => {
    const n = await makeHome();
    expect(fake.created[0].opts.volume).toEqual({ create: 500, sizeGb: 8, name: 'hangouts_relay_home_eu_11', mountPath: '/data' });
    expect((fake.created[0].opts.env as Record<string, string>).RELAY_CACHE_DIR).toBe('/data/relay-cache');
    expect(n.volume).toBe('created');
    expect(gr._homesForTests()).toEqual([expect.objectContaining({ _id: 11, region: 'eu', volumeId: 77, usdGbMonth: 0.2 })]);
    // Enough homes: the next machine is not made one.
    fake.offers = [homeOffer({ id: 2, machine_id: 22, avail_vol_ask_id: 501 })];
    Object.assign(config, { GPU_RELAY_STREAMS_PER_BOX: 1, GPU_RELAY_USERS: new Set(['badadib', 'alice']) });
    gr.ensureNode('alice');
    await gr._settleForTests();
    expect(fake.created[1].opts.volume).toBeUndefined();
    expect((fake.created[1].opts.env as Record<string, string>).RELAY_CACHE_DIR).toBeUndefined();
  });

  it('the next box goes to a home with a free GPU first, dearer or not, and mounts its volume', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const n = await makeHome();
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await gr._tickForTests();
    expect(n.phase).not.toBe('ready');
    await gr._tickForTests();
    fake.offers = [offer({ id: 9, machine_id: 99, dph_total: 0.05 }), homeOffer({ id: 3, dph_total: 0.12 })];
    gr.ensureNode('alice');
    await gr._settleForTests();
    const last = fake.created[fake.created.length - 1];
    expect(last.offerId).toBe(3);
    expect(last.opts.volume).toEqual({ attach: 77, mountPath: '/data' });
    expect(fake.queries.some((q) => JSON.stringify(q.machine_id) === JSON.stringify({ in: [11] }))).toBe(true);
  });

  it('a home whose volume a box holds is not handed to a second box', async () => {
    await makeHome();
    Object.assign(config, { GPU_RELAY_STREAMS_PER_BOX: 1 });
    fake.offers = [homeOffer({ id: 3 })];
    gr.ensureNode('alice');
    await gr._settleForTests();
    expect(fake.created[1].offerId).toBe(3);
    expect(fake.created[1].opts.volume).toBeUndefined();
  });

  it('pricey storage, too little room or a shaky host: never a home', async () => {
    for (const o of [
      homeOffer({ avail_vol_dph: 0.5 / 730 }), homeOffer({ avail_vol_size: 4 }),
      homeOffer({ reliability2: 0.97 }), homeOffer({ avail_vol_ask_id: null }),
    ]) expect(gr.canBeHome(o as never)).toBe(false);
    expect(gr.canBeHome(homeOffer() as never)).toBe(true);
  });

  it('when vast refuses the volume the same offer is rented without it', async () => {
    fake.volumeFails = true;
    gr.ensureNode('badadib');
    await gr._settleForTests();
    expect(fake.created).toHaveLength(1);
    expect(fake.created[0].opts.volume).toBeUndefined();
    expect(gr._homesForTests()).toEqual([]);
    expect(gr._nodesForTests()[0].phase).toBe('booting');
  });

  it('a new home learns its volume by name, or as the one new volume on its machine; one that never shows up is forgotten', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    gr.ensureNode('badadib');
    await gr._settleForTests();
    fake.volumes = [{ id: 78, machine_id: 11, label: null, instances: [], start_date: Date.now() / 1000 }];
    await gr._sweepForTests();
    expect(gr._homesForTests()[0].volumeId).toBe(78);
    gr._resetGpuRelayForTests();
    fake.volumes = [];
    const h = gr._putHomeForTests({ _id: 33, region: 'eu' });
    vi.setSystemTime(Date.now() + 61 * 60_000);
    await gr._sweepForTests();
    expect(gr._homesForTests()).not.toContain(h);
  });

  it('homes are given up when they failed twice, are never free, go unused or are more than wanted; never while a box holds them', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    Object.assign(config, { GPU_RELAY_HOMES: { eu: 3 } });
    fake.volumes = [61, 62, 63, 64].map((id) => ({ id, machine_id: id, label: `hangouts_relay_home_eu_${id}`, instances: [] }));
    gr._putHomeForTests({ _id: 61, region: 'eu', volumeId: 61, failures: 2 });
    gr._putHomeForTests({ _id: 62, region: 'eu', volumeId: 62, misses: 20 });
    gr._putHomeForTests({ _id: 63, region: 'eu', volumeId: 63, lastUsedAt: Date.now() - 15 * 24 * 3_600_000 });
    gr._putHomeForTests({ _id: 64, region: 'eu', volumeId: 64 });
    await gr._sweepForTests();
    expect(fake.deletedVolumes.sort()).toEqual([61, 62, 63]);
    expect(gr._homesForTests().map((h) => h._id)).toEqual([64]);
    // Fewer wanted: the least recently used goes, unless a box holds it.
    Object.assign(config, { GPU_RELAY_HOMES: { eu: 0 } });
    fake.offers = [homeOffer({ id: 5, machine_id: 64 })];
    Object.assign(config, { GPU_RELAY_HOMES: { eu: 1 } });
    gr.ensureNode('badadib');
    await gr._settleForTests();
    expect(fake.created[0].opts.volume).toEqual({ attach: 64, mountPath: '/data' });
    Object.assign(config, { GPU_RELAY_HOMES: { eu: 0 } });
    await gr._sweepForTests();
    expect(fake.deletedVolumes).not.toContain(64);
  });

  it('a home whose volume vast no longer lists is forgotten and a new volume takes its place in the same sweep; an empty list changes nothing', async () => {
    Object.assign(config, { GPU_RELAY_HOMES: { eu: 2 } });
    const ids = () => gr._homesForTests().map((h) => h._id).sort((a, b) => a - b);
    const vol = (id: number) => ({ id, machine_id: id, label: `hangouts_relay_home_eu_${id}`, instances: [] });
    gr._putHomeForTests({ _id: 61, region: 'eu', volumeId: 61 });
    gr._putHomeForTests({ _id: 62, region: 'eu', volumeId: 62 });
    fake.volumes = [];
    await gr._sweepForTests();
    expect(ids()).toEqual([61, 62]);
    // 62's volume deleted by hand, a new one made on machine 65.
    fake.volumes = [vol(61), vol(65)];
    await gr._sweepForTests();
    expect(ids()).toEqual([61, 65]);
    expect(gr._homesForTests().find((h) => h._id === 65)?.volumeId).toBe(65);
    expect(fake.deletedVolumes).toEqual([]);
  });

  it('a home whose volume is not listed is kept while a box holds it', async () => {
    await makeHome();
    fake.volumes = [{ id: 90, machine_id: 5, label: 'hangouts_relay_home_eu_5', instances: [] }];
    await gr._sweepForTests();
    expect(gr._homesForTests().map((h) => [h._id, h.volumeId])).toEqual([[11, 77]]);
    // The region is full: the stray volume is deleted, not adopted.
    expect(fake.deletedVolumes).toEqual([90]);
  });

  it('a volume with our name and no home is adopted while its region wants one, else deleted; other volumes are left alone', async () => {
    Object.assign(config, {
      GPU_RELAY_REGIONS: [{ region: 'eu', maxRttMs: 0 }, { region: 'us', maxRttMs: 0 }], GPU_RELAY_HOMES: { eu: 1, us: 1 },
    });
    fake.volumes = [
      { id: 89, machine_id: 4, label: 'hangouts_relay_home_us_4', instances: [], disk_space: 8 },
      { id: 90, machine_id: 5, label: 'hangouts_relay_home_eu_5', instances: [] },
      { id: 93, machine_id: 8, label: 'hangouts_relay_home_eu_8', instances: [] },
      { id: 91, machine_id: 6, label: 'my_own_volume', instances: [] },
      { id: 92, machine_id: 7, label: 'hangouts_relay_home_asia_7', instances: [1] },
      { id: 94, machine_id: 9, label: 'hangouts_relay_home_9', instances: [] },
    ];
    await gr._sweepForTests();
    // eu wants one: the first is adopted, the second deleted; us adopts its own;
    // asia is not rented in, but a box still holds that volume; an old-style name is not ours.
    expect(gr._homesForTests().map((h) => [h._id, h.region, h.volumeId]).sort()).toEqual([[4, 'us', 89], [5, 'eu', 90]]);
    expect(fake.deletedVolumes).toEqual([93]);
    // The next rent in us goes to the adopted home.
    fake.offers = [offer({ id: 40, machine_id: 4, geolocation: 'Texas, US' })];
    _setRegionTableForTests(parseDelegations(['arin|US|ipv4|198.51.100.0|256|20100101|allocated|x\n']));
    await gr.warmRelay('badadib', '198.51.100.7');
    await gr._settleForTests();
    expect(fake.created[0].opts.volume).toEqual({ attach: 89, mountPath: '/data' });
  });

  it('a home with no free GPU when we need one counts a miss; a box there that carries a stream clears its failures', async () => {
    const n = await makeHome();
    const h = gr._homesForTests()[0];
    h.failures = 1;
    const r = await gr.openRelayLeg(n, { owner: 'badadib', roomName: 'r1', streamKey: 'LKKEY', offerSdp: 'v=0' });
    expect(r.ok).toBe(true);
    const rid = gr._legsForTests()[0].rid;
    expect((await gr.relayPublish(rid, tokenOf(0), 'v=0', 'nvenc')).ok).toBe(true);
    expect(h.failures).toBe(0);
    // The home is held by n; a second box in the region finds it busy (not a miss).
    Object.assign(config, { GPU_RELAY_STREAMS_PER_BOX: 1 });
    fake.offers = [offer({ id: 8, machine_id: 88 })];
    gr.ensureNode('alice');
    await gr._settleForTests();
    expect(h.misses).toBe(0);
  });

  it('a box on a home that is no good counts against the home', async () => {
    await makeHome();
    const n = gr._nodesForTests()[0];
    // Rent another box on the home after the first is gone, and let it fail to boot.
    n.phase = 'failed';
    n.instanceId = null;
    n.phaseAt = 0;
    await gr._tickForTests();
    gr.ensureNode('badadib');
    await gr._settleForTests();
    const m = gr._nodesForTests().find((x) => x.phase === 'booting')!;
    expect(m.home).toBe(11);
    m.rentedAt = Date.now() - 7 * 60_000;
    await gr._tickForTests();
    expect(gr._homesForTests()[0].failures).toBe(1);
  });
});

describe('several qualities from the box', () => {
  const ready3 = async (sessions: number, layers = 2) => {
    gr.ensureNode('badadib');
    await gr._settleForTests();
    const n = gr._nodesForTests().find((x) => x.owner === 'badadib')!;
    bootInstance(n.instanceId!);
    expect(await gr.nodeReady(n.id, tokenOf(), 'nvenc', '', { sessions, layers })).toBe('ok');
    await gr._tickForTests();
    return n;
  };
  const open = (n: gr.RelayNode, owner: string, room: string, kind?: 'template' | 'studio') =>
    gr.openRelayLeg(n, { owner, roomName: room, streamKey: 'LKKEY', offerSdp: 'v=0', ...(kind ? { kind } : {}) });

  it('a GeForce box (8 encodes) with two qualities per stream carries the full 4 streams', async () => {
    const n = await ready3(8);
    expect(n).toMatchObject({ layers: 2, sessions: 8 });
    expect(gr.boxCapacity(n)).toBe(4);
  });

  it('a box takes only as many streams as its GPU has encodes for', async () => {
    Object.assign(config, { GPU_RELAY_USERS: new Set(['badadib', 'alice', 'bob']) });
    const n = await ready3(8, 3);
    expect(n).toMatchObject({ layers: 3, sessions: 8 });
    // 8 encodes at 3 each: 2 streams, though 4 are allowed.
    expect(gr.boxCapacity(n)).toBe(2);
    expect((await open(n, 'badadib', 'r1')).ok).toBe(true);
    expect((await open(n, 'alice', 'r2')).ok).toBe(true);
    expect((await open(n, 'bob', 'r3')).ok).toBe(false);
  });

  it('capacity: GPU_RELAY_STREAMS_PER_BOX for one quality or an unknown count, never below 1', () => {
    expect(gr.boxCapacity({ layers: 1, sessions: 8 })).toBe(4);
    expect(gr.boxCapacity({ layers: 3, sessions: null })).toBe(4);
    expect(gr.boxCapacity({ layers: null, sessions: null })).toBe(4);
    expect(gr.boxCapacity({ layers: 3, sessions: 64 })).toBe(4);
    expect(gr.boxCapacity({ layers: 3, sessions: 2 })).toBe(1);
    expect(gr.boxCapacity({ layers: 2, sessions: 6 })).toBe(3);
  });

  it('takes only 2 or 3 qualities, and a sane encoder count', async () => {
    gr.ensureNode('badadib');
    await gr._settleForTests();
    const n = gr._nodesForTests()[0];
    bootInstance(n.instanceId!);
    await gr.nodeReady(n.id, tokenOf(), 'nvenc', '', { sessions: 9999, layers: 7 });
    expect(n).toMatchObject({ layers: 1, sessions: 64 });
  });

  it('the box\'s file uploads are checked against the stream\'s leg and the node token', async () => {
    const n = await ready3(12);
    const r = await open(n, 'badadib', 'r1');
    if (!r.ok) throw new Error('expected ok');
    expect(gr.relayLegForFeed(r.rid, tokenOf())).toEqual({ roomName: 'r1', kind: 'template' });
    expect(gr.relayLegForFeed(r.rid, 'stolen')).toBe(401);
    expect(gr.relayLegForFeed('x'.repeat(24), tokenOf())).toBe(404);
    expect(gr.relayLegHasFeed(r.rid)).toBe(true);
    expect(gr.relayLegHasFeed('x'.repeat(24))).toBe(false);
  });

  it('one quality for a studio\'s OBS source or an ingress that re-encodes: the box is told, and a box that offers more is refused', async () => {
    const n = await ready3(12);
    const posted = () => fetchMock.mock.calls.filter(([u]) => String(u).startsWith('http://192.0.2.37:38921/s-')).map(([u]) => String(u));
    const tpl = await open(n, 'badadib', 'r1');
    const studio = await open(n, 'badadib', 'r2', 'studio');
    const reenc = await gr.openRelayLeg(n, { owner: 'badadib', roomName: 'r3', streamKey: 'LKKEY', offerSdp: 'v=0', single: true });
    if (!tpl.ok || !studio.ok || !reenc.ok) throw new Error('expected ok');
    expect(posted()).toEqual([
      `http://192.0.2.37:38921/s-${tpl.rid}/whip`,
      `http://192.0.2.37:38921/s-${studio.rid}/whip?q=1`,
      `http://192.0.2.37:38921/s-${reenc.rid}/whip?q=1`,
    ]);
    expect([tpl.rid, studio.rid, reenc.rid].map((r) => gr.relayLegHasFeed(r))).toEqual([true, false, false]);
    expect(await gr.relayPublish(studio.rid, tokenOf(), 'v=0', 'nvenc', 3)).toMatchObject({ ok: false, status: 409 });
    expect((await gr.relayPublish(studio.rid, tokenOf(), 'v=0', 'nvenc', null)).ok).toBe(true);
    expect((await gr.relayPublish(tpl.rid, tokenOf(), 'v=0', 'nvenc', 3)).ok).toBe(true);
    // Picked up again after a restart: the same rule.
    expect(gr.adoptRelayLeg({ rid: 'S'.repeat(24), nodeId: n.id, owner: 'badadib', roomName: 'r4', streamKey: 'K', kind: 'studio' })).toBe(true);
    expect(gr.relayLegHasFeed('S'.repeat(24))).toBe(false);
    expect(gr.adoptRelayLeg({ rid: 'T'.repeat(24), nodeId: n.id, owner: 'badadib', roomName: 'r5', streamKey: 'K' })).toBe(true);
    expect(gr.relayLegHasFeed('T'.repeat(24))).toBe(true);
  });

  it('a box with one quality sends no files', async () => {
    const n = await readyNode();
    const r = await open(n, 'badadib', 'r1');
    if (!r.ok) throw new Error('expected ok');
    expect(n.layers).toBe(1);
    expect(gr.relayLegHasFeed(r.rid)).toBe(false);
  });
});
