import { fillLabel, type LiveLabels } from './liveLabels.js';
import { spendPoints, type PointsSpendOutcome } from './pointsSpend.js';
import type { HiveOperation } from './vscContract.js';

/**
 * Channel memberships in the live room (the server's lib/memberships.ts):
 * a member of the room's channel chats with the channel's member colour (it
 * wins over a points shop colour in that room) and a badge with their months.
 * The host can make the chat members-only (room metadata `membersOnlyChat`).
 *
 * The look never comes from the sender (a chat line travels peer to peer):
 * it is on the server's backlog lines and in the server's `chat-member`
 * packet (lib/dataTrust.ts readChatPacket).
 */

export interface MemberLook {
  /** `#rrggbb`, or '' when the creator set none. */
  color: string;
  badgeName: string;
  months: number;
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

/** GET /channels/:owner/membership. */
export interface ChannelMembership {
  enabled: boolean;
  channel: string;
  color?: string;
  badgeName?: string;
  perks?: MembershipPerks;
  shopDiscountPct?: number;
  offers?: Array<{ offerId: number; asset: string; intervals: Array<{ interval: string; price: number }>; points: boolean }>;
  /** Signed in: your part (null for a visitor). */
  you?: { member: boolean; look: MemberLook | null; discountPct: number; owner?: boolean } | null;
}

const COLOR_RE = /^#[0-9a-f]{6}$/i;

/** A member look from the network, shape-checked, or null. */
export function parseMemberLook(raw: unknown): MemberLook | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const months = Number(r.months);
  return {
    color: typeof r.color === 'string' && COLOR_RE.test(r.color) ? r.color.toLowerCase() : '',
    badgeName: typeof r.badgeName === 'string' ? r.badgeName.trim().slice(0, 24) : '',
    months: Number.isFinite(months) && months > 0 ? Math.floor(months) : 0,
  };
}

const PERK_KEYS: Array<keyof MembershipPerks> = ['chatOnly', 'earlyAccess', 'polls', 'stories', 'emotes', 'newMemberAlert', 'wall'];

export function parseChannelMembership(raw: unknown, channel: string): ChannelMembership {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (r.enabled !== true) return { enabled: false, channel };
  const p = (r.perks && typeof r.perks === 'object' ? r.perks : {}) as Record<string, unknown>;
  const perks = Object.fromEntries(PERK_KEYS.map((k) => [k, p[k] === true])) as unknown as MembershipPerks;
  const you = r.you && typeof r.you === 'object' ? r.you as Record<string, unknown> : null;
  return {
    enabled: true,
    channel,
    color: typeof r.color === 'string' && COLOR_RE.test(r.color) ? r.color.toLowerCase() : '',
    badgeName: typeof r.badgeName === 'string' ? r.badgeName : '',
    perks,
    shopDiscountPct: Math.max(0, Math.min(50, Math.floor(Number(r.shopDiscountPct) || 0))),
    offers: Array.isArray(r.offers) ? r.offers as ChannelMembership['offers'] : [],
    you: you ? {
      member: you.member === true,
      look: parseMemberLook(you.look),
      discountPct: Math.max(0, Math.min(50, Math.floor(Number(you.discountPct) || 0))),
      ...(you.owner === true ? { owner: true } : {}),
    } : null,
  };
}

/** True when the room's metadata says only members may chat. */
export function membersOnlyChatOf(metadata: string | undefined | null): boolean {
  if (!metadata) return false;
  try { return (JSON.parse(metadata) as { membersOnlyChat?: unknown }).membersOnlyChat === true; } catch { return false; }
}

/** The member badge text: the channel's badge name (or "Member") and the months. */
export function memberBadgeText(look: MemberLook, L: Pick<LiveLabels, 'memberBadgeDefault' | 'memberMonths'>): string {
  const name = look.badgeName || L.memberBadgeDefault;
  return look.months > 0 ? `${name} ${fillLabel(L.memberMonths, { months: look.months })}` : name;
}

/** What a member pays: `pct` off, rounded down, never below 1 (as the server counts). */
export function memberPrice(price: number, pct: number): number {
  const p = Math.floor(price);
  if (!(pct > 0) || !(p >= 1)) return p;
  return Math.max(1, Math.floor((p * (100 - Math.min(50, pct))) / 100));
}

/** The name colour on a line: the member colour wins over a bought one in that room. */
export function nameColor(member: MemberLook | null | undefined, bought: string | undefined): string | undefined {
  return member?.color || bought;
}

/**
 * Whether a line shows in a members-only chat: the server's lines, the host's
 * and moderators' (the room metadata says who), your own, and the lines the
 * server vouched for a member (`member` set). A line a non-member sent peer to
 * peer anyway stays hidden; a member's shows once the server's look arrives.
 */
export function visibleInChat(
  msg: { identity: string; system?: unknown; member?: MemberLook | null },
  opts: { membersOnly: boolean; host?: string | null; mods?: readonly string[]; local?: string | null },
): boolean {
  if (!opts.membersOnly || msg.system || msg.member) return true;
  const who = msg.identity.replace(/~watch$/, '').toLowerCase();
  if (opts.local && msg.identity === opts.local) return true;
  if (opts.host && who === opts.host.toLowerCase()) return true;
  return !!opts.mods?.some((m) => m.toLowerCase() === who);
}

// ── paying with points ────────────────────────────────────────────────────

export type MemberPayment =
  | { kind: 'join'; channel: string; offerId: number; interval: string }
  | { kind: 'playlist'; channel: string; playlistId: string }
  | { kind: 'post'; author: string; permlink: string };

const PAY_PATHS: Record<MemberPayment['kind'], string> = {
  join: '/points/memberships/join', playlist: '/points/playlists/buy', post: '/points/posts/buy',
};

/**
 * Join a channel, or buy a paid playlist or one post, with 3Speak Points
 * (POST /points/memberships/join, /points/playlists/buy, /points/posts/buy).
 * The server signs both calls when it may; otherwise the wallet signs the
 * approve and then the pay (`sign`). `code: 'token_required'` while the 3SP
 * token is not live: pay with HBD or HIVE then.
 */
export function payWithPoints(opts: {
  apiBaseUrl: string;
  token: string | null | undefined;
  payment: MemberPayment;
  sign?: (ops: HiveOperation[]) => Promise<string>;
  onPending?: () => void;
  timeoutMs?: number;
  pollMs?: number;
}): Promise<PointsSpendOutcome> {
  const { kind, ...body } = opts.payment;
  return spendPoints({
    apiBaseUrl: opts.apiBaseUrl,
    url: `${opts.apiBaseUrl}${PAY_PATHS[kind]}`,
    body,
    headers: (): Record<string, string> => (opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    sign: opts.sign, onPending: opts.onPending, timeoutMs: opts.timeoutMs, pollMs: opts.pollMs,
  });
}
