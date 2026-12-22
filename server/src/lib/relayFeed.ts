import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, writeFile, rename, readdir, stat, statfs, unlink, rm, link, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Writable } from 'node:stream';
import { relayLegForFeed } from './gpuRelay.js';
import { config } from '../config.js';

/**
 * The GPU relay box's HLS files (gpu-relay-node/transcode.sh, relay-sender).
 *
 * A box that carries a stream in several qualities (1080p and 720p) also
 * uploads them as HLS: a master playlist, one playlist per quality (v0 best,
 * v1, and v2 when a box sends three) and 2 s
 * segments, every few seconds (PUT /gpu-relay/feed/:rid/:file). This server
 * keeps them and uses them INSTEAD of encoding its own copies:
 *  - HLS viewers (lib/hlsLive.ts) get the box's master playlist, so the player
 *    picks the quality their connection carries.
 *  - Rewind and clips (routes/dvr.ts) and the replay (routes/recording.ts)
 *    take the best quality's segments: hard links into a folder of their own
 *    (no copy), so each keeps them as long as it needs. The replay is joined
 *    into one MP4 at the end without re-encoding.
 * Only template (headless OBS) streams: a studio's OBS source is not what the
 * viewers watch, so its box is told no (404) and stops uploading.
 *
 * The box runs on a stranger's machine, so what it uploads is checked before
 * it is kept or served: playlists may only name this stream's own files (a
 * player never fetches from anywhere else), segments must be MPEG-TS, each
 * stream may upload about three times what its qualities carry, and nothing
 * is taken while the disk is nearly full.
 *
 * A stream that records from the box but goes on without its files (the box
 * died, OBS came back direct) gets this server's own recording for the rest
 * (headlessStreams); the replay is then joined from both parts.
 */

let ROOT = '/tmp/livekit-recordings';
const feedRoot = () => join(ROOT, 'relay');
const dvrRoot = () => join(ROOT, 'relay-dvr');
const vodRoot = () => join(ROOT, 'relay-vod');

/** Uploaded segments the live playlists no longer name are deleted after this (the links elsewhere keep theirs). */
const LIVE_KEEP_SEC = 60;
/** A feed is live while its box uploaded within this (a segment every 2 s). */
export const FEED_FRESH_MS = 8_000;
/** A feed nobody uploads to for this long is deleted. */
const FEED_GONE_MS = 5 * 60_000;
const SWEEP_MS = 15_000;
/** Segments named in the newest playlist, remembered for a rewind or replay that starts now. */
const RECENT = 8;
const MAX_PLAYLIST_BYTES = 64 * 1024;
/** The box's playlists hold six segments of 2 s. */
const SEGMENT_SEC = 2;
/** Bytes a second the box's files carry at most: best quality, 720p (45%), 360p (13%), audio per quality. */
const feedBytesPerSec = () => ((config.GPU_RELAY_VIDEO_KBPS * 1.6 + 3 * 160) * 1000) / 8;
/** One segment: three times what 2 s of the best quality carry (at least 4 MB, at most 16 MB). */
const maxSegmentBytes = () => Math.min(16 * 1024 * 1024, Math.max(4 * 1024 * 1024, Math.round(((config.GPU_RELAY_VIDEO_KBPS * 1000) / 8) * SEGMENT_SEC * 3)));
/** Per stream: three times its bytes a second, saved up for at most a minute. */
const BUDGET_SEC = 60;
const BUDGET_FACTOR = 3;
/** No uploads while the disk has less free than this, or less than 2% of it. */
const MIN_FREE_BYTES = 2 * 1024 ** 3;
const DISK_CHECK_MS = 5_000;

/** What a box may upload: the playlists, and segments `<8 hex run prefix>_<quality>_<number>.ts`. */
export const FEED_FILE_RE = /^(master\.m3u8|v[0-2]\.m3u8|[0-9a-f]{8}_[0-2]_\d{5,9}\.ts)$/;
const BEST_SEGMENT_RE = /^[0-9a-f]{8}_0_\d{5,9}\.ts$/;

/** The tags ffmpeg's HLS muxer writes; any other (keys, maps, extra renditions, sessions) is refused. */
const MEDIA_TAGS = new Set(['#EXTM3U', '#EXT-X-VERSION', '#EXT-X-TARGETDURATION', '#EXT-X-MEDIA-SEQUENCE', '#EXT-X-DISCONTINUITY-SEQUENCE',
  '#EXT-X-INDEPENDENT-SEGMENTS', '#EXT-X-PLAYLIST-TYPE', '#EXTINF', '#EXT-X-DISCONTINUITY', '#EXT-X-ENDLIST']);
