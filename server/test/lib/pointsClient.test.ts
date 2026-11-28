import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PointsSpendError, flushOutbox, internalSecretMatches, pointsBalance, pointsCall, queueEarn, refundSpend,
  settlePrediction, spendPoints, type EarnRow,
} from '../../src/lib/pointsClient.js';
import { INTERNAL_SECRET, fakeChecker, type FakeChecker } from '../helpers/fakeChecker.js';

let checker: FakeChecker;
beforeEach(() => { checker = fakeChecker(); });
afterEach(() => { checker.uninstall(); });

const T = 1_800_000_000_000;
const row = (id: string, extra: Partial<EarnRow> = {}): EarnRow => ({ id, user: 'fan', kind: 'watch', amount: 50, units: 5, at: T, ...extra });

describe('calls', () => {
  it('carry the shared secret and the user, never a vouch', async () => {
    await pointsCall('/points/internal/balance?user=fan', { user: 'Fan' });
    const [c] = checker.calls;
    expect(c.headers['x-points-internal']).toBe(INTERNAL_SECRET);
    expect(c.headers['x-points-user']).toBe('fan');
    expect(c.query.get('user')).toBe('fan');
  });

  it('the checker calling us: the same secret, nothing while none is set', () => {
    expect(internalSecretMatches(INTERNAL_SECRET)).toBe(true);
    expect(internalSecretMatches('nope')).toBe(false);
    expect(internalSecretMatches(undefined)).toBe(false);
    checker.uninstall();
    expect(internalSecretMatches('')).toBe(false);
  });
});

describe('the earn outbox', () => {
  it('sends rows and lets them go once the checker answered for them', async () => {
    await queueEarn([row('watch:a:fan'), row('chat:a:fan', { kind: 'chat', amount: 3, units: undefined })]);
    await flushOutbox(T);
    const sent = checker.callsTo('POST /points/internal/earn');
    expect(sent.length).toBeGreaterThanOrEqual(1);
    expect(sent[0].body.rows).toEqual(expect.arrayContaining([
      { id: 'watch:a:fan', user: 'fan', kind: 'watch', amount: 50, units: 5, at: T },
      { id: 'chat:a:fan', user: 'fan', kind: 'chat', amount: 3, at: T },
    ]));
    expect(await checker.outbox.count()).toBe(0);
  });

  it('a checker that is down loses nothing, and the resend carries the same ids', async () => {
    // queueEarn tries at once (now): the backoff counts from then.
    const T = Date.now();
    checker.down = true;
    await queueEarn([row('watch:b:fan'), row('watch:b:fan2', { user: 'fan2' })]);
    await flushOutbox(T);
    expect(await checker.outbox.count()).toBe(2);
    // Too early for the backoff: nothing tried.
    checker.down = false;
    expect(await flushOutbox(T + 1000)).toBe(0);
    expect(checker.callsTo('POST /points/internal/earn')).toHaveLength(0);
    expect(await flushOutbox(T + 60_000)).toBe(2);
    const [call] = checker.callsTo('POST /points/internal/earn');
    expect(call.body.rows.map((r: EarnRow) => r.id).sort()).toEqual(['watch:b:fan', 'watch:b:fan2']);
    expect(await checker.outbox.count()).toBe(0);
  });

  it('the same id queued twice is one row', async () => {
    checker.down = true;
    await queueEarn([row('raid:c:fan', { kind: 'raid', amount: 500 })]);
    await queueEarn([row('raid:c:fan', { kind: 'raid', amount: 500 })]);
    expect(await checker.outbox.count()).toBe(1);
  });

  it('keeps the rows the checker could not settle (error) and drops the final ones', async () => {
    checker.on('POST /points/internal/earn', (c) => ({
      body: { results: c.body.rows.map((r: EarnRow) => ({ id: r.id, outcome: r.id.endsWith('x') ? 'error' : r.id.endsWith('l') ? 'limit' : 'already' })) },
    }));
    await queueEarn([row('w:1:x'), row('w:1:l'), row('w:1:a')]);
    await flushOutbox(T);
    expect([...checker.outbox.rows.keys()]).toEqual(['w:1:x']);
  });

  it('a wrong secret or points off on the checker (401, 404) keeps the rows', async () => {
    checker.on('POST /points/internal/earn', () => ({ status: 401, body: { message: 'Unauthorized' } }));
    await queueEarn([row('w:2:fan')]);
    await flushOutbox(T);
    expect(await checker.outbox.count()).toBe(1);
  });

  it('a 5xx is tried again in the same call, then the rows wait', async () => {
    checker.on('POST /points/internal/earn', () => ({ status: 502 }));
    await queueEarn([row('w:3:fan')]);
    await flushOutbox(T);
    // The first try and two retries.
    expect(checker.callsTo('POST /points/internal/earn')).toHaveLength(3);
    expect(await checker.outbox.count()).toBe(1);
  });

  it('nothing is sent while the checker is not configured; the rows wait', async () => {
    checker.uninstall();
    await queueEarn([row('w:4:fan')]);
    expect(await flushOutbox(T)).toBe(0);
  });
});

