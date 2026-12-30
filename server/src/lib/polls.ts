import { randomBytes } from 'node:crypto';
import type { Collection } from 'mongodb';
import { getLiveDb } from './mongoDb.js';
import { sendAwards } from './points.js';
import { reportLivePolls, settlePrediction } from './pointsClient.js';
import { LiveEffectError, liveSpend, registerLiveEffect } from './liveSpend.js';
import { isMember } from './memberships.js';
import { publicRoomRef } from './publicRoomRef.js';

/**
 * Polls and predictions in a live stream.
 *
 *   poll        2 to 4 options and a timer. One vote per Hive account.
 *   prediction  two outcomes. Viewers stake channel points (NOT money) while
 *               it is open; the host resolves it and the winners split the
 *               whole pot in proportion to their stake.
 *
 * Points are one balance per account across all streams, kept by the
 * checker. A stake is spent there when it is made (lib/liveSpend.ts: a 3SP
 * burn, or the Mongo balance before the token) and counts once it is paid.
 * A burn takes up to a minute to confirm: until then the stake waits, shown in
 * the pot (`waiting` in the view), and a result the host gives meanwhile is
 * held (`settling`) until every waiting stake is in or has failed.
 * The resolution is the checker's settle: the winners split the pot of the
 * poll's stakes; a cancelled or lapsed prediction gives every stake back, and
 * one a restart lost comes back on the checker's orphaned-stake sweep.
 *
 * One poll or prediction runs per room at a time. Live state is in memory;
 * finished results are archived (TTL one year) so they can be shown with the
 * stream's VOD later (GET /rooms/:name/polls).
 */

export type PollKind = 'poll' | 'prediction';
/** open: taking votes or stakes. locked: a prediction past its window, waiting
 *  for the host. closed: a poll that ended. resolved/cancelled: a prediction's end. */
export type PollStatus = 'open' | 'locked' | 'closed' | 'resolved' | 'cancelled';

export const POLL_MIN_SEC = 15;
export const POLL_MAX_SEC = 600;
export const PREDICTION_MAX_SEC = 1800;
export const QUESTION_MAX = 140;
export const OPTION_MAX = 60;
/** A prediction nobody resolved is cancelled (refunded by doing nothing) after this. */
const UNRESOLVED_MS = 3 * 60 * 60 * 1000;
/** A stake not paid after this long shows in the pot as waiting. A refusal (too
 *  few points, a signature missing) comes sooner and never shows. */
export const WAITING_SHOWN_MS = 1500;
/** A given result waits this long for unconfirmed stakes, then pays out
 *  without them (one confirmed later comes back). */
export const SETTLE_WAIT_MS = 5 * 60 * 1000;
/** The checker could not pay a held result: try again after this. */
export const SETTLE_RETRY_MS = 15_000;
const ARCHIVE_TTL_MS = 365 * 24 * 60 * 60 * 1000;
/** How many polls one room may run; a stream is a few hours, this is plenty. */
const MAX_PER_ROOM = 60;

/** A stake whose points are not confirmed yet. */
interface WaitingStake { user: string; option: number; amount: number; shown: boolean; counted: boolean }

export interface Poll {
  id: string;
  room: string;
  /** What records anyone can read call the room: its name, or for an unlisted
   *  room a stand-in (lib/publicRoomRef.ts). The id starts with it. */
  publicRoom?: string;
  /** The channel: the host's account. Points are per channel. */
  host: string;
  kind: PollKind;
  question: string;
  options: string[];
  createdAt: number;
  endsAt: number;
  status: PollStatus;
  /** Seconds into the stream when it started, for the VOD replay. */
  offset: number | null;
  votes: Map<string, number>;
  stakes: Map<string, { option: number; amount: number }>;
  /** Stakes being paid, by a key of our own. One leaves only when the checker
   *  heard about it too: its settle pays the stakes it knows as completed. */
  waiting: Map<string, WaitingStake>;
  /** The host's result, held until `waiting` is empty or `settleBy`. */
  settling?: number;
  settleBy?: number;
  /** The checker is paying out now. */
  paying?: boolean;
  /** Only members of the channel (lib/memberships.ts) may vote or stake. */
  membersOnly?: boolean;
  winner?: number;
  endedAt?: number;
}

