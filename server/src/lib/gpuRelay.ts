import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { config } from '../config.js';
import { getUserStatus } from './users.js';
import { getLiveDb } from './mongoDb.js';
import {
  hashStreamSecret, verifyStreamSecret, encryptStreamSecret, decryptStreamSecret,
} from './streamSecrets.js';
import * as vast from './vastClient.js';
import { regionOfAddress, regionOfCountry, countriesOf, countriesNotOf, type Region } from './relayRegions.js';
import type { Collection } from 'mongodb';
import type { VastOffer, VastInstance, VastVolume, CreateInstanceOptions } from './vastClient.js';

/**
 * GPU relay for OBS streams (owner, 2026-12-14).
 *
 * An eligible streamer gets a rented vast.ai GPU box ("node"). Streamers share
 * boxes: a running box in the streamer's region with room (fewer than
 * GPU_RELAY_STREAMS_PER_BOX streamers on it) is used before a new one is
 * rented. When OBS connects to /whip/<owner>/<slug> and the node is ready,
 * headlessStreams.ts hands OBS's offer to the node instead of the ingress:
 *
 *   OBS ──WHIP──> node: MediaMTX (jitter buffer, NACK close to the streamer)
 *                  └─ ffmpeg: decode, NVENC re-encode (CBR, 2 s keyframes), Opus
 *                       └──WHIP──> this API /whip/_relay/<rid> ──> ingress
 *
 * The node never gets a LiveKit key: it publishes to our relay route with its
 * own node token, and this server forwards that offer to the ingress, which
 * already belongs to the stream. Nothing here may stop a stream: no ready node,
 * a node that does not answer, or the relay switched off all mean OBS goes to
 * the ingress directly, as before.
 *
 * Lifecycle of a node: renting → booting → ready → (destroying). It is rented
 * when the streamer opens the OBS dock or the studio's OBS source (POST
 * /gpu-relay/warm), or at an OBS connect that found no ready node (the stream
 * then goes direct, a reconnect uses the node). Ready = the box called
 * /gpu-relay/node/ready AND we reached its WHIP port. A node without a stream
 * is destroyed GPU_RELAY_IDLE_MIN after its last use. A box that does not come
 * up in GPU_RELAY_BOOT_TIMEOUT_MIN is destroyed and the next offer tried
 * (some hosts never start the container).
 *
 * Regions (GPU_RELAY_REGIONS): boxes are rented near the streamer (eu, us,
 * asia; lib/relayRegions.ts tells a streamer's region from their address), so
 * the bad part of a home connection is short and the box crosses the ocean
 * over a data centre's line.
 *
 * Home machines (GPU_RELAY_HOMES): on a few good, cheap machines per region we
 * keep a small vast volume holding the box's packages and binaries. A box
 * rented on a home mounts it and skips the downloads (about a minute to ready
 * instead of several). Homes come first when renting; a region with fewer
 * homes than wanted makes the next suitable machine one (the volume is made
 * with the box). A home that fails, is never free when needed, or goes unused
 * for GPU_RELAY_HOME_IDLE_DAYS is given up and its volume deleted.
 *
 * Multi-GPU hosts: NVIDIA's encoder in a container that got one GPU of several
 * fails ("unsupported device", driver >= 565, still in 610). The node preloads
 * gpu-relay-node/nvenc_onegpu.c, which hides the host's other GPUs from it.
 *
 * Node records live in Mongo (`gpu-relay-nodes`) so a restart finds its boxes
 * again; at start every box with our label that has no record is destroyed.
 */

export type NodePhase = 'renting' | 'booting' | 'ready' | 'failed' | 'destroying';
/** A region, or 'any' while GPU_RELAY_REGIONS is empty (one pool). */
export type PoolRegion = Region | 'any';

export interface RelayNode {
  id: string;
  /** The streamer whose need rented it (others may share it). */
  owner: string;
  region: PoolRegion;
  phase: NodePhase;
  instanceId: number | null;
  machineId: number | null;
  offerId: number | null;
  gpu: string;
  location: string;
  /** Rent plus the host's bandwidth charges for one stream, USD per hour. */
  usdHour: number;
  cpuCores: number;
  ip: string | null;
  whipPort: number | null;
  udpPort: number | null;
  pubUser: string;
  pubPass: string;
  tokenHash: string;
  /** Only between creation and the rent; never stored. */
  token: string | null;
  encoder: string | null;
  /** The box reported its setup finished (POST /gpu-relay/node/ready). */
  calledBack: boolean;
  /** The home machine whose volume the box mounts (its machine id), or null. */
  home: number | null;
  /** The volume came with this rent ('created') or was an existing home's ('attached'). */
  volume: 'attached' | 'created' | null;
  /** What the volume did for the box's setup (none, hit, filled), as it reported. */
  cache: string | null;
  /** Qualities per stream the box sends (3: simulcast + HLS files; 1: as before), as it reported. */
  layers: number | null;
  /** GPU encodes the box runs at once (GeForce: 8 for the machine), as it measured. */
  sessions: number | null;
  createdAt: number;
  phaseAt: number;
  rentedAt: number | null;
  lastUsedAt: number;
  lastCheckAt: number;
  attempts: number;
  /** Streams the box failed (refused, or never published) since it last carried one; two and it is replaced. */
  strikes: number;
  /** Since when the box (after reporting ready) has not answered on its WHIP port. */
  unreachableSince: number | null;
  /** Round trip from this server to the box, ms (best of a few probes). */
  rttMs: number | null;
  /** Checks in a row in which vast said the ready box was not running. */
  lostChecks: number;
  error: string | null;
}

/** Which OBS path the leg serves: a template (headless) stream or the studio's OBS source. */
export type RelayLegKind = 'template' | 'studio';

interface RelayLeg {
  rid: string;
  nodeId: string;
  owner: string;
  roomName: string;
  streamKey: string;
  kind: RelayLegKind;
  /**
   * The box sends this stream in one quality: a studio's OBS source (the
   * studio re-encodes it into its own canvas anyway) or a stream whose ingress
   * re-encodes (LiveKit's ingress takes simulcast only when it forwards).
   */
  single: boolean;
  /** The ingress WHIP resource the box's ffmpeg publishes to. */
  ingressResourceUrl: string | null;
  encoder: string | null;
  createdAt: number;
  /** When the box's ffmpeg first published into the ingress (null: not yet). */
  publishedAt: number | null;
}

const nodes = new Map<string, RelayNode>();
/** The node records are loaded (startGpuRelay): a node not in `nodes` is not ours. */
let nodesLoaded = false;
/** Each streamer's box, and when they last used it (warm-up, stream). */
const assigned = new Map<string, { nodeId: string; at: number }>();
const legs = new Map<string, RelayLeg>();
/** vast machine ids that failed us recently → until when to skip them. */
const badMachines = new Map<number, number>();
/** Nodes with a rent or check in flight (one at a time per node). */
const busy = new Set<string>();

const TICK_MS = 10_000;
const READY_CHECK_MS = 60_000;
const FAILED_KEEP_MS = 3 * 60_000;
const BAD_MACHINE_MS = 24 * 60 * 60_000;
const MAX_ATTEMPTS = 4;
/** Offers pinged before renting (GPU_RELAY_MAX_RTT_MS set). */
const PING_OFFERS = 8;
/** A leg the box never published into, closed after this long, counts against the box. */
const NEVER_PUBLISHED_MS = 60_000;
/** A box that reported ready but whose WHIP port we can't reach this long is dropped. */
const UNREACHABLE_MS = 60_000;
/** An x264 fallback needs this many cores; with fewer the box must have NVENC. */
const X264_MIN_CORES = 8;
const NODE_IMAGE = 'nvidia/cuda:12.4.1-base-ubuntu22.04';
/** GPUs without a video encoder. */
const NO_NVENC_GPU = /\b(A100|A800|H100|H800|H200|GH200|B100|B200|A30|MI\d+)\b/i;
const MIN_DRIVER_MAJOR = 570;
const COLLECTION = 'gpu-relay-nodes';
const RENTS_COLLECTION = 'gpu-relay-rents';
const HOMES_COLLECTION = 'gpu-relay-homes';
/** Where a home's volume is mounted in the box, and our folder on it. */
const HOME_MOUNT = '/data';
const HOME_CACHE_DIR = '/data/relay-cache';
/** A home that had no free GPU this many times in a row when we needed one is given up. */
const HOME_MAX_MISSES = 20;
/** A home that failed us this many times (boxes on it no good) is given up. */
const HOME_MAX_FAILURES = 2;
/** A new home whose volume vast never lists within this time is forgotten. */
const HOME_PENDING_MS = 60 * 60_000;
/** Homes need a reliable host. */
const HOME_MIN_RELIABILITY = 0.98;
/** No boxes in these countries (the national firewall makes the onward leg unreliable). */
const NO_BOX_COUNTRIES = ['CN'];
/** In the offers we ping, 100 ms of round trip weigh like this much USD per hour. */
const USD_PER_100_MS = 0.03;
/** Without a round-trip limit, an offer that does not answer the ping is ordered as if this far. */
const NO_LIMIT_SILENT_MS = 100;
/** How often all our labelled boxes are checked against our records. */
const STRAY_SWEEP_MS = 10 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/**
 * Every box we rented, for the money guards (GPU_RELAY_MAX_USD_DAY,
 * GPU_RELAY_MAX_RENTS_PER_DAY): its hourly price and when it ran. Kept in
 * Mongo (when there is one) so a restart still knows today's spend.
 */
export interface RentRecord {
  _id: number; // vast instance id
  nodeId: string;
  owner: string;
  usdHour: number;
  rentedAt: number;
  endedAt: number | null;
  /** Set when the box is gone: Mongo drops the record two days later (TTL). */
  expireAt?: Date;
}
const rents = new Map<number, RentRecord>();
let lastStraySweep = 0;

let timer: ReturnType<typeof setInterval> | null = null;
let ticking = false;

