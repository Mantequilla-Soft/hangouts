import { config } from '../config.js';

/**
 * Channel memberships (the 3Speak checker is the source of truth, synced from
 * the Okinoko subs contract). This server only READS them, to give a channel's
 * members their perks in its live room:
 *
 *   look      the member's name colour, badge name and months as a member,
 *             on their chat lines (wins over a bought cosmetic colour there)
 *   chat      the host can make the chat members-only (lib routes/chat.ts)
 *   polls     a poll can be members-only (lib/polls.ts)
 *   emotes    the channel's sticker set is members-only when its creator
 *             turned member emotes on (lib/shopLive.ts)
 *   discount  the channel's points shop items cost shopDiscountPct less
 *   alert     a new member shows in the live room (pollMembershipEvents)
 *
 * Off (no member data at all, everything behaves as before) while
 * MEMBERSHIPS_API_URL is empty. Answers are cached a minute; a checker that
 * cannot be reached means "not a member" (members-only things stay closed).
 */

export interface MemberLook {
  color: string;
  badgeName: string;
  months: number;
}

export interface MemberCheck extends MemberLook {
  member: boolean;
  since: string | null;
  paidUntil: string | null;
}

export interface MembershipPerks {
  chatOnly: boolean;
  earlyAccess: boolean;
  polls: boolean;
  stories: boolean;
  emotes: boolean;
  newMemberAlert: boolean;
  wall: boolean;
}

export interface MembershipOffer {
  offerId: number;
  asset: string;
  intervals: Array<{ interval: string; price: number }>;
}

export interface ChannelMembershipSettings {
  channel: string;
  enabled: boolean;
  offers: MembershipOffer[];
  color: string;
  badgeName: string;
  perks: MembershipPerks;
  shopDiscountPct: number;
  /** The channel's paid playlists for sale. */
  paidPlaylists: PaidPlaylist[];
}

export interface PaidPlaylist {
  playlistId: string;
  channel: string;
  offerId: number;
  asset: string;
  price: number;
}

export interface MembershipEvent { channel: string; member: string; at: string }

const CACHE_MS = 60_000;
const CACHE_MAX = 20_000;
const TIMEOUT_MS = 6000;
/** The checker's limit for one /memberships/looks call. */
const LOOKS_MAX = 100;
const ACCOUNT_RE = /^[a-z][a-z0-9.-]{2,15}$/;
const COLOR_RE = /^#[0-9a-f]{6}$/i;

type Fetch = typeof fetch;
let fetchFn: Fetch = (input, init) => fetch(input, init);
/** Tests: answer the checker calls (null: the real fetch). */
export function setMembershipsFetch(fn: Fetch | null): void { fetchFn = fn ?? ((input, init) => fetch(input, init)); }

let enabledOverride: boolean | null = null;
/** Tests: force on or off (null: from config). */
export function setMembershipsEnabled(v: boolean | null): void { enabledOverride = v; }

const baseUrl = () => (config.MEMBERSHIPS_API_URL ?? '').trim().replace(/\/+$/, '');
export function membershipsEnabled(): boolean { return enabledOverride ?? !!baseUrl(); }

const acct = (v: unknown) => (typeof v === 'string' ? v.trim().replace(/^@/, '').replace(/~watch$/, '').toLowerCase() : '');

// ── cache ─────────────────────────────────────────────────────────────────

interface Cached<T> { at: number; value: T }
const looks = new Map<string, Cached<MemberLook | null>>();
const settingsCache = new Map<string, Cached<ChannelMembershipSettings | null>>();

function fresh<T>(m: Map<string, Cached<T>>, key: string, now: number): Cached<T> | undefined {
  const c = m.get(key);
  return c && now - c.at < CACHE_MS ? c : undefined;
}
function put<T>(m: Map<string, Cached<T>>, key: string, value: T, now: number): void {
  if (m.size >= CACHE_MAX) m.clear();
  m.set(key, { at: now, value });
}
const lookKey = (channel: string, user: string) => `${channel}|${user}`;

/** Forget what is cached about one member (they just joined), or everything. */
export function forgetMembership(channel?: string, user?: string): void {
  if (channel && user) { looks.delete(lookKey(acct(channel), acct(user))); return; }
  looks.clear();
  settingsCache.clear();
}

// ── checker calls ─────────────────────────────────────────────────────────

