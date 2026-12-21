import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * Parts of the world the GPU relay rents boxes in (lib/gpuRelay.ts), and which
 * of them a streamer is in.
 *
 * Every country belongs to one region: the Americas to 'us', Asia and Oceania
 * to 'asia', everything else (Europe, Africa, the Middle East, Central Asia) to
 * 'eu'. A streamer's region comes from their address, looked up in the five
 * regional internet registries' public delegation files (which block of
 * addresses went to which country). Those are downloaded here, weekly, and
 * nothing about the streamer is sent anywhere. An address the files do not know
 * (or before they are loaded) gets no region, and the caller uses its default.
 */

export type Region = 'eu' | 'us' | 'asia';
export const REGIONS: readonly Region[] = ['eu', 'us', 'asia'];

const AMERICAS = new Set((
  'US CA MX GT BZ SV HN NI CR PA CU JM HT DO PR BS BB TT AG DM GD KN LC VC AI AW BL BM BQ CW GP KY MF MQ MS ' +
  'PM SX TC VG VI UM CO VE EC PE BO BR PY UY AR CL GY SR GF FK'
).split(' '));
const ASIA = new Set((
  'JP KR KP CN HK MO TW MN SG MY TH VN KH LA MM PH ID BN TL IN PK BD LK NP BT MV AF ' +
  'AU NZ PG FJ SB VU NC PF WS TO KI TV NR FM MH PW GU MP AS CK NU TK WF NF CX CC IO'
).split(' '));

/** The relay region of an ISO country code ('' or unknown: null). */
export function regionOfCountry(cc: string | null | undefined): Region | null {
  const c = String(cc ?? '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(c) || c === 'ZZ' || c === 'EU' || c === 'AP') return null;
  if (AMERICAS.has(c)) return 'us';
  if (ASIA.has(c)) return 'asia';
  return 'eu';
}

/** Every country code we put in a region (vast's search filters by these). */
export function countriesOf(region: Region): string[] {
  if (region === 'us') return [...AMERICAS];
  if (region === 'asia') return [...ASIA];
  return [];
}

/** The countries of the OTHER regions: 'eu' is "not the Americas and not Asia". */
export function countriesNotOf(region: Region): string[] {
  return REGIONS.filter((r) => r !== region).flatMap((r) => countriesOf(r));
}

// ── address → region ─────────────────────────────────────────────────────────

const SOURCES = [
  'https://ftp.ripe.net/pub/stats/ripencc/delegated-ripencc-extended-latest',
  'https://ftp.arin.net/pub/stats/arin/delegated-arin-extended-latest',
  'https://ftp.apnic.net/stats/apnic/delegated-apnic-extended-latest',
  'https://ftp.lacnic.net/pub/stats/lacnic/delegated-lacnic-extended-latest',
  'https://ftp.afrinic.net/pub/stats/afrinic/delegated-afrinic-extended-latest',
];
const REFRESH_MS = 7 * 24 * 60 * 60_000;
const RETRY_MS = 60 * 60_000;
// In the service user's own cache folder, not the shared temp folder others can write to.
let cacheFile = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'hangouts', 'relay-regions-v1.json');

/**
 * Sorted, merged address ranges. IPv4 as numbers; IPv6 by its first 48 bits
 * (registries hand out /48 or larger), in a second table.
 */
export interface RangeTable {
  v4: { start: number[]; end: number[]; region: number[] };
  v6: { start: number[]; end: number[]; region: number[] };
}

function v4ToNum(ip: string): number | null {
  const p = ip.split('.');
  if (p.length !== 4) return null;
  let n = 0;
  for (const s of p) {
    const b = Number(s);
    if (!Number.isInteger(b) || b < 0 || b > 255 || s === '') return null;
    n = n * 256 + b;
  }
  return n;
}

/** The first 48 bits of an IPv6 address, as a number (exact: < 2^53). */
function v6Top48(ip: string): number | null {
  if (isIP(ip) !== 6) return null;
  let s = ip.toLowerCase();
  const pct = s.indexOf('%');
  if (pct >= 0) s = s.slice(0, pct);
  // An embedded IPv4 tail only matters past bit 96: drop it to a zero group pair.
  if (s.includes('.')) s = s.replace(/[\d.]+$/, '0:0');
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail !== '' ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  if (groups.length !== 8) return null;
  const g = groups.slice(0, 3).map((x) => Number.parseInt(x || '0', 16));
  if (g.some((x) => !Number.isFinite(x) || x < 0 || x > 0xffff)) return null;
  return (g[0] * 65536 + g[1]) * 65536 + g[2];
}

const REGION_CODE: Record<Region, number> = { eu: 0, us: 1, asia: 2 };

/**
 * Parse registry delegation files ("registry|cc|type|start|value|date|status")
 * into a range table. Only allocated/assigned blocks with a country count.
 */
