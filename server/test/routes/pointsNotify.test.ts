import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
vi.mock('../../src/lib/users.js', () => ({
  isUserBanned: vi.fn().mockResolvedValue(false),
  isUserPremium: vi.fn().mockResolvedValue(false),
  getUserStatus: vi.fn().mockResolvedValue({ banned: false, premium: false }),
}));

import { buildApp } from '../../src/app.js';
import { makeToken } from '../setup.js';
import { memoryLedgerStore, newRow, setLedgerStore } from '../../src/lib/pointsLedger.js';

let app: FastifyInstance;
const auth: Record<string, { authorization: string }> = {};
let ledger: ReturnType<typeof memoryLedgerStore>;

beforeAll(async () => {
  app = await buildApp();
  for (const u of ['fan', 'guest-abc']) auth[u] = { authorization: `Bearer ${await makeToken(u)}` };
});
beforeEach(() => {
  ledger = memoryLedgerStore();
  setLedgerStore(ledger);
});

const list = (who = 'fan', qs = '') => app.inject({ method: 'GET', url: `/points/notifications${qs}`, headers: auth[who] });

describe('GET /points/notifications', () => {
  it('401 without a session, 400 for a guest', async () => {
    expect((await app.inject({ method: 'GET', url: '/points/notifications' })).statusCode).toBe(401);
    expect((await list('guest-abc')).statusCode).toBe(400);
  });

  it('items with their time only, no read state, not cached', async () => {
    const t = Date.now() - 60_000;
    await ledger.insert([newRow('fan', 300, 'quest', t, 'watch3')]);
    const res = await list();
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toEqual({
      items: [{ id: expect.stringMatching(/^quest:\d{4}-\d{2}-\d{2}$/), kind: 'quest', points: 300, count: 1, ref: 'watch3', at: new Date(t).toISOString() }],
    });
  });

  it('the read route is gone (the checker keeps what was seen)', async () => {
    expect((await app.inject({ method: 'POST', url: '/points/notifications/read', headers: auth.fan, payload: { until: 1 } })).statusCode).toBe(404);
  });

  it('groups quiet kinds per day, keeps transfers apart with `from`, leaves spends out', async () => {
    const t = Date.now() - 60_000;
    await ledger.insert([
      newRow('fan', 10, 'watch', t), newRow('fan', 3, 'chat', t + 1),
      newRow('fan', -2500, 'spend', t + 2, 'room'),
      newRow('fan', 500, 'transfer', t + 3, 'alice'),
      newRow('fan', -100, 'transfer', t + 4, 'bob'),
    ]);
    const body = (await list()).json();
    expect(body.items).toHaveLength(2);
    expect(body.items[0]).toMatchObject({ kind: 'transfer', points: 500, from: 'alice' });
    expect(body.items[1]).toMatchObject({ id: expect.stringMatching(/^activity:/), kind: 'activity', points: 13, count: 2, kinds: { watch: 10, chat: 3 } });
  });

  it('limit is capped at 50 (400 above)', async () => {
    expect((await list('fan', '?limit=51')).statusCode).toBe(400);
    const t = Date.now() - 3_600_000;
    await ledger.insert(Array.from({ length: 55 }, (_, i) => newRow('fan', 1, 'transfer', t + i, 'alice')));
    const body = (await list('fan', '?limit=50')).json();
    expect(body.items).toHaveLength(50);
    expect((await list('fan', '?limit=5')).json().items).toHaveLength(5);
  });
});
