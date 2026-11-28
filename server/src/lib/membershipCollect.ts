import { config } from '../config.js';
import { magi } from './magi.js';
import { membershipChannels, membershipsEnabled } from './memberships.js';
import { pointsAsset, subsContract } from './membershipPay.js';
import { pointsStore } from './points.js';
import { ledgerStore, newRow } from './pointsLedger.js';
import { memoryCol, mongoCol, type Col } from './shopDb.js';

/**
 * The membership collect keeper. A subscription's later intervals sit in the
 * subs contract until someone runs `collect_subscriptions "<offerId>"`, which
 * anyone may do (payouts only ever go to the offer's provider, and only for
 * intervals that are due, so running it again changes nothing).
 *
 * Every POINTS_MEMBERSHIP_COLLECT_MIN minutes, for every subscription offer of
 * the channels with memberships on (checker GET /memberships/channels), this
 * server sends that call as POINTS_LOG_ACCOUNT (@threespeak-pro, posting key
 * POINTS_LOG_POSTING_KEY), one at a time per offer, and follows it:
 *
 *   1. Magi confirms the call, and its answer says how many intervals it
 *      collected (`subscriptions collected: N`).
 *   2. For a 3SP offer whose provider is hive:<channel> (read from the
 *      Okinoko indexer, OKI_HASURA_URL), the creator's points ledger is
 *      credited with what the contract's `ocb` events for that transaction
 *      paid out, once all N are indexed. HBD and HIVE offers are only
 *      collected (no points). Nothing is credited from a guess: missing data
 *      leaves the run uncredited with a warning.
 *
 * Off without MEMBERSHIPS_API_URL, SUBS_CONTRACT_ID or POINTS_LOG_POSTING_KEY.
 */

const COLLECT_RC_LIMIT = 50_000;
const GIVE_UP_MS = 60 * 60 * 1000;
/** How long the indexer may take to show the events of a confirmed collect. */
const INDEX_WAIT_MS = 24 * 60 * 60 * 1000;

export interface CollectDoc {
  /** The collect's Hive txid. */
  id: string;
  offerId: number;
  channel: string;
  asset: string;
  status: 'sent' | 'ok' | 'credited' | 'done' | 'failed' | 'unknown' | 'uncredited';
  /** How many intervals the contract says it collected. */
  collected?: number;
  /** The points credited to the creator (3SP offers). */
  amount?: number;
  error?: string;
  sentAt: number;
  doneAt?: number;
}

let store: Col<CollectDoc> | null = null;
function runs(): Col<CollectDoc> {
  return (store ??= mongoCol<CollectDoc>('points-membership-collects', [
    { keys: { id: 1 }, unique: true },
    { keys: { status: 1, sentAt: 1 } },
    { keys: { offerId: 1, sentAt: -1 } },
  ]));
}
export function memoryCollectStore(): Col<CollectDoc> & { docs: CollectDoc[] } { return memoryCol<CollectDoc>([['id']]); }
export function setCollectStore(next: Col<CollectDoc> | null): void { store = next; }

type Fetch = typeof fetch;
let fetchFn: Fetch = (input, init) => fetch(input, init);
/** Tests: answer the indexer (null: the real fetch). */
export function setCollectIndexerFetch(fn: Fetch | null): void { fetchFn = fn ?? ((input, init) => fetch(input, init)); }

const signerAccount = () => (config.POINTS_LOG_ACCOUNT ?? '').trim().toLowerCase();
const signerKey = () => (config.POINTS_LOG_POSTING_KEY ?? '').trim();

export function collectEnabled(): boolean {
  return membershipsEnabled() && !!subsContract() && !!signerKey() && !!signerAccount();
}

let log: (msg: string) => void = (m) => console.log(m);

// ── the indexer ───────────────────────────────────────────────────────────

async function hasura<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  const res = await fetchFn(config.OKI_HASURA_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`indexer ${res.status}`);
  const body = await res.json() as { data?: T; errors?: Array<{ message: string }> };
  if (body.errors?.length || !body.data) throw new Error(body.errors?.[0]?.message ?? 'indexer: no data');
  return body.data;
}

