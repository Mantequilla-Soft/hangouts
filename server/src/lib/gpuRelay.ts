import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { config } from '../config.js';
import { getUserStatus } from './users.js';
import { getLiveDb } from './mongoDb.js';
import {
  hashStreamSecret, verifyStreamSecret, encryptStreamSecret, decryptStreamSecret,
} from './streamSecrets.js';
import * as vast from './vastClient.js';
import type { Collection } from 'mongodb';
import type { VastOffer, VastInstance } from './vastClient.js';

/**
 * GPU relay for OBS streams (owner, 2026-12-14).
 *
 * An eligible streamer gets their own rented vast.ai GPU box ("node"). When OBS
 * connects to /whip/<owner>/<slug> and the node is ready, headlessStreams.ts
 * hands OBS's offer to the node instead of the ingress:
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
 * Multi-GPU hosts: NVIDIA's encoder in a container that got one GPU of several
 * fails ("unsupported device", driver >= 565, still in 610). The node preloads
 * gpu-relay-node/nvenc_onegpu.c, which hides the host's other GPUs from it.
 *
 * Node records live in Mongo (`gpu-relay-nodes`) so a restart finds its boxes
 * again; at start every box with our label that has no record is destroyed.
 */

export type NodePhase = 'renting' | 'booting' | 'ready' | 'failed' | 'destroying';

