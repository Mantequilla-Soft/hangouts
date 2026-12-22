import { liveStreamOf, sendAwards, utcDay, type AwardInput, type SampleRoom } from './points.js';
import { publicRoomRef } from './publicRoomRef.js';

/**
 * Awards that need a whole stream, from the points sampler's minute (lib/points.ts
 * sampleMinute), which already lists every live stream with its people:
 *
 *   collab   both hosts of a collab, once it ran COLLAB_MINUTES
 *   party    the host, once PARTY_VIEWERS signed-in viewers each stayed
 *            PARTY_MINUTES in the stream
 *   peak10   the host's first stream with PEAK_VIEWERS signed-in viewers at once
 *   first    the host's first stream (`first:<user>:stream`); the checker
 *            pays it only for accounts whose first stream is on or after
 *            its POINTS_FIRSTS_SINCE (it has the ledger)
 *
 * Viewers here are signed-in Hive accounts other than the hosts: anonymous
 * tabs are too easy to open for an award. (The minutes of live watching the
 * weekly quest counts travel with the watch rows, lib/points.ts.)
 *
 * The counts live in memory: a restart starts a stream's minutes again, which
 * only ever delays an award. Every award is an earn row under its award id
 * (lib/pointsClient.ts), so an id pays once whatever the sampler sends; the
 * checker decides the amounts and limits.
 */

export const COLLAB_MINUTES = 10;
export const PARTY_VIEWERS = 5;
export const PARTY_MINUTES = 30;
export const PEAK_VIEWERS = 10;

interface RoomState {
  guest: string | null;
  collabMinutes: number;
  collabPaid: boolean;
  viewerMinutes: Map<string, number>;
  partyPaid: boolean;
}

const rooms = new Map<string, RoomState>();
/** Hosts already sent for peak10 / a first stream since the start. */
const peakSent = new Set<string>();
const firstChecked = new Set<string>();

/** One sampler minute: `list` is every room with its people. */
export async function streamMinute(list: SampleRoom[], now = Date.now()): Promise<AwardInput[]> {
  const awards: AwardInput[] = [];
  const seen = new Set<string>();
  const day = utcDay(now);
  for (const room of list) {
    const live = room.name ? liveStreamOf(room) : null;
    if (!live || !live.host || !room.name) continue;
    const { host } = live;
    seen.add(room.name);
    let st = rooms.get(room.name);
    if (!st) {
      st = { guest: null, collabMinutes: 0, collabPaid: false, viewerMinutes: new Map(), partyPaid: false };
      rooms.set(room.name, st);
    }

    if (live.onAir && !firstChecked.has(host)) {
      firstChecked.add(host);
      awards.push({ id: `first:${host}:stream`, user: host, kind: 'first' });
    }

    if (live.viewers.length >= PEAK_VIEWERS && !peakSent.has(host)) {
      peakSent.add(host);
      awards.push({ id: `peak10:${host}`, user: host, kind: 'peak10' });
    }

    // A collab: the same guest on air with the host. A new guest starts over.
    if (live.guest && live.guestHere && live.guest !== host) {
      if (st.guest !== live.guest) Object.assign(st, { guest: live.guest, collabMinutes: 0, collabPaid: false });
      st.collabMinutes += 1;
      if (st.collabMinutes >= COLLAB_MINUTES && !st.collabPaid) {
        st.collabPaid = true;
        const [a, b] = [host, live.guest].sort();
        for (const [user, other] of [[a, b], [b, a]]) {
          awards.push({ id: `collab:${day}:${a}+${b}:${user}`, user, kind: 'collab', ref: other });
        }
      }
    }

    // A watch party: minutes per signed-in viewer in this stream.
    for (const v of live.viewers) st.viewerMinutes.set(v, (st.viewerMinutes.get(v) ?? 0) + 1);
    if (!st.partyPaid && [...st.viewerMinutes.values()].filter((n) => n >= PARTY_MINUTES).length >= PARTY_VIEWERS) {
      st.partyPaid = true;
      // The id and ref show in the host's public points history.
      const ref = publicRoomRef(room.name, live.visibility);
      awards.push({ id: `party:${ref}:${day}`, user: host, kind: 'party', ref });
    }
  }
  for (const name of rooms.keys()) if (!seen.has(name)) rooms.delete(name);

  if (awards.length) await sendAwards(awards, now).catch(() => undefined);
  return awards;
}

export function resetStreamAwards(): void {
  rooms.clear();
  peakSent.clear();
  firstChecked.clear();
}
