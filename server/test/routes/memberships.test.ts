import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AccessToken } from 'livekit-server-sdk';

// Read when lib/pointsToken.ts loads: a request waits this long for Magi.
vi.hoisted(() => { process.env.POINTS_SPEND_WAIT_MS = '3000'; });

vi.mock('../../src/lib/hive.js', () => ({
  hiveClient: { database: { getAccounts: vi.fn(async (names: string[]) => names.map((name) => ({ name }))) } },
}));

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
import { setMagiApi, type MagiApi, type MagiTx } from '../../src/lib/magi.js';
import { memoryPointsStore, setPointsStore } from '../../src/lib/points.js';
import { memoryLedgerStore, setLedgerStore } from '../../src/lib/pointsLedger.js';
import { memoryTokenStore, resetPointsToken, setTokenEnabled, setTokenStore } from '../../src/lib/pointsToken.js';
import { memoryShopStores, setShopStores } from '../../src/lib/pointsShop.js';
import { memoryLiveShopStores, setLiveShopStores } from '../../src/lib/shopLive.js';
import { memoryAccountShopStores, setAccountShopStores } from '../../src/lib/shopAccount.js';
import { resetMemberships, setMembershipsFetch } from '../../src/lib/memberships.js';
import {
  memberPayTick, memoryMemberPays, payWithPoints, planJoin, setMemberPayStore,
} from '../../src/lib/membershipPay.js';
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

// ── Magi ──────────────────────────────────────────────────────────────────

const chain = { balance: 10_000, authority: true, payError: '' as string, pending: false, payRet: 'subscription started', noOutput: false };
const rets = new Map<string, string>();
const txs = new Map<string, MagiTx>();
const magiCalls: Array<{ user: string; action: string; payload: unknown; contract: string }> = [];
let n = 0;
const nextTx = () => (++n).toString(16).padStart(40, '0');
const magi: MagiApi = {
  async read(calls) { return calls.map(() => ({ ok: true, ret: { balance: String(chain.balance), granted: true } })); },
  async tx(id) {
    const t = txs.get(id);
    if (!t) return null;
    return chain.pending ? { status: 'pending' } : t;
  },
  async output(id) {
    if (chain.noOutput || chain.pending || !txs.has(id)) return null;
    const t = txs.get(id)!;
    return { ok: t.status === 'ok', ret: rets.get(id) ?? (t.action === 'pay_offer' ? chain.payRet : 'ok') };
  },
  async call(user, _key, action, payload, _rc, contract) {
    if (!chain.authority) throw new Error('missing required posting authority');
    const tx = nextTx();
    const c = contract || 'vsc1test';
    magiCalls.push({ user, action, payload, contract: c });
    const failed = action === 'pay_offer' && !!chain.payError;
    txs.set(tx, {
      status: failed ? 'failed' : 'ok', ...(failed ? { error: chain.payError } : {}),
      caller: `hive:${user}`, contract: c, action, payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
    });
    return tx;
  },
};

let points: ReturnType<typeof memoryPointsStore>;
let ledger: ReturnType<typeof memoryLedgerStore>;

beforeAll(async () => {
  (config as { POINTS_TOKEN_CONTRACT: string }).POINTS_TOKEN_CONTRACT = 'vsc1test';
  (config as { POINTS_SPEND_SIGNER_POSTING_KEY: string }).POINTS_SPEND_SIGNER_POSTING_KEY = 'signer-key';
  (config as { SUBS_CONTRACT_ID: string }).SUBS_CONTRACT_ID = 'vsc1subs';
  app = await buildApp({ logger: false });
  for (const u of ['fan', 'alice', 'bob', 'mod1']) auth[u] = { authorization: `Bearer ${await makeToken(u)}` };
});
afterAll(() => {
  (config as { POINTS_TOKEN_CONTRACT: string }).POINTS_TOKEN_CONTRACT = '';
  (config as { POINTS_SPEND_SIGNER_POSTING_KEY: string }).POINTS_SPEND_SIGNER_POSTING_KEY = '';
  (config as { SUBS_CONTRACT_ID: string }).SUBS_CONTRACT_ID = '';
  (config as { MEMBERSHIPS_API_URL: string }).MEMBERSHIPS_API_URL = '';
  setTokenEnabled(null);
  setMembershipsFetch(null);
  resetMemberships();
  setMemberPayStore(null);
  setShopStores(null);
  setLiveShopStores(null);
  setAccountShopStores(null);
});

