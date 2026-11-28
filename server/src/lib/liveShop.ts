import { addBacklogMessage, type BacklogMessage, type BacklogSystem } from './chatBacklog.js';
import { readRoomMeta, sendRoomData, type LiveRoomMeta } from './liveRoom.js';
import { mutateRoomMetadata } from './roomMeta.js';
import { pointsCall } from './pointsClient.js';

/**
 * The points shop's live-stream items (highlight, read-aloud, suggested poll,
 * channel reward, bounty, extra stream minutes) are sold by the checker (its
 * services/points/shopLive.js): it owns the orders, the points, the channel
 * rewards, the bounties and the bought minutes. What happens IN the room is
 * this server's, and the checker asks for it:
 *
 *   GET  /points-live/rooms/:name   is the room live, who hosts it, may it
 *                                   take read-aloud messages (liveRoomInfo)
 *   POST /points-live/effect        the room effects of an order (runEffects)
 *
 * The host's side (the suggested polls, the reward queue, the bounties) is
 * read and decided on the checker too; routes/liveShop.ts checks that the
 * caller hosts the room and calls these helpers.
 */

// ── what the checker asks ────────────────────────────────────────────────

/** The host turned read-aloud messages off (meta.boost.alerts.readAloud === false). */
const readAloudOff = (meta: LiveRoomMeta) =>
  ((meta as { boost?: { alerts?: { readAloud?: unknown } } }).boost?.alerts?.readAloud === false);

/** A live room for the shop: its host, and false when it takes no read-aloud messages. Null: not live. */
export async function liveRoomInfo(name: string): Promise<{ host: string; readAloud?: false } | null> {
  let meta: LiveRoomMeta | null;
  try { meta = await readRoomMeta(name); } catch { meta = null; }
  const host = typeof meta?.host === 'string' ? meta.host.toLowerCase() : '';
  if (!meta || !host) return null;
  return { host, ...(readAloudOff(meta) ? { readAloud: false as const } : {}) };
}

export type EffectAction =
  | { do: 'line'; room: string; line: Omit<BacklogMessage, 'timestamp'> & { system: BacklogSystem } }
  | { do: 'send'; room: string; topic: string; data: unknown; required?: boolean }
  | { do: 'pin'; room: string; pin: Record<string, unknown> }
  | { do: 'extra'; user: string; extraMs: number };

const ROOM_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const TOPICS = new Set(['chat', 'boost', 'poll', 'rewards', 'bounty']);

/** One action as sent by the checker, checked; null when it is not one we run. */
export function parseAction(raw: unknown): EffectAction | null {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  const room = typeof a.room === 'string' && ROOM_RE.test(a.room) ? a.room : null;
  if (a.do === 'line' && room && a.line && typeof a.line === 'object') {
    const l = a.line as Record<string, unknown>;
    const sys = l.system as Record<string, unknown> | undefined;
    if (typeof l.id !== 'string' || typeof l.text !== 'string' || !sys || typeof sys.kind !== 'string' || typeof sys.from !== 'string') return null;
    return { do: 'line', room, line: l as unknown as Extract<EffectAction, { do: 'line' }>['line'] };
  }
  if (a.do === 'send' && room && typeof a.topic === 'string' && TOPICS.has(a.topic)) {
    return { do: 'send', room, topic: a.topic, data: a.data ?? null, ...(a.required === true ? { required: true } : {}) };
  }
  if (a.do === 'pin' && room && a.pin && typeof a.pin === 'object') return { do: 'pin', room, pin: a.pin as Record<string, unknown> };
  if (a.do === 'extra' && typeof a.user === 'string' && Number.isFinite(a.extraMs) && Number(a.extraMs) >= 0) {
    return { do: 'extra', user: a.user.toLowerCase(), extraMs: Number(a.extraMs) };
  }
  return null;
}

/** A line in the room's chat written by the server, in the backlog too. */
async function systemLine(room: string, line: Extract<EffectAction, { do: 'line' }>['line']): Promise<boolean> {
  const full = { ...line, timestamp: Date.now() };
  addBacklogMessage(room, full);
  return sendRoomData(room, 'chat', { type: 'system', ...full });
}

/**
 * Run the actions in order. False when a `required` send did not reach the
 * room (the checker refunds that order); the other failures are skipped.
 */
export async function runEffects(actions: EffectAction[]): Promise<boolean> {
  for (const a of actions) {
    try {
      if (a.do === 'line') await systemLine(a.room, a.line);
      else if (a.do === 'send') {
        const ok = await sendRoomData(a.room, a.topic, a.data);
        if (!ok && a.required) return false;
      } else if (a.do === 'pin') {
        // Pinned on top of the chat (the client hides it after `until`).
        await mutateRoomMetadata(a.room, (m) => ({ ...m, pinnedChat: a.pin }));
      } else if (a.do === 'extra') {
        extraCache.delete(a.user);
        for (const fn of extraListeners) await Promise.resolve(fn(a.user, a.extraMs)).catch(() => undefined);
      }
    } catch {
      if (a.do === 'send' && a.required) return false;
    }
  }
  return true;
}

// ── extra stream minutes ─────────────────────────────────────────────────

