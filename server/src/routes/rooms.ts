import type { FastifyPluginAsync } from 'fastify';
import {
  IngressClient, IngressInput, IngressVideoOptions, IngressVideoEncodingOptions,
  VideoCodec, TrackSource, type IngressInfo,
} from 'livekit-server-sdk';
import { config } from '../config.js';
import { roomService, createLivekitToken } from '../lib/livekit.js';
import { mutateRoomMetadata } from '../lib/roomMeta.js';
import { boostSummary, parseBoostExtras, readGoal, readStats, restampGoal, type BoostExtrasInput } from '../lib/boostGoals.js';
import { verifySessionToken } from '../lib/session.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { checkBan } from '../middleware/checkBan.js';
import { getUserStatus } from '../lib/users.js';
import { recordGuestIp, isGuestBanned } from '../lib/guestBans.js';
import { recordViewerJoin } from '../lib/streamStats.js';
import {
  type RoomMetadata, ROOM_VISIBILITIES, ROOM_MODES, createStreamRoom, closeStreamRoom,
} from '../lib/streamRoom.js';
import { IngressState_Status, ParticipantInfo_State } from '@livekit/protocol';
import { endHeadlessStreamForRoom, headlessViewerIdentity } from '../lib/headlessStreams.js';
import { nextFreeStreamAt, recordGoLive, dailyLimitBody, obsProRequiredBody } from '../lib/streamQuota.js';
import { isRelayTestUser } from '../lib/gpuRelay.js';
import { studioObsWhipUrl, closeStudioRelay } from '../lib/studioObsRelay.js';
import {
  type Delivery, chooseDelivery, ensureHlsSession, hlsEnabled, hlsPlaylistUrl, hlsUnavailable,
  hlsWeakFallbackEnabled, isMediaViewer,
} from '../lib/hlsLive.js';

/** Optional body of /join and /listen. `hlsCapable`: the client can play HLS,
 *  so it may be moved there (never sent by clients that can't). `delivery:
 *  'hls'`: a viewer on a poor connection asks for HLS (honoured only when the
 *  server has HLS and the weak fallback on). */
const DELIVERY_PROP = {
  delivery: { type: 'string', enum: ['webrtc', 'hls'] },
  hlsCapable: { type: 'boolean' },
} as const;

/**
 * The delivery fields of a /join or /listen answer. An HLS viewer gets the
 * playlist URL, and its egress is started in the background (the player waits
 * for the playlist; a failed start makes the next join hand out WebRTC).
 * `hlsFallback` tells a WebRTC viewer of a standalone stream that it may ask
 * for HLS when its connection stays poor.
 */
function deliveryFields(
  name: string,
  meta: Partial<RoomMetadata>,
  delivery: Delivery,
  hlsCapable: boolean,
  log: { warn: (obj: unknown, msg?: string) => void },
) {
  if (delivery === 'hls') {
    ensureHlsSession(name, meta, log).catch((err) => log.warn({ err, room: name }, '[hls] egress start failed'));
    return { delivery, hlsUrl: hlsPlaylistUrl(name) };
  }
  return {
    delivery,
    ...(hlsCapable && meta.mode === 'standalone' && hlsWeakFallbackEnabled() ? { hlsFallback: true } : {}),
  };
}

// OBS/WHIP ingest. Same credentials as roomService — the ingress service reads
// the identical key pair from its own config and talks to LiveKit over loopback.
const ingressClient = new IngressClient(
  config.LIVEKIT_HOST,
  config.LIVEKIT_API_KEY,
  config.LIVEKIT_API_SECRET,
);

/**
 * The phone / tablet screen source: ONE ingress per host (named `phone-<host>`),
 * so its address and key never change and the app on the phone (Larix,
 * VDO.Ninja, any WHIP sender) is set up once. It is moved into each new room
 * of the host (at room creation and when the studio asks for it) as that
 * room's external feed, `obs-ingress-<room>`, the same identity the studio
 * watches for OBS. When the room closes it is parked in a room nobody joins.
 *
 * OBS keeps a per-room ingress, deleted with its room: LiveKit keeps an
 * ingress after its room is gone, and a sender still holding the old address
 * was accepted and published into a fresh, empty room of the old name (the
 * app said "connected", the new studio never saw the feed).
 */
const phoneIngressName = (host: string) => `phone-${host}`;
const isPhoneIngress = (i: IngressInfo) => (i.name ?? '').startsWith('phone-');
const phoneParkingRoom = (host: string) => `phone-parked-${host}`;
const isPublishing = (i: IngressInfo) =>
  i.state?.status === IngressState_Status.ENDPOINT_PUBLISHING || i.state?.status === IngressState_Status.ENDPOINT_BUFFERING;
/** Sending into another real room of the host right now (not just parked):
 *  moving it would pull the picture out of that stream. */
const sendingElsewhere = (i: IngressInfo) => isPublishing(i) && !i.roomName.startsWith('phone-parked-');

/** VP8 out of the ingress: every built-in preset is H.264, which plenty of
 *  Firefox builds can't receive. One layer, not simulcast: the studio
 *  composites the feed into its own canvas and re-encodes. No explicit layers
 *  either: pinning a hand-rolled 720p layer made the pipeline fail to start
 *  ("source encoder not ready") and publish nothing. */
function vp8VideoOptions(): IngressVideoOptions {
  return new IngressVideoOptions({
    source: TrackSource.CAMERA,
    encodingOptions: {
      case: 'options',
      value: new IngressVideoEncodingOptions({ videoCodec: VideoCodec.VP8, frameRate: 30 }),
    },
  });
}

async function findPhoneIngress(host: string): Promise<IngressInfo | undefined> {
  return (await ingressClient.listIngress({})).find((i) => i.name === phoneIngressName(host));
}

/**
 * The phone's video is forwarded as it comes (no transcoding). Measured on the
 * same ingress build (1080x1920 H.264): re-encoding to VP8 took ~0.38 of a CPU
 * core per phone and ~0.23 s, and capped the picture at 720 px high; forwarding
 * ~0.03 core, ~0.05 s, the phone's own resolution. A busy box makes the
 * re-encode fall behind, and the host saw a 7-8 s delay and a smeared picture.
 * The cost: a Firefox build without H.264 can't show it (the phone dialog says
 * so). One-way: LiveKit refuses to turn transcoding back on for an ingress
 * that has bypassed it, so a VP8 phone ingress could not be switched back.
 */
const phonePassthrough = () => ({
  enableTranscoding: false,
  video: new IngressVideoOptions({ source: TrackSource.CAMERA }),
});

async function movePhoneIngress(i: IngressInfo, roomName: string, identity = `obs-ingress-${roomName}`): Promise<IngressInfo> {
  const base = { name: i.name, roomName, participantIdentity: identity, participantName: 'Phone' };
  // One made before forwarding (VP8 re-encoding) switches over on its next move.
  if (i.enableTranscoding !== false) {
    try { return await ingressClient.updateIngress(i.ingressId, { ...base, ...phonePassthrough() }); } catch { /* sending right now: next time */ }
  }
  return ingressClient.updateIngress(i.ingressId, base);
}

/** A new room of the host: bring their phone ingress along, unless it is
 *  sending into another room right now. Best effort. */