beforeEach(() => {
  (config as { MEMBERSHIPS_API_URL: string }).MEMBERSHIPS_API_URL = 'https://checker.test';
  (config as { POINTS_SPEND_SIGNER_POSTING_KEY: string }).POINTS_SPEND_SIGNER_POSTING_KEY = 'signer-key';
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
  points = memoryPointsStore();
  setPointsStore(points);
  for (const u of ['fan', 'alice', 'bob']) points.balances.set(u, 10_000);
  ledger = memoryLedgerStore();
  setLedgerStore(ledger);
  const token = memoryTokenStore();
  token.airdrop = true;
  setTokenStore(token);
  setTokenEnabled(false);
  resetPointsToken();
  setMagiApi(magi);
  Object.assign(chain, { balance: 10_000, authority: true, payError: '', pending: false, payRet: 'subscription started', noOutput: false });
  txs.clear();
  rets.clear();
  checker.bought = { posts: [], playlists: [] };
  magiCalls.length = 0;
  setMemberPayStore(memoryMemberPays());
  setShopStores(memoryShopStores());
  setLiveShopStores(memoryLiveShopStores());
  setAccountShopStores(memoryAccountShopStores());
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
const bal = (u: string) => points.balances.get(u);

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
    expect(bal('bob')).toBe(10_000);
    expect((await call('POST', `/rooms/${ROOM}/polls/${poll.id}/stake`, 'fan', { option: 0, amount: 100 })).statusCode).toBe(200);
  });
});

// ── shop ──────────────────────────────────────────────────────────────────

describe('points shop: member discount and member emotes', () => {
  const buy = (who: string, item: string, body: Record<string, unknown>) => call('POST', '/points/shop/buy', who, { item, ...body });

  it('a member pays the channel discount on its fixed-price items; the server sets the price', async () => {
    const res = await buy('fan', 'highlight', { room: ROOM, text: 'hi', price: 1 });
    expect(res.statusCode).toBe(201);
    expect(res.json().order).toMatchObject({ price: 400, fullPrice: 500, discountPct: 20, channel: 'alice' });
    expect(bal('fan')).toBe(9_600);
    const full = await buy('bob', 'highlight', { room: ROOM, text: 'hi' });
    expect(full.json().order.price).toBe(500);
    expect(full.json().order.fullPrice).toBeUndefined();
    expect(bal('bob')).toBe(9_500);
  });

  it('no discount on amounts the buyer picks (a bounty pledge), nor with memberships off', async () => {
    const pledge = await buy('fan', 'bounty', { room: ROOM, text: 'Do a handstand', amount: 1000 });
    expect(pledge.statusCode).toBe(201);
    expect(pledge.json().order.price).toBe(1000);
    (config as { MEMBERSHIPS_API_URL: string }).MEMBERSHIPS_API_URL = '';
    const res = await buy('fan', 'highlight', { room: ROOM, text: 'hi' });
    expect(res.json().order.price).toBe(500);
  });

  it('member emotes: the sticker set is not sold to non-members, members have it', async () => {
    const no = await buy('bob', 'stickers', { channel: 'alice' });
    expect(no.statusCode).toBe(403);
    expect(no.json()).toMatchObject({ code: 'members_only', channel: 'alice', join: true });
    const member = await buy('fan', 'stickers', { channel: 'alice' });
    expect(member.statusCode).toBe(409);
    expect(member.json().code).toBe('member');
    expect(bal('bob')).toBe(10_000);
    checker.settings.set('alice', { ...ALICE, perks: { ...ALICE.perks, emotes: false } });
    resetMemberships();
    expect((await buy('bob', 'stickers', { channel: 'alice' })).statusCode).toBe(201);
  });
});

describe('GET /channels/:owner/membership', () => {
  it('what the channel offers, and your part signed in', async () => {
    const anon = await call('GET', '/channels/alice/membership');
    expect(anon.json()).toMatchObject({ enabled: true, color: '#ff8800', badgeName: 'Crew', shopDiscountPct: 20, you: null });
    expect(anon.json().offers.map((o: { points: boolean }) => o.points)).toEqual([true, false]);
    const fan = await call('GET', '/channels/alice/membership', 'fan');
    expect(fan.json().you).toEqual({ member: true, look: { color: '#ff8800', badgeName: 'Crew', months: 4 }, discountPct: 20 });
    expect((await call('GET', '/channels/alice/membership', 'bob')).json().you).toMatchObject({ member: false, discountPct: 0 });
    expect((await call('GET', '/channels/bob/membership')).json()).toEqual({ enabled: false, channel: 'bob' });
    (config as { MEMBERSHIPS_API_URL: string }).MEMBERSHIPS_API_URL = '';
    expect((await call('GET', '/channels/alice/membership', 'fan')).json().enabled).toBe(false);
  });
});

