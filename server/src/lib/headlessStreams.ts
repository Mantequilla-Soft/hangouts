import { randomBytes, createHash } from 'node:crypto';
import {
  IngressClient, IngressInput, IngressVideoOptions, IngressAudioOptions,
  IngressVideoEncodingOptions, VideoCodec, TrackSource, type IngressInfo,
} from 'livekit-server-sdk';
import { IngressState_Status, TrackType, type ParticipantInfo, type TrackInfo } from '@livekit/protocol';
import { config } from '../config.js';
import { roomService } from './livekit.js';
import { mutateRoomMetadata } from './roomMeta.js';
import { createStreamRoom, closeStreamRoom, type RoomMetadata } from './streamRoom.js';
import { getUserStatus } from './users.js';
import { recordGoLive, FREE_STREAM_CAP_MS as FREE_CAP_MS } from './streamQuota.js';
import { onStreamExtra, streamExtraMs } from './liveShop.js';
import { getTemplateById, setTemplateLastLiveAt, type TemplateDoc } from './streamTemplates.js';
import { startStandaloneVod, stopStandaloneVod, startVodEgress, stopVodEgress } from '../routes/recording.js';
import { startDvrSession, stopDvrSession, dvrFromBox, moveDvrToServer } from '../routes/dvr.js';
import { relayNodeForStream, openRelayLeg, closeRelayLeg, adoptRelayLeg, relayLegHasFeed } from './gpuRelay.js';
import { feedFresh, startBoxVod, dropBoxVod, vodFromBox, addServerVodPart, finishBoxVod } from './relayFeed.js';

/**
 * Forward a headless stream's video as OBS encodes it (H.264) instead of
 * re-encoding it to VP8. Re-encoding took about a CPU core per stream, and on
 * a busy box it fell behind (stutter, delay). The price: a browser without
 * H.264 (Firefox before its OpenH264 add-on, LibreWolf, codec-less Chromium)
 * shows nothing over WebRTC, so its viewers are moved to HLS, which is
 * re-encoded and plays everywhere (SDK lib/undecodableVideo.ts). Without that
 * fallback (HLS off) every stream is re-encoded, as before.
 */
export function obsPassthrough(): boolean {
  return config.OBS_PASSTHROUGH && config.HLS_VIEWER_THRESHOLD !== null && config.HLS_WEAK_FALLBACK;
}

/**
 * Headless OBS streams: go live from OBS alone, no browser studio.
 *
 * OBS speaks WHIP to /whip/<owner>/<slug> (routes/whip.ts). For each connect we
 * create the room from the owner's template, create a LiveKit WHIP ingress that
 * joins AS THE HOST (identity = owner, video "studio-program"/CAMERA, audio
 * "studio-mix"/MICROPHONE — exactly what a studio publishes, so the watch page,
 * /streams, the recorder and DVR need no headless special-casing), forward the
 * SDP to the ingress, and from then on this module plays the studio's part:
 * stamps go-live, starts VOD/DVR, posts the announcement, enforces the time cap
 * and tears everything down when OBS stops or vanishes.
 *
 * Only SIGNALLING passes through this server; media flows OBS ↔ ingress over
 * UDP. The LiveKit stream key never leaves the box: OBS gets our own session
 * URL (/whip/s/<token>) instead.
 *
 * State lives in this module (like every other live-session map in the
 * server). RESTART WEAKNESS: a restart loses the maps. reconcileHeadlessRooms()
 * (boot + every 10 min) re-adopts any headless room whose ingress is still
 * publishing — same session URL, since the room metadata carries the token's
 * hash — and tears down the rest. What it CANNOT re-adopt is a running VOD /
 * DVR egress (those maps live in recording.ts / dvr.ts, same as for studio
 * streams): such a stream ends without its VOD being published.
 */

const ingressClient = new IngressClient(
  config.LIVEKIT_HOST,
  config.LIVEKIT_API_KEY,
  config.LIVEKIT_API_SECRET,
);

/** Poll cadence. No LiveKit webhook is wired, so ingress state is polled. */
const POLL_MS = 2500;
/** OBS connected (or tried) but nothing was ever published. */
const NEVER_PUBLISHED_MS = 60_000;
/**
 * Live, then the ingress stopped publishing (OBS crash, network): give up after
 * this. Until then OBS reconnecting RESUMES the same room (resumeHeadlessStream):
 * a new room would orphan the Hive post, whose embed then said the stream had
 * ended, and Hive refuses a second post within 5 minutes anyway.
 */
const LOST_GRACE_MS = 45_000;
/**
 * OBS sends its WHIP DELETE both when the streamer presses Stop and when its
 * connection dropped, before it reconnects (obs-webrtc WHIPOutput::StopThread).
 * So a DELETE on a live stream ends it only if no connect for the template
 * follows (endWhipSession); one that does resumes the same room. The wait:
 *  - STOP_WAIT_MS while the media still flowed at the DELETE: Stop pressed, or
 *    a clean drop that OBS retries 2 s later;
 *  - RESTART_WAIT_MS when it had already stopped: OBS gave up on a dead
 *    connection (its relay box died, say). OBS reports that as failed and does
 *    not retry; the streamer has to press Start again.
 */
const STOP_WAIT_MS = 10_000;
const RESTART_WAIT_MS = 120_000;
/**
 * A stream that records from its relay box's files (replay, rewind) while
 * publishing without them for this long gets this server's own recording for
 * the rest (the box died and OBS came back direct, or its files never came).
 */