export interface PollOptionView {
  label: string;
  /** Votes (poll) or how many staked on it (prediction). */
  votes: number;
  /** Points staked on it (prediction only). */
  points?: number;
}

export interface PollView {
  id: string;
  room: string;
  host: string;
  kind: PollKind;
  question: string;
  options: PollOptionView[];
  total: number;
  /** Total points in the pot, the waiting ones too (prediction only). */
  pot?: number;
  /** Points in the pot that are not confirmed yet. */
  waiting?: number;
  /** The outcome the host gave; paid out once the waiting stakes are in. */
  settling?: number;
  status: PollStatus;
  createdAt: number;
  endsAt: number;
  endedAt?: number;
  offset: number | null;
  winner?: number;
  /** Only the channel's members may take part. */
  membersOnly?: boolean;
}

export function toView(p: Poll): PollView {
  const options: PollOptionView[] = p.options.map((label) => ({ label, votes: 0, ...(p.kind === 'prediction' ? { points: 0 } : {}) }));
  const stakers = new Set<string>();
  let waiting = 0;
  if (p.kind === 'poll') {
    for (const o of p.votes.values()) if (options[o]) options[o].votes += 1;
  } else {
    const add = (user: string, s: { option: number; amount: number }) => {
      const o = options[s.option];
      if (!o) return;
      if (!stakers.has(user)) o.votes += 1;
      stakers.add(user);
      o.points = (o.points ?? 0) + s.amount;
    };
    for (const [user, s] of p.stakes) add(user, s);
    for (const w of p.waiting.values()) {
      if (!w.shown || w.counted) continue;
      add(w.user, w);
      waiting += w.amount;
    }
  }
  const total = p.kind === 'poll' ? p.votes.size : stakers.size;
  return {
    id: p.id,
    room: p.room,
    host: p.host,
    kind: p.kind,
    question: p.question,
    options,
    total,
    ...(p.kind === 'prediction' ? { pot: options.reduce((s, o) => s + (o.points ?? 0), 0) } : {}),
    ...(waiting > 0 ? { waiting } : {}),
    ...(p.settling !== undefined ? { settling: p.settling } : {}),
    status: p.status,
    createdAt: p.createdAt,
    endsAt: p.endsAt,
    ...(p.endedAt ? { endedAt: p.endedAt } : {}),
    offset: p.offset,
    ...(p.winner !== undefined ? { winner: p.winner } : {}),
    ...(p.membersOnly ? { membersOnly: true } : {}),
  };
}

// ── stores ────────────────────────────────────────────────────────────────

export interface PollArchive {
  save(view: PollView): Promise<void>;
  list(room: string): Promise<PollView[]>;
}

interface ArchiveDoc extends PollView { expiresAt: Date }

let archiveCol: Collection<ArchiveDoc> | null = null;

async function archiveCollection(): Promise<Collection<ArchiveDoc> | null> {
  if (archiveCol) return archiveCol;
  const db = await getLiveDb();
  if (!db) return null;
  const c = db.collection<ArchiveDoc>('stream-polls');
  await c.createIndex({ id: 1 }, { unique: true }).catch(() => undefined);
  await c.createIndex({ room: 1, createdAt: 1 }).catch(() => undefined);
  await c.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch(() => undefined);
  archiveCol = c;
  return c;
}

export function memoryPollArchive(): PollArchive & { docs: PollView[] } {
  const docs: PollView[] = [];
  return {
    docs,
    async save(view) {
      const i = docs.findIndex((d) => d.id === view.id);
      if (i >= 0) docs[i] = view; else docs.push(view);
    },
    async list(room) { return docs.filter((d) => d.room === room).sort((a, b) => a.createdAt - b.createdAt); },
  };
}

