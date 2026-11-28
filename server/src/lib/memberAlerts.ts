import type { RoomServiceClient } from 'livekit-server-sdk';
import { addBacklogMessage } from './chatBacklog.js';
import { roomService } from './livekit.js';
import { sendRoomData } from './liveRoom.js';
import { activeSettings, forgetMembership, memberLook, membershipEvents, membershipsEnabled } from './memberships.js';

/**
 * The new-member alert: the checker lists who just became a member of which
 * channel (GET /memberships/events?since=, then its `next` cursor), and every live room of that
 * channel gets a line in its chat (`system.kind: 'member'`, in the backlog
 * too, like a raid arriving), when its creator turned the alert on
 * (perks.newMemberAlert). Polled every 30 seconds while memberships are on.
 */

const POLL_MS = 30_000;
const SEEN_MAX = 5000;

let since = new Date().toISOString();
const seen = new Set<string>();

/** One poll. Returns how many alerts went to rooms. */
export async function pollMembershipEvents(lk: Pick<RoomServiceClient, 'listRooms'> = roomService): Promise<number> {
  if (!membershipsEnabled()) return 0;
  const { events, next } = await membershipEvents(since);
  if (next && Date.parse(next) > Date.parse(since)) since = next;
  if (!events.length) return 0;
  // The rooms live now, by their host (the channel).
  const byHost = new Map<string, string[]>();
  for (const r of await lk.listRooms()) {
    let host = '';
    try { host = String((JSON.parse(r.metadata || '{}') as { host?: unknown }).host ?? '').toLowerCase(); } catch { /* none */ }
    if (host) byHost.set(host, [...(byHost.get(host) ?? []), r.name]);
  }
  let sent = 0;
  for (const e of events) {
    const key = `${e.channel}|${e.member}|${e.at}`;
    if (seen.has(key)) continue;
    if (seen.size >= SEEN_MAX) seen.clear();
    seen.add(key);
    // Their member look shows on their next line, not a minute later.
    forgetMembership(e.channel, e.member);
    const rooms = byHost.get(e.channel);
    if (!rooms?.length) continue;
    const s = await activeSettings(e.channel).catch(() => null);
    if (!s?.perks.newMemberAlert) continue;
    const look = await memberLook(e.channel, e.member).catch(() => null);
    const badge = look?.badgeName || s.badgeName || '';
    const months = look?.months ?? 0;
    for (const room of rooms) {
      const line = {
        id: `mb-${e.member}-${Date.parse(e.at)}`,
        identity: e.member,
        name: e.member,
        text: `@${e.member} just became a member!`,
        timestamp: Date.now(),
        system: { kind: 'member' as const, from: e.member, ...(badge ? { badge } : {}), months },
      };
      if (!addBacklogMessage(room, line)) continue;
      await sendRoomData(room, 'chat', { type: 'system', ...line });
      sent += 1;
    }
  }
  return sent;
}

let timer: ReturnType<typeof setInterval> | null = null;
export function startMemberAlerts(log: (msg: string) => void = console.log): void {
  if (timer || !membershipsEnabled()) return;
  timer = setInterval(() => {
    void pollMembershipEvents().catch((err) => log(`[Memberships] events poll failed: ${err instanceof Error ? err.message : err}`));
  }, POLL_MS);
  timer.unref?.();
}

/** Tests. */
export function resetMemberAlerts(at = new Date().toISOString()): void {
  since = at;
  seen.clear();
}
