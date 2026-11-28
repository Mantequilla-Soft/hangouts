// The live side of the points shop: the checker sells the live items and asks
// this server about the room and for its effects (/points-live/*); hosts
// handle suggested polls, the reward queue and bounties here.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

const lk = vi.hoisted(() => ({
  rooms: new Map<string, Record<string, unknown>>(),
  sent: [] as Array<{ room: string; topic: string; payload: Record<string, unknown> }>,
  fail: false,
}));
vi.mock('../../src/lib/livekit.js', () => ({
  roomService: {
    listRooms: vi.fn(async (names?: string[]) => [...lk.rooms]
      .filter(([n]) => !names || names.includes(n))
      .map(([name, meta]) => ({ name, metadata: JSON.stringify(meta), numParticipants: 1 }))),
    listParticipants: vi.fn().mockResolvedValue([]),
    updateRoomMetadata: vi.fn(async (name: string, meta: string) => { lk.rooms.set(name, JSON.parse(meta)); }),
    sendData: vi.fn(async (room: string, data: Uint8Array, _kind: unknown, opts: { topic: string }) => {
      if (lk.fail) throw new Error('down');
      lk.sent.push({ room, topic: opts.topic, payload: JSON.parse(new TextDecoder().decode(data)) });
    }),
  },
  generateRoomName: vi.fn().mockReturnValue('test-room'),
  createLivekitToken: vi.fn().mockResolvedValue('mock-token'),
}));
vi.mock('../../src/lib/users.js', async (orig) => ({
  ...(await orig<typeof import('../../src/lib/users.js')>()),
  isUserBanned: vi.fn().mockResolvedValue(false),
  isUserPremium: vi.fn().mockResolvedValue(false),
  getUserStatus: vi.fn(async () => ({ banned: false, premium: false })),
}));

import { buildApp } from '../../src/app.js';
import { makeToken } from '../setup.js';
import { getBacklog, resetBacklogs, setBacklogStore } from '../../src/lib/chatBacklog.js';
import { activePoll, resetPolls } from '../../src/lib/polls.js';
import { onStreamExtra, resetLiveShop, streamExtraMs } from '../../src/lib/liveShop.js';
import { fakeChecker, INTERNAL_SECRET, type FakeChecker } from '../helpers/fakeChecker.js';

const ROOM = 'alice-live1';
let app: FastifyInstance;
let checker: FakeChecker;
const auth: Record<string, { authorization: string }> = {};
const internal = { 'x-points-internal': INTERNAL_SECRET };
let n = 0;
const ip = () => `10.8.${Math.floor(++n / 250)}.${n % 250 + 1}`;
const extras: Array<[string, number]> = [];
onStreamExtra((user, ms) => { extras.push([user, ms]); });

beforeAll(async () => {
  app = await buildApp({ logger: false });
  for (const u of ['alice', 'fan', 'mod1']) auth[u] = { authorization: `Bearer ${await makeToken(u)}` };
});
afterAll(() => { checker?.uninstall(); });
beforeEach(() => {
  checker?.uninstall();
  checker = fakeChecker();
  lk.rooms.clear();
  lk.rooms.set(ROOM, { host: 'alice', mode: 'standalone', mods: ['mod1'] });
  lk.sent.length = 0;
  lk.fail = false;
  extras.length = 0;
  resetBacklogs();
  setBacklogStore(null);
  resetPolls();
  resetLiveShop();
});

const call = (method: 'GET' | 'POST', url: string, opts: { who?: string; headers?: Record<string, string>; payload?: unknown } = {}) => app.inject({
  method, url, remoteAddress: ip(),
  headers: { ...(opts.who ? auth[opts.who] : {}), ...(opts.headers ?? {}) },
  ...(opts.payload !== undefined ? { payload: opts.payload } : {}),
});