/** The offer's provider as the contract has it (`hive:<name>`), or null. */
export async function offerProvider(offerId: number): Promise<string | null> {
  const data = await hasura<{ oki_subs_offer_current: Array<{ provider: string }> }>(
    'query($id: numeric!) { oki_subs_offer_current(where: { id: { _eq: $id } }, limit: 1) { provider } }', { id: offerId },
  );
  return data.oki_subs_offer_current?.[0]?.provider ?? null;
}

/** The `ocb` (collected) events one collect transaction logged for that offer. */
export async function collectedEvents(txid: string, offerId: number): Promise<Array<{ amount: number; asset: string }>> {
  const data = await hasura<{ oki_subs_collected_events: Array<{ amount: number | string; asset: string }> }>(
    `query($tx: String!, $id: numeric!) {
      oki_subs_collected_events(where: { indexer_tx_hash: { _like: $tx }, id: { _eq: $id } }) { amount asset }
    }`,
    { tx: `${txid}-%`, id: offerId },
  );
  return (data.oki_subs_collected_events ?? []).map((e) => ({ amount: Number(e.amount), asset: String(e.asset) }));
}

// ── one run ───────────────────────────────────────────────────────────────

async function patch(d: CollectDoc, from: CollectDoc['status'][], set: Partial<CollectDoc>): Promise<CollectDoc | null> {
  return runs().update({ id: d.id, status: { $in: from } }, { $set: set });
}

/** One step for one collect. Returns its status after the step. */
export async function followCollect(d: CollectDoc, now = Date.now()): Promise<CollectDoc['status']> {
  if (d.status === 'sent') {
    let t;
    try { t = await magi().tx(d.id); } catch { t = undefined; }
    if (!t || t.status === 'pending') {
      if (now - d.sentAt > GIVE_UP_MS) {
        await patch(d, ['sent'], { status: 'unknown', doneAt: now });
        log(`[Memberships] collect ${d.id} (offer ${d.offerId}) not confirmed within an hour`);
        return 'unknown';
      }
      return 'sent';
    }
    if (t.status === 'failed') {
      await patch(d, ['sent'], { status: 'failed', error: t.error ?? 'failed', doneAt: now });
      log(`[Memberships] collect offer ${d.offerId} (@${d.channel}) failed: ${t.error ?? 'failed'}`);
      return 'failed';
    }
    let out: { ok: boolean; ret: string } | null = null;
    try { out = (await magi().output?.(d.id)) ?? null; } catch { out = null; }
    const m = out ? /subscriptions collected:\s*(\d+)/.exec(out.ret) : null;
    if (!m) {
      if (now - d.sentAt < GIVE_UP_MS) return 'sent';
      await patch(d, ['sent'], { status: 'uncredited', error: 'no contract answer', doneAt: now });
      log(`[Memberships] collect ${d.id}: confirmed but no contract answer, nothing credited`);
      return 'uncredited';
    }
    const collected = Number(m[1]);
    const next = await patch(d, ['sent'], { status: 'ok', collected });
    log(`[Memberships] collected offer ${d.offerId} (@${d.channel}): ${collected} interval(s)`);
    if (!next) return (await runs().findOne({ id: d.id }))?.status ?? 'ok';
    d = next;
  }
  if (d.status !== 'ok') return d.status;

  // HBD/HIVE offers pay no points; nothing collected means nothing to credit.
  if (d.asset !== pointsAsset() || !d.collected) {
    await patch(d, ['ok'], { status: 'done', doneAt: now });
    return 'done';
  }
  let provider: string | null;
  let events: Array<{ amount: number; asset: string }>;
  try {
    provider = await offerProvider(d.offerId);
    events = await collectedEvents(d.id, d.offerId);
  } catch {
    return 'ok'; // the indexer is down: asked again next tick
  }
  if (provider !== `hive:${d.channel}`) {
    await patch(d, ['ok'], { status: 'done', error: `provider is ${provider ?? 'unknown'}`, doneAt: now });
    log(`[Memberships] collect offer ${d.offerId}: provider ${provider ?? 'unknown'} is not @${d.channel}, no points credited`);
    return 'done';
  }
  const mine = events.filter((e) => e.asset === d.asset);
  if (mine.length < (d.collected ?? 0)) {
    if (now - d.sentAt < INDEX_WAIT_MS) return 'ok';
    await patch(d, ['ok'], { status: 'uncredited', error: `${mine.length} of ${d.collected} events indexed`, doneAt: now });
    log(`[Memberships] collect ${d.id}: only ${mine.length} of ${d.collected} events indexed after a day, nothing credited`);
    return 'uncredited';
  }
  // 3SP has no decimals; the events print three ("500.000").
  const amount = mine.reduce((s, e) => s + Math.round(e.amount), 0);
  const won = await patch(d, ['ok'], { status: 'credited', amount, doneAt: now });
  if (!won) return (await runs().findOne({ id: d.id }))?.status ?? 'credited';
  if (amount > 0) {
    await pointsStore().apply(new Map([[d.channel, amount]]));
    await ledgerStore().insert([newRow(d.channel, amount, 'transfer', now, `collect:${d.offerId}`, 'chain')]).catch(() => undefined);
  }
  log(`[Memberships] credited @${d.channel} ${amount} points collected on offer ${d.offerId}`);
  return 'credited';
}

