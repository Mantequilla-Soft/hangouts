import { beforeEach, describe, expect, it } from 'vitest';
import { memoryLedgerStore, newRow, setLedgerStore, type LedgerRow } from '../../src/lib/pointsLedger.js';
import { NOTIFY_LIMIT_MAX, QUIET_KINDS, buildNotifications, pointsNotifications } from '../../src/lib/pointsNotify.js';

const DAY = 24 * 60 * 60 * 1000;
// Noon UTC, so +-hours stay on the same UTC day.
const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);
const TODAY = '2026-11-28';
const YESTERDAY = '2026-11-27';

let ledger: ReturnType<typeof memoryLedgerStore>;
beforeEach(() => {
  ledger = memoryLedgerStore();
  setLedgerStore(ledger);
});

const add = (...rows: LedgerRow[]) => ledger.insert(rows);

describe('ledger earned()', () => {
  it('sums positive rows per UTC day and kind, transfers one each, no spends or expire', async () => {
    await add(
      newRow('fan', 10, 'watch', NOW - 3_600_000),
      newRow('fan', 20, 'watch', NOW - 1_800_000),
      newRow('fan', -500, 'spend', NOW - 1_000_000, 'room'),
      newRow('fan', 300, 'expire', NOW - 900_000),
      newRow('fan', 50, 'transfer', NOW - 800_000, 'alice'),
      newRow('fan', 70, 'transfer', NOW - 700_000, 'bob'),
      newRow('fan', -5, 'transfer', NOW - 600_000, 'alice'),
      newRow('fan', 10, 'watch', NOW - DAY),
      newRow('other', 999, 'quest', NOW),
    );
    const g = await ledger.earned('fan', NOW - 30 * DAY, 100);
    expect(g.map((x) => [x.day, x.kind, x.points, x.count])).toEqual([
      [TODAY, 'transfer', 70, 1],
      [TODAY, 'transfer', 50, 1],
      [TODAY, 'watch', 30, 2],
      [YESTERDAY, 'watch', 10, 1],
    ]);
    expect(g[0].ref).toBe('bob');
    expect(g[0].id).toMatch(/-/);
    expect(g[2].id).toBeUndefined();
  });

  it('keeps to `since` and `limit`', async () => {
    await add(newRow('fan', 5, 'finish', NOW - 31 * DAY, 'a/b'), newRow('fan', 5, 'finish', NOW - DAY, 'a/c'), newRow('fan', 5, 'tag', NOW, 'a/d'));
    expect((await ledger.earned('fan', NOW - 30 * DAY, 100)).map((x) => x.kind)).toEqual(['tag', 'finish']);
    expect((await ledger.earned('fan', NOW - 30 * DAY, 1)).map((x) => x.kind)).toEqual(['tag']);
  });
});

describe('buildNotifications', () => {
  it('folds the quiet kinds into one activity item a day and keeps loud ones apart', () => {
    const items = buildNotifications([
      { day: TODAY, kind: 'quest', points: 600, count: 2, at: NOW - 1000 },
      { day: TODAY, kind: 'watch', points: 120, count: 4, at: NOW - 2000 },
      { day: TODAY, kind: 'chat', points: 35, count: 3, at: NOW - 500 },
      { day: TODAY, kind: 'login', points: 1, count: 1, at: NOW - 9000 },
      { day: YESTERDAY, kind: 'listen', points: 40, count: 1, at: NOW - DAY },
      { day: TODAY, kind: 'followers', points: 500, count: 1, at: NOW - 3000, ref: '100' },
      { day: TODAY, kind: 'transfer', points: 50, count: 1, at: NOW - 4000, ref: 'alice', id: 'row-1' },
    ]);
    expect(items).toEqual([
      { id: `activity:${TODAY}`, kind: 'activity', points: 156, count: 8, kinds: { watch: 120, chat: 35, login: 1 }, at: NOW - 500 },
      { id: `quest:${TODAY}`, kind: 'quest', points: 600, count: 2, at: NOW - 1000 },
      { id: `followers:${TODAY}`, kind: 'followers', points: 500, count: 1, ref: '100', at: NOW - 3000 },
      { id: 'row-1', kind: 'transfer', points: 50, count: 1, from: 'alice', at: NOW - 4000 },
      { id: `activity:${YESTERDAY}`, kind: 'activity', points: 40, count: 1, kinds: { listen: 40 }, at: NOW - DAY },
    ]);
  });

  it('gives a transfer no `from` when its ref is not an account (a collected membership)', () => {
    const [i] = buildNotifications([{ day: TODAY, kind: 'transfer', points: 9, count: 1, at: NOW, ref: 'collect:abc', id: 'r' }]);
    expect(i.from).toBeUndefined();
  });

  it('quiet kinds are the trickles, real kind names', () => {
    expect([...QUIET_KINDS].sort()).toEqual(['chat', 'first5', 'listen', 'login', 'stream', 'vodtime', 'watch']);
  });
});

describe('pointsNotifications', () => {
  it('lists the newest items with ISO times and no read state', async () => {
    await add(
      newRow('fan', 10, 'watch', NOW - 5 * 60_000),
      newRow('fan', 4, 'chat', NOW - 4 * 60_000),
      newRow('fan', 100, 'stream', NOW - 3 * 60_000),
      newRow('fan', 300, 'quest', NOW - 2 * 60_000, 'chat50'),
      newRow('fan', -2500, 'spend', NOW - 60_000, 'room'),
      newRow('fan', 25, 'week5', NOW - 20 * 60_000),
    );
    const r = await pointsNotifications('fan', 30, NOW);
    expect(Object.keys(r)).toEqual(['items']);
    expect(r.items).toEqual([
      { id: `quest:${TODAY}`, kind: 'quest', points: 300, count: 1, ref: 'chat50', at: new Date(NOW - 2 * 60_000).toISOString() },
      { id: `activity:${TODAY}`, kind: 'activity', points: 114, count: 3, kinds: { watch: 10, chat: 4, stream: 100 }, at: new Date(NOW - 3 * 60_000).toISOString() },
      { id: `week5:${TODAY}`, kind: 'week5', points: 25, count: 1, at: new Date(NOW - 20 * 60_000).toISOString() },
    ]);
  });

  it('caps the list at `limit` (max 50)', async () => {
    const rows: LedgerRow[] = [];
    for (let i = 0; i < 60; i++) rows.push(newRow('fan', 10 + i, 'transfer', NOW - i * 60_000, `user${String(i).padStart(2, '0')}`));
    await add(...rows);
    const r = await pointsNotifications('fan', 10, NOW);
    expect(r.items).toHaveLength(10);
    expect(r.items[0]).toMatchObject({ kind: 'transfer', from: 'user00', points: 10 });
    expect((await pointsNotifications('fan', 500, NOW)).items).toHaveLength(NOTIFY_LIMIT_MAX);
  });

  it('only the last 30 days', async () => {
    await add(newRow('fan', 300, 'quest', NOW - 31 * DAY, 'old'), newRow('fan', 300, 'quest', NOW - 29 * DAY, 'new'));
    expect((await pointsNotifications('fan', 30, NOW)).items.map((i) => i.ref)).toEqual(['new']);
  });
});
