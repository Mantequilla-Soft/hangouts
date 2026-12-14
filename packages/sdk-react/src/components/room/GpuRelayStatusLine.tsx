import { useEffect, useMemo, useState } from 'react';
import {
  describeGpuRelay, fillGpuRelayLabel, gpuRelayLabels, type GpuRelayLabels,
} from '../../lib/gpuRelay.js';
import type { UseGpuRelay } from '../../hooks/useGpuRelay.js';

export interface GpuRelayStatusLineProps {
  /** useGpuRelay's result. */
  relay: Pick<UseGpuRelay, 'status' | 'busy' | 'warm'>;
  /** Translated text (any subset; the rest stays English). */
  labels?: Partial<GpuRelayLabels>;
  /** The streamer's OBS stream is on air right now. */
  streamLive?: boolean;
  className?: string;
}

/**
 * One line on the streamer's GPU relay server (lib/gpuRelay.ts): starting
 * (with the time so far), ready, carrying the stream, or failed, with a Start
 * or Try again button where one helps. Renders nothing when the relay is off
 * or not on for this streamer. Used in the studio's OBS dialog; integrators
 * put it in their own OBS pages (a dock, a templates page).
 */
export function GpuRelayStatusLine({ relay, labels, streamLive = false, className }: GpuRelayStatusLineProps) {
  const l = useMemo(() => gpuRelayLabels(labels), [labels]);
  const starting = relay.status?.state === 'starting';
  const [now, setNow] = useState(() => Date.now());
  // The "starting" line counts the time so far.
  useEffect(() => {
    if (!starting) return undefined;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [starting]);

  const line = describeGpuRelay(relay.status, { streamLive, now });
  if (!line || !relay.status) return null;
  const { encoder, error } = relay.status;
  const detail = [encoder, error].filter(Boolean).join(' · ');
  return (
    <div
      className={`hh-gpurelay hh-gpurelay--${line.tone}${className ? ` ${className}` : ''}`}
      role="status"
      title={detail || undefined}
      data-state={relay.status.state}
    >
      <span className="hh-gpurelay__dot" aria-hidden="true" />
      <div className="hh-gpurelay__body">
        <span className="hh-gpurelay__text">
          <strong className="hh-gpurelay__title">{l.title}</strong>{' '}
          {fillGpuRelayLabel(l[line.text], line.vars)}
        </span>
        {line.note && <span className="hh-gpurelay__note">{fillGpuRelayLabel(l[line.note], line.noteVars)}</span>}
      </div>
      {line.action && (
        <button
          type="button"
          className="hh-btn hh-btn--secondary hh-btn--small hh-gpurelay__action"
          disabled={relay.busy}
          onClick={() => { void relay.warm(); }}
        >
          {l[line.action]}
        </button>
      )}
    </div>
  );
}