// ── paying with points ────────────────────────────────────────────────────

describe('POST /points/memberships/join', () => {
  const join = (who: string, body: Record<string, unknown> = {}) => call('POST', '/points/memberships/join', who, {
    channel: 'alice', offerId: 7, interval: 'monthly', ...body,
  });

  it('token off: 409 token_required, nothing signed', async () => {
    const res = await join('bob');
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('token_required');
    expect(magiCalls).toHaveLength(0);
  });

  it('memberships off: 404', async () => {
    setTokenEnabled(true);
    (config as { MEMBERSHIPS_API_URL: string }).MEMBERSHIPS_API_URL = '';
    expect((await join('bob')).statusCode).toBe(404);
  });

  it('token on: approve then pay_offer, both as the user; the points leave the payer', async () => {
    setTokenEnabled(true);
    const res = await join('bob');
    expect(res.statusCode).toBe(201);
    expect(magiCalls).toEqual([
      { user: 'bob', action: 'approve', payload: { spender: 'contract:vsc1subs', amount: '500' }, contract: 'vsc1test' },
      { user: 'bob', action: 'pay_offer', payload: '7|monthly', contract: 'vsc1subs' },
    ]);
    const body = res.json();
    expect(body.payment).toMatchObject({ status: 'ok', amount: 500, type: 'membership', channel: 'alice', interval: 'monthly' });
    expect(body.balance).toBe(9_500);
    // A new subscription's first interval goes straight to the creator (the contract says so).
    expect(bal('alice')).toBe(10_500);
    expect(ledger.rows.find((r) => r.user === 'alice')).toMatchObject({ delta: 500, kind: 'transfer', ref: 'bob', mint: 'chain' });
    expect(ledger.rows.find((r) => r.user === 'bob')).toMatchObject({ delta: -500, kind: 'transfer', ref: 'member:alice', mint: 'chain' });
    const s = await call('GET', `/points/spends/${body.payment.id}`, 'bob');
    expect(s.json()).toMatchObject({ status: 'ok', type: 'membership', amount: 500 });
    expect((await call('GET', `/points/spends/${body.payment.id}`, 'fan')).statusCode).toBe(404);
  });

  it('a top-up waits in the contract: only the payer moves; no contract answer: the creator is not credited', async () => {
    setTokenEnabled(true);
    chain.payRet = 'subscription topped up';
    expect((await join('bob')).statusCode).toBe(201);
    expect(bal('bob')).toBe(9_500);
    expect(bal('alice')).toBe(10_000);
    chain.payRet = 'subscription reactivated';
    expect((await join('fan')).statusCode).toBe(201);
    expect(bal('alice')).toBe(10_500);
  });

  it('waits for the contract answer before it settles a membership', async () => {
    setTokenEnabled(true);
    chain.noOutput = true;
    const plan = await planJoin('bob', { channel: 'alice', offerId: 7, interval: 'monthly' });
    const res = await payWithPoints('bob', plan, { waitMs: 0 });
    expect(res.state).toBe('pending');
    expect(bal('bob')).toBe(10_000);
    chain.noOutput = false;
    await memberPayTick();
    expect(bal('bob')).toBe(9_500);
    expect(bal('alice')).toBe(10_500);
  });

  it('without posting authority: the wallet signs the approve, then the pay', async () => {
    setTokenEnabled(true);
    chain.authority = false;
    const first = await join('bob');
    expect(first.statusCode).toBe(428);
    expect(first.json()).toMatchObject({ code: 'sign', txField: 'approveTx', step: 'approve' });
    const approveOp = first.json().op[1];
    expect(JSON.parse(approveOp.json)).toMatchObject({ contract_id: 'vsc1test', action: 'approve', caller: 'hive:bob' });
    expect(JSON.parse(JSON.parse(approveOp.json).payload)).toEqual({ spender: 'contract:vsc1subs', amount: '500' });

    const approveTx = nextTx();
    txs.set(approveTx, { status: 'ok', caller: 'hive:bob', contract: 'vsc1test', action: 'approve', payload: JSON.stringify({ spender: 'contract:vsc1subs', amount: '500' }) });
    const second = await join('bob', { approveTx });
    expect(second.statusCode).toBe(428);
    expect(second.json()).toMatchObject({ code: 'sign', txField: 'payTx', step: 'pay', approveTx });
    const payOp = JSON.parse(second.json().op[1].json);
    expect(payOp).toMatchObject({ contract_id: 'vsc1subs', action: 'pay_offer', payload: '7|monthly', caller: 'hive:bob' });

    const payTx = nextTx();
    txs.set(payTx, { status: 'ok', caller: 'hive:bob', contract: 'vsc1subs', action: 'pay_offer', payload: '7|monthly' });
    const done = await join('bob', { approveTx, payTx });
    expect(done.statusCode).toBe(201);
    expect(bal('bob')).toBe(9_500);
    // The same pay transaction pays once.
    const again = await join('bob', { approveTx, payTx });
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe('used');
    expect(bal('bob')).toBe(9_500);
  });

  it('a transaction that is not this payment is refused', async () => {
    setTokenEnabled(true);
    const payTx = nextTx();
    txs.set(payTx, { status: 'ok', caller: 'hive:bob', contract: 'vsc1subs', action: 'pay_offer', payload: '7|yearly' });
    const res = await join('bob', { payTx });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('invalid');
  });

  it('not enough points on chain, a failed pay, a non-points offer, your own channel', async () => {
    setTokenEnabled(true);
    chain.balance = 100;
    const poor = await join('bob');
    expect(poor.statusCode).toBe(400);
    expect(poor.json().code).toBe('insufficient');
    expect(magiCalls).toHaveLength(0);
    chain.balance = 10_000;
    chain.payError = 'offer is paused';
    const failed = await join('bob');
    expect(failed.statusCode).toBe(400);
    expect(failed.json()).toMatchObject({ code: 'failed', message: 'offer is paused' });
    expect(bal('bob')).toBe(10_000);
    chain.payError = '';
    expect((await join('bob', { offerId: 8 })).json().code).toBe('not_points');
    expect((await join('bob', { interval: 'weekly' })).json().code).toBe('invalid');
    expect((await join('bob', { offerId: 99 })).json().code).toBe('no_offer');
    expect((await join('alice')).json().code).toBe('own');
  });

  it('pending: answered 202, followed in the background, polled like a spend', async () => {
    setTokenEnabled(true);
    chain.pending = true;
    const plan = await planJoin('bob', { channel: 'alice', offerId: 7, interval: 'yearly' });
    const res = await payWithPoints('bob', plan, { waitMs: 0 });
    expect(res.state).toBe('pending');
    const id = res.payment.id;
    expect((await call('GET', `/points/spends/${id}`, 'bob')).json()).toMatchObject({ status: 'sent', type: 'membership', amount: 5000 });
    // A second server-signed try while it runs is refused.
    expect((await join('bob', { interval: 'yearly' })).json().code).toBe('busy');
    chain.pending = false;
    await memberPayTick();
    await memberPayTick();
    expect((await call('GET', `/points/spends/${id}`, 'bob')).json()).toMatchObject({ status: 'ok' });
    expect(bal('bob')).toBe(5_000);
    expect(magiCalls.map((c) => c.action)).toEqual(['approve', 'pay_offer']);
  });
});