const log = {
  info: (msg: string, detail?: Record<string, unknown>) => console.log(`[GpuRelay] ${msg}`, detail ? JSON.stringify(detail) : ''),
  warn: (msg: string, err?: unknown) => console.warn(`[GpuRelay] ${msg}`, err instanceof Error ? err.message : (err ?? '')),
};

// ── switches ─────────────────────────────────────────────────────────────────

export function relayEnabled(): boolean {
  return config.GPU_RELAY_MODE !== 'off' && config.VAST_API_KEY !== '';
}

/** A GPU_RELAY_USERS account while the relay is on: may also use OBS without Pro. */
export function isRelayTestUser(owner: string): boolean {
  return relayEnabled() && config.GPU_RELAY_USERS.has(owner.toLowerCase());
}

export function isRelayEligible(owner: string, premium: boolean): boolean {
  if (!relayEnabled()) return false;
  if (config.GPU_RELAY_USERS.has(owner.toLowerCase())) return true;
  return config.GPU_RELAY_MODE === 'pro' && premium;
}

// ── regions ──────────────────────────────────────────────────────────────────

export function regionsOn(): boolean {
  return config.GPU_RELAY_REGIONS.length > 0;
}

/** The region boxes go to when we do not know the streamer's: the first listed. */
export function defaultRegion(): PoolRegion {
  return regionsOn() ? config.GPU_RELAY_REGIONS[0].region : 'any';
}

/** The farthest round trip (ms) a box in the region may be from this server, 0 = no limit. */
export function maxRttFor(region: PoolRegion): number {
  if (region === 'any') return config.GPU_RELAY_MAX_RTT_MS;
  return config.GPU_RELAY_REGIONS.find((r) => r.region === region)?.maxRttMs ?? 0;
}

/** The streamer's region from their address; unknown or not rented in: the default. */
export function streamerRegion(ip?: string | null): PoolRegion {
  if (!regionsOn()) return 'any';
  // One region: everyone goes there, no address lists needed (none downloaded).
  if (config.GPU_RELAY_REGIONS.length === 1) return defaultRegion();
  const r = ip ? regionOfAddress(ip) : null;
  return r && config.GPU_RELAY_REGIONS.some((x) => x.region === r) ? r : defaultRegion();
}

export function relayPublicBase(): string {
  if (config.GPU_RELAY_PUBLIC_BASE) return config.GPU_RELAY_PUBLIC_BASE.replace(/\/+$/, '');
  return config.PUBLIC_WHIP_BASE.replace(/\/+$/, '').replace(/\/whip$/, '');
}

// ── offers ───────────────────────────────────────────────────────────────────

/** GB one stream moves per hour in each direction (video plus ~160 kbps audio/overhead). */
export function streamGbPerHour(kbps = config.GPU_RELAY_VIDEO_KBPS): number {
  return ((kbps + 160) * 3600) / 8 / 1_000_000;
}

/** What an offer really costs per hour with one stream: rent + traffic in + traffic out. */
export function offerUsdHour(o: VastOffer, kbps = config.GPU_RELAY_VIDEO_KBPS): number {
  const gb = streamGbPerHour(kbps);
  return o.dph_total + gb * Math.max(0, o.inet_up_cost ?? 0) + gb * Math.max(0, o.inet_down_cost ?? 0);
}

function countryOf(geo: string | null | undefined): string {
  const m = /,\s*([A-Za-z]{2})\s*$/.exec(geo ?? '');
  return m ? m[1].toUpperCase() : '';
}

function driverMajor(v: string | undefined): number {
  const n = Number.parseInt(String(v ?? '').split('.')[0], 10);
  return Number.isFinite(n) ? n : 0;
}

/**
 * The vast search: one GPU, verified, fast enough uplink, room for our two
 * ports; in the region's countries, and only on the given machines (homes)
 * when there are some.
 */
export function offerQuery(region: PoolRegion = 'any', machines?: number[]): Record<string, unknown> {
  const where: Record<string, unknown> = {};
  if (region === 'eu') where.geolocation = { notin: [...countriesNotOf('eu'), ...NO_BOX_COUNTRIES] };
  else if (region !== 'any') where.geolocation = { in: countriesOf(region).filter((c) => !NO_BOX_COUNTRIES.includes(c)) };
  if (machines) where.machine_id = { in: machines };
  return {
    ...where,
    verified: { eq: true },
    external: { eq: false },
    rentable: { eq: true },
    rented: { eq: false },
    num_gpus: { eq: 1 },
    direct_port_count: { gte: 4 },
    inet_up: { gte: 100 },
    inet_down: { gte: 100 },
    reliability2: { gte: 0.97 },
    cpu_cores_effective: { gte: 4 },
    dph_total: { lte: config.GPU_RELAY_MAX_USD_HOUR },
    order: [['dph_total', 'asc']],
    type: 'on-demand',
    limit: 300,
    allocated_storage: 16,
  };
}

/** Usable offers (in the region), cheapest real cost first. */
export function rankOffers(offers: VastOffer[], now = Date.now(), region: PoolRegion = 'any'): VastOffer[] {
  const countries = config.GPU_RELAY_COUNTRIES;
  return offers
    .filter((o) => {
      if (NO_NVENC_GPU.test(o.gpu_name ?? '')) return false;
      if (driverMajor(o.driver_version) < MIN_DRIVER_MAJOR) return false;
      const cc = countryOf(o.geolocation);
      if (NO_BOX_COUNTRIES.includes(cc)) return false;
      if (region !== 'any' && regionOfCountry(cc) !== region) return false;
      if (countries.length > 0 && !countries.includes(cc)) return false;
      const bad = badMachines.get(o.machine_id);
      if (bad && bad > now) return false;
      return offerUsdHour(o) <= config.GPU_RELAY_MAX_USD_HOUR;
    })
    .sort((a, b) => offerUsdHour(a) - offerUsdHour(b) || (b.reliability2 ?? 0) - (a.reliability2 ?? 0));
}

// ── node records ─────────────────────────────────────────────────────────────

interface NodeDoc extends Omit<RelayNode, 'pubPass' | 'token'> {
  _id: string;
  pubPassEnc: string;
}

async function nodeCollection() {
  const db = await getLiveDb();
  return db ? db.collection<NodeDoc>(COLLECTION) : null;
}

async function persist(n: RelayNode): Promise<void> {
  try {
    const col = await nodeCollection();
    if (!col) return;
    const { pubPass, token: _token, ...rest } = n;
    await col.replaceOne({ _id: n.id }, { ...rest, pubPassEnc: encryptStreamSecret(pubPass) }, { upsert: true });
  } catch (err) {
    log.warn(`saving node ${n.id} failed`, err);
  }
}

async function forget(n: RelayNode): Promise<void> {
  nodes.delete(n.id);
  for (const [owner, a] of assigned) if (a.nodeId === n.id) assigned.delete(owner);
  try {
    const col = await nodeCollection();
    await col?.deleteOne({ _id: n.id });
  } catch (err) {
    log.warn(`deleting node record ${n.id} failed`, err);
  }
}

let rentCol: Collection<RentRecord> | null = null;
async function rentCollection(): Promise<Collection<RentRecord> | null> {
  if (rentCol) return rentCol;
  const db = await getLiveDb();
  if (!db) return null;
  const c = db.collection<RentRecord>(RENTS_COLLECTION);
  // Only the last day counts; a finished rent goes two days after it ended.
  await c.createIndex({ expireAt: 1 }, { expireAfterSeconds: 0 }).catch(() => undefined);
  rentCol = c;
  return c;
}

async function recordRent(r: RentRecord): Promise<void> {
  rents.set(r._id, r);
  try {
    await (await rentCollection())?.replaceOne({ _id: r._id }, r, { upsert: true });
  } catch (err) {
    log.warn(`saving rent ${r._id} failed`, err);
  }
}

/** The box is gone: its cost stops counting. What it cost, roughly (USD). */
async function endRent(instanceId: number, now = Date.now()): Promise<number | null> {
  const r = rents.get(instanceId);
  if (!r) return null;
  if (r.endedAt === null) {
    r.endedAt = now;
    try {
      await (await rentCollection())?.updateOne({ _id: instanceId }, { $set: { endedAt: now, expireAt: new Date(now + 2 * DAY_MS) } });
    } catch (err) {
      log.warn(`saving the end of rent ${instanceId} failed`, err);
    }
  }
  return Math.round(rentCostUsd(r, 0, r.endedAt ?? now) * 1000) / 1000;
}

/** What a box cost between `from` and `to` (a box still running counts up to `to`). */
export function rentCostUsd(r: Pick<RentRecord, 'usdHour' | 'rentedAt' | 'endedAt'>, from: number, to: number): number {
  const start = Math.max(r.rentedAt, from);
  const end = Math.min(r.endedAt ?? to, to);
  return end > start ? (r.usdHour * (end - start)) / 3_600_000 : 0;
}

/** Estimated spend on boxes in the last 24 hours, USD. */
export function spentLastDayUsd(now = Date.now()): number {
  let usd = 0;
  for (const r of rents.values()) usd += rentCostUsd(r, now - DAY_MS, now);
  return usd;
}

/**
 * Why no box may be rented for `owner` now (a money guard), or null. Boxes
 * being rented count as rented: two streamers starting at once must not both
 * get the last place.
 */
export function rentBlockedBy(owner: string, self?: RelayNode, now = Date.now()): 'busy' | 'budget' | 'daily_limit' | null {
  let boxes = 0;
  for (const x of nodes.values()) {
    if (x !== self && (x.instanceId !== null || x.phase === 'renting')) boxes++;
  }
  if (boxes >= config.GPU_RELAY_MAX_BOXES) return 'busy';
  if (spentLastDayUsd(now) >= config.GPU_RELAY_MAX_USD_DAY) return 'budget';
  let mine = 0;
  for (const r of rents.values()) if (r.owner === owner && r.rentedAt > now - DAY_MS) mine++;
  if (mine >= config.GPU_RELAY_MAX_RENTS_PER_DAY) return 'daily_limit';
  return null;
}

