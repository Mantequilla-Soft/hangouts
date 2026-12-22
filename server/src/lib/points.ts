import { ParticipantInfo_Kind } from '@livekit/protocol';
import { flushOutbox, queueEarn, type EarnRow } from './pointsClient.js';

/**
 * Channel points, the live side. The points themselves (balances, the ledger,
 * the 3SP token, awards, the shop) are the checker's (its services/points):
 * this file counts what happens in live rooms and sends it there as earn rows
 * (lib/pointsClient.ts, POST /points/internal/earn). ONE balance per Hive
 * account across every stream. Not money.
 *
 * Counted here (the server counts it, clients never claim points):
 *   watching    10 a minute, everyone signed in and connected to a live stream
 *               (WebRTC or HLS), once per account however many tabs
 *   chat        1 per word, at most 20 a message and 50 a minute
 *   streaming   100 a minute while live with at least one viewer
 *   raid        500 to the raider, battle 500 to both hosts when it runs its
 *               full time; once an hour for the same two streamers
 *   boosting    100 plus 100 per HBD of value, at most 2,000 a boost
 * The checker applies the daily caps (POINTS_WATCH_PER_DAY,
 * POINTS_STREAM_PER_DAY, counted on the base points) and double points.
 * Spending (points boosts, predictions, the live shop) is lib/liveSpend.ts.
 */

export const WATCH_POINTS_PER_MIN = 10;
export const STREAM_POINTS_PER_MIN = 100;
export const CHAT_POINTS_PER_MESSAGE_MAX = 20;
export const CHAT_POINTS_PER_MIN_MAX = 50;
export const RAID_POINTS = 500;
export const BATTLE_POINTS = 500;
/** One raid or battle reward per pair of streamers in this window. */
export const PAIR_REWARD_GAP_MS = 60 * 60 * 1000;
export const BOOST_POINTS_BASE = 100;
export const BOOST_POINTS_PER_HBD = 100;
export const BOOST_POINTS_MAX = 2000;
/** A points boost costs at least this (a bit over 4 hours of watching). */
export const POINTS_BOOST_MIN = Math.max(1, Number(process.env.POINTS_BOOST_MIN ?? 2500) || 2500);
export const POINTS_BOOST_MAX = 1_000_000;
/** What a points boost is worth in HBD for the alert's size and how long it
 *  stays, and for the host's "minimum to show": 10,000 points like 1 HBD. */
export const POINTS_PER_HBD = 10_000;

const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;

/** A Hive account name, or null for guests, the OBS ingress and the rest. */
export function pointsAccount(identity: string | null | undefined): string | null {
  // The host's second device watches as `<host>~watch`: the same person.
  const id = (identity ?? '').toLowerCase().replace(/~watch$/, '');
  // Guests (`guest-<id>`) and the OBS ingress/battle links (`obs-...`) would
  // pass for Hive names.
  if (id.startsWith('guest-') || id.startsWith('obs-')) return null;
  return ACCOUNT_RE.test(id) ? id : null;
}

/** Points for a boost worth `hbd`. */
export function boostReward(hbd: number): number {
  if (!Number.isFinite(hbd) || hbd <= 0) return 0;
  return Math.min(BOOST_POINTS_MAX, Math.round(BOOST_POINTS_BASE + BOOST_POINTS_PER_HBD * hbd));
}

/** Words in a chat line, as points (before the per-minute cap). */
export function chatWords(text: string): number {
  const words = text.trim().split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  return Math.min(CHAT_POINTS_PER_MESSAGE_MAX, words);
}

// ── awards ────────────────────────────────────────────────────────────────

/** A one-off award (lib/pointsStreamAwards.ts, raids, clips, poll votes,
 *  scheduled starts): its id pays ONCE on the checker, which decides the
 *  amount and the limits from the kind (its services/points/awards.js). */
export interface AwardInput { id: string; user: string; kind: string; ref?: string; units?: number }

export const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

