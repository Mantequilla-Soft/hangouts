import type { Collection } from 'mongodb';
import { getLiveDb } from './mongoDb.js';
import { PointsSpendError, completeSpend, refundSpend, spendPoints, spendState, type SpendInput } from './pointsClient.js';

/**
 * A spend that buys something in a live room (a points boost, a prediction
 * stake): the points are spent on the checker FIRST (POST
 * /points/internal/spend), the room effect plays only once they are, and the
 * points come back (/points/internal/refund) when the effect cannot happen.
 *
 *   paid at once      the effect runs now, then /points/internal/complete
 *                     (the spend shows its result; the checker counts the
 *                     points for the channel's supporters).
 *   pending (202)     the burn waits for Magi: the follower here asks the
 *                     checker (GET /points/spends/:id) every few seconds and
 *                     runs the effect once it is confirmed. The waiting spends
 *                     are kept in `points-live-waiting` (this server's own
 *                     queue), so a restart picks them up again.
 *   effect fails      refund, and the caller hears "... Your points are back."
 *                     with the effect's status.
 *
 *   over              an effect may also ask to hear when a pending spend is
 *                     over, played or not (a prediction holds its payout for it).
 *
 * Effects are registered by kind (lib/boostListener.ts, lib/polls.ts) and get
 * a plain payload, so a waiting spend survives a restart.
 */

export type LiveEffect = (payload: Record<string, unknown>, spend: { spendId: string; user: string; amount: number }) => Promise<unknown>;

/** An effect that cannot happen: `status` is what the caller answers (409 by default). */
export class LiveEffectError extends Error {
  constructor(message: string, public status = 409, public code = 'failed') { super(message); }
}

/** A pending spend is over: its effect played and the checker was told, or it
 *  failed or was given up. */
export type LiveOver = (payload: Record<string, unknown>) => void;

const effects = new Map<string, LiveEffect>();
const overs = new Map<string, LiveOver>();
/** What a paid spend of this kind does in the room. Throw LiveEffectError to refund. */
export function registerLiveEffect(kind: string, fn: LiveEffect, over?: LiveOver): void {
  effects.set(kind, fn);
  if (over) overs.set(kind, over); else overs.delete(kind);
}
function isOver(w: WaitingSpend): void {
  try { overs.get(w.effect)?.(w.payload); }
  catch (err) { console.warn('[LiveSpend] over handler failed:', err instanceof Error ? err.message : err); }
}

export type LiveSpendResult<T> =
  | { state: 'done'; spendId: string; balance: number | null; result: T }
  | { state: 'pending'; spendId: string };

// ── the waiting spends ───────────────────────────────────────────────────

export interface WaitingSpend {
  spendId: string;
  user: string;
  amount: number;
  /** The effect's kind (registerLiveEffect). */
  effect: string;
  payload: Record<string, unknown>;
  since: number;
  createdAt?: Date;
}

export interface WaitingStore {
  add(w: WaitingSpend): Promise<void>;
  all(limit: number): Promise<WaitingSpend[]>;
  remove(spendId: string): Promise<void>;
}

export function memoryWaitingStore(): WaitingStore & { items: Map<string, WaitingSpend> } {
  const items = new Map<string, WaitingSpend>();
  return {
    items,
    async add(w) { items.set(w.spendId, w); },
    async all(limit) { return [...items.values()].slice(0, limit); },
    async remove(id) { items.delete(id); },
  };
}

let waitingCol: Collection<WaitingSpend> | null = null;
async function waitingCollection(): Promise<Collection<WaitingSpend> | null> {
  if (waitingCol) return waitingCol;
  const db = await getLiveDb();
  if (!db) return null;
  const c = db.collection<WaitingSpend>('points-live-waiting');
  await c.createIndex({ spendId: 1 }, { unique: true }).catch(() => undefined);
  // The checker gives a burn up after an hour: nothing waits longer than a day.
  await c.createIndex({ createdAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 }).catch(() => undefined);
  waitingCol = c;
  return c;
}

const memoryFallback = memoryWaitingStore();
const mongoWaiting: WaitingStore = {
  async add(w) {
    const c = await waitingCollection();
    if (!c) return memoryFallback.add(w);
    await c.updateOne({ spendId: w.spendId }, { $set: { ...w, createdAt: new Date() } }, { upsert: true });
  },
  async all(limit) {
    const c = await waitingCollection();
    const mem = await memoryFallback.all(limit);
    if (!c) return mem;
    return [...mem, ...await c.find({}, { projection: { _id: 0 }, sort: { since: 1 }, limit }).toArray()].slice(0, limit);
  },
  async remove(id) {
    await memoryFallback.remove(id);
    const c = await waitingCollection();
    if (c) await c.deleteOne({ spendId: id });
  },
};

let waiting: WaitingStore = mongoWaiting;
/** Tests swap the store (null: Mongo again). */
export function setWaitingStore(next: WaitingStore | null): void { waiting = next ?? mongoWaiting; }