const MASTER_TAGS = new Set(['#EXTM3U', '#EXT-X-VERSION', '#EXT-X-INDEPENDENT-SEGMENTS', '#EXT-X-STREAM-INF']);

/**
 * A playlist from the box, as HLS players get it: plain text, only the tags
 * above, and every address one of this stream's own files (the master names
 * v0.m3u8 to v2.m3u8, a quality's playlist its own segments). Anything else
 * could send viewers' players to another site.
 */
export function feedPlaylistOk(file: string, text: string): boolean {
  if (!/^[\x20-\x7e\t\r\n]*$/.test(text)) return false;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines[0] !== '#EXTM3U') return false;
  const master = file === 'master.m3u8';
  const tags = master ? MASTER_TAGS : MEDIA_TAGS;
  const uri = master ? /^v[0-2]\.m3u8$/ : new RegExp(`^[0-9a-f]{8}_${file.charAt(1)}_\\d{5,9}\\.ts$`);
  for (const line of lines) {
    if (line.startsWith('#')) {
      if (!tags.has(line.split(':', 1)[0]) || /URI\s*=/i.test(line)) return false;
    } else if (!uri.test(line)) {
      return false;
    }
  }
  return true;
}

/** MPEG-TS: 188-byte packets, each starting with the sync byte. */
export function looksLikeMpegTs(b: Buffer): boolean {
  if (b.length === 0 || b.length % 188 !== 0) return false;
  for (let i = 0; i < b.length; i += 188) if (b[i] !== 0x47) return false;
  return true;
}

let diskOk = true;
let diskCheckedAt = 0;
let statfsImpl: (path: string) => Promise<{ bavail: number | bigint; bsize: number | bigint; blocks: number | bigint }> = (path) => statfs(path);
let diskWarnedAt = 0;
/** Room on the disk for more uploads (checked every few seconds; when it cannot be read, yes). */
async function diskHasRoom(now: number): Promise<boolean> {
  if (now - diskCheckedAt < DISK_CHECK_MS) return diskOk;
  diskCheckedAt = now;
  try {
    await mkdir(ROOT, { recursive: true });
    const s = await statfsImpl(ROOT);
    const free = Number(s.bavail) * Number(s.bsize);
    diskOk = free >= Math.max(MIN_FREE_BYTES, Number(s.blocks) * Number(s.bsize) * 0.02);
  } catch (err) {
    log.warn('free disk space unknown', err);
    diskOk = true;
  }
  if (!diskOk && now - diskWarnedAt > 60_000) {
    diskWarnedAt = now;
    log.warn('disk nearly full: the boxes\' HLS files are refused');
  }
  return diskOk;
}

const safeName = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '_');

const log = {
  info: (msg: string, detail?: Record<string, unknown>) => console.log(`[RelayFeed] ${msg}`, detail ? JSON.stringify(detail) : ''),
  warn: (msg: string, err?: unknown) => console.warn(`[RelayFeed] ${msg}`, err instanceof Error ? err.message : (err ?? '')),
};

interface Seg { file: string; dur: number }
interface Feed {
  rid: string;
  room: string;
  dir: string;
  firstAt: number;
  lastAt: number;
  hasMaster: boolean;
  /** Best-quality segments already handed on (by name). */
  handed: Set<string>;
  /** The hand-on in progress: one playlist's at a time, in arrival order. */
  handing: Promise<void>;
  recent: Seg[];
  /** Upload budget left (bytes) and when it was last topped up. */
  budget: number;
  budgetAt: number;
  overBudgetLoggedAt: number;
}
/** lastRun: the run prefix of the last segment (a new run of the box's ffmpeg starts new timestamps). */
interface DvrTake { dir: string; lastRun: string | null }
/** A box part is one run of the box's ffmpeg (one segment prefix): one continuous MPEG-TS. */
type VodPart = { kind: 'box'; run: string; segs: Seg[] } | { kind: 'server'; egressId: string; filepath: string };
interface VodTake { dir: string; parts: VodPart[]; fromBox: boolean }