export const BOX_FILES_GRACE_MS = 15_000;
/** BUFFERING is the ingress waiting on media — usually transient, so longer. */
const BUFFERING_GRACE_MS = 60_000;
/** How often a live session re-asserts `broadcasting` (the studio's 15s heartbeat). */
const META_CHECK_MS = 15_000;
/**
 * After a stream hits its time cap, refuse new connects for this owner for a
 * while. OBS reconnects automatically when its output drops, which would
 * otherwise turn the cap into a silent restart (and a fresh announcement post)
 * every hour.
 */
const CAP_COOLDOWN_MS = 15 * 60 * 1000;

/** Same caps the studio enforces (packages/sdk-react/src/lib/streamLimits.ts). */
export const FREE_STREAM_CAP_MS = FREE_CAP_MS;
export const PRO_STREAM_CAP_MS = 4 * 60 * 60 * 1000;
export function streamCapMs(premium: boolean, extraMs = 0): number {
  return premium ? PRO_STREAM_CAP_MS : FREE_STREAM_CAP_MS + Math.max(0, extraMs);
}

export type HeadlessState = 'connecting' | 'live' | 'ending';

export interface IngressSummary {
  status: string;
  width: number;
  height: number;
  bitrate: number;
  fps: number;
}

interface Session {
  /** sha256 of the session token — the token itself only exists in OBS. */
  key: string;
  templateId: string;
  template: TemplateDoc;
  owner: string;
  roomName: string;
  ingressId: string;
  /**
   * Absolute URL of OBS's WHIP resource: the ingress's (internal, contains the
   * LK key) or, through the GPU relay, the node's.
   */
  resourceUrl: string | null;
  /** Authorization for resourceUrl (the GPU node's WHIP needs one). */
  resourceAuth: string | null;
  /** OBS goes through a GPU relay node (lib/gpuRelay.ts). */
  relay: { rid: string; nodeId: string } | null;
  premium: boolean;
  capMs: number;
  createdAt: number;
  liveAt: number | null;
  state: HeadlessState;
  publishingSince: number | null;
  notPublishingSince: number | null;
  lastMetaCheck: number;
  ingress: IngressSummary | null;
  /** Set while OBS reconnects into this session's room. */
  resuming?: boolean;
  /**
   * OBS sent its DELETE (endWhipSession): the session's token is dead, and the
   * stream ends `stopWaitMs` later unless a connect resumes it.
   */
  stoppedAt?: number | null;
  stopWaitMs?: number;
  /** Published video size (top simulcast layer), sampled from the room. */
  video: { width: number; height: number } | null;
  announced: { ok: boolean; reason?: string } | null;
  /**
   * Where the replay and rewind come from: 'box' = the relay box's HLS files
   * (lib/relayFeed.ts), 'server' = this server's egresses. Set at go-live.
   */
  recordFrom?: 'box' | 'server';
  /** Since when the stream publishes without its box's files (recordFrom 'box'). */
  boxFilesMissingSince?: number | null;
  ending?: Promise<void>;
}

const sessions = new Map<string, Session>();
/** templateId → session key, or RESERVED while a connect is being set up. */
const byTemplate = new Map<string, string>();
const RESERVED = '__reserved__';
const capCooldown = new Map<string, number>();
/**
 * templateId → why its last session ended. A session we gave up on can leave
 * OBS still "streaming" (the ingress keeps its side of the connection), so the
 * UI uses this to tell the streamer to stop and restart OBS.
 */
const lastEnds = new Map<string, { reason: string; at: number }>();
/** How long the status endpoint keeps reporting the last end. */
const LAST_END_TTL_MS = 15 * 60 * 1000;

let timer: ReturnType<typeof setInterval> | null = null;
let ticking = false;

const log = {
  info: (msg: string, detail?: Record<string, unknown>) => console.log(`[Headless] ${msg}`, detail ? JSON.stringify(detail) : ''),
  warn: (obj: unknown, msg?: string) => console.warn(`[Headless] ${msg ?? ''}`, obj),
};

export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Identity for the HOST watching their own headless stream. The ingress holds
 * `host` in the room; a second connection with that identity would make
 * LiveKit kick the ingress (DUPLICATE_IDENTITY) and end the stream.
 */
export function headlessViewerIdentity(host: string): string {
  return `${host}~watch`;
}

function statusName(s: IngressState_Status | undefined): string {
  switch (s) {
    case IngressState_Status.ENDPOINT_INACTIVE: return 'inactive';
    case IngressState_Status.ENDPOINT_BUFFERING: return 'buffering';
    case IngressState_Status.ENDPOINT_PUBLISHING: return 'publishing';
    case IngressState_Status.ENDPOINT_ERROR: return 'error';
    case IngressState_Status.ENDPOINT_COMPLETE: return 'complete';
    default: return 'unknown';
  }
}

/**
 * The ingress's own input stats. Its WHIP handler leaves `state.video` at 0
 * (observed on ingress v1.5 — only RTMP fills it), so width/height fall back
 * to the published track's top layer, which the session samples.
 */
function summarize(info: IngressInfo, track?: { width: number; height: number } | null): IngressSummary {
  const v = info.state?.video;
  return {
    status: statusName(info.state?.status),
    width: v?.width || track?.width || 0,
    height: v?.height || track?.height || 0,
    bitrate: v?.averageBitrate ?? 0,
    fps: v?.framerate ?? 0,
  };
}

function ensureTimer() {
  if (timer) return;
  timer = setInterval(() => { void tick(); }, POLL_MS);
  timer.unref?.();
}

/** Largest simulcast layer of a video track (TrackInfo.width can be a lower one). */
function topLayer(t: TrackInfo): { width: number; height: number } {
  let width = t.width;
  let height = t.height;
  for (const l of t.layers ?? []) {
    if (l.width * l.height > width * height) { width = l.width; height = l.height; }
  }
  return { width, height };
}

