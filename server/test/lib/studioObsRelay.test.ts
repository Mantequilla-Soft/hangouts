import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { IngressState_Status } from '@livekit/protocol';

// ── fakes: rooms, ingresses, and the relay's legs ───────────────────────────
const lk = vi.hoisted(() => ({
  rooms: new Map<string, { name: string; metadata: string }>(),
  ingresses: [] as Array<Record<string, unknown>>,
  listFails: false,
}));
const legs = vi.hoisted(() => ({
  open: [] as Array<{ rid: string; nodeId: string; owner: string; roomName: string; streamKey: string; createdAt: number; publishedAt: number | null }>,
  n: 0,
}));

vi.mock('../../src/lib/livekit.js', () => ({
  roomService: {
    listRooms: vi.fn(async (names?: string[]) => [...lk.rooms.values()].filter((r) => !names || names.includes(r.name)).map((r) => ({ ...r }))),
    updateRoomMetadata: vi.fn(async (name: string, metadata: string) => {
      const r = lk.rooms.get(name);
      if (r) r.metadata = metadata;
    }),
  },
}));

vi.mock('livekit-server-sdk', async (orig) => {
  const real = await orig<typeof import('livekit-server-sdk')>();
  class FakeIngressClient {
    async listIngress(o: { roomName?: string }) {
      if (lk.listFails) throw new Error('twirp error: connection refused');
      return lk.ingresses.filter((i) => !o?.roomName || i.roomName === o.roomName);
    }
  }
  return { ...real, IngressClient: FakeIngressClient };
});

vi.mock('../../src/lib/users.js', () => ({
  getUserStatus: vi.fn().mockResolvedValue({ banned: false, premium: false }),
}));

vi.mock('../../src/lib/gpuRelay.js', () => ({
  relayEnabled: vi.fn(() => true),
  isRelayEligible: vi.fn(() => true),
  relayNodeForStream: vi.fn().mockResolvedValue(null),
  openRelayLeg: vi.fn(async (node: { id: string }, o: { owner: string; roomName: string; streamKey: string }) => {
    const rid = `R${String(++legs.n).padStart(23, '0')}`;
    legs.open.push({ rid, nodeId: node.id, owner: o.owner, roomName: o.roomName, streamKey: o.streamKey, createdAt: Date.now(), publishedAt: null });
    return {
      ok: true, rid, status: 201, answer: 'v=0\r\nnode-answer\r\n', headers: { etag: '"n1"' },
      resourceUrl: `http://203.0.113.5:40001/s-${rid}/whip/res1`, resourceAuth: 'Basic bm9kZQ==',
    };
  }),
  closeRelayLeg: vi.fn(async (rid: string) => { legs.open = legs.open.filter((l) => l.rid !== rid); }),
  adoptRelayLeg: vi.fn((l: { rid: string; nodeId: string; owner: string; roomName: string; streamKey: string }) => {
    legs.open.push({ ...l, createdAt: Date.now(), publishedAt: Date.now() });
    return true;
  }),
  relayLegs: vi.fn(() => legs.open.map((l) => ({ ...l }))),
}));

import * as studio from '../../src/lib/studioObsRelay.js';
import * as relay from '../../src/lib/gpuRelay.js';
import { config } from '../../src/config.js';

const ROOM = 'alice-abc1234';
const KEY = 'StreamKey123';
const SDP = 'v=0\r\noffer\r\n';
const NODE = { id: 'node1', phase: 'ready' };
const fetchMock = vi.fn();

function setRoom(meta: Record<string, unknown> = {}) {
  lk.rooms.set(ROOM, { name: ROOM, metadata: JSON.stringify({ host: 'alice', mode: 'standalone', ...meta }) });
}
const meta = () => JSON.parse(lk.rooms.get(ROOM)!.metadata);
function setIngress(status = IngressState_Status.ENDPOINT_INACTIVE, over: Record<string, unknown> = {}) {
  lk.ingresses = [{
    ingressId: 'IN_1', name: `obs-${ROOM}-vp8`, roomName: ROOM, streamKey: KEY,
    participantIdentity: `obs-ingress-${ROOM}`, state: { status }, ...over,
  }];
}