async function getJson(path: string): Promise<unknown> {
  const res = await fetchFn(`${baseUrl()}${path}`, {
    headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`memberships ${res.status}`);
  return res.json();
}

function parseLook(raw: unknown): MemberLook | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const months = Math.max(0, Math.floor(Number(r.months) || 0));
  return {
    color: typeof r.color === 'string' && COLOR_RE.test(r.color) ? r.color.toLowerCase() : '',
    badgeName: typeof r.badgeName === 'string' ? r.badgeName.replace(/\s+/g, ' ').trim().slice(0, 24) : '',
    months,
  };
}

const bool = (v: unknown) => v === true;

function parseSettings(channel: string, raw: unknown): ChannelMembershipSettings | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const p = (r.perks && typeof r.perks === 'object' ? r.perks : {}) as Record<string, unknown>;
  const offers = (Array.isArray(r.offers) ? r.offers : []).flatMap((o): MembershipOffer[] => {
    if (!o || typeof o !== 'object') return [];
    const x = o as Record<string, unknown>;
    const offerId = Number(x.offerId);
    if (!Number.isInteger(offerId) || offerId < 0 || typeof x.asset !== 'string') return [];
    const intervals = (Array.isArray(x.intervals) ? x.intervals : []).flatMap((i) => {
      const iv = i as Record<string, unknown> | null;
      const price = Number(iv?.price);
      return iv && typeof iv.interval === 'string' && Number.isFinite(price) && price > 0 ? [{ interval: iv.interval, price }] : [];
    });
    return [{ offerId, asset: x.asset, intervals }];
  });
  const pct = Math.floor(Number(r.shopDiscountPct) || 0);
  const paidPlaylists = (Array.isArray(r.paidPlaylists) ? r.paidPlaylists : []).flatMap((x): PaidPlaylist[] => {
    const pl = x as Record<string, unknown> | null;
    const price = Number(pl?.price);
    const offerId = Number(pl?.offerId);
    return pl && typeof pl.playlistId === 'string' && pl.playlistId && Number.isInteger(offerId) && offerId >= 0
      && Number.isFinite(price) && price > 0 && typeof pl.asset === 'string'
      ? [{ playlistId: pl.playlistId, channel, offerId, asset: pl.asset, price }] : [];
  });
  return {
    channel,
    enabled: bool(r.enabled),
    offers,
    color: typeof r.color === 'string' && COLOR_RE.test(r.color) ? r.color.toLowerCase() : '',
    badgeName: typeof r.badgeName === 'string' ? r.badgeName.trim().slice(0, 24) : '',
    perks: {
      chatOnly: bool(p.chatOnly), earlyAccess: bool(p.earlyAccess), polls: bool(p.polls), stories: bool(p.stories),
      emotes: bool(p.emotes), newMemberAlert: bool(p.newMemberAlert), wall: bool(p.wall),
    },
    shopDiscountPct: Math.max(0, Math.min(50, pct)),
    paidPlaylists,
  };
}

/** The channel's membership settings (null: none, off, or unknown). */
export async function channelSettings(channel: string, now = Date.now()): Promise<ChannelMembershipSettings | null> {
  const c = acct(channel);
  if (!membershipsEnabled() || !ACCOUNT_RE.test(c)) return null;
  const hit = fresh(settingsCache, c, now);
  if (hit) return hit.value;
  let value: ChannelMembershipSettings | null;
  try { value = parseSettings(c, await getJson(`/memberships/${encodeURIComponent(c)}`)); } catch { return null; }
  put(settingsCache, c, value, now);
  return value;
}

/** Active settings only: enabled by the creator. */
export async function activeSettings(channel: string, now = Date.now()): Promise<ChannelMembershipSettings | null> {
  const s = await channelSettings(channel, now);
  return s?.enabled ? s : null;
}

/**
 * The looks of those of `users` who are members of `channel` (others are
 * missing from the map). One checker call per 100 accounts not cached.
 */
export async function memberLooks(channel: string, users: string[], now = Date.now()): Promise<Map<string, MemberLook>> {
  const out = new Map<string, MemberLook>();
  const c = acct(channel);
  if (!membershipsEnabled() || !ACCOUNT_RE.test(c)) return out;
  const wanted = [...new Set(users.map(acct))].filter((u) => ACCOUNT_RE.test(u) && u !== c);
  const ask: string[] = [];
  for (const u of wanted) {
    const hit = fresh(looks, lookKey(c, u), now);
    if (!hit) ask.push(u);
    else if (hit.value) out.set(u, hit.value);
  }
  for (let i = 0; i < ask.length; i += LOOKS_MAX) {
    const chunk = ask.slice(i, i + LOOKS_MAX);
    let body: unknown;
    try {
      body = await getJson(`/memberships/looks?channel=${encodeURIComponent(c)}&users=${chunk.map(encodeURIComponent).join(',')}`);
    } catch { continue; /* unknown: not a member now, asked again next time */ }
    const found = ((body as { users?: Record<string, unknown> } | null)?.users ?? {}) as Record<string, unknown>;
    for (const u of chunk) {
      const look = parseLook(found[u]);
      put(looks, lookKey(c, u), look, now);
      if (look) out.set(u, look);
    }
  }
  return out;
}