/** Spends of this server still waiting for their effect (GET /points/spends/:id reads 'sent'). */
const waitingIds = new Set<string>();
/** What a finished effect returned, for GET /points/spends/:id (an hour). */
const results = new Map<string, { effect: string; result: unknown; at: number }>();
const RESULT_KEEP_MS = 60 * 60 * 1000;
/** The checker gives a burn up after an hour; a bit longer here. */
const FOLLOW_MAX_MS = 70 * 60 * 1000;
export const FOLLOW_EVERY_MS = 3000;

const reasonOf = (err: unknown) => (err instanceof Error && err.message ? err.message : 'It could not happen.');

/** Run the effect of a paid spend, or refund it. Throws the refund's error. */
async function finish(spendId: string, user: string, amount: number, effect: string, payload: Record<string, unknown>): Promise<unknown> {
  const fn = effects.get(effect);
  let result: unknown;
  try {
    if (!fn) throw new LiveEffectError('This cannot be bought any more.');
    result = await fn(payload, { spendId, user, amount });
  } catch (err) {
    const reason = reasonOf(err);
    await refundSpend(spendId, reason);
    const status = err instanceof LiveEffectError || err instanceof PointsSpendError ? err.status : 409;
    const code = err instanceof LiveEffectError || err instanceof PointsSpendError ? err.code : 'failed';
    const extra = err instanceof PointsSpendError ? err.extra : {};
    throw new PointsSpendError(status, code, `${reason} Your points are back.`, extra);
  }
  results.set(spendId, { effect, result, at: Date.now() });
  await completeSpend(spendId, result);
  return result;
}

/**
 * Spend, then play the effect `effect` with `payload` (now, or once the
 * burn is confirmed). Throws PointsSpendError: the checker's answer (400
 * insufficient, 428 sign, ...), or the effect's failure after the refund.
 */
export async function liveSpend<T = unknown>(input: SpendInput, effect: string, payload: Record<string, unknown>): Promise<LiveSpendResult<T>> {
  const out = await spendPoints(input);
  const user = input.user.toLowerCase();
  if (out.state === 'pending') {
    const w: WaitingSpend = { spendId: out.spendId, user, amount: input.amount, effect, payload, since: Date.now() };
    waitingIds.add(out.spendId);
    await waiting.add(w).catch(() => memoryFallback.add(w));
    arm();
    return out;
  }
  const result = await finish(out.spendId, user, input.amount, effect, payload) as T;
  return { state: 'done', spendId: out.spendId, balance: out.balance, result };
}

let timer: ReturnType<typeof setTimeout> | null = null;
function arm(): void {
  if (timer || waitingIds.size === 0) return;
  timer = setTimeout(() => { timer = null; void followSpends().finally(arm); }, FOLLOW_EVERY_MS);
  timer.unref?.();
}

/** One look at every waiting spend: run the confirmed ones, drop the dead ones. */
export async function followSpends(now = Date.now()): Promise<void> {
  let list: WaitingSpend[];
  try { list = await waiting.all(200); } catch { return; }
  for (const w of list) {
    waitingIds.add(w.spendId);
    const drop = async () => { waitingIds.delete(w.spendId); await waiting.remove(w.spendId).catch(() => undefined); };
    if (now - w.since > FOLLOW_MAX_MS) { await drop(); isOver(w); continue; }
    let s;
    try { s = await spendState(w.spendId, w.user); } catch { continue; }
    if (!s) continue;
    if (s.status === 'ok') {
      // Gone from the queue first: one effect per spend, whatever follows.
      await drop();
      // Completed already (the effect played before a restart): not twice.
      if (!s.completed) await finish(w.spendId, w.user, w.amount, w.effect, w.payload).catch(() => undefined);
      isOver(w);
    } else if (s.status === 'failed' || s.status === 'refunded' || s.status === 'unknown') {
      await drop();
      isOver(w);
    }
  }
  for (const [id, r] of results) if (now - r.at > RESULT_KEEP_MS) results.delete(id);
}

/** After a restart: follow what was waiting before it. */
export async function startLiveSpends(): Promise<void> {
  try { for (const w of await waiting.all(200)) waitingIds.add(w.spendId); } catch { /* Mongo later */ }
  arm();
}

/** What this server knows about a spend for GET /points/spends/:id: still
 *  waiting for its effect, or the effect's result. Null: nothing here. */
export function liveSpendView(spendId: string): { waiting: true } | { effect: string; result: unknown } | null {
  if (waitingIds.has(spendId)) return { waiting: true };
  const r = results.get(spendId);
  return r ? { effect: r.effect, result: r.result } : null;
}

/** Tests. */
export function resetLiveSpends(): void {
  waitingIds.clear();
  results.clear();
  memoryFallback.items.clear();
  if (timer) clearTimeout(timer);
  timer = null;
}