const mongoArchive: PollArchive = {
  async save(view) {
    const c = await archiveCollection();
    if (!c) return fallbackArchive.save(view);
    await c.updateOne({ id: view.id }, { $set: { ...view, expiresAt: new Date(Date.now() + ARCHIVE_TTL_MS) } }, { upsert: true });
  },
  async list(room) {
    const c = await archiveCollection();
    if (!c) return fallbackArchive.list(room);
    return c.find({ room }, { projection: { _id: 0, expiresAt: 0 } }).sort({ createdAt: 1 }).limit(MAX_PER_ROOM).toArray() as Promise<PollView[]>;
  },
};

const fallbackArchive = memoryPollArchive();

let archive: PollArchive = mongoArchive;

/** Tests swap the stores. */
export function setPollStores(next: { archive?: PollArchive }): void {
  if (next.archive) archive = next.archive;
}


// ── live state ────────────────────────────────────────────────────────────

const active = new Map<string, Poll>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const settleTimers = new Map<string, ReturnType<typeof setTimeout>>();
const perRoomCount = new Map<string, number>();
let onChange: (p: Poll) => void = () => {};

/** Who to tell when a poll changes (the routes broadcast it to the room). */
export function onPollChange(fn: (p: Poll) => void): void {
  onChange = fn;
}

export class PollError extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message); }
}

export function activePoll(room: string): Poll | null {
  return active.get(room) ?? null;
}

function clearTimer(room: string) {
  const t = timers.get(room);
  if (t) clearTimeout(t);
  timers.delete(room);
}

function arm(p: Poll) {
  clearTimer(p.room);
  // A locked prediction waits for the host, but not forever.
  const due = p.status === 'open' ? p.endsAt : p.endsAt + UNRESOLVED_MS;
  const t = setTimeout(() => { void expire(p.room, p.id); }, Math.max(0, due - Date.now()));
  t.unref?.();
  timers.set(p.room, t);
}

function clearSettleTimer(id: string) {
  const t = settleTimers.get(id);
  if (t) clearTimeout(t);
  settleTimers.delete(id);
}

async function expire(room: string, id: string): Promise<void> {
  const p = active.get(room);
  if (!p || p.id !== id || p.paying) return;
  if (p.status === 'open') {
    if (p.kind === 'poll') await finish(p, 'closed');
    else { p.status = 'locked'; arm(p); onChange(p); }
  } else if (p.status === 'locked') {
    await finish(p, 'cancelled');
  }
}

async function finish(p: Poll, status: PollStatus): Promise<void> {
  clearTimer(p.room);
  clearSettleTimer(p.id);
  // Whatever still waits is not part of the result: it comes back when it confirms.
  p.waiting.clear();
  delete p.settling;
  p.status = status;
  p.endedAt = Date.now();
  if (active.get(p.room) === p) active.delete(p.room);
  onChange(p);
  // Stakes were spent when made: a cancelled prediction gives them back.
  if (p.kind === 'prediction' && status === 'cancelled' && p.stakes.size > 0) {
    await settlePrediction(p.id, null).catch((err) => console.warn('[Polls] stake refund failed:', err instanceof Error ? err.message : err));
  }
  try { await archive.save(toView(p)); }
  catch (err) { console.warn('[Polls] archive failed:', err instanceof Error ? err.message : err); }
}

