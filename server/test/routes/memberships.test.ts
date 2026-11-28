import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AccessToken } from 'livekit-server-sdk';

const lk = vi.hoisted(() => ({
  rooms: new Map<string, Record<string, unknown>>(),
  sent: [] as Array<{ room: string; topic: string; payload: Record<string, unknown> }>,
}));
vi.mock('../../src/lib/livekit.js', () => ({
  roomService: {
    listRooms: vi.fn(async (names?: string[]) => [...lk.rooms]
      .filter(([n]) => !names || names.includes(n))
      .map(([name, meta]) => ({ name, metadata: JSON.stringify(meta), numParticipants: 1 }))),
    listParticipants: vi.fn().mockResolvedValue([]),
    updateRoomMetadata: vi.fn(async (name: string, meta: string) => { lk.rooms.set(name, JSON.parse(meta)); }),
    sendData: vi.fn(async (room: string, data: Uint8Array, _kind: unknown, opts: { topic: string }) => {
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
import { config } from '../../src/config.js';
import { makeToken } from '../setup.js';
import { resetMemberships, setMembershipsFetch } from '../../src/lib/memberships.js';
import { fakeChecker, type FakeChecker } from '../helpers/fakeChecker.js';
import { getBacklog, resetBacklogs, setBacklogStore } from '../../src/lib/chatBacklog.js';
import { resetKnownRooms } from '../../src/routes/chat.js';
import { resetPolls } from '../../src/lib/polls.js';

const ROOM = 'alice-live1';
let app: FastifyInstance;
const auth: Record<string, { authorization: string }> = {};

// ── the checker's /memberships/* ──────────────────────────────────────────

const ALICE = {
  channel: 'alice', enabled: true, color: '#ff8800', badgeName: 'Crew',
  offers: [
    { offerId: 7, asset: 'token:vsc1test', intervals: [{ interval: 'monthly', price: 500 }, { interval: 'yearly', price: 5000 }] },
    { offerId: 8, asset: 'hbd', intervals: [{ interval: 'monthly', price: 3 }] },
  ],
  perks: { chatOnly: true, polls: true, emotes: true, newMemberAlert: true }, shopDiscountPct: 20,
  paidPlaylists: [{ playlistId: 'pl1', offerId: 9, asset: 'token:vsc1test', price: 300 }],
};
const checker = {
  settings: new Map<string, Record<string, unknown>>(),
  members: new Map<string, Record<string, unknown>>(),
  posts: new Map<string, Record<string, unknown>>(),
  bought: { posts: [] as Array<Record<string, unknown>>, playlists: [] as Array<Record<string, unknown>> },
  calls: [] as string[],
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const fakeFetch = vi.fn(async (input: string | URL | Request) => {
  const url = new URL(String(input));
  checker.calls.push(url.pathname + url.search);
  const q = url.searchParams;
  if (url.pathname === '/memberships/looks') {
    const users: Record<string, unknown> = {};
    for (const u of (q.get('users') ?? '').split(',')) { const l = checker.members.get(`${q.get('channel')}|${u}`); if (l) users[u] = l; }
    return json(200, { users });
  }
  if (url.pathname === '/memberships/check') {
    const l = checker.members.get(`${q.get('channel')}|${q.get('user')}`);
    return json(200, l ? { member: true, since: '2026-09-01T00:00:00Z', paidUntil: '2026-12-28T00:00:00Z', ...l } : { member: false });
  }
  if (url.pathname === '/memberships/purchases') {
    return json(200, {
      success: true,
      posts: checker.bought.posts.filter((p) => p.buyer === q.get('user') && p.channel === q.get('channel')),
      playlists: checker.bought.playlists.filter((p) => p.buyer === q.get('user') && p.channel === q.get('channel')),
    });
  }
  const post = /^\/memberships\/posts\/([a-z0-9.-]+)\/([a-z0-9-]+)$/.exec(url.pathname);
  if (post) return checker.posts.has(`${post[1]}/${post[2]}`) ? json(200, checker.posts.get(`${post[1]}/${post[2]}`)) : json(404, {});
  const m = /^\/memberships\/([a-z0-9.-]+)$/.exec(url.pathname);
  if (m) return checker.settings.has(m[1]) ? json(200, checker.settings.get(m[1])) : json(404, {});
  return json(404, {});
});

let points: FakeChecker;

beforeAll(async () => {
  app = await buildApp({ logger: false });
  for (const u of ['fan', 'alice', 'bob', 'mod1']) auth[u] = { authorization: `Bearer ${await makeToken(u)}` };
});
afterAll(() => {
  (config as { MEMBERSHIPS_API_URL: string }).MEMBERSHIPS_API_URL = '';
  setMembershipsFetch(null);
  resetMemberships();
  points?.uninstall();
});

beforeEach(() => {
  (config as { MEMBERSHIPS_API_URL: string }).MEMBERSHIPS_API_URL = 'https://checker.test';
  resetMemberships();
  setMembershipsFetch(fakeFetch as unknown as typeof fetch);
  checker.settings.clear();
  checker.settings.set('alice', ALICE);
  checker.members.clear();
  checker.members.set('alice|fan', { color: '#ff8800', badgeName: 'Crew', months: 4 });
  checker.posts.clear();
  checker.posts.set('alice/secret-vlog', { oneTime: true, offerId: 11, asset: 'token:vsc1test', price: 250 });
  checker.posts.set('alice/hbd-vlog', { oneTime: true, offerId: 12, asset: 'hbd', price: 2 });
  checker.posts.set('alice/members-vlog', { oneTime: false });
  checker.calls.length = 0;
  points?.uninstall();
  points = fakeChecker();
  lk.rooms.clear();
  lk.rooms.set(ROOM, { host: 'alice', mode: 'standalone', mods: ['mod1'] });
  lk.sent.length = 0;
  resetBacklogs();
  setBacklogStore(null);
  resetKnownRooms();
  resetPolls();
});

let ip = 0;
const addr = () => `10.2.${Math.floor(++ip / 250)}.${ip % 250}`;
const call = (method: 'GET' | 'POST' | 'PUT', url: string, who?: string, payload?: unknown) => app.inject({
  method, url, ...(who ? { headers: auth[who] } : {}), remoteAddress: addr(), ...(payload !== undefined ? { payload } : {}),
});
const chat = (who: string, text = 'hello') => call('POST', `/rooms/${ROOM}/chat`, who, { text, timestamp: Date.now() });

async function guestToken(identity = 'guest-abc') {
  const at = new AccessToken('test-key', 'test-secret', { identity, name: 'Guesty' });
  at.addGrant({ roomJoin: true, room: ROOM, canPublishData: true });
  return at.toJwt();
}

// ── chat ──────────────────────────────────────────────────────────────────

describe('chat: member look', () => {
  it('a member line carries the look, and the room gets it from the server', async () => {
    expect((await chat('fan')).statusCode).toBe(201);
    const [line] = await getBacklog(ROOM);
    expect(line.member).toEqual({ color: '#ff8800', badgeName: 'Crew', months: 4 });
    const packet = lk.sent.find((s) => s.topic === 'chat' && s.payload.type === 'chat-member');
    expect(packet?.payload).toEqual({ type: 'chat-member', id: line.id, identity: 'fan', member: line.member });
  });

  it('a non-member, the host and guests chat as before', async () => {
    expect((await chat('bob')).statusCode).toBe(201);
    expect((await chat('alice')).statusCode).toBe(201);
    const guest = await call('POST', `/rooms/${ROOM}/chat`, undefined, { text: 'hi', timestamp: Date.now(), livekitToken: await guestToken() });
    expect(guest.statusCode).toBe(201);
    expect((await getBacklog(ROOM)).every((l) => !l.member)).toBe(true);
    expect(lk.sent.filter((s) => s.payload.type === 'chat-member')).toHaveLength(0);
  });

  it('memberships off: no member data, no checker calls', async () => {
    (config as { MEMBERSHIPS_API_URL: string }).MEMBERSHIPS_API_URL = '';
    expect((await chat('fan')).statusCode).toBe(201);
    expect((await getBacklog(ROOM))[0].member).toBeUndefined();
    expect(checker.calls).toEqual([]);
  });
});

describe('chat: members-only mode', () => {
  const toggle = (chatOn: boolean, who = 'alice') => call('PUT', `/rooms/${ROOM}/members-only`, who, { chat: chatOn });

  it('the host turns it on: members, the host and moderators chat, nobody else', async () => {
    const on = await toggle(true);
    expect(on.statusCode).toBe(200);
    expect(on.json()).toEqual({ membersOnlyChat: true });
    expect(lk.rooms.get(ROOM)?.membersOnlyChat).toBe(true);
    const refused = await chat('bob');
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ code: 'members_only' });
    const guest = await call('POST', `/rooms/${ROOM}/chat`, undefined, { text: 'hi', timestamp: Date.now(), livekitToken: await guestToken() });
    expect(guest.statusCode).toBe(403);
    expect((await chat('fan')).statusCode).toBe(201);
    expect((await chat('alice')).statusCode).toBe(201);
    expect((await chat('mod1')).statusCode).toBe(201);
    expect((await getBacklog(ROOM)).map((l) => l.identity)).toEqual(['fan', 'alice', 'mod1']);
    // Off again: everyone chats.
    expect((await toggle(false)).json()).toEqual({ membersOnlyChat: false });
    expect(lk.rooms.get(ROOM)?.membersOnlyChat).toBeUndefined();
    expect((await chat('bob')).statusCode).toBe(201);
  });

  it('only the host, only with the perk, only with memberships on', async () => {
    expect((await toggle(true, 'fan')).statusCode).toBe(403);
    checker.settings.set('alice', { ...ALICE, perks: { ...ALICE.perks, chatOnly: false } });
    const off = await toggle(true);
    expect(off.statusCode).toBe(409);
    expect(off.json().code).toBe('perk_off');
    (config as { MEMBERSHIPS_API_URL: string }).MEMBERSHIPS_API_URL = '';
    expect((await toggle(true)).json().code).toBe('off');
    // Turning it off always works.
    expect((await toggle(false)).statusCode).toBe(200);
  });

  it('a checker that cannot be reached keeps a members-only chat closed', async () => {
    await toggle(true);
    resetMemberships();
    setMembershipsFetch((async () => json(503, {})) as unknown as typeof fetch);
    expect((await chat('fan')).statusCode).toBe(403);
    expect((await chat('alice')).statusCode).toBe(201);
  });
});

// ── polls ─────────────────────────────────────────────────────────────────

describe('members-only polls', () => {
  const create = (membersOnly?: boolean) => call('POST', `/rooms/${ROOM}/polls`, 'alice', {
    question: 'Next game?', options: ['A', 'B'], durationSec: 60, ...(membersOnly !== undefined ? { membersOnly } : {}),
  });

  it('only members vote; the poll says so', async () => {
    const res = await create(true);
    expect(res.statusCode).toBe(201);
    const poll = res.json().poll;
    expect(poll.membersOnly).toBe(true);
    const no = await call('POST', `/rooms/${ROOM}/polls/${poll.id}/vote`, 'bob', { option: 0 });
    expect(no.statusCode).toBe(403);
    expect(no.json().code).toBe('members_only');
    const yes = await call('POST', `/rooms/${ROOM}/polls/${poll.id}/vote`, 'fan', { option: 1 });
    expect(yes.statusCode).toBe(200);
    expect(yes.json().poll.total).toBe(1);
  });

  it('a plain poll is open to everyone, and members-only needs the perk', async () => {
    const plain = (await create()).json().poll;
    expect(plain.membersOnly).toBeUndefined();
    expect((await call('POST', `/rooms/${ROOM}/polls/${plain.id}/vote`, 'bob', { option: 0 })).statusCode).toBe(200);
    resetPolls();
    checker.settings.set('alice', { ...ALICE, perks: { ...ALICE.perks, polls: false } });
    resetMemberships();
    const res = await create(true);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('perk_off');
  });

  it('members-only predictions take stakes from members only', async () => {
    const res = await call('POST', `/rooms/${ROOM}/polls`, 'alice', {
      kind: 'prediction', question: 'Win?', options: ['Yes', 'No'], durationSec: 60, membersOnly: true,
    });
    const poll = res.json().poll;
    const no = await call('POST', `/rooms/${ROOM}/polls/${poll.id}/stake`, 'bob', { option: 0, amount: 100 });
    expect(no.statusCode).toBe(403);
    expect(points.callsTo('POST /points/internal/spend')).toHaveLength(0);
    expect((await call('POST', `/rooms/${ROOM}/polls/${poll.id}/stake`, 'fan', { option: 0, amount: 100 })).statusCode).toBe(200);
    expect(points.callsTo('POST /points/internal/spend').map((c) => c.body.user)).toEqual(['fan']);
  });
});

// ── paying with points: the checker's ────────────────────────────────────

describe('memberships paid with points are proxied to the checker', () => {
  it('GET /channels/:owner/membership goes with the signed-in user, or none', async () => {
    points.on('GET /channels/:owner/membership', (c) => ({ body: { enabled: true, channel: c.params.owner, you: c.headers['x-points-user'] ?? null } }));
    expect((await call('GET', '/channels/alice/membership', 'fan')).json()).toEqual({ enabled: true, channel: 'alice', you: 'fan' });
    expect((await call('GET', '/channels/alice/membership')).json()).toEqual({ enabled: true, channel: 'alice', you: null });
  });

  it('joining, a playlist, a post: the body as it is, the answer as it is', async () => {
    points.on('POST /points/memberships/join', (c) => ({ status: 201, body: { payment: { offerId: c.body.offerId }, balance: 9500 } }));
    points.on('POST /points/posts/buy', () => ({ status: 428, body: { code: 'sign', op: ['custom_json', {}], txField: 'approveTx' } }));
    const res = await call('POST', '/points/memberships/join', 'fan', { channel: 'alice', offerId: 7, interval: 'monthly' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ payment: { offerId: 7 }, balance: 9500 });
    const [c] = points.callsTo('POST /points/memberships/join');
    expect(c.body).toEqual({ channel: 'alice', offerId: 7, interval: 'monthly' });
    expect(c.headers['x-points-user']).toBe('fan');
    const post = await call('POST', '/points/posts/buy', 'bob', { author: 'alice', permlink: 'secret-vlog' });
    expect(post.statusCode).toBe(428);
    expect(post.json().txField).toBe('approveTx');
    expect((await call('POST', '/points/playlists/buy', undefined, { channel: 'alice', playlistId: 'pl1' })).statusCode).toBe(401);
  });
});