// ── home machines (volumes) ──────────────────────────────────────────────────

/** A machine where we keep a volume with the box's tools (GPU_RELAY_HOMES). */
export interface Home {
  _id: number; // vast machine id
  region: PoolRegion;
  /** Our volume there; null until vast lists the one made with a box. */
  volumeId: number | null;
  name: string;
  sizeGb: number;
  usdGbMonth: number;
  gpu: string;
  location: string;
  createdAt: number;
  /** Last rent on it, or last stream a box on it carried. */
  lastUsedAt: number;
  /** Rents in its region in a row that found no free GPU on it. */
  misses: number;
  /** Boxes on it that were no good, since the last one that carried a stream. */
  failures: number;
}
const homes = new Map<number, Home>();

let homeCol: Collection<Home> | null = null;
async function homeCollection(): Promise<Collection<Home> | null> {
  if (homeCol) return homeCol;
  const db = await getLiveDb();
  if (!db) return null;
  homeCol = db.collection<Home>(HOMES_COLLECTION);
  return homeCol;
}

async function saveHome(h: Home): Promise<void> {
  homes.set(h._id, h);
  try {
    await (await homeCollection())?.replaceOne({ _id: h._id }, h, { upsert: true });
  } catch (err) {
    log.warn(`saving home ${h._id} failed`, err);
  }
}

async function dropHome(h: Home): Promise<void> {
  homes.delete(h._id);
  try {
    await (await homeCollection())?.deleteOne({ _id: h._id });
  } catch (err) {
    log.warn(`deleting home record ${h._id} failed`, err);
  }
}

/** How many homes the region should have (none in a region we do not rent in). */
export function homeTarget(region: PoolRegion): number {
  if (region === 'any' || !config.GPU_RELAY_REGIONS.some((r) => r.region === region)) return 0;
  return config.GPU_RELAY_HOMES[region] ?? 0;
}

function volumePrefix(): string {
  return `${config.GPU_RELAY_LABEL.replace(/-/g, '_')}_home_`;
}

/**
 * Our volumes are named `<label>_home_<region>_<machine id>` (vast allows
 * letters, digits and _): the name alone says whose, where and on which
 * machine, so a volume made by hand on a chosen machine becomes a home too.
 */
export function homeVolumeName(machineId: number, region: PoolRegion): string {
  return `${volumePrefix()}${region}_${machineId}`;
}

/** The region and machine in one of our volume names, or null when the volume is not ours. */
export function parseHomeVolumeName(name: string | null | undefined): { region: Region; machineId: number } | null {
  const v = String(name ?? '');
  if (!v.startsWith(volumePrefix())) return null;
  const m = /^(eu|us|asia)_(\d{1,12})$/.exec(v.slice(volumePrefix().length));
  if (!m) return null;
  const id = Number(m[2]);
  return Number.isSafeInteger(id) && id > 0 ? { region: m[1] as Region, machineId: id } : null;
}

export function machineOfVolumeName(name: string | null | undefined): number | null {
  return parseHomeVolumeName(name)?.machineId ?? null;
}

/** Volume storage on the offer's machine, USD per GB per month (null: no volume can be made there). */
export function volumeUsdGbMonth(o: VastOffer): number | null {
  if (!o.avail_vol_ask_id || !o.avail_vol_dph || o.avail_vol_dph <= 0) return null;
  return o.avail_vol_dph * 730;
}

/** The offer's machine would make a good home: room for the volume, cheap storage, a reliable host. */
export function canBeHome(o: VastOffer): boolean {
  const price = volumeUsdGbMonth(o);
  return price !== null && price <= config.GPU_RELAY_HOME_MAX_USD_GB_MONTH
    && (o.avail_vol_size ?? 0) >= config.GPU_RELAY_HOME_GB
    && (o.reliability2 ?? 0) >= HOME_MIN_RELIABILITY;
}

/** A box of ours (being rented, or not yet destroyed) holds the home's volume. */
function homeInUse(machineId: number): boolean {
  for (const n of nodes.values()) {
    if (n.home === machineId && (n.instanceId !== null || n.phase === 'renting')) return true;
  }
  return false;
}

function homesIn(region: PoolRegion): Home[] {
  return [...homes.values()].filter((h) => h.region === region);
}

/** The region's homes a box could go to now: volume known, not in use, machine not benched. */
function freeHomes(region: PoolRegion, now: number): Home[] {
  return homesIn(region).filter((h) => h.volumeId !== null && !homeInUse(h._id) && !((badMachines.get(h._id) ?? 0) > now));
}

function setPhase(n: RelayNode, phase: NodePhase, error: string | null = n.error): void {
  n.phase = phase;
  n.phaseAt = Date.now();
  n.error = error;
}

function labelFor(id: string): string {
  return `${config.GPU_RELAY_LABEL}:${id}`;
}

/** Our node id from a vast label, or null when the label is not ours. */
export function nodeIdFromLabel(label: string | null | undefined): string | null {
  const [prefix, id, ...rest] = String(label ?? '').split(':');
  if (prefix !== config.GPU_RELAY_LABEL || !id || rest.length > 0) return null;
  return id;
}

function newNode(owner: string, region: PoolRegion): RelayNode {
  const now = Date.now();
  const token = randomBytes(32).toString('base64url');
  return {
    id: randomBytes(9).toString('base64url').replace(/[^A-Za-z0-9]/g, 'x'),
    owner,
    region,
    phase: 'renting',
    instanceId: null, machineId: null, offerId: null,
    gpu: '', location: '', usdHour: 0, cpuCores: 0,
    ip: null, whipPort: null, udpPort: null,
    pubUser: `obs${randomBytes(6).toString('hex')}`,
    pubPass: randomBytes(24).toString('base64url'),
    tokenHash: hashStreamSecret(token),
    token,
    encoder: null,
    calledBack: false,
    home: null, volume: null, cache: null, layers: null, sessions: null,
    createdAt: now, phaseAt: now, rentedAt: null, lastUsedAt: now, lastCheckAt: 0,
    attempts: 0, strikes: 0, unreachableSince: null, rttMs: null, lostChecks: 0, error: null,
  };
}

// ── the box's setup ──────────────────────────────────────────────────────────

/**
 * vast's onstart script: install the basics, fetch the watchdog and our setup
 * script from this API (retrying: the API may not be reachable yet), start the
 * watchdog (gpu-relay-node/watchdog.sh: the box destroys itself once this API
 * stops wanting it or stops answering) and run the setup. A box that cannot
 * get them within 15 minutes destroys itself with vast's instance key.
 * Everything it needs comes in the container env (instanceEnv).
 */
export const ONSTART = [
  '#!/bin/bash',
  '# 3Speak GPU relay node: fetch the watchdog and the setup from the API, run them.',
  'exec >>/root/relay-boot.log 2>&1',
  'echo "== boot $(date -u)"',
  'export DEBIAN_FRONTEND=noninteractive',
  '# On a home machine our volume holds the packages an earlier box downloaded.',
  'C=${RELAY_CACHE_DIR:-}',
  'OS=$(. /etc/os-release 2>/dev/null; echo "${VERSION_CODENAME:-os}")',
  'if [ -n "$C" ] && mkdir -p "$C/apt-$OS/partial" "$C/apt-build-$OS/partial" 2>/dev/null && [ -w "$C" ]; then echo "cache: $C"; else C=; fi',
  'if [ -n "$C" ] && ls "$C/apt-$OS"/*.deb >/dev/null 2>&1 && dpkg -i "$C/apt-$OS"/*.deb >/dev/null 2>&1 && command -v curl >/dev/null; then',
  '  echo "packages from the volume"',
  'else',
  '  for i in $(seq 1 8); do',
  '    apt-get update -qq && apt-get install -y -qq --no-install-recommends ${C:+-o Dir::Cache::Archives=$C/apt-$OS} curl ca-certificates xz-utils >/dev/null \\',
  '      && apt-get install -y -qq --no-install-recommends ${C:+-o Dir::Cache::Archives=$C/apt-build-$OS} gcc libc6-dev >/dev/null && break',
  '    sleep 15',
  '  done',
  'fi',
  'mkdir -p /opt/relay',
  'end=$((SECONDS + ${RELAY_BOOT_FETCH_SEC:-900}))',
  'until curl -fsS --max-time 20 "$RELAY_PUBLIC_BASE/gpu-relay/node/watchdog.sh" -o /opt/relay/watchdog.sh && curl -fsS --max-time 20 "$RELAY_PUBLIC_BASE/gpu-relay/node/bootstrap.sh" -o /root/relay-bootstrap.sh; do',
  '  if [ $SECONDS -ge $end ]; then',
  '    echo "no setup from the API: this box destroys itself"',
  '    I=$(printf %s "${CONTAINER_ID:-}" | tr -cd 0-9)',
  '    for i in $(seq 1 30); do curl -s --max-time 30 -X DELETE -H "Authorization: Bearer ${CONTAINER_API_KEY:-$(cat /root/.vast_api_key 2>/dev/null)}" "${RELAY_VAST_API:-https://console.vast.ai/api/v0}/instances/$I/" | grep -Eq \'"success" *: *true\' && exit 0; sleep 60; done',
  '    exit 1',
  '  fi',
  '  sleep 10',
  'done',
  'nohup setsid bash /opt/relay/watchdog.sh >>/root/relay-watchdog.log 2>&1 </dev/null &',
  'exec bash /root/relay-bootstrap.sh',
  '',
].join('\n');

function instanceEnv(n: RelayNode, cache = false): Record<string, string> {
  if (!n.token) throw new Error('node token gone');
  return {
    // A home's volume: the box takes its tools from there and leaves new ones.
    ...(cache ? { RELAY_CACHE_DIR: HOME_CACHE_DIR } : {}),
    // Identity ports (>= 70000): vast picks a free port and maps it to the
    // SAME number inside, so what MediaMTX advertises is what OBS reaches.
    '-p 70000:70000/udp': '1',
    '-p 70001:70001': '1',
    // The CUDA base image asks the NVIDIA runtime for compute+utility only;
    // NVENC/NVDEC (libnvidia-encode, libnvcuvid) come with "video".
    NVIDIA_DRIVER_CAPABILITIES: 'all',
    RELAY_NODE_ID: n.id,
    RELAY_NODE_TOKEN: n.token,
    RELAY_PUB_USER: n.pubUser,
    RELAY_PUB_PASS: n.pubPass,
    RELAY_PUBLIC_BASE: relayPublicBase(),
    RELAY_VIDEO_KBPS: String(config.GPU_RELAY_VIDEO_KBPS),
  };
}