export function parseDelegations(texts: string[]): RangeTable {
  const v4: Array<[number, number, number]> = [];
  const v6: Array<[number, number, number]> = [];
  for (const text of texts) {
    for (const line of text.split('\n')) {
      if (!line || line[0] === '#') continue;
      const f = line.split('|');
      if (f.length < 7) continue;
      const status = f[6].trim();
      if (status !== 'allocated' && status !== 'assigned') continue;
      const region = regionOfCountry(f[1]);
      if (region === null) continue;
      const code = REGION_CODE[region];
      if (f[2] === 'ipv4') {
        const start = v4ToNum(f[3]);
        const count = Number(f[4]);
        if (start === null || !Number.isInteger(count) || count < 1) continue;
        v4.push([start, start + count - 1, code]);
      } else if (f[2] === 'ipv6') {
        const start = v6Top48(f[3]);
        const prefix = Number(f[4]);
        if (start === null || !Number.isInteger(prefix) || prefix < 1 || prefix > 128) continue;
        const span = prefix >= 48 ? 1 : 2 ** (48 - prefix);
        v6.push([start, start + span - 1, code]);
      }
    }
  }
  const pack = (rows: Array<[number, number, number]>) => {
    rows.sort((a, b) => a[0] - b[0]);
    const out = { start: [] as number[], end: [] as number[], region: [] as number[] };
    for (const [s, e, r] of rows) {
      const k = out.start.length - 1;
      // Adjacent (or overlapping) blocks of the same region become one.
      if (k >= 0 && out.region[k] === r && s <= out.end[k] + 1) {
        if (e > out.end[k]) out.end[k] = e;
        continue;
      }
      out.start.push(s); out.end.push(e); out.region.push(r);
    }
    return out;
  };
  return { v4: pack(v4), v6: pack(v6) };
}

function find(t: RangeTable['v4'], x: number): Region | null {
  let lo = 0;
  let hi = t.start.length - 1;
  let hit = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (t.start[mid] <= x) { hit = mid; lo = mid + 1; } else hi = mid - 1;
  }
  if (hit < 0 || x > t.end[hit]) return null;
  return REGIONS[t.region[hit]] ?? null;
}

/** The region of an address in a table (unknown, private or bad: null). */
export function lookupRegion(table: RangeTable, ip: string | null | undefined): Region | null {
  let a = String(ip ?? '').trim();
  if (a.startsWith('::ffff:') && isIP(a.slice(7)) === 4) a = a.slice(7);
  if (isIP(a) === 4) {
    const n = v4ToNum(a);
    return n === null ? null : find(table.v4, n);
  }
  const top = v6Top48(a);
  return top === null ? null : find(table.v6, top);
}

let table: RangeTable | null = null;
let loadedAt = 0;
let loading: Promise<void> | null = null;
let lastTry = 0;
let fetchImpl: typeof fetch = (...args) => fetch(...args);

async function download(): Promise<void> {
  const texts = await Promise.all(SOURCES.map(async (url) => {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    return res.text();
  }));
  const t = parseDelegations(texts);
  if (t.v4.start.length < 1000) throw new Error('registry files look empty');
  table = t;
  loadedAt = Date.now();
  await mkdir(dirname(cacheFile), { recursive: true, mode: 0o700 });
  const tmp = `${cacheFile}.${process.pid}.${Date.now()}`;
  await writeFile(tmp, JSON.stringify({ at: loadedAt, table: t }), { flag: 'wx', mode: 0o600 });
  await rename(tmp, cacheFile);
}

async function load(): Promise<void> {
  if (!table) {
    try {
      const c = JSON.parse(await readFile(cacheFile, 'utf8')) as { at: number; table: RangeTable };
      if (c?.table?.v4?.start?.length) { table = c.table; loadedAt = c.at; }
    } catch { /* no cache yet */ }
  }
  if (!table || Date.now() - loadedAt > REFRESH_MS) await download();
}

/**
 * Start loading the registry data (from the cache file, else the registries)
 * when it is missing or a week old. Never throws; at most one load at a time,
 * and after a failure not again for an hour.
 */
export function warmRegionData(): Promise<void> {
  const stale = !table || Date.now() - loadedAt > REFRESH_MS;
  if (!stale || loading || Date.now() - lastTry < RETRY_MS) return loading ?? Promise.resolve();
  lastTry = Date.now();
  loading = load()
    .catch((err) => console.warn('[GpuRelay] address regions not loaded', err instanceof Error ? err.message : err))
    .finally(() => { loading = null; });
  return loading;
}

/** The region of a streamer's address, or null (unknown, or the data is not loaded yet). */
export function regionOfAddress(ip: string | null | undefined): Region | null {
  void warmRegionData();
  return table ? lookupRegion(table, ip) : null;
}

// ── test hooks ───────────────────────────────────────────────────────────────

export function _setRegionTableForTests(t: RangeTable | null): void {
  table = t;
  loadedAt = t ? Date.now() : 0;
  lastTry = t ? 0 : Date.now();
}

export function _setRegionFetchForTests(fn: typeof fetch | null, file?: string): void {
  fetchImpl = fn ?? ((...args) => fetch(...args));
  if (file) cacheFile = file;
  table = null; loadedAt = 0; lastTry = 0; loading = null;
}