const feeds = new Map<string, Feed>();
/** room → rid of its newest feed. */
const roomFeed = new Map<string, string>();
const dvrTakes = new Map<string, DvrTake>();
const vodTakes = new Map<string, VodTake>();

// ── upload ───────────────────────────────────────────────────────────────────

export type FeedPut = { status: 204 } | { status: 400 | 401 | 404 | 413 | 429 | 507; message: string };

/** PUT /gpu-relay/feed/:rid/:file from the box (node token). */
export async function putFeedFile(rid: string, token: string, file: string, body: Buffer): Promise<FeedPut> {
  const leg = relayLegForFeed(rid, token);
  if (leg === 401) return { status: 401, message: 'Wrong node token' };
  if (typeof leg === 'number' || leg.kind !== 'template') return { status: 404, message: 'This stream takes no HLS files' };
  if (!FEED_FILE_RE.test(file)) return { status: 400, message: 'bad file' };
  const isList = file.endsWith('.m3u8');
  if (body.length > (isList ? MAX_PLAYLIST_BYTES : maxSegmentBytes())) return { status: 413, message: 'too large' };
  if (isList ? !feedPlaylistOk(file, body.toString('latin1')) : !looksLikeMpegTs(body)) {
    return { status: 400, message: isList ? 'bad playlist' : 'not MPEG-TS' };
  }

  const now = Date.now();
  if (!(await diskHasRoom(now))) return { status: 507, message: 'server disk full' };
  const cap = feedBytesPerSec() * BUDGET_FACTOR * BUDGET_SEC;
  let feed = feeds.get(rid);
  if (!feed) {
    ensureSweeper();
    const dir = join(feedRoot(), rid);
    feed = {
      rid, room: leg.roomName, dir, firstAt: now, lastAt: now, hasMaster: false, handed: new Set(), handing: Promise.resolve(), recent: [],
      budget: cap, budgetAt: now, overBudgetLoggedAt: 0,
    };
    feeds.set(rid, feed);
    // The box uploads its master playlist once: after a restart of this
    // server it is only on disk.
    feed.hasMaster = await stat(join(dir, 'master.m3u8')).then(() => true, () => false);
    log.info('box sends HLS files', { room: feed.room });
  }
  // About three times what the stream's qualities carry: more is not a stream.
  feed.budget = Math.min(cap, feed.budget + ((now - feed.budgetAt) / 1000) * feedBytesPerSec() * BUDGET_FACTOR);
  feed.budgetAt = now;
  if (body.length > feed.budget) {
    if (now - feed.overBudgetLoggedAt > 60_000) {
      feed.overBudgetLoggedAt = now;
      log.warn('box uploads more than its stream carries', { room: feed.room });
    }
    return { status: 429, message: 'over the upload budget' };
  }
  feed.budget -= body.length;
  await mkdir(feed.dir, { recursive: true });
  const tmp = join(feed.dir, `.${file}.${randomBytes(4).toString('hex')}.tmp`);
  await writeFile(tmp, body);
  await rename(tmp, join(feed.dir, file));
  feed.lastAt = now;
  if (file === 'master.m3u8') feed.hasMaster = true;
  // The newest feed of the room (OBS reconnected: a new leg, a new feed).
  const cur = roomFeed.get(feed.room);
  if (cur !== rid && (!cur || !feeds.has(cur) || feeds.get(cur)!.firstAt <= feed.firstAt)) roomFeed.set(feed.room, rid);
  if (file === 'v0.m3u8') {
    const segs = parsePlaylist(body.toString('utf8'));
    const f = feed;
    await (f.handing = f.handing.then(() => handOn(f, segs)).catch((err) => log.warn('hand-on failed', { room: f.room, err: String(err) })));
  }
  return { status: 204 };
}

/** The segments of a media playlist, with their durations. */
export function parsePlaylist(text: string): Seg[] {
  const out: Seg[] = [];
  let dur = 2;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('#EXTINF:')) { dur = Number(line.slice(8).split(',')[0]) || 2; continue; }
    if (!line || line.startsWith('#')) continue;
    out.push({ file: line.split('/').pop() ?? line, dur });
  }
  return out;
}

const segmentHere = (feed: Feed, seg: Seg) => stat(join(feed.dir, seg.file)).then(() => true, () => false);

/**
 * Hand the best quality's new segments on to rewind and the replay, in order
 * (one playlist at a time: putFeedFile queues them per stream).
 * A playlist can name a segment whose upload has not arrived yet (an older
 * sender, a retry): it waits, and so do the ones after it, until a later
 * playlist names it again. One still missing while three newer ones are here
 * never comes (its upload failed): the rest goes on without it.
 */