function instanceOptions(n: RelayNode, volume?: CreateInstanceOptions['volume']): CreateInstanceOptions {
  return {
    image: NODE_IMAGE,
    disk: 16,
    label: labelFor(n.id),
    env: instanceEnv(n, Boolean(volume)),
    onstart: ONSTART,
    runtype: 'ssh_direc ssh_proxy',
    ...(volume ? { volume } : {}),
  };
}

/** The WHIP (tcp) and media (udp) identity ports of a running instance. */
export function nodePorts(inst: Pick<VastInstance, 'ports'>): { whip: number; udp: number } | null {
  let whip = 0;
  let udp = 0;
  for (const [key, maps] of Object.entries(inst.ports ?? {})) {
    const [num, proto] = key.split('/');
    const inside = Number(num);
    const outside = Number(maps?.[0]?.HostPort);
    // Identity mapping only (inside == outside): that is the pair we asked for.
    if (!Number.isInteger(inside) || inside !== outside || inside === 22) continue;
    if (proto === 'udp') udp = inside;
    else if (proto === 'tcp') whip = inside;
  }
  return whip && udp ? { whip, udp } : null;
}

// ── renting and watching ─────────────────────────────────────────────────────

/**
 * Round trip to an address in ms (ICMP, best of three), or null when it does
 * not answer or ping is missing. Offers carry the host's address before we
 * rent, so far-away boxes can be skipped for free.
 */
function systemPing(ip: string): Promise<number | null> {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile('ping', ['-n', '-q', '-c', '3', '-i', '0.2', '-W', '2', ip], { timeout: 6000 }, (_err, stdout) => {
      const m = /= ([\d.]+)\//.exec(String(stdout ?? ''));
      resolve(m ? Math.round(Number(m[1])) : null);
    });
  });
}
let pingImpl: (ip: string) => Promise<number | null> = systemPing;

/**
 * Ping the home offers and the first others: drop the ones that answer from
 * farther than the region allows (silent ones stay), and order each group by
 * price plus round trip (USD_PER_100_MS; a silent one counts as at the
 * limit, or as NO_LIMIT_SILENT_MS without one). Homes stay in front: a box
 * there is ready in about a minute. Without a limit nothing is dropped, but
 * the order still weighs the round trip: the cheapest offer is often a host
 * with a poor line (one in California answered from 200 ms and more, with
 * every connection as slow, and its viewers' HLS stalled for seconds).
 */
async function nearOffers(homeOffers: VastOffer[], others: VastOffer[], region: PoolRegion): Promise<VastOffer[]> {
  const limit = maxRttFor(region);
  const max = limit > 0 ? limit : NO_LIMIT_SILENT_MS;
  const head = others.slice(0, PING_OFFERS);
  const pinged = [...homeOffers, ...head];
  const rtts = await Promise.all(pinged.map((o) => (o.public_ipaddr ? pingImpl(o.public_ipaddr.trim()).catch(() => null) : Promise.resolve(null))));
  const rttOf = new Map<VastOffer, number | null>(pinged.map((o, i) => [o, rtts[i]]));
  const near = (o: VastOffer) => {
    const rtt = rttOf.get(o) ?? null;
    if (limit > 0 && rtt !== null && rtt > limit) {
      log.info('skipping a far-away offer', { offer: o.id, location: o.geolocation, rttMs: rtt });
      return false;
    }
    return true;
  };
  const score = (o: VastOffer) => offerUsdHour(o) + ((rttOf.get(o) ?? max) / 100) * USD_PER_100_MS;
  const byScore = (a: VastOffer, b: VastOffer) => score(a) - score(b);
  return [...homeOffers.filter(near).sort(byScore), ...head.filter(near).sort(byScore), ...others.slice(PING_OFFERS)];
}

/**
 * The region's homes with a free GPU (cheapest offer each); a home without
 * one counts a miss (HOME_MAX_MISSES in a row and it is given up).
 */
async function homeOffersFor(region: PoolRegion, now: number): Promise<VastOffer[]> {
  const free = freeHomes(region, now);
  if (free.length === 0) return [];
  const ids = free.map((h) => h._id);
  let found: VastOffer[];
  try {
    found = await vast.searchOffers(offerQuery(region, ids));
  } catch (err) {
    log.warn('home offer search failed', err);
    return [];
  }
  const ranked = rankOffers(found, now, region).filter((o) => ids.includes(o.machine_id));
  const one = ranked.filter((o, i) => ranked.findIndex((x) => x.machine_id === o.machine_id) === i);
  for (const h of free) {
    if (!one.some((o) => o.machine_id === h._id)) {
      h.misses += 1;
      await saveHome(h);
    }
  }
  return one;
}

async function rent(n: RelayNode): Promise<void> {
  n.attempts += 1;
  setPhase(n, 'renting');
  const blocked = rentBlockedBy(n.owner, n);
  if (blocked) {
    log.warn(`no box for ${n.owner}: ${blocked}`, { spentLastDayUsd: Math.round(spentLastDayUsd() * 100) / 100 });
    return failNode(n, blocked);
  }
  const now = Date.now();
  let offers: VastOffer[];
  try {
    const others = rankOffers(await vast.searchOffers(offerQuery(n.region)), now, n.region);
    const homeOffers = await homeOffersFor(n.region, now);
    const atHomes = new Set(homeOffers.map((o) => o.machine_id));
    offers = await nearOffers(homeOffers, others.filter((o) => !atHomes.has(o.machine_id)), n.region);
  } catch (err) {
    log.warn(`offer search failed for node ${n.id}`, err);
    return failNode(n, 'vast_unavailable');
  }
  for (const o of offers.slice(0, 5)) {
    // A home's volume goes with the box; a region short of homes makes this
    // machine one when it is good enough (the volume comes with the box).
    const home = homes.get(o.machine_id);
    let volume: CreateInstanceOptions['volume'];
    let kind: RelayNode['volume'] = null;
    if (home && home.volumeId !== null && !homeInUse(home._id)) {
      volume = { attach: home.volumeId, mountPath: HOME_MOUNT };
      kind = 'attached';
    } else if (!home && homesIn(n.region).length < homeTarget(n.region) && canBeHome(o) && o.avail_vol_ask_id) {
      volume = { create: o.avail_vol_ask_id, sizeGb: config.GPU_RELAY_HOME_GB, name: homeVolumeName(o.machine_id, n.region), mountPath: HOME_MOUNT };
      kind = 'created';
    }
    // Claimed before the call: a rent at the same moment leaves the volume alone.
    n.home = kind ? o.machine_id : null;
    let id: number | null = null;
    try {
      id = await vast.createInstance(o.id, instanceOptions(n, volume));
    } catch (err) {
      log.warn(`rent of offer ${o.id}${kind ? ` (volume ${kind})` : ''} failed`, err);
      if (kind) {
        // What vast refused may be the volume part: the same offer without it.
        kind = null;
        n.home = null;
        try { id = await vast.createInstance(o.id, instanceOptions(n)); } catch (err2) { log.warn(`rent of offer ${o.id} failed`, err2); }
      }
    }
    if (id === null) {
      n.home = null;
      continue;
    }
    n.instanceId = id;
    n.offerId = o.id;
    n.machineId = o.machine_id;
    n.gpu = o.gpu_name;
    n.location = o.geolocation ?? '';
    n.usdHour = Math.round(offerUsdHour(o) * 1000) / 1000;
    n.cpuCores = o.cpu_cores_effective ?? 0;
    n.rentedAt = Date.now();
    n.volume = kind;
    n.ip = null; n.whipPort = null; n.udpPort = null; n.calledBack = false; n.encoder = null; n.cache = null;
    n.unreachableSince = null; n.rttMs = null; n.lostChecks = 0;
    setPhase(n, 'booting', null);
    await recordRent({ _id: id, nodeId: n.id, owner: n.owner, usdHour: n.usdHour, rentedAt: n.rentedAt, endedAt: null });
    if (kind === 'created') {
      await saveHome({
        _id: o.machine_id, region: n.region, volumeId: null, name: homeVolumeName(o.machine_id, n.region),
        sizeGb: config.GPU_RELAY_HOME_GB, usdGbMonth: Math.round((volumeUsdGbMonth(o) ?? 0) * 1000) / 1000,
        gpu: o.gpu_name, location: o.geolocation ?? '', createdAt: n.rentedAt, lastUsedAt: n.rentedAt, misses: 0, failures: 0,
      });
    } else if (kind === 'attached' && home) {
      home.lastUsedAt = n.rentedAt;
      home.misses = 0;
      await saveHome(home);
    }
    log.info('rented', {
      node: n.id, owner: n.owner, region: n.region, instance: id, gpu: n.gpu, location: n.location, usdHour: n.usdHour,
      ...(kind ? { volume: kind, home: o.machine_id } : {}),
    });
    await persist(n);
    return;
  }
  return failNode(n, offers.length ? 'rent_failed' : 'no_offer');
}

async function failNode(n: RelayNode, error: string): Promise<void> {
  log.info('failed', { node: n.id, owner: n.owner, error });
  if (n.instanceId !== null) {
    setPhase(n, 'destroying', error);
    await destroyNode(n, error);
  }
  setPhase(n, 'failed', error);
  n.token = null;
  await persist(n);
}

