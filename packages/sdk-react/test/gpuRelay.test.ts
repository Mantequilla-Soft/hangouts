import { describe, expect, it, vi, afterEach } from 'vitest';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  describeGpuRelay, fillGpuRelayLabel, gpuRelayBox, gpuRelayLabels, gpuRelayApi, watchGpuRelay,
  DEFAULT_GPU_RELAY_LABELS, GPU_RELAY_LABEL_KEYS, type GpuRelayStatus,
} from '../src/lib/gpuRelay.js';
import { GpuRelayStatusLine } from '../src/components/room/GpuRelayStatusLine.js';
import * as sdk from '../src/index.js';

const NOW = 1_800_000_000_000;

function st(over: Partial<GpuRelayStatus> = {}): GpuRelayStatus {
  return {
    enabled: true, eligible: true, state: 'idle', since: null, gpu: null, location: null,
    encoder: null, error: null, idleMinutesLeft: null, ...over,
  };
}

afterEach(() => { vi.useRealTimers(); });

describe('describeGpuRelay', () => {
  it('shows nothing without an answer, with the relay off, or not on for this streamer', () => {
    expect(describeGpuRelay(null)).toBeNull();
    expect(describeGpuRelay(st({ enabled: false }))).toBeNull();
    expect(describeGpuRelay(st({ eligible: false }))).toBeNull();
    expect(describeGpuRelay(st({ state: 'off' }))).toBeNull();
  });

  it('idle offers Start; starting counts the time and says OBS goes direct meanwhile', () => {
    expect(describeGpuRelay(st())).toMatchObject({ tone: 'muted', text: 'idle', action: 'start' });
    const s = describeGpuRelay(st({ state: 'starting', since: NOW - 135_000 }), { now: NOW });
    expect(s).toMatchObject({ tone: 'busy', text: 'starting', note: 'direct', action: null, vars: { elapsed: '2:15', min: 6 } });
  });

  it('ready names the server and when it switches off; with a stream already on air it asks for a reconnect', () => {
    const ready = st({ state: 'ready', gpu: 'Q RTX 4000', location: 'Spain, ES', idleMinutesLeft: 7 });
    expect(describeGpuRelay(ready)).toMatchObject({
      tone: 'ok', text: 'ready', vars: { box: 'Q RTX 4000 · Spain' }, note: 'readyIdle', noteVars: { min: 7 },
    });
    expect(describeGpuRelay(ready, { streamLive: true })).toMatchObject({ tone: 'warn', text: 'reconnect', note: null });
    expect(describeGpuRelay(st({ state: 'ready', gpu: 'T4' }))).toMatchObject({ note: null, vars: { box: 'T4' } });
  });

  it('live carries the stream; failed offers Try again and says OBS goes direct', () => {
    expect(describeGpuRelay(st({ state: 'live', gpu: 'RTX 3060', location: 'France, FR' }))).toMatchObject({
      tone: 'live', text: 'live', vars: { box: 'RTX 3060 · France' },
    });
    expect(describeGpuRelay(st({ state: 'failed', error: 'no_offer' }))).toMatchObject({
      tone: 'warn', text: 'failed', note: 'direct', action: 'retry',
    });
  });
});

describe('labels', () => {
  it('fills placeholders and leaves unknown ones', () => {
    expect(fillGpuRelayLabel('Ready: {box} in {min} min {x}', { box: 'T4', min: 3 })).toBe('Ready: T4 in 3 min {x}');
  });

  it('takes any subset, ignores blanks, has every key in English', () => {
    const l = gpuRelayLabels({ title: 'GPU-Relay', idle: '  ' });
    expect(l.title).toBe('GPU-Relay');
    expect(l.idle).toBe(DEFAULT_GPU_RELAY_LABELS.idle);
    for (const k of GPU_RELAY_LABEL_KEYS) expect(DEFAULT_GPU_RELAY_LABELS[k]).toBeTruthy();
    expect(Object.keys(DEFAULT_GPU_RELAY_LABELS).sort()).toEqual([...GPU_RELAY_LABEL_KEYS].sort());
  });

  it('the server box is the GPU and the country without its code', () => {
    expect(gpuRelayBox({ gpu: 'RTX 4060 Ti', location: 'Germany, DE' })).toBe('RTX 4060 Ti · Germany');
    expect(gpuRelayBox({ gpu: null, location: 'Romania' })).toBe('Romania');
    expect(gpuRelayBox({ gpu: '', location: null })).toBe('');
  });
});

