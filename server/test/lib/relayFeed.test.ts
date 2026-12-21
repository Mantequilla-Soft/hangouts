import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, utimesSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The relay box's HLS files (lib/relayFeed.ts), on a real temp folder: the
 * upload, the live folder HLS viewers get, the hard links rewind and the
 * replay take, the replay join and the sweep. The leg lookup is faked.
 */

const legs = vi.hoisted(() => new Map<string, { roomName: string; kind: 'template' | 'studio'; token: string }>());
vi.mock('../../src/lib/gpuRelay.js', () => ({
  relayLegForFeed: (rid: string, token: string) => {
    const l = legs.get(rid);
    if (!l) return 404;
    if (l.token !== token) return 401;
    return { roomName: l.roomName, kind: l.kind };
  },
}));

import * as feed from '../../src/lib/relayFeed.js';

const RID = 'A'.repeat(24);
const RID2 = 'B'.repeat(24);
let root: string;

const playlist = (segs: Array<[string, number]>, seq = 0) =>
  `#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:${seq}\n${segs.map(([f, d]) => `#EXTINF:${d.toFixed(6)},\n${f}`).join('\n')}\n`;
const put = (rid: string, file: string, body: string | Buffer, token = 'tok') => feed.putFeedFile(rid, token, file, Buffer.isBuffer(body) ? body : Buffer.from(body));

/** The box's upload order for one segment of each quality, then the playlists. */
async function sendSegment(rid: string, pfx: string, n: number, upTo: number[] = [n]) {
  const name = (v: number, k: number) => `${pfx}_${v}_${String(k).padStart(5, '0')}.ts`;
  for (const v of [0, 1, 2]) expect(await put(rid, name(v, n), `seg ${v} ${n}`)).toEqual({ status: 204 });
  for (const v of [0, 1, 2]) await put(rid, `v${v}.m3u8`, playlist(upTo.map((k) => [name(v, k), 2])));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'relay-feed-'));
  feed._resetRelayFeedForTests(root);
  legs.clear();
  legs.set(RID, { roomName: 'alice-room1', kind: 'template', token: 'tok' });
  legs.set(RID2, { roomName: 'alice-room1', kind: 'template', token: 'tok' });
});

afterEach(() => {
  feed._resetRelayFeedForTests();
  rmSync(root, { recursive: true, force: true });
});

describe('upload', () => {
  it('takes the box\'s files with its node token, for a template stream only', async () => {
    expect(await put(RID, 'master.m3u8', '#EXTM3U\n', 'wrong')).toEqual({ status: 401, message: expect.any(String) });
    expect(await put('C'.repeat(24), 'master.m3u8', '#EXTM3U\n')).toMatchObject({ status: 404 });
    legs.set('D'.repeat(24), { roomName: 'alice-studio', kind: 'studio', token: 'tok' });
    // A studio's OBS source is not what viewers watch: 404, and the box stops uploading.
    expect(await put('D'.repeat(24), 'master.m3u8', '#EXTM3U\n')).toMatchObject({ status: 404 });
    expect(await put(RID, 'master.m3u8', '#EXTM3U\n')).toEqual({ status: 204 });
    expect(readFileSync(join(root, 'relay', RID, 'master.m3u8'), 'utf8')).toBe('#EXTM3U\n');
  });

  it('takes only the names the box writes, and not too much', async () => {
    for (const bad of ['../x.ts', 'index.m3u8', 'v3.m3u8', 'abcd_0_00001.ts', '0123abcd_3_00001.ts', 'live.m3u8', 'x.mp4']) {
      expect(await put(RID, bad, 'x')).toMatchObject({ status: 400 });
    }
    expect(await put(RID, '0123abcd_0_00001.ts', Buffer.alloc(17 * 1024 * 1024))).toMatchObject({ status: 413 });
    expect(await put(RID, 'v0.m3u8', Buffer.alloc(65 * 1024))).toMatchObject({ status: 413 });
    expect(await put(RID, '0123abcd_2_00001.ts', 'ok')).toEqual({ status: 204 });
    // Written whole (temp name, then renamed): no temp files stay.
    expect(readdirSync(join(root, 'relay', RID))).toEqual(['0123abcd_2_00001.ts']);
  });
});