type ExtraListener = (user: string, extraMs: number) => void | Promise<void>;
const extraListeners: ExtraListener[] = [];
/** lib/headlessStreams.ts: a stream that is live now gets bought minutes at once. */
export function onStreamExtra(fn: ExtraListener): void { extraListeners.push(fn); }

const extraCache = new Map<string, { at: number; ms: number }>();
const EXTRA_CACHE_MS = 30_000;

/** Minutes past the free cap `user` bought for today's streams (the checker's
 *  /points/internal/stream-extra). 0 when it cannot say: the free cap still holds. */
export async function streamExtraMs(user: string, now = Date.now()): Promise<number> {
  const u = user.toLowerCase();
  const hit = extraCache.get(u);
  if (hit && now - hit.at < EXTRA_CACHE_MS) return hit.ms;
  try {
    const res = await pointsCall(`/points/internal/stream-extra?user=${encodeURIComponent(u)}`);
    const ms = res.status === 200 ? Number((res.body as { extraMs?: unknown } | null)?.extraMs) : NaN;
    const value = Number.isFinite(ms) && ms > 0 ? ms : 0;
    if (extraCache.size > 5000) extraCache.clear();
    extraCache.set(u, { at: now, ms: value });
    return value;
  } catch { return 0; }
}

// ── the host's side, on the checker ──────────────────────────────────────

export class LiveShopError extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message); }
}

async function internal<T>(path: string, body?: unknown): Promise<T> {
  let res;
  try {
    res = await pointsCall(path, body === undefined ? {} : { body });
  } catch {
    throw new LiveShopError(503, 'The points shop is not reachable right now. Try again in a minute.', 'unavailable');
  }
  const b = (res.body ?? {}) as Record<string, unknown>;
  if (res.status >= 300) {
    throw new LiveShopError(res.status, typeof b.message === 'string' ? b.message : 'That did not work.', typeof b.code === 'string' ? b.code : undefined);
  }
  return b as T;
}

export interface HeldOrder {
  id: string; user: string; item: string; price: number; status: string; createdAt: number;
  data: Record<string, unknown>;
}

export interface PollSuggestion { id: string; from: string; question: string; options: string[]; at: number }
export interface Redemption { id: string; from: string; rewardId: string; title: string; cost: number; input?: string; at: number }

const list = <T>(v: unknown): T[] => (Array.isArray(v) ? v as T[] : []);

/** The room's suggested polls waiting for the host. */
export async function pollSuggestions(room: string): Promise<PollSuggestion[]> {
  return list<PollSuggestion>((await internal<{ suggestions?: unknown }>(`/points/internal/shop/poll-suggestions?room=${encodeURIComponent(room)}`)).suggestions);
}

/** One order (to check a suggestion before the host runs it); null when there is none. */
export async function shopOrder(id: string): Promise<HeldOrder | null> {
  try {
    return (await internal<{ order?: HeldOrder }>(`/points/internal/shop/orders/${encodeURIComponent(id)}`)).order ?? null;
  } catch (err) {
    if (err instanceof LiveShopError && err.status === 404) return null;
    throw err;
  }
}

/** The host's queue: what viewers redeemed and the host has not handled. */
export async function rewardQueue(host: string): Promise<Redemption[]> {
  return list<Redemption>((await internal<{ queue?: unknown }>(`/points/internal/shop/rewards-queue?host=${encodeURIComponent(host.toLowerCase())}`)).queue);
}

/**
 * Finish a held order: done (the points stay spent) or refunded. `item`,
 * `room` and `host` are checked against the order on the checker. Null when
 * it is not a held order matching them (finished already).
 */
export async function resolveOrder(
  id: string,
  match: { item: 'suggestpoll' | 'reward'; room?: string; host?: string },
  how: { done: true; result?: unknown } | { refund: true; reason: string },
): Promise<HeldOrder | null> {
  try {
    const b = await internal<{ order?: HeldOrder }>('/points/internal/shop/resolve', {
      id, ...match, ...(match.host ? { host: match.host.toLowerCase() } : {}), ...how,
    });
    return b.order ?? null;
  } catch (err) {
    if (err instanceof LiveShopError && err.status === 404) return null;
    throw err;
  }
}

/** The room's open bounties. */
export async function roomBounties(room: string): Promise<unknown[]> {
  return list((await internal<{ bounties?: unknown }>(`/points/internal/shop/bounties?room=${encodeURIComponent(room)}`)).bounties);
}

/** The host closes a bounty: done pays every pledge to the host, declined gives them back. */
export async function closeBounty(room: string, host: string, id: string, done: boolean): Promise<unknown> {
  const b = await internal<{ bounty?: unknown }>(`/points/internal/shop/bounties/${encodeURIComponent(id)}/close`, { room, host: host.toLowerCase(), done });
  return b.bounty ?? null;
}

/** Held live orders of rooms that ended come back (the 10-minute sweep). */
export async function sweepShopRooms(activeRooms: Set<string>): Promise<void> {
  await internal('/points/internal/shop/rooms-ended', { activeRooms: [...activeRooms] });
}

/** Tests. */
export function resetLiveShop(): void { extraCache.clear(); }