// ── public queries ───────────────────────────────────────────────────────────

/** True while a template has any session (connecting, live or ending). */
export function isTemplateBusy(templateId: string): boolean {
  return byTemplate.has(templateId);
}

export function getHeadlessStatus(templateId: string): {
  state: HeadlessState; room: string | null; startedAt: number | null;
  ingress: IngressSummary | null; announced: { ok: boolean; reason?: string } | null;
  relayed: boolean;
} | null {
  const key = byTemplate.get(templateId);
  if (!key) return null;
  const s = sessions.get(key);
  // Reserved: OBS is mid-connect, the room isn't there yet.
  if (!s) return { state: 'connecting', room: null, startedAt: null, ingress: null, announced: null, relayed: false };
  return {
    state: s.state,
    room: s.roomName,
    startedAt: s.liveAt ?? s.createdAt,
    ingress: s.ingress,
    announced: s.announced,
    relayed: s.relay !== null,
  };
}

/** Record why a connect for this template was REFUSED, so its card can say so
 *  (OBS itself only shows a generic connection error). */
export function noteHeadlessRefusal(templateId: string, reason: string): void {
  lastEnds.set(templateId, { reason, at: Date.now() });
}

/** Why the template's last session ended, if that was recent. */
export function getLastHeadlessEnd(templateId: string): { reason: string; at: number } | null {
  const end = lastEnds.get(templateId);
  if (!end) return null;
  if (Date.now() - end.at > LAST_END_TTL_MS) { lastEnds.delete(templateId); return null; }
  return end;
}

/** ms left on the owner's post-cap cooldown (0 = may connect). */
export function capCooldownRemaining(owner: string): number {
  const until = capCooldown.get(owner);
  if (!until) return 0;
  const left = until - Date.now();
  if (left <= 0) { capCooldown.delete(owner); return 0; }
  return left;
}

// ── connect ──────────────────────────────────────────────────────────────────

export type StartResult =
  | { ok: true; status: number; answer: string; headers: Record<string, string>; sessionToken: string }
  | { ok: false; status: number; error: string; message: string };

/** Headers from the ingress's WHIP answer that the client needs as-is. */
const PASS_HEADERS = ['content-type', 'etag', 'link', 'accept-patch'];

/**
 * Bring up a headless stream for an (already authenticated) template and
 * answer OBS's SDP offer. On any failure, everything created so far is torn
 * down again — a failed connect must not leave a room or ingress behind.
 */
export async function startHeadlessStream(template: TemplateDoc, offerSdp: string, clientIp?: string): Promise<StartResult> {
  const templateId = template._id.toHexString();
  const owner = template.owner;

  // Check-and-reserve with no await in between: two simultaneous connects for
  // one template (OBS retrying fast) must not both get a room.
  if (byTemplate.has(templateId)) {
    const current = sessions.get(byTemplate.get(templateId)!);
    // OBS coming back while its live session waits out the lost-signal grace,
    // or after its DELETE: same room, same post, same recording.
    if (current && current.state === 'live' && !current.resuming
      && (current.notPublishingSince !== null || current.stoppedAt != null)) {
      return resumeHeadlessStream(current, offerSdp, clientIp);
    }
    return { ok: false, status: 409, error: 'already_live', message: 'This template is already live. Stop the other stream first.' };
  }
  byTemplate.set(templateId, RESERVED);
  lastEnds.delete(templateId);

  let roomName: string | null = null;
  let ingressId: string | null = null;
  const release = async () => {
    if (ingressId) await ingressClient.deleteIngress(ingressId).catch(() => { /* already gone */ });
    if (roomName) await closeStreamRoom(roomName).catch(() => { /* already gone */ });
    if (byTemplate.get(templateId) === RESERVED) byTemplate.delete(templateId);
  };

  try {
    const { premium } = await getUserStatus(owner);
    const token = randomBytes(24).toString('base64url');
    const key = hashSessionToken(token);

    let origin: string | undefined;
    try { origin = new URL(config.STUDIO_FRONTEND_URL).hostname; } catch { /* none */ }

    const room = await createStreamRoom({
      host: owner,
      title: template.title,
      description: template.description || undefined,
      backgroundImage: template.thumbnail || undefined,
      visibility: template.visibility,
      language: template.language || undefined,
      mode: 'standalone',
      tags: template.tags,
      boost: { ...template.boost, goal: template.boost.goal ?? undefined },
      origin,
      extra: {
        headless: true,
        templateId,
        watermark: !premium,
        whipSession: key,
      },
    });
    roomName = room.name;

    const linked = await connectIngress(roomName, owner, offerSdp, premium, clientIp);
    if (!linked.ok) {
      ingressId = linked.ingressId;
      await release();
      return linked.result;
    }
    ingressId = linked.ingressId;
    const { resourceUrl, resourceAuth, relay, answer, headers, status } = linked;

    // Free streams: plus the minutes bought with points for today (lib/liveShop.ts).
    const extraMs = premium ? 0 : await streamExtraMs(owner);
    const capMs = streamCapMs(premium, extraMs);
    const session: Session = {
      key, templateId, template, owner, roomName, ingressId, resourceUrl, resourceAuth, relay, premium, capMs,
      createdAt: Date.now(), liveAt: null, state: 'connecting',
      publishingSince: null, notPublishingSince: null, lastMetaCheck: 0,
      ingress: summarize(linked.info), video: null, announced: null,
    };
    sessions.set(key, session);
    byTemplate.set(templateId, key);
    ensureTimer();
    if (relay) await noteRelayInRoom(roomName, relay);
    log.info('session started', { room: roomName, owner, template: templateId, premium, relayed: relay !== null });
    return { ok: true, status, answer, headers, sessionToken: token };
  } catch (err) {
    log.warn(err, 'headless start failed');
    await release();
    return { ok: false, status: 503, error: 'start_failed', message: 'Could not start the stream' };
  }
}