function cleanText(v: unknown, max: number): string {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

export interface CreatePollInput {
  kind: PollKind;
  question: string;
  options: string[];
  durationSec: number;
  /** Members of the channel only (the route checks the channel offers that perk). */
  membersOnly?: boolean;
  /** The room's visibility: an unlisted room is not named in the poll's id,
   *  which reaches the public points ledger (votes, stakes, payouts). */
  visibility?: unknown;
}

export function createPoll(room: string, host: string, input: CreatePollInput, offset: number | null): Poll {
  if (active.has(room)) throw new PollError(409, 'A poll or prediction is already running. End it first.');
  if ((perRoomCount.get(room) ?? 0) >= MAX_PER_ROOM) throw new PollError(429, 'This stream has run as many polls as it can.');
  const kind: PollKind = input.kind === 'prediction' ? 'prediction' : 'poll';
  const question = cleanText(input.question, QUESTION_MAX);
  if (!question) throw new PollError(400, 'Ask a question.');
  const options = (Array.isArray(input.options) ? input.options : []).map((o) => cleanText(o, OPTION_MAX)).filter(Boolean);
  if (kind === 'poll' && (options.length < 2 || options.length > 4)) throw new PollError(400, 'A poll needs 2 to 4 options.');
  if (kind === 'prediction' && options.length !== 2) throw new PollError(400, 'A prediction needs exactly two outcomes.');
  if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) throw new PollError(400, 'The options must differ.');
  const max = kind === 'poll' ? POLL_MAX_SEC : PREDICTION_MAX_SEC;
  const sec = Math.round(Number(input.durationSec));
  if (!Number.isFinite(sec) || sec < POLL_MIN_SEC || sec > max) throw new PollError(400, `The timer runs from ${POLL_MIN_SEC} to ${max} seconds.`);

  const now = Date.now();
  const publicRoom = publicRoomRef(room, input.visibility);
  const p: Poll = {
    id: `${publicRoom}-${randomBytes(4).toString('hex')}`,
    room, publicRoom, host, kind, question, options,
    createdAt: now,
    endsAt: now + sec * 1000,
    status: 'open',
    offset,
    votes: new Map(),
    stakes: new Map(),
    waiting: new Map(),
    ...(input.membersOnly ? { membersOnly: true } : {}),
  };
  active.set(room, p);
  perRoomCount.set(room, (perRoomCount.get(room) ?? 0) + 1);
  arm(p);
  onChange(p);
  return p;
}

function current(room: string, id: string): Poll {
  const p = active.get(room);
  if (!p || p.id !== id) throw new PollError(404, 'That poll is over.');
  return p;
}

function takingPart(p: Poll): void {
  if (p.status !== 'open' || p.paying || Date.now() >= p.endsAt) throw new PollError(409, 'Voting has closed.');
}

/** A members-only poll: throws 403 (code members_only) for anyone not a member of the channel. */
export async function assertMayTakePart(room: string, id: string, user: string): Promise<void> {
  const p = current(room, id);
  if (!p.membersOnly || user.toLowerCase() === p.host.toLowerCase()) return;
  if (await isMember(p.host, user).catch(() => false)) return;
  throw new PollError(403, 'Only members of this channel can take part in this poll.', 'members_only');
}

export function vote(room: string, id: string, user: string, option: number): Poll {
  const p = current(room, id);
  if (p.kind !== 'poll') throw new PollError(400, 'This is a prediction: stake points instead.');
  takingPart(p);
  if (!Number.isInteger(option) || option < 0 || option >= p.options.length) throw new PollError(400, 'No such option.');
  if (p.votes.has(user)) throw new PollError(409, 'You already voted.');
  p.votes.set(user, option);
  onChange(p);
  // 5 points for voting in someone else's poll (at most 5 a day).
  if (user.toLowerCase() !== p.host.toLowerCase()) {
    void sendAwards([{ id: `pollvote:${p.id}:${user.toLowerCase()}`, user, kind: 'pollvote', ref: p.publicRoom ?? p.room }]).catch(() => undefined);
  }
  return p;
}