/** Send awards now (through the outbox: a checker that is down gets them later). */
export async function sendAwards(awards: AwardInput[], now = Date.now()): Promise<void> {
  const rows: EarnRow[] = [];
  for (const a of awards) {
    const user = pointsAccount(a.user);
    if (user && a.id) rows.push({ ...a, user, at: now });
  }
  await queueEarn(rows);
}

/** A scheduled event pays its host when it starts within this of its time... */
export const PREMHELD_WINDOW_MS = 15 * 60 * 1000;
/** ...and was scheduled at least this far ahead (not "schedule now, start now"). */
export const PREMHELD_LEAD_MS = 60 * 60 * 1000;

/** The host started a scheduled event (POST /events/:id/start): `premheld`
 *  when on time. True when the award was sent (the checker still decides). */
export async function awardScheduledStart(
  ev: { id: string; hostUsername: string; scheduledAt: string; createdAt: string }, now = Date.now(),
): Promise<boolean> {
  const at = Date.parse(ev.scheduledAt);
  const created = Date.parse(ev.createdAt);
  if (!Number.isFinite(at) || !Number.isFinite(created)) return false;
  if (Math.abs(now - at) > PREMHELD_WINDOW_MS || at - created < PREMHELD_LEAD_MS) return false;
  await sendAwards([{ id: `premheld:${ev.id}`, user: ev.hostUsername, kind: 'premheld' }], now);
  return true;
}

// ── earning ───────────────────────────────────────────────────────────────

const chatMinute = new Map<string, { minute: number; earned: number }>();
const lastPairReward = new Map<string, number>();

/** A chat line from a signed-in account: 1 point a word, capped. */
export function earnForChat(identity: string, text: string, now = Date.now()): number {
  const user = pointsAccount(identity);
  if (!user) return 0;
  const minute = Math.floor(now / 60_000);
  const seen = chatMinute.get(user);
  const earned = seen && seen.minute === minute ? seen.earned : 0;
  const pts = Math.min(chatWords(text), CHAT_POINTS_PER_MIN_MAX - earned);
  if (pts <= 0) return 0;
  chatMinute.set(user, { minute, earned: earned + pts });
  // No stream on the record: the chain must not show where someone chats.
  earn(user, pts, 'chat', undefined, now);
  return pts;
}

/** A boost worth `hbd` from `sender` to the stream `room`. */
export function earnForBoost(sender: string, hbd: number, room?: string): number {
  const user = pointsAccount(sender);
  const pts = boostReward(hbd);
  if (!user || pts <= 0) return 0;
  earn(user, pts, 'boost', room);
  return pts;
}

function pairKey(kind: string, a: string, b: string): string {
  return `${kind}|${[a, b].sort().join('|')}`;
}

/** Once an hour per pair: two friends raiding each other back and forth earn it once. */
function pairDue(kind: string, a: string, b: string, now: number): boolean {
  const k = pairKey(kind, a, b);
  const last = lastPairReward.get(k);
  if (last !== undefined && now - last < PAIR_REWARD_GAP_MS) return false;
  lastPairReward.set(k, now);
  return true;
}

/** A raid landed: the raider earns RAID_POINTS. */
export function earnForRaid(raider: string, target: string, now = Date.now()): number {
  const a = pointsAccount(raider);
  const b = pointsAccount(target);
  if (!a || !b || a === b || !pairDue('raid', a, b, now)) return 0;
  earn(a, RAID_POINTS, 'raid', b, now);
  return RAID_POINTS;
}

/** A battle ran its full time: both hosts earn BATTLE_POINTS. */
export function earnForBattle(hostA: string, hostB: string, now = Date.now()): number {
  const a = pointsAccount(hostA);
  const b = pointsAccount(hostB);
  if (!a || !b || a === b || !pairDue('battle', a, b, now)) return 0;
  earn(a, BATTLE_POINTS, 'battle', b, now);
  earn(b, BATTLE_POINTS, 'battle', a, now);
  return BATTLE_POINTS;
}

export interface SampleParticipant {
  identity: string;
  kind?: number;
  tracks?: unknown[];
}

export interface SampleRoom { name?: string; metadata?: string; participants: SampleParticipant[] }

