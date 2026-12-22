import { createHmac } from 'node:crypto';
import { config } from '../config.js';

/**
 * What a record anyone can read may carry for a room: its name, or for an
 * unlisted room a stand-in. An unlisted room's name is the link that lets people
 * in, and some records are public: the points ledger shows every row's id and
 * ref (GET /users/:account/points/history). The stand-in is the same for the
 * same room, so whatever is counted once per room still is, it cannot be traced
 * back to the name (keyed with the server's secret), and it still looks like a
 * room name (`unlisted-` and 16 hex characters).
 */
export function publicRoomRef(room: string, visibility: unknown): string {
  if (visibility !== 'unlisted') return room;
  const mac = createHmac('sha256', config.SESSION_SECRET).update(`public-room-ref:${room}`).digest('hex');
  return `unlisted-${mac.slice(0, 16)}`;
}
