import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Collection } from 'mongodb';
import { config } from '../config.js';
import { getLiveDb } from './mongoDb.js';

/**
 * 3Speak Points live on the checker (its services/points). This server is a
 * client: it counts what happens in a live room and tells the checker, and it
 * spends a viewer's points there before a room effect plays.
 *
 *   earn     rows with a stable id (POST /points/internal/earn). They go into
 *            a local outbox first and leave it only once the checker answered
 *            for them, so a checker that is down loses nothing, and a resend
 *            (after a timeout, a 5xx or a restart) carries the SAME ids: the
 *            checker pays each id once.
 *   spend    POST /points/internal/spend with our own id (the checker
 *            answers a repeat with the same spend, so a retry after a timeout
 *            never spends twice), then the room effect and
 *            /points/internal/complete, or /points/internal/refund when the
 *            effect cannot happen (lib/liveSpend.ts).
 *   proxy    the public points routes the SDK calls, forwarded with the user
 *            of this server's session (routes/pointsProxy.ts).
 *
 * Every call carries `x-points-internal: POINTS_INTERNAL_SECRET`.
 */

// ── settings ──────────────────────────────────────────────────────────────

/** How long one call may take. A spend waits up to ~30 s for Magi on the checker. */
export const POINTS_API_TIMEOUT_MS = Math.max(1000, Number(process.env.POINTS_API_TIMEOUT_MS ?? 10_000) || 10_000);
export const POINTS_SPEND_TIMEOUT_MS = Math.max(POINTS_API_TIMEOUT_MS, Number(process.env.POINTS_SPEND_TIMEOUT_MS ?? 45_000) || 45_000);
/** Tries after the first one, for calls that are safe to repeat. */
export const POINTS_API_RETRIES = Math.max(0, Math.min(5, Number(process.env.POINTS_API_RETRIES ?? 2) || 0));
/** Rows per earn call (the checker's limit). */
export const EARN_ROWS_MAX = 200;

type Fetch = typeof fetch;
let fetchFn: Fetch = (input, init) => fetch(input, init);
let override: { url: string; secret: string } | null = null;
let sleepFn = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms).unref?.(); });

/** Tests: a fake checker (null: the real fetch). */
export function setPointsFetch(fn: Fetch | null): void { fetchFn = fn ?? ((input, init) => fetch(input, init)); }
/** Tests: the checker's address and secret (null: from config). */
export function setPointsApi(next: { url: string; secret: string } | null): void { override = next; }
/** Tests: no real waiting between retries. */
export function setPointsSleep(fn: ((ms: number) => Promise<void>) | null): void {
  sleepFn = fn ?? ((ms) => new Promise<void>((r) => { setTimeout(r, ms).unref?.(); }));
}

const apiUrl = () => (override?.url ?? config.POINTS_API_URL ?? '').trim().replace(/\/+$/, '');
const apiSecret = () => (override?.secret ?? config.POINTS_INTERNAL_SECRET ?? '').trim();

/** Both the checker's address and the shared secret are set. */
export function pointsApiConfigured(): boolean { return !!apiUrl() && !!apiSecret(); }

/** The checker calling us (/points-live/*): the same shared secret, compared
 *  in constant time. False while no secret is set. */