/** A live stream as the sampler sees it: who hosts it, whether someone is
 *  sending the picture, and its audience. Null when it is not a live stream. */
export function liveStreamOf(room: SampleRoom): {
  host: string | null; guest: string | null; guestHere: boolean; onAir: boolean;
  /** Everyone watching (guests too), and the signed-in accounts among them. */
  audience: number; viewers: string[];
  /** The room's visibility ('unlisted': not named in public records). */
  visibility?: string;
} | null {
  let meta: { mode?: string; host?: string; liveAt?: string; collabGuest?: string; visibility?: string } = {};
  try { meta = JSON.parse(room.metadata || '{}'); } catch { /* not a stream */ }
  // Live streams only (the standalone studio, gone live at least once).
  if (meta.mode !== 'standalone' || !meta.liveAt) return null;
  const host = pointsAccount(meta.host);
  const guest = pointsAccount(meta.collabGuest);
  const standard = room.participants.filter((p) => p.kind === undefined || p.kind === ParticipantInfo_Kind.STANDARD);
  // Someone is sending the picture: the host's studio, or its OBS ingress.
  const onAir = room.participants.some((p) => (
    (p.identity.startsWith('obs-') || pointsAccount(p.identity) === host) && (p.tracks?.length ?? 1) > 0
  ));
  let audience = 0;
  const viewers = new Set<string>();
  for (const p of standard) {
    if (p.identity.startsWith('obs-')) continue;
    const user = pointsAccount(p.identity);
    if (user && (user === host || user === guest)) continue;
    audience += 1; // guests count as an audience, but earn nothing
    if (user) viewers.add(user);
  }
  const guestHere = !!guest && standard.some((p) => pointsAccount(p.identity) === guest);
  return { host, guest, guestHere, onAir, audience, viewers: [...viewers], ...(meta.visibility ? { visibility: meta.visibility } : {}) };
}

/**
 * One minute's watching and streaming points from what is live now. Pure:
 * `rooms` is every room with its metadata and participants.
 */
export function minuteRewards(rooms: SampleRoom[]): Map<string, { points: number; kind: 'watch' | 'stream' }> {
  const viewers = new Set<string>();
  const streamers = new Set<string>();
  for (const room of rooms) {
    const live = liveStreamOf(room);
    if (!live) continue;
    for (const v of live.viewers) viewers.add(v);
    if (live.onAir && live.audience > 0) {
      if (live.host) streamers.add(live.host);
      if (live.guest && live.guestHere) streamers.add(live.guest);
    }
  }
  const out = new Map<string, { points: number; kind: 'watch' | 'stream' }>();
  for (const v of viewers) out.set(v, { points: WATCH_POINTS_PER_MIN, kind: 'watch' });
  // A streamer watching someone else in another tab still earns as a streamer.
  for (const s of streamers) out.set(s, { points: STREAM_POINTS_PER_MIN, kind: 'stream' });
  return out;
}

/** One minute of watching or streaming for each account (`units`: the
 *  minutes, for the checker's daily cap and its live-watching quest). */
export function earnMinute(rewards: Map<string, { points: number; kind: 'watch' | 'stream' }>, now = Date.now()): void {
  for (const [user, r] of rewards) earn(user, r.points, r.kind, undefined, now, 1);
}

async function sampleMinute(): Promise<void> {
  // Loaded here, not at the top: the stores above must load without LiveKit.
  const { roomService } = await import('./livekit.js');
  let rooms;
  try { rooms = await roomService.listRooms(); } catch { return; }
  const withPeople = [];
  for (const room of rooms) {
    if (!room.metadata?.includes('"standalone"')) continue;
    try {
      withPeople.push({ name: room.name, metadata: room.metadata, participants: await roomService.listParticipants(room.name) });
    } catch { /* skip this room this minute */ }
  }
  // No stream on the record for watching either (viewing history stays
  // private). The checker caps the day; the minutes also count for the
  // live-watching quest there, past the cap too.
  const now = Date.now();
  earnMinute(minuteRewards(withPeople), now);
  // Awards that need the whole stream: a collab, a watch party, a first
  // stream, 10 viewers (lib/pointsStreamAwards.ts).
  try {
    const { streamMinute } = await import('./pointsStreamAwards.js');
    await streamMinute(withPeople, now);
  } catch { /* points never break a stream */ }
}