/** One account's look in `channel`, or null when not a member. */
export async function memberLook(channel: string, user: string, now = Date.now()): Promise<MemberLook | null> {
  return (await memberLooks(channel, [user], now)).get(acct(user)) ?? null;
}

/**
 * The checker's full answer for one account, never cached: used before
 * taking points for something only members may buy (a paid playlist).
 */
export async function membershipCheck(channel: string, user: string): Promise<MemberCheck | null> {
  const c = acct(channel);
  const u = acct(user);
  if (!membershipsEnabled() || !ACCOUNT_RE.test(c) || !ACCOUNT_RE.test(u)) return null;
  const body = await getJson(`/memberships/check?channel=${encodeURIComponent(c)}&user=${encodeURIComponent(u)}`) as Record<string, unknown> | null;
  if (!body) return null;
  const look = parseLook(body) ?? { color: '', badgeName: '', months: 0 };
  const member = body.member === true;
  put(looks, lookKey(c, u), member ? look : null, Date.now());
  return {
    ...look, member,
    since: typeof body.since === 'string' ? body.since : null,
    paidUntil: typeof body.paidUntil === 'string' ? body.paidUntil : null,
  };
}

/** True when `user` is a member of `channel` (cached a minute). */
export async function isMember(channel: string, user: string | null | undefined, now = Date.now()): Promise<boolean> {
  if (!user) return false;
  return !!(await memberLook(channel, user, now));
}

/** How much less `user` pays for `channel`'s shop items (0 for non-members). */
export async function memberDiscountPct(channel: string, user: string, now = Date.now()): Promise<number> {
  const c = acct(channel);
  const u = acct(user);
  if (!c || !u || c === u) return 0;
  const s = await activeSettings(c, now);
  if (!s || s.shopDiscountPct <= 0) return 0;
  return (await isMember(c, u, now)) ? s.shopDiscountPct : 0;
}

/** The member price: `pct` off, rounded down, never below 1. */
export function discounted(price: number, pct: number): number {
  const p = Math.floor(price);
  if (!(pct > 0)) return p;
  return Math.max(1, Math.floor((p * (100 - Math.min(50, pct))) / 100));
}

/** True when `channel`'s sticker set is for its members only (member emotes on). */
export async function emotesMembersOnly(channel: string, now = Date.now()): Promise<boolean> {
  return !!(await activeSettings(channel, now))?.perks.emotes;
}

/**
 * A paid playlist of `channel` that is for sale (the checker lists them with
 * the channel's settings, `paidPlaylists`). Uncached: read before paying.
 */
export async function paidPlaylist(channel: string, playlistId: string): Promise<PaidPlaylist | null> {
  const c = acct(channel);
  const id = String(playlistId ?? '').trim();
  if (!membershipsEnabled() || !ACCOUNT_RE.test(c) || !id) return null;
  const s = parseSettings(c, await getJson(`/memberships/${encodeURIComponent(c)}`));
  if (s) put(settingsCache, c, s, Date.now());
  return s?.paidPlaylists.find((p) => p.playlistId === id) ?? null;
}

/** A members-only post its author sells once (spec section 6). */
export interface PaidPost { author: string; permlink: string; videoId: string; offerId: number; asset: string; price: number }

/**
 * The one-time price of a post (GET /memberships/posts/:author/:permlink):
 * null when it is not for sale (`oneTime: false`, 404, or memberships off).
 * Uncached: read before paying.
 */
export async function paidPost(author: string, permlink: string): Promise<PaidPost | null> {
  const a = acct(author);
  const p = String(permlink ?? '').trim();
  if (!membershipsEnabled() || !ACCOUNT_RE.test(a) || !/^[a-z0-9-]{1,255}$/.test(p)) return null;
  const raw = await getJson(`/memberships/posts/${encodeURIComponent(a)}/${encodeURIComponent(p)}`) as Record<string, unknown> | null;
  if (!raw || raw.oneTime !== true) return null;
  const price = Number(raw.price);
  const offerId = Number(raw.offerId);
  if (!Number.isInteger(offerId) || offerId < 0 || !Number.isFinite(price) || price <= 0 || typeof raw.asset !== 'string') return null;
  return {
    author: a, permlink: typeof raw.permlink === 'string' && raw.permlink ? raw.permlink : p,
    videoId: typeof raw.videoId === 'string' ? raw.videoId : '', offerId, asset: raw.asset, price,
  };
}