export function internalSecretMatches(given: unknown): boolean {
  const want = apiSecret();
  if (!want || typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ── calls ─────────────────────────────────────────────────────────────────

/** The checker could not be reached, or answered with a 5xx. */
export class PointsApiUnavailable extends Error {
  constructor(message: string, public status?: number) { super(message); }
}

export interface ApiAnswer { status: number; body: unknown; headers: Headers }

export interface CallOptions {
  method?: string;
  body?: unknown;
  /** The account the call is for (`x-points-user`): the session's user. */
  user?: string | null;
  timeoutMs?: number;
  /** Tries after the first on a network error or a 5xx (only for calls safe to repeat). */
  retries?: number;
  /** Retry only when the request never reached the checker (refused, no
   *  such host), and answer a 5xx instead of throwing: for calls that are
   *  NOT safe to repeat (a spend). */
  unsafe?: boolean;
  /** With `unsafe`: the body carries an id the checker dedupes on, so any
   *  network error may be retried (a 5xx is still the answer). */
  idempotent?: boolean;
  /** Extra headers (a proxied request's Accept-Language). */
  headers?: Record<string, string>;
}

/**
 * One call to the checker. Answers every status it got (4xx included);
 * throws PointsApiUnavailable when it got none, or a 5xx, after the retries.
 */
export async function pointsCall(path: string, opts: CallOptions = {}): Promise<ApiAnswer> {
  const base = apiUrl();
  if (!base || !apiSecret()) throw new PointsApiUnavailable('points API not configured');
  const retries = opts.retries ?? 0;
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'x-points-internal': apiSecret(),
    ...(opts.headers ?? {}),
  };
  if (opts.user) headers['x-points-user'] = opts.user.toLowerCase();
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  let last: PointsApiUnavailable = new PointsApiUnavailable('points API unreachable');
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (attempt > 0) await sleepFn(300 * 2 ** (attempt - 1));
    let res: Response;
    try {
      res = await fetchFn(`${base}${path}`, {
        method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
        headers,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        signal: AbortSignal.timeout(opts.timeoutMs ?? POINTS_API_TIMEOUT_MS),
      });
    } catch (err) {
      last = new PointsApiUnavailable(`points API unreachable: ${err instanceof Error ? err.message : String(err)}`);
      if (opts.unsafe && !opts.idempotent && !neverSent(err)) throw last;
      continue;
    }
    let body: unknown = null;
    const text = await res.text().catch(() => '');
    if (text) { try { body = JSON.parse(text); } catch { body = { message: text.slice(0, 300) }; } }
    if (res.status >= 500 && !opts.unsafe) {
      last = new PointsApiUnavailable(`points API ${res.status}`, res.status);
      continue;
    }
    return { status: res.status, body, headers: res.headers };
  }
  throw last;
}

/** The request never left (refused, no such host): safe to send again. */
function neverSent(err: unknown): boolean {
  const code = (err as { cause?: { code?: unknown } })?.cause?.code;
  return code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN';
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? v as Record<string, unknown> : {});

// ── earning: the outbox ──────────────────────────────────────────────────

export interface EarnRow {
  /** Pays once on the checker, whatever is resent. */
  id: string;
  user: string;
  kind: string;
  ref?: string;
  /** Minutes (watch, stream), milli-HBD (tip): what the kind scales by. */
  units?: number;
  /** Points, for the kinds this server counts itself (base points, before double points). */
  amount?: number;
  /** When it was earned (ms): the day the checker's daily caps count it on. */
  at: number;
}

export type EarnOutcome = 'paid' | 'already' | 'limit' | 'invalid';
const FINAL = new Set<string>(['paid', 'already', 'limit', 'invalid']);

interface OutboxDoc extends EarnRow { createdAt: Date; tries: number; nextAt: number }

export interface OutboxStore {
  /** Keep these rows (a row whose id is there already stays as it is). */
  add(rows: EarnRow[]): Promise<void>;
  /** Rows due for a send, oldest first. */
  due(now: number, limit: number): Promise<OutboxDoc[]>;
  /** The checker answered for these: they go. */
  remove(ids: string[]): Promise<void>;
  /** Try these again later. */
  later(ids: string[], nextAt: number): Promise<void>;
  count(): Promise<number>;
}

export function memoryOutbox(): OutboxStore & { rows: Map<string, OutboxDoc> } {
  const rows = new Map<string, OutboxDoc>();
  return {
    rows,
    async add(list) {
      for (const r of list) if (!rows.has(r.id)) rows.set(r.id, { ...r, createdAt: new Date(), tries: 0, nextAt: 0 });
    },
    async due(now, limit) {
      return [...rows.values()].filter((r) => r.nextAt <= now).sort((a, b) => a.at - b.at).slice(0, limit);
    },
    async remove(ids) { for (const id of ids) rows.delete(id); },
    async later(ids, nextAt) {
      for (const id of ids) { const r = rows.get(id); if (r) { r.tries += 1; r.nextAt = nextAt; } }
    },
    async count() { return rows.size; },
  };
}