describe('live HLS from the box', () => {
  it('is there once the master playlist came, and goes when the box stops uploading', async () => {
    const now = Date.now();
    await sendSegment(RID, 'aaaaaaaa', 0);
    expect(feed.liveFeedDir('alice-room1')).toBeNull();
    await put(RID, 'master.m3u8', '#EXTM3U\nv0.m3u8\n');
    expect(feed.liveFeedDir('alice-room1')).toBe(join(root, 'relay', RID));
    expect(feed.feedFresh(RID)).toBe(true);
    expect(feed.liveFeedDir('alice-room1', now + feed.FEED_FRESH_MS + 1000)).toBeNull();
    expect(feed.feedFresh(RID, now + feed.FEED_FRESH_MS + 1000)).toBe(false);
    expect(feed.liveFeedDir('other-room')).toBeNull();
  });

  it('after a restart of this server the master playlist is known from the disk (the box sends it once)', async () => {
    await put(RID, 'master.m3u8', '#EXTM3U\n');
    feed._resetRelayFeedForTests(root);
    await sendSegment(RID, 'aaaaaaaa', 0);
    expect(feed.liveFeedDir('alice-room1')).toBe(join(root, 'relay', RID));
  });

  it('OBS came back on a new leg: the room\'s newest feed is the one served', async () => {
    await put(RID, 'master.m3u8', '#EXTM3U\n');
    await new Promise((r) => setTimeout(r, 5));
    await put(RID2, 'master.m3u8', '#EXTM3U\n');
    expect(feed.liveFeedDir('alice-room1')).toBe(join(root, 'relay', RID2));
    // The old box still uploading late does not take the room back.
    await put(RID, 'v0.m3u8', playlist([]));
    expect(feed.liveFeedDir('alice-room1')).toBe(join(root, 'relay', RID2));
  });
});

