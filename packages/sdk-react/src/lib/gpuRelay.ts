import { hangoutsJson, type FetchLike } from './hangoutsHttp.js';

/**
 * The GPU relay for OBS streams, as the streamer sees it.
 *
 * On a server with the relay on (hangouts server lib/gpuRelay.ts), a streamer
 * it is on for gets their own rented GPU server: OBS sends to it, it smooths
 * and re-encodes the stream and passes it on. It takes a few minutes to
 * start, so the OBS dialog, the OBS dock and the templates page show where it
 * is and start it ahead of the stream. Until it is ready OBS goes straight to
 * the stream server, as without the relay; nothing here can stop a stream.
 *
 * GET /gpu-relay/status reads it, POST /gpu-relay/warm starts it (both with
 * the session token, or the OBS dock's session). A server without the routes
 * (404) or with the relay off answers "nothing to show".
 */

export type GpuRelayState = 'off' | 'idle' | 'starting' | 'ready' | 'live' | 'failed';

export interface GpuRelayStatus {
  /** The relay is switched on on this server. */
  enabled: boolean;
  /** ...and on for this streamer. */
  eligible: boolean;
  state: GpuRelayState;
  /** When the current state began (ms since epoch). */
  since: number | null;
  gpu: string | null;
  /** Where the server is, as its host says ("Spain, ES"). */
  location: string | null;
  /** 'nvenc' (the GPU) or 'x264' (the server's CPUs). */
  encoder: string | null;
  /** Why it failed (no_offer, boot_timeout, ...). */
  error: string | null;
  /** Minutes until an unused ready server is switched off. */
  idleMinutesLeft: number | null;
}

export const gpuRelayApi = {
  status: (base: string, token: string | null, f?: FetchLike) =>
    hangoutsJson<GpuRelayStatus>(base, '/gpu-relay/status', token, {}, f),
  warm: (base: string, token: string | null, f?: FetchLike) =>
    hangoutsJson<GpuRelayStatus>(base, '/gpu-relay/warm', token, { method: 'POST', body: {} }, f),
};

/** How long a server usually takes from the rent to ready, for the "starting" line. */
export const GPU_RELAY_BOOT_MINUTES = 6;

export const GPU_RELAY_LABEL_KEYS = [
  'title', 'idle', 'starting', 'direct', 'ready', 'readyIdle', 'reconnect', 'live', 'failed', 'start', 'retry',
] as const;
export type GpuRelayLabelKey = typeof GPU_RELAY_LABEL_KEYS[number];
/**
 * The relay's text, for translation (any subset; the rest stays English).
 * Placeholders, filled by the SDK: {box} the server ("RTX 3060 · Spain"),
 * {min} minutes, {elapsed} time since it started ("2:15").
 */
export type GpuRelayLabels = Record<GpuRelayLabelKey, string>;

export const DEFAULT_GPU_RELAY_LABELS: GpuRelayLabels = {
  title: 'GPU relay',
  idle: 'Not running. Start it a few minutes before you go live.',
  starting: 'Starting a GPU server for your stream ({elapsed}). This takes about {min} minutes.',
  direct: 'Until it is ready, OBS streams straight to the stream server, as usual.',
  ready: 'Ready: {box}. Your stream goes through it when OBS connects.',
  readyIdle: 'Switches off if no stream starts within {min} min.',
  reconnect: 'Ready: {box}. Your stream started before it was ready: stop and start streaming in OBS to switch to it.',
  live: 'Your stream goes through {box}.',
  failed: 'Could not start a GPU server.',
  start: 'Start',
  retry: 'Try again',
};

export function gpuRelayLabels(labels?: Partial<GpuRelayLabels>): GpuRelayLabels {
  const out = { ...DEFAULT_GPU_RELAY_LABELS };
  for (const k of GPU_RELAY_LABEL_KEYS) {
    const v = labels?.[k];
    if (typeof v === 'string' && v.trim()) out[k] = v;
  }
  return out;
}

export function fillGpuRelayLabel(text: string, vars: Record<string, string | number>): string {
  return text.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}

/** "RTX 3060 · Spain": the GPU and the country (the host's ", ES" dropped). */
export function gpuRelayBox(s: Pick<GpuRelayStatus, 'gpu' | 'location'>): string {
  const place = (s.location ?? '').replace(/,\s*[A-Z]{2}$/, '').trim();
  return [s.gpu?.trim(), place].filter(Boolean).join(' · ');
}

