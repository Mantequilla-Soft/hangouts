// The public points routes are the checker's now: this server forwards them
// with x-points-internal and x-points-user (its own session's account).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

vi.mock('../../src/lib/livekit.js', () => ({
  roomService: {
    listRooms: vi.fn().mockResolvedValue([]),
    listParticipants: vi.fn().mockResolvedValue([]),
    updateRoomMetadata: vi.fn(),
    sendData: vi.fn().mockResolvedValue(undefined),
  },
  generateRoomName: vi.fn().mockReturnValue('test-room'),
  createLivekitToken: vi.fn().mockResolvedValue('mock-token'),
}));

const banned = vi.hoisted(() => new Set<string>());
vi.mock('../../src/lib/users.js', async (orig) => ({
  ...(await orig<typeof import('../../src/lib/users.js')>()),
  isUserBanned: vi.fn(async (u: string) => banned.has(u)),
  isUserPremium: vi.fn().mockResolvedValue(false),
  getUserStatus: vi.fn(async () => ({ banned: false, premium: false })),
}));

import { buildApp } from '../../src/app.js';
import { makeToken } from '../setup.js';
import { PROXIED } from '../../src/routes/pointsProxy.js';
import { fakeChecker, INTERNAL_SECRET, type FakeChecker } from '../helpers/fakeChecker.js';

let app: FastifyInstance;
let checker: FakeChecker;
const auth: Record<string, { authorization: string }> = {};
let n = 0;
const ip = () => `10.7.${Math.floor(++n / 250)}.${n % 250 + 1}`;

beforeAll(async () => {
  app = await buildApp({ logger: false });
  for (const u of ['fan', 'mean']) auth[u] = { authorization: `Bearer ${await makeToken(u)}` };
});
afterAll(() => { checker?.uninstall(); });
beforeEach(() => {
  checker?.uninstall();
  checker = fakeChecker();
  banned.clear();
});

const call = (method: 'GET' | 'POST' | 'PUT', url: string, who?: string, payload?: unknown) => app.inject({
  method, url, remoteAddress: ip(), ...(who ? { headers: auth[who] } : {}), ...(payload !== undefined ? { payload } : {}),
});

describe('the proxy', () => {
  it('forwards path, query and body with the session user and the secret; the answer comes back as it is', async () => {
    checker.on('POST /points/transfer', (c) => ({ status: 201, body: { to: c.body.to, amount: c.body.amount, by: c.headers['x-points-user'] } }));
    const res = await call('POST', '/points/transfer', 'fan', { to: 'bob', amount: 50 });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ to: 'bob', amount: 50, by: 'fan' });
    const [c] = checker.callsTo('POST /points/transfer');
    expect(c.headers['x-points-internal']).toBe(INTERNAL_SECRET);
    expect(c.body).toEqual({ to: 'bob', amount: 50 });

    checker.on('GET /users/:account/points/history', (c) => ({ body: { account: c.params.account, before: c.query.get('before'), user: c.headers['x-points-user'] ?? null } }));
    const hist = await call('GET', '/users/fan/points/history?before=123&limit=5');
    expect(hist.json()).toEqual({ account: 'fan', before: '123', user: null });
    expect(checker.callsTo('GET /users/:account/points/history')[0].query.get('limit')).toBe('5');
  });

  it("keeps the checker's Cache-Control, and no-store when it sends none", async () => {
    checker.on('GET /points/shop', () => ({ body: { items: {} }, headers: { 'cache-control': 'public, max-age=300' } }));
    expect((await call('GET', '/points/shop')).headers['cache-control']).toBe('public, max-age=300');
    checker.on('GET /points', () => ({ body: { balance: 7 } }));
    const own = await call('GET', '/points', 'fan');
    expect(own.json()).toEqual({ balance: 7 });
    expect(own.headers['cache-control']).toBe('no-store');
  });

  it('spends and the rest need this server\'s session; a banned account is stopped here', async () => {
    expect((await call('POST', '/points/shop/buy', undefined, { item: 'highlight' })).statusCode).toBe(401);
    banned.add('mean');
    expect((await call('POST', '/points/shop/buy', 'mean', { item: 'highlight' })).statusCode).toBe(403);
    expect(checker.callsTo('POST /points/shop/buy')).toHaveLength(0);
  });

  it('optional session: the user goes when there is one', async () => {
    checker.on('GET /points/spotlight', (c) => ({ body: { me: c.headers['x-points-user'] ?? null } }));
    expect((await call('GET', '/points/spotlight', 'fan')).json()).toEqual({ me: 'fan' });
    expect((await call('GET', '/points/spotlight')).json()).toEqual({ me: null });
  });

  it('the checker down: 503 unavailable, a write is not sent twice', async () => {
    checker.down = true;
    const res = await call('POST', '/points/promote', 'fan', { author: 'fan', permlink: 'x', days: 1 });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'unavailable' });
    checker.down = false;
    checker.on('POST /points/promote', () => ({ status: 502 }));
    expect((await call('POST', '/points/promote', 'fan', { author: 'fan', permlink: 'x', days: 1 })).statusCode).toBe(502);
    expect(checker.callsTo('POST /points/promote')).toHaveLength(1);
  });

  it('every route the SDK and older clients call is there', async () => {
    const urls = PROXIED.map((r) => `${r.method} ${r.url}`);
    for (const want of [
      'GET /points', 'GET /points/shop', 'POST /points/shop/buy', 'GET /users/:account/cosmetics', 'GET /channels/:owner/supporters',
      'GET /points/stream-extra', 'GET /channels/:owner/rewards', 'PUT /channels/rewards', 'GET /channels/:owner/membership',
      'POST /points/memberships/join', 'POST /points/playlists/buy', 'POST /points/posts/buy',
    ]) expect(urls).toContain(want);
    // GET /points/:channel does not shadow the named routes.
    checker.on('GET /points/events', () => ({ body: { double: { active: false } } }));
    expect((await call('GET', '/points/events')).json()).toEqual({ double: { active: false } });
  });
});

describe('GET /points/spends/:id', () => {
  it('the checker answers for its owner', async () => {
    checker.on('GET /points/spends/:id', (c) => ({ body: { id: c.params.id, status: 'ok', type: 'promote', user: c.headers['x-points-user'] } }));
    const res = await call('GET', '/points/spends/sp-9', 'fan');
    expect(res.json()).toEqual({ id: 'sp-9', status: 'ok', type: 'promote', user: 'fan' });
    expect((await call('GET', '/points/spends/sp-9')).statusCode).toBe(401);
    checker.on('GET /points/spends/:id', () => ({ status: 404, body: { message: 'No such spend.' } }));
    expect((await call('GET', '/points/spends/sp-x', 'fan')).statusCode).toBe(404);
  });
});