describe('gpuRelayApi', () => {
  it('reads and warms with the session token', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify(st()), { status: 200 }));
    await gpuRelayApi.status('https://api.example/', 'tok', f);
    await gpuRelayApi.warm('https://api.example', 'tok', f);
    expect(f.mock.calls[0]).toEqual(['https://api.example/gpu-relay/status', expect.objectContaining({ method: 'GET', headers: { Authorization: 'Bearer tok' } })]);
    expect(f.mock.calls[1]).toEqual(['https://api.example/gpu-relay/warm', expect.objectContaining({ method: 'POST', body: '{}' })]);
  });
});

describe('watchGpuRelay', () => {
  const flush = () => new Promise((r) => setImmediate(r));

  it('warms first when asked, then reads faster while starting and slower once ready', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const answers = [st({ state: 'starting' }), st({ state: 'starting' }), st({ state: 'ready' }), st({ state: 'ready' })];
    const load = vi.fn(async () => answers.shift()!);
    const seen: Array<GpuRelayStatus | null> = [];
    const w = watchGpuRelay({ load, onStatus: (s) => seen.push(s), warmFirst: true });
    await flush();
    expect(load.mock.calls.map((c) => c[0])).toEqual(['warm']);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(load.mock.calls.map((c) => c[0])).toEqual(['warm', 'status']);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(seen.at(-1)?.state).toBe('ready');
    await vi.advanceTimersByTimeAsync(14_999);
    expect(load).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(4);
    w.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('reads once and stops for a streamer the relay is not on for, or while not active', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const load = vi.fn(async () => st({ eligible: false }));
    watchGpuRelay({ load, onStatus: () => {} });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(load).toHaveBeenCalledTimes(1);
    const load2 = vi.fn(async () => st({ state: 'ready' }));
    watchGpuRelay({ load: load2, onStatus: () => {}, active: () => false });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(load2).toHaveBeenCalledTimes(1);
  });

  it('an older server (404) or a dead session (401) means nothing to show; other errors retry in 30 s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const seen: Array<GpuRelayStatus | null> = [];
    const gone = vi.fn(async () => { throw Object.assign(new Error('nf'), { status: 404 }); });
    watchGpuRelay({ load: gone, onStatus: (s) => seen.push(s) });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(gone).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([null]);
    const flaky = vi.fn()
      .mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValue(st({ state: 'ready' }));
    watchGpuRelay({ load: flaky, onStatus: () => {} });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(flaky).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(flaky).toHaveBeenCalledTimes(2);
  });

  it('warm() starts the server now and an older answer still in flight is dropped', async () => {
    let release: (s: GpuRelayStatus) => void = () => {};
    const load = vi.fn((kind: 'status' | 'warm') => (kind === 'status'
      ? new Promise<GpuRelayStatus>((r) => { release = r; })
      : Promise.resolve(st({ state: 'starting' }))));
    const seen: string[] = [];
    const w = watchGpuRelay({ load, onStatus: (s) => seen.push(s?.state ?? 'null'), active: () => false });
    await w.warm();
    release(st({ state: 'idle' }));
    await flush();
    expect(seen).toEqual(['starting']);
  });
});