export interface RelayNode {
  id: string;
  owner: string;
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
const byOwner = new Map<string, string>();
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

/** The vast search: one GPU, verified, fast enough uplink, room for our two ports. */
export function offerQuery(): Record<string, unknown> {
  return {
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

/** Usable offers, cheapest real cost first. */
export function rankOffers(offers: VastOffer[], now = Date.now()): VastOffer[] {
  const countries = config.GPU_RELAY_COUNTRIES;
  return offers
    .filter((o) => {
      if (NO_NVENC_GPU.test(o.gpu_name ?? '')) return false;
      if (driverMajor(o.driver_version) < MIN_DRIVER_MAJOR) return false;
      if (countries.length > 0 && !countries.includes(countryOf(o.geolocation))) return false;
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
  if (byOwner.get(n.owner) === n.id) byOwner.delete(n.owner);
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

function newNode(owner: string): RelayNode {
  const now = Date.now();
  const token = randomBytes(32).toString('base64url');
  return {
    id: randomBytes(9).toString('base64url').replace(/[^A-Za-z0-9]/g, 'x'),
    owner,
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
  'for i in $(seq 1 8); do apt-get update -qq && apt-get install -y -qq --no-install-recommends curl ca-certificates xz-utils gcc libc6-dev >/dev/null && break; sleep 15; done',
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

function instanceEnv(n: RelayNode): Record<string, string> {
  if (!n.token) throw new Error('node token gone');
  return {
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

/** Drop the offers that answer a ping from farther than GPU_RELAY_MAX_RTT_MS (silent ones stay). */
async function nearOffers(offers: VastOffer[]): Promise<VastOffer[]> {
  if (config.GPU_RELAY_MAX_RTT_MS <= 0) return offers;
  const head = offers.slice(0, PING_OFFERS);
  const rtts = await Promise.all(head.map((o) => (o.public_ipaddr ? pingImpl(o.public_ipaddr.trim()).catch(() => null) : Promise.resolve(null))));
  const near = head.filter((o, i) => {
    const rtt = rtts[i];
    if (rtt !== null && rtt > config.GPU_RELAY_MAX_RTT_MS) {
      log.info('skipping a far-away offer', { offer: o.id, location: o.geolocation, rttMs: rtt });
      return false;
    }
    return true;
  });
  return [...near, ...offers.slice(PING_OFFERS)];
}

async function rent(n: RelayNode): Promise<void> {
  n.attempts += 1;
  setPhase(n, 'renting');
  const blocked = rentBlockedBy(n.owner, n);
  if (blocked) {
    log.warn(`no box for ${n.owner}: ${blocked}`, { spentLastDayUsd: Math.round(spentLastDayUsd() * 100) / 100 });
    return failNode(n, blocked);
  }
  let offers: VastOffer[];
  try {
    offers = await nearOffers(rankOffers(await vast.searchOffers(offerQuery())));
  } catch (err) {
    log.warn(`offer search failed for node ${n.id}`, err);
    return failNode(n, 'vast_unavailable');
  }
  for (const o of offers.slice(0, 5)) {
    try {
      const id = await vast.createInstance(o.id, {
        image: NODE_IMAGE,
        disk: 16,
        label: labelFor(n.id),
        env: instanceEnv(n),
        onstart: ONSTART,
        runtype: 'ssh_direc ssh_proxy',
      });
      n.instanceId = id;
      n.offerId = o.id;
      n.machineId = o.machine_id;
      n.gpu = o.gpu_name;
      n.location = o.geolocation ?? '';
      n.usdHour = Math.round(offerUsdHour(o) * 1000) / 1000;
      n.cpuCores = o.cpu_cores_effective ?? 0;
      n.rentedAt = Date.now();
      n.ip = null; n.whipPort = null; n.udpPort = null; n.calledBack = false; n.encoder = null;
      n.unreachableSince = null; n.rttMs = null; n.lostChecks = 0;
      setPhase(n, 'booting', null);
      await recordRent({ _id: id, nodeId: n.id, owner: n.owner, usdHour: n.usdHour, rentedAt: n.rentedAt, endedAt: null });
      log.info('rented', { node: n.id, owner: n.owner, instance: id, gpu: n.gpu, location: n.location, usdHour: n.usdHour });
      await persist(n);
      return;
    } catch (err) {
      log.warn(`rent of offer ${o.id} failed`, err);
    }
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
 * round trip in ms (a plain HTTP request is about two: connect + request; the
 * best of three), or null when unreachable.
 */
async function probe(n: RelayNode): Promise<number | null> {
  if (!n.ip || !n.whipPort) return null;
  let best: number | null = null;
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    try {
      await fetch(`http://${n.ip}:${n.whipPort}/`, { signal: AbortSignal.timeout(5000) });
    } catch {
      return null;
    }
    const rtt = (performance.now() - t0) / 2;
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
        if (config.GPU_RELAY_MAX_RTT_MS > 0 && rtt > config.GPU_RELAY_MAX_RTT_MS) {
          log.info('box too far away', { node: n.id, location: n.location, rttMs: rtt });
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
}

function ensureTimer(): void {
  if (timer) return;
  timer = setInterval(() => { void tick(); }, TICK_MS);
  timer.unref?.();
}

/**
 * The owner's node, renting one if there is none (or only a failed one that
 * has had its pause). Using a node (warm-up, stream) also restarts its idle
 * clock. Never throws.
 */
export function ensureNode(owner: string): RelayNode | null {
  if (!relayEnabled()) return null;
  owner = owner.toLowerCase();
  const id = byOwner.get(owner);
  const existing = id ? nodes.get(id) : undefined;
  if (existing && existing.phase !== 'failed' && existing.phase !== 'destroying') {
    existing.lastUsedAt = Date.now();
    return existing;
  }
  // A failed node keeps its error visible for a while before we try again.
  if (existing && existing.phase === 'failed' && Date.now() - existing.phaseAt < 60_000) return existing;
  const n = newNode(owner);
  nodes.set(n.id, n);
  byOwner.set(owner, n.id);
  ensureTimer();
  busy.add(n.id);
  void rent(n)
    .catch((err) => log.warn(`rent of node ${n.id} failed`, err))
    .finally(() => busy.delete(n.id));
  return n;
}

/** The owner's READY node for a stream starting now, else null (and warm one up). */
export async function relayNodeForStream(owner: string, premium: boolean): Promise<RelayNode | null> {
  if (!isRelayEligible(owner, premium)) return null;
  const n = ensureNode(owner);
  return n && n.phase === 'ready' ? n : null;
}

// ── the box's callbacks ──────────────────────────────────────────────────────

/** POST /gpu-relay/node/ready from the box: its setup is done. */
export async function nodeReady(nodeId: string, token: string, encoder: string, note = ''): Promise<'ok' | 'unknown' | 'denied'> {
  const n = nodes.get(nodeId);
  if (!n) return 'unknown';
  if (!verifyStreamSecret(token, n.tokenHash)) return 'denied';
  n.calledBack = true;
  n.encoder = /^(nvenc|x264)$/.test(encoder) ? encoder : 'x264';
  // Why the GPU encoder failed, when it did (the box's own test output).
  const why = note.replace(/[^\w .,:()/=-]/g, ' ').slice(0, 200).trim();
  log.info('box reports ready', { node: n.id, gpu: n.gpu, encoder: n.encoder, ...(why ? { note: why } : {}) });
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
  o: { owner: string; roomName: string; streamKey: string; offerSdp: string; kind?: RelayLegKind },
): Promise<RelayOpen> {
  if (n.phase !== 'ready' || !n.ip || !n.whipPort) return { ok: false };
  const rid = randomBytes(18).toString('base64url');
  legs.set(rid, {
    rid, nodeId: n.id, owner: o.owner, roomName: o.roomName, streamKey: o.streamKey, kind: o.kind ?? 'template',
    ingressResourceUrl: null, encoder: null, createdAt: Date.now(), publishedAt: null,
  });
  const base = `http://${n.ip}:${n.whipPort}`;
  const resourceAuth = `Basic ${Buffer.from(`${n.pubUser}:${n.pubPass}`).toString('base64')}`;
  try {
    const res = await fetch(`${base}/s-${rid}/whip`, {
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
  rid: string; nodeId: string; owner: string; roomName: string; streamKey: string; kind?: RelayLegKind;
}): boolean {
  if (!nodes.has(l.nodeId) || legs.has(l.rid)) return false;
  const now = Date.now();
  legs.set(l.rid, { ...l, kind: l.kind ?? 'template', ingressResourceUrl: null, encoder: null, createdAt: now, publishedAt: now });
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

/** POST /whip/_relay/<rid> from the box's ffmpeg: on to the stream's ingress. */
export async function relayPublish(rid: string, token: string, offerSdp: string, encoder: string | null): Promise<RelayPublishResult> {
  const found = legForToken(rid, token);
  if (typeof found === 'number') return { ok: false, status: found, message: found === 401 ? 'Wrong node token' : 'No such relay session' };
  const { leg, node } = found;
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
  leg.publishedAt ??= node.lastUsedAt;
  // The box carried a stream: earlier failures are forgiven.
  node.strikes = 0;
  const headers: Record<string, string> = {};
  for (const h of PASS_HEADERS) {
    const v = res.headers.get(h);
    if (v) headers[h] = v;
  }
  log.info('relay publishing', { node: node.id, room: leg.roomName, encoder: leg.encoder });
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
}

export async function getRelayStatus(owner: string): Promise<RelayStatus> {
  owner = owner.toLowerCase();
  const base: RelayStatus = {
    enabled: relayEnabled(), eligible: false, state: 'off', since: null,
    gpu: null, location: null, encoder: null, error: null, idleMinutesLeft: null,
  };
  if (!base.enabled) return base;
  let premium = false;
  if (!config.GPU_RELAY_USERS.has(owner) && config.GPU_RELAY_MODE === 'pro') {
    try { premium = (await getUserStatus(owner)).premium; } catch { /* treat as not Pro */ }
  }
  base.eligible = isRelayEligible(owner, premium);
  if (!base.eligible) return base;
  const id = byOwner.get(owner);
  const n = id ? nodes.get(id) : undefined;
  if (!n || n.phase === 'destroying') return { ...base, state: 'idle' };
  const live = legsOf(n.id) > 0;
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
  };
}

/** POST /gpu-relay/warm: the streamer is about to go live. */
export async function warmRelay(owner: string): Promise<RelayStatus> {
  owner = owner.toLowerCase();
  const status = await getRelayStatus(owner);
  if (!status.eligible) return status;
  ensureNode(owner);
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
      };
      // Caught mid-rent: the box may or may not exist; if it does, the stray
      // sweep below destroys it. A box we can no longer talk to is replaced.
      // A booting box can still finish: it has its token, we keep the hash
      // (only a retry on another offer needs the token, and fails instead).
      if (n.phase === 'renting') setPhase(n, 'failed', 'restart');
      else if (!pubPass && n.instanceId !== null) setPhase(n, 'destroying', 'restart');
      nodes.set(n.id, n);
      if (n.phase !== 'destroying') byOwner.set(n.owner, n.id);
      // A ready node gets a full idle period after the restart.
      if (n.phase === 'ready') n.lastUsedAt = Date.now();
    }
  } catch (err) {
    log.warn('loading node records failed', err);
  }
  nodesLoaded = true;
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
    mode: config.GPU_RELAY_MODE, nodes: nodes.size, publicBase: relayPublicBase(),
    spentLastDayUsd: Math.round(spentLastDayUsd() * 100) / 100,
  });
}

// ── test hooks ───────────────────────────────────────────────────────────────

export function _resetGpuRelayForTests(): void {
  nodes.clear(); byOwner.clear(); legs.clear(); badMachines.clear(); busy.clear(); rents.clear();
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

/** Wait for in-flight rents to settle (tests). */
export async function _settleForTests(): Promise<void> {
  for (let i = 0; i < 50 && busy.size > 0; i++) await new Promise((r) => setTimeout(r, 5));
}
