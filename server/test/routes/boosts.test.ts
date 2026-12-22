import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';

vi.mock('../../src/lib/livekit.js', () => ({
  roomService: {
    listRooms: vi.fn(),
    listParticipants: vi.fn(),
    createRoom: vi.fn(),
    removeParticipant: vi.fn(),
    updateParticipant: vi.fn(),
    updateRoomMetadata: vi.fn(),
    deleteRoom: vi.fn(),
    sendData: vi.fn(),
  },
  generateRoomName: vi.fn().mockReturnValue('test-room'),
  createLivekitToken: vi.fn().mockResolvedValue('mock-token'),
}));

vi.mock('../../src/lib/users.js', () => ({
  isUserBanned: vi.fn().mockResolvedValue(false),
  isUserPremium: vi.fn().mockResolvedValue(false),
  getUserStatus: vi.fn().mockResolvedValue({ banned: false, premium: false }),
}));

vi.mock('../../src/lib/boostPayout.js', () => ({
  sendBoostPayout: vi.fn().mockResolvedValue(undefined),
}));

describe('POST /boosts/ingest', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    const { roomService } = await import('../../src/lib/livekit.js');
    vi.mocked(roomService.listRooms).mockResolvedValue([{
      name: 'alice-room-abc123',
      metadata: JSON.stringify({
        host: 'alice',
        boost: { enabled: true, minBoostUsd: 1, creatorPayoutAccount: 'alice' },
      }),
      numParticipants: 0,
      maxParticipants: 500,
    }] as any);
    vi.mocked(roomService.listParticipants).mockResolvedValue([]);
    vi.mocked(roomService.sendData).mockResolvedValue(undefined as any);
  });

  it('returns 503 when BOOSTS_ENABLED is false (default in test env)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/boosts/ingest',
      payload: {
        txId: 'tx-000001',
        opIndex: 1,
        blockNum: 10,
        timestamp: Date.now(),
        to: 'boostwallet',
        amount: '2.000 HBD',
        memo: JSON.stringify({
          version: 1,
          room: 'alice-room-abc123',
          message: 'Hello host',
          sender: 'bob',
          nonce: 'nonce-123456',
        }),
      },
    });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ message: 'Boosts are disabled' });
  });

  it('returns 400 for invalid ingest payloads', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/boosts/ingest',
      payload: { txId: 'x' },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('GET /boosts/ledger', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await buildApp();
  });

  it('never hands out the whole ledger: every row names its room, unlisted ones too', async () => {
    for (const url of ['/boosts/ledger', '/boosts/ledger?room=']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(400);
    }
  });

  it('answers for one room', async () => {
    const res = await app.inject({ method: 'GET', url: '/boosts/ledger?room=some-room-abc123' });
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.json())).toBe(true);
  });
});

