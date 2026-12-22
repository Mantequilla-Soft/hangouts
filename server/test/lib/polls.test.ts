import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PollError, activePoll, cancelPoll, createPoll, endPoll, listRoomPolls,
  memoryPollArchive, onPollChange, reportPredictions, resetPolls, resolvePrediction, setPollStores,
  stake, sweepPolls, toView, vote,
} from '../../src/lib/polls.js';
import { PointsSpendError, flushOutbox } from '../../src/lib/pointsClient.js';
import { followSpends, memoryWaitingStore, resetLiveSpends, setWaitingStore } from '../../src/lib/liveSpend.js';
import { fakeChecker, type FakeChecker } from '../helpers/fakeChecker.js';

let archive: ReturnType<typeof memoryPollArchive>;
let checker: FakeChecker;
const changes: string[] = [];

beforeEach(() => {
  resetPolls();
  archive = memoryPollArchive();
  setPollStores({ archive });
  checker = fakeChecker();
  setWaitingStore(memoryWaitingStore());
  resetLiveSpends();
  changes.length = 0;
  onPollChange((p) => changes.push(`${p.kind}:${p.status}`));
});
afterEach(() => {
  vi.useRealTimers();
  checker.uninstall();
  setWaitingStore(null);
  resetLiveSpends();
});

const poll = (over: Partial<{ kind: 'poll' | 'prediction'; question: string; options: string[]; durationSec: number }> = {}) => (
  createPoll('room1', 'badadib', { kind: 'poll', question: 'Next game?', options: ['Chess', 'Draw'], durationSec: 60, ...over }, 42)
);
const prediction = () => poll({ kind: 'prediction', question: 'Will I win?', options: ['Yes', 'No'], durationSec: 120 });

async function rejects(fn: () => unknown, status: number) {
  try { await fn(); } catch (err) { expect(err).toBeInstanceOf(PollError); expect((err as PollError).status).toBe(status); return; }
  throw new Error('expected a PollError');
}

describe('createPoll', () => {
  it('starts a poll with its stream offset and tells the room', () => {
    const p = poll();
    expect(activePoll('room1')).toBe(p);
    expect(toView(p)).toMatchObject({ kind: 'poll', question: 'Next game?', total: 0, status: 'open', offset: 42 });
    expect(toView(p).options).toEqual([{ label: 'Chess', votes: 0 }, { label: 'Draw', votes: 0 }]);
    expect(changes).toEqual(['poll:open']);
  });

  it('validates question, options and timer, and runs one at a time', async () => {
    await rejects(() => poll({ question: '  ' }), 400);
    await rejects(() => poll({ options: ['only'] }), 400);
    await rejects(() => poll({ options: ['a', 'b', 'c', 'd', 'e'] }), 400);
    await rejects(() => poll({ options: ['Same', 'same'] }), 400);
    await rejects(() => poll({ durationSec: 5 }), 400);
    await rejects(() => poll({ durationSec: 601 }), 400);
    await rejects(() => poll({ kind: 'prediction', options: ['a', 'b', 'c'] }), 400);
    poll();
    await rejects(() => poll(), 409);
  });

  it('caps how many polls one stream can run', async () => {
    for (let i = 0; i < 60; i++) { const p = poll(); await cancelPoll('room1', p.id); }
    await rejects(() => poll(), 429);
  });
});

describe('vote', () => {
  it('counts one vote per account', async () => {
    const p = poll();
    vote('room1', p.id, 'fan', 1);
    vote('room1', p.id, 'badadib', 0);
    await rejects(() => vote('room1', p.id, 'fan', 0), 409);
    await rejects(() => vote('room1', p.id, 'other', 5), 400);
    await rejects(() => vote('room1', 'wrong-id', 'other', 0), 404);
    expect(toView(p).options.map((o) => o.votes)).toEqual([1, 1]);
    expect(toView(p).total).toBe(2);
  });

  it('closes on its timer and archives the result', async () => {
    vi.useFakeTimers();
    const p = poll({ durationSec: 15 });
    vote('room1', p.id, 'fan', 0);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(activePoll('room1')).toBeNull();
    expect(p.status).toBe('closed');
    const [saved] = await listRoomPolls('room1');
    expect(saved).toMatchObject({ id: p.id, status: 'closed', total: 1, offset: 42 });
    await rejects(() => vote('room1', p.id, 'late', 0), 404);
  });

  it('a stake is refused on a poll and a vote on a prediction', async () => {
    const p = poll();
    await rejects(() => stake('room1', p.id, 'fan', 0, 10), 400);
    await cancelPoll('room1', p.id);
    const q = prediction();
    await rejects(() => vote('room1', q.id, 'fan', 0), 400);
  });
});

