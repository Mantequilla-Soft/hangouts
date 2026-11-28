import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LiveEffectError, followSpends, liveSpend, liveSpendView, memoryWaitingStore, registerLiveEffect, resetLiveSpends, setWaitingStore,
} from '../../src/lib/liveSpend.js';
import { PointsSpendError } from '../../src/lib/pointsClient.js';
import { fakeChecker, type FakeChecker } from '../helpers/fakeChecker.js';

let checker: FakeChecker;
let waiting: ReturnType<typeof memoryWaitingStore>;
const played: Array<Record<string, unknown>> = [];

registerLiveEffect('test-ok', async (p, spend) => { played.push({ ...p, ...spend }); return { shown: p.what }; });
registerLiveEffect('test-fail', async () => { throw new LiveEffectError('The stream is gone.', 503, 'unavailable'); });

beforeEach(() => {
  checker = fakeChecker();
  waiting = memoryWaitingStore();
  setWaitingStore(waiting);
  resetLiveSpends();
  played.length = 0;
});
afterEach(() => {
  checker.uninstall();
  setWaitingStore(null);
  resetLiveSpends();
});

const input = { user: 'Fan', amount: 2500, kind: 'boost' as const, ref: 'room-1', room: 'room-1' };

describe('a live spend', () => {
  it('paid at once: the effect plays, then the spend is completed with its result', async () => {
    const out = await liveSpend(input, 'test-ok', { what: 'hi' });
    expect(out).toEqual({ state: 'done', spendId: 'sp-1', balance: 5000, result: { shown: 'hi' } });
    expect(played).toEqual([{ what: 'hi', spendId: 'sp-1', user: 'fan', amount: 2500 }]);
    expect(checker.callsTo('POST /points/internal/complete')[0].body).toEqual({ spendId: 'sp-1', result: { shown: 'hi' } });
    expect(checker.callsTo('POST /points/internal/refund')).toHaveLength(0);
    expect(liveSpendView('sp-1')).toEqual({ effect: 'test-ok', result: { shown: 'hi' } });
  });

  it('an effect that cannot happen: refunded, and the caller hears its status', async () => {
    checker.on('POST /points/internal/spend', () => ({ status: 201, body: { spendId: 'sp-x', balance: 10 } }));
    const err = await liveSpend(input, 'test-fail', {}).catch((e) => e);
    expect(err).toBeInstanceOf(PointsSpendError);
    expect(err).toMatchObject({ status: 503, code: 'unavailable', message: 'The stream is gone. Your points are back.' });
    expect(checker.callsTo('POST /points/internal/refund')[0].body).toEqual({ spendId: 'sp-x', reason: 'The stream is gone.' });
    expect(checker.callsTo('POST /points/internal/complete')).toHaveLength(0);
  });

  it("the checker's refusal: nothing plays", async () => {
    checker.on('POST /points/internal/spend', () => ({ status: 400, body: { message: 'Too few.', code: 'insufficient' } }));
    expect(await liveSpend(input, 'test-ok', {}).catch((e) => e)).toMatchObject({ status: 400, code: 'insufficient' });
    expect(played).toEqual([]);
  });

  it('pending: kept (for a restart too), played once the checker says paid', async () => {
    checker.on('POST /points/internal/spend', () => ({ status: 202, body: { pending: true, spendId: 'sp-p' } }));
    let status = 'sent';
    checker.on('GET /points/internal/spends/:id', (c) => ({ body: { id: c.params.id, status } }));
    expect(await liveSpend(input, 'test-ok', { what: 'later' })).toEqual({ state: 'pending', spendId: 'sp-p' });
    expect([...waiting.items.keys()]).toEqual(['sp-p']);
    expect(liveSpendView('sp-p')).toEqual({ waiting: true });

    await followSpends();
    expect(played).toEqual([]);
    expect(checker.callsTo('GET /points/internal/spends/:id')[0].query.get('user')).toBe('fan');

    status = 'ok';
    await followSpends();
    await followSpends();
    expect(played).toEqual([{ what: 'later', spendId: 'sp-p', user: 'fan', amount: 2500 }]);
    expect(waiting.items.size).toBe(0);
    expect(checker.callsTo('POST /points/internal/complete')).toHaveLength(1);
  });

  it('pending that failed on Magi: dropped, nothing plays', async () => {
    checker.on('POST /points/internal/spend', () => ({ status: 202, body: { pending: true, spendId: 'sp-f' } }));
    checker.on('GET /points/internal/spends/:id', () => ({ body: { status: 'failed' } }));
    await liveSpend(input, 'test-ok', {});
    await followSpends();
    expect(played).toEqual([]);
    expect(waiting.items.size).toBe(0);
  });

  it('a checker that does not answer: the spend keeps waiting; an hour and more later it is dropped', async () => {
    checker.on('POST /points/internal/spend', () => ({ status: 202, body: { pending: true, spendId: 'sp-w' } }));
    await liveSpend(input, 'test-ok', {});
    checker.down = true;
    await followSpends();
    expect(waiting.items.size).toBe(1);
    await followSpends(Date.now() + 71 * 60_000);
    expect(waiting.items.size).toBe(0);
  });

  it('complete is called only after the effect played; a paid spend whose effect fails is refunded, never completed', async () => {
    checker.on('POST /points/internal/spend', () => ({ status: 202, body: { pending: true, spendId: 'sp-e' } }));
    checker.on('GET /points/internal/spends/:id', (c) => ({ body: { id: c.params.id, status: 'ok', user: 'fan', amount: 2500, type: 'boost', completed: false } }));
    await liveSpend(input, 'test-fail', {});
    await followSpends();
    expect(checker.callsTo('POST /points/internal/complete')).toHaveLength(0);
    expect(checker.callsTo('POST /points/internal/refund')[0].body).toEqual({ spendId: 'sp-e', reason: 'The stream is gone.' });
    expect(waiting.items.size).toBe(0);
  });

  it('a paid spend completed already (before a restart): its effect does not play twice', async () => {
    checker.on('POST /points/internal/spend', () => ({ status: 202, body: { pending: true, spendId: 'sp-c' } }));
    checker.on('GET /points/internal/spends/:id', (c) => ({ body: { id: c.params.id, status: 'ok', user: 'fan', completed: true } }));
    await liveSpend(input, 'test-ok', {});
    await followSpends();
    expect(played).toEqual([]);
    expect(checker.callsTo('POST /points/internal/complete')).toHaveLength(0);
    expect(waiting.items.size).toBe(0);
  });

  it('a spend the checker does not know (yet), or a wrong user (404): it keeps waiting, nothing completed', async () => {
    checker.on('POST /points/internal/spend', () => ({ status: 202, body: { pending: true, spendId: 'sp-n' } }));
    checker.on('GET /points/internal/spends/:id', () => ({ status: 404, body: { message: 'No such spend.', code: 'not_found' } }));
    await liveSpend(input, 'test-ok', {});
    await followSpends();
    expect(checker.callsTo('POST /points/internal/complete')).toHaveLength(0);
    expect(checker.callsTo('GET /points/internal/spends/:id')[0].query.get('user')).toBe('fan');
    expect(waiting.items.size).toBe(1);
  });
});