// ── the batch ─────────────────────────────────────────────────────────────

// Earnings wait here and go out with the next batch (POINTS_BATCH_MIN): one
// row per account, kind and ref, then into the outbox (lib/pointsClient.ts),
// which keeps them until the checker answered. A crash loses at most the
// batch not cut yet, never one in the outbox.
interface Pending { user: string; kind: LiveKind; ref?: string; amount: number; units: number; at: number }
type LiveKind = 'watch' | 'stream' | 'chat' | 'boost' | 'raid' | 'battle';
const pending = new Map<string, Pending>();

function earn(user: string, amount: number, kind: LiveKind, ref?: string, at = Date.now(), units = 0): void {
  if (amount <= 0) return;
  // Never across a UTC midnight: the checker caps each day on its own.
  const k = `${user}|${kind}|${ref ?? ''}|${utcDay(at)}`;
  const cur = pending.get(k);
  if (cur) { cur.amount += amount; cur.units += units; }
  else pending.set(k, { user, kind, ...(ref ? { ref } : {}), amount, units, at });
}

let batchSeq = 0;
/** A batch id: fixed when the batch is cut, so a resend is the same rows. */
const batchId = (now: number) => `${now.toString(36)}${(batchSeq++ % 1296).toString(36).padStart(2, '0')}`;

/** The waiting earnings as earn rows (and none waiting any more). */
export function cutBatch(now = Date.now()): EarnRow[] {
  if (pending.size === 0) return [];
  const batch = batchId(now);
  const rows: EarnRow[] = [...pending.values()].map((e) => ({
    id: `${e.kind}:${batch}:${e.user}:${utcDay(e.at)}${e.ref ? `:${e.ref}` : ''}`,
    user: e.user, kind: e.kind, ...(e.ref ? { ref: e.ref } : {}),
    amount: e.amount, ...(e.units > 0 ? { units: e.units } : {}),
    // The day the checker counts the cap on: when the batch began.
    at: e.at,
  }));
  pending.clear();
  return rows;
}

/** Cut the batch and send it with the rest of the outbox (`send: false` on
 *  shutdown: queued only, sent after the restart). */
export async function flushPoints(now = Date.now(), { send = true }: { send?: boolean } = {}): Promise<void> {
  const rows = cutBatch(now);
  if (rows.length) await queueEarn(rows).catch(() => undefined);
  if (send) await flushOutbox(now).catch(() => 0);
}

export const POINTS_BATCH_MIN = Math.max(1, Number(process.env.POINTS_BATCH_MIN ?? 5) || 5);
let timer: ReturnType<typeof setInterval> | null = null;
let flushTimer: ReturnType<typeof setInterval> | null = null;

/** Count watching and streaming once a minute (POINTS_EARN_ENABLED=false turns
 *  that off), and send a batch every POINTS_BATCH_MIN minutes. */
export function startPointsSampler(intervalMs = 60_000): void {
  if (!flushTimer) {
    flushTimer = setInterval(() => { void flushPoints(); }, POINTS_BATCH_MIN * 60_000);
    flushTimer.unref?.();
  }
  if (timer || process.env.POINTS_EARN_ENABLED === 'false') return;
  timer = setInterval(() => { void sampleMinute(); }, intervalMs);
  timer.unref?.();
}

/** Drop rate-limit memory older than its window (the 10-minute sweep). */
export function sweepPoints(now = Date.now()): void {
  const minute = Math.floor(now / 60_000);
  for (const [u, s] of chatMinute) if (s.minute < minute) chatMinute.delete(u);
  for (const [k, at] of lastPairReward) if (now - at >= PAIR_REWARD_GAP_MS) lastPairReward.delete(k);
}

export function resetPointsEarning(): void {
  pending.clear();
  chatMinute.clear();
  lastPairReward.clear();
}