async function handOn(feed: Feed, segs: Seg[]): Promise<void> {
  const best = segs.filter((seg) => BEST_SEGMENT_RE.test(seg.file));
  for (const [i, seg] of best.entries()) {
    if (feed.handed.has(seg.file)) continue;
    if (!(await segmentHere(feed, seg))) {
      let newer = 0;
      for (const later of best.slice(i + 1)) if (await segmentHere(feed, later)) newer += 1;
      if (newer < 3) return;
      feed.handed.add(seg.file);
      log.warn('a segment never came, going on without it', { room: feed.room });
      continue;
    }
    feed.handed.add(seg.file);
    feed.recent.push(seg);
    if (feed.recent.length > RECENT) feed.recent.shift();
    const dvr = dvrTakes.get(feed.room);
    if (dvr) await dvrAdd(dvr, feed, seg);
    const vod = vodTakes.get(feed.room);
    if (vod?.fromBox) await vodAdd(vod, feed, seg);
  }
}

/** Hard-link one uploaded segment into `dir`. False when it is gone already. */
async function linkInto(feed: Feed, seg: Seg, dir: string): Promise<boolean> {
  try {
    await link(join(feed.dir, seg.file), join(dir, seg.file));
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EEXIST';
  }
}

const runOf = (seg: Seg) => seg.file.slice(0, 8);

async function dvrAdd(take: DvrTake, feed: Feed, seg: Seg): Promise<void> {
  if (!(await linkInto(feed, seg, take.dir))) return;
  // A new run of the box's ffmpeg (it restarted, or OBS reconnected) starts new timestamps: tell the player.
  const gap = take.lastRun !== null && take.lastRun !== runOf(seg) ? '#EXT-X-DISCONTINUITY\n' : '';
  take.lastRun = runOf(seg);
  await appendFile(join(take.dir, 'index.m3u8'), `${gap}#EXTINF:${seg.dur.toFixed(3)},\n${seg.file}\n`).catch(() => { /* dir gone */ });
}

async function vodAdd(take: VodTake, feed: Feed, seg: Seg): Promise<void> {
  if (!(await linkInto(feed, seg, take.dir))) return;
  const last = take.parts[take.parts.length - 1];
  if (last?.kind === 'box' && last.run === runOf(seg)) last.segs.push(seg);
  else take.parts.push({ kind: 'box', run: runOf(seg), segs: [seg] });
}

// ── what the rest of the server asks ─────────────────────────────────────────

function currentFeed(room: string): Feed | null {
  const rid = roomFeed.get(room);
  return rid ? feeds.get(rid) ?? null : null;
}

/** The box behind leg `rid` uploads its files right now. */
export function feedFresh(rid: string, now = Date.now()): boolean {
  const f = feeds.get(rid);
  return f !== undefined && now - f.lastAt < FEED_FRESH_MS;
}

/** Where the room's live HLS files from its box are (master.m3u8 and the rest), while the box sends them. */
export function liveFeedDir(room: string, now = Date.now()): string | null {
  const f = currentFeed(room);
  return f && f.hasMaster && now - f.lastAt < FEED_FRESH_MS ? f.dir : null;
}

/**
 * Rewind and clips from the box's best quality: a folder of hard links plus a
 * full playlist (index.m3u8), the layout the DVR egress writes, so the DVR's
 * janitor, rewind and clips work on it unchanged. Returns the folder.
 */
export async function startBoxDvr(room: string): Promise<string> {
  const dir = join(dvrRoot(), safeName(room));
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'index.m3u8'), '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n');
  const take: DvrTake = { dir, lastRun: null };
  dvrTakes.set(room, take);
  const feed = currentFeed(room);
  if (feed) for (const seg of feed.recent) await dvrAdd(take, feed, seg);
  return dir;
}

/** The DVR stopped or moved to this server's egress: no more segments for it (it removes its folder itself). */
export function stopBoxDvr(room: string): void {
  dvrTakes.delete(room);
}

/** The replay of `room` is taken from its box's best quality, starting now. */
export async function startBoxVod(room: string): Promise<void> {
  const dir = join(vodRoot(), `${safeName(room)}-${Date.now()}`);
  await mkdir(dir, { recursive: true });
  const take: VodTake = { dir, parts: [], fromBox: true };
  vodTakes.set(room, take);
  const feed = currentFeed(room);
  if (feed) for (const seg of feed.recent) await vodAdd(take, feed, seg);
}