/** Rows older than this are dropped by Mongo: a checker down for a week is a bigger problem. */
const OUTBOX_KEEP_S = 7 * 24 * 60 * 60;
let outboxCol: Collection<OutboxDoc> | null = null;
async function outboxCollection(): Promise<Collection<OutboxDoc> | null> {
  if (outboxCol) return outboxCol;
  const db = await getLiveDb();
  if (!db) return null;
  // This server's own queue, not a points record: a row leaves it as soon as
  // the checker has it (its points-ledger is the record).
  const c = db.collection<OutboxDoc>('points-earn-outbox');
  await c.createIndex({ id: 1 }, { unique: true }).catch(() => undefined);
  await c.createIndex({ nextAt: 1, at: 1 }).catch(() => undefined);
  await c.createIndex({ createdAt: 1 }, { expireAfterSeconds: OUTBOX_KEEP_S }).catch(() => undefined);
  outboxCol = c;
  return c;
}

const memoryFallback = memoryOutbox();
const mongoOutbox: OutboxStore = {
  async add(rows) {
    const c = await outboxCollection();
    if (!c) return memoryFallback.add(rows);
    if (!rows.length) return;
    const now = new Date();
    await c.bulkWrite(rows.map((r) => ({
      updateOne: { filter: { id: r.id }, update: { $setOnInsert: { ...r, createdAt: now, tries: 0, nextAt: 0 } }, upsert: true },
    })), { ordered: false });
  },
  async due(now, limit) {
    const c = await outboxCollection();
    const mem = await memoryFallback.due(now, limit);
    if (!c) return mem;
    const rows = await c.find({ nextAt: { $lte: now } }, { projection: { _id: 0 }, sort: { at: 1 }, limit }).toArray();
    return [...mem, ...rows].slice(0, limit);
  },
  async remove(ids) {
    await memoryFallback.remove(ids);
    const c = await outboxCollection();
    if (c && ids.length) await c.deleteMany({ id: { $in: ids } });
  },
  async later(ids, nextAt) {
    await memoryFallback.later(ids, nextAt);
    const c = await outboxCollection();
    if (c && ids.length) await c.updateMany({ id: { $in: ids } }, { $inc: { tries: 1 }, $set: { nextAt } });
  },
  async count() {
    const c = await outboxCollection();
    return (await memoryFallback.count()) + (c ? await c.countDocuments() : 0);
  },
};

let outbox: OutboxStore = mongoOutbox;
/** Tests swap the outbox. */
export function setOutboxStore(next: OutboxStore | null): void { outbox = next ?? mongoOutbox; }
export function outboxStore(): OutboxStore { return outbox; }

/** Backoff for rows the checker did not take: 30 s, doubling, at most 15 minutes. */
const backoff = (tries: number) => Math.min(15 * 60_000, 30_000 * 2 ** Math.min(tries, 5));

let sending: Promise<number> | null = null;
/** Rows came in while a send ran: one more round after it. */
let again = false;
let warnedOff = false;
let log: (msg: string) => void = (msg) => console.warn(msg);

/**
 * Queue earn rows and send them soon. Never throws: points never break a
 * stream. A row that cannot even be queued (no Mongo answer) is kept in memory.
 */
export async function queueEarn(rows: EarnRow[]): Promise<void> {
  const list = rows.filter((r) => r.id && r.user && r.kind);
  if (!list.length) return;
  try { await outbox.add(list); } catch { await memoryFallback.add(list); }
  void flushOutbox().catch(() => 0);
}

/**
 * Send what is due in the outbox (one at a time: a second call waits for the
 * first). The rows the checker answered for go; the rest wait and back off.
 * How many rows were answered.
 */
export function flushOutbox(now?: number): Promise<number> {
  if (sending) { again = true; return sending; }
  sending = (async () => {
    let n = 0;
    try {
      do {
        again = false;
        n += await sendDue(now ?? Date.now());
      } while (again);
      return n;
    } finally { sending = null; }
  })();
  return sending;
}