describe('GpuRelayStatusLine', () => {
  const relay = (status: GpuRelayStatus | null, busy = false) => ({ status, busy, warm: vi.fn(async () => {}) });

  it('renders nothing when there is nothing to say', () => {
    expect(renderToStaticMarkup(h(GpuRelayStatusLine, { relay: relay(null) }))).toBe('');
    expect(renderToStaticMarkup(h(GpuRelayStatusLine, { relay: relay(st({ eligible: false })) }))).toBe('');
  });

  it('a starting server: busy tone, title, the time so far and the direct note', () => {
    const html = renderToStaticMarkup(h(GpuRelayStatusLine, { relay: relay(st({ state: 'starting', since: Date.now() - 65_000 })) }));
    expect(html).toContain('hh-gpurelay hh-gpurelay--busy');
    expect(html).toContain('data-state="starting"');
    expect(html).toMatch(/GPU relay<\/strong> Starting a GPU server for your stream \(1:0\d\)/);
    expect(html).toContain('hh-gpurelay__note');
    expect(html).not.toContain('<button');
  });

  it('idle and failed have their button, disabled while busy; the encoder and error code are in the tooltip', () => {
    const idle = renderToStaticMarkup(h(GpuRelayStatusLine, { relay: relay(st()) }));
    expect(idle).toMatch(/<button[^>]*>Start<\/button>/);
    const failed = renderToStaticMarkup(h(GpuRelayStatusLine, { relay: relay(st({ state: 'failed', error: 'no_offer' }), true) }));
    expect(failed).toMatch(/<button[^>]*disabled=""[^>]*>Try again<\/button>/);
    expect(failed).toContain('title="no_offer"');
  });

  it('takes translated labels and the stream-on-air hint', () => {
    const html = renderToStaticMarkup(h(GpuRelayStatusLine, {
      relay: relay(st({ state: 'ready', gpu: 'T4', location: 'Spain, ES', encoder: 'nvenc' })),
      labels: { title: 'GPU-Relay', reconnect: 'Bereit: {box}. Neu verbinden.' },
      streamLive: true,
      className: 'x',
    }));
    expect(html).toContain('hh-gpurelay--warn x');
    expect(html).toContain('GPU-Relay</strong> Bereit: T4 · Spain. Neu verbinden.');
    expect(html).toContain('title="nvenc"');
  });

  it('is exported from the package with its hook', () => {
    expect(typeof sdk.GpuRelayStatusLine).toBe('function');
    expect(typeof sdk.useGpuRelay).toBe('function');
    expect(sdk.GPU_RELAY_LABEL_KEYS).toContain('reconnect');
  });
});

describe('watchGpuRelay refresh', () => {
  it('reads the status now and keeps the timer going', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const load = vi.fn(async () => st({ state: 'ready' }));
    const w = watchGpuRelay({ load, onStatus: () => {} });
    await vi.advanceTimersByTimeAsync(1);
    await w.refresh();
    expect(load.mock.calls.map((c) => c[0])).toEqual(['status', 'status']);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(load).toHaveBeenCalledTimes(3);
    w.stop();
    await w.refresh();
    expect(load).toHaveBeenCalledTimes(3);
  });
});

describe('watchGpuRelay while a start is in flight', () => {
  it('skips a status read (the start answers with the status) and goes on polling after it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let finishWarm: (s: GpuRelayStatus) => void = () => {};
    const load = vi.fn((kind: 'status' | 'warm') => (kind === 'warm'
      ? new Promise<GpuRelayStatus>((r) => { finishWarm = r; })
      : Promise.resolve(st({ state: 'idle' }))));
    const seen: string[] = [];
    const w = watchGpuRelay({ load, onStatus: (s) => seen.push(s?.state ?? 'null'), warmFirst: true });
    await w.refresh();
    expect(load.mock.calls.map((c) => c[0])).toEqual(['warm']);
    finishWarm(st({ state: 'starting' }));
    await vi.advanceTimersByTimeAsync(1);
    expect(seen).toEqual(['starting']);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(load.mock.calls.map((c) => c[0])).toEqual(['warm', 'status']);
    w.stop();
  });
});