describe('spending', () => {
  const input = { user: 'Fan', amount: 2500, kind: 'boost' as const, ref: 'room-1', room: 'room-1', purpose: { recipient: 'host' } };

  it('paid at once: the spend id and the balance', async () => {
    expect(await spendPoints(input)).toEqual({ state: 'done', spendId: expect.stringMatching(/^sp-/), balance: 5000 });
    const [c] = checker.callsTo('POST /points/internal/spend');
    expect(c.body).toEqual({
      id: expect.stringMatching(/^ls-/), user: 'fan', amount: 2500, kind: 'boost', ref: 'room-1', room: 'room-1', purpose: { recipient: 'host' },
    });
  });

  it('our id makes a retry after a lost answer the same spend', async () => {
    let n = 0;
    checker.on('POST /points/internal/spend', (c) => {
      n += 1;
      if (n === 1) throw new Error('reset');
      return { status: 201, body: { spendId: `sp-for-${c.body.id}`, balance: 1 } };
    });
    const out = await spendPoints(input, 'ls-fixed');
    expect(out).toEqual({ state: 'done', spendId: 'sp-for-ls-fixed', balance: 1 });
    expect(checker.callsTo('POST /points/internal/spend').map((c) => c.body.id)).toEqual(['ls-fixed', 'ls-fixed']);
  });

  it('waiting for Magi: pending with the spend id', async () => {
    checker.on('POST /points/internal/spend', () => ({ status: 202, body: { pending: true, spendId: 'sp-p' } }));
    expect(await spendPoints(input)).toEqual({ state: 'pending', spendId: 'sp-p' });
  });

  it("the checker's refusal comes through with its status, code and extras", async () => {
    checker.on('POST /points/internal/spend', () => ({ status: 400, body: { message: 'Too few.', code: 'insufficient', onChain: 10, unminted: 5 } }));
    const err = await spendPoints(input).catch((e) => e);
    expect(err).toBeInstanceOf(PointsSpendError);
    expect(err).toMatchObject({ status: 400, code: 'insufficient', message: 'Too few.', extra: { onChain: 10, unminted: 5 } });
    checker.on('POST /points/internal/spend', () => ({ status: 428, body: { message: 'Sign it.', code: 'sign', op: ['custom_json', {}] } }));
    expect(await spendPoints(input).catch((e) => e)).toMatchObject({ status: 428, code: 'sign', extra: { op: ['custom_json', {}] } });
  });

  it('a spend is never sent twice after it may have landed (a 5xx is the answer)', async () => {
    checker.on('POST /points/internal/spend', () => ({ status: 503, body: { message: 'Points cannot be spent right now.', code: 'unavailable' } }));
    expect(await spendPoints(input).catch((e) => e)).toMatchObject({ status: 503, code: 'unavailable' });
    expect(checker.callsTo('POST /points/internal/spend')).toHaveLength(1);
  });

  it('unreachable: 503 unavailable, after retrying only what never left', async () => {
    checker.down = true;
    expect(await spendPoints(input).catch((e) => e)).toMatchObject({ status: 503, code: 'unavailable' });
  });

  it('a paid answer without a spend id cannot be followed: unavailable', async () => {
    checker.on('POST /points/internal/spend', () => ({ status: 201, body: { balance: 1 } }));
    expect(await spendPoints(input).catch((e) => e)).toMatchObject({ status: 503 });
  });

  it('refund, settle and balance', async () => {
    expect(await refundSpend('sp-9', 'The stream ended.')).toBe(true);
    expect(checker.callsTo('POST /points/internal/refund')[0].body).toEqual({ spendId: 'sp-9', reason: 'The stream ended.' });
    checker.on('POST /points/internal/settle', () => ({ body: { payouts: { fan: 300, bad: 'x' } } }));
    expect(await settlePrediction('poll-1', 0)).toEqual(new Map([['fan', 300]]));
    expect(checker.callsTo('POST /points/internal/settle')[0].body).toEqual({ poll: 'poll-1', winner: 0 });
    expect(await pointsBalance('Fan')).toBe(5000);
    checker.down = true;
    expect(await pointsBalance('fan')).toBeNull();
    expect(await refundSpend('sp-9', 'x')).toBe(false);
  });
});
