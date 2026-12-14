import { useCallback, useEffect, useRef, useState } from 'react';
import { gpuRelayApi, watchGpuRelay, type GpuRelayStatus } from '../lib/gpuRelay.js';
import type { FetchLike } from '../lib/hangoutsHttp.js';

export interface UseGpuRelayOptions {
  apiBaseUrl: string;
  /** The session token (or the OBS dock's). Nothing is read without one. */
  token: string | null | undefined;
  /** Start the streamer's GPU server when this mounts (the OBS dock: open
   *  while OBS is). Once per mount, not again for a renewed token. Default
   *  false: read only. */
  warmOnMount?: boolean;
  /** Keep the status current (default true). False reads it once, enough to
   *  know whether the relay is on for this streamer. */
  active?: boolean;
  fetchFn?: FetchLike;
}

export interface UseGpuRelay {
  /** null until the server answered, and when there is nothing to show. */
  status: GpuRelayStatus | null;
  /** The relay is on for this streamer (they may use OBS for it without Pro on a test list). */
  eligible: boolean;
  busy: boolean;
  /** Start the GPU server now (Start / Try again). */
  warm: () => Promise<void>;
  /** Read the status now (a stream just started or ended). */
  refresh: () => Promise<void>;
}

/**
 * The streamer's GPU relay server (lib/gpuRelay.ts): its status, kept current
 * while `active`, and a way to start it. Render it with GpuRelayStatusLine.
 */
export function useGpuRelay({ apiBaseUrl, token, warmOnMount = false, active = true, fetchFn }: UseGpuRelayOptions): UseGpuRelay {
  const [status, setStatus] = useState<GpuRelayStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const watch = useRef<ReturnType<typeof watchGpuRelay> | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  // Warm once per mount: not again when `active` flips or the token is renewed.
  const warmed = useRef(false);

  useEffect(() => {
    if (!token || !apiBaseUrl) { setStatus(null); return undefined; }
    const warmFirst = warmOnMount && !warmed.current;
    if (warmFirst) warmed.current = true;
    const w = watchGpuRelay({
      load: (kind) => gpuRelayApi[kind](apiBaseUrl, token, fetchFn),
      onStatus: setStatus,
      warmFirst,
      active: () => activeRef.current,
    });
    watch.current = w;
    return () => { w.stop(); if (watch.current === w) watch.current = null; };
  }, [apiBaseUrl, token, warmOnMount, active, fetchFn]);

  const warm = useCallback(async () => {
    const w = watch.current;
    if (!w) return;
    setBusy(true);
    try { await w.warm(); } finally { setBusy(false); }
  }, []);

  const refresh = useCallback(async () => { await watch.current?.refresh(); }, []);

  return { status, eligible: !!(status?.enabled && status.eligible), busy, warm, refresh };
}