describe('predictions', () => {
  it('a stake is spent on the checker first, one side per viewer, never the host', async () => {
    const p = prediction();
    const first = await stake('room1', p.id, 'fan', 0, 300);
    expect(first).toEqual({ poll: p, balance: 5000 });
    expect(checker.callsTo('POST /points/internal/spend')[0].body).toEqual({
      id: expect.stringMatching(/^ls-/), user: 'fan', amount: 300, kind: 'stake', ref: p.id, room: 'room1', purpose: { poll: p.id, option: 0 },
    });
    await stake('room1', p.id, 'fan', 0, 200);
    await rejects(() => stake('room1', p.id, 'fan', 1, 10), 409);
    await rejects(() => stake('room1', p.id, 'fan', 0, 0), 400);
    await rejects(() => stake('room1', p.id, 'badadib', 0, 10), 403);
    await rejects(() => stake('room1', p.id, 'x', 3, 10), 400);
    expect(checker.callsTo('POST /points/internal/spend')).toHaveLength(2);
    expect(toView(p).options[0]).toEqual({ label: 'Yes', votes: 1, points: 500 });
    expect(toView(p).pot).toBe(500);
  });

  it("too few points: the checker's answer, and no stake", async () => {
    checker.on('POST /points/internal/spend', () => ({ status: 400, body: { message: 'You do not have that many points.', code: 'insufficient' } }));
    const p = prediction();
    const err = await stake('room1', p.id, 'fan', 0, 10_000).catch((e) => e);
    expect(err).toBeInstanceOf(PointsSpendError);
    expect(err).toMatchObject({ status: 400, code: 'insufficient' });
    expect(p.stakes.size).toBe(0);
  });

  it('a stake confirmed after the prediction ended comes back', async () => {
    checker.on('POST /points/internal/spend', () => ({ status: 202, body: { pending: true, spendId: 'sp-late' } }));
    let status = 'sent';
    checker.on('GET /points/internal/spends/:id', () => ({ body: { status } }));
    const p = prediction();
    expect(await stake('room1', p.id, 'fan', 0, 100)).toEqual({ pending: true, spendId: 'sp-late' });
    await cancelPoll('room1', p.id);
    status = 'ok';
    await followSpends();
    expect(p.stakes.size).toBe(0);
    expect(checker.callsTo('POST /points/internal/refund')[0].body).toEqual({
      spendId: 'sp-late', reason: 'The prediction closed before your stake was confirmed.',
    });
  });

  it('a confirmed stake counts once Magi says so', async () => {
    checker.on('POST /points/internal/spend', () => ({ status: 202, body: { pending: true, spendId: 'sp-ok' } }));
    const p = prediction();
    await stake('room1', p.id, 'fan', 1, 100);
    expect(p.stakes.size).toBe(0);
    await followSpends();
    expect(p.stakes.get('fan')).toEqual({ option: 1, amount: 100 });
  });

  it('locks when the window closes, then the host resolves: the checker settles the stakes', async () => {
    vi.useFakeTimers();
    const p = prediction();
    await stake('room1', p.id, 'a', 0, 100);
    await stake('room1', p.id, 'b', 0, 300);
    await stake('room1', p.id, 'c', 1, 400);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(p.status).toBe('locked');
    await rejects(() => stake('room1', p.id, 'd', 0, 10), 409);
    await resolvePrediction('room1', p.id, 0);
    expect(checker.callsTo('POST /points/internal/settle').map((c) => c.body)).toEqual([{ poll: p.id, winner: 0 }]);
    const [saved] = await listRoomPolls('room1');
    expect(saved).toMatchObject({ status: 'resolved', winner: 0, pot: 800 });
    expect(changes).toEqual(expect.arrayContaining(['prediction:locked', 'prediction:resolved']));
  });

  it('a settle the checker cannot take: the prediction stays for the host to try again', async () => {
    const p = prediction();
    await stake('room1', p.id, 'a', 0, 100);
    await endPoll('room1', p.id);
    checker.down = true;
    await rejects(() => resolvePrediction('room1', p.id, 0), 503);
    expect(p.status).toBe('locked');
    expect(p.winner).toBeUndefined();
    checker.down = false;
    await resolvePrediction('room1', p.id, 0);
    expect(p.status).toBe('resolved');
  });

  it('cancelled or lapsed: every stake back through the settle; none to settle without stakes', async () => {
    vi.useFakeTimers();
    const p = prediction();
    await stake('room1', p.id, 'fan', 1, 100);
    await endPoll('room1', p.id);
    expect(p.status).toBe('locked');
    await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000 + 1000);
    expect(p.status).toBe('cancelled');
    expect(checker.callsTo('POST /points/internal/settle').map((c) => c.body)).toEqual([{ poll: p.id, winner: null }]);

    const q = prediction();
    await cancelPoll('room1', q.id);
    expect(q.status).toBe('cancelled');
    expect(checker.callsTo('POST /points/internal/settle')).toHaveLength(1);
    await rejects(() => resolvePrediction('room1', q.id, 0), 404);
  });

  it('resolve checks the kind and the outcome', async () => {
    const p = poll();
    await rejects(() => resolvePrediction('room1', p.id, 0), 400);
    await endPoll('room1', p.id);
    expect(p.status).toBe('closed');
    const q = prediction();
    await rejects(() => resolvePrediction('room1', q.id, 4), 400);
  });

  it('the running predictions go to the checker (its orphaned-stake refund)', async () => {
    const p = prediction();
    createPoll('room2', 'other', { kind: 'poll', question: 'Q?', options: ['a', 'b'], durationSec: 60 }, null);
    expect(await reportPredictions()).toBe(true);
    expect(checker.callsTo('POST /points/internal/polls-live')[0].body).toEqual({ polls: [p.id] });
  });
});

