import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ParticipantInfo_Kind } from '@livekit/protocol';
import {
  BATTLE_POINTS, BOOST_POINTS_MAX, CHAT_POINTS_PER_MIN_MAX, PAIR_REWARD_GAP_MS, PREMHELD_LEAD_MS, RAID_POINTS,
  STREAM_POINTS_PER_MIN, WATCH_POINTS_PER_MIN, awardScheduledStart, boostReward, chatWords, cutBatch, earnForBattle, earnMinute,
  earnForBoost, earnForChat, earnForRaid, flushPoints, minuteRewards, pointsAccount, resetPointsEarning, sendAwards,
} from '../../src/lib/points.js';
import { fakeChecker, type FakeChecker } from '../helpers/fakeChecker.js';

let checker: FakeChecker;
beforeEach(() => {
  checker = fakeChecker();
  resetPointsEarning();
});
afterEach(() => { checker.uninstall(); });

/** What the waiting batch would send, by `user|kind`. */
function batch(now = Date.now()) {
  const out = new Map<string, { amount?: number; units?: number; ref?: string; id: string }>();
  for (const r of cutBatch(now)) out.set(`${r.user}|${r.kind}${r.ref ? `|${r.ref}` : ''}`, { id: r.id, amount: r.amount, units: r.units, ref: r.ref });
  return out;
}

const live = (extra: Record<string, unknown> = {}) => JSON.stringify({
  mode: 'standalone', host: 'badadib', liveAt: '2026-11-18T10:00:00Z', ...extra,
});
const p = (identity: string, extra: Record<string, unknown> = {}) => ({ identity, kind: ParticipantInfo_Kind.STANDARD, tracks: [], ...extra });
const studio = p('badadib', { tracks: [{}] });

describe('who earns', () => {
  it('only Hive accounts; the host second device is the host', () => {
    expect(pointsAccount('Fan1')).toBe('fan1');
    expect(pointsAccount('badadib~watch')).toBe('badadib');
    expect(pointsAccount('guest-abc123')).toBeNull();
    expect(pointsAccount('obs-ingress-room')).toBeNull();
    expect(pointsAccount(undefined)).toBeNull();
  });
});

describe('a minute of watching and streaming', () => {
  it('viewers earn 10, the host 100 while live with an audience', () => {
    const out = minuteRewards([{ metadata: live(), participants: [studio, p('fan'), p('fan2'), p('guest-x1')] }]);
    expect(out.get('fan')).toEqual({ points: WATCH_POINTS_PER_MIN, kind: 'watch' });
    expect(out.get('fan2')?.points).toBe(WATCH_POINTS_PER_MIN);
    expect(out.get('badadib')).toEqual({ points: STREAM_POINTS_PER_MIN, kind: 'stream' });
    expect(out.has('guest-x1')).toBe(false);
  });

  it('a guest audience is enough for the host; HLS viewers count too', () => {
    const hls = p('fan', { permission: { canSubscribe: false } });
    expect(minuteRewards([{ metadata: live(), participants: [studio, p('guest-a1')] }]).get('badadib')?.points).toBe(STREAM_POINTS_PER_MIN);
    expect(minuteRewards([{ metadata: live(), participants: [studio, hls] }]).get('fan')?.points).toBe(WATCH_POINTS_PER_MIN);
  });

  it('nothing for an empty stream, one that never went live, a hangout, or egress', () => {
    expect(minuteRewards([{ metadata: live(), participants: [studio] }]).size).toBe(0);
    expect(minuteRewards([{ metadata: live({ liveAt: undefined }), participants: [studio, p('fan')] }]).size).toBe(0);
    expect(minuteRewards([{ metadata: JSON.stringify({ host: 'badadib' }), participants: [studio, p('fan')] }]).size).toBe(0);
    const egress = p('EG_abc', { kind: ParticipantInfo_Kind.EGRESS });
    expect(minuteRewards([{ metadata: live(), participants: [studio, egress] }]).size).toBe(0);
  });

  it('the host earns nothing when nobody sends a picture; an OBS ingress counts', () => {
    expect(minuteRewards([{ metadata: live(), participants: [p('fan')] }]).get('badadib')).toBeUndefined();
    const obs = p('obs-ingress-badadib', { kind: ParticipantInfo_Kind.INGRESS, tracks: [{}] });
    expect(minuteRewards([{ metadata: live(), participants: [obs, p('fan')] }]).get('badadib')?.points).toBe(STREAM_POINTS_PER_MIN);
  });

  it('once per account across tabs and streams; a streamer watching elsewhere earns as a streamer', () => {
    const other = { metadata: live({ host: 'fan2' }), participants: [p('fan2', { tracks: [{}] }), p('fan'), p('badadib~watch')] };
    const out = minuteRewards([{ metadata: live(), participants: [studio, p('fan'), p('fan')] }, other]);
    expect(out.get('fan')?.points).toBe(WATCH_POINTS_PER_MIN);
    expect(out.get('badadib')?.points).toBe(STREAM_POINTS_PER_MIN);
    expect(out.get('fan2')?.points).toBe(STREAM_POINTS_PER_MIN);
  });

  it('a collab guest on air earns as a streamer, not as a viewer', () => {
    const out = minuteRewards([{ metadata: live({ collabGuest: 'fan2' }), participants: [studio, p('fan2'), p('fan')] }]);
    expect(out.get('fan2')?.points).toBe(STREAM_POINTS_PER_MIN);
  });
});