async function sendDue(now: number): Promise<number> {
  if (!pointsApiConfigured()) {
    if (!warnedOff) { warnedOff = true; log('[Points] POINTS_API_URL or POINTS_INTERNAL_SECRET not set: earnings wait in the outbox'); }
    return 0;
  }
  let answered = 0;
  // A bounded loop: a big backlog drains a few calls per tick.
  for (let round = 0; round < 10; round += 1) {
    let due: OutboxDoc[];
    try { due = await outbox.due(now, EARN_ROWS_MAX); } catch { return answered; }
    if (!due.length) return answered;
    const rows = due.map(({ id, user, kind, ref, units, amount, at }) => ({
      id, user, kind, ...(ref ? { ref } : {}), ...(units !== undefined ? { units } : {}), ...(amount !== undefined ? { amount } : {}), at,
    }));
    let res: ApiAnswer;
    try {
      res = await pointsCall('/points/internal/earn', { body: { rows }, retries: POINTS_API_RETRIES });
    } catch {
      await laterAll(due, now);
      return answered;
    }
    if (res.status !== 200 && res.status !== 201) {
      // 401/404 (a wrong secret, points off on the checker), 400 (a bug):
      // keep the rows, say so, try again later.
      log(`[Points] earn rows not taken (${res.status}): kept in the outbox`);
      await laterAll(due, now);
      return answered;
    }
    const results = Array.isArray(obj(res.body).results) ? obj(res.body).results as Array<Record<string, unknown>> : [];
    const done = new Set(results.filter((r) => FINAL.has(String(r.outcome))).map((r) => String(r.id)));
    const keep = due.filter((r) => !done.has(r.id));
    await outbox.remove([...done]).catch(() => undefined);
    if (keep.length) await laterAll(keep, now);
    answered += done.size;
    // The checker answered for nothing new: stop for this tick.
    if (done.size === 0) return answered;
  }
  return answered;
}

async function laterAll(rows: OutboxDoc[], now: number): Promise<void> {
  const byTries = new Map<number, string[]>();
  for (const r of rows) byTries.set(r.tries, [...(byTries.get(r.tries) ?? []), r.id]);
  for (const [tries, ids] of byTries) await outbox.later(ids, now + backoff(tries)).catch(() => undefined);
}

let outboxTimer: ReturnType<typeof setInterval> | null = null;
/** Send the outbox every 30 s (rows that wait for a checker that was down). */
export function startPointsOutbox(logger?: (msg: string) => void): void {
  if (logger) log = logger;
  if (outboxTimer) return;
  outboxTimer = setInterval(() => { void flushOutbox().catch(() => 0); }, 30_000);
  outboxTimer.unref?.();
}

// ── spending ──────────────────────────────────────────────────────────────

/** A spend that did not go through, as the checker said it (the SDK reads `code`). */
export class PointsSpendError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) { super(message); }
}

export const UNAVAILABLE_MESSAGE = 'Points cannot be spent right now. Try again in a minute.';

export type LiveSpendKind = 'boost' | 'stake' | 'shop';

export interface SpendInput {
  user: string;
  amount: number;
  /** The spend's purpose type on the checker: a points boost, a prediction stake. */
  kind: LiveSpendKind;
  /** The ledger ref (the room for a boost, the poll for a stake). */
  ref: string;
  room?: string;
  /** More of the purpose, kept on the checker's spend: `recipient` (a
   *  boost's account, counted for its supporters), `poll` + `option` (a stake). */
  purpose?: Record<string, unknown>;
  /** The txid the user's wallet signed after a 428. */
  burnTx?: string;
}

export type SpendOutcome =
  | { state: 'done'; spendId: string; balance: number | null }
  | { state: 'pending'; spendId: string };

export const newSpendId = () => `ls-${Date.now().toString(36)}-${randomBytes(5).toString('hex')}`;

/**
 * Spend the user's points on the checker. `id` is ours: a retry after a
 * timeout is the same spend. Throws PointsSpendError with the checker's
 * status and code (400 insufficient, 428 sign, 409 used, ...), or 503
 * unavailable when it cannot be reached.
 */
export async function spendPoints(input: SpendInput, id = newSpendId()): Promise<SpendOutcome> {
  let res: ApiAnswer;
  try {
    res = await pointsCall('/points/internal/spend', {
      body: { id, ...input, user: input.user.toLowerCase() },
      timeoutMs: POINTS_SPEND_TIMEOUT_MS,
      retries: POINTS_API_RETRIES,
      // A 5xx with the checker's own answer (unavailable: nothing was spent) comes through as it is.
      unsafe: true,
      idempotent: true,
    });
  } catch {
    throw new PointsSpendError(503, 'unavailable', UNAVAILABLE_MESSAGE);
  }
  const b = obj(res.body);
  const spendId = typeof b.spendId === 'string' ? b.spendId : '';
  if ((res.status === 202 || res.status === 200 || res.status === 201) && !spendId) {
    // Paid, but we cannot tell which spend: it cannot be followed or refunded.
    throw new PointsSpendError(503, 'unavailable', UNAVAILABLE_MESSAGE);
  }
  if (res.status === 202) return { state: 'pending', spendId };
  if (res.status === 200 || res.status === 201) {
    return { state: 'done', spendId, balance: typeof b.balance === 'number' ? b.balance : null };
  }
  const { message, code, ...extra } = b;
  throw new PointsSpendError(
    res.status,
    typeof code === 'string' ? code : res.status === 401 || res.status === 404 ? 'unavailable' : 'failed',
    typeof message === 'string' && message ? message : UNAVAILABLE_MESSAGE,
    extra,
  );
}

