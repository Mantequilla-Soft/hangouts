import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, execSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ONSTART } from '../../src/lib/gpuRelay.js';

/**
 * The box's own scripts, run for real (bash + curl) against a stub of this
 * API and of vast's API: the watchdog (gpu-relay-node/watchdog.sh) and vast's
 * onstart (ONSTART). Everything they write goes to a temp dir.
 */

const WATCHDOG = fileURLToPath(new URL('../../gpu-relay-node/watchdog.sh', import.meta.url));

interface Seen { method: string; url: string; auth: string; body: string; at: number }

let dir: string;
let server: Server;
let base: string;
let seen: Seen[];
let started: number;
let kids: ChildProcess[];
/** The stub's answer to a heartbeat (n: how many came before). */
let beat: (n: number) => { status: number; body: string; type?: string };
let destroy: (n: number) => { status: number; body: string };
let served: Record<string, string>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'relay-node-'));
  mkdirSync(join(dir, 'proc'));
  seen = []; kids = []; served = {};
  beat = () => ({ status: 200, body: '{"keep":true,"instance":4242}' });
  destroy = () => ({ status: 200, body: '{"success": true}' });
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const url = req.url ?? '';
      seen.push({ method: req.method ?? '', url, auth: String(req.headers.authorization ?? ''), body, at: Date.now() - started });
      let r: { status: number; body: string; type?: string };
      if (url === '/gpu-relay/node/heartbeat') r = beat(seen.filter((s) => s.url === url).length - 1);
      else if (url.startsWith('/vast/instances/') && req.method === 'DELETE') r = destroy(seen.filter((s) => s.method === 'DELETE').length - 1);
      else if (url.startsWith('/gpu-relay/node/') && served[url.slice(16)] !== undefined) r = { status: 200, body: served[url.slice(16)], type: 'text/plain' };
      else r = { status: 404, body: '<html><body>Not Found</body></html>', type: 'text/html' };
      res.writeHead(r.status, { 'Content-Type': r.type ?? 'application/json' });
      res.end(r.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  started = Date.now();
});