describe('POST /points/playlists/buy', () => {
  const buyList = (who: string, body: Record<string, unknown> = {}) => call('POST', '/points/playlists/buy', who, { channel: 'alice', playlistId: 'pl1', ...body });

  it('only members of the channel; the price goes straight to the creator', async () => {
    setTokenEnabled(true);
    const no = await buyList('bob');
    expect(no.statusCode).toBe(403);
    expect(no.json()).toMatchObject({ code: 'members_only', channel: 'alice', join: true });
    const res = await buyList('fan');
    expect(res.statusCode).toBe(201);
    expect(res.json().payment).toMatchObject({ type: 'playlist', playlistId: 'pl1', amount: 300, status: 'ok' });
    expect(magiCalls[1]).toEqual({ user: 'fan', action: 'pay_offer', payload: '9', contract: 'vsc1subs' });
    expect(bal('fan')).toBe(9_700);
    expect(bal('alice')).toBe(10_300);
  });

  it('a second buy of the same playlist is refused', async () => {
    setTokenEnabled(true);
    checker.bought.playlists.push({ playlistId: 'pl1', channel: 'alice', buyer: 'fan', at: '2026-11-28T00:00:00Z' });
    const res = await buyList('fan');
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('already_bought');
    expect(magiCalls).toHaveLength(0);
  });

  it('not for sale, not in points, token off', async () => {
    setTokenEnabled(true);
    expect((await buyList('fan', { playlistId: 'nope' })).statusCode).toBe(404);
    expect((await buyList('fan', { channel: 'bob' })).statusCode).toBe(404);
    checker.settings.set('alice', { ...ALICE, paidPlaylists: [{ playlistId: 'pl1', offerId: 9, asset: 'hbd', price: 3 }] });
    expect((await buyList('fan')).json().code).toBe('not_points');
    setTokenEnabled(false);
    expect((await buyList('fan')).json().code).toBe('token_required');
  });
});