/** The replay's recorder did not start after all: forget the take and its folder. */
export async function dropBoxVod(room: string): Promise<void> {
  const take = vodTakes.get(room);
  if (!take) return;
  vodTakes.delete(room);
  await rm(take.dir, { recursive: true, force: true }).catch(() => { /* gone */ });
}

/** The room's replay is (still) being taken from its box. */
export function vodFromBox(room: string): boolean {
  return vodTakes.get(room)?.fromBox === true;
}

/** The box's files stopped: this server's egress records the rest of the replay. */
export function addServerVodPart(room: string, egressId: string, filepath: string): void {
  const take = vodTakes.get(room);
  if (!take) return;
  take.fromBox = false;
  take.parts.push({ kind: 'server', egressId, filepath });
}

type StopServer = (egressId: string, filepath: string) => Promise<{ filePath: string; duration: number }>;

/**
 * End the room's replay: stop the server's part (when there is one) and
 * return the join, which makes ONE MP4 of the parts without re-encoding and
 * resolves with its path and length (null: nothing was recorded).
 */
export async function finishBoxVod(
  room: string, stopServer: StopServer,
): Promise<() => Promise<{ filePath: string; duration: number } | null>> {
  const take = vodTakes.get(room);
  vodTakes.delete(room);
  if (!take) return async () => null;
  type Part = { kind: 'box'; files: string[]; dur: number } | { kind: 'server'; file: string; dur: number };
  const parts: Part[] = [];
  for (const p of take.parts) {
    if (p.kind === 'box') {
      if (p.segs.length) parts.push({ kind: 'box', files: p.segs.map((s) => join(take.dir, s.file)), dur: p.segs.reduce((a, s) => a + s.dur, 0) });
    } else {
      const r = await stopServer(p.egressId, p.filepath).catch(() => null);
      if (r?.filePath) parts.push({ kind: 'server', file: r.filePath, dur: r.duration });
    }
  }
  return async () => {
    const out = join(ROOT, `${safeName(room)}-${Date.now()}.mp4`);
    try {
      if (parts.length === 0) return null;
      if (parts.length === 1 && parts[0].kind === 'server') return { filePath: parts[0].file, duration: parts[0].dur };
      if (parts.length === 1 && parts[0].kind === 'box') {
        // One run of the box's ffmpeg: its segments are one continuous MPEG-TS.
        await runFfmpeg(['-f', 'mpegts', '-i', 'pipe:0', '-c', 'copy', '-movflags', '+faststart', out], parts[0].files);
      } else {
        // Each part to MPEG-TS (an MP4's H.264 gets its parameter sets in-band),
        // then the concat demuxer lines up each part's timestamps.
        const list: string[] = [];
        for (const [i, p] of parts.entries()) {
          const ts = join(take.dir, `part${i}.ts`);
          if (p.kind === 'box') await runFfmpeg(['-f', 'mpegts', '-i', 'pipe:0', '-c', 'copy', '-f', 'mpegts', ts], p.files);
          else {
            await runFfmpeg(['-i', p.file, '-c', 'copy', '-bsf:v', 'h264_mp4toannexb', '-f', 'mpegts', ts]);
            await unlink(p.file).catch(() => { /* gone */ });
          }
          list.push(`file '${ts}'`);
        }
        const listFile = join(take.dir, 'parts.txt');
        await writeFile(listFile, `${list.join('\n')}\n`);
        await runFfmpeg(['-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-movflags', '+faststart', out]);
      }
      const duration = parts.reduce((a, p) => a + p.dur, 0);
      log.info('replay joined from the box', { room, parts: parts.length, seconds: Math.round(duration) });
      return { filePath: out, duration };
    } catch (err) {
      log.warn(`replay join failed for ${room}`, err);
      await unlink(out).catch(() => { /* none */ });
      return null;
    } finally {
      await rm(take.dir, { recursive: true, force: true }).catch(() => { /* gone */ });
    }
  };
}

// ── ffmpeg (stream copy only) ────────────────────────────────────────────────

type Runner = (args: string[], stdinFiles?: string[]) => Promise<void>;

