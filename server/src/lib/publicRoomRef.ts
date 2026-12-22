import { createHmac } from 'node:crypto';
import type { RoomServiceClient } from 'livekit-server-sdk';
import { config } from '../config.js';

/**
 * What a record anyone can read may carry for a room: its name, or for an
 * unlisted room a stand-in. An unlisted room's name is the link that lets people
 * in, and some records are public: the points ledger shows every row's id and
 * ref (GET /users/:account/points/history), and a boost's Hive transfers (the
 * sender's memo, the payout and the refund) are on chain for good. The stand-in
 * is the same for the same room, so whatever is counted once per room still is,
 * it cannot be traced back to the name (keyed with the server's secret), and it
 * still looks like a room name (`unlisted-` and 16 hex characters).
 */
export function publicRoomRef(room: string, visibility: unknown): string {
  if (visibility !== 'unlisted') return room;
  const mac = createHmac('sha256', config.SESSION_SECRET).update(`public-room-ref:${room}`).digest('hex');
  return `unlisted-${mac.slice(0, 16)}`;
}

const STAND_IN_RE = /^unlisted-[0-9a-f]{16}$/;

/** A stand-in from publicRoomRef, not a room name. */
export function isRoomStandIn(ref: string): boolean {
  return STAND_IN_RE.test(ref);
}

/** The live room a stand-in stands for, or null when none is live now. */
export async function roomForStandIn(ref: string, lk: Pick<RoomServiceClient, 'listRooms'>): Promise<string | null> {
  if (!isRoomStandIn(ref)) return null;
  for (const r of await lk.listRooms()) {
    let visibility: unknown;
    try { visibility = (JSON.parse(r.metadata || '{}') as { visibility?: unknown }).visibility; } catch { continue; }
    if (visibility === 'unlisted' && publicRoomRef(r.name, visibility) === ref) return r.name;
  }
  return null;
}