describe('rewind and clips from the box', () => {
  it('links the best quality into a DVR folder with a full playlist, from the segments just sent on', async () => {
    await sendSegment(RID, 'aaaaaaaa', 0);
    await sendSegment(RID, 'aaaaaaaa', 1, [0, 1]);
    const dir = await feed.startBoxDvr('alice-room1');
    await sendSegment(RID, 'aaaaaaaa', 2, [0, 1, 2]);
    expect(readdirSync(dir).sort()).toEqual(['aaaaaaaa_0_00000.ts', 'aaaaaaaa_0_00001.ts', 'aaaaaaaa_0_00002.ts', 'index.m3u8']);
    // Hard links: the same file, no copy.
    expect(statSync(join(dir, 'aaaaaaaa_0_00002.ts')).ino).toBe(statSync(join(root, 'relay', RID, 'aaaaaaaa_0_00002.ts')).ino);
    const index = readFileSync(join(dir, 'index.m3u8'), 'utf8');
    expect(index.match(/#EXTINF:2\.000,\naaaaaaaa_0_0000\d\.ts/g)).toHaveLength(3);

    // OBS reconnected through the box: a new run, new timestamps.
    await sendSegment(RID2, 'bbbbbbbb', 0);
    expect(readFileSync(join(dir, 'index.m3u8'), 'utf8')).toMatch(/aaaaaaaa_0_00002\.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:2\.000,\nbbbbbbbb_0_00000\.ts\n$/);

    feed.stopBoxDvr('alice-room1');
    await sendSegment(RID2, 'bbbbbbbb', 1, [0, 1]);
    expect(existsSync(join(dir, 'bbbbbbbb_0_00001.ts'))).toBe(false);
  });
});

describe('the replay from the box', () => {
  it('one run of the box: its segments piped into one MP4, the folder gone after', async () => {
    const calls: Array<{ args: string[]; files?: string[] }> = [];
    feed._setFfmpegForTests(async (args, files) => { calls.push({ args, files }); });
    await sendSegment(RID, 'aaaaaaaa', 0);
    await feed.startBoxVod('alice-room1');
    expect(feed.vodFromBox('alice-room1')).toBe(true);
    await sendSegment(RID, 'aaaaaaaa', 1, [0, 1]);
    await sendSegment(RID, 'aaaaaaaa', 2, [1, 2]);
    const stopServer = vi.fn();
    const join_ = await feed.finishBoxVod('alice-room1', stopServer);
    expect(feed.vodFromBox('alice-room1')).toBe(false);
    const built = await join_();
    expect(stopServer).not.toHaveBeenCalled();
    expect(built).toEqual({ filePath: expect.stringMatching(new RegExp(`^${root}/alice-room1-\\d+\\.mp4$`)), duration: 6 });
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual(['-f', 'mpegts', '-i', 'pipe:0', '-c', 'copy', '-movflags', '+faststart', built!.filePath]);
    expect(calls[0].files!.map((f) => f.split('/').pop())).toEqual(['aaaaaaaa_0_00000.ts', 'aaaaaaaa_0_00001.ts', 'aaaaaaaa_0_00002.ts']);
    expect(readdirSync(join(root, 'relay-vod'))).toEqual([]);
  });

  it('the box stopped mid-stream: the server\'s part is stopped, both parts joined in order', async () => {
    const calls: string[][] = [];
    feed._setFfmpegForTests(async (args) => { calls.push(args); });
    await feed.startBoxVod('alice-room1');
    await sendSegment(RID, 'aaaaaaaa', 0);
    feed.addServerVodPart('alice-room1', 'EG_REST', '/rec/rest.mp4');
    // Files of a box that came back later are not taken: the server records the rest.
    await sendSegment(RID2, 'bbbbbbbb', 0);
    const stopServer = vi.fn().mockResolvedValue({ filePath: '/rec/rest-final.mp4', duration: 30 });
    const built = await (await feed.finishBoxVod('alice-room1', stopServer))();
    expect(stopServer).toHaveBeenCalledWith('EG_REST', '/rec/rest.mp4');
    expect(built).toEqual({ filePath: expect.stringMatching(/\.mp4$/), duration: 32 });
    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual(expect.arrayContaining(['pipe:0', '-f', 'mpegts']));
    expect(calls[1]).toEqual(expect.arrayContaining(['/rec/rest-final.mp4', '-bsf:v', 'h264_mp4toannexb']));
    expect(calls[2].slice(0, 6)).toEqual(['-f', 'concat', '-safe', '0', '-i', expect.stringMatching(/parts\.txt$/)]);
  });

  it('the box\'s ffmpeg restarted (a new segment prefix): two parts, joined so the timestamps line up', async () => {
    const calls: string[][] = [];
    feed._setFfmpegForTests(async (args) => { calls.push(args); });
    await feed.startBoxVod('alice-room1');
    await sendSegment(RID, 'aaaaaaaa', 0);
    await sendSegment(RID, 'aaaaaaaa', 1, [0, 1]);
    await sendSegment(RID, 'cccccccc', 0, [0]);
    const built = await (await feed.finishBoxVod('alice-room1', vi.fn()))();
    expect(built?.duration).toBe(6);
    expect(calls.map((a) => a[0] === '-f' && a[1] === 'concat' ? 'concat' : 'ts')).toEqual(['ts', 'ts', 'concat']);
  });

  it('a recorder that did not start: the take and its folder go', async () => {
    await feed.startBoxVod('alice-room1');
    expect(readdirSync(join(root, 'relay-vod'))).toHaveLength(1);
    await feed.dropBoxVod('alice-room1');
    expect(feed.vodFromBox('alice-room1')).toBe(false);
    expect(readdirSync(join(root, 'relay-vod'))).toEqual([]);
    await sendSegment(RID, 'aaaaaaaa', 0);
    expect(readdirSync(join(root, 'relay-vod'))).toEqual([]);
  });

  it('only the server recorded (the box\'s files never came): its file is the replay, nothing joined', async () => {
    const run = vi.fn();
    feed._setFfmpegForTests(run);
    await feed.startBoxVod('alice-room1');
    feed.addServerVodPart('alice-room1', 'EG_1', '/rec/a.mp4');
    const built = await (await feed.finishBoxVod('alice-room1', async () => ({ filePath: '/rec/a-final.mp4', duration: 61 })))();
    expect(built).toEqual({ filePath: '/rec/a-final.mp4', duration: 61 });
    expect(run).not.toHaveBeenCalled();
  });

  it('nothing recorded, or no replay started: null', async () => {
    await feed.startBoxVod('alice-room1');
    expect(await (await feed.finishBoxVod('alice-room1', vi.fn()))()).toBeNull();
    expect(await (await feed.finishBoxVod('no-room', vi.fn()))()).toBeNull();
  });

  const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
  it.skipIf(!hasFfmpeg)('for real: segments of one encode make a playable MP4 of their length', async () => {
    const src = join(root, 'src');
    mkdirSync(src);
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30',
      '-f', 'lavfi', '-i', 'sine=sample_rate=48000', '-t', '6', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-c:a', 'aac',
      '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0', '-hls_segment_filename', join(src, 'cccccccc_0_%05d.ts'), join(src, 'v0.m3u8')]);
    await feed.startBoxVod('alice-room1');
    for (const f of readdirSync(src).filter((x) => x.endsWith('.ts')).sort()) await put(RID, f, readFileSync(join(src, f)));
    await put(RID, 'v0.m3u8', readFileSync(join(src, 'v0.m3u8')));
    const built = await (await feed.finishBoxVod('alice-room1', vi.fn()))();
    expect(built?.duration).toBeCloseTo(6, 0);
    const probe = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_name', '-of', 'csv=p=0', built!.filePath], { encoding: 'utf8' });
    expect(probe).toMatch(/h264/);
    expect(probe).toMatch(/aac/);
    expect(Number(probe.trim().split('\n').pop())).toBeGreaterThan(5.5);
  }, 30_000);

  it.skipIf(!hasFfmpeg)('for real: a box part and the server\'s MP4 for the rest join into one playable MP4', async () => {
    const src = join(root, 'src2');
    mkdirSync(src);
    const lavfi = ['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30', '-f', 'lavfi', '-i', 'sine=sample_rate=48000'];
    const enc = ['-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-c:a', 'aac'];
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...lavfi, '-t', '4', ...enc,
      '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0', '-hls_segment_filename', join(src, 'dddddddd_0_%05d.ts'), join(src, 'v0.m3u8')]);
    const rest = join(root, 'rest.mp4');
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...lavfi, '-t', '3', ...enc, rest]);
    await feed.startBoxVod('alice-room1');
    for (const f of readdirSync(src).filter((x) => x.endsWith('.ts')).sort()) await put(RID, f, readFileSync(join(src, f)));
    await put(RID, 'v0.m3u8', readFileSync(join(src, 'v0.m3u8')));
    feed.addServerVodPart('alice-room1', 'EG_REST', rest);
    const built = await (await feed.finishBoxVod('alice-room1', async () => ({ filePath: rest, duration: 3 })))();
    expect(built?.duration).toBeCloseTo(7, 0);
    const dur = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', built!.filePath], { encoding: 'utf8' }).trim());
    expect(dur).toBeGreaterThan(6.5);
    expect(dur).toBeLessThan(7.6);
    // The server's part was turned into the join and is gone.
    expect(existsSync(rest)).toBe(false);
  }, 30_000);
});