afterEach(async () => {
  for (const k of kids) { try { process.kill(-k.pid!, 'SIGKILL'); } catch { /* gone */ } }
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

function env(over: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH, HOME: dir,
    RELAY_DIR: join(dir, 'relay'), RELAY_BEAT_SEC: '0.2', RELAY_LOST_SEC: '2', RELAY_LOST_STREAM_SEC: '4',
    RELAY_VAST_API: `${base}/vast`, RELAY_PROC_DIR: join(dir, 'proc'), RELAY_VAST_KEY_FILE: join(dir, 'vast_api_key'),
    RELAY_PUBLIC_BASE: base, RELAY_NODE_ID: 'node123abc', RELAY_NODE_TOKEN: 'node-token-1',
    CONTAINER_ID: '4242', CONTAINER_API_KEY: 'instance-key-1',
    ...over,
  };
}

function run(file: string, e: NodeJS.ProcessEnv): ChildProcess {
  const k = spawn('bash', [file], { env: e, detached: true, stdio: 'ignore' });
  kids.push(k);
  return k;
}

async function until(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
}

const deletes = () => seen.filter((s) => s.method === 'DELETE');
const beats = () => seen.filter((s) => s.url === '/gpu-relay/node/heartbeat');

describe('the box\'s watchdog', () => {
  it('beats with its node token and instance, and destroys the box at once when the API lets it go', async () => {
    beat = (n) => (n < 2 ? { status: 200, body: '{"keep":true,"instance":4242}' } : { status: 410, body: '{"keep":false,"reason":"ending"}' });
    run(WATCHDOG, env());
    expect(await until(() => deletes().length > 0, 5000)).toBe(true);
    expect(beats().length).toBe(3);
    expect(beats()[0].auth).toBe('Bearer node-token-1');
    expect(JSON.parse(beats()[0].body)).toEqual({ node: 'node123abc', instance: 4242, streaming: false });
    expect(deletes()[0]).toMatchObject({ url: '/vast/instances/4242/', auth: 'Bearer instance-key-1' });
    // The keys sit in root-only files, for curl's -H @file.
    expect(statSync(join(dir, 'relay', '.vast-auth')).mode & 0o077).toBe(0);
    expect(statSync(join(dir, 'relay', '.beat-auth')).mode & 0o077).toBe(0);
  }, 10_000);

  it('a proxy\'s page is no answer (not a go, not a keep): the box goes once the API has been quiet RELAY_LOST_SEC', async () => {
    // Alternating: a 404 page, and a 200 page from something that is not the API.
    beat = (n) => (n % 2
      ? { status: 200, body: '<html><body>Just a moment...</body></html>', type: 'text/html' }
      : { status: 404, body: '<html><body>Not Found</body></html>', type: 'text/html' });
    run(WATCHDOG, env());
    expect(await until(() => deletes().length > 0, 6000)).toBe(true);
    // date +%s ticks in whole seconds: at least RELAY_LOST_SEC - 1.
    expect(deletes()[0].at).toBeGreaterThanOrEqual(900);
    expect(beats().length).toBeGreaterThan(3);
  }, 10_000);

  it('an answer that says keep resets the clock', async () => {
    // Quiet, then one keep at ~1.2 s, then quiet again: no destroy before ~3 s.
    beat = (n) => (n === 6 ? { status: 200, body: '{"keep":true,"instance":4242}' } : { status: 502, body: 'bad gateway', type: 'text/plain' });
    run(WATCHDOG, env());
    expect(await until(() => deletes().length > 0, 7000)).toBe(true);
    const keepAt = beats()[6].at;
    expect(deletes()[0].at - keepAt).toBeGreaterThanOrEqual(900);
  }, 10_000);

  it('waits longer while it carries a stream (an ffmpeg runs), and says so', async () => {
    mkdirSync(join(dir, 'proc', '77'));
    writeFileSync(join(dir, 'proc', '77', 'comm'), 'ffmpeg\n');
    mkdirSync(join(dir, 'proc', '78'));
    writeFileSync(join(dir, 'proc', '78', 'comm'), 'mediamtx\n');
    beat = () => ({ status: 503, body: '{"error":"starting"}' });
    run(WATCHDOG, env({ RELAY_LOST_STREAM_SEC: '5' }));
    await new Promise((r) => setTimeout(r, 3000));
    expect(deletes()).toEqual([]);
    expect(JSON.parse(beats()[0].body).streaming).toBe(true);
    expect(await until(() => deletes().length > 0, 6000)).toBe(true);
    expect(deletes()[0].at).toBeGreaterThanOrEqual(3900);
  }, 14_000);

  it('without CONTAINER_ID it takes the id from the API, and the key from vast\'s key file', async () => {
    writeFileSync(join(dir, 'vast_api_key'), 'file-key-2\n');
    beat = (n) => (n < 1 ? { status: 200, body: '{"keep":true,"instance":777}' } : { status: 404, body: '{"keep":false,"reason":"unknown_node"}' });
    run(WATCHDOG, env({ CONTAINER_ID: '', CONTAINER_API_KEY: '' }));
    expect(await until(() => deletes().length > 0, 5000)).toBe(true);
    expect(JSON.parse(beats()[0].body).instance).toBeNull();
    expect(JSON.parse(beats()[1].body).instance).toBe(777);
    expect(deletes()[0]).toMatchObject({ url: '/vast/instances/777/', auth: 'Bearer file-key-2' });
  }, 10_000);

  it('keeps trying when vast refuses the destroy', async () => {
    beat = () => ({ status: 410, body: '{"keep":false,"reason":"relay_off"}' });
    destroy = (n) => (n < 2 ? { status: 500, body: '{"error":"server"}' } : { status: 200, body: '{"success": true}' });
    run(WATCHDOG, env());
    expect(await until(() => deletes().length >= 3, 5000)).toBe(true);
    // Once vast took it, it asks again only after a long wait.
    await new Promise((r) => setTimeout(r, 600));
    expect(deletes().length).toBe(3);
  }, 10_000);

  it('runs only once per box', async () => {
    beat = () => ({ status: 200, body: '{"keep":true,"instance":4242}' });
    run(WATCHDOG, env());
    await until(() => beats().length > 0, 3000);
    const second = run(WATCHDOG, env());
    const code = await new Promise<number | null>((resolve) => second.on('exit', resolve));
    expect(code).toBe(0);
  }, 10_000);
});

describe('vast\'s onstart', () => {
  /** ONSTART with its box paths moved into the temp dir, and a fake apt-get. */
  function onstart(): string {
    const script = ONSTART.replaceAll('/root/', `${dir}/root/`).replaceAll('/opt/relay', `${dir}/opt/relay`);
    // Nothing left that would write to the real /root or /opt.
    expect(script.replaceAll(dir, 'TMP')).not.toMatch(/(?<!TMP)\/root\/|(?<!TMP)\/opt\/relay/);
    mkdirSync(join(dir, 'root'));
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'apt-get'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const file = join(dir, 'onstart.sh');
    writeFileSync(file, script);
    return file;
  }

  it('starts the watchdog, then runs the setup', async () => {
    const file = onstart();
    served['watchdog.sh'] = `echo watchdog >> ${dir}/ran\n`;
    served['bootstrap.sh'] = `echo bootstrap >> ${dir}/ran\n`;
    const k = run(file, { ...env(), PATH: `${dir}/bin:${process.env.PATH}` });
    await new Promise((resolve) => k.on('exit', resolve));
    expect(await until(() => existsSync(join(dir, 'ran')) && readFileSync(join(dir, 'ran'), 'utf8').split('\n').length >= 3, 3000)).toBe(true);
    expect(readFileSync(join(dir, 'ran'), 'utf8').split('\n').sort()).toEqual(['', 'bootstrap', 'watchdog']);
    expect(deletes()).toEqual([]);
  }, 10_000);

  it('a box that cannot get its setup from the API destroys itself', async () => {
    const file = onstart();
    writeFileSync(join(dir, 'root', '.vast_api_key'), 'file-key-3\n');
    const k = run(file, { ...env({ CONTAINER_API_KEY: '', RELAY_BOOT_FETCH_SEC: '0' }), PATH: `${dir}/bin:${process.env.PATH}` });
    const code = await new Promise<number | null>((resolve) => k.on('exit', resolve));
    expect(code).toBe(0);
    expect(deletes()).toHaveLength(1);
    expect(deletes()[0]).toMatchObject({ url: '/vast/instances/4242/', auth: 'Bearer file-key-3' });
    expect(readFileSync(join(dir, 'root', 'relay-boot.log'), 'utf8')).toContain('destroys itself');
  }, 10_000);
});

const OS_NAME = execSync('. /etc/os-release 2>/dev/null; echo "${VERSION_CODENAME:-os}"', { shell: '/bin/bash' }).toString().trim();

describe('vast\'s onstart on a home machine', () => {
  function onstartWithFakes(): string {
    const script = ONSTART.replaceAll('/root/', `${dir}/root/`).replaceAll('/opt/relay', `${dir}/opt/relay`);
    mkdirSync(join(dir, 'root'));
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'apt-get'), `#!/bin/sh\necho "apt-get $*" >> ${dir}/calls\nexit 0\n`, { mode: 0o755 });
    writeFileSync(join(dir, 'bin', 'dpkg'), `#!/bin/sh\necho "dpkg $*" >> ${dir}/calls\nexit 0\n`, { mode: 0o755 });
    served['watchdog.sh'] = 'exit 0\n';
    served['bootstrap.sh'] = 'exit 0\n';
    const file = join(dir, 'onstart.sh');
    writeFileSync(file, script);
    return file;
  }

  it('installs the packages an earlier box left on the volume, without apt', async () => {
    const file = onstartWithFakes();
    const debs = join(dir, 'cache', `apt-${OS_NAME}`);
    mkdirSync(debs, { recursive: true });
    writeFileSync(join(debs, 'curl_1.0_amd64.deb'), 'deb');
    const k = run(file, { ...env({ RELAY_CACHE_DIR: join(dir, 'cache') }), PATH: `${dir}/bin:${process.env.PATH}` });
    await new Promise((resolve) => k.on('exit', resolve));
    const calls = readFileSync(join(dir, 'calls'), 'utf8');
    expect(calls).toContain(`dpkg -i ${debs}/curl_1.0_amd64.deb`);
    expect(calls).not.toContain('apt-get');
    expect(readFileSync(join(dir, 'root', 'relay-boot.log'), 'utf8')).toContain('packages from the volume');
  }, 10_000);

  it('an empty volume: apt downloads into it for the next box', async () => {
    const file = onstartWithFakes();
    const k = run(file, { ...env({ RELAY_CACHE_DIR: join(dir, 'cache') }), PATH: `${dir}/bin:${process.env.PATH}` });
    await new Promise((resolve) => k.on('exit', resolve));
    const calls = readFileSync(join(dir, 'calls'), 'utf8');
    expect(calls).toContain(`-o Dir::Cache::Archives=${dir}/cache/apt-${OS_NAME} curl ca-certificates xz-utils`);
    expect(calls).toContain(`-o Dir::Cache::Archives=${dir}/cache/apt-build-${OS_NAME} gcc libc6-dev`);
    expect(existsSync(join(dir, 'cache', `apt-${OS_NAME}`, 'partial'))).toBe(true);
  }, 10_000);
});