export async function stake(
  room: string, id: string, user: string, option: number, amount: number, opts: { burnTx?: string } = {},
): Promise<{ poll: Poll; balance: number | null } | { pending: true; spendId: string }> {
  const p = current(room, id);
  if (p.kind !== 'prediction') throw new PollError(400, 'This is a poll: vote instead.');
  takingPart(p);
  if (user === p.host) throw new PollError(403, 'The host cannot take part in their own prediction.');
  if (!Number.isInteger(option) || option < 0 || option >= p.options.length) throw new PollError(400, 'No such outcome.');
  const amt = Math.floor(Number(amount));
  if (!Number.isFinite(amt) || amt < 1) throw new PollError(400, 'Stake at least 1 point.');
  assertSameSide(p, user, option);
  await assertMayTakePart(room, id, user);
  // Again: it may have closed, or the other outcome been picked, meanwhile.
  takingPart(p);
  assertSameSide(p, user, option);
  // Spent on the checker first; the stake counts once that is paid (now, or
  // once Magi confirms the burn). An effect that cannot happen any more (the
  // window closed meanwhile) gives the points back. The checker only records
  // the room (a stand-in for an unlisted one); the effect keeps the real one.
  const key = randomBytes(8).toString('hex');
  const entry: WaitingStake = { user, option, amount: amt, shown: false, counted: false };
  p.waiting.set(key, entry);
  const show = setTimeout(() => {
    if (p.waiting.get(key) !== entry || entry.counted) return;
    entry.shown = true;
    onChange(p);
  }, WAITING_SHOWN_MS);
  show.unref?.();
  let pending = false;
  try {
    const res = await liveSpend(
      {
        user, amount: amt, kind: 'stake', ref: id, room: p.publicRoom ?? room, purpose: { poll: id, option },
        ...(opts.burnTx ? { burnTx: opts.burnTx } : {}),
      },
      'stake',
      { room, poll: id, option, madeAt: Date.now(), key },
    );
    pending = res.state === 'pending';
    if (res.state === 'pending') return { pending: true, spendId: res.spendId };
    return { poll: p, balance: res.balance };
  } finally {
    if (!pending) {
      clearTimeout(show);
      stakeOver(p, key);
    }
  }
}

/** One outcome per viewer, a stake still waiting included. */
function assertSameSide(p: Poll, user: string, option: number): void {
  const picked = p.stakes.get(user) ?? [...p.waiting.values()].find((w) => w.user === user);
  if (picked && picked.option !== option) throw new PollError(409, 'You already picked the other outcome.');
}

registerLiveEffect('stake', async (s, spend) => countStake(
  String(s.room), String(s.poll), spend.user, Number(s.option), spend.amount, Number(s.madeAt), String(s.key ?? ''),
), (s) => {
  const p = active.get(String(s.room));
  if (p && p.id === String(s.poll)) stakeOver(p, String(s.key ?? ''));
});

/** A stake waits no longer: counted (and the checker told), refused or failed. */
function stakeOver(p: Poll, key: string): void {
  const entry = p.waiting.get(key);
  if (!entry) return;
  p.waiting.delete(key);
  if (active.get(p.room) !== p) return;
  // Shown and never counted: the pot goes down again.
  if (entry.shown && !entry.counted) onChange(p);
  void trySettle(p);
}

/** A paid stake: count it while its prediction still takes it (made before
 *  the window closed, not resolved yet). A throw gives the points back. */
function countStake(room: string, id: string, user: string, option: number, amount: number, madeAt: number, key: string): { poll: string; option: number } {
  const p = active.get(room);
  if (!p || p.id !== id || p.paying || (p.status !== 'open' && p.status !== 'locked') || madeAt >= p.endsAt) {
    throw new LiveEffectError('The prediction closed before your stake was confirmed.');
  }
  const prev = p.stakes.get(user);
  if (prev && prev.option !== option) throw new LiveEffectError('You already picked the other outcome.');
  p.stakes.set(user, { option, amount: (prev?.amount ?? 0) + amount });
  const entry = p.waiting.get(key);
  if (entry) entry.counted = true;
  onChange(p);
  return { poll: p.id, option };
}