beforeEach(() => {
  studio._resetStudioObsRelayForTests();
  lk.rooms.clear(); lk.ingresses = []; lk.listFails = false;
  legs.open = [];
  vi.clearAllMocks();
  vi.mocked(relay.relayNodeForStream).mockResolvedValue(null);
  vi.mocked(relay.isRelayEligible).mockReturnValue(true);
  vi.mocked(relay.relayEnabled).mockReturnValue(true);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
    if (String(url).startsWith('http://127.0.0.1:8086/w/') && init?.method === 'POST') {
      return new Response('v=0\r\ningress-answer\r\n', {
        status: 201, headers: { location: `/w/${KEY}/RESX`, etag: '"i1"', 'content-type': 'application/sdp' },
      });
    }
    return new Response('', { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  setRoom();
  setIngress();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('studioObsWhipUrl', () => {
  it('our address for a host the relay is on for, else null', () => {
    expect(studio.studioObsWhipUrl('alice', false, ROOM, KEY)).toBe(`${config.PUBLIC_WHIP_BASE.replace(/\/+$/, '')}/studio/${ROOM}/${KEY}`);
    vi.mocked(relay.isRelayEligible).mockReturnValue(false);
    expect(studio.studioObsWhipUrl('alice', false, ROOM, KEY)).toBeNull();
  });
});

describe('studioObsPublish', () => {
  it('404s a key that is not this room\'s OBS ingress, the phone\'s, or a room that is gone', async () => {
    expect(await studio.studioObsPublish(ROOM, 'WrongKey99', SDP)).toMatchObject({ ok: false, status: 404 });
    setIngress(IngressState_Status.ENDPOINT_INACTIVE, { name: 'phone-alice' });
    expect(await studio.studioObsPublish(ROOM, KEY, SDP)).toMatchObject({ ok: false, status: 404 });
    setIngress();
    lk.rooms.clear();
    expect(await studio.studioObsPublish(ROOM, KEY, SDP)).toMatchObject({ ok: false, status: 404 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('503s while LiveKit does not answer', async () => {
    lk.listFails = true;
    expect(await studio.studioObsPublish(ROOM, KEY, SDP)).toMatchObject({ ok: false, status: 503 });
  });

  it('no ready box: straight to the ingress, and OBS keeps talking to the ingress itself', async () => {
    const res = await studio.studioObsPublish(ROOM, KEY, SDP);
    expect(res).toMatchObject({ ok: true, status: 201, relayed: false, answer: 'v=0\r\ningress-answer\r\n' });
    if (!res.ok) throw new Error('unreachable');
    expect(res.location).toBe(`${config.INGRESS_WHIP_URL.replace(/\/+$/, '')}/${KEY}/RESX`);
    expect(res.headers.etag).toBe('"i1"');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`http://127.0.0.1:8086/w/${KEY}`);
    expect(init.body).toBe(SDP);
    // The host's box is asked for (warmed) on the way.
    expect(relay.relayNodeForStream).toHaveBeenCalledWith('alice', false, undefined);
    expect(relay.openRelayLeg).not.toHaveBeenCalled();
  });

  it('passes an ingress refusal on: 4xx as it is, 5xx as 502', async () => {
    fetchMock.mockResolvedValueOnce(new Response('bad sdp', { status: 400 }));
    expect(await studio.studioObsPublish(ROOM, KEY, SDP)).toMatchObject({ ok: false, status: 400, message: 'bad sdp' });
    fetchMock.mockResolvedValueOnce(new Response('', { status: 500 }));
    expect(await studio.studioObsPublish(ROOM, KEY, SDP)).toMatchObject({ ok: false, status: 502 });
  });

  it('a ready box takes the offer; OBS gets our session address and the room notes the leg', async () => {
    vi.mocked(relay.relayNodeForStream).mockResolvedValue(NODE as never);
    const res = await studio.studioObsPublish(ROOM, KEY, SDP);
    if (!res.ok) throw new Error('expected ok');
    expect(res.relayed).toBe(true);
    expect(res.answer).toBe('v=0\r\nnode-answer\r\n');
    expect(res.location).toMatch(new RegExp(`^${config.PUBLIC_WHIP_BASE.replace(/\/+$/, '')}/studio/s/[A-Za-z0-9_-]{24}$`));
    expect(relay.openRelayLeg).toHaveBeenCalledWith(NODE, expect.objectContaining({ owner: 'alice', roomName: ROOM, streamKey: KEY, kind: 'studio' }));
    expect(meta().gpuRelay).toEqual({ rid: legs.open[0].rid, nodeId: 'node1' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a reconnect ends the earlier leg through the box first', async () => {
    vi.mocked(relay.relayNodeForStream).mockResolvedValue(NODE as never);
    await studio.studioObsPublish(ROOM, KEY, SDP);
    const first = legs.open[0].rid;
    await studio.studioObsPublish(ROOM, KEY, SDP);
    expect(relay.closeRelayLeg).toHaveBeenCalledWith(first, expect.objectContaining({ auth: 'Basic bm9kZQ==' }));
    expect(legs.open).toHaveLength(1);
    expect(legs.open[0].rid).not.toBe(first);
    expect(meta().gpuRelay.rid).toBe(legs.open[0].rid);
  });

  it('the box refusing (openRelayLeg not ok) means straight to the ingress', async () => {
    vi.mocked(relay.relayNodeForStream).mockResolvedValue(NODE as never);
    vi.mocked(relay.openRelayLeg).mockResolvedValueOnce({ ok: false });
    const res = await studio.studioObsPublish(ROOM, KEY, SDP);
    expect(res).toMatchObject({ ok: true, relayed: false });
  });
});

describe('the session address (PATCH / DELETE)', () => {
  async function relayed(): Promise<string> {
    vi.mocked(relay.relayNodeForStream).mockResolvedValue(NODE as never);
    const res = await studio.studioObsPublish(ROOM, KEY, SDP);
    if (!res.ok || !res.location) throw new Error('setup');
    return res.location.split('/').pop()!;
  }

  it('PATCH goes to OBS\'s resource on the box with the box\'s auth', async () => {
    const token = await relayed();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204, headers: { etag: '"n2"' } }));
    const res = await studio.studioObsPatch(token, 'a=ice-ufrag:x', 'application/trickle-ice-sdpfrag', '"n1"');
    expect(res).toMatchObject({ status: 204, headers: { etag: '"n2"' } });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`http://203.0.113.5:40001/s-${legs.open[0].rid}/whip/res1`);
    expect(init).toMatchObject({ method: 'PATCH', headers: { Authorization: 'Basic bm9kZQ==', 'If-Match': '"n1"' } });
    expect(await studio.studioObsPatch('x'.repeat(24), '', 'application/sdp', undefined)).toBeNull();
  });

  it('DELETE ends the leg (OBS\'s resource on the box too) and clears the room\'s note', async () => {
    const token = await relayed();
    const rid = legs.open[0].rid;
    expect(await studio.studioObsStop(token)).toBe(true);
    expect(relay.closeRelayLeg).toHaveBeenCalledWith(rid, { url: expect.stringContaining('/whip/res1'), auth: 'Basic bm9kZQ==' });
    expect(meta().gpuRelay).toBeUndefined();
    expect(await studio.studioObsStop(token)).toBe(false);
  });

  it('closeStudioRelay ends every leg of the room (its ingress was removed)', async () => {
    await relayed();
    await studio.closeStudioRelay(ROOM);
    expect(legs.open).toHaveLength(0);
  });
});

describe('the sweep', () => {
  it('keeps a leg while its ingress publishes, ends it 90 s after it stopped', async () => {
    vi.mocked(relay.relayNodeForStream).mockResolvedValue(NODE as never);
    await studio.studioObsPublish(ROOM, KEY, SDP);
    const t0 = Date.now();
    setIngress(IngressState_Status.ENDPOINT_PUBLISHING);
    await studio._sweepForTests(t0 + 200_000);
    expect(legs.open).toHaveLength(1);
    setIngress(IngressState_Status.ENDPOINT_INACTIVE);
    await studio._sweepForTests(t0 + 260_000);
    expect(legs.open).toHaveLength(1);
    await studio._sweepForTests(t0 + 291_000);
    expect(legs.open).toHaveLength(0);
    expect(meta().gpuRelay).toBeUndefined();
  });

  it('a leg the box never published into ends 90 s after the connect', async () => {
    vi.mocked(relay.relayNodeForStream).mockResolvedValue(NODE as never);
    await studio.studioObsPublish(ROOM, KEY, SDP);
    const t0 = Date.now();
    await studio._sweepForTests(t0 + 60_000);
    expect(legs.open).toHaveLength(1);
    await studio._sweepForTests(t0 + 91_000);
    expect(legs.open).toHaveLength(0);
  });

  it('ends a leg at once when its ingress is gone, and counts nothing while LiveKit is down', async () => {
    vi.mocked(relay.relayNodeForStream).mockResolvedValue(NODE as never);
    await studio.studioObsPublish(ROOM, KEY, SDP);
    lk.listFails = true;
    await studio._sweepForTests(Date.now() + 600_000);
    expect(legs.open).toHaveLength(1);
    lk.listFails = false;
    lk.ingresses = [];
    await studio._sweepForTests(Date.now());
    expect(legs.open).toHaveLength(0);
  });
});

describe('a leg the relay ended itself', () => {
  it('its box switched off: the sweep drops the OBS session and the room\'s note', async () => {
    vi.mocked(relay.relayNodeForStream).mockResolvedValue(NODE as never);
    const res = await studio.studioObsPublish(ROOM, KEY, SDP);
    if (!res.ok || !res.location) throw new Error('setup');
    const token = res.location.split('/').pop()!;
    expect(meta().gpuRelay).toBeDefined();
    legs.open = []; // gpuRelay destroyed the box, and its legs with it
    await studio._sweepForTests(Date.now());
    expect(meta().gpuRelay).toBeUndefined();
    expect(await studio.studioObsPatch(token, '', 'application/trickle-ice-sdpfrag', undefined)).toBeNull();
    expect(await studio.studioObsStop(token)).toBe(false);
  });
});

describe('startStudioObsRelay (restart)', () => {
  it('picks up the leg of a studio stream that still publishes', async () => {
    setRoom({ gpuRelay: { rid: 'R'.repeat(24), nodeId: 'node1' } });
    setIngress(IngressState_Status.ENDPOINT_PUBLISHING);
    await studio.startStudioObsRelay();
    expect(relay.adoptRelayLeg).toHaveBeenCalledWith({
      rid: 'R'.repeat(24), nodeId: 'node1', owner: 'alice', roomName: ROOM, streamKey: KEY, kind: 'studio',
    });
    expect(meta().gpuRelay).toBeDefined();
  });

  it('forgets the note of a stream that stopped, and leaves template streams to their reconcile', async () => {
    setRoom({ gpuRelay: { rid: 'R'.repeat(24), nodeId: 'node1' } });
    await studio.startStudioObsRelay();
    expect(relay.adoptRelayLeg).not.toHaveBeenCalled();
    expect(meta().gpuRelay).toBeUndefined();

    setRoom({ headless: true, gpuRelay: { rid: 'R'.repeat(24), nodeId: 'node1' } });
    setIngress(IngressState_Status.ENDPOINT_PUBLISHING);
    await studio.startStudioObsRelay();
    expect(relay.adoptRelayLeg).not.toHaveBeenCalled();
    expect(meta().gpuRelay).toBeDefined();
  });

  it('does nothing while the relay is off', async () => {
    vi.mocked(relay.relayEnabled).mockReturnValue(false);
    setRoom({ gpuRelay: { rid: 'R'.repeat(24), nodeId: 'node1' } });
    setIngress(IngressState_Status.ENDPOINT_PUBLISHING);
    await studio.startStudioObsRelay();
    expect(relay.adoptRelayLeg).not.toHaveBeenCalled();
    expect(meta().gpuRelay).toBeDefined();
  });
});

describe('publicIngressResource', () => {
  it('rebases the ingress resource onto the public ingress address', () => {
    const pub = config.INGRESS_WHIP_URL.replace(/\/+$/, '');
    expect(studio.publicIngressResource(KEY, `/w/${KEY}/RES9`)).toBe(`${pub}/${KEY}/RES9`);
    expect(studio.publicIngressResource(KEY, `http://127.0.0.1:8086/w/${KEY}/RES9`)).toBe(`${pub}/${KEY}/RES9`);
    expect(studio.publicIngressResource(KEY, null)).toBeNull();
    expect(studio.publicIngressResource(KEY, `/w/${KEY}`)).toBeNull();
  });
});
