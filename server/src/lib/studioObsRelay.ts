import { randomBytes } from 'node:crypto';
import { IngressClient, type IngressInfo } from 'livekit-server-sdk';
import { IngressState_Status } from '@livekit/protocol';
import { config } from '../config.js';
import { roomService } from './livekit.js';
import { mutateRoomMetadata } from './roomMeta.js';
import { getUserStatus } from './users.js';
import {
  relayEnabled, isRelayEligible, relayNodeForStream, openRelayLeg, closeRelayLeg, adoptRelayLeg, relayLegs,
} from './gpuRelay.js';

/**
 * The GPU relay (lib/gpuRelay.ts) for the studio's OBS source.
 *
 * Without the relay, POST /rooms/:name/ingress hands OBS the ingress's own
 * address (`${INGRESS_WHIP_URL}/<streamKey>`), so OBS talks to LiveKit
 * directly and this server never sees the connect. For a host the relay is on
 * for, the studio gets OUR address instead:
 *
 *   ${PUBLIC_WHIP_BASE}/studio/<room>/<streamKey>
 *
 * The stream key stays the credential, exactly as in the ingress's address.
 * On connect: with the host's box ready, OBS's offer goes to the box and the
 * box's ffmpeg publishes into the room's ingress (/whip/_relay); OBS's Stop and
 * trickle go to /whip/studio/s/<token>. Without a ready box the offer goes to
 * the ingress and OBS gets the ingress's own resource address back, so it
 * talks to LiveKit as before (and the box is started for the next connect).
 *
 * A studio stream has no session of its own on this server, so a sweep here
 * ends a relay leg once the room's ingress has not been publishing for a while
 * (OBS stopped or vanished, the room closed) or is gone. The leg's ids go into
 * the room's metadata (`gpuRelay`, as for template streams) so a restart can
 * pick a running stream's leg up again; the box would otherwise go idle under it.
 */

const ingressClient = new IngressClient(config.LIVEKIT_HOST, config.LIVEKIT_API_KEY, config.LIVEKIT_API_SECRET);

/** Room names are `<host>-<id>` (lib/livekit.ts generateRoomName). */
export const STUDIO_ROOM_RE = /^[a-z0-9][a-z0-9.-]{2,80}$/;
export const STUDIO_KEY_RE = /^[A-Za-z0-9_-]{6,64}$/;
export const STUDIO_SESSION_RE = /^[A-Za-z0-9_-]{24}$/;

/** A relay leg whose ingress has not been publishing this long is ended. */
const NOT_PUBLISHING_MS = 90_000;
const SWEEP_MS = 15_000;
const PASS_HEADERS = ['content-type', 'etag', 'link', 'accept-patch'];

interface StudioSession {
  token: string;
  rid: string;
  roomName: string;
  /** OBS's resource on the box, and the box's Basic auth for it. */
  resourceUrl: string | null;
  resourceAuth: string;
}

/** OBS-facing session token → its relay leg. */
const sessions = new Map<string, StudioSession>();
const tokenByRid = new Map<string, string>();
/** rid → when its ingress was last seen publishing. */
const seen = new Map<string, number>();
let timer: ReturnType<typeof setInterval> | null = null;
let sweeping = false;

const log = {
  info: (msg: string, detail?: Record<string, unknown>) => console.log(`[GpuRelay/studio] ${msg}`, detail ? JSON.stringify(detail) : ''),
  warn: (msg: string, err?: unknown) => console.warn(`[GpuRelay/studio] ${msg}`, err instanceof Error ? err.message : (err ?? '')),
};

const obsIdentity = (room: string) => `obs-ingress-${room}`;
const isPhoneIngress = (i: IngressInfo) => (i.name ?? '').startsWith('phone-');
const isPublishing = (i: IngressInfo) =>
  i.state?.status === IngressState_Status.ENDPOINT_PUBLISHING || i.state?.status === IngressState_Status.ENDPOINT_BUFFERING;
const trim = (s: string) => s.replace(/\/+$/, '');

/** The room's OBS ingress (not the host's phone, which is never relayed). */
function obsIngressOf(list: IngressInfo[], room: string, key?: string): IngressInfo | undefined {
  return list.find((i) => i.participantIdentity === obsIdentity(room) && !isPhoneIngress(i)
    && (key === undefined || i.streamKey === key));
}

/**
 * The address the studio shows for OBS: ours while the relay is on for this
 * host, else null (the caller keeps the ingress's own address).
 */
export function studioObsWhipUrl(host: string, premium: boolean, room: string, streamKey: string): string | null {
  if (!isRelayEligible(host, premium)) return null;
  return `${trim(config.PUBLIC_WHIP_BASE)}/studio/${encodeURIComponent(room)}/${encodeURIComponent(streamKey)}`;
}

export type StudioPublishResult =
  | { ok: true; status: number; answer: string; headers: Record<string, string>; location: string | null; relayed: boolean }
  | { ok: false; status: number; message: string };

