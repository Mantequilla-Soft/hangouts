import { resetPointsClient, setOutboxStore, setPointsApi, setPointsFetch, setPointsSleep, memoryOutbox } from '../../src/lib/pointsClient.js';

/**
 * A fake 3Speak checker for the points calls (lib/pointsClient.ts). Routes by
 * `METHOD /path` (`:param` matches one segment); every call is recorded with
 * its headers and JSON body. Defaults answer like a healthy checker with the
 * token off: every earn row paid, every spend done at once.
 */

export interface FakeCall {
  method: string;
  path: string;
  query: URLSearchParams;
  params: Record<string, string>;
  body: any;
  headers: Record<string, string>;
}
export type FakeAnswer = { status?: number; body?: unknown; headers?: Record<string, string> };
export type FakeHandler = (call: FakeCall) => FakeAnswer | Promise<FakeAnswer>;

export const CHECKER_URL = 'http://checker.test';
export const INTERNAL_SECRET = 'test-internal-secret';

export interface FakeChecker {
  calls: FakeCall[];
  /** Calls to one route (`METHOD /path` as registered). */
  callsTo(route: string): FakeCall[];
  on(route: string, handler: FakeHandler): FakeChecker;
  /** Every call fails before it reaches the checker (connection refused). */
  down: boolean;
  outbox: ReturnType<typeof memoryOutbox>;
  uninstall(): void;
}

let spendSeq = 0;

export function fakeChecker(): FakeChecker {
  const routes: Array<{ route: string; method: string; re: RegExp; keys: string[]; handler: FakeHandler }> = [];
  const outbox = memoryOutbox();
  const fake: FakeChecker = {
    calls: [],
    callsTo(route) {
      const r = routes.find((x) => x.route === route);
      return r ? fake.calls.filter((c) => c.method === r.method && r.re.test(c.path)) : [];
    },
    on(route, handler) {
      const [method, path] = route.split(' ');
      const keys: string[] = [];
      const re = new RegExp(`^${path.replace(/:([a-zA-Z]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; })}$`);
      const i = routes.findIndex((x) => x.route === route);
      const entry = { route, method, re, keys, handler };
      if (i >= 0) routes[i] = entry; else routes.unshift(entry);
      return fake;
    },
    down: false,
    outbox,
    uninstall() {
      setPointsFetch(null);
      setPointsApi(null);
      setPointsSleep(null);
      setOutboxStore(null);
      resetPointsClient();
    },
  };

  fake
    .on('POST /points/internal/earn', (c) => ({ body: { results: (c.body.rows as Array<{ id: string; amount?: number }>).map((r) => ({ id: r.id, outcome: 'paid', amount: r.amount ?? 0 })) } }))
    .on('POST /points/internal/spend', () => ({ status: 201, body: { spendId: `sp-${++spendSeq}`, balance: 5000, status: 'ok' } }))
    .on('POST /points/internal/refund', (c) => ({ body: { refunded: true, spendId: c.body.spendId, balance: 5000 } }))
    .on('POST /points/internal/complete', (c) => ({ body: { completed: true, spendId: c.body.spendId } }))
    .on('GET /points/internal/spends/:id', (c) => ({ body: { id: c.params.id, status: 'ok', user: c.query.get('user'), amount: 1, type: 'boost', completed: false } }))
    .on('POST /points/internal/settle', () => ({ body: { payouts: {} } }))
    .on('POST /points/internal/polls-live', () => ({ body: { ok: true } }))
    .on('GET /points/internal/balance', (c) => ({ body: { user: c.query.get('user'), balance: 5000 } }))
    .on('GET /points/spends/:id', (c) => ({ body: { id: c.params.id, status: 'ok', amount: 1, type: 'boost', balance: 5000 } }));

  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    if (fake.down) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    for (const r of routes) {
      const m = r.method === method ? r.re.exec(url.pathname) : null;
      if (!m) continue;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      const call: FakeCall = { method, path: url.pathname, query: url.searchParams, params, body, headers };
      fake.calls.push(call);
      const a = await r.handler(call);
      return new Response(JSON.stringify(a.body ?? {}), {
        status: a.status ?? 200,
        headers: { 'content-type': 'application/json', ...(a.headers ?? {}) },
      });
    }
    fake.calls.push({ method, path: url.pathname, query: url.searchParams, params: {}, body, headers });
    return new Response(JSON.stringify({ message: 'Not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  setPointsApi({ url: CHECKER_URL, secret: INTERNAL_SECRET });
  setPointsFetch(fetchFn);
  setPointsSleep(async () => undefined);
  setOutboxStore(outbox);
  resetPointsClient();
  return fake;
}