/** This attempt's box is no good: drop it and rent another, up to MAX_ATTEMPTS. */
async function retryNode(n: RelayNode, error: string): Promise<void> {
  if (n.machineId !== null) badMachines.set(n.machineId, Date.now() + BAD_MACHINE_MS);
  log.info('dropping box', { node: n.id, instance: n.instanceId, error, attempt: n.attempts });
  const home = n.home !== null ? homes.get(n.home) : undefined;
  if (home) {
    home.failures += 1;
    await saveHome(home);
  }
  if (n.instanceId !== null) {
    const id = n.instanceId;
    try {
      await vast.destroyInstance(id);
      n.instanceId = null;
      await endRent(id);
    } catch (err) {
      log.warn(`destroy of instance ${id} failed`, err);
      return failNode(n, error);
    }
  }
  n.home = null;
  n.volume = null;
  if (n.attempts >= MAX_ATTEMPTS || !n.token) return failNode(n, error);
  await rent(n);
}

async function destroyNode(n: RelayNode, reason: string): Promise<void> {
  if (n.instanceId === null) return;
  const id = n.instanceId;
  try {
    await vast.destroyInstance(id);
    n.instanceId = null;
    const costUsd = await endRent(id);
    log.info('destroyed', { node: n.id, owner: n.owner, instance: id, reason, costUsd });
  } catch (err) {
    // Stays in 'destroying'; the next tick tries again.
    log.warn(`destroy of instance ${n.instanceId} failed`, err);
  }
}

/**
 * Reach the box's WHIP port: any HTTP answer means MediaMTX is up and the
 * port is open from outside (some hosts' "direct" ports are not). Returns the
 * round trip in ms, or null when unreachable. The first request opens the
 * connection and is not timed; the next three go over that open connection
 * (fetch keeps it alive once the answer is read), one round trip each, and
 * the best counts. (Halving whole requests, as before, gave half a round trip
 * whenever fetch reused the connection, so a box twice as far as the limit
 * passed.)
 */
async function probe(n: RelayNode): Promise<number | null> {
  if (!n.ip || !n.whipPort) return null;
  const url = `http://${n.ip}:${n.whipPort}/`;
  const ask = async (): Promise<void> => {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    await res.arrayBuffer().catch(() => undefined);
  };
  try {
    await ask();
  } catch {
    return null;
  }
  let best: number | null = null;
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    try {
      await ask();
    } catch {
      return null;
    }
    const rtt = performance.now() - t0;
    best = best === null ? rtt : Math.min(best, rtt);
  }
  return best === null ? null : Math.round(best);
}

function legsOf(nodeId: string): number {
  let c = 0;
  for (const l of legs.values()) if (l.nodeId === nodeId) c++;
  return c;
}

async function checkNode(n: RelayNode, now: number): Promise<void> {
  switch (n.phase) {
    case 'renting':
      return; // rent() is in flight or will be retried by ensure
    case 'booting': {
      if (n.rentedAt && now - n.rentedAt > config.GPU_RELAY_BOOT_TIMEOUT_MIN * 60_000) {
        return retryNode(n, 'boot_timeout');
      }
      if (n.instanceId === null) return failNode(n, 'no_instance');
      let inst: VastInstance | null;
      try { inst = await vast.showInstance(n.instanceId); } catch (err) { log.warn('instance check failed', err); return; }
      if (!inst) return retryNode(n, 'instance_gone');
      if (inst.actual_status === 'exited' || /error/i.test(inst.status_msg ?? '')) {
        return retryNode(n, 'box_error');
      }
      if (inst.actual_status === 'running' && inst.public_ipaddr) {
        const ports = nodePorts(inst);
        if (ports) {
          n.ip = inst.public_ipaddr.trim();
          n.whipPort = ports.whip;
          n.udpPort = ports.udp;
        }
      }
      if (n.calledBack && n.ip) {
        if (n.encoder !== 'nvenc' && n.cpuCores < X264_MIN_CORES) return retryNode(n, 'no_nvenc');
        const rtt = await probe(n);
        if (rtt === null) {
          n.unreachableSince ??= now;
          if (now - n.unreachableSince > UNREACHABLE_MS) return retryNode(n, 'unreachable');
          return;
        }
        n.unreachableSince = null;
        n.rttMs = rtt;
        // The box's own region's limit (GPU_RELAY_MAX_RTT_MS only for the one pool without regions).
        const maxRtt = maxRttFor(n.region);
        if (maxRtt > 0 && rtt > maxRtt) {
          log.info('box too far away', { node: n.id, location: n.location, rttMs: rtt, maxRttMs: maxRtt });
          return retryNode(n, 'too_far');
        }
        setPhase(n, 'ready', null);
        n.token = null;
        n.lastUsedAt = now;
        n.lastCheckAt = now;
        log.info('ready', { node: n.id, owner: n.owner, gpu: n.gpu, encoder: n.encoder, rttMs: rtt, bootSec: Math.round((now - (n.rentedAt ?? now)) / 1000) });
        await persist(n);
      }
      return;
    }
    case 'ready': {
      const inUse = legsOf(n.id) > 0;
      const why = inUse ? null
        : now - n.lastUsedAt > config.GPU_RELAY_IDLE_MIN * 60_000 ? 'idle'
          : now - n.createdAt > config.GPU_RELAY_MAX_HOURS * 3_600_000 ? 'max_age'
            : null;
      if (why) {
        setPhase(n, 'destroying', null);
        await destroyNode(n, why);
        if (n.instanceId === null) await forget(n);
        return;
      }
      if (now - n.lastCheckAt >= READY_CHECK_MS && n.instanceId !== null) {
        n.lastCheckAt = now;
        let inst: VastInstance | null;
        try { inst = await vast.showInstance(n.instanceId); } catch { return; }
        if (!inst) {
          await endRent(n.instanceId);
          n.instanceId = null;
          return failNode(n, 'box_lost');
        }
        // Stopped by its host, or gone offline: we may still pay for it.
        if (inst.actual_status !== 'running') {
          n.lostChecks += 1;
          if (inst.actual_status === 'exited' || n.lostChecks >= 2) return failNode(n, 'box_lost');
          return;
        }
        n.lostChecks = 0;
        // An idle box that stopped answering is no use to the next stream
        // (one carrying a stream is left alone: OBS's reconnect sorts it out).
        if (!inUse) {
          const rtt = await probe(n);
          if (rtt === null) {
            n.unreachableSince ??= now;
            if (now - n.unreachableSince > UNREACHABLE_MS) return failNode(n, 'box_lost');
          } else {
            n.unreachableSince = null;
            n.rttMs = rtt;
          }
        }
      }
      return;
    }
    case 'destroying':
      if (n.instanceId !== null) await destroyNode(n, n.error ?? 'retry');
      if (n.instanceId === null) await forget(n);
      return;
    case 'failed':
      if (n.instanceId !== null) await destroyNode(n, 'failed');
      // Never forget a node whose box is still there: we would pay for it
      // until the next stray sweep.
      if (n.instanceId === null && now - n.phaseAt > FAILED_KEEP_MS) await forget(n);
      return;
  }
}

async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    const now = Date.now();
    for (const n of [...nodes.values()]) {
      if (busy.has(n.id)) continue;
      busy.add(n.id);
      try { await checkNode(n, now); } catch (err) { log.warn(`check of node ${n.id} failed`, err); } finally { busy.delete(n.id); }
    }
    if (now - lastStraySweep >= STRAY_SWEEP_MS) await sweepStrays(now);
    for (const [id, r] of rents) if (r.endedAt !== null && r.endedAt < now - DAY_MS) rents.delete(id);
  } finally {
    ticking = false;
  }
}

/**
 * Every box with our label that is not the current box of one of our nodes is
 * destroyed: a record lost to a crash, a rent whose answer never reached us,
 * a destroy that did not take. At start and every STRAY_SWEEP_MS. Rents of
 * boxes vast no longer lists stop counting.
 */
async function sweepStrays(now = Date.now()): Promise<void> {
  lastStraySweep = now;
  let list: VastInstance[];
  try {
    list = await vast.listInstances();
  } catch (err) {
    log.warn('stray sweep failed', err);
    return;
  }
  const listed = new Set<number>();
  for (const inst of list) {
    const nodeId = nodeIdFromLabel(inst.label);
    if (!nodeId) continue;
    listed.add(inst.id);
    const n = nodes.get(nodeId);
    // A node renting right now may be about to learn this id.
    if (n && (n.instanceId === inst.id || n.phase === 'renting')) continue;
    log.info('destroying a box we have no record of', { instance: inst.id, label: inst.label });
    try {
      await vast.destroyInstance(inst.id);
      await endRent(inst.id);
    } catch (err) {
      log.warn(`destroy of stray ${inst.id} failed`, err);
    }
  }
  // Not listed (gone), and not rented just now (the list may predate it).
  for (const r of [...rents.values()]) {
    if (r.endedAt === null && !listed.has(r._id) && r.rentedAt < now - 5 * 60_000) await endRent(r._id, now);
  }
  if (homes.size > 0 || Object.values(config.GPU_RELAY_HOMES).some((c) => (c ?? 0) > 0)) await sweepHomes(now);
}

/** Why a home is given up now, or null. Homes are looked at best first (last used). */
function giveUpReason(h: Home, keptInRegion: number, now: number): string | null {
  if (keptInRegion >= homeTarget(h.region)) return homeTarget(h.region) === 0 ? 'not_wanted' : 'too_many';
  if (h.failures >= HOME_MAX_FAILURES) return 'failed';
  if (h.misses >= HOME_MAX_MISSES) return 'never_free';
  if (now - h.lastUsedAt > config.GPU_RELAY_HOME_IDLE_DAYS * DAY_MS) return 'unused';
  return null;
}

/**
 * Homes against vast's list of our volumes, every STRAY_SWEEP_MS: a home whose
 * volume is gone is forgotten; a new home learns its volume id (found by its
 * name, else as the one new volume on its machine); one whose volume never
 * shows up is forgotten; a volume with our
 * name and no home is deleted; homes no longer wanted (failed, never free,
 * unused, more than the region wants) are given up. A volume a box still uses
 * is never touched.
 */