/** POST /whip/studio/<room>/<key>: OBS connects to the studio's OBS source. */
export async function studioObsPublish(room: string, key: string, offerSdp: string, clientIp?: string): Promise<StudioPublishResult> {
  let ingress: IngressInfo | undefined;
  let host: string | undefined;
  try {
    ingress = obsIngressOf(await ingressClient.listIngress({ roomName: room }), room, key);
    if (ingress) {
      const [r] = await roomService.listRooms([room]);
      try { host = r ? (JSON.parse(r.metadata || '{}') as { host?: string }).host : undefined; } catch { /* no host */ }
    }
  } catch (err) {
    log.warn('ingress lookup failed', err);
    return { ok: false, status: 503, message: 'Temporarily unavailable, try again shortly' };
  }
  // The key was made for a room that has ended (LiveKit keeps an ingress after
  // its room): OBS would publish into an empty room nobody watches.
  if (!ingress || !host) return { ok: false, status: 404, message: 'No such stream address. Copy the current one from the studio.' };

  // OBS reconnecting: its earlier connection through the box goes first (the
  // ingress takes one publisher, and an old leg would keep the box busy).
  await closeStudioRelay(room, 'obs_reconnect');

  let premium = false;
  try { premium = (await getUserStatus(host)).premium; } catch { /* the relay test list still applies */ }
  const node = await relayNodeForStream(host, premium, clientIp).catch(() => null);
  if (node) {
    const r = await openRelayLeg(node, { owner: host, roomName: room, streamKey: key, offerSdp, kind: 'studio' });
    if (r.ok) {
      const token = randomBytes(18).toString('base64url');
      sessions.set(token, { token, rid: r.rid, roomName: room, resourceUrl: r.resourceUrl, resourceAuth: r.resourceAuth });
      tokenByRid.set(r.rid, token);
      await mutateRoomMetadata(room, (m) => ({ ...m, gpuRelay: { rid: r.rid, nodeId: node.id } }))
        .catch((err) => log.warn(`gpuRelay note failed for ${room}`, err));
      ensureSweep();
      return {
        ok: true, status: r.status, answer: r.answer, headers: r.headers, relayed: true,
        location: `${trim(config.PUBLIC_WHIP_BASE)}/studio/s/${token}`,
      };
    }
  }

  // Straight to the ingress, as without the relay.
  const base = trim(config.INGRESS_WHIP_INTERNAL_URL);
  let res: Response;
  try {
    res = await fetch(`${base}/${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/sdp' },
      body: offerSdp,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    log.warn('ingress WHIP POST failed', err);
    return { ok: false, status: 502, message: 'The ingest server did not answer' };
  }
  const answer = await res.text();
  if (!res.ok) {
    return res.status >= 400 && res.status < 500
      ? { ok: false, status: res.status, message: answer.slice(0, 300) || 'Offer rejected' }
      : { ok: false, status: 502, message: 'The ingest server failed' };
  }
  const headers: Record<string, string> = {};
  for (const h of PASS_HEADERS) {
    const v = res.headers.get(h);
    if (v) headers[h] = v;
  }
  return {
    ok: true, status: res.status === 200 ? 201 : res.status, answer, headers, relayed: false,
    location: publicIngressResource(key, res.headers.get('location')),
  };
}

/**
 * The ingress's resource as OBS reaches it without us: the public ingress
 * address, `${INGRESS_WHIP_URL}/<key>/<resourceId>`, the id being the last
 * part of the Location the ingress gave.
 */
export function publicIngressResource(key: string, location: string | null): string | null {
  if (!location) return null;
  let resourceId: string | undefined;
  try {
    resourceId = new URL(location, `${trim(config.INGRESS_WHIP_INTERNAL_URL)}/`).pathname.split('/').filter(Boolean).pop();
  } catch { return null; }
  if (!resourceId || resourceId === key) return null;
  return `${trim(config.INGRESS_WHIP_URL)}/${encodeURIComponent(key)}/${encodeURIComponent(decodeURIComponent(resourceId))}`;
}

/** PATCH /whip/studio/s/<token>: OBS's trickle / ICE restart, on to the box. */
export async function studioObsPatch(
  token: string, body: string, contentType: string, ifMatch: string | undefined,
): Promise<{ status: number; body: string; headers: Record<string, string> } | null> {
  const s = sessions.get(token);
  if (!s?.resourceUrl) return null;
  const headers: Record<string, string> = { 'Content-Type': contentType, Authorization: s.resourceAuth };
  if (ifMatch) headers['If-Match'] = ifMatch;
  const res = await fetch(s.resourceUrl, { method: 'PATCH', headers, body, signal: AbortSignal.timeout(10_000) });
  const out: Record<string, string> = {};
  for (const h of PASS_HEADERS) {
    const v = res.headers.get(h);
    if (v) out[h] = v;
  }
  return { status: res.status, body: await res.text(), headers: out };
}

/** DELETE /whip/studio/s/<token>: OBS pressed Stop. The studio's room goes on. */
export async function studioObsStop(token: string): Promise<boolean> {
  const s = sessions.get(token);
  if (!s) return false;
  await endLeg(s.rid, 'obs_stop');
  return true;
}

/** The room's OBS ingress is deleted or rebuilt (or OBS reconnects): its relay legs end. */
export async function closeStudioRelay(room: string, reason = 'ingress_removed'): Promise<void> {
  for (const l of relayLegs('studio')) {
    if (l.roomName === room) await endLeg(l.rid, reason);
  }
}

async function endLeg(rid: string, reason: string): Promise<void> {
  const token = tokenByRid.get(rid);
  const s = token ? sessions.get(token) : undefined;
  const leg = relayLegs('studio').find((l) => l.rid === rid);
  if (token) sessions.delete(token);
  tokenByRid.delete(rid);
  seen.delete(rid);
  await closeRelayLeg(rid, s ? { url: s.resourceUrl, auth: s.resourceAuth } : undefined);
  if (leg) {
    log.info('relay leg ended', { room: leg.roomName, reason });
    await dropRoomNote(leg.roomName, rid);
  }
}

/** Takes the leg's ids out of the room's metadata (if still this leg's). */
async function dropRoomNote(room: string, rid: string): Promise<void> {
  await mutateRoomMetadata(room, (m) => {
    const gr = m.gpuRelay as { rid?: string } | undefined;
    return gr?.rid === rid ? { ...m, gpuRelay: undefined } : null;
  }).catch(() => { /* the room is gone */ });
}

/** Ends the legs whose ingress is gone or has not been publishing for a while. */
async function sweep(now = Date.now()): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  try {
    const open = relayLegs('studio');
    // Legs the relay ended itself (its box was switched off or replaced): drop
    // their OBS sessions and the rooms' notes.
    const live = new Set(open.map((l) => l.rid));
    for (const [rid, token] of [...tokenByRid]) {
      if (live.has(rid)) continue;
      const room = sessions.get(token)?.roomName;
      sessions.delete(token);
      tokenByRid.delete(rid);
      seen.delete(rid);
      if (room) await dropRoomNote(room, rid);
    }
    for (const room of new Set(open.map((l) => l.roomName))) {
      let list: IngressInfo[];
      try {
        list = await ingressClient.listIngress({ roomName: room });
      } catch (err) {
        log.warn(`ingress check for ${room} failed`, err);
        continue; // LiveKit unreachable this round: count nothing against the stream
      }
      for (const l of open.filter((x) => x.roomName === room)) {
        const ing = obsIngressOf(list, room, l.streamKey);
        if (ing && isPublishing(ing)) { seen.set(l.rid, now); continue; }
        const since = seen.get(l.rid) ?? l.publishedAt ?? l.createdAt;
        if (!ing) await endLeg(l.rid, 'ingress_gone');
        else if (now - since > NOT_PUBLISHING_MS) await endLeg(l.rid, 'not_publishing');
      }
    }
  } finally {
    sweeping = false;
  }
}

function ensureSweep(): void {
  if (timer) return;
  timer = setInterval(() => { void sweep(); }, SWEEP_MS);
  timer.unref?.();
}

/**
 * Boot, after startGpuRelay: a studio stream that was going through a box
 * when the server stopped gets its relay leg back (while its ingress still
 * publishes), so the box's ffmpeg can reconnect and the box is not switched
 * off under it. A no-op while the relay is off.
 */
export async function startStudioObsRelay(): Promise<void> {
  if (!relayEnabled()) return;
  ensureSweep();
  let rooms: Awaited<ReturnType<typeof roomService.listRooms>>;
  try { rooms = await roomService.listRooms(); } catch (err) { log.warn('room list failed', err); return; }
  for (const r of rooms) {
    let meta: { host?: string; headless?: boolean; gpuRelay?: { rid?: unknown; nodeId?: unknown } } = {};
    try { meta = JSON.parse(r.metadata || '{}'); } catch { continue; }
    const gr = meta.gpuRelay;
    // Template streams are headlessStreams' (its reconcile re-adopts them).
    if (meta.headless || !meta.host || !gr || typeof gr.rid !== 'string' || typeof gr.nodeId !== 'string') continue;
    let ing: IngressInfo | undefined;
    try { ing = obsIngressOf(await ingressClient.listIngress({ roomName: r.name }), r.name); } catch { continue; }
    const rid = gr.rid;
    if (ing && isPublishing(ing) && adoptRelayLeg({
      rid, nodeId: gr.nodeId, owner: meta.host, roomName: r.name, streamKey: ing.streamKey, kind: 'studio',
    })) {
      seen.set(rid, Date.now());
      log.info('relay leg picked up again', { room: r.name });
    } else {
      await mutateRoomMetadata(r.name, (m) => ({ ...m, gpuRelay: undefined })).catch(() => { /* gone */ });
    }
  }
}

// ── test hooks ───────────────────────────────────────────────────────────────

export function _resetStudioObsRelayForTests(): void {
  sessions.clear(); tokenByRid.clear(); seen.clear();
  if (timer) { clearInterval(timer); timer = null; }
  sweeping = false;
}

export async function _sweepForTests(now?: number): Promise<void> {
  await sweep(now);
}