describe('chat', () => {
  it('a point a word, at most 20 a message and 50 a minute', async () => {
    expect(chatWords('hello  there, friend')).toBe(3);
    expect(chatWords('🔥 🔥 !!!')).toBe(0);
    expect(chatWords(Array(40).fill('word').join(' '))).toBe(20);
    const t = 1_800_000_000_000;
    expect(earnForChat('fan', Array(30).fill('w').join(' '), t)).toBe(20);
    expect(earnForChat('fan', Array(30).fill('w').join(' '), t + 1000)).toBe(20);
    expect(earnForChat('fan', Array(30).fill('w').join(' '), t + 2000)).toBe(CHAT_POINTS_PER_MIN_MAX - 40);
    expect(earnForChat('fan', 'more words', t + 3000)).toBe(0);
    expect(earnForChat('fan', 'next minute', t + 60_000)).toBe(2);
    expect(earnForChat('guest-x1', 'hi there', t)).toBe(0);
    const b = batch(t + 70_000);
    expect([...b.values()].reduce((n, r) => n + (r.amount ?? 0), 0)).toBe(CHAT_POINTS_PER_MIN_MAX + 2);
    expect([...b.keys()].every((k) => k === 'fan|chat')).toBe(true);
  });
});

describe('boosts, raids and battles', () => {
  it('a boost earns 100 plus 100 per HBD, at most 2,000', () => {
    expect(boostReward(0.5)).toBe(150);
    expect(boostReward(5)).toBe(600);
    expect(boostReward(100)).toBe(BOOST_POINTS_MAX);
    expect(boostReward(0)).toBe(0);
    expect(earnForBoost('fan', 1)).toBe(200);
    expect(earnForBoost('guest-x1', 1)).toBe(0);
  });

  it('a raid pays the raider once an hour for the same pair', async () => {
    const t = 1_800_000_000_000;
    expect(earnForRaid('badadib', 'fan2', t)).toBe(RAID_POINTS);
    expect(earnForRaid('fan2', 'badadib', t + 60_000)).toBe(0);
    expect(earnForRaid('badadib', 'fan2', t + PAIR_REWARD_GAP_MS)).toBe(RAID_POINTS);
    const b = batch(t + PAIR_REWARD_GAP_MS);
    expect(b.get('badadib|raid|fan2')?.amount).toBe(2 * RAID_POINTS);
    expect([...b.keys()].some((k) => k.startsWith('fan2|'))).toBe(false);
  });

  it('a full-time battle pays both hosts, once an hour per pair', async () => {
    const t = 1_800_000_000_000;
    expect(earnForBattle('badadib', 'fan2', t)).toBe(BATTLE_POINTS);
    expect(earnForBattle('fan2', 'badadib', t + 1000)).toBe(0);
    const b = batch(t + 2000);
    expect(b.get('badadib|battle|fan2')?.amount).toBe(BATTLE_POINTS);
    expect(b.get('fan2|battle|badadib')?.amount).toBe(BATTLE_POINTS);
  });
});