/** 75 s -> "1:15". */
function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** busy: starting; ok: ready; live: carrying the stream; warn: needs the streamer; muted: off. */
export type GpuRelayTone = 'busy' | 'ok' | 'live' | 'warn' | 'muted';

export interface GpuRelayLine {
  tone: GpuRelayTone;
  text: GpuRelayLabelKey;
  vars: Record<string, string | number>;
  /** A second, smaller line. */
  note: GpuRelayLabelKey | null;
  noteVars: Record<string, string | number>;
  /** The button to show: start the server, or try again after a failure. */
  action: 'start' | 'retry' | null;
}

/**
 * What to say about the relay, or null when there is nothing to show (no
 * answer yet, the relay off, or not on for this streamer). `streamLive`: the
 * streamer's OBS stream is on air right now (a ready server it does not go
 * through then means OBS connected before the server was ready).
 */
export function describeGpuRelay(
  s: GpuRelayStatus | null | undefined, o: { streamLive?: boolean; now?: number } = {},
): GpuRelayLine | null {
  if (!s || !s.enabled || !s.eligible || s.state === 'off') return null;
  const box = gpuRelayBox(s);
  const now = o.now ?? Date.now();
  const line = (tone: GpuRelayTone, text: GpuRelayLabelKey, vars: GpuRelayLine['vars'] = {}): GpuRelayLine => ({
    tone, text, vars, note: null, noteVars: {}, action: null,
  });
  switch (s.state) {
    case 'idle':
      return { ...line('muted', 'idle'), action: 'start' };
    case 'starting':
      return {
        ...line('busy', 'starting', { elapsed: clock(s.since ? now - s.since : 0), min: GPU_RELAY_BOOT_MINUTES }),
        note: 'direct',
      };
    case 'ready':
      if (o.streamLive) return line('warn', 'reconnect', { box });
      return s.idleMinutesLeft != null
        ? { ...line('ok', 'ready', { box }), note: 'readyIdle', noteVars: { min: s.idleMinutesLeft } }
        : line('ok', 'ready', { box });
    case 'live':
      return line('live', 'live', { box });
    case 'failed':
      return { ...line('warn', 'failed'), note: 'direct', action: 'retry' };
    default:
      return null;
  }
}

/** How long to wait before reading the status again; null = never (nothing to show). */
export function gpuRelayPollMs(s: GpuRelayStatus | null): number | null {
  if (!s || !s.enabled || !s.eligible) return null;
  return s.state === 'starting' ? 5_000 : 15_000;
}

/**
 * Reads the status on a timer (faster while the server starts) until there
 * is nothing to show: what useGpuRelay runs, kept out of React so it can be
 * tested. `load` answers with the status or throws; a 401 or 404 (an older
 * server, an expired session) stops it, other errors retry in 30 s.
 */
export function watchGpuRelay(o: {
  load: (kind: 'status' | 'warm') => Promise<GpuRelayStatus>;
  onStatus: (s: GpuRelayStatus | null) => void;
  /** Start the server with the first call instead of only reading. */
  warmFirst?: boolean;
  /** Keep reading after the first answer (read when each timer fires). */
  active?: () => boolean;
}): { warm: () => Promise<void>; refresh: () => Promise<void>; stop: () => void } {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let seq = 0;
  /** Starts in flight: each answers with the status, so a read meanwhile is skipped. */
  let warming = 0;
  const clear = () => { if (timer) { clearTimeout(timer); timer = null; } };
  const read = async (kind: 'status' | 'warm') => {
    if (kind === 'status' && warming > 0) return;
    clear();
    const mine = ++seq;
    if (kind === 'warm') warming += 1;
    let next: number | null;
    try {
      const s = await o.load(kind);
      if (stopped || mine !== seq) return;
      o.onStatus(s);
      next = gpuRelayPollMs(s);
    } catch (err) {
      if (stopped || mine !== seq) return;
      const status = (err as { status?: number })?.status;
      if (status === 401 || status === 404) { o.onStatus(null); return; }
      next = 30_000;
    } finally {
      if (kind === 'warm') warming -= 1;
    }
    if (next !== null && (o.active?.() ?? true)) timer = setTimeout(() => { void read('status'); }, next);
  };
  void read(o.warmFirst ? 'warm' : 'status');
  return {
    warm: () => (stopped ? Promise.resolve() : read('warm')),
    refresh: () => (stopped ? Promise.resolve() : read('status')),
    stop: () => { stopped = true; clear(); },
  };
}
