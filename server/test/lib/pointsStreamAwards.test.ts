import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SampleRoom } from '../../src/lib/points.js';
import { resetStreamAwards, streamMinute } from '../../src/lib/pointsStreamAwards.js';
import { flushOutbox } from '../../src/lib/pointsClient.js';
import { fakeChecker, type FakeChecker } from '../helpers/fakeChecker.js';

// The award rows go to the checker (which pays each id once and decides the
// amount): these tests look at what is sent.
let checker: FakeChecker;

beforeEach(() => {
  checker = fakeChecker();
  resetStreamAwards();
});
afterEach(() => { checker.uninstall(); });

const day = Date.UTC(2026, 10, 26, 12);
const MIN = 60_000;

function room(opts: { name?: string; host?: string; guest?: string; viewers?: string[]; guestHere?: boolean; visibility?: string }): SampleRoom {
  const host = opts.host ?? 'alice';
  const meta = {
    mode: 'standalone', host, liveAt: new Date(day - 3600_000).toISOString(),
    ...(opts.guest ? { collabGuest: opts.guest } : {}), ...(opts.visibility ? { visibility: opts.visibility } : {}),
  };
  return {
    name: opts.name ?? `${host}-abc1234`,
    metadata: JSON.stringify(meta),
    participants: [
      { identity: host, tracks: [{}] },
      ...(opts.guest && opts.guestHere !== false ? [{ identity: opts.guest, tracks: [{}] }] : []),
      ...(opts.viewers ?? []).map((identity) => ({ identity })),
    ],
  };
}

async function minutes(n: number, rooms: () => SampleRoom[], from = day) {
  for (let i = 0; i < n; i += 1) {
    const list = rooms();
    await streamMinute(list, from + i * MIN);
  }
  await flushOutbox();
}
const rows = (kind: string) => checker.callsTo('POST /points/internal/earn').flatMap((c) => c.body.rows as Array<{ id: string; user: string; kind: string; ref?: string }>)
  .filter((r) => r.kind === kind);
/** The awards sent of a kind, once per id: `user[:ref]`. */
const paid = (kind: string) => [...new Map(rows(kind).map((r) => [r.id, `${r.user}${r.ref ? `:${r.ref}` : ''}`])).values()];

describe('collab', () => {
  it('both hosts after 10 minutes together, once per pair per day', async () => {
    await minutes(9, () => [room({ guest: 'bob' })]);
    expect(paid('collab')).toEqual([]);
    await minutes(5, () => [room({ guest: 'bob' })], day + 9 * MIN);
    expect(paid('collab')).toEqual(['alice:bob', 'bob:alice']);
    expect(rows('collab').map((r) => r.id)).toEqual(['collab:2026-11-26:alice+bob:alice', 'collab:2026-11-26:alice+bob:bob']);
    // A second collab of the pair that day, in another stream: the same ids
    // (the checker pays an id once).
    await minutes(12, () => [room({ name: 'bob-zzz9999', host: 'bob', guest: 'alice' })], day + 3600_000);
    expect(paid('collab')).toHaveLength(2);
  });

  it('a guest who is not there does not count', async () => {
    await minutes(12, () => [room({ guest: 'bob', guestHere: false })]);
    expect(paid('collab')).toEqual([]);
  });
});

describe('watch party', () => {
  const five = ['v1fan', 'v2fan', 'v3fan', 'v4fan', 'v5fan'];

  it('200 to the host when 5 signed-in viewers stayed 30 minutes', async () => {
    await minutes(29, () => [room({ viewers: five })]);
    expect(paid('party')).toEqual([]);
    await minutes(3, () => [room({ viewers: five })], day + 29 * MIN);
    expect(paid('party')).toEqual(['alice:alice-abc1234']);
    expect(rows('party')[0].id).toBe('party:alice-abc1234:2026-11-26');
  });

  it('an unlisted stream is not named: the id and ref (public in the points history) carry a stand-in', async () => {
    await minutes(31, () => [room({ viewers: five, visibility: 'unlisted' })]);
    const [row] = rows('party');
    expect(row.ref).toMatch(/^unlisted-[0-9a-f]{16}$/);
    expect(row.id).toBe(`party:${row.ref}:2026-11-26`);
    expect(JSON.stringify(rows('party'))).not.toContain('alice-abc1234');
    // The checker's pattern for a party id (services/points/awards.js) still matches.
    expect(row.id).toMatch(/^party:([a-z0-9][a-z0-9._-]{0,127}):(\d{4}-\d{2}-\d{2})$/);
    // The same room gives the same stand-in (once per room and day), another room another.
    resetStreamAwards();
    await minutes(31, () => [room({ viewers: five, visibility: 'unlisted' }), room({ name: 'alice-zzz9999', viewers: five, visibility: 'unlisted' })], day + 3600_000);
    const refs = [...new Set(rows('party').map((r) => r.ref))];
    expect(refs).toHaveLength(2);
    expect(refs[0]).toBe(row.ref);
  });

  it('guests and 4 viewers are not a party', async () => {
    await minutes(31, () => [room({ viewers: [...five.slice(0, 4), 'guest-abc', 'guest-def'] })]);
    expect(paid('party')).toEqual([]);
  });
});

describe('peak10', () => {
  it('200 once ever for 10 signed-in viewers at once, not counting the host', async () => {
    const nine = Array.from({ length: 9 }, (_, i) => `fan${i}aa`);
    await minutes(2, () => [room({ viewers: [...nine, 'alice~watch', 'guest-x1', 'obs-ingress'] })]);
    expect(paid('peak10')).toEqual([]);
    await minutes(2, () => [room({ viewers: [...nine, 'fan9aa'] })], day + 2 * MIN);
    expect(paid('peak10')).toEqual(['alice']);
    resetStreamAwards();
    await minutes(1, () => [room({ name: 'alice-new0000', viewers: [...nine, 'fan9aa'] })], day + 30 * 24 * 3600_000);
    expect(paid('peak10')).toHaveLength(1);
  });
});

describe('first stream', () => {
  it('sent once when the host goes on air (the checker checks POINTS_FIRSTS_SINCE)', async () => {
    await minutes(3, () => [room({})]);
    expect(rows('first')).toEqual([{ id: 'first:alice:stream', user: 'alice', kind: 'first', at: day }]);
  });
});

describe('a checker that is down', () => {
  it('the awards wait in the outbox and go out later with the same ids', async () => {
    checker.down = true;
    await minutes(3, () => [room({})]);
    expect([...checker.outbox.rows.keys()]).toEqual(['first:alice:stream']);
  });
});