describe('POST /points/posts/buy', () => {
  const buyPost = (who: string, body: Record<string, unknown> = {}) => call('POST', '/points/posts/buy', who, { author: 'alice', permlink: 'secret-vlog', ...body });

  it('anyone but the author buys it once; the price goes straight to the author', async () => {
    setTokenEnabled(true);
    const res = await buyPost('bob');
    expect(res.statusCode).toBe(201);
    expect(res.json().payment).toMatchObject({ type: 'post', author: 'alice', permlink: 'secret-vlog', amount: 250, status: 'ok' });
    expect(magiCalls).toEqual([
      { user: 'bob', action: 'approve', payload: { spender: 'contract:vsc1subs', amount: '250' }, contract: 'vsc1test' },
      { user: 'bob', action: 'pay_offer', payload: '11', contract: 'vsc1subs' },
    ]);
    expect(bal('bob')).toBe(9_750);
    expect(bal('alice')).toBe(10_250);
    expect(ledger.rows.find((r) => r.user === 'bob')).toMatchObject({ delta: -250, ref: 'post:alice/secret-vlog', mint: 'chain' });
    const s = await call('GET', `/points/spends/${res.json().payment.id}`, 'bob');
    expect(s.json()).toMatchObject({ status: 'ok', type: 'post', permlink: 'secret-vlog' });
  });

  it('a second buy of the same post is refused, also when its price row is gone (matched by videoId)', async () => {
    setTokenEnabled(true);
    checker.posts.set('alice/secret-vlog', { oneTime: true, offerId: 11, asset: 'token:vsc1test', price: 250, permlink: 'secret-vlog', videoId: 'abc123' });
    checker.bought.posts.push({ videoId: 'abc123', author: 'alice', permlink: null, channel: 'alice', buyer: 'bob' });
    const res = await buyPost('bob');
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('already_bought');
    checker.bought.posts = [{ videoId: 'zzz', author: 'alice', permlink: 'secret-vlog', channel: 'alice', buyer: 'bob' }];
    expect((await buyPost('bob')).json().code).toBe('already_bought');
    expect((await buyPost('fan')).statusCode).toBe(201);
    expect(magiCalls.map((c) => c.user)).toEqual(['fan', 'fan']);
  });

  it('not for sale, not in points, your own, token off', async () => {
    setTokenEnabled(true);
    const off = await buyPost('bob', { permlink: 'members-vlog' });
    expect(off.statusCode).toBe(404);
    expect(off.json().code).toBe('not_for_sale');
    expect((await buyPost('bob', { permlink: 'nope' })).json().code).toBe('not_for_sale');
    expect((await buyPost('bob', { permlink: 'hbd-vlog' })).json().code).toBe('not_points');
    const own = await buyPost('alice');
    expect(own.statusCode).toBe(400);
    expect(own.json().code).toBe('own');
    setTokenEnabled(false);
    const t = await buyPost('bob');
    expect(t.statusCode).toBe(409);
    expect(t.json().code).toBe('token_required');
    expect(magiCalls).toHaveLength(0);
  });

  it('without posting authority: the wallet signs approve, then pay', async () => {
    setTokenEnabled(true);
    chain.authority = false;
    const first = await buyPost('bob');
    expect(first.statusCode).toBe(428);
    expect(first.json().txField).toBe('approveTx');
    const approveTx = nextTx();
    txs.set(approveTx, { status: 'ok', caller: 'hive:bob', contract: 'vsc1test', action: 'approve', payload: JSON.stringify({ spender: 'contract:vsc1subs', amount: '250' }) });
    const second = await buyPost('bob', { approveTx });
    expect(second.json()).toMatchObject({ txField: 'payTx' });
    expect(JSON.parse(second.json().op[1].json)).toMatchObject({ contract_id: 'vsc1subs', action: 'pay_offer', payload: '11' });
    const payTx = nextTx();
    txs.set(payTx, { status: 'ok', caller: 'hive:bob', contract: 'vsc1subs', action: 'pay_offer', payload: '11' });
    expect((await buyPost('bob', { approveTx, payTx })).statusCode).toBe(201);
    expect(bal('alice')).toBe(10_250);
  });
});