describe('what the checker asks', () => {
  it('GET /points-live/rooms/:name: the host, read-aloud off; 404 not live or without the secret', async () => {
    expect((await call('GET', `/points-live/rooms/${ROOM}`, { headers: internal })).json()).toEqual({ host: 'alice' });
    lk.rooms.set(ROOM, { host: 'Alice', mode: 'standalone', boost: { alerts: { readAloud: false } } });
    expect((await call('GET', `/points-live/rooms/${ROOM}`, { headers: internal })).json()).toEqual({ host: 'alice', readAloud: false });
    expect((await call('GET', '/points-live/rooms/nobody-here', { headers: internal })).statusCode).toBe(404);
    expect((await call('GET', `/points-live/rooms/${ROOM}`)).statusCode).toBe(404);
    expect((await call('GET', `/points-live/rooms/${ROOM}`, { headers: { 'x-points-internal': 'wrong' } })).statusCode).toBe(404);
  });

  it('POST /points-live/effect: a chat line in the backlog, a pin, a send, bought minutes', async () => {
    const line = { id: 'hl-so1', identity: 'fan', name: 'fan', text: 'Hello!', system: { kind: 'highlight', from: 'fan', until: 1 } };
    const res = await call('POST', '/points-live/effect', {
      headers: internal,
      payload: { actions: [
        { do: 'line', room: ROOM, line },
        { do: 'pin', room: ROOM, pin: { id: 'hl-so1', from: 'fan', text: 'Hello!', until: 1 } },
        { do: 'send', room: ROOM, topic: 'poll', data: { type: 'poll-suggestion', suggestion: { id: 'so2' } } },
        { do: 'extra', user: 'Alice', extraMs: 1_800_000 },
      ] },
    });
    expect(res.statusCode).toBe(200);
    expect((await getBacklog(ROOM)).map((m) => m.id)).toEqual(['hl-so1']);
    expect(lk.rooms.get(ROOM)?.pinnedChat).toEqual({ id: 'hl-so1', from: 'fan', text: 'Hello!', until: 1 });
    expect(lk.sent.map((s) => `${s.topic}:${s.payload.type}`)).toEqual(['chat:system', 'poll:poll-suggestion']);
    expect(extras).toEqual([['alice', 1_800_000]]);
  });

  it('a required send that did not reach the room is a 503 (the checker refunds); unknown actions are a 400', async () => {
    lk.fail = true;
    const ra = { do: 'send', room: ROOM, topic: 'boost', data: { type: 'readaloud' }, required: true };
    expect((await call('POST', '/points-live/effect', { headers: internal, payload: { actions: [ra] } })).statusCode).toBe(503);
    expect((await call('POST', '/points-live/effect', { headers: internal, payload: { actions: [{ ...ra, required: false }] } })).statusCode).toBe(200);
    expect((await call('POST', '/points-live/effect', { headers: internal, payload: { actions: [{ do: 'shell', room: ROOM }] } })).statusCode).toBe(400);
    expect((await call('POST', '/points-live/effect', { headers: internal, payload: { actions: [{ do: 'send', room: ROOM, topic: 'admin', data: {} }] } })).statusCode).toBe(400);
    expect((await call('POST', '/points-live/effect', { payload: { actions: [] } })).statusCode).toBe(404);
  });

  it('stream minutes bought for today: read from the checker, 0 when it cannot say', async () => {
    checker.on('GET /points/internal/stream-extra', (c) => ({ body: { user: c.query.get('user'), extraMs: 1_800_000 } }));
    expect(await streamExtraMs('Alice')).toBe(1_800_000);
    resetLiveShop();
    checker.down = true;
    expect(await streamExtraMs('alice')).toBe(0);
  });
});