async function followHostIntoRoom(host: string, roomName: string): Promise<void> {
  try {
    const phone = await findPhoneIngress(host);
    if (phone && phone.roomName !== roomName && !sendingElsewhere(phone)) await movePhoneIngress(phone, roomName);
  } catch { /* the studio asks again when the host opens the phone source */ }
}

/** A studio room is closing: delete its OBS ingress, park the host's phone
 *  ingress. Best effort; the room closes either way. */
async function dropStudioIngress(roomName: string): Promise<void> {
  try {
    const list = (await ingressClient.listIngress({ roomName }))
      .filter((i) => i.participantIdentity === `obs-ingress-${roomName}`);
    await Promise.all(list.map((i) => (isPhoneIngress(i)
      ? movePhoneIngress(i, phoneParkingRoom(i.name.slice('phone-'.length)), `phone-parked-${i.name.slice('phone-'.length)}`)
      : ingressClient.deleteIngress(i.ingressId)).catch(() => undefined)));
  } catch { /* the room still closes */ }
}

/** Identity prefix used for unauthenticated guest listeners. */
const GUEST_PREFIX = 'guest-';
/** Identity prefix used for silent OBS overlay observers. */
const OBS_PREFIX = 'obs-';
// Default from the 2026-11-05 live.3speak.tv stress test: one stream stayed clean
// at 50 viewers, while at 100 every viewer lost ~45% of packets and the recording broke.
const MAX_GUESTS_PER_ROOM = Number(process.env.MAX_GUESTS_PER_ROOM ?? 50);

/**
 * Is `identity` connected to the room RIGHT NOW from some device?
 *
 * LiveKit allows one connection per identity: a second token with the same
 * identity kicks the first (DUPLICATE_IDENTITY). For the host that meant
 * glancing at their own stream on a phone ended the studio on the desktop.
 * A device that is really gone (tab or browser closed, machine off, network
 * dead long enough) is no longer listed, so a true takeover still works.
 *
 * Fails open (false): if LiveKit can't be asked, behave as before.
 */
async function identityConnected(roomName: string, identity: string): Promise<boolean> {
  try {
    const participants = await roomService.listParticipants(roomName);
    return participants.some((p) => p.identity === identity
      && p.state !== ParticipantInfo_State.DISCONNECTED);
  } catch {
    return false;
  }
}

/**
 * /rooms and /streams scan every room (listRooms + listParticipants per room),
 * and the lobby polls them, so uncached cost grows with visitors x rooms.
 * Results are shared for LIST_TTL_MS and concurrent misses wait on one scan.
 */
const LIST_TTL_MS = 3000;

function sharedCache<T>(ttlMs: number, load: () => Promise<T>): () => Promise<T> {
  let value: { at: number; v: T } | null = null;
  let pending: Promise<T> | null = null;
  return () => {
    if (value && Date.now() - value.at < ttlMs) return Promise.resolve(value.v);
    if (!pending) {
      pending = load()
        .then((v) => { value = { at: Date.now(), v }; return v; })
        .finally(() => { pending = null; });
    }
    return pending;
  };
}

function generateGuestIdentity(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let id = '';
  for (let i = 0; i < 12; i++) id += alphabet[Math.floor(Math.random() * alphabet.length)];
  return `${GUEST_PREFIX}${id}`;
}

function generateObsIdentity(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let id = '';
  for (let i = 0; i < 8; i++) id += alphabet[Math.floor(Math.random() * alphabet.length)];
  return `${OBS_PREFIX}${id}`;
}