/** Send one collect for every listed offer that has none running. Returns the txids. */
export async function runCollect(now = Date.now()): Promise<string[]> {
  if (!collectEnabled()) return [];
  let channels;
  try { channels = await membershipChannels(); } catch (err) {
    log(`[Memberships] collect: the checker cannot list channels: ${err instanceof Error ? err.message : err}`);
    return [];
  }
  const open = new Set((await runs().find({ status: { $in: ['sent', 'ok'] } }, { limit: 500 })).map((d) => d.offerId));
  const seen = new Set<number>();
  const sent: string[] = [];
  for (const ch of channels) {
    for (const o of ch.offers) {
      if (seen.has(o.offerId) || open.has(o.offerId)) continue;
      seen.add(o.offerId);
      let txid: string;
      try {
        txid = await magi().call(signerAccount(), signerKey(), 'collect_subscriptions', String(o.offerId), COLLECT_RC_LIMIT, subsContract());
      } catch (err) {
        log(`[Memberships] collect offer ${o.offerId} (@${ch.channel}) not sent: ${err instanceof Error ? err.message : err}`);
        continue;
      }
      await runs().insertOne({ id: txid, offerId: o.offerId, channel: ch.channel, asset: o.asset, status: 'sent', sentAt: now });
      sent.push(txid);
    }
  }
  if (sent.length) log(`[Memberships] collect sent for ${sent.length} offer(s)`);
  return sent;
}

let lastRun = 0;
/** Every minute: follow the open collects; every POINTS_MEMBERSHIP_COLLECT_MIN minutes, a new run. */
export async function collectTick(now = Date.now()): Promise<void> {
  if (!collectEnabled()) return;
  for (const d of await runs().find({ status: { $in: ['sent', 'ok'] } }, { sort: { sentAt: 1 }, limit: 100 })) {
    await followCollect(d, now).catch(() => undefined);
  }
  if (now - lastRun < config.POINTS_MEMBERSHIP_COLLECT_MIN * 60_000) return;
  lastRun = now;
  await runCollect(now);
}

let timer: ReturnType<typeof setInterval> | null = null;
export function startMemberCollect(logger: (msg: string) => void = console.log): void {
  log = logger;
  if (timer || !collectEnabled()) return;
  timer = setInterval(() => { void collectTick().catch((err) => log(`[Memberships] collect tick failed: ${err instanceof Error ? err.message : err}`)); }, 60_000);
  timer.unref?.();
}

/** Tests. */
export function resetMemberCollect(): void { lastRun = 0; log = () => undefined; }