type IngressLink =
  | {
    ok: true; ingressId: string; resourceUrl: string | null; resourceAuth: string | null;
    relay: { rid: string; nodeId: string } | null;
    answer: string; headers: Record<string, string>; status: number; info: IngressInfo;
  }
  | { ok: false; ingressId: string | null; result: StartResult };

/**
 * The relay's ids in the room metadata, so a restart's reconcile can give the
 * re-adopted stream its relay leg back. No address or credential: the room
 * metadata reaches every viewer.
 */
async function noteRelayInRoom(roomName: string, relay: { rid: string; nodeId: string } | null): Promise<void> {
  await mutateRoomMetadata(roomName, (m) => ({ ...m, gpuRelay: relay ?? undefined }))
    .catch((err) => log.warn(err, `gpuRelay note failed for ${roomName}`));
}

/**
 * A WHIP ingress into `roomName` as the host, with OBS's offer handed to it:
 * through the owner's GPU relay node when one is ready (lib/gpuRelay.ts), else
 * straight to the ingress. On failure the ingress (if made) is left for the
 * caller to delete.
 */
async function connectIngress(roomName: string, owner: string, offerSdp: string, premium: boolean, clientIp?: string): Promise<IngressLink> {
  const passthrough = obsPassthrough();
  const info = await ingressClient.createIngress(IngressInput.WHIP_INPUT, {
    name: `headless-${roomName}`,
    roomName,
    // AS the host — see the module comment.
    participantIdentity: owner,
    participantName: owner,
    // H.264 as OBS sends it (obsPassthrough), or re-encoded to VP8, which
    // every browser shows.
    enableTranscoding: !passthrough,
    video: new IngressVideoOptions({
      name: 'studio-program',
      source: TrackSource.CAMERA,
      ...(passthrough ? {} : {
        encodingOptions: {
          case: 'options' as const,
          value: new IngressVideoEncodingOptions({
            videoCodec: VideoCodec.VP8,
            frameRate: 30,
            // No explicit layers: pinning them made the pipeline fail to
            // start ("source encoder not ready") — see POST /rooms/:name/ingress.
          }),
        },
      }),
    }),
    // The watch page plays ONLY microphone tracks named studio-mix.
    audio: new IngressAudioOptions({ name: 'studio-mix', source: TrackSource.MICROPHONE }),
  });
  const ingressId = info.ingressId;

  // GPU relay: the node takes OBS's offer and its ffmpeg publishes into this
  // ingress through /whip/_relay. No ready node, or one that does not answer:
  // OBS goes straight to the ingress, as without the relay.
  const node = await relayNodeForStream(owner, premium, clientIp).catch(() => null);
  if (node) {
    // An ingress that re-encodes takes one quality (no simulcast).
    const r = await openRelayLeg(node, { owner, roomName, streamKey: info.streamKey, offerSdp, single: !obsPassthrough() });
    if (r.ok) {
      return {
        ok: true, ingressId, resourceUrl: r.resourceUrl, resourceAuth: r.resourceAuth,
        relay: { rid: r.rid, nodeId: node.id },
        answer: r.answer, headers: r.headers, status: r.status, info,
      };
    }
  }

  const base = config.INGRESS_WHIP_INTERNAL_URL.replace(/\/$/, '');
  let res: Response;
  try {
    res = await fetch(`${base}/${encodeURIComponent(info.streamKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/sdp' },
      body: offerSdp,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    log.warn(err, 'ingress WHIP POST failed');
    return { ok: false, ingressId, result: { ok: false, status: 502, error: 'ingress_unreachable', message: 'The ingest server did not answer' } };
  }
  const answer = await res.text();
  if (!res.ok) {
    log.warn({ status: res.status, room: roomName }, 'ingress rejected the offer');
    // A 4xx is the client's offer (bad SDP etc.) — say so; 5xx is ours.
    return {
      ok: false, ingressId,
      result: res.status >= 400 && res.status < 500
        ? { ok: false, status: res.status, error: 'offer_rejected', message: answer.slice(0, 300) || 'Offer rejected' }
        : { ok: false, status: 502, error: 'ingress_error', message: 'The ingest server failed' },
    };
  }

  const loc = res.headers.get('location');
  let resourceUrl: string | null = null;
  if (loc) { try { resourceUrl = new URL(loc, `${base}/`).toString(); } catch { /* keep null */ } }

  const headers: Record<string, string> = {};
  for (const h of PASS_HEADERS) {
    const v = res.headers.get(h);
    if (v) headers[h] = v;
  }
  return { ok: true, ingressId, resourceUrl, resourceAuth: null, relay: null, answer, headers, status: res.status === 200 ? 201 : res.status, info };
}

/**
 * OBS reconnected (its output dropped, or the streamer restarted it) while the
 * live session was waiting out the lost-signal grace: a new ingress into the
 * SAME room. Viewers stay in the room, the Hive post keeps pointing at a live
 * stream, the VOD egress (which records the room) carries on, and the go-live
 * extras do not run again. OBS gets a new session token; the old one is dead.
 */
async function resumeHeadlessStream(s: Session, offerSdp: string, clientIp?: string): Promise<StartResult> {
  s.resuming = true;
  try {
    const linked = await connectIngress(s.roomName, s.owner, offerSdp, s.premium, clientIp);
    if (!linked.ok) {
      if (linked.ingressId) await ingressClient.deleteIngress(linked.ingressId).catch(() => { /* gone */ });
      return linked.result;
    }
    // Torn down meanwhile (grace ran out during the handshake): drop the new ingress.
    if (s.state !== 'live') {
      await ingressClient.deleteIngress(linked.ingressId).catch(() => { /* gone */ });
      if (linked.relay) await closeRelayLeg(linked.relay.rid, { url: linked.resourceUrl, auth: linked.resourceAuth });
      return { ok: false, status: 409, error: 'already_live', message: 'This template is already live. Stop the other stream first.' };
    }
    await ingressClient.deleteIngress(s.ingressId).catch(() => { /* already gone */ });
    // The dead connection's relay leg (if any) goes with it.
    if (s.relay) await closeRelayLeg(s.relay.rid, { url: s.resourceUrl, auth: s.resourceAuth });
    const token = randomBytes(24).toString('base64url');
    const key = hashSessionToken(token);
    sessions.delete(s.key);
    s.key = key;
    s.ingressId = linked.ingressId;
    s.resourceUrl = linked.resourceUrl;
    s.resourceAuth = linked.resourceAuth;
    s.relay = linked.relay;
    s.ingress = summarize(linked.info);
    // A full grace for the new connection to start publishing.
    s.notPublishingSince = Date.now();
    s.stoppedAt = null;
    sessions.set(key, s);
    byTemplate.set(s.templateId, key);
    // Restart reconcile re-adopts a room by this key.
    await mutateRoomMetadata(s.roomName, (m) => ({ ...m, whipSession: key, gpuRelay: s.relay ?? undefined }))
      .catch((err) => log.warn(err, `whipSession update failed for ${s.roomName}`));
    log.info('session resumed', { room: s.roomName, owner: s.owner, template: s.templateId, relayed: s.relay !== null });
    return { ok: true, status: linked.status, answer: linked.answer, headers: linked.headers, sessionToken: token };
  } finally {
    s.resuming = false;
  }
}

// ── WHIP session operations ──────────────────────────────────────────────────

export function getSessionByToken(token: string): Session | null {
  const s = sessions.get(hashSessionToken(token));
  // After OBS's DELETE its token is dead, while the session may still wait for a reconnect.
  return s && s.stoppedAt == null ? s : null;
}

/** Forward a WHIP PATCH (trickle ICE / ICE restart) to the ingress resource. */
export async function forwardWhipPatch(
  token: string, body: string, contentType: string, ifMatch: string | undefined,
): Promise<{ status: number; body: string; headers: Record<string, string> } | null> {
  const s = getSessionByToken(token);
  if (!s || s.state === 'ending' || !s.resourceUrl) return null;
  const headers: Record<string, string> = { 'Content-Type': contentType };
  if (ifMatch) headers['If-Match'] = ifMatch;
  if (s.resourceAuth) headers.Authorization = s.resourceAuth;
  const res = await fetch(s.resourceUrl, {
    method: 'PATCH', headers, body, signal: AbortSignal.timeout(10_000),
  });
  const out: Record<string, string> = {};
  for (const h of PASS_HEADERS) {
    const v = res.headers.get(h);
    if (v) out[h] = v;
  }
  return { status: res.status, body: await res.text(), headers: out };
}

/**
 * WHIP DELETE: OBS pressed Stop, or its connection dropped (STOP_WAIT_MS). A
 * live stream waits for a reconnect, then ends; any other session ends now.
 */
export async function endWhipSession(token: string): Promise<boolean> {
  const s = getSessionByToken(token);
  if (!s) return false;
  const waits = s.state === 'live';
  if (waits) {
    // The media had already stopped: the ingress no longer publishes, or the relay box's files stopped.
    const lost = s.notPublishingSince !== null || s.boxFilesMissingSince != null;
    s.stoppedAt = Date.now();
    s.stopWaitMs = lost ? RESTART_WAIT_MS : STOP_WAIT_MS;
  }
  // Tell the ingress first so it closes the peer connection cleanly.
  if (s.resourceUrl) {
    await fetch(s.resourceUrl, {
      method: 'DELETE',
      headers: s.resourceAuth ? { Authorization: s.resourceAuth } : {},
      signal: AbortSignal.timeout(5000),
    }).catch(() => { /* deleting the ingress ends it anyway */ });
  }
  if (waits) {
    log.info('OBS stopped: the stream waits for a reconnect', { room: s.roomName, owner: s.owner, waitMs: s.stopWaitMs });
    return true;
  }
  await teardown(s, 'whip_delete');
  return true;
}

/** DELETE /rooms/:name on a headless room, or any other external stop. */
export async function endHeadlessStreamForRoom(roomName: string, reason: string): Promise<void> {
  for (const s of sessions.values()) {
    if (s.roomName === roomName) { await teardown(s, reason); return; }
  }
  // Not ours (e.g. after a restart, before reconcile): clean up by name.
  await cleanupOrphan(roomName);
}

// ── lifecycle ────────────────────────────────────────────────────────────────

async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    for (const s of [...sessions.values()]) {
      try { await checkSession(s); } catch (err) { log.warn(err, `check failed for ${s.roomName}`); }
    }
  } finally {
    ticking = false;
    if (sessions.size === 0 && timer) { clearInterval(timer); timer = null; }
  }
}

async function checkSession(s: Session): Promise<void> {
  if (s.state === 'ending') return;
  const now = Date.now();

  let info: IngressInfo | undefined;
  try {
    info = (await ingressClient.listIngress({ ingressId: s.ingressId }))[0];
  } catch (err) {
    // LiveKit answers for a removed ingress (a WHIP ingress goes once its
    // publisher drops without a DELETE) with an error, not an empty list:
    // that is "gone", which the grace below handles. Anything else means
    // LiveKit is unreachable this tick: don't count it against the stream.
    if (!/does not exist|not found/i.test((err as Error)?.message ?? '')) return;
    info = undefined;
  }
  const status = info?.state?.status;
  s.ingress = info ? summarize(info, s.video) : null;

  if (s.state === 'connecting') {
    if (status === IngressState_Status.ENDPOINT_PUBLISHING) {
      s.publishingSince ??= now;
      // Go live once the host participant actually has a VIDEO track (what
      // viewers and the recorder need) — or any track after a few seconds,
      // so an audio-only OBS scene still goes live.
      const parts = await roomService.listParticipants(s.roomName).catch(() => [] as ParticipantInfo[]);
      const me = parts.find((p) => p.identity === s.owner);
      const video = me?.tracks.find((t) => t.type === TrackType.VIDEO);
      if (video || (me && me.tracks.length > 0 && now - s.publishingSince > 5000)) {
        await goLive(s, video, info!);
        return;
      }
    }
    if (status === IngressState_Status.ENDPOINT_ERROR || status === IngressState_Status.ENDPOINT_COMPLETE || !info) {
      await teardown(s, info ? 'ingress_failed' : 'ingress_gone');
      return;
    }
    if (now - s.createdAt > NEVER_PUBLISHED_MS) {
      // OBS connected but no track reached the room. With the LiveKit ingress
      // relay deadlock, OBS stays connected to the dead session until the
      // streamer restarts it (and the ingress leaks the session).
      log.warn({ room: s.roomName, ingressStatus: statusName(status) }, 'no track published within 60s');
      await teardown(s, 'never_published');
    }
    return;
  }

  // live
  if (s.liveAt && now - s.liveAt >= s.capMs) {
    capCooldown.set(s.owner, now + CAP_COOLDOWN_MS);
    await teardown(s, 'cap_reached');
    return;
  }
  // After OBS's DELETE only a connect for the template (a resume) keeps it.
  if (s.stoppedAt != null) {
    if (now - s.stoppedAt >= (s.stopWaitMs ?? STOP_WAIT_MS)) await teardown(s, 'whip_delete');
    return;
  }
  if (status === IngressState_Status.ENDPOINT_PUBLISHING) {
    s.notPublishingSince = null;
    if (s.recordFrom === 'box') await watchBoxFiles(s, now);
  } else {
    s.notPublishingSince ??= now;
    const grace = status === IngressState_Status.ENDPOINT_BUFFERING ? BUFFERING_GRACE_MS : LOST_GRACE_MS;
    if (now - s.notPublishingSince > grace) {
      await teardown(s, info ? `ingress_${statusName(status)}` : 'ingress_gone');
      return;
    }
  }

  // The studio's 15s heartbeat equivalent: re-assert `broadcasting` in case a
  // non-locked metadata writer clobbered it, and notice a room that was
  // deleted out from under us.
  if (now - s.lastMetaCheck >= META_CHECK_MS) {
    s.lastMetaCheck = now;
    const parts = await roomService.listParticipants(s.roomName).catch(() => null);
    const v = parts?.find((p) => p.identity === s.owner)?.tracks.find((t) => t.type === TrackType.VIDEO);
    if (v) s.video = topLayer(v);
    try {
      await mutateRoomMetadata(s.roomName, (m) => (m.broadcasting === true ? null : { ...m, broadcasting: true }));
    } catch (err) {
      if ((err as Error)?.message === 'Room not found') await teardown(s, 'room_gone');
    }
  }
}

/**
 * First real media: do what the studio does when the host hits Start — the
 * /live stamp, the broadcasting flag, the VOD + DVR egresses and the Hive
 * announcement. Extras are best-effort: none of them may stop the stream.
 */
async function goLive(s: Session, video: TrackInfo | undefined, info: IngressInfo): Promise<void> {
  s.state = 'live';
  s.liveAt = Date.now();
  s.lastMetaCheck = s.liveAt;
  if (video) s.video = topLayer(video);
  const w = s.video?.width || info.state?.video?.width || 0;
  const h = s.video?.height || info.state?.video?.height || 0;
  s.ingress = summarize(info, s.video);
  const portrait = h > w;
  const tpl = s.template;

  // Free hosts publish their recording too (owner, 2026-10-21): it can be no
  // longer than the stream, which this session already caps at 30 minutes, and
  // startStandaloneVod stops it there as well. Downloads and clips stay Pro.
  const vodAllowed = tpl.recording.publishVod;

  let meta: RoomMetadata;
  try {
    meta = await mutateRoomMetadata(s.roomName, (m) => ({
      ...m,
      // First go-live wins, same rule as PATCH /rooms/:name/live.
      liveAt: (typeof m.liveAt === 'string' && m.liveAt) || new Date(s.liveAt!).toISOString(),
      willPublishVod: vodAllowed,
      portrait,
      broadcasting: true,
    })) as unknown as RoomMetadata;
  } catch (err) {
    log.warn(err, `go-live stamp failed for ${s.roomName}`);
    if ((err as Error)?.message === 'Room not found') await teardown(s, 'room_gone');
    return;
  }
  const stamped = Date.parse(meta.liveAt ?? '');
  if (Number.isFinite(stamped)) s.liveAt = stamped;
  // Counts toward a free host's one stream a day (lib/streamQuota.ts).
  await recordGoLive(s.owner, s.roomName);
  log.info('live', { room: s.roomName, portrait, width: w, height: h, vod: vodAllowed });

  // A relay box that sends several qualities uploads them as HLS files too: the
  // replay and rewind take its best quality, so this server encodes nothing
  // (checkSession falls back to the egresses if the files stop).
  const fromBox = s.relay !== null && relayLegHasFeed(s.relay.rid);
  s.recordFrom = fromBox ? 'box' : 'server';
  s.boxFilesMissingSince = null;
  if (vodAllowed) {
    const room = s.roomName;
    (async () => {
      if (fromBox) await startBoxVod(room);
      try {
        await startStandaloneVod(room, meta as Parameters<typeof startStandaloneVod>[1], {
          publish: true, download: false, owner: s.owner,
          ...(s.premium ? {} : { maxMs: s.capMs }),
          ...(fromBox ? { fromBox: () => finishBoxVod(room, stopVodEgress) } : {}),
        }, log);
      } catch (err) {
        if (fromBox) await dropBoxVod(room);
        throw err;
      }
    })().catch((err) => log.warn(err, `VOD start failed for ${room}`));
  }
  if (tpl.recording.allowClips && s.premium && config.DVR_ENABLED) {
    startDvrSession(s.roomName, meta, log, { fromBox }).catch((err) => log.warn(err, `DVR start failed for ${s.roomName}`));
  }
  if (tpl.announce.enabled) void announce(s, portrait);
}

/**
 * A stream recording from its relay box's files, publishing right now: are
 * the files still coming? Without them for BOX_FILES_GRACE_MS, this server
 * records the rest (its VOD egress joins the replay as a second part, the DVR
 * moves to its own egress). Never back: one switch per stream at most.
 */
async function watchBoxFiles(s: Session, now: number): Promise<void> {
  if (s.relay && feedFresh(s.relay.rid, now)) { s.boxFilesMissingSince = null; return; }
  s.boxFilesMissingSince ??= now;
  if (now - s.boxFilesMissingSince < BOX_FILES_GRACE_MS) return;
  s.recordFrom = 'server';
  log.warn({ room: s.roomName }, 'the relay box\'s files stopped: this server records the rest');
  const meta = { host: s.owner, portrait: (s.video?.height ?? 0) > (s.video?.width ?? 0) };
  if (vodFromBox(s.roomName)) {
    try {
      const part = await startVodEgress(s.roomName, meta, log);
      addServerVodPart(s.roomName, part.egressId, part.filepath);
    } catch (err) {
      log.warn(err, `VOD egress for the rest of ${s.roomName} failed`);
    }
  }
  if (dvrFromBox(s.roomName)) await moveDvrToServer(s.roomName, meta, log).catch((err) => log.warn(err, 'DVR move failed'));
}

async function announce(s: Session, portrait: boolean): Promise<void> {
  const tpl = s.template;
  // Same rule as the studio: an unlisted stream is link-only, never announced.
  if (tpl.visibility === 'unlisted') { s.announced = { ok: false, reason: 'unlisted' }; return; }
  if (!config.OPENPODS_ANNOUNCE_SECRET) { s.announced = { ok: false, reason: 'not_configured' }; return; }
  try {
    const res = await fetch(`${config.ANNOUNCE_API_URL.replace(/\/$/, '')}/api/openpods/announce`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Announce-Secret': config.OPENPODS_ANNOUNCE_SECRET },
      body: JSON.stringify({
        host: s.owner,
        room: s.roomName,
        title: tpl.title,
        description: tpl.description,
        thumbnail: tpl.thumbnail,
        tags: tpl.tags,
        language: tpl.language,
        community: tpl.announce.community,
        communityTitle: tpl.announce.communityTitle,
        declineRewards: tpl.announce.declineRewards,
        rewardPowerup: tpl.announce.rewardPowerup,
        beneficiaries: tpl.announce.beneficiaries,
        portrait,
        premium: s.premium,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    let body: { ok?: boolean; reason?: string; permlink?: string } = {};
    try { body = await res.json() as typeof body; } catch { /* non-JSON */ }
    s.announced = body.ok === true
      ? { ok: true }
      : { ok: false, reason: typeof body.reason === 'string' ? body.reason.slice(0, 100) : `http_${res.status}` };
  } catch (err) {
    log.warn(err, `announce failed for ${s.roomName}`);
    s.announced = { ok: false, reason: 'unreachable' };
  }
  log.info('announce', { room: s.roomName, ok: s.announced.ok, reason: s.announced.reason });
}

/**
 * End a headless stream completely: VOD egress stopped (and published in the
 * background, same as /record/stop), DVR stopped, ingress deleted, room
 * deleted, session cleared, template's lastLiveAt stamped. Idempotent —
 * concurrent callers share one teardown.
 */
function teardown(s: Session, reason: string): Promise<void> {
  if (s.ending) return s.ending;
  s.state = 'ending';
  s.ending = (async () => {
    log.info('ending', { room: s.roomName, reason });
    // VOD first: stop egress while the tracks still exist so the file ends
    // cleanly, before the ingress/room go away.
    await stopStandaloneVod(s.roomName).catch((err) => log.warn(err, 'VOD stop failed'));
    await stopDvrSession(s.roomName).catch((err) => log.warn(err, 'DVR stop failed'));
    await ingressClient.deleteIngress(s.ingressId).catch(() => { /* already gone */ });
    // Cuts OBS off the GPU node and starts the node's idle clock.
    if (s.relay) await closeRelayLeg(s.relay.rid, { url: s.resourceUrl, auth: s.resourceAuth }).catch(() => undefined);
    await closeStreamRoom(s.roomName).catch(() => { /* already gone */ });
    sessions.delete(s.key);
    if (byTemplate.get(s.templateId) === s.key) {
      byTemplate.delete(s.templateId);
      lastEnds.set(s.templateId, { reason, at: Date.now() });
    }
    if (s.liveAt) await setTemplateLastLiveAt(s.templateId, new Date());
  })();
  return s.ending;
}

// ── restart reconcile ────────────────────────────────────────────────────────

async function cleanupOrphan(roomName: string): Promise<void> {
  try {
    const list = await ingressClient.listIngress({ roomName });
    await Promise.all(list.filter((i) => i.name.startsWith('headless-'))
      .map((i) => ingressClient.deleteIngress(i.ingressId).catch(() => undefined)));
  } catch { /* LiveKit down — the next reconcile retries */ }
  await stopStandaloneVod(roomName).catch(() => undefined);
  await stopDvrSession(roomName).catch(() => undefined);
  await closeStreamRoom(roomName).catch(() => undefined);
}

/**
 * Boot (and every 10 min): bring LiveKit and this module's maps back in line.
 *  - headless room whose ingress is still publishing/buffering → re-adopt it
 *    (cap, teardown and the WHIP session URL keep working);
 *  - headless room with no live ingress → tear it down;
 *  - `headless-*` ingress whose room is gone → delete it.
 */
export async function reconcileHeadlessRooms(): Promise<void> {
  let rooms;
  let ingresses: IngressInfo[];
  try {
    rooms = await roomService.listRooms();
    ingresses = await ingressClient.listIngress({});
  } catch (err) {
    log.warn(err, 'reconcile: LiveKit unavailable');
    return;
  }
  const roomNames = new Set(rooms.map((r) => r.name));
  const ours = new Set([...sessions.values()].map((s) => s.roomName));

  for (const r of rooms) {
    let meta: Partial<RoomMetadata> = {};
    try { meta = JSON.parse(r.metadata || '{}'); } catch { continue; }
    if (!meta.headless || ours.has(r.name)) continue;
    // A connect in progress creates the room before its session exists.
    if (meta.templateId && byTemplate.get(meta.templateId) === RESERVED) continue;

    const ing = ingresses.find((i) => i.roomName === r.name && i.participantIdentity === meta.host);
    const st = ing?.state?.status;
    const alive = st === IngressState_Status.ENDPOINT_PUBLISHING || st === IngressState_Status.ENDPOINT_BUFFERING;
    let template: TemplateDoc | null = null;
    if (alive && meta.templateId) {
      try {
        template = await getTemplateById(meta.templateId);
      } catch (err) {
        // Mongo hiccup ≠ "template deleted": never kill a running stream over
        // it. Leave the room alone; the next reconcile tries again.
        log.warn(err, `reconcile: template lookup failed for ${r.name}, retrying later`);
        continue;
      }
    }

    if (!ing || !alive || !meta.whipSession || !meta.host || !template || byTemplate.has(template._id.toHexString())) {
      log.info('reconcile: tearing down orphaned headless room', { room: r.name });
      await cleanupOrphan(r.name);
      continue;
    }

    const { premium } = await getUserStatus(meta.host);
    const liveAt = meta.liveAt ? Date.parse(meta.liveAt) : NaN;
    const base = config.INGRESS_WHIP_INTERNAL_URL.replace(/\/$/, '');
    // Through a GPU node: the leg comes back (so the box's ffmpeg can
    // reconnect), but OBS's resource on the node is not known any more.
    const gr = (meta as { gpuRelay?: { rid?: unknown; nodeId?: unknown } }).gpuRelay;
    const relay = gr && typeof gr.rid === 'string' && typeof gr.nodeId === 'string'
      && adoptRelayLeg({ rid: gr.rid, nodeId: gr.nodeId, owner: meta.host, roomName: r.name, streamKey: ing.streamKey, single: !obsPassthrough() })
      ? { rid: gr.rid, nodeId: gr.nodeId } : null;
    const session: Session = {
      key: meta.whipSession,
      templateId: template._id.toHexString(),
      template,
      owner: meta.host,
      roomName: r.name,
      ingressId: ing.ingressId,
      // The ingress's resource URL is /w/<streamKey>/<resourceId> (OBS's, unless relayed).
      resourceUrl: !relay && ing.state?.resourceId ? `${base}/${encodeURIComponent(ing.streamKey)}/${ing.state.resourceId}` : null,
      resourceAuth: null,
      relay,
      premium,
      capMs: streamCapMs(premium, premium ? 0 : await streamExtraMs(meta.host)),
      createdAt: Date.now(),
      liveAt: Number.isFinite(liveAt) ? liveAt : null,
      state: Number.isFinite(liveAt) ? 'live' : 'connecting',
      publishingSince: null,
      notPublishingSince: null,
      lastMetaCheck: 0,
      ingress: summarize(ing),
      video: null,
      announced: null,
    };
    sessions.set(session.key, session);
    byTemplate.set(session.templateId, session.key);
    ensureTimer();
    log.info('reconcile: re-adopted headless stream', { room: r.name, owner: meta.host });
  }

  for (const i of ingresses) {
    if (i.name.startsWith('headless-') && !roomNames.has(i.roomName) && !ours.has(i.roomName)) {
      await ingressClient.deleteIngress(i.ingressId).catch(() => undefined);
    }
  }
}

/** Test hook: drop all in-memory state. */
export function _resetHeadlessForTests(): void {
  sessions.clear();
  byTemplate.clear();
  capCooldown.clear();
  lastEnds.clear();
  if (timer) { clearInterval(timer); timer = null; }
}

// Minutes bought while live: the running OBS stream of that host gets them at once.
onStreamExtra((user, extraMs) => {
  for (const s of sessions.values()) {
    if (s.owner === user && !s.premium) s.capMs = streamCapMs(false, extraMs);
  }
});