async function sweepHomes(now = Date.now()): Promise<void> {
  let vols: VastVolume[];
  try {
    vols = await vast.listVolumes();
  } catch (err) {
    log.warn('volume list failed', err);
    return;
  }
  const nameOf = (v: VastVolume) => v.label ?? v.name ?? null;
  // A home whose volume vast no longer lists (deleted by hand, to swap a home
  // for another) is forgotten, so its place can go to another volume. Had vast
  // only left it out, the volume is adopted again while its region wants one.
  // An empty list is not trusted.
  if (vols.length > 0) {
    const listedIds = new Set(vols.map((v) => v.id));
    for (const h of [...homes.values()]) {
      if (h.volumeId === null || listedIds.has(h.volumeId) || homeInUse(h._id)) continue;
      log.info('home volume gone, forgotten', { machine: h._id, volume: h.volumeId, region: h.region });
      await dropHome(h);
    }
  }
  const known = new Set([...homes.values()].map((h) => h.volumeId).filter((id): id is number => id !== null));
  for (const h of [...homes.values()]) {
    if (h.volumeId !== null) continue;
    const byName = vols.find((x) => machineOfVolumeName(nameOf(x)) === h._id && !known.has(x.id));
    // vast may not keep the name: then the one unnamed volume made on the machine since.
    const onMachine = vols.filter((x) => x.machine_id === h._id && !known.has(x.id));
    const v = byName ?? (onMachine.length === 1 && !nameOf(onMachine[0])
      && (onMachine[0].start_date ?? 0) * 1000 >= h.createdAt - 10 * 60_000 ? onMachine[0] : undefined);
    if (v) {
      h.volumeId = v.id;
      known.add(v.id);
      log.info('home ready', { machine: h._id, volume: v.id, region: h.region, location: h.location, usdGbMonth: h.usdGbMonth });
      await saveHome(h);
    } else if (now - h.createdAt > HOME_PENDING_MS && !homeInUse(h._id)) {
      log.info('home never got its volume, forgotten', { machine: h._id });
      await dropHome(h);
    }
  }
  // A volume with our name and no home: a home made by hand (or one whose
  // record was lost) is adopted while its region wants one; else deleted.
  for (const v of vols) {
    const parsed = parseHomeVolumeName(nameOf(v));
    if (parsed === null || known.has(v.id)) continue;
    const h = homes.get(parsed.machineId);
    if (h && (h.volumeId === null || h.volumeId === v.id)) continue;
    if (!h && homesIn(parsed.region).length < homeTarget(parsed.region)) {
      await saveHome({
        _id: parsed.machineId, region: parsed.region, volumeId: v.id, name: nameOf(v) ?? '',
        sizeGb: v.disk_space ?? config.GPU_RELAY_HOME_GB, usdGbMonth: 0, gpu: '', location: '',
        createdAt: now, lastUsedAt: now, misses: 0, failures: 0,
      });
      known.add(v.id);
      log.info('adopted a volume as a home', { volume: v.id, machine: parsed.machineId, region: parsed.region });
      continue;
    }
    if ((v.instances?.length ?? 0) > 0) continue;
    log.info('deleting a volume with our name that no home has', { volume: v.id, machine: parsed.machineId });
    try { await vast.deleteVolume(v.id); } catch (err) { log.warn(`delete of volume ${v.id} failed`, err); }
  }
  const kept: Record<string, number> = {};
  const best = [...homes.values()].filter((h) => h.volumeId !== null).sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  for (const h of best) {
    const why = giveUpReason(h, kept[h.region] ?? 0, now);
    if (!why || homeInUse(h._id)) {
      kept[h.region] = (kept[h.region] ?? 0) + 1;
      continue;
    }
    try {
      await vast.deleteVolume(h.volumeId as number);
      await dropHome(h);
      log.info('gave up a home', { machine: h._id, volume: h.volumeId, region: h.region, reason: why });
    } catch (err) {
      kept[h.region] = (kept[h.region] ?? 0) + 1;
      log.warn(`delete of volume ${h.volumeId} failed`, err);
    }
  }
}

function ensureTimer(): void {
  if (timer) return;
  timer = setInterval(() => { void tick(); }, TICK_MS);
  timer.unref?.();
}

/** Streamers on a box: those with a stream through it, and those who used it within the idle time. */
function usersOf(n: RelayNode, now: number): Set<string> {
  const users = new Set<string>();
  for (const l of legs.values()) if (l.nodeId === n.id) users.add(l.owner);
  for (const [owner, a] of assigned) {
    if (a.nodeId === n.id && now - a.at < config.GPU_RELAY_IDLE_MIN * 60_000) users.add(owner);
  }
  return users;
}

/**
 * Streams one box carries: GPU_RELAY_STREAMS_PER_BOX, fewer when its GPU runs
 * fewer encodes at once than the streams' qualities need (a GeForce runs 8:
 * 4 streams of two qualities). Unknown until the box reports ready.
 */
export function boxCapacity(n: Pick<RelayNode, 'layers' | 'sessions'>): number {
  const cap = config.GPU_RELAY_STREAMS_PER_BOX;
  if (!n.sessions || !n.layers || n.layers <= 1) return cap;
  return Math.max(1, Math.min(cap, Math.floor(n.sessions / n.layers)));
}

/**
 * A box in the region with room for one more streamer: ready ones first, then
 * the fullest (fewer boxes, lower cost). Null when none.
 */
function shareableNode(region: PoolRegion, owner: string, now: number): RelayNode | null {
  let best: RelayNode | null = null;
  let bestScore = -1;
  for (const n of nodes.values()) {
    if (n.region !== region || (n.phase !== 'ready' && n.phase !== 'booting' && n.phase !== 'renting')) continue;
    const users = usersOf(n, now);
    users.delete(owner);
    const cap = boxCapacity(n);
    if (users.size >= cap || legsOf(n.id) >= cap) continue;
    const score = (n.phase === 'ready' ? 1000 : 0) + users.size;
    if (score > bestScore) { best = n; bestScore = score; }
  }
  return best;
}

/**
 * The streamer's node: their current one, else a box in their region with
 * room, else a new one rented (unless there is only a failed one that has not
 * had its pause). Using a node (warm-up, stream) also restarts its idle clock.
 * Never throws.
 */
export function ensureNode(owner: string, region: PoolRegion = defaultRegion()): RelayNode | null {
  if (!relayEnabled()) return null;
  owner = owner.toLowerCase();
  const now = Date.now();
  const a = assigned.get(owner);
  const existing = a ? nodes.get(a.nodeId) : undefined;
  if (a && existing && existing.phase !== 'failed' && existing.phase !== 'destroying') {
    existing.lastUsedAt = now;
    a.at = now;
    return existing;
  }
  // A failed node keeps its error visible for a while before we try again.
  if (existing && existing.phase === 'failed' && now - existing.phaseAt < 60_000) return existing;
  const shared = shareableNode(region, owner, now);
  if (shared) {
    assigned.set(owner, { nodeId: shared.id, at: now });
    shared.lastUsedAt = now;
    log.info('sharing a box', { node: shared.id, owner, region, phase: shared.phase, users: usersOf(shared, now).size });
    return shared;
  }
  const n = newNode(owner, region);
  nodes.set(n.id, n);
  assigned.set(owner, { nodeId: n.id, at: now });
  ensureTimer();
  busy.add(n.id);
  void rent(n)
    .catch((err) => log.warn(`rent of node ${n.id} failed`, err))
    .finally(() => busy.delete(n.id));
  return n;
}

/**
 * The streamer's READY node for a stream starting now, else null (and warm
 * one up). `ip`: where OBS connects from, for the region of a new box.
 */
export async function relayNodeForStream(owner: string, premium: boolean, ip?: string | null): Promise<RelayNode | null> {
  if (!isRelayEligible(owner, premium)) return null;
  const n = ensureNode(owner, streamerRegion(ip));
  return n && n.phase === 'ready' ? n : null;
}

// ── the box's callbacks ──────────────────────────────────────────────────────

/** POST /gpu-relay/node/ready from the box: its setup is done. */
export async function nodeReady(
  nodeId: string, token: string, encoder: string, note = '',
  extra: { cache?: string; zerocopy?: boolean; sessions?: number; layers?: number } = {},
): Promise<'ok' | 'unknown' | 'denied'> {
  const n = nodes.get(nodeId);
  if (!n) return 'unknown';
  if (!verifyStreamSecret(token, n.tokenHash)) return 'denied';
  n.calledBack = true;
  n.encoder = /^(nvenc|x264)$/.test(encoder) ? encoder : 'x264';
  n.cache = extra.cache && /^(none|hit|filled)$/.test(extra.cache) ? extra.cache : null;
  n.layers = extra.layers === 2 || extra.layers === 3 ? extra.layers : 1;
  n.sessions = typeof extra.sessions === 'number' && Number.isInteger(extra.sessions) && extra.sessions >= 0
    ? Math.min(extra.sessions, 64) : null;
  // Why the GPU encoder failed, when it did (the box's own test output).
  const why = note.replace(/[^\w .,:()/=-]/g, ' ').slice(0, 200).trim();
  log.info('box reports ready', {
    node: n.id, gpu: n.gpu, encoder: n.encoder, allGpu: extra.zerocopy === true,
    qualities: n.layers, gpuEncodes: n.sessions, streams: boxCapacity(n),
    setupSec: n.rentedAt ? Math.round((Date.now() - n.rentedAt) / 1000) : null,
    ...(n.volume ? { volume: n.volume, cache: n.cache } : {}), ...(why ? { note: why } : {}),
  });
  await persist(n);
  return 'ok';
}

export type HeartbeatReply =
  | { keep: true; instance: number | null }
  | { keep: false; reason: 'relay_off' | 'unknown_node' | 'denied' | 'other_box' | 'ending' };

/**
 * POST /gpu-relay/node/heartbeat from the box's watchdog
 * (gpu-relay-node/watchdog.sh), every minute. On keep:false the box destroys
 * itself at once; with no keep:true for a while it does so too. `instance`
 * is the box's own vast id: a node keeps its id and token across retries, so
 * an earlier box of it is told to go. null: we cannot say yet (the records
 * are still loading), the box asks again.
 */