export const roomRoutes: FastifyPluginAsync = async (fastify) => {
  // List active rooms (public — no auth required). Filters out rooms
  // marked `unlisted`; those are reachable only by direct link.
  const lobbyRooms = sharedCache(LIST_TTL_MS, async () => {
    const rooms = await roomService.listRooms();

    const visible = rooms
      .map((r) => {
        let meta: Partial<RoomMetadata> = {};
        try { meta = JSON.parse(r.metadata || '{}'); } catch { /* ignore */ }
        return { r, meta };
      })
      .filter(({ meta }) => meta.visibility !== 'unlisted');

    // Subtract obs- observer connections from participant counts so the
    // lobby doesn't count OBS Browser Sources as real listeners.
    const result = await Promise.all(visible.map(async ({ r, meta }) => {
      let numParticipants = r.numParticipants;
      if (numParticipants > 0) {
        try {
          const parts = await roomService.listParticipants(r.name);
          numParticipants = parts.filter((p) => !p.identity.startsWith(OBS_PREFIX)).length;
        } catch { /* use raw count if listParticipants fails */ }
      }
      return {
        name: r.name,
        title: meta.title || r.name,
        host: meta.host || 'unknown',
        description: meta.description,
        backgroundImage: meta.backgroundImage,
        numParticipants,
        maxParticipants: r.maxParticipants,
        createdAt: meta.createdAt || new Date(Number(r.creationTime) * 1000).toISOString(),
        origin: meta.origin,
        visibility: meta.visibility,
        language: meta.language,
        boost: meta.boost,
        mode: meta.mode,
        post: meta.post,
        liveAt: meta.liveAt,
        willPublishVod: meta.willPublishVod,
        collabGuest: meta.collabGuest,
        broadcasting: meta.broadcasting,
        portrait: meta.portrait,
      };
    }));
    return result;
  });

  fastify.get('/rooms', async (_request, reply) => reply.send(await lobbyRooms()));

  // Active OpenPods for the discover feeds (public — no auth). Both standalone
  // STREAMS and conference ROOMS, each tagged with `mode` so the client can
  // link a stream to its watch page and a room to the OpenPods room UI.
  //
  // UNLISTED rooms are excluded here: they're link-only, so surfacing them in a
  // discovery feed would defeat the point. Hive-only rooms ARE returned (the
  // client hides them from signed-out viewers) so a signed-in viewer sees them.
  const discoverStreams = sharedCache(LIST_TTL_MS, async () => {
    const rooms = await roomService.listRooms();
    const active = rooms
      .map((r) => {
        let meta: Partial<RoomMetadata> = {};
        try { meta = JSON.parse(r.metadata || '{}'); } catch { /* ignore */ }
        return { r, meta };
      })
      .filter(({ meta }) => (
        (meta.mode === 'standalone' || meta.mode === 'conference')
        && meta.visibility !== 'unlisted'
      ));

    const result = await Promise.all(active.map(async ({ r, meta }) => {
      let live = false;
      let viewers = 0;
      try {
        const parts = await roomService.listParticipants(r.name);
        if (meta.mode === 'standalone') {
          // A stream is live when the host hit Start (broadcasting) AND is still
          // connected — the flag alone can be stale from a crashed streamer.
          live = !!meta.broadcasting && parts.some((p) => p.identity === meta.host);
          // Watchers = everyone but the broadcaster and the OBS ingress, which
          // joins as its own participant and would inflate the count by one.
          viewers = parts.filter((p) => (
            p.identity !== meta.host && !p.identity.startsWith('obs-')
          )).length;
        } else {
          // A room is live simply when someone is in it.
          viewers = parts.filter((p) => !p.identity.startsWith('obs-')).length;
          live = viewers > 0;
        }
      } catch { /* treat as not-live if we can't tell */ }
      return {
        name: r.name,
        title: meta.post?.title || meta.title || r.name,
        host: meta.host || 'unknown',
        description: meta.post?.description || meta.description,
        thumbnail: meta.post?.thumbnail || meta.backgroundImage,
        tags: meta.post?.tags || [],
        visibility: meta.visibility,
        mode: meta.mode,
        createdAt: meta.createdAt || new Date(Number(r.creationTime) * 1000).toISOString(),
        live,
        // Live viewer count for the discovery cards.
        viewers,
        // An audio room being recorded as a podcast episode (H23): the checker
        // announces it in the host's podcast feed as <podcast:liveItem>.
        ...((meta as { podcastLive?: unknown }).podcastLive ? { podcast: true } : {}),
      };
    }));

    // Live ones first, newest first.
    result.sort((a, b) => (Number(b.live) - Number(a.live)) || (a.createdAt < b.createdAt ? 1 : -1));
    return result;
  });

  fastify.get('/streams', async (_request, reply) => {
    // No HTTP caching — live status changes minute to minute; the few-second
    // server-side cache above is all the staleness a viewer sees.
    reply.header('Cache-Control', 'no-store');
    return reply.send(await discoverStreams());
  });

  // Public health + counts. Aggregate numbers ONLY — no room names, titles or
  // participant identities — so it's safe to leave unauthenticated for uptime
  // monitoring. Cached briefly so a polling monitor can't hammer LiveKit.
  let healthCache: { at: number; body: unknown } | null = null;
  const HEALTH_TTL_MS = 5000;

  fastify.get('/health', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (healthCache && Date.now() - healthCache.at < HEALTH_TTL_MS) {
      return reply.send(healthCache.body);
    }

    try {
      const rooms = await roomService.listRooms();

      const counts = await Promise.all(rooms.map(async (r) => {
        let meta: Partial<RoomMetadata> = {};
        try { meta = JSON.parse(r.metadata || '{}'); } catch { /* ignore */ }

        let viewers = 0;
        let hostPresent = false;
        try {
          const parts = await roomService.listParticipants(r.name);
          hostPresent = parts.some((p) => p.identity === meta.host);
          // A "viewer" is anyone who isn't the host and isn't an OBS overlay
          // connection — same rule the studio and /streams use.
          viewers = parts.filter(
            (p) => p.identity !== meta.host && !p.identity.startsWith('obs-'),
          ).length;
        } catch { /* room disappeared mid-scan — count it as empty */ }

        return {
          standalone: meta.mode === 'standalone',
          live: !!meta.broadcasting && hostPresent,
          viewers,
        };
      }));

      const body = {
        ok: true,
        uptime: Math.round(process.uptime()),
        sessions: {
          total: counts.length,
          conference: counts.filter((c) => !c.standalone).length,
          standalone: counts.filter((c) => c.standalone).length,
          live: counts.filter((c) => c.standalone && c.live).length,
        },
        viewers: counts.reduce((sum, c) => sum + c.viewers, 0),
      };
      healthCache = { at: Date.now(), body };
      return reply.send(body);
    } catch (err) {
      return reply.code(503).send({ ok: false, error: 'LiveKit unavailable' });
    }
  });

  // Get a single room by name (public — no auth required)
  fastify.get('/rooms/:name', {
    schema: {
      params: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string' } },
      },
    },
  }, async (request, reply) => {
    const { name } = request.params as { name: string };
    const rooms = await roomService.listRooms([name]);
    if (rooms.length === 0) {
      return reply.notFound('Room not found');
    }

    const r = rooms[0];
    let meta: Partial<RoomMetadata> = {};
    try { meta = JSON.parse(r.metadata || '{}'); } catch { /* ignore */ }

    return reply.send({
      name: r.name,
      title: meta.title || r.name,
      host: meta.host || 'unknown',
      description: meta.description,
      backgroundImage: meta.backgroundImage,
      numParticipants: r.numParticipants,
      maxParticipants: r.maxParticipants,
      createdAt: meta.createdAt || new Date(Number(r.creationTime) * 1000).toISOString(),
      origin: meta.origin,
      visibility: meta.visibility,
      language: meta.language,
      boost: meta.boost,
      mode: meta.mode,
      post: meta.post,
      liveAt: meta.liveAt,
      willPublishVod: meta.willPublishVod,
      collabGuest: meta.collabGuest,
      portrait: meta.portrait,
      // So a studio that was discarded and reloaded can tell it is mid-stream
      // and pick up where it left off instead of sitting in standby.
      broadcasting: meta.broadcasting,
      // OBS-driven stream (no studio), and whether viewers should see the
      // non-Pro watermark the studio would otherwise have drawn in.
      headless: meta.headless === true ? true : undefined,
      watermark: meta.headless === true ? meta.watermark === true : undefined,
      // Goal progress, totals and top supporters for this stream.
      boostSummary: boostSummary(meta as Record<string, unknown>),
    });
  });

  // Create a room (auth required — caller becomes host)
  fastify.post('/rooms', {
    preHandler: [requireAuth, checkBan],
    // Cap room-creation so one account can't spam LiveKit rooms (each holds
    // resources + pollutes /rooms and /streams). Keyed per authed IP.
    config: { rateLimit: { max: 12, timeWindow: '5 minutes' } },
    schema: {
      body: {
        type: 'object',
        required: ['title'],
        properties: {
          title:           { type: 'string', minLength: 1, maxLength: 64 },
          // 5000 to match PATCH /rooms/:name/post and the client editor — the
          // create dialog takes a full markdown description, and 256 rejected it.
          description:     { type: 'string', maxLength: 5000 },
          backgroundImage: { type: 'string', maxLength: 512 },
          visibility:      { type: 'string', enum: ROOM_VISIBILITIES as unknown as string[] },
          language:        { type: 'string', maxLength: 16 },
          mode:            { type: 'string', enum: ROOM_MODES as unknown as string[] },
          tags:            { type: 'array', maxItems: 10, items: { type: 'string', maxLength: 40 } },
          boost: {
            type: 'object',
            properties: {
              enabled: { type: 'boolean' },
              minBoostUsd: { type: 'number', minimum: 0 },
              creatorPayoutAccount: { type: 'string', minLength: 3, maxLength: 16 },
              // The goal bar, set before going live (create form, Boosts step)
              goal: {
                type: 'object',
                required: ['targetHbd'],
                properties: {
                  title: { type: 'string', maxLength: 200 },
                  targetHbd: { type: 'number' },
                  position: { type: 'string', maxLength: 20 },
                },
              },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    const { title, description, backgroundImage, visibility: bodyVisibility, language: rawLanguage, boost: rawBoost, mode: bodyMode, tags: rawTags } =
      request.body as {
        title: string;
        description?: string;
        backgroundImage?: string;
        visibility?: string;
        language?: string;
        boost?: { enabled?: boolean; minBoostUsd?: number; creatorPayoutAccount?: string; goal?: { title?: string; targetHbd?: number; position?: string } };
        mode?: string;
        tags?: string[];
      };
    // A goal is checked like the studio's (PATCH /rooms/:name/boost), before a room exists
    if (rawBoost?.goal) {
      const goal = parseBoostExtras({ goal: rawBoost.goal });
      if (!goal.ok) return reply.badRequest(goal.error);
    }
    const host = request.username;
    const { premium } = await getUserStatus(host);

    // Free hosts: one STREAM a day (lib/streamQuota.ts). Refused here, before a
    // room exists, so the create form can say so and when they can go again.
    // Conference rooms are not streams and are not counted.
    if (bodyMode === 'standalone' && !premium) {
      const next = await nextFreeStreamAt(host);
      if (next) return reply.code(429).send(dailyLimitBody(next));
    }

    // Capture which surface created the room. Browsers always send Origin
    // on cross-origin POSTs; same-origin tools can fall back to Referer.
    // We store hostname only — never paths or query — to avoid leaking
    // stray query params or session ids in room metadata.
    const originHeader = request.headers.origin || request.headers.referer;
    let origin: string | undefined;
    if (typeof originHeader === 'string' && originHeader) {
      try { origin = new URL(originHeader).hostname; } catch { /* ignore malformed */ }
    }

    // Shared with headless OBS streams (lib/streamRoom.ts) so both paths
    // produce identical room metadata.
    const { name: roomName, metadata } = await createStreamRoom({
      host, title, description, backgroundImage, origin,
      visibility: bodyVisibility, language: rawLanguage, mode: bodyMode,
      tags: rawTags, boost: rawBoost,
    });
    const room = { name: roomName };
    // The host's phone screen source (set up once) comes along to the new room.
    void followHostIntoRoom(host, roomName);

    // Issue a host token — premium gets video, non-premium gets audio only
    const token = await createLivekitToken(roomName, host, {
      canPublish: true,
      canPublishData: true,
      premium,
    });

    return reply.code(201).send({
      room: {
        name: room.name,
        title: metadata.title,
        host: metadata.host,
        description: metadata.description,
        backgroundImage: metadata.backgroundImage,
        createdAt: metadata.createdAt,
        origin: metadata.origin,
        visibility: metadata.visibility,
        language: metadata.language,
        boost: metadata.boost,
        mode: metadata.mode,
        post: metadata.post,
      },
      token,
      isPremium: premium,
    });
  });

  // Join a room as a listener (auth required — identity from session)
  fastify.post('/rooms/:name/join', {
    preHandler: [requireAuth, checkBan],
    schema: {
      params: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string' } },
      },
      body: { type: ['object', 'null'], properties: DELIVERY_PROP },
    },
  }, async (request, reply) => {
    const { name } = request.params as { name: string };
    const { delivery: wantsDelivery, hlsCapable = false } = (request.body ?? {}) as { delivery?: Delivery; hlsCapable?: boolean };
    const identity = request.username;
    const { premium } = await getUserStatus(identity);

    // Verify the room exists
    const rooms = await roomService.listRooms([name]);
    if (rooms.length === 0) {
      return reply.notFound('Room not found');
    }

    // Check if this user is the host — if so, give publish permissions
    let meta: Partial<RoomMetadata> = {};
    try { meta = JSON.parse(rooms[0].metadata || '{}'); } catch { /* ignore */ }
    // Headless (OBS) stream: the ingress is connected AS `meta.host`. Handing
    // the host a token with that same identity would make LiveKit kick the
    // ingress (DUPLICATE_IDENTITY) the moment they open their own watch page —
    // ending their stream. They watch under a distinct identity instead, as a
    // plain viewer: there is no studio to drive, OBS is the broadcaster.
    const headlessHost = !!meta.headless && meta.host === identity;
    // The approved collab guest keeps publish rights across a RECONNECT. The
    // host's promote sets permissions on the LIVE participant only, so a guest
    // whose phone dropped (airplane mode → page discarded → rejoin) would come
    // back with a fresh canPublish=false token and get bumped off camera, having
    // to ask again. `collabGuest` in room metadata persists the approval, so we
    // re-grant it here and CollabRequest puts them straight back on air.
    const approvedGuest = !!meta.collabGuest && meta.collabGuest === identity;
    // Studio host (or the on-air co-host) opening the stream on a SECOND device,
    // e.g. checking on a phone that the stream is live: the first device is
    // still connected and publishing, so this one only watches. They take the
    // stream over only once the first device has really left the room.
    const onAirElsewhere = !headlessHost && (meta.host === identity || approvedGuest)
      && await identityConnected(name, identity);
    const watchOnly = headlessHost || onAirElsewhere;
    const lkIdentity = watchOnly ? headlessViewerIdentity(identity) : identity;
    const isHost = meta.host === identity && !watchOnly;
    const isApprovedGuest = approvedGuest && !watchOnly;
    // Viewers of a big (or, on request, a poorly connected) stream get HLS;
    // the host and the on-air co-host always publish over WebRTC.
    const delivery: Delivery = isHost || isApprovedGuest
      ? 'webrtc'
      : await chooseDelivery(name, meta, lkIdentity, wantsDelivery, hlsCapable);

    const token = await createLivekitToken(name, lkIdentity, {
      canPublish: isHost || isApprovedGuest,
      canPublishData: true, // all participants can send data (hand raise, etc.)
      canSubscribe: delivery !== 'hls',
      premium,
      // Keep the chat name the plain account even under the ~watch identity.
      name: watchOnly ? identity : undefined,
    });

    return reply.send({
      token, roomName: name, identity: lkIdentity, isHost, isPremium: premium,
      // Lets a client say "you are live from another device" instead of
      // silently showing the host a viewer page.
      ...(onAirElsewhere ? { liveElsewhere: true } : {}),
      ...deliveryFields(name, meta, delivery, hlsCapable, request.log),
    });
  });

  // Guest token (NO auth). Anyone with the room URL can drop in to listen
  // and raise their hand to request speaking. Guests can be promoted to
  // speaker by the host, and banned (IP-scoped, per-room) if disruptive.
  fastify.post('/rooms/:name/listen', {
    config: {
      // Per client IP; generous because carrier NAT, offices and watch parties
      // put many real viewers behind one address.
      rateLimit: { max: 60, timeWindow: '5 minutes' },
    },
    schema: {
      params: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string' } },
      },
      body: {
        type: ['object', 'null'],
        properties: {
          displayName: { type: 'string', minLength: 2, maxLength: 32 },
          /** When true, issues an obs- identity: read-only, no data channel,
           *  invisible in participant lists. Used by the OBS browser source overlay. */
          silent: { type: 'boolean' },
          ...DELIVERY_PROP,
        },
      },
    },
  }, async (request, reply) => {
    const { name } = request.params as { name: string };
    const { displayName: rawDisplayName, silent = false, delivery: wantsDelivery, hlsCapable = false } =
      (request.body ?? {}) as { displayName?: string; silent?: boolean; delivery?: Delivery; hlsCapable?: boolean };
    const displayName = rawDisplayName?.trim() || undefined;

    const rooms = await roomService.listRooms([name]);
    if (rooms.length === 0) return reply.notFound('Room not found');

    let meta: Partial<RoomMetadata> = {};
    try { meta = JSON.parse(rooms[0].metadata || '{}'); } catch { /* ignore */ }

    // `hive-internal` is the explicit "Hive accounts only" tier the operator
    // chose deliberately — honor it for EVERY mode. (`unlisted` still permits
    // link-based guest access; that's the whole point of unlisted.) The softer
    // allowGuests=false default is still bypassed for standalone so private
    // test streams stay watchable end-to-end.
    if (meta.visibility === 'hive-internal') {
      return reply.forbidden('This room is Hive-only — please sign in with your Hive account to join');
    }
    if (meta.mode !== 'standalone' && meta.allowGuests === false) {
      return reply.forbidden('This room is Hive-only — please sign in with your Hive account to join');
    }

    // A signed-in viewer listens AS THEMSELVES.
    //
    // Viewers of a standalone stream aren't room participants, so the client
    // falls back from join() to listen() — and this endpoint used to hand out
    // a guest identity unconditionally. The result: a logged-in Hive user
    // appeared in chat as "Guest-xxxx" no matter what. Auth is OPTIONAL here
    // (anonymous listening must keep working), so the token is verified
    // leniently rather than via requireAuth.
    let authedUser: string | null = null;
    const authHeader = request.headers.authorization;
    if (!silent && authHeader?.startsWith('Bearer ')) {
      try {
        const session = await verifySessionToken(authHeader.slice(7));
        authedUser = session.sub;
      } catch { /* expired or bogus — carry on as a guest */ }
    }

    // OBS observers skip ban check and guest cap — they're invisible tooling,
    // not real participants, and are never addressable by the host's moderation UI.
    // Signed-in viewers skip them too: the cap counts guest-* identities and the
    // bans are guest IP bans (accounts have their own bans). Checking them before
    // the session was read held signed-in viewers to guest rules: a full guest
    // room refused them, and so did sharing an address with a banned guest.
    // Same duplicate-identity guard as /join. /listen never publishes, so the
    // host (whose identity the ingress or their studio holds) and the on-air
    // co-host always watch under the ~watch identity: their plain identity here
    // would kick the device that is actually broadcasting.
    const onAirIdentity = !!authedUser
      && (authedUser === meta.host || (!!meta.collabGuest && authedUser === meta.collabGuest));

    // WebRTC or HLS (see lib/hlsLive.ts). The OBS overlay and the on-air
    // people watching their own stream always stay on WebRTC.
    let delivery: Delivery = silent || onAirIdentity
      ? 'webrtc'
      : await chooseDelivery(name, meta, authedUser, wantsDelivery, hlsCapable);

    if (!silent && !authedUser) {
      if (isGuestBanned(name, request.ip)) {
        return reply.forbidden('You have been removed from this room');
      }

      // The cap protects the SFU, so it counts guests LiveKit sends media to.
      // HLS guests cost it nothing and never count. With HLS on, a full room
      // hands the next guest HLS instead of refusing them.
      if (delivery === 'webrtc') {
        try {
          const participants = await roomService.listParticipants(name);
          const guestCount = participants.filter((p) => p.identity.startsWith(GUEST_PREFIX)
            && isMediaViewer(p, meta)).length;
          if (guestCount >= MAX_GUESTS_PER_ROOM) {
            if (hlsCapable && hlsEnabled() && meta.mode === 'standalone' && !hlsUnavailable(name)) {
              delivery = 'hls';
            } else {
              return reply.code(409).send({
                message: `Guest listener limit reached (${MAX_GUESTS_PER_ROOM}). Try again later.`,
              });
            }
          }
        } catch (err) {
          request.log?.warn?.({ err }, 'guest listen: listParticipants failed, allowing through');
        }
      }
    }
    const viewerIdentity = authedUser && onAirIdentity
      ? headlessViewerIdentity(authedUser)
      : authedUser;
    const identity = silent
      ? generateObsIdentity()
      : (viewerIdentity ?? generateGuestIdentity());
    const token = await createLivekitToken(name, identity, {
      canPublish: false,
      canPublishData: !silent, // obs observers are purely read-only
      premium: false,
      ttl: silent ? '12h' : '6h',
      // A Hive account is shown under its account name, never a chosen one
      // (a signed-in viewer could otherwise appear as another account).
      name: authedUser ?? displayName ?? undefined,
      canSubscribe: delivery !== 'hls',
    });

    // Guest caps and IP bans apply to actual guests, not signed-in users.
    if (!silent && !authedUser) {
      recordGuestIp(name, identity, request.ip);
    }

    // Leaderboard: a real viewer joining a livestream (not the OBS overlay, not
    // the host/co-host). streamId = roomName. Best-effort, never blocks the join.
    if (!silent && meta.mode === 'standalone' && !onAirIdentity) {
      recordViewerJoin(name, typeof meta.host === 'string' ? meta.host.toLowerCase() : undefined);
    }

    return reply.send({
      token,
      roomName: name,
      identity,
      isHost: false,
      isGuest: !silent && !authedUser,
      isPremium: false,
      ...(silent ? {} : deliveryFields(name, meta, delivery, hlsCapable, request.log)),
    });
  });

  // Set the room's display/recording layout AND/OR the host's transient
  // view state (focused speaker, screen-share suppression). Stored in
  // room metadata so the egress template can read it via useRoomInfo —
  // that's the same path layoutMode already uses, and it's known to
  // propagate reliably across all clients including the headless
  // egress browser. Host only.
  fastify.patch('/rooms/:name/layout', {
    preHandler: [requireAuth, checkBan],
    schema: {
      params: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string' } },
      },
      body: {
        type: 'object',
        properties: {
          layout: { type: 'string', enum: ['speaker', 'grid', 'single'] },
          focusedIdentity: { type: ['string', 'null'] },
          suppressScreenAutoFocus: { type: 'boolean' },
          chatOpen: { type: 'boolean' },
        },
      },
    },
  }, async (request, reply) => {
    const { name } = request.params as { name: string };
    const body = (request.body ?? {}) as {
      layout?: 'speaker' | 'grid' | 'single';
      focusedIdentity?: string | null;
      suppressScreenAutoFocus?: boolean;
      chatOpen?: boolean;
    };

    // Under the per-room metadata lock: the studio calls this on every chat
    // toggle, and an unlocked read-modify-write here erased the broadcast
    // heartbeat's flag (and go-live stamps) written at the same moment.
    type LayoutMeta = Record<string, unknown> & {
      recordLayout?: string;
      focusedIdentity?: string | null;
      suppressScreenAutoFocus?: boolean;
      chatOpen?: boolean;
    };
    let forbidden = false;
    let next: LayoutMeta = {};
    try {
      await mutateRoomMetadata(name, (meta) => {
        if (meta.host !== request.username) { forbidden = true; return null; }
        next = { ...meta } as LayoutMeta;
        if (body.layout !== undefined) next.recordLayout = body.layout;
        if (body.focusedIdentity !== undefined) next.focusedIdentity = body.focusedIdentity;
        if (body.suppressScreenAutoFocus !== undefined) next.suppressScreenAutoFocus = body.suppressScreenAutoFocus;
        if (body.chatOpen !== undefined) next.chatOpen = body.chatOpen;
        return next;
      });
    } catch {
      return reply.notFound('Room not found');
    }
    if (forbidden) return reply.forbidden('Only the host can change the room layout');

    return reply.send({
      layout: next.recordLayout,
      focusedIdentity: next.focusedIdentity ?? null,
      suppressScreenAutoFocus: !!next.suppressScreenAutoFocus,
      chatOpen: next.chatOpen ?? true,
    });
  });

  // Update boost/superchat config for an existing room (host only).
  fastify.patch('/rooms/:name/boost', {
    preHandler: [requireAuth],
    // The OBS dock may change the boost settings, never where the money goes.
    config: { dock: true },
    schema: {
      params: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
      body: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean' },
          minBoostUsd: { type: 'number', minimum: 0 },
          creatorPayoutAccount: { type: 'string', maxLength: 16 },
          // Goal bar ("50 HBD for a new mic"); null removes it.
          goal: {
            type: ['object', 'null'],
            properties: {
              title: { type: 'string', maxLength: 200 },
              targetHbd: { type: 'number' },
              // Where viewers see the bar (GOAL_POSITIONS); default bottom.
              position: { type: 'string', maxLength: 20 },
            },
            required: ['targetHbd'],
          },
          // Amount tiers (colour + how long a boost stays pinned); false = off.
          tiers: { type: 'boolean' },
          alerts: {
            type: 'object',
            properties: {
              sound: { type: 'boolean' },
              tts: { type: 'boolean' },
              ttsMinHbd: { type: 'number' },
              readAloud: { type: 'boolean' },
            },
          },
          // Preset amounts in the viewer's boost dialog; [] = the defaults.
          presets: { type: 'array', maxItems: 20, items: { type: 'number' } },
        },
      },
    },
  }, async (request, reply) => {
    const { name } = request.params as { name: string };
    const body = request.body as {
      enabled?: boolean;
      minBoostUsd?: number;
      creatorPayoutAccount?: string;
    } & BoostExtrasInput;

    // Ranges and normalising for the goal / tiers / alerts / presets, checked
    // before taking the lock so a bad value never half-applies.
    const extras = parseBoostExtras(body);
    if (!extras.ok) return reply.badRequest(extras.error);

    // Under the per-room metadata lock: hosts change Boosts MID-STREAM now, and
    // an unlocked read-modify-write here raced the studio's broadcast heartbeat
    // and go-live stamps (whichever wrote last erased the others).
    let forbidden = false;
    let payoutLocked = false;
    let boost: Record<string, unknown> | undefined;
    try {
      await mutateRoomMetadata(name, (meta) => {
        if (meta.host !== request.username) { forbidden = true; return null; }
        const existing = (meta.boost && typeof meta.boost === 'object' && !Array.isArray(meta.boost))
          ? meta.boost as Record<string, unknown>
          : {};
        if (request.dockSession && body.creatorPayoutAccount !== undefined
          && (body.creatorPayoutAccount || undefined) !== (existing.creatorPayoutAccount || undefined)) {
          payoutLocked = true;
          return null;
        }
        boost = extras.apply({
          ...existing,
          ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
          ...(body.minBoostUsd !== undefined ? { minBoostUsd: body.minBoostUsd } : {}),
          ...(body.creatorPayoutAccount !== undefined ? { creatorPayoutAccount: body.creatorPayoutAccount || undefined } : {}),
        });
        const next: Record<string, unknown> = { ...meta, boost };
        // A changed goal re-checks "reached" against this stream's progress:
        // raising it past the progress lets reaching it celebrate again.
        if (body.goal !== undefined && meta.boostStats !== undefined) {
          next.boostStats = restampGoal(readStats(meta), readGoal(next));
        }
        return next;
      });
    } catch {
      return reply.notFound('Room not found');
    }
    if (forbidden) return reply.forbidden('Only the host can update boost settings');
    if (payoutLocked) return reply.forbidden('The payout account can only be changed in the studio');
    return reply.send({ boost });
  });

  // This stream's boost goal, totals and top supporters, for surfaces that are
  // not in the LiveKit room (the room metadata carries the same live). Public:
  // every boost is a public Hive transfer already.
  fastify.get('/rooms/:name/boost/summary', {
    schema: { params: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } },
  }, async (request, reply) => {
    const { name } = request.params as { name: string };
    const rooms = await roomService.listRooms([name]);
    if (rooms.length === 0) return reply.notFound('Room not found');
    let meta: Record<string, unknown> = {};
    try { meta = JSON.parse(rooms[0].metadata || '{}') as Record<string, unknown>; } catch { /* empty */ }
    return reply.send(boostSummary(meta));
  });

  // Update the feed-post details (title/thumbnail/description/tags) for a
  // standalone stream — composed in the studio's post editor. Host only.
  // Merges into metadata.post so partial updates are fine.
  fastify.patch('/rooms/:name/post', {
    preHandler: [requireAuth],
    schema: {
      params: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
      body: {
        type: 'object',
        properties: {
          title: { type: 'string', maxLength: 160 },
          thumbnail: { type: 'string', maxLength: 512 },
          description: { type: 'string', maxLength: 5000 },
          tags: { type: 'array', maxItems: 10, items: { type: 'string', maxLength: 40 } },
        },
      },
    },
  }, async (request, reply) => {
    const { name } = request.params as { name: string };
    const body = request.body as { title?: string; thumbnail?: string; description?: string; tags?: string[] };

    const rooms = await roomService.listRooms([name]);
    if (rooms.length === 0) return reply.notFound('Room not found');

    let meta: Record<string, unknown> = {};
    try { meta = JSON.parse(rooms[0].metadata || '{}'); } catch { /* ignore */ }

    if (meta.host !== request.username) {
      return reply.forbidden('Only the host can update the stream post');
    }

    const existing = (meta.post && typeof meta.post === 'object' && !Array.isArray(meta.post))
      ? meta.post as Record<string, unknown>
      : {};

    const post = {
      ...existing,
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.thumbnail !== undefined ? { thumbnail: body.thumbnail } : {}),
      ...(body.description !== undefined ? { description: body.description } : {}),
      ...(body.tags !== undefined ? { tags: body.tags.slice(0, 10) } : {}),
    };

    // Same lock as /live and /broadcast: the studio autosaves the post at the
    // exact moment the host goes live.
    await mutateRoomMetadata(name, (current) => ({ ...current, post }));
    return reply.send({ post });
  });

  // Toggle the "broadcasting" flag for a standalone stream (host only).
  // The studio sets true on Start/Resume and false on Pause — this is what
  // makes a stream appear in / disappear from the live feeds.
  // --- OBS ingest (WHIP) --------------------------------------------------
  // Creates a WHIP ingress so the host can publish from OBS 30+ straight into
  // their room as a participant. WHIP (not RTMP) on purpose: with transcoding
  // bypassed the encoded tracks are forwarded as-is, so the cost is close to a
  // normal publisher instead of a decode/re-encode per stream.
  //
  // The ingress participant identity is prefixed `obs-` so every existing
  // viewer-count filter already treats it as tooling rather than an audience
  // member.
  fastify.post('/rooms/:name/ingress', {
    preHandler: [requireAuth],
    schema: {
      params: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
      body: {
        type: 'object',
        properties: {
          transcode: { type: 'boolean' },
          /** 'phone' = the studio's "Phone or tablet screen" source (a
           *  screen-broadcast app such as Larix Screencaster). Free for every
           *  host; 'obs' (default) stays a Pro feature. */
          source: { type: 'string', enum: ['obs', 'phone'] },
        },
      },
    },
  }, async (request, reply) => {
    const { name } = request.params as { name: string };
    const source = (request.body as { source?: 'obs' | 'phone' } | undefined)?.source ?? 'obs';
    // Passthrough forwards OBS's encoded H.264 untouched, which is cheap —
    // but plenty of Firefox builds (any Linux one without the OpenH264
    // plugin) offer only VP8/VP9/AV1, and the SFU then can't bind the track
    // at all: "codec is not supported by remote". No packets are sent, so the
    // host sees a permanently black source. Those hosts ask for transcoding,
    // which must re-encode to VP8 — transcoding to H.264 would hit exactly
    // the same wall.
    // Defaults ON: an H.264 passthrough ingress is invisible to any browser
    // without H.264 receive support, and that can't be detected reliably
    // client-side. Callers must opt IN to passthrough.
    const transcode = (request.body as { transcode?: boolean } | undefined)?.transcode !== false;

    const rooms = await roomService.listRooms([name]);
    if (rooms.length === 0) return reply.notFound('Room not found');
    let meta: Partial<RoomMetadata> = {};
    try { meta = JSON.parse(rooms[0].metadata || '{}'); } catch { /* ignore */ }
    if (meta.host !== request.username) return reply.forbidden('Only the host can set up OBS ingest');
    // OBS is a Pro feature (lib/streamQuota.ts). The phone/tablet screen source
    // is free (owner 2026-11-15). It is the same WHIP ingress, so this is a
    // product line, not a technical one: the endpoint can't tell which app
    // connects to it. GPU relay test accounts (GPU_RELAY_USERS, while the
    // relay is on) may use OBS without Pro, as on the template path.
    const premium = source === 'phone' ? false : (await getUserStatus(request.username!)).premium;
    if (source !== 'phone' && !premium && !isRelayTestUser(request.username!)) {
      return reply.code(403).send(obsProRequiredBody());
    }

    const identity = `obs-ingress-${name}`;

    if (source === 'phone') {
      try {
        // One outside feed per room: an OBS ingress here gives way.
        const here = (await ingressClient.listIngress({ roomName: name }))
          .filter((i) => i.participantIdentity === identity && !isPhoneIngress(i));
        await Promise.all(here.map((i) => ingressClient.deleteIngress(i.ingressId).catch(() => undefined)));
        if (here.length) await closeStudioRelay(name);
        let phone = await findPhoneIngress(request.username!);
        if (phone && phone.roomName !== name && sendingElsewhere(phone)) {
          return reply.code(409).send({ message: 'Your phone is sending into another of your streams. Stop it in the app, then try again.' });
        }
        // Moved in, or (already here) switched to forwarding if it still re-encodes.
        if (phone && (phone.roomName !== name || phone.enableTranscoding !== false)) {
          phone = await movePhoneIngress(phone, name);
        }
        const info = phone ?? await ingressClient.createIngress(IngressInput.WHIP_INPUT, {
          name: phoneIngressName(request.username!),
          roomName: name,
          participantIdentity: identity,
          participantName: 'Phone',
          ...phonePassthrough(),
        });
        return reply.send({
          ingressId: info.ingressId,
          // The same address and key for every stream of this host.
          whipUrl: `${config.INGRESS_WHIP_URL}/${info.streamKey}`,
          streamKey: info.streamKey,
          participantIdentity: identity,
        });
      } catch (err) {
        request.log.error({ err }, 'phone ingress failed');
        return reply.code(503).send({ message: 'Could not set up the phone source' });
      }
    }

    try {
      // Reuse an existing ingress for this room so repeated clicks don't pile
      // up stale endpoints (and the host keeps the same key).
      // The mode is baked into the name so a reused ingress in the wrong mode
      // is detected and rebuilt — neither transcoding nor the output codec
      // can be changed on a live one.
      const desiredName = transcode ? `obs-${name}-vp8` : `obs-${name}`;

      const here = (await ingressClient.listIngress({ roomName: name }))
        .filter((i) => i.participantIdentity === identity);
      // One outside feed per room: the host's phone gives way (parked, so its
      // address keeps working for the next stream).
      await Promise.all(here.filter(isPhoneIngress).map((i) => movePhoneIngress(
        i, phoneParkingRoom(request.username!), `phone-parked-${request.username}`,
      ).catch(() => undefined)));
      let existing = here.find((i) => !isPhoneIngress(i));

      if (existing && existing.name !== desiredName) {
        try { await ingressClient.deleteIngress(existing.ingressId); } catch { /* already gone */ }
        existing = undefined;
        await closeStudioRelay(name);
      }

      const info = existing ?? await ingressClient.createIngress(
        IngressInput.WHIP_INPUT,
        {
          name: desiredName,
          roomName: name,
          participantIdentity: identity,
          participantName: 'OBS',
          // Passthrough is what keeps WHIP cheap — used whenever the host's
          // browser can receive H.264 as-is.
          enableTranscoding: transcode,
          // Every built-in preset is H.264, so VP8 needs explicit options.
          // One layer, not simulcast: the studio composites this into its own
          // canvas and re-encodes, so extra ingress layers would be waste.
          ...(transcode ? { video: vp8VideoOptions() } : {}),
        },
      );

      return reply.send({
        ingressId: info.ingressId,
        // OBS: paste this whole URL into the WHIP output. The stream key is
        // the last path segment, so no bearer token is needed. With the GPU
        // relay on for this host it is our address (lib/studioObsRelay.ts),
        // which hands OBS to the host's GPU box when it is ready.
        whipUrl: studioObsWhipUrl(request.username!, premium, name, info.streamKey)
          ?? `${config.INGRESS_WHIP_URL}/${info.streamKey}`,
        streamKey: info.streamKey,
        participantIdentity: identity,
      });
    } catch (err) {
      request.log.error({ err }, 'ingress create failed');
      return reply.code(503).send({ message: 'Could not set up OBS ingest' });
    }
  });

  fastify.delete('/rooms/:name/ingress', {
    preHandler: [requireAuth],
    schema: {
      params: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
    },
  }, async (request, reply) => {
    const { name } = request.params as { name: string };

    const rooms = await roomService.listRooms([name]);
    if (rooms.length === 0) return reply.notFound('Room not found');
    let meta: Partial<RoomMetadata> = {};
    try { meta = JSON.parse(rooms[0].metadata || '{}'); } catch { /* ignore */ }
    if (meta.host !== request.username) return reply.forbidden('Only the host can remove OBS ingest');

    try {
      await closeStudioRelay(name);
      const list = await ingressClient.listIngress({ roomName: name });
      // OBS's per-room ingress is deleted; the host's phone ingress is parked,
      // so its address keeps working for the next stream.
      await Promise.all(
        list
          .filter((i) => i.participantIdentity === `obs-ingress-${name}`)
          .map((i) => (isPhoneIngress(i)
            ? movePhoneIngress(i, phoneParkingRoom(meta.host!), `phone-parked-${meta.host}`)
            : ingressClient.deleteIngress(i.ingressId))),
      );
      return reply.send({ ok: true });
    } catch (err) {
      request.log.error({ err }, 'ingress delete failed');
      return reply.code(503).send({ message: 'Could not remove OBS ingest' });
    }
  });

  // Stamp the moment the host actually goes live, and record whether they
  // asked for the broadcast to be published as a VOD.
  //
  // Both answer questions the watch page can't answer for itself. The stamp
  // anchors live-chat timecodes to the recording's timeline — `createdAt` is
  // when the room was OPENED, which can be long before the host hits Start, and
  // the Hive announcement's own timestamp drifts by however long the broadcast
  // took to land. The VOD flag lets the watch page say "the recording is
  // processing" the instant the host leaves, instead of waiting for the encoder
  // to create a row (or promising a video that was never going to exist).
  //
  // Stamped by the SERVER, not the client: viewers subtract this from their own
  // clock, so a streamer with a skewed clock would shift every timecode.
  fastify.patch('/rooms/:name/live', {
    preHandler: [requireAuth],
    schema: {
      params: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
      body: {
        type: 'object',
        properties: { willPublishVod: { type: 'boolean' }, portrait: { type: 'boolean' } },
      },
    },
  }, async (request, reply) => {
    const { name } = request.params as { name: string };
    const { willPublishVod, portrait } = (request.body ?? {}) as {
      willPublishVod?: boolean; portrait?: boolean;
    };

    // Serialised: Start fires this alongside /post and /broadcast, and three
    // concurrent read-modify-writes on one metadata blob lose each other's
    // fields. This one losing meant no liveAt to anchor chat timecodes to.
    let liveAt = '';
    let forbidden = false;
    let notFound = false;
    let headless = false;
    try {
      await mutateRoomMetadata(name, (meta) => {
        if (meta.host !== request.username) { forbidden = true; return null; }
        // An OBS-driven stream's live state is owned by the server (it follows
        // the ingress); a studio tab must not fight it.
        if (meta.headless) { headless = true; return null; }
        // First go-live wins — a pause/resume must not restart the clock, or
        // every timecode after the break is measured from the wrong origin.
        liveAt = (typeof meta.liveAt === 'string' && meta.liveAt) || new Date().toISOString();
        return {
          ...meta, liveAt, willPublishVod: !!willPublishVod,
          // Which way up the broadcast is. The recorder sizes its output from
          // this — a phone recorded at 1280x720 gets black pillars baked in.
          ...(portrait === undefined ? {} : { portrait }),
        };
      });
    } catch { notFound = true; }
    if (notFound) return reply.notFound('Room not found');
    if (forbidden) return reply.forbidden('Only the host can start the stream');
    if (headless) return reply.conflict('This stream is driven by OBS');

    // The daily limit again, for a room opened before the host's earlier stream
    // went live (two rooms created up front). The room is closed rather than just
    // refused: the studio goes live without waiting on this answer, so a refusal
    // alone would not stop the broadcast. The ordinary path never gets here,
    // because POST /rooms already said no.
    const { premium: hostPremium } = await getUserStatus(request.username);
    if (!hostPremium) {
      const next = await nextFreeStreamAt(request.username, name);
      if (next) {
        await dropStudioIngress(name);
        await closeStreamRoom(name).catch(() => { /* already gone */ });
        return reply.code(429).send(dailyLimitBody(next));
      }
    }
    await recordGoLive(request.username, name);
    return reply.send({ liveAt, willPublishVod: !!willPublishVod, portrait: !!portrait });
  });

  fastify.patch('/rooms/:name/broadcast', {
    preHandler: [requireAuth],
    schema: {
      params: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
      body: { type: 'object', required: ['broadcasting'], properties: { broadcasting: { type: 'boolean' } } },
    },
  }, async (request, reply) => {
    const { name } = request.params as { name: string };
    const { broadcasting } = request.body as { broadcasting: boolean };

    let forbidden = false;
    let notFound = false;
    let headless = false;
    try {
      await mutateRoomMetadata(name, (meta) => {
        if (meta.host !== request.username) { forbidden = true; return null; }
        // Server-owned for OBS streams (see /live).
        if (meta.headless) { headless = true; return null; }
        return { ...meta, broadcasting };
      });
    } catch { notFound = true; }
    if (notFound) return reply.notFound('Room not found');
    if (forbidden) return reply.forbidden('Only the host can change broadcast state');
    if (headless) return reply.conflict('This stream is driven by OBS');
    return reply.send({ broadcasting });
  });

  // Transfer host role to another participant (host only). Updates the
  // room metadata so subsequent host-only checks (verifyHost in
  // participants.ts, etc.) accept the new host. Also promotes the new
  // host to canPublish=true so they're not stuck as a listener.
  fastify.post('/rooms/:name/host', {
    preHandler: [requireAuth, checkBan],
    schema: {
      params: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string' } },
      },
      body: {
        type: 'object',
        required: ['newHost'],
        properties: { newHost: { type: 'string' } },
      },
    },
  }, async (request, reply) => {
    const { name } = request.params as { name: string };
    const { newHost } = request.body as { newHost: string };

    const rooms = await roomService.listRooms([name]);
    if (rooms.length === 0) return reply.notFound('Room not found');

    let meta: Partial<RoomMetadata> = {};
    try { meta = JSON.parse(rooms[0].metadata || '{}'); } catch { /* ignore */ }

    if (meta.host !== request.username) {
      return reply.forbidden('Only the host can transfer the room');
    }

    // A standalone stream is its creator's one-man broadcast — handing it
    // over would grant publish rights to a viewer. Not a thing.
    if (meta.mode === 'standalone') {
      return reply.forbidden('Standalone stream rooms cannot be handed over');
    }

    // Make sure the new host is actually in the room.
    const participants = await roomService.listParticipants(name);
    const target = participants.find((p) => p.identity === newHost);
    if (!target) return reply.notFound('That participant is not in the room');

    // Locked like every other metadata write; re-checks the host inside the lock.
    let stillHost = true;
    await mutateRoomMetadata(name, (m) => {
      if (m.host !== request.username) { stillHost = false; return null; }
      return { ...m, host: newHost };
    });
    if (!stillHost) return reply.forbidden('Only the host can transfer the room');
    await roomService.updateParticipant(name, newHost, undefined, {
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    });

    return reply.send({ host: newHost });
  });

  // Delete/close a room (auth required — host only)
  fastify.delete('/rooms/:name', {
    preHandler: [requireAuth, checkBan],
    schema: {
      params: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string' } },
      },
    },
  }, async (request, reply) => {
    const { name } = request.params as { name: string };

    // Verify caller is the host
    const rooms = await roomService.listRooms([name]);
    if (rooms.length === 0) {
      return reply.notFound('Room not found');
    }

    let meta: Partial<RoomMetadata> = {};
    try { meta = JSON.parse(rooms[0].metadata || '{}'); } catch { /* ignore */ }

    if (meta.host !== request.username) {
      return reply.forbidden('Only the host can close the room');
    }

    // A headless (OBS) stream also owns an ingress, recordings and a WHIP
    // session — end all of it, not just the room, or the ingress would sit
    // there waiting for a publisher that has nowhere to go.
    if (meta.headless) {
      await endHeadlessStreamForRoom(name, 'host_closed');
      return reply.code(204).send();
    }

    await dropStudioIngress(name);
    await closeStreamRoom(name);
    return reply.code(204).send();
  });
};
