import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { TrackType, TrackSource, IngressState_Status, VideoCodec } from '@livekit/protocol';

// ── LiveKit fakes: one stateful room + ingress registry ─────────────────────
const lk = vi.hoisted(() => ({
  rooms: new Map<string, { name: string; metadata: string }>(),
  participants: new Map<string, unknown[]>(),
  ingresses: new Map<string, Record<string, unknown>>(),
  createIngressCalls: [] as unknown[],
  n: 0,
}));

vi.mock('../../src/lib/livekit.js', () => ({
  roomService: {
    listRooms: vi.fn(async (names?: string[]) => [...lk.rooms.values()].filter((r) => !names || names.includes(r.name))),
    listParticipants: vi.fn(async (name: string) => lk.participants.get(name) ?? []),
    createRoom: vi.fn(async (o: { name: string; metadata: string }) => {
      lk.rooms.set(o.name, { name: o.name, metadata: o.metadata });
      return { name: o.name };
    }),
    updateRoomMetadata: vi.fn(async (name: string, metadata: string) => {
      const r = lk.rooms.get(name);
      if (r) r.metadata = metadata;
    }),
    deleteRoom: vi.fn(async (name: string) => { lk.rooms.delete(name); }),
  },
  generateRoomName: vi.fn(() => `alice-room${++lk.n}`),
  createLivekitToken: vi.fn().mockResolvedValue('mock-token'),
}));

vi.mock('livekit-server-sdk', async (orig) => {
  const real = await orig<typeof import('livekit-server-sdk')>();
  class FakeIngressClient {
    async createIngress(input: unknown, opts: Record<string, unknown>) {
      lk.createIngressCalls.push({ input, opts });
      const info = {
        ingressId: `IN_${++lk.n}`, streamKey: `LKKEY${lk.n}`, name: opts.name, roomName: opts.roomName,
        participantIdentity: opts.participantIdentity,
        state: { status: IngressState_Status.ENDPOINT_INACTIVE, tracks: [], resourceId: '' },
      };
      lk.ingresses.set(info.ingressId, info);
      return info;
    }
    async listIngress(o: { ingressId?: string; roomName?: string }) {
      return [...lk.ingresses.values()].filter((i) => (!o?.ingressId || i.ingressId === o.ingressId) && (!o?.roomName || i.roomName === o.roomName));
    }
    async deleteIngress(id: string) { lk.ingresses.delete(id); }
  }
  return { ...real, IngressClient: FakeIngressClient };
});

vi.mock('../../src/lib/users.js', () => ({
  isUserBanned: vi.fn().mockResolvedValue(false),
  isUserPremium: vi.fn().mockResolvedValue(false),
  getUserStatus: vi.fn().mockResolvedValue({ banned: false, premium: false }),
}));
vi.mock('../../src/lib/permissions.js', () => ({
  canRecordVideo: vi.fn().mockResolvedValue({ ok: false }),
  canRecordAudio: vi.fn().mockResolvedValue({ ok: false }),
}));
vi.mock('../../src/routes/recording.js', () => ({
  startStandaloneVod: vi.fn().mockResolvedValue({ egressId: 'EG_1', filepath: '/tmp/x.mp4' }),
  stopStandaloneVod: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/routes/dvr.js', () => ({
  startDvrSession: vi.fn().mockResolvedValue('EG_2'),
  stopDvrSession: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/lib/gpuRelay.js', () => ({
  relayNodeForStream: vi.fn().mockResolvedValue(null),
  openRelayLeg: vi.fn(),
  closeRelayLeg: vi.fn().mockResolvedValue(undefined),
  adoptRelayLeg: vi.fn().mockReturnValue(true),
}));
vi.mock('../../src/lib/streamTemplates.js', async () => {
  const { createFakeStore } = await import('../helpers/fakeTemplateStore.js');
  return createFakeStore();
});

import * as hs from '../../src/lib/headlessStreams.js';
import * as relay from '../../src/lib/gpuRelay.js';
import * as store from '../../src/lib/streamTemplates.js';
import { defaultTemplateFields } from '../../src/lib/streamTemplateInput.js';
import type { TemplateDoc } from '../../src/lib/streamTemplates.js';

const fetchMock = vi.fn();

async function makeTemplate(over: Partial<TemplateDoc> = {}): Promise<TemplateDoc> {
  const t = await store.insertTemplate('alice', {
    ...defaultTemplateFields('alice'), name: `T${++lk.n}`, title: 'My stream', tags: ['obs'], ...over,
  } as never, `t${lk.n}`);
  if (t === 'name_taken') throw new Error('setup');
  return t;
}

function setIngress(id: string, status: IngressState_Status, video = { width: 1280, height: 720 }) {
  const i = lk.ingresses.get(id)!;
  i.state = { status, tracks: [], resourceId: 'RES1', video: { ...video, averageBitrate: 2_500_000, framerate: 30 } };
}