describe('POST /rooms/:name/boosts/points', () => {
  let app: FastifyInstance;
  // The checker's side: a balance the fake spend takes from, and refunds.
  let checker: import('../helpers/fakeChecker.js').FakeChecker;
  let balance = 0;
  const auth: Record<string, { authorization: string }> = {};
  const ROOM = 'alice-room-abc123';

  beforeAll(async () => {
    app = await buildApp();
    const { makeToken } = await import('../setup.js');
    for (const u of ['alice', 'fan']) auth[u] = { authorization: `Bearer ${await makeToken(u)}` };
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    const { roomService } = await import('../../src/lib/livekit.js');
    vi.mocked(roomService.listRooms).mockResolvedValue([{
      name: ROOM,
      metadata: JSON.stringify({ host: 'alice', boost: { enabled: true, minBoostUsd: 0.5 } }),
    }] as any);
    vi.mocked(roomService.sendData).mockResolvedValue(undefined as any);
    const { fakeChecker } = await import('../helpers/fakeChecker.js');
    checker?.uninstall();
    checker = fakeChecker();
    balance = 6000;
    checker.on('POST /points/internal/spend', (c) => {
      if (c.body.amount > balance) return { status: 400, body: { message: 'You do not have that many points.', code: 'insufficient' } };
      balance -= c.body.amount;
      return { status: 201, body: { spendId: 'sp-b1', balance, status: 'ok' } };
    });
    checker.on('POST /points/internal/refund', () => { balance = 6000; return { body: { refunded: true } }; });
  });
  afterAll(() => { checker?.uninstall(); });

  const send = (payload: Record<string, unknown>, who = 'fan') => app.inject({
    method: 'POST', url: `/rooms/${ROOM}/boosts/points`, headers: auth[who], payload,
  });

  it('spends the points and shows the boost, worth 1 HBD per 10,000 points', async () => {
    const res = await send({ amount: 5000, message: '  Great   stream! ' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ balance: 1000, boost: { asset: 'POINTS', amount: '5000', usdAmount: 0.5, sender: 'fan', recipient: 'alice', message: 'Great stream!' } });
    expect(res.json().boost.belowMinimum).toBeUndefined();
    expect(balance).toBe(1000);
    const [spend] = checker.callsTo('POST /points/internal/spend');
    expect(spend.body).toMatchObject({
      user: 'fan', amount: 5000, kind: 'boost', ref: ROOM, room: ROOM, purpose: { recipient: 'alice', message: 'Great stream!', minUsd: 0.5 },
    });
    expect(checker.callsTo('POST /points/internal/complete')[0].body).toMatchObject({ spendId: 'sp-b1', result: { asset: 'POINTS', amount: '5000' } });
    const { roomService } = await import('../../src/lib/livekit.js');
    const [call] = vi.mocked(roomService.sendData).mock.calls;
    expect(call[3]).toMatchObject({ topic: 'boost' });
  });

  it('in an unlisted stream the checker records a stand-in (its ledger is public), the boost still lands in the room', async () => {
    const { roomService } = await import('../../src/lib/livekit.js');
    vi.mocked(roomService.listRooms).mockResolvedValue([{
      name: ROOM,
      metadata: JSON.stringify({ host: 'alice', visibility: 'unlisted', boost: { enabled: true, minBoostUsd: 0.5 } }),
    }] as any);
    const res = await send({ amount: 5000, message: 'hi' });
    expect(res.statusCode).toBe(201);
    const [spend] = checker.callsTo('POST /points/internal/spend');
    expect(spend.body.ref).toMatch(/^unlisted-[0-9a-f]{16}$/);
    expect(spend.body.room).toBe(spend.body.ref);
    expect(JSON.stringify(spend.body)).not.toContain(ROOM);
    const [call] = vi.mocked(roomService.sendData).mock.calls;
    expect(call[0]).toBe(ROOM);
  });

  it('flags a points boost under the host minimum like any other', async () => {
    const res = await send({ amount: 2500, message: 'hi' });
    expect(res.json().boost.belowMinimum).toBe(true);
  });

  it('refuses too few points, too small a boost, your own stream and boosts switched off', async () => {
    expect((await send({ amount: 7000, message: 'hi' })).statusCode).toBe(400);
    expect((await send({ amount: 100, message: 'hi' })).json().message).toContain('2,500');
    expect((await send({ amount: 2500, message: 'hi' }, 'alice')).statusCode).toBe(403);
    const { roomService } = await import('../../src/lib/livekit.js');
    vi.mocked(roomService.listRooms).mockResolvedValue([{ name: ROOM, metadata: JSON.stringify({ host: 'alice', boost: { enabled: false } }) }] as any);
    expect((await send({ amount: 2500, message: 'hi' })).statusCode).toBe(409);
    expect(balance).toBe(6000);
    expect(checker.callsTo('POST /points/internal/spend')).toHaveLength(1);
  });

  it('gives the points back when the boost cannot reach the stream', async () => {
    const { roomService } = await import('../../src/lib/livekit.js');
    vi.mocked(roomService.sendData).mockRejectedValue(new Error('down'));
    const res = await send({ amount: 3000, message: 'hi' });
    expect(res.statusCode).toBe(503);
    expect(res.json().message).toBe('The boost could not reach the stream. Your points are back.');
    expect(balance).toBe(6000);
    expect(checker.callsTo('POST /points/internal/refund')[0].body).toEqual({ spendId: 'sp-b1', reason: 'The boost could not reach the stream.' });
  });

  it('a burn still waiting for Magi: 202, the boost goes out once it is confirmed', async () => {
    checker.on('POST /points/internal/spend', () => ({ status: 202, body: { pending: true, spendId: 'sp-wait' } }));
    const { memoryWaitingStore, setWaitingStore, followSpends } = await import('../../src/lib/liveSpend.js');
    setWaitingStore(memoryWaitingStore());
    const res = await send({ amount: 3000, message: 'later' });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ pending: true, spendId: 'sp-wait' });
    const { roomService } = await import('../../src/lib/livekit.js');
    expect(roomService.sendData).not.toHaveBeenCalled();
    // The SDK polls: paid but not on the stream yet reads 'sent'.
    checker.on('GET /points/spends/:id', () => ({ body: { id: 'sp-wait', status: 'ok', type: 'boost' } }));
    expect((await app.inject({ method: 'GET', url: '/points/spends/sp-wait', headers: auth.fan })).json().status).toBe('sent');
    await followSpends();
    expect(roomService.sendData).toHaveBeenCalledTimes(1);
    const view = (await app.inject({ method: 'GET', url: '/points/spends/sp-wait', headers: auth.fan })).json();
    expect(view).toMatchObject({ status: 'ok', boost: { message: 'later', sender: 'fan' } });
    setWaitingStore(null);
  });

  it('needs a signed-in account', async () => {
    const res = await app.inject({ method: 'POST', url: `/rooms/${ROOM}/boosts/points`, payload: { amount: 2500, message: 'hi' } });
    expect(res.statusCode).toBe(401);
  });
});