export function nodeHeartbeat(nodeId: string, token: string, instance: number | null): HeartbeatReply | null {
  if (!relayEnabled()) return { keep: false, reason: 'relay_off' };
  const n = nodes.get(nodeId);
  // The stray sweep destroys a labelled box we have no record of, too.
  if (!n) return nodesLoaded ? { keep: false, reason: 'unknown_node' } : null;
  if (!verifyStreamSecret(token, n.tokenHash)) return { keep: false, reason: 'denied' };
  let reply: HeartbeatReply = { keep: true, instance: n.instanceId };
  if (instance !== null && n.instanceId !== null && instance !== n.instanceId) reply = { keep: false, reason: 'other_box' };
  else if (n.phase === 'failed' || n.phase === 'destroying') reply = { keep: false, reason: 'ending' };
  if (!reply.keep) log.info('told a box to go', { node: n.id, instance, reason: reply.reason });
  return reply;
}

// ── relay legs (one per stream connect) ──────────────────────────────────────

/** A stream the box failed. Two in a row and the box is replaced. */
function strikeNode(n: RelayNode, reason: string): void {
  n.strikes += 1;
  log.warn(`node ${n.id}: ${reason} (strike ${n.strikes})`);
  if (n.strikes >= 2 && n.phase === 'ready') {
    setPhase(n, 'destroying', reason);
    void destroyNode(n, reason);
  }
}

export type RelayOpen =
  | { ok: true; rid: string; status: number; answer: string; headers: Record<string, string>; resourceUrl: string | null; resourceAuth: string }
  | { ok: false };

const PASS_HEADERS = ['content-type', 'etag', 'link', 'accept-patch'];

/**
 * Hand OBS's offer to the node. The leg is registered first: the box's ffmpeg
 * calls back as soon as OBS's media arrives. Failure = { ok: false } and the
 * caller sends OBS to the ingress directly.
 */