describe('the box\'s setup on a home machine', () => {
  const BOOTSTRAP = fileURLToPath(new URL('../../gpu-relay-node/bootstrap.sh', import.meta.url));
  // The volume's name for MediaMTX with room for resent packets.
  const resendKey = (src: string) => `mediamtxresend-${/^MTX_SRC_SHA256=(\w{16})/m.exec(src)![1]}-${/^GO_SHA256=(\w{8})/m.exec(src)![1]}-1`;

  afterEach(() => {
    // MediaMTX's restart loop runs in its own session.
    try { execSync(`pkill -f '${dir}/opt/mediamtx' || true`); } catch { /* none */ }
  });

  it('takes MediaMTX, ffmpeg and the NVENC fix from the volume: no downloads, no compiler, and says so', async () => {
    const src = readFileSync(BOOTSTRAP, 'utf8');
    const mtx = /^MTX_SHA256=(\w+)/m.exec(src)![1];
    const ff = /^FFMPEG_SHA256=(\w+)/m.exec(src)![1];
    served['nvenc_onegpu.c'] = '/* shim */\n';
    served['transcode.sh'] = '#!/bin/bash\n';
    served.ready = '{"ok":true}';
    const shim = createHash('sha256').update(served['nvenc_onegpu.c']).digest('hex').slice(0, 16);
    const cache = join(dir, 'cache');
    mkdirSync(cache);
    mkdirSync(join(dir, 'bin'));
    mkdirSync(join(dir, 'usrbin'));
    writeFileSync(join(cache, `mediamtx-${mtx}`), `#!/bin/sh\necho release >> ${dir}/mtx-ran\nexit 0\n`);
    writeFileSync(join(cache, resendKey(src)), `#!/bin/sh\necho resend >> ${dir}/mtx-ran\nexit 0\n`);
    writeFileSync(join(cache, `ffmpeg-${ff}`), `#!/bin/sh\necho "ffmpeg $*" >> ${dir}/calls\nexit 0\n`);
    writeFileSync(join(cache, `nvencfix-${OS_NAME}-${shim}.so`), 'not really a library');
    for (const tool of ['gcc', 'apt-get', 'dpkg', 'nvidia-smi']) {
      writeFileSync(join(dir, 'bin', tool), `#!/bin/sh\necho "${tool} $*" >> ${dir}/calls\nexit 0\n`, { mode: 0o755 });
    }
    const port = new URL(base).port;
    const k = run(BOOTSTRAP, {
      ...env({
        RELAY_CACHE_DIR: cache, RELAY_DIR: join(dir, 'opt'), RELAY_BIN_DIR: join(dir, 'usrbin'),
        RELAY_PUB_USER: 'obsabc', RELAY_PUB_PASS: 'pw', RELAY_VIDEO_KBPS: '6000',
        PUBLIC_IPADDR: '198.51.100.7', VAST_TCP_PORT_70001: port, VAST_UDP_PORT_70000: '70000',
      }),
      PATH: `${dir}/usrbin:${dir}/bin:${process.env.PATH}`,
    });
    await new Promise((resolve) => k.on('exit', resolve));
    const ready = seen.find((s) => s.url === '/gpu-relay/node/ready');
    expect(ready).toBeDefined();
    // No sender files served: one quality. Twelve test encodes ran at once.
    expect(JSON.parse(ready!.body)).toMatchObject({ node: 'node123abc', encoder: 'nvenc', cache: 'hit', zerocopy: 1, sessions: 12, layers: 1 });
    const calls = readFileSync(join(dir, 'calls'), 'utf8');
    expect(calls).not.toMatch(/^(gcc|apt-get|dpkg) /m);
    // The all-GPU test ran: CUDA frames, scale_cuda, NVENC.
    expect(calls).toMatch(/-hwaccel_output_format cuda .*scale_cuda/);
    expect(readFileSync(join(dir, 'opt', 'env'), 'utf8')).toContain('RELAY_ZEROCOPY=1');
    expect(readFileSync(join(dir, 'opt', 'env'), 'utf8')).toContain('RELAY_LAYERS=1');
    expect(seen.some((s) => s.url.includes('github'))).toBe(false);
    // The one with room for resent packets runs, not the release.
    expect(JSON.parse(ready!.body).note).toBe('');
    expect(new Set(readFileSync(join(dir, 'mtx-ran'), 'utf8').trim().split('\n'))).toEqual(new Set(['resend']));
  }, 20_000);

  it('no Go to be had: the MediaMTX release runs, one quality, and the API is told', async () => {
    const src = readFileSync(BOOTSTRAP, 'utf8');
    served['nvenc_onegpu.c'] = '/* shim */\n';
    served['transcode.sh'] = '#!/bin/bash\n';
    served['sender-main.go'] = 'package main\n';
    served['sender-go.mod'] = 'module relay-sender\n';
    served['sender-go.sum'] = '';
    served.ready = '{"ok":true}';
    const shim = createHash('sha256').update(served['nvenc_onegpu.c']).digest('hex').slice(0, 16);
    const cache = join(dir, 'cache');
    for (const d of [cache, join(dir, 'bin'), join(dir, 'usrbin')]) mkdirSync(d);
    writeFileSync(join(cache, `mediamtx-${/^MTX_SHA256=(\w+)/m.exec(src)![1]}`), `#!/bin/sh\necho release >> ${dir}/mtx-ran\nexit 0\n`);
    writeFileSync(join(cache, `ffmpeg-${/^FFMPEG_SHA256=(\w+)/m.exec(src)![1]}`), '#!/bin/sh\nexit 0\n');
    writeFileSync(join(cache, `nvencfix-${OS_NAME}-${shim}.so`), 'not really a library');
    // The outside world is unreachable, our API is not; no waiting between tries.
    const curl = execSync('command -v curl', { encoding: 'utf8' }).trim();
    writeFileSync(join(dir, 'bin', 'curl'), `#!/bin/bash\ncase "$*" in *https://*) echo "curl $*" >> ${dir}/calls; exit 6;; esac\nexec ${curl} "$@"\n`, { mode: 0o755 });
    writeFileSync(join(dir, 'bin', 'sleep'), '#!/bin/sh\nexec /bin/sleep 0.1\n', { mode: 0o755 });
    writeFileSync(join(dir, 'bin', 'nvidia-smi'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const k = run(BOOTSTRAP, {
      ...env({
        RELAY_CACHE_DIR: cache, RELAY_DIR: join(dir, 'opt'), RELAY_BIN_DIR: join(dir, 'usrbin'),
        RELAY_PUB_USER: 'obsabc', RELAY_PUB_PASS: 'pw', RELAY_VIDEO_KBPS: '6000',
        PUBLIC_IPADDR: '198.51.100.7', VAST_TCP_PORT_70001: new URL(base).port, VAST_UDP_PORT_70000: '70000',
      }),
      PATH: `${dir}/usrbin:${dir}/bin:${process.env.PATH}`,
    });
    await new Promise((resolve) => k.on('exit', resolve));
    const ready = seen.find((s) => s.url === '/gpu-relay/node/ready');
    expect(JSON.parse(ready!.body)).toMatchObject({ encoder: 'nvenc', layers: 1, note: 'MediaMTX without the resend fix' });
    expect(new Set(readFileSync(join(dir, 'mtx-ran'), 'utf8').trim().split('\n'))).toEqual(new Set(['release']));
    expect(readFileSync(join(dir, 'calls'), 'utf8')).toMatch(/go\.dev\/dl/);
  }, 20_000);

  it('two qualities: the sender from the volume (no Go download), the real transcode passes its test, and says so', async () => {
    const src = readFileSync(BOOTSTRAP, 'utf8');
    const mtx = /^MTX_SHA256=(\w+)/m.exec(src)![1];
    const ff = /^FFMPEG_SHA256=(\w+)/m.exec(src)![1];
    const go = /^GO_SHA256=(\w+)/m.exec(src)![1];
    served['nvenc_onegpu.c'] = '/* shim */\n';
    // The probe runs transcode.sh: this stand-in notes how it was called.
    served['transcode.sh'] = `#!/bin/bash\necho "probe MTX_PATH=$MTX_PATH RELAY_LAYERS=$RELAY_LAYERS TRANSCODE_PROBE=$TRANSCODE_PROBE" >> ${dir}/calls\n`;
    served['sender-main.go'] = 'package main\n';
    served['sender-go.mod'] = 'module relay-sender\n';
    served['sender-go.sum'] = '';
    served.ready = '{"ok":true}';
    const shim = createHash('sha256').update(served['nvenc_onegpu.c']).digest('hex').slice(0, 16);
    const senderKey = `relaysender-${createHash('sha256').update(served['sender-main.go'] + served['sender-go.mod'] + served['sender-go.sum']).digest('hex').slice(0, 16)}-${go.slice(0, 8)}`;
    const cache = join(dir, 'cache');
    for (const d of [cache, join(dir, 'bin'), join(dir, 'usrbin')]) mkdirSync(d);
    writeFileSync(join(cache, `mediamtx-${mtx}`), `#!/bin/sh\necho release >> ${dir}/mtx-ran\nexit 0\n`);
    writeFileSync(join(cache, resendKey(src)), `#!/bin/sh\necho resend >> ${dir}/mtx-ran\nexit 0\n`);
    // An ffmpeg that writes the file it is asked for (the test clip).
    writeFileSync(join(cache, `ffmpeg-${ff}`), `#!/bin/bash\necho "ffmpeg $*" >> ${dir}/calls\nlast="\${@: -1}"\ncase "$last" in *.mp4) echo clip > "$last";; esac\nexit 0\n`);
    writeFileSync(join(cache, `nvencfix-${OS_NAME}-${shim}.so`), 'not really a library');
    writeFileSync(join(cache, senderKey), '#!/bin/sh\nexit 0\n');
    for (const tool of ['gcc', 'apt-get', 'dpkg', 'nvidia-smi', 'tar']) {
      writeFileSync(join(dir, 'bin', tool), `#!/bin/sh\necho "${tool} $*" >> ${dir}/calls\nexit 0\n`, { mode: 0o755 });
    }
    const port = new URL(base).port;
    const k = run(BOOTSTRAP, {
      ...env({
        RELAY_CACHE_DIR: cache, RELAY_DIR: join(dir, 'opt'), RELAY_BIN_DIR: join(dir, 'usrbin'),
        RELAY_PUB_USER: 'obsabc', RELAY_PUB_PASS: 'pw', RELAY_VIDEO_KBPS: '6000',
        PUBLIC_IPADDR: '198.51.100.7', VAST_TCP_PORT_70001: port, VAST_UDP_PORT_70000: '70000',
      }),
      PATH: `${dir}/usrbin:${dir}/bin:${process.env.PATH}`,
    });
    await new Promise((resolve) => k.on('exit', resolve));
    const ready = seen.find((s) => s.url === '/gpu-relay/node/ready');
    expect(JSON.parse(ready!.body)).toMatchObject({ encoder: 'nvenc', sessions: 12, layers: 2 });
    const calls = readFileSync(join(dir, 'calls'), 'utf8');
    expect(calls).toContain(`probe MTX_PATH=s-probe RELAY_LAYERS=2 TRANSCODE_PROBE=${dir}/opt/zc-test.mp4`);
    expect(calls).not.toMatch(/^tar /m); // no Go unpacked
    expect(readFileSync(join(dir, 'opt', 'sender.how'), 'utf8').trim()).toBe('cached');
    expect(statSync(join(dir, 'opt', 'relay-sender')).mode & 0o111).not.toBe(0);
    expect(readFileSync(join(dir, 'opt', 'env'), 'utf8')).toMatch(/^RELAY_LAYERS=2$/m);
    // The test clip is gone after the probe.
    expect(existsSync(join(dir, 'opt', 'zc-test.mp4'))).toBe(false);
  }, 20_000);
});

describe('the box\'s transcode (one per stream)', () => {
  const TRANSCODE = fileURLToPath(new URL('../../gpu-relay-node/transcode.sh', import.meta.url));
  const RID = 'A'.repeat(24);

  function setup(over: Record<string, string> = {}, ff = 'exit 1'): NodeJS.ProcessEnv {
    mkdirSync(join(dir, 'relay'));
    mkdirSync(join(dir, 'bin'));
    const vars = { RELAY_NODE_TOKEN: 'tok', RELAY_PUBLIC_BASE: base, RELAY_VIDEO_KBPS: '6000', RELAY_ENCODER: 'nvenc', RELAY_SHIM: '0', RELAY_ZEROCOPY: '1', ...over };
    writeFileSync(join(dir, 'relay', 'env'), Object.entries(vars).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
    writeFileSync(join(dir, 'bin', 'ffmpeg'), `#!/bin/bash\necho "$*" >> ${dir}/ff-args\n${ff}\n`, { mode: 0o755 });
    return { PATH: `${dir}/bin:${process.env.PATH}`, RELAY_DIR: join(dir, 'relay'), MTX_PATH: `s-${RID}` };
  }
  const runs = () => readFileSync(join(dir, 'ff-args'), 'utf8').trim().split('\n');

  it('keeps the frames on the GPU; a stream that path fails gets the old path from then on', async () => {
    const e = setup();
    let k = run(TRANSCODE, e);
    expect(await new Promise((resolve) => k.on('exit', resolve))).toBe(1);
    k = run(TRANSCODE, e);
    await new Promise((resolve) => k.on('exit', resolve));
    const [first, second] = runs();
    expect(first).toContain('-hwaccel cuda -hwaccel_output_format cuda');
    expect(first).toContain("scale_cuda=w=-2:h='min(ih,1080)'");
    expect(first).toContain('-forced-idr 1 -spatial-aq 1');
    expect(second).toContain('-hwaccel cuda -rtsp_transport');
    expect(second).not.toContain('hwaccel_output_format');
    expect(second).toContain("scale=w=-2:h='min(ih,1080)'");
    expect(existsSync(join(dir, 'relay', `plain-${RID}`))).toBe(true);
  }, 10_000);

  it('without the all-GPU path or a GPU: decode the old way, x264 on the CPU', async () => {
    const e = setup({ RELAY_ENCODER: 'x264', RELAY_ZEROCOPY: '0' });
    const k = run(TRANSCODE, e);
    await new Promise((resolve) => k.on('exit', resolve));
    expect(runs()[0]).toContain('-c:v libx264');
    expect(runs()[0]).not.toContain('hwaccel');
    expect(existsSync(join(dir, 'relay', `plain-${RID}`))).toBe(false);
  }, 10_000);

  describe('several qualities', () => {
    /**
     * setup() plus a relay-sender that notes its arguments and token, then runs `body`.
     * The default ffmpeg fails at once, but only after this run's sender has noted
     * its arguments (found by the RTP port it was given; the setup's test has no
     * sender): transcode.sh starts the sender in the background and stops it when
     * ffmpeg ends, and a sender stopped before its first line leaves nothing to check.
     */
    function ladder(over: Record<string, string> = {}, ff?: string, body = 'while true; do sleep 0.1; done') {
      const failOnceSenderIsUp = [
        `p=$(grep -o 'udp://127.0.0.1:[0-9]*' <<<"$*" | head -1 | cut -d: -f3)`,
        `if [ -n "$p" ] && [ -z "$TRANSCODE_PROBE" ]; then for i in $(seq 100); do grep -qs "127.0.0.1:$p" ${dir}/sender-args && break; sleep 0.02; done; fi`,
        'exit 1',
      ].join('\n');
      const e = setup({ RELAY_LAYERS: '2', ...over }, ff ?? failOnceSenderIsUp);
      writeFileSync(join(dir, 'relay', 'relay-sender'), `#!/bin/bash\ntrap 'echo TERM >> ${dir}/sender-term; exit 0' TERM\necho "$RELAY_NODE_TOKEN $*" >> ${dir}/sender-args\n${body}\n`, { mode: 0o755 });
      return e;
    }
    const senderRuns = () => readFileSync(join(dir, 'sender-args'), 'utf8').trim().split('\n');

    it('one ffmpeg makes 1080p and 720p for the sender and as HLS; the sender gets them on its own ports', async () => {
      const e = ladder();
      const k = run(TRANSCODE, e);
      await new Promise((resolve) => k.on('exit', resolve));
      const ff = runs()[0];
      expect(ff).toContain('-hwaccel cuda -hwaccel_output_format cuda');
      expect(ff).toContain("-filter_complex [0:v]scale_cuda=w=-2:h='min(ih,1080)'[t];[t]split=2[v0][s1];[s1]scale_cuda=w=-2:h='trunc(ih*2/3/2)*2'[v1] -map [v0] -map [v1] -map 0:a:0 -map 0:a:0 -map 0:a:0 -c:v");
      expect(ff).toContain('-b:v:0 6000k -maxrate:v:0 6000k -bufsize:v:0 12000k -b:v:1 2700k -maxrate:v:1 2700k -bufsize:v:1 5400k -force_key_frames:v');
      expect(ff).not.toContain('v:2');
      expect(ff).toContain('-af aresample=async=1 -c:a:0 libopus -c:a:1 aac -c:a:2 aac -b:a 128k');
      expect(ff).toContain('-f tee');
      expect(ff).toContain("[f=rtp:select=\\'v:0\\':rtpflags=skip_rtcp]udp://127.0.0.1:30000?pkt_size=1150&bitrate=40000000&burst_bits=400000|[f=rtp:select=\\'v:1\\':rtpflags=skip_rtcp]udp://127.0.0.1:30001?pkt_size=1150&bitrate=40000000&burst_bits=400000|[f=rtp:select=\\'a:0\\':rtpflags=skip_rtcp]rtp://127.0.0.1:30002?pkt_size=1150");
      expect(ff).toContain("[f=hls:select=\\'v:0,v:1,a:1,a:2\\':onfail=ignore");
      expect(ff).toContain("var_stream_map=\\'v:0,a:0 v:1,a:1\\'");
      expect(ff).toMatch(new RegExp(`master_pl_name=master\\.m3u8:hls_segment_filename=${dir}/relay/hls-${RID}/[0-9a-f]{8}_%v_%05d\\.ts`));
      expect(ff).toContain(`]${dir}/relay/hls-${RID}/v%v.m3u8`);
      expect(senderRuns()[0]).toBe(`tok -whip ${base}/whip/_relay/${RID}?enc=nvenc -video 127.0.0.1:30000,127.0.0.1:30001 -audio 127.0.0.1:30002 -hls-dir ${dir}/relay/hls-${RID} -hls-url ${base}/gpu-relay/feed/${RID}`);
      // ffmpeg died: the sender went with it, the HLS folder is gone.
      expect(await until(() => existsSync(join(dir, 'sender-term')), 3000)).toBe(true);
      expect(existsSync(join(dir, 'relay', `hls-${RID}`))).toBe(false);
    }, 10_000);

    it('each run takes the next ports; a first run that dies at once gives this stream one quality from then on', async () => {
      const e = ladder();
      let k = run(TRANSCODE, e);
      await new Promise((resolve) => k.on('exit', resolve));
      expect(existsSync(join(dir, 'relay', `single-${RID}`))).toBe(true);
      // The all-GPU path did not fail: it is kept for the one quality.
      expect(existsSync(join(dir, 'relay', `plain-${RID}`))).toBe(false);
      k = run(TRANSCODE, e);
      await new Promise((resolve) => k.on('exit', resolve));
      const second = runs()[1];
      expect(second).toContain(`-f whip ${base}/whip/_relay/${RID}?enc=nvenc`);
      expect(second).not.toContain('-f tee');
      expect(senderRuns()).toHaveLength(1);
      expect(readFileSync(join(dir, 'relay', 'ports.next'), 'utf8').trim()).toBe('1');
      // Another stream's run takes the next eight ports.
      const k2 = run(TRANSCODE, { ...e, MTX_PATH: `s-${'B'.repeat(24)}` });
      await new Promise((resolve) => k2.on('exit', resolve));
      expect(senderRuns()[1]).toContain('-video 127.0.0.1:30008,127.0.0.1:30009 -audio 127.0.0.1:30010');
    }, 10_000);

    it('three qualities when asked for (RELAY_LAYERS=3): 360p added', async () => {
      const e = ladder({ RELAY_LAYERS: '3' });
      const k = run(TRANSCODE, e);
      await new Promise((resolve) => k.on('exit', resolve));
      const ff = runs()[0];
      expect(ff).toContain("[t]split=3[v0][s1][s2];[s1]scale_cuda=w=-2:h='trunc(ih*2/3/2)*2'[v1];[s2]scale_cuda=w=-2:h='trunc(ih/3/2)*2'[v2] -map [v0] -map [v1] -map [v2] -map 0:a:0 -map 0:a:0 -map 0:a:0 -map 0:a:0");
      expect(ff).toContain('-b:v:2 780k');
      expect(ff).toContain('-c:a:0 libopus -c:a:1 aac -c:a:2 aac -c:a:3 aac');
      expect(ff).toContain("select=\\'v:0,v:1,v:2,a:1,a:2,a:3\\'");
      expect(ff).toContain("var_stream_map=\\'v:0,a:0 v:1,a:1 v:2,a:2\\'");
      expect(senderRuns()[0]).toContain('-video 127.0.0.1:30000,127.0.0.1:30001,127.0.0.1:30002 -audio 127.0.0.1:30003');
    }, 10_000);

    it('a count it does not know: one quality', async () => {
      const e = ladder({ RELAY_LAYERS: '5' });
      const k = run(TRANSCODE, e);
      await new Promise((resolve) => k.on('exit', resolve));
      expect(runs()[0]).toContain('-f whip');
      expect(existsSync(join(dir, 'sender-args'))).toBe(false);
    }, 10_000);

    it('the sender ending stops ffmpeg', async () => {
      const e = ladder({}, `trap 'echo TERM >> ${dir}/ff-term; exit 0' TERM\nwhile true; do sleep 0.1; done`, 'sleep 0.3; exit 3');
      const k = run(TRANSCODE, e);
      expect(await new Promise((resolve) => k.on('exit', (c) => resolve(c)))).toBe(3);
      expect(await until(() => existsSync(join(dir, 'ff-term')), 3000)).toBe(true);
    }, 10_000);

    it('the API asked for one quality (?q=1): one, and no marker', async () => {
      const e = ladder();
      for (const q of ['q%3D1', 'x%3Dy%26q%3D1', 'q=1']) {
        const k = run(TRANSCODE, { ...e, MTX_QUERY: q });
        await new Promise((resolve) => k.on('exit', resolve));
      }
      expect(runs()).toHaveLength(3);
      for (const r of runs()) expect(r).toContain('-f whip');
      expect(existsSync(join(dir, 'sender-args'))).toBe(false);
      expect(existsSync(join(dir, 'relay', `single-${RID}`))).toBe(false);
      // Other queries change nothing.
      const k = run(TRANSCODE, { ...e, MTX_QUERY: 'q%3D10' });
      await new Promise((resolve) => k.on('exit', resolve));
      expect(runs()[3]).toContain('-f tee');
    }, 10_000);

    it('without the sender on the box: one quality', async () => {
      const e = setup({ RELAY_LAYERS: '2' });
      const k = run(TRANSCODE, e);
      await new Promise((resolve) => k.on('exit', resolve));
      expect(runs()[0]).toContain('-f whip');
      expect(existsSync(join(dir, 'relay', `single-${RID}`))).toBe(false);
    }, 10_000);

    it('the setup\'s test: 2 s of the clip, no sender, no markers, nothing left behind', async () => {
      const e = ladder();
      const k = run(TRANSCODE, { ...e, MTX_PATH: 's-probe', TRANSCODE_PROBE: '/clip.mp4' });
      expect(await new Promise((resolve) => k.on('exit', (c) => resolve(c)))).toBe(1);
      expect(runs()[0]).toContain('-t 2 -i /clip.mp4 -filter_complex');
      expect(runs()[0]).toContain(`${dir}/relay/hls-probe/v%v.m3u8`);
      expect(existsSync(join(dir, 'sender-args'))).toBe(false);
      expect(existsSync(join(dir, 'relay', 'single-probe'))).toBe(false);
      expect(existsSync(join(dir, 'relay', 'hls-probe'))).toBe(false);
    }, 10_000);
  });

  it('MediaMTX stopping it stops its ffmpeg too, and that is not counted as a failure', async () => {
    const e = setup({}, `trap 'echo TERM >> ${dir}/ff-term; exit 0' TERM\nwhile true; do sleep 0.1; done`);
    const k = run(TRANSCODE, e);
    expect(await until(() => existsSync(join(dir, 'ff-args')), 3000)).toBe(true);
    process.kill(k.pid!, 'SIGINT');
    await new Promise((resolve) => k.on('exit', resolve));
    expect(await until(() => existsSync(join(dir, 'ff-term')), 3000)).toBe(true);
    expect(existsSync(join(dir, 'relay', `plain-${RID}`))).toBe(false);
  }, 10_000);
});