/** The effect played: what the user's GET /points/spends/:id shows (the
 *  boost, the stake), and the checker counts the points for the channel's
 *  supporters. A confirmed live spend nobody completes comes back after ten
 *  minutes on the checker. */
export async function completeSpend(spendId: string, result: unknown): Promise<boolean> {
  try {
    const res = await pointsCall('/points/internal/complete', { body: { spendId, result: result ?? null }, retries: POINTS_API_RETRIES });
    return res.status < 300;
  } catch { return false; }
}

/** The effect could not happen: the points come back (once, however often asked). */
export async function refundSpend(spendId: string, reason: string): Promise<boolean> {
  try {
    const res = await pointsCall('/points/internal/refund', { body: { spendId, reason }, retries: POINTS_API_RETRIES });
    return res.status < 300;
  } catch { return false; }
}

export interface SpendState { status: string; message?: string }

/**
 * A live spend's own status on the checker (sent, ok, failed, refunded,
 * unknown), or null when it cannot say. The owner's GET /points/spends/:id
 * reads `sent` for a paid live spend until it is completed, so this asks
 * GET /points/internal/spends/:id. A checker without that route is asked
 * through POST /points/internal/complete instead: 200 = paid (and marked
 * complete: the effect follows at once, a failure is refunded), 409
 * `not_paid` carries the status.
 */
export async function spendState(spendId: string, user: string): Promise<SpendState | null> {
  const id = encodeURIComponent(spendId);
  const raw = await pointsCall(`/points/internal/spends/${id}?user=${encodeURIComponent(user.toLowerCase())}`, { user });
  const rb = obj(raw.body);
  if (raw.status === 200 && typeof rb.status === 'string') {
    return { status: rb.status, ...(typeof rb.message === 'string' ? { message: rb.message } : {}) };
  }
  if (raw.status !== 404 || rb.code === 'not_found') return null;
  const probe = await pointsCall('/points/internal/complete', { body: { spendId, result: null }, user });
  const pb = obj(probe.body);
  if (probe.status === 200) return { status: 'ok' };
  if (probe.status === 409 && typeof pb.status === 'string') return { status: pb.status };
  return null;
}

/** A prediction ended: winners split the pot of its stakes; `null` gives every stake back. */
export async function settlePrediction(poll: string, winner: number | null): Promise<Map<string, number>> {
  const res = await pointsCall('/points/internal/settle', { body: { poll, winner }, retries: POINTS_API_RETRIES });
  if (res.status >= 300) throw new Error(`settle ${res.status}`);
  return new Map(Object.entries(obj(obj(res.body).payouts)).filter(([, v]) => typeof v === 'number') as Array<[string, number]>);
}

/** The predictions running here, every minute: the checker gives back the
 *  stakes of one that is gone (a restart lost it). */
export async function reportLivePolls(polls: string[]): Promise<boolean> {
  try {
    const res = await pointsCall('/points/internal/polls-live', { body: { polls } });
    return res.status < 300;
  } catch { return false; }
}

/** An account's balance on the checker, or null when it cannot say. */
export async function pointsBalance(user: string): Promise<number | null> {
  try {
    const res = await pointsCall(`/points/internal/balance?user=${encodeURIComponent(user.toLowerCase())}`);
    const b = obj(res.body).balance;
    return res.status === 200 && typeof b === 'number' ? b : null;
  } catch { return null; }
}

/** A sign-in here is the day's login point (the checker's POST /points/daily,
 *  which also pays the streak, week and anniversary awards). Never throws. */
export async function dailyLogin(user: string): Promise<boolean> {
  try {
    const res = await pointsCall('/points/daily', { method: 'POST', body: {}, user });
    return res.status === 200 && obj(res.body).awarded === true;
  } catch { return false; }
}

/** Tests. */
export function resetPointsClient(): void {
  warnedOff = false;
  sending = null;
  again = false;
}