export interface Purchases {
  posts: Array<{ videoId: string; author: string; permlink: string | null; channel: string }>;
  playlists: Array<{ playlistId: string; channel: string }>;
}

/**
 * What `user` bought once from `channel` (GET /memberships/purchases), so a
 * second payment for the same post or playlist is refused. Uncached. Throws
 * when the checker cannot answer (the caller does not take points then).
 */
export async function purchases(user: string, channel: string): Promise<Purchases> {
  const u = acct(user);
  const c = acct(channel);
  if (!membershipsEnabled() || !ACCOUNT_RE.test(u) || !ACCOUNT_RE.test(c)) return { posts: [], playlists: [] };
  const raw = await getJson(`/memberships/purchases?user=${encodeURIComponent(u)}&channel=${encodeURIComponent(c)}`) as Record<string, unknown> | null;
  const posts = (Array.isArray(raw?.posts) ? raw.posts : []).flatMap((x) => {
    const p = x as Record<string, unknown> | null;
    return p ? [{
      videoId: typeof p.videoId === 'string' ? p.videoId : '', author: acct(p.author),
      permlink: typeof p.permlink === 'string' ? p.permlink : null, channel: acct(p.channel),
    }] : [];
  });
  const playlists = (Array.isArray(raw?.playlists) ? raw.playlists : []).flatMap((x) => {
    const p = x as Record<string, unknown> | null;
    return p && typeof p.playlistId === 'string' ? [{ playlistId: p.playlistId, channel: acct(p.channel) }] : [];
  });
  return { posts, playlists };
}

export interface ListedChannel { channel: string; offers: Array<{ offerId: number; asset: string }> }

/**
 * The channels with memberships on and their subscription offers (GET
 * /memberships/channels), for the collect keeper. As the creators entered
 * them: the provider is not checked there. 404 (off): none.
 */
export async function membershipChannels(): Promise<ListedChannel[]> {
  if (!membershipsEnabled()) return [];
  const raw = await getJson('/memberships/channels') as { channels?: unknown } | null;
  return (Array.isArray(raw?.channels) ? raw.channels : []).flatMap((x): ListedChannel[] => {
    const r = x as Record<string, unknown> | null;
    const channel = acct(r?.channel);
    if (!ACCOUNT_RE.test(channel)) return [];
    const offers = (Array.isArray(r?.offers) ? r.offers : []).flatMap((o) => {
      const v = o as Record<string, unknown> | null;
      const offerId = Number(v?.offerId);
      return v && Number.isInteger(offerId) && offerId > 0 && typeof v.asset === 'string' ? [{ offerId, asset: v.asset }] : [];
    });
    return [{ channel, offers }];
  });
}

// ── new members (the live alert) ──────────────────────────────────────────

/**
 * New members since `since` (ISO), oldest first, and the cursor for the next
 * poll (the checker's `next`; the newest `at` when it sends none). 404 is
 * "memberships off" on the checker: nothing.
 */
export async function membershipEvents(since: string): Promise<{ events: MembershipEvent[]; next: string | null }> {
  if (!membershipsEnabled()) return { events: [], next: null };
  const body = await getJson(`/memberships/events?since=${encodeURIComponent(since)}`) as { events?: unknown; next?: unknown } | unknown[] | null;
  const list = Array.isArray(body) ? body : Array.isArray(body?.events) ? body.events as unknown[] : [];
  const events = list.flatMap((e): MembershipEvent[] => {
    const x = e as Record<string, unknown> | null;
    const channel = acct(x?.channel);
    const member = acct(x?.member);
    const at = typeof x?.at === 'string' && Number.isFinite(Date.parse(x.at)) ? x.at : '';
    return ACCOUNT_RE.test(channel) && ACCOUNT_RE.test(member) && at ? [{ channel, member, at }] : [];
  }).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const raw = !Array.isArray(body) ? body?.next : undefined;
  const next = typeof raw === 'string' && Number.isFinite(Date.parse(raw)) ? raw : (events.length ? events[events.length - 1].at : null);
  return { events, next };
}

/** Tests. */
export function resetMemberships(): void {
  forgetMembership();
  enabledOverride = null;
}