describe('the batch', () => {
  it('one row per account, kind and ref, with no stream on chat; ids fixed when the batch is cut', async () => {
    const t = 1_800_000_000_000;
    earnForChat('fan', 'hello there', t);
    earnForChat('fan', 'and again', t + 500);
    earnForRaid('badadib', 'fan2', t);
    const rows = cutBatch(t + 1000);
    expect(rows).toEqual(expect.arrayContaining([
      { id: expect.stringMatching(/^chat:[a-z0-9]+:fan:2027-01-15$/), user: 'fan', kind: 'chat', amount: 4, at: t },
      { id: expect.stringMatching(/^raid:[a-z0-9]+:badadib:2027-01-15:fan2$/), user: 'badadib', kind: 'raid', ref: 'fan2', amount: RAID_POINTS, at: t },
    ]));
    expect(rows).toHaveLength(2);
    expect(cutBatch(t + 2000)).toEqual([]);
  });

  it('watching and streaming: base points and minutes, no stream on the record', () => {
    const t = 1_800_000_000_000;
    const minute = minuteRewards([{ metadata: live(), participants: [studio, p('fan')] }]);
    earnMinute(minute, t);
    earnMinute(minute, t + 60_000);
    const b = batch(t + 120_000);
    expect(b.get('fan|watch')).toMatchObject({ amount: 2 * WATCH_POINTS_PER_MIN, units: 2 });
    expect(b.get('badadib|stream')).toMatchObject({ amount: 2 * STREAM_POINTS_PER_MIN, units: 2 });
    expect(b.get('fan|watch')?.ref).toBeUndefined();
  });

  it('a batch never runs across a UTC midnight: the checker caps each day', () => {
    const midnight = Date.UTC(2027, 0, 16);
    earnForChat('fan', 'late night', midnight - 1000);
    earnForChat('fan', 'early morning', midnight + 1000);
    const rows = cutBatch(midnight + 2000);
    expect(rows.map((r) => r.id.split(':').pop()).sort()).toEqual(['2027-01-15', '2027-01-16']);
  });

  it('flushPoints puts the batch in the outbox and sends it: every row once', async () => {
    earnForBoost('fan', 1, 'room-1');
    await flushPoints();
    const [call] = checker.callsTo('POST /points/internal/earn');
    expect(call.body.rows).toEqual([expect.objectContaining({ user: 'fan', kind: 'boost', ref: 'room-1', amount: 200 })]);
    expect(await checker.outbox.count()).toBe(0);
    await flushPoints();
    expect(checker.callsTo('POST /points/internal/earn')).toHaveLength(1);
  });

  it('on shutdown the batch is only queued (sent after the restart)', async () => {
    earnForChat('fan', 'bye now');
    await flushPoints(Date.now(), { send: false });
    expect(await checker.outbox.count()).toBe(1);
  });
});

describe('awards', () => {
  it('go out under their award id, for Hive accounts only; the checker decides the amount', async () => {
    await sendAwards([
      { id: 'clip:abc123', user: 'Fan', kind: 'clip', ref: 'badadib' },
      { id: 'clip:def456', user: 'guest-x1', kind: 'clip', ref: 'badadib' },
    ], 1_800_000_000_000);
    const rows = checker.callsTo('POST /points/internal/earn').flatMap((c) => c.body.rows);
    expect(rows).toEqual([{ id: 'clip:abc123', user: 'fan', kind: 'clip', ref: 'badadib', at: 1_800_000_000_000 }]);
  });

  it('a scheduled event started on time pays premheld, not one scheduled just now or started late', async () => {
    const at = 1_800_000_000_000;
    const ev = { id: 'evt123456', hostUsername: 'badadib', scheduledAt: new Date(at).toISOString(), createdAt: new Date(at - PREMHELD_LEAD_MS).toISOString() };
    expect(await awardScheduledStart(ev, at + 60_000)).toBe(true);
    expect(await awardScheduledStart({ ...ev, createdAt: new Date(at - 60_000).toISOString() }, at)).toBe(false);
    expect(await awardScheduledStart(ev, at + 20 * 60_000)).toBe(false);
    const rows = checker.callsTo('POST /points/internal/earn').flatMap((c) => c.body.rows);
    expect(rows).toEqual([expect.objectContaining({ id: 'premheld:evt123456', user: 'badadib', kind: 'premheld' })]);
  });
});
