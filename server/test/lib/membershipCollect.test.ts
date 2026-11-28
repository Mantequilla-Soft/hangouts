import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/config.js';
import { setMagiApi, type MagiApi, type MagiTx } from '../../src/lib/magi.js';
import { memoryPointsStore, setPointsStore } from '../../src/lib/points.js';
import { memoryLedgerStore, setLedgerStore } from '../../src/lib/pointsLedger.js';
import { resetMemberships, setMembershipsFetch } from '../../src/lib/memberships.js';
import {
  collectEnabled, collectTick, followCollect, memoryCollectStore, resetMemberCollect, runCollect,
  setCollectIndexerFetch, setCollectStore, type CollectDoc,
} from '../../src/lib/membershipCollect.js';

const TOKEN = 'token:vsc1test';
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// The checker: GET /memberships/channels.
let channels: unknown = { success: true, channels: [] };
let checkerDown = false;
const checkerFetch = vi.fn(async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (checkerDown) return json(503, {});
  if (url.pathname === '/memberships/channels') return json(200, channels);
  return json(404, {});
});

// The indexer: offer providers and collected events by tx.
const providers = new Map<number, string>();
const events: Array<{ tx: string; id: number; amount: string; asset: string }> = [];
let indexerDown = false;
const indexerFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
  if (indexerDown) return json(503, {});
  const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
  if (query.includes('oki_subs_offer_current')) {
    const p = providers.get(Number(variables.id));
    return json(200, { data: { oki_subs_offer_current: p ? [{ provider: p }] : [] } });
  }
  const prefix = String(variables.tx).replace(/%$/, '');
  return json(200, {
    data: { oki_subs_collected_events: events.filter((e) => e.tx.startsWith(prefix) && e.id === Number(variables.id)).map((e) => ({ amount: e.amount, asset: e.asset })) },
  });
});

// Magi: collect calls recorded; outcome and answer per tx.
const txs = new Map<string, MagiTx>();
const rets = new Map<string, string>();
const calls: Array<{ user: string; key: string; action: string; payload: unknown; contract?: string }> = [];
let n = 0;
let nextCollected = 0;
const magi: MagiApi = {
  async read() { return []; },
  async tx(id) { return txs.get(id) ?? null; },
  async output(id) { return rets.has(id) ? { ok: true, ret: rets.get(id)! } : null; },
  async call(user, key, action, payload, _rc, contract) {
    const tx = (++n).toString(16).padStart(40, '0');
    calls.push({ user, key, action, payload, contract });
    txs.set(tx, { status: 'ok', caller: `hive:${user}`, contract, action, payload: String(payload) });
    rets.set(tx, `subscriptions collected: ${nextCollected}`);
    return tx;
  },
};

let points: ReturnType<typeof memoryPointsStore>;
let ledger: ReturnType<typeof memoryLedgerStore>;
let store: ReturnType<typeof memoryCollectStore>;

beforeEach(() => {
  Object.assign(config, {
    MEMBERSHIPS_API_URL: 'https://checker.test', SUBS_CONTRACT_ID: 'vsc1subs', POINTS_TOKEN_CONTRACT: 'vsc1test',
    POINTS_LOG_ACCOUNT: 'threespeak-pro', POINTS_LOG_POSTING_KEY: 'log-key', POINTS_MEMBERSHIP_COLLECT_MIN: 60,
  });
  resetMemberships();
  resetMemberCollect();
  setMembershipsFetch(checkerFetch as unknown as typeof fetch);
  setCollectIndexerFetch(indexerFetch as unknown as typeof fetch);
  store = memoryCollectStore();
  setCollectStore(store);
  setMagiApi(magi);
  points = memoryPointsStore();
  setPointsStore(points);
  ledger = memoryLedgerStore();
  setLedgerStore(ledger);
  channels = {
    success: true,
    channels: [
      { channel: 'alice', offers: [{ offerId: 7, asset: TOKEN }, { offerId: 8, asset: 'hbd' }] },
      { channel: 'bob', offers: [{ offerId: 9, asset: TOKEN }] },
    ],
  };
  checkerDown = false;
  indexerDown = false;
  providers.clear();
  providers.set(7, 'hive:alice').set(8, 'hive:alice').set(9, 'hive:mallory');
  events.length = 0;
  txs.clear();
  rets.clear();
  calls.length = 0;
  nextCollected = 0;
});
afterAll(() => {
  Object.assign(config, { MEMBERSHIPS_API_URL: '', SUBS_CONTRACT_ID: '', POINTS_TOKEN_CONTRACT: '', POINTS_LOG_POSTING_KEY: '' });
  setMembershipsFetch(null);
  setCollectIndexerFetch(null);
  setCollectStore(null);
  resetMemberships();
});

const docOf = (offerId: number) => store.docs.find((d) => d.offerId === offerId) as CollectDoc;