/** Host: stop a poll early, or close a prediction's window early. */
export async function endPoll(room: string, id: string): Promise<Poll> {
  const p = current(room, id);
  if (p.kind === 'poll') { await finish(p, 'closed'); return p; }
  if (p.status === 'open') { p.status = 'locked'; p.endsAt = Math.min(p.endsAt, Date.now()); arm(p); onChange(p); }
  return p;
}

/** Host: the result. Paid out now, or, while stakes wait to be confirmed, as
 *  soon as they are (the poll then reads `settling`, and takes no more stakes). */
export async function resolvePrediction(room: string, id: string, winner: number): Promise<Poll> {
  const p = current(room, id);
  if (p.kind !== 'prediction') throw new PollError(400, 'Only a prediction is resolved.');
  if (!Number.isInteger(winner) || winner < 0 || winner >= p.options.length) throw new PollError(400, 'No such outcome.');
  if (p.settling === winner) return p;
  if (p.paying || p.settling !== undefined) throw new PollError(409, 'The result is in already. It is paid out once every stake is confirmed.');
  if (p.waiting.size > 0) {
    p.settling = winner;
    p.settleBy = Date.now() + SETTLE_WAIT_MS;
    p.status = 'locked';
    arm(p);
    armSettle(p, SETTLE_WAIT_MS);
    onChange(p);
    return p;
  }
  await payOut(p, winner);
  return p;
}

/** The stakes are spent already: the checker pays the winners from them
 *  (everyone back when nobody backed the winner). */
async function payOut(p: Poll, winner: number): Promise<void> {
  p.paying = true;
  p.winner = winner;
  try {
    if (p.stakes.size > 0) await settlePrediction(p.id, winner);
  } catch {
    delete p.winner;
    p.paying = false;
    throw new PollError(503, 'The points could not be paid out right now. Try again in a minute.');
  }
  await finish(p, 'resolved');
}

function armSettle(p: Poll, ms: number): void {
  clearSettleTimer(p.id);
  const t = setTimeout(() => { void trySettle(p); }, ms);
  t.unref?.();
  settleTimers.set(p.id, t);
}

/** Pay a held result once nothing waits any more, or its time is up. */
async function trySettle(p: Poll): Promise<void> {
  if (p.settling === undefined || p.paying || active.get(p.room) !== p) return;
  if (p.waiting.size > 0 && Date.now() < (p.settleBy ?? 0)) return;
  try { await payOut(p, p.settling); }
  catch (err) {
    console.warn('[Polls] held result not paid yet:', err instanceof Error ? err.message : err);
    armSettle(p, SETTLE_RETRY_MS);
  }
}

/** Tell the checker which predictions run here (every minute): it gives back
 *  the stakes of one that is gone. */
export async function reportPredictions(): Promise<boolean> {
  const polls = [...active.values()].filter((p) => p.kind === 'prediction').map((p) => p.id);
  return reportLivePolls(polls);
}

export async function cancelPoll(room: string, id: string): Promise<Poll> {
  const p = current(room, id);
  if (p.paying) throw new PollError(409, 'The points are being paid out already.');
  await finish(p, p.kind === 'poll' ? 'closed' : 'cancelled');
  return p;
}

/** Finished polls of a room, oldest first (the VOD shows them at their time). */
export function listRoomPolls(room: string): Promise<PollView[]> {
  return archive.list(room);
}

/** Drop state of rooms that no longer exist. An open poll there just ends. */
export function sweepPolls(activeRooms: Set<string>): void {
  for (const [room, p] of active) {
    // A result the host gave is still paid, also when they ended the stream.
    if (p.paying || p.settling !== undefined) continue;
    if (!activeRooms.has(room)) void finish(p, p.kind === 'poll' ? 'closed' : 'cancelled');
  }
  for (const room of perRoomCount.keys()) if (!activeRooms.has(room)) perRoomCount.delete(room);
}

/** Test helper. */
export function resetPolls(): void {
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
  for (const t of settleTimers.values()) clearTimeout(t);
  settleTimers.clear();
  active.clear();
  perRoomCount.clear();
}