describe('poll votes', () => {
  it("5 points for voting in someone else's poll, sent under its award id", async () => {
    const p = poll();
    vote('room1', p.id, 'Fan', 0);
    await flushOutbox();
    const rows = checker.callsTo('POST /points/internal/earn').flatMap((c) => c.body.rows);
    expect(rows).toEqual([expect.objectContaining({ id: `pollvote:${p.id}:fan`, user: 'fan', kind: 'pollvote', ref: 'room1' })]);
  });

  it('in an unlisted stream nothing that reaches the public points ledger names the room', async () => {
    const room = 'secret-abc1234';
    const p = createPoll(room, 'badadib', { kind: 'poll', question: 'Q?', options: ['a', 'b'], durationSec: 60, visibility: 'unlisted' }, null);
    expect(p.id).toMatch(/^unlisted-[0-9a-f]{16}-[0-9a-f]{8}$/);
    vote(room, p.id, 'fan', 0);
    await flushOutbox();
    const [row] = checker.callsTo('POST /points/internal/earn').flatMap((c) => c.body.rows);
    expect(row).toMatchObject({ id: `pollvote:${p.id}:fan`, kind: 'pollvote', ref: p.id.slice(0, -9) });
    // The checker's pattern for a poll vote id (services/points/awards.js).
    expect(row.id).toMatch(/^pollvote:([a-z0-9][a-z0-9._-]{0,127}):([a-z0-9.-]{3,16})$/);
    await cancelPoll(room, p.id);

    // A stake: the checker records a stand-in, the stake still counts in the room.
    const q = createPoll(room, 'badadib', { kind: 'prediction', question: 'Win?', options: ['Yes', 'No'], durationSec: 120, visibility: 'unlisted' }, null);
    await stake(room, q.id, 'fan', 1, 50);
    const spend = checker.callsTo('POST /points/internal/spend')[0].body;
    expect(spend).toMatchObject({ kind: 'stake', ref: q.id, room: p.id.slice(0, -9) });
    expect(JSON.stringify([row, spend])).not.toContain(room);
    expect(q.stakes.get('fan')).toEqual({ option: 1, amount: 50 });
  });
});

describe('sweepPolls', () => {
  it('ends the poll of a room that is gone', async () => {
    const p = poll();
    sweepPolls(new Set(['other']));
    expect(activePoll('room1')).toBeNull();
    expect(p.status).toBe('closed');
  });

  it('an archive failure is logged, not thrown', async () => {
    setPollStores({ archive: { save: async () => { throw new Error('down'); }, list: async () => [] } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const p = poll();
    await expect(cancelPoll('room1', p.id)).resolves.toBe(p);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