function publishHost(room: string, video = { width: 1280, height: 720 }) {
  lk.participants.set(room, [{
    identity: 'alice',
    tracks: [
      { sid: 'TR_V', type: TrackType.VIDEO, source: TrackSource.CAMERA, name: 'studio-program', ...video },
      { sid: 'TR_A', type: TrackType.AUDIO, source: TrackSource.MICROPHONE, name: 'studio-mix' },
    ],
  }]);
}

const meta = (room: string) => JSON.parse(lk.rooms.get(room)!.metadata);

beforeEach(() => {
  hs._resetHeadlessForTests();
  lk.rooms.clear(); lk.participants.clear(); lk.ingresses.clear(); lk.createIngressCalls.length = 0;
  (store as unknown as { _templates: Map<string, unknown> })._templates.clear();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
    if (String(url).startsWith('http://127.0.0.1:8086/w/') && init?.method === 'POST') {
      return new Response('v=0\r\nanswer\r\n', {
        status: 201,
        headers: { 'Content-Type': 'application/sdp', Location: `/w/LKKEY/RES1`, ETag: '"e1"' },
      });
    }
    if (String(url).endsWith('/api/openpods/announce')) {
      return new Response(JSON.stringify({ ok: true, permlink: 'p' }), { status: 200 });
    }
    return new Response('', { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  hs._resetHeadlessForTests();
});


const NODE = { id: 'node1', phase: 'ready' } as never;
const NODE_RES = 'http://192.0.2.37:38921/s-RID/whip/abc';

describe('GPU relay path', () => {
  beforeEach(() => {
    vi.mocked(relay.relayNodeForStream).mockReset().mockResolvedValue(null);
    vi.mocked(relay.openRelayLeg).mockReset().mockResolvedValue({
      ok: true, rid: 'R'.repeat(24), status: 201, answer: 'v=0\r\nnode-answer\r\n',
      headers: { 'content-type': 'application/sdp', etag: '"n1"' }, resourceUrl: NODE_RES, resourceAuth: 'Basic abc',
    });
    vi.mocked(relay.closeRelayLeg).mockClear();
  });

  it('without a ready node OBS goes to the ingress as before', async () => {
    const t = await makeTemplate();
    const r = await hs.startHeadlessStream(t, 'v=0 obs');
    expect(r.ok).toBe(true);
    expect(relay.relayNodeForStream).toHaveBeenCalledWith('alice', false, undefined);
    expect(relay.openRelayLeg).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/^http:\/\/127\.0\.0\.1:8086\/w\/LKKEY/), expect.objectContaining({ method: 'POST' }));
    expect(hs.getHeadlessStatus(t._id.toHexString())?.relayed).toBe(false);
  });

  it('with a ready node OBS\'s offer goes to the node, the ingress waits for the node', async () => {
    vi.mocked(relay.relayNodeForStream).mockResolvedValue(NODE);
    const t = await makeTemplate();
    const r = await hs.startHeadlessStream(t, 'v=0 obs');
    if (!r.ok) throw new Error('expected ok');
    expect(r.answer).toBe('v=0\r\nnode-answer\r\n');
    const [node, leg] = vi.mocked(relay.openRelayLeg).mock.calls[0];
    expect(node).toBe(NODE);
    expect(leg).toMatchObject({ owner: 'alice', offerSdp: 'v=0 obs' });
    expect(leg.streamKey).toMatch(/^LKKEY/);
    // Nothing posted to the ingress from here: the node's ffmpeg does that.
    expect(fetchMock.mock.calls.filter(([u]) => String(u).startsWith('http://127.0.0.1:8086/'))).toHaveLength(0);
    const room = [...lk.rooms.keys()][0];
    expect(meta(room).gpuRelay).toEqual({ rid: 'R'.repeat(24), nodeId: 'node1' });
    expect(hs.getHeadlessStatus(t._id.toHexString())?.relayed).toBe(true);

    // PATCH and DELETE go to the node's resource, with its credentials.
    await hs.forwardWhipPatch(r.sessionToken, 'a=x', 'application/trickle-ice-sdpfrag', undefined);
    expect(fetchMock).toHaveBeenCalledWith(NODE_RES, expect.objectContaining({ method: 'PATCH', headers: expect.objectContaining({ Authorization: 'Basic abc' }) }));
    expect(await hs.endWhipSession(r.sessionToken)).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(NODE_RES, expect.objectContaining({ method: 'DELETE', headers: { Authorization: 'Basic abc' } }));
    expect(relay.closeRelayLeg).toHaveBeenCalledWith('R'.repeat(24), { url: NODE_RES, auth: 'Basic abc' });
  });

  it('a node that does not take the stream: straight to the ingress, the stream still starts', async () => {
    vi.mocked(relay.relayNodeForStream).mockResolvedValue(NODE);
    vi.mocked(relay.openRelayLeg).mockResolvedValue({ ok: false });
    const t = await makeTemplate();
    const r = await hs.startHeadlessStream(t, 'v=0 obs');
    if (!r.ok) throw new Error('expected ok');
    expect(r.answer).toBe('v=0\r\nanswer\r\n');
    expect(hs.getHeadlessStatus(t._id.toHexString())?.relayed).toBe(false);
  });
});