/** Each file in turn into `sink`, deleted once read (disk stays flat); a missing one is skipped. */
async function pipeFiles(files: string[], sink: Writable): Promise<void> {
  for (const f of files) {
    await new Promise<void>((resolve, reject) => {
      const r = createReadStream(f);
      r.on('error', (err: NodeJS.ErrnoException) => (err.code === 'ENOENT' ? resolve() : reject(err)));
      r.on('end', resolve);
      r.pipe(sink, { end: false });
    });
    await unlink(f).catch(() => { /* gone */ });
  }
  sink.end();
}

const spawnFfmpeg: Runner = (args, stdinFiles) => new Promise((resolve, reject) => {
  const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: [stdinFiles ? 'pipe' : 'ignore', 'ignore', 'pipe'] });
  let err = '';
  p.stderr?.on('data', (d) => { if (err.length < 2000) err += String(d); });
  p.on('error', reject);
  p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${err.trim().slice(0, 300)}`))));
  if (stdinFiles && p.stdin) {
    p.stdin.on('error', () => { /* ffmpeg ended early: its exit code says why */ });
    pipeFiles(stdinFiles, p.stdin).catch(() => p.kill('SIGKILL'));
  }
});
let runFfmpeg: Runner = spawnFfmpeg;

// ── housekeeping ─────────────────────────────────────────────────────────────

async function pruneOld(dir: string, keepSec: number, now: number): Promise<void> {
  for (const f of await readdir(dir).catch(() => [] as string[])) {
    if (!f.endsWith('.ts')) continue;
    const s = await stat(join(dir, f)).catch(() => null);
    if (s && now - s.mtimeMs > keepSec * 1000) await unlink(join(dir, f)).catch(() => { /* raced */ });
  }
}

let booted = false;

/** One pass: drop feeds nobody uploads to, prune old segments; at boot, folders left by an earlier run. */
export async function sweepRelayFeeds(now = Date.now()): Promise<void> {
  if (!booted) {
    booted = true;
    for (const [root, maxAgeMs] of [[feedRoot(), 10 * 60_000], [dvrRoot(), 10 * 60_000], [vodRoot(), 2 * 24 * 3600_000]] as const) {
      for (const d of await readdir(root).catch(() => [] as string[])) {
        const s = await stat(join(root, d)).catch(() => null);
        if (s && now - s.mtimeMs > maxAgeMs) await rm(join(root, d), { recursive: true, force: true }).catch(() => { /* raced */ });
      }
    }
  }
  for (const f of [...feeds.values()]) {
    if (now - f.lastAt > FEED_GONE_MS) {
      feeds.delete(f.rid);
      if (roomFeed.get(f.room) === f.rid) roomFeed.delete(f.room);
      await rm(f.dir, { recursive: true, force: true }).catch(() => { /* gone */ });
      continue;
    }
    await pruneOld(f.dir, LIVE_KEEP_SEC, now);
  }
}

let sweeper: ReturnType<typeof setInterval> | null = null;
/**
 * Started by the first upload (a server whose boxes send no files runs no
 * sweep), or at boot with the relay on (startRelayFeeds), which also clears
 * what an earlier run left.
 */
export function startRelayFeeds(): void {
  ensureSweeper();
  void sweepRelayFeeds().catch((err) => log.warn('sweep failed', err));
}
function ensureSweeper(): void {
  if (sweeper) return;
  sweeper = setInterval(() => { void sweepRelayFeeds().catch((err) => log.warn('sweep failed', err)); }, SWEEP_MS);
  sweeper.unref?.();
}

// ── tests ────────────────────────────────────────────────────────────────────

export function _resetRelayFeedForTests(root?: string): void {
  if (sweeper) clearInterval(sweeper);
  sweeper = null;
  feeds.clear();
  roomFeed.clear();
  dvrTakes.clear();
  vodTakes.clear();
  booted = true;
  if (root) ROOT = root;
  runFfmpeg = spawnFfmpeg;
  statfsImpl = (path) => statfs(path);
  diskOk = true; diskCheckedAt = 0; diskWarnedAt = 0;
}

export function _setDiskForTests(fn: typeof statfsImpl): void {
  statfsImpl = fn;
  diskCheckedAt = 0;
}

export function _setFfmpegForTests(fn: Runner | null): void {
  runFfmpeg = fn ?? spawnFfmpeg;
}

export function _feedForTests(rid: string): Feed | undefined {
  return feeds.get(rid);
}