describe('membership collect keeper', () => {
  it('is off without the checker, the subs contract or the log key', async () => {
    expect(collectEnabled()).toBe(true);
    for (const k of ['MEMBERSHIPS_API_URL', 'SUBS_CONTRACT_ID', 'POINTS_LOG_POSTING_KEY'] as const) {
      const keep = config[k];
      (config as Record<string, unknown>)[k] = '';
      expect(collectEnabled()).toBe(false);
      expect(await runCollect()).toEqual([]);
      (config as Record<string, unknown>)[k] = keep;
    }
    expect(calls).toHaveLength(0);
  });

  it('sends collect_subscriptions for every listed offer as @threespeak-pro with the log key', async () => {
    const sent = await runCollect();
    expect(sent).toHaveLength(3);
    expect(calls).toEqual([
      { user: 'threespeak-pro', key: 'log-key', action: 'collect_subscriptions', payload: '7', contract: 'vsc1subs' },
      { user: 'threespeak-pro', key: 'log-key', action: 'collect_subscriptions', payload: '8', contract: 'vsc1subs' },
      { user: 'threespeak-pro', key: 'log-key', action: 'collect_subscriptions', payload: '9', contract: 'vsc1subs' },
    ]);
    // An offer with a run still open is not sent again.
    expect(await runCollect()).toEqual([]);
  });

  it('credits the creator with exactly what the contract events paid out, once', async () => {
    nextCollected = 2;
    await runCollect();
    const d = docOf(7);
    events.push({ tx: `${d.id}-0`, id: 7, amount: '500.000', asset: TOKEN }, { tx: `${d.id}-0`, id: 7, amount: '5000.000', asset: TOKEN });
    // Another tx and another offer never count.
    events.push({ tx: `${'f'.repeat(40)}-0`, id: 7, amount: '999.000', asset: TOKEN });
    expect(await followCollect(d)).toBe('credited');
    expect(points.balances.get('alice')).toBe(1000 + 5500);
    expect(ledger.rows.filter((r) => r.user === 'alice')).toEqual([
      expect.objectContaining({ delta: 5500, kind: 'transfer', ref: 'collect:7', mint: 'chain' }),
    ]);
    expect(docOf(7)).toMatchObject({ status: 'credited', collected: 2, amount: 5500 });
    // Safe to repeat: a finished run changes nothing.
    expect(await followCollect(docOf(7))).toBe('credited');
    expect(points.balances.get('alice')).toBe(6500);
  });

  it('waits for the indexer until every collected interval is there, never guesses', async () => {
    nextCollected = 2;
    await runCollect();
    const d = docOf(7);
    events.push({ tx: `${d.id}-0`, id: 7, amount: '500.000', asset: TOKEN });
    expect(await followCollect(d)).toBe('ok');
    expect(points.balances.get('alice')).toBeUndefined();
    indexerDown = true;
    expect(await followCollect(docOf(7))).toBe('ok');
    indexerDown = false;
    // A day later with one missing: given up, nothing credited.
    expect(await followCollect(docOf(7), d.sentAt + 25 * 3600_000)).toBe('uncredited');
    expect(points.balances.get('alice')).toBeUndefined();
  });

  it('HBD/HIVE offers are collected without points; nothing collected credits nothing', async () => {
    nextCollected = 1;
    await runCollect();
    expect(await followCollect(docOf(8))).toBe('done');
    nextCollected = 0;
    expect(points.balances.get('alice')).toBeUndefined();
    rets.set(docOf(7).id, 'subscriptions collected: 0');
    expect(await followCollect(docOf(7))).toBe('done');
    expect(ledger.rows).toHaveLength(0);
  });

  it('credits nothing when the offer\'s provider is not the channel', async () => {
    nextCollected = 1;
    await runCollect();
    const d = docOf(9);
    events.push({ tx: `${d.id}-0`, id: 9, amount: '500.000', asset: TOKEN });
    expect(await followCollect(d)).toBe('done');
    expect(docOf(9).error).toContain('hive:mallory');
    expect(points.balances.get('bob')).toBeUndefined();
    expect(points.balances.get('mallory')).toBeUndefined();
  });

  it('a failed or unconfirmed collect credits nothing; no contract answer within the hour: uncredited', async () => {
    await runCollect();
    txs.set(docOf(7).id, { status: 'failed', error: 'token is paused' });
    expect(await followCollect(docOf(7))).toBe('failed');
    txs.delete(docOf(8).id);
    expect(await followCollect(docOf(8))).toBe('sent');
    expect(await followCollect(docOf(8), docOf(8).sentAt + 2 * 3600_000)).toBe('unknown');
    rets.delete(docOf(9).id);
    expect(await followCollect(docOf(9))).toBe('sent');
    expect(await followCollect(docOf(9), docOf(9).sentAt + 2 * 3600_000)).toBe('uncredited');
    expect(ledger.rows).toHaveLength(0);
  });

  it('the tick follows open runs every time and starts a new run every POINTS_MEMBERSHIP_COLLECT_MIN minutes', async () => {
    const t = 1_800_000_000_000;
    await collectTick(t);
    expect(calls).toHaveLength(3);
    await collectTick(t + 30 * 60_000);
    expect(calls).toHaveLength(3);
    expect(store.docs.every((d) => d.status === 'done')).toBe(true);
    await collectTick(t + 61 * 60_000);
    expect(calls).toHaveLength(6);
  });

  it('a checker that cannot list channels sends nothing', async () => {
    checkerDown = true;
    expect(await runCollect()).toEqual([]);
    channels = { success: true, channels: [{ channel: 'alice', offers: [{ offerId: 7, asset: TOKEN }, { offerId: 7, asset: TOKEN }] }] };
    checkerDown = false;
    expect(await runCollect()).toHaveLength(1);
  });
});