describe('sweep', () => {
  it('prunes uploaded segments after a minute and drops a feed nobody uploads to', async () => {
    await sendSegment(RID, 'aaaaaaaa', 0);
    await put(RID, 'master.m3u8', '#EXTM3U\n');
    const dir = join(root, 'relay', RID);
    const old = new Date(Date.now() - 61_000);
    utimesSync(join(dir, 'aaaaaaaa_1_00000.ts'), old, old);
    await feed.sweepRelayFeeds();
    expect(existsSync(join(dir, 'aaaaaaaa_1_00000.ts'))).toBe(false);
    expect(existsSync(join(dir, 'aaaaaaaa_0_00000.ts'))).toBe(true);
    await feed.sweepRelayFeeds(Date.now() + 6 * 60_000);
    expect(existsSync(dir)).toBe(false);
    expect(feed.liveFeedDir('alice-room1')).toBeNull();
  });

  it('a segment pruned from the live folder stays where rewind linked it', async () => {
    const dvr = await feed.startBoxDvr('alice-room1');
    await sendSegment(RID, 'aaaaaaaa', 0);
    const old = new Date(Date.now() - 61_000);
    utimesSync(join(root, 'relay', RID, 'aaaaaaaa_0_00000.ts'), old, old);
    await feed.sweepRelayFeeds();
    expect(existsSync(join(root, 'relay', RID, 'aaaaaaaa_0_00000.ts'))).toBe(false);
    expect(readFileSync(join(dvr, 'aaaaaaaa_0_00000.ts'), 'utf8')).toBe('seg 0 0');
  });

  it('parses a playlist\'s segments and lengths', () => {
    expect(feed.parsePlaylist(playlist([['a_0_00001.ts', 2], ['a_0_00002.ts', 1.5]]))).toEqual([
      { file: 'a_0_00001.ts', dur: 2 }, { file: 'a_0_00002.ts', dur: 1.5 },
    ]);
  });
});
