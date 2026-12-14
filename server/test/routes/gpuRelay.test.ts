import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { makeToken } from '../setup.js';
import { config } from '../../src/config.js';

vi.mock('../../src/lib/users.js', () => ({
  isUserBanned: vi.fn().mockResolvedValue(false),
  isUserPremium: vi.fn().mockResolvedValue(false),
  getUserStatus: vi.fn().mockResolvedValue({ banned: false, premium: false }),
}));
vi.mock('../../src/lib/vastClient.js', () => ({
  VastError: class VastError extends Error {},
  searchOffers: vi.fn().mockResolvedValue([]),
  createInstance: vi.fn(),
  showInstance: vi.fn().mockResolvedValue(null),
  listInstances: vi.fn().mockResolvedValue([]),
  destroyInstance: vi.fn().mockResolvedValue(true),
}));

let app: FastifyInstance;
let n = 0;
const ip = () => `10.7.${Math.floor(++n / 250)}.${n % 250 + 1}`;
const saved = { m: config.GPU_RELAY_MODE, k: config.VAST_API_KEY, u: config.GPU_RELAY_USERS };

beforeAll(async () => { app = await buildApp(); });
afterEach(async () => {
  Object.assign(config, { GPU_RELAY_MODE: saved.m, VAST_API_KEY: saved.k, GPU_RELAY_USERS: saved.u });
  (await import('../../src/lib/gpuRelay.js'))._resetGpuRelayForTests();
});

function relayOn() {
  Object.assign(config, { GPU_RELAY_MODE: 'allowlist', VAST_API_KEY: 'k', GPU_RELAY_USERS: new Set(['badadib']) });
}

describe('GET /gpu-relay/status', () => {
  it('needs a session', async () => {
    expect((await app.inject({ method: 'GET', url: '/gpu-relay/status', remoteAddress: ip() })).statusCode).toBe(401);
  });

  it('says off while the relay is off, and the state for a relay account', async () => {
    const auth = { authorization: `Bearer ${await makeToken('badadib')}` };
    const off = await app.inject({ method: 'GET', url: '/gpu-relay/status', headers: auth, remoteAddress: ip() });
    expect(off.json()).toMatchObject({ enabled: false, eligible: false, state: 'off' });
    relayOn();
    const on = await app.inject({ method: 'GET', url: '/gpu-relay/status', headers: auth, remoteAddress: ip() });
    expect(on.json()).toMatchObject({ enabled: true, eligible: true, state: 'idle' });
  });
});

describe('POST /gpu-relay/warm', () => {
  it('starts a box for a relay account (no offer here: it fails visibly) and nothing for others', async () => {
    relayOn();
    const vast = await import('../../src/lib/vastClient.js');
    const other = await app.inject({ method: 'POST', url: '/gpu-relay/warm', headers: { authorization: `Bearer ${await makeToken('dave')}` }, remoteAddress: ip() });
    expect(other.json()).toMatchObject({ eligible: false });
    expect(vast.searchOffers).not.toHaveBeenCalled();
    const res = await app.inject({ method: 'POST', url: '/gpu-relay/warm', headers: { authorization: `Bearer ${await makeToken('badadib')}` }, remoteAddress: ip() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ eligible: true, state: 'starting' });
    await (await import('../../src/lib/gpuRelay.js'))._settleForTests();
    expect(vast.searchOffers).toHaveBeenCalledTimes(1);
  });
});

describe('GET /gpu-relay/node/:file', () => {
  it('serves the box\'s setup files only while the relay is on, and only those', async () => {
    expect((await app.inject({ method: 'GET', url: '/gpu-relay/node/bootstrap.sh', remoteAddress: ip() })).statusCode).toBe(404);
    relayOn();
    const res = await app.inject({ method: 'GET', url: '/gpu-relay/node/bootstrap.sh', remoteAddress: ip() });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('MTX_SHA256=');
    expect(res.body).toContain('FFMPEG_SHA256=');
    for (const f of ['transcode.sh', 'nvenc_onegpu.c', 'watchdog.sh']) {
      expect((await app.inject({ method: 'GET', url: `/gpu-relay/node/${f}`, remoteAddress: ip() })).statusCode).toBe(200);
    }
    for (const f of ['..%2Fsrc%2Fconfig.ts', 'env', '.env']) {
      expect((await app.inject({ method: 'GET', url: `/gpu-relay/node/${f}`, remoteAddress: ip() })).statusCode).toBe(404);
    }
  });
});

describe('POST /gpu-relay/node/ready', () => {
  it('wants a node id and token, and knows only its own nodes', async () => {
    relayOn();
    const post = (body: unknown, auth = 'Bearer t') => app.inject({ method: 'POST', url: '/gpu-relay/node/ready', headers: { authorization: auth }, payload: body as object, remoteAddress: ip() });
    expect((await post({ encoder: 'nvenc' })).statusCode).toBe(400);
    expect((await post({ node: 'abc123', encoder: 'nvenc' }, '')).statusCode).toBe(400);
    expect((await post({ node: 'abc123', encoder: 'nvenc' })).statusCode).toBe(404);
  });
});

describe('POST /gpu-relay/node/heartbeat', () => {
  const post = (body: unknown, auth = 'Bearer t') => app.inject({ method: 'POST', url: '/gpu-relay/node/heartbeat', headers: { authorization: auth }, payload: body as object, remoteAddress: ip() });

  it('says keep:false while the relay is off, so every box goes', async () => {
    const res = await post({ node: 'abc123', instance: 5 });
    expect(res.statusCode).toBe(410);
    expect(res.json()).toEqual({ keep: false, reason: 'relay_off' });
  });

  it('wants a node id and token; an unknown node waits for the records, then goes', async () => {
    relayOn();
    expect((await post({ instance: 5 })).statusCode).toBe(400);
    expect((await post({ node: 'abc123' }, '')).statusCode).toBe(400);
    const early = await post({ node: 'abc123', instance: 5 });
    expect(early.statusCode).toBe(503);
    expect(early.body).not.toContain('keep');
    const gr = await import('../../src/lib/gpuRelay.js');
    await gr.startGpuRelay();
    const res = await post({ node: 'abc123', instance: 'x' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ keep: false, reason: 'unknown_node' });
  });
});