export async function openRelayLeg(
  n: RelayNode,
  o: { owner: string; roomName: string; streamKey: string; offerSdp: string; kind?: RelayLegKind; single?: boolean },
): Promise<RelayOpen> {
  if (n.phase !== 'ready' || !n.ip || !n.whipPort) return { ok: false };
  // A full box: this stream goes direct (its encoders are all busy).
  if (legsOf(n.id) >= boxCapacity(n)) {
    log.info('box is full, stream goes direct', { node: n.id, owner: o.owner, streams: legsOf(n.id) });
    return { ok: false };
  }
  const rid = randomBytes(18).toString('base64url');
  const kind = o.kind ?? 'template';
  const single = o.single === true || kind === 'studio';
  legs.set(rid, {
    rid, nodeId: n.id, owner: o.owner, roomName: o.roomName, streamKey: o.streamKey, kind, single,
    ingressResourceUrl: null, encoder: null, createdAt: Date.now(), publishedAt: null,
  });
  const base = `http://${n.ip}:${n.whipPort}`;
  const resourceAuth = `Basic ${Buffer.from(`${n.pubUser}:${n.pubPass}`).toString('base64')}`;
  try {
    // ?q=1: the box's transcode.sh sends one quality (MediaMTX hands it the query).
    const res = await fetch(`${base}/s-${rid}/whip${single ? '?q=1' : ''}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/sdp', Authorization: resourceAuth },
      body: o.offerSdp,
      signal: AbortSignal.timeout(10_000),
    });
    const answer = await res.text();
    if (!res.ok) throw new Error(`node answered ${res.status}`);
    const loc = res.headers.get('location');
    let resourceUrl: string | null = null;
    if (loc) { try { resourceUrl = new URL(loc, `${base}/`).toString(); } catch { /* keep null */ } }
    const headers: Record<string, string> = {};
    for (const h of PASS_HEADERS) {
      const v = res.headers.get(h);
      if (v) headers[h] = v;
    }
    n.lastUsedAt = Date.now();
    log.info('stream goes through the relay', { node: n.id, owner: o.owner, room: o.roomName });
    return { ok: true, rid, status: res.status === 200 ? 201 : res.status, answer, headers, resourceUrl, resourceAuth };
  } catch (err) {
    legs.delete(rid);
    log.warn(`node ${n.id} refused the stream, going direct`, err);
    strikeNode(n, 'node_unreachable');
    return { ok: false };
  }
}

/**
 * The stream ended or moved on: forget the leg, cut OBS's connection to the
 * node (when we still have its session URL) and start the node's idle clock.
 */
export async function closeRelayLeg(rid: string, obsResource?: { url: string | null; auth: string | null }): Promise<void> {
  const leg = legs.get(rid);
  if (!leg) return;
  legs.delete(rid);
  const n = nodes.get(leg.nodeId);
  if (n) {
    n.lastUsedAt = Date.now();
    // OBS reached the box, but its ffmpeg never published into the stream: the
    // box is broken in a way the WHIP probe can't see. Twice and it is replaced
    // (meanwhile streams go direct).
    if (leg.publishedAt === null && Date.now() - leg.createdAt > NEVER_PUBLISHED_MS) strikeNode(n, 'never_published');
  }
  if (obsResource?.url) {
    await fetch(obsResource.url, {
      method: 'DELETE',
      headers: obsResource.auth ? { Authorization: obsResource.auth } : {},
      signal: AbortSignal.timeout(5000),
    }).catch(() => { /* the node going idle ends it anyway */ });
  }
}

/**
 * Restart reconcile: a re-adopted stream that went through a node keeps its
 * leg. Adopted only for a stream that is still publishing, so it counts as
 * published.
 */
export function adoptRelayLeg(l: {
  rid: string; nodeId: string; owner: string; roomName: string; streamKey: string; kind?: RelayLegKind; single?: boolean;
}): boolean {
  if (!nodes.has(l.nodeId) || legs.has(l.rid)) return false;
  const now = Date.now();
  const kind = l.kind ?? 'template';
  legs.set(l.rid, {
    ...l, kind, single: l.single === true || kind === 'studio',
    ingressResourceUrl: null, encoder: null, createdAt: now, publishedAt: now,
  });
  assigned.set(l.owner.toLowerCase(), { nodeId: l.nodeId, at: now });
  return true;
}

/** The open legs of one kind (the studio's sweep reads them; lib/studioObsRelay.ts). */
export function relayLegs(kind: RelayLegKind): Array<Pick<RelayLeg, 'rid' | 'nodeId' | 'owner' | 'roomName' | 'streamKey' | 'createdAt' | 'publishedAt'>> {
  return [...legs.values()].filter((l) => l.kind === kind).map((l) => ({
    rid: l.rid, nodeId: l.nodeId, owner: l.owner, roomName: l.roomName, streamKey: l.streamKey,
    createdAt: l.createdAt, publishedAt: l.publishedAt,
  }));
}

/**
 * Put public UDP host candidates first. ffmpeg's WHIP muxer takes the FIRST
 * host candidate of the answer and gives up if it is TCP, or never connects
 * when it is a private address.
 */
export function preferPublicUdpCandidates(sdp: string): string {
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(eol);
  const isCand = (l: string) => l.startsWith('a=candidate:');
  const score = (l: string) => {
    const f = l.slice('a=candidate:'.length).split(' ');
    const udp = (f[2] ?? '').toLowerCase() === 'udp';
    const addr = f[4] ?? '';
    const isPrivate = /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|f[cd]|fe80)/i.test(addr) || addr.endsWith('.local');
    // IPv4 before IPv6: most boxes have no IPv6 route, and the muxer tries only one.
    const v6 = addr.includes(':');
    return (udp ? 0 : 4) + (isPrivate ? 2 : 0) + (v6 ? 1 : 0);
  };
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    if (!isCand(lines[i])) { out.push(lines[i]); i++; continue; }
    const block: string[] = [];
    while (i < lines.length && isCand(lines[i])) block.push(lines[i++]);
    // Stable: equal scores keep the ingress's order.
    out.push(...block.map((l, k) => ({ l, k, s: score(l) })).sort((a, b) => a.s - b.s || a.k - b.k).map((x) => x.l));
  }
  return out.join(eol);
}

export type RelayPublishResult =
  | { ok: true; status: number; answer: string; headers: Record<string, string> }
  | { ok: false; status: number; message: string };

function legForToken(rid: string, token: string): { leg: RelayLeg; node: RelayNode } | number {
  const leg = legs.get(rid);
  if (!leg) return 404;
  const node = nodes.get(leg.nodeId);
  if (!node) return 404;
  if (!verifyStreamSecret(token, node.tokenHash)) return 401;
  return { leg, node };
}

/** The box's HLS upload for leg `rid` (lib/relayFeed.ts): which stream it is, or 401/404. */
export function relayLegForFeed(rid: string, token: string): { roomName: string; kind: RelayLegKind } | number {
  const found = legForToken(rid, token);
  if (typeof found === 'number') return found;
  return { roomName: found.leg.roomName, kind: found.leg.kind };
}

/** The leg's box sends several qualities and uploads HLS files: the stream can record from them. */
export function relayLegHasFeed(rid: string): boolean {
  const leg = legs.get(rid);
  const node = leg && !leg.single ? nodes.get(leg.nodeId) : undefined;
  return (node?.layers ?? 1) > 1;
}

/** POST /whip/_relay/<rid> from the box's ffmpeg: on to the stream's ingress. */
export async function relayPublish(
  rid: string, token: string, offerSdp: string, encoder: string | null, layers: number | null = null,
): Promise<RelayPublishResult> {
  const found = legForToken(rid, token);
  if (typeof found === 'number') return { ok: false, status: found, message: found === 401 ? 'Wrong node token' : 'No such relay session' };
  const { leg, node } = found;
  // A box that did not take ?q=1: refused, so its transcode.sh sends one quality from its next run.
  if (leg.single && layers !== null && layers > 1) {
    log.warn('relay offered several qualities for a one-quality stream', { node: node.id, room: leg.roomName });
    return { ok: false, status: 409, message: 'One quality for this stream' };
  }
  // ffmpeg restarted: its old connection to the ingress goes first.
  if (leg.ingressResourceUrl) {
    await fetch(leg.ingressResourceUrl, { method: 'DELETE', signal: AbortSignal.timeout(5000) }).catch(() => { /* gone */ });
    leg.ingressResourceUrl = null;
  }
  const base = config.INGRESS_WHIP_INTERNAL_URL.replace(/\/$/, '');
  let res: Response;
  try {
    res = await fetch(`${base}/${encodeURIComponent(leg.streamKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/sdp' },
      body: offerSdp,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    log.warn('ingress did not answer the relay', err);
    return { ok: false, status: 502, message: 'The ingest server did not answer' };
  }
  const answer = await res.text();
  if (!res.ok) {
    log.warn(`ingress refused the relay (${res.status})`);
    return { ok: false, status: res.status >= 500 ? 502 : res.status, message: answer.slice(0, 300) || 'Offer rejected' };
  }
  const loc = res.headers.get('location');
  if (loc) { try { leg.ingressResourceUrl = new URL(loc, `${base}/`).toString(); } catch { /* keep null */ } }
  if (encoder && /^(nvenc|x264)$/.test(encoder)) {
    leg.encoder = encoder;
    node.encoder = encoder;
  }
  node.lastUsedAt = Date.now();
  // A home whose box carries a stream is a good home.
  const home = leg.publishedAt === null && node.home !== null ? homes.get(node.home) : undefined;
  if (home) {
    home.lastUsedAt = node.lastUsedAt;
    home.failures = 0;
    void saveHome(home);
  }
  leg.publishedAt ??= node.lastUsedAt;
  // The box carried a stream: earlier failures are forgiven.
  node.strikes = 0;
  const headers: Record<string, string> = {};
  for (const h of PASS_HEADERS) {
    const v = res.headers.get(h);
    if (v) headers[h] = v;
  }
  log.info('relay publishing', { node: node.id, room: leg.roomName, encoder: leg.encoder, qualities: layers ?? 1 });
  return { ok: true, status: res.status === 200 ? 201 : res.status, answer: preferPublicUdpCandidates(answer), headers };
}

/** DELETE /whip/_relay/<rid>: the box's ffmpeg stopped. The stream itself goes on. */
export async function relayUnpublish(rid: string, token: string): Promise<number> {
  const found = legForToken(rid, token);
  if (typeof found === 'number') return found;
  const { leg } = found;
  if (leg.ingressResourceUrl) {
    await fetch(leg.ingressResourceUrl, { method: 'DELETE', signal: AbortSignal.timeout(5000) }).catch(() => { /* gone */ });
    leg.ingressResourceUrl = null;
  }
  return 200;
}

// ── status for the streamer ──────────────────────────────────────────────────

export type RelayState = 'off' | 'idle' | 'starting' | 'ready' | 'live' | 'failed';

export interface RelayStatus {
  enabled: boolean;
  eligible: boolean;
  state: RelayState;
  /** When the current state began (ms since epoch). */
  since: number | null;
  gpu: string | null;
  location: string | null;
  encoder: string | null;
  /** Machine-readable reason of a failure (no_offer, boot_timeout, ...). */
  error: string | null;
  /** Minutes until an unused ready node is switched off. */
  idleMinutesLeft: number | null;
  /** Where the box is (eu, us, asia; 'any' without regions). */
  region: PoolRegion | null;
}

export async function getRelayStatus(owner: string): Promise<RelayStatus> {
  owner = owner.toLowerCase();
  const base: RelayStatus = {
    enabled: relayEnabled(), eligible: false, state: 'off', since: null,
    gpu: null, location: null, encoder: null, error: null, idleMinutesLeft: null, region: null,
  };
  if (!base.enabled) return base;
  let premium = false;
  if (!config.GPU_RELAY_USERS.has(owner) && config.GPU_RELAY_MODE === 'pro') {
    try { premium = (await getUserStatus(owner)).premium; } catch { /* treat as not Pro */ }
  }
  base.eligible = isRelayEligible(owner, premium);
  if (!base.eligible) return base;
  const a = assigned.get(owner);
  const n = a ? nodes.get(a.nodeId) : undefined;
  if (!n || n.phase === 'destroying') return { ...base, state: 'idle' };
  let live = false;
  for (const l of legs.values()) if (l.nodeId === n.id && l.owner.toLowerCase() === owner) live = true;
  const state: RelayState = n.phase === 'failed' ? 'failed'
    : n.phase === 'ready' ? (live ? 'live' : 'ready')
      : 'starting';
  const idleLeft = state === 'ready'
    ? Math.max(0, Math.ceil((config.GPU_RELAY_IDLE_MIN * 60_000 - (Date.now() - n.lastUsedAt)) / 60_000))
    : null;
  return {
    ...base,
    state,
    since: n.phaseAt,
    gpu: n.gpu || null,
    location: n.location || null,
    encoder: n.encoder,
    error: n.phase === 'failed' ? n.error : null,
    idleMinutesLeft: idleLeft,
    region: n.region,
  };
}

/** POST /gpu-relay/warm: the streamer is about to go live (`ip`: where they are, for the region). */
export async function warmRelay(owner: string, ip?: string | null): Promise<RelayStatus> {
  owner = owner.toLowerCase();
  const status = await getRelayStatus(owner);
  if (!status.eligible) return status;
  ensureNode(owner, streamerRegion(ip));
  return getRelayStatus(owner);
}

// ── start ────────────────────────────────────────────────────────────────────

/**
 * Boot: load our node records, destroy every labelled box we have no record
 * of, and start the watch loop. A no-op while the relay is off.
 */
export async function startGpuRelay(): Promise<void> {
  if (!relayEnabled()) return;
  try {
    const col = await nodeCollection();
    for (const d of (await col?.find({}).toArray()) ?? []) {
      let pubPass = '';
      try { pubPass = decryptStreamSecret(d.pubPassEnc); } catch { /* key changed: the box is useless */ }
      const { _id, pubPassEnc: _enc, ...rest } = d;
      const n: RelayNode = {
        ...rest, unreachableSince: rest.unreachableSince ?? null, rttMs: rest.rttMs ?? null,
        lostChecks: rest.lostChecks ?? 0, id: _id, pubPass, token: null, lastCheckAt: 0,
        region: rest.region ?? defaultRegion(), home: rest.home ?? null, volume: rest.volume ?? null, cache: rest.cache ?? null,
        layers: rest.layers ?? null, sessions: rest.sessions ?? null,
      };
      // Caught mid-rent: the box may or may not exist; if it does, the stray
      // sweep below destroys it. A box we can no longer talk to is replaced.
      // A booting box can still finish: it has its token, we keep the hash
      // (only a retry on another offer needs the token, and fails instead).
      if (n.phase === 'renting') setPhase(n, 'failed', 'restart');
      else if (!pubPass && n.instanceId !== null) setPhase(n, 'destroying', 'restart');
      nodes.set(n.id, n);
      if (n.phase !== 'destroying') assigned.set(n.owner, { nodeId: n.id, at: Date.now() });
      // A ready node gets a full idle period after the restart.
      if (n.phase === 'ready') n.lastUsedAt = Date.now();
    }
  } catch (err) {
    log.warn('loading node records failed', err);
  }
  nodesLoaded = true;
  try {
    for (const h of (await (await homeCollection())?.find({}).toArray()) ?? []) homes.set(h._id, h);
  } catch (err) {
    log.warn('loading home records failed', err);
  }
  try {
    const since = Date.now() - DAY_MS;
    const col = await rentCollection();
    for (const r of (await col?.find({ $or: [{ endedAt: null }, { endedAt: { $gt: since } }] }).toArray()) ?? []) {
      rents.set(r._id, r);
    }
  } catch (err) {
    log.warn('loading rent records failed', err);
  }
  await sweepStrays();
  ensureTimer();
  log.info('started', {
    mode: config.GPU_RELAY_MODE, nodes: nodes.size, homes: homes.size, publicBase: relayPublicBase(),
    regions: regionsOn() ? config.GPU_RELAY_REGIONS.map((r) => r.region).join(',') : 'any',
    spentLastDayUsd: Math.round(spentLastDayUsd() * 100) / 100,
  });
}

// ── test hooks ───────────────────────────────────────────────────────────────

export function _resetGpuRelayForTests(): void {
  nodes.clear(); assigned.clear(); legs.clear(); badMachines.clear(); busy.clear(); rents.clear(); homes.clear();
  homeCol = null;
  lastStraySweep = 0;
  nodesLoaded = false;
  pingImpl = systemPing;
  if (timer) { clearInterval(timer); timer = null; }
  ticking = false;
}

export async function _tickForTests(): Promise<void> {
  await tick();
}

export function _setPingForTests(fn: ((ip: string) => Promise<number | null>) | null): void {
  pingImpl = fn ?? systemPing;
}

export function _nodesForTests(): RelayNode[] {
  return [...nodes.values()];
}

export function _legsForTests(): RelayLeg[] {
  return [...legs.values()];
}

export function _homesForTests(): Home[] {
  return [...homes.values()];
}

export function _putHomeForTests(h: Partial<Home> & Pick<Home, '_id' | 'region'>): Home {
  const now = Date.now();
  const home: Home = {
    volumeId: null, name: homeVolumeName(h._id, h.region), sizeGb: 8, usdGbMonth: 0.2, gpu: 'RTX 3060', location: '',
    createdAt: now, lastUsedAt: now, misses: 0, failures: 0, ...h,
  };
  homes.set(home._id, home);
  return home;
}

export async function _sweepForTests(now?: number): Promise<void> {
  await sweepStrays(now);
}

/** Wait for in-flight rents to settle (tests). */
export async function _settleForTests(): Promise<void> {
  for (let i = 0; i < 50 && busy.size > 0; i++) await new Promise((r) => setTimeout(r, 5));
}