describe("the host's side", () => {
  const held = { id: 'so-1', user: 'fan', item: 'suggestpoll', price: 2000, status: 'held', createdAt: 1, data: { room: ROOM, host: 'alice', question: 'Next game?', options: ['Chess', 'Go'] } };

  it('suggested polls: listed from the checker; the host accepts one (a poll starts, the order is done)', async () => {
    checker.on('GET /points/internal/shop/poll-suggestions', (c) => ({ body: { suggestions: c.query.get('room') === ROOM ? [{ id: 'so-1', from: 'fan', question: 'Next game?', options: ['Chess', 'Go'], at: 1 }] : [] } }));
    checker.on('GET /points/internal/shop/orders/:id', (c) => (c.params.id === 'so-1' ? { body: { order: held } } : { status: 404, body: { code: 'not_found' } }));
    checker.on('POST /points/internal/shop/resolve', (c) => ({ body: { order: { ...held, status: c.body.done ? 'done' : 'refunded' } } }));
    expect((await call('GET', `/rooms/${ROOM}/poll-suggestions`)).json().suggestions).toHaveLength(1);
    expect((await call('POST', `/rooms/${ROOM}/poll-suggestions/so-1/accept`, { who: 'fan', payload: {} })).statusCode).toBe(403);
    const res = await call('POST', `/rooms/${ROOM}/poll-suggestions/so-1/accept`, { who: 'mod1', payload: { durationSec: 30 } });
    expect(res.statusCode).toBe(201);
    expect(activePoll(ROOM)?.question).toBe('Next game?');
    expect(checker.callsTo('POST /points/internal/shop/resolve')[0].body).toEqual({
      id: 'so-1', item: 'suggestpoll', room: ROOM, done: true, result: { poll: activePoll(ROOM)?.id },
    });
    expect((await call('POST', `/rooms/${ROOM}/poll-suggestions/so-9/accept`, { who: 'alice', payload: {} })).statusCode).toBe(404);
  });

  it('a rejected suggestion comes back; one handled already is a 404', async () => {
    let gone = false;
    checker.on('POST /points/internal/shop/resolve', () => (gone ? { status: 404, body: { code: 'not_found' } } : { body: { order: held } }));
    expect((await call('POST', `/rooms/${ROOM}/poll-suggestions/so-1/reject`, { who: 'alice', payload: {} })).statusCode).toBe(200);
    expect(checker.callsTo('POST /points/internal/shop/resolve')[0].body).toEqual({
      id: 'so-1', item: 'suggestpoll', room: ROOM, refund: true, reason: 'The host did not run it.',
    });
    gone = true;
    expect((await call('POST', `/rooms/${ROOM}/poll-suggestions/so-1/reject`, { who: 'alice', payload: {} })).statusCode).toBe(404);
  });

  it("the reward queue is the room host's; done and refund are matched to that host", async () => {
    checker.on('GET /points/internal/shop/rewards-queue', (c) => ({ body: { queue: [{ id: 'rw-1', host: c.query.get('host') }] } }));
    checker.on('POST /points/internal/shop/resolve', () => ({ body: { order: { id: 'rw-1' } } }));
    expect((await call('GET', `/rooms/${ROOM}/rewards/queue`, { who: 'fan' })).statusCode).toBe(403);
    expect((await call('GET', `/rooms/${ROOM}/rewards/queue`, { who: 'mod1' })).json()).toEqual({ queue: [{ id: 'rw-1', host: 'alice' }] });
    expect((await call('POST', `/rooms/${ROOM}/rewards/rw-1/refund`, { who: 'alice' })).statusCode).toBe(200);
    expect(checker.callsTo('POST /points/internal/shop/resolve')[0].body).toEqual({
      id: 'rw-1', item: 'reward', host: 'alice', refund: true, reason: 'The host gave the points back.',
    });
  });

  it('bounties: listed for anyone, closed by the host only', async () => {
    checker.on('GET /points/internal/shop/bounties', () => ({ body: { bounties: [{ id: 'bo-1', total: 300 }] } }));
    checker.on('POST /points/internal/shop/bounties/:id/close', (c) => (c.params.id === 'bo-1'
      ? { body: { bounty: { id: 'bo-1', status: c.body.done ? 'done' : 'refunded' } } }
      : { status: 404, body: { message: 'That bounty is closed.', code: 'not_found' } }));
    expect((await call('GET', `/rooms/${ROOM}/bounties`)).json()).toEqual({ bounties: [{ id: 'bo-1', total: 300 }] });
    expect((await call('POST', `/rooms/${ROOM}/bounties/bo-1/done`, { who: 'mod1' })).statusCode).toBe(403);
    const res = await call('POST', `/rooms/${ROOM}/bounties/bo-1/done`, { who: 'alice' });
    expect(res.json()).toEqual({ bounty: { id: 'bo-1', status: 'done' } });
    expect(checker.callsTo('POST /points/internal/shop/bounties/:id/close')[0].body).toEqual({ room: ROOM, host: 'alice', done: true });
    const gone = await call('POST', `/rooms/${ROOM}/bounties/bo-2/decline`, { who: 'alice' });
    expect(gone.statusCode).toBe(404);
    expect(gone.json()).toMatchObject({ code: 'not_found' });
  });

  it('the checker down: 503, nothing decided', async () => {
    checker.down = true;
    expect((await call('GET', `/rooms/${ROOM}/bounties`)).statusCode).toBe(503);
  });
});
