import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const lk = vi.hoisted(() => ({
  rooms: [] as Array<{ name: string; metadata: string }>,
  sent: [] as Array<{ room: string; topic: string; payload: Record<string, unknown> }>,
}));
vi.mock('../../src/lib/livekit.js', () => ({
  roomService: {
    listRooms: vi.fn(async () => lk.rooms),
    sendData: vi.fn(async (room: string, data: Uint8Array, _kind: unknown, opts: { topic: string }) => {
      lk.sent.push({ room, topic: opts.topic, payload: JSON.parse(new TextDecoder().decode(data)) });
    }),
  },
}));

import { config } from '../../src/config.js';
import {
  activeSettings, discounted, emotesMembersOnly, forgetMembership, isMember, memberDiscountPct, memberLook, memberLooks,
  membershipCheck, membershipsEnabled, resetMemberships, setMembershipsFetch,
} from '../../src/lib/memberships.js';
import { pollMembershipEvents, resetMemberAlerts } from '../../src/lib/memberAlerts.js';
import { getBacklog, resetBacklogs, setBacklogStore } from '../../src/lib/chatBacklog.js';

const looks = new Map<string, Record<string, unknown>>();
const settings = new Map<string, Record<string, unknown>>();
let events: Array<Record<string, unknown>> = [];
let down = false;
let off = false;
const calls: string[] = [];
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const fakeFetch = vi.fn(async (input: string | URL | Request) => {
  const url = new URL(String(input));
  calls.push(url.pathname + url.search);
  if (down) return json(503, { error: 'down' });
  if (off) return json(404, { success: false });
  if (url.pathname === '/memberships/looks') {
    const channel = url.searchParams.get('channel');
    const users: Record<string, unknown> = {};
    for (const u of (url.searchParams.get('users') ?? '').split(',')) {
      const l = looks.get(`${channel}|${u}`);
      if (l) users[u] = l;
    }
    return json(200, { users });
  }
  if (url.pathname === '/memberships/check') {
    const l = looks.get(`${url.searchParams.get('channel')}|${url.searchParams.get('user')}`);
    return json(200, l ? { member: true, since: '2026-09-01T00:00:00Z', paidUntil: '2026-12-01T00:00:00Z', ...l } : { member: false });
  }
  if (url.pathname === '/memberships/events') {
    return json(200, { success: true, events, next: events.length ? events[events.length - 1].at : url.searchParams.get('since') });
  }
  const m = /^\/memberships\/([a-z0-9.-]+)$/.exec(url.pathname);
  if (m) return settings.has(m[1]) ? json(200, settings.get(m[1])) : json(404, { message: 'none' });
  return json(404, {});
});

const ALICE = {
  channel: 'alice', enabled: true, color: '#FF8800', badgeName: 'Crew',
  offers: [{ offerId: 7, asset: 'token:vsc1test', intervals: [{ interval: 'monthly', price: 500 }] }],
  perks: { chatOnly: true, polls: true, emotes: true, newMemberAlert: true }, shopDiscountPct: 20,
};

beforeEach(() => {
  (config as { MEMBERSHIPS_API_URL: string }).MEMBERSHIPS_API_URL = 'https://checker.test/';
  resetMemberships();
  setMembershipsFetch(fakeFetch as unknown as typeof fetch);
  looks.clear();
  settings.clear();
  settings.set('alice', ALICE);
  looks.set('alice|fan', { color: '#ff8800', badgeName: 'Crew', months: 3 });
  events = [];
  down = false;
  off = false;
  calls.length = 0;
  lk.rooms = [];
  lk.sent.length = 0;
  resetBacklogs();
  setBacklogStore(null);
});
afterAll(() => {
  (config as { MEMBERSHIPS_API_URL: string }).MEMBERSHIPS_API_URL = '';
  setMembershipsFetch(null);
  resetMemberships();
});

describe('memberships client', () => {
  it('is off without MEMBERSHIPS_API_URL: no member data and no calls', async () => {
    (config as { MEMBERSHIPS_API_URL: string }).MEMBERSHIPS_API_URL = '';
    expect(membershipsEnabled()).toBe(false);
    expect(await memberLook('alice', 'fan')).toBeNull();
    expect(await activeSettings('alice')).toBeNull();
    expect(await memberDiscountPct('alice', 'fan')).toBe(0);
    expect(calls).toEqual([]);
  });

  it('reads a member look, and none for non-members or the channel itself', async () => {
    expect(await memberLook('alice', 'fan')).toEqual({ color: '#ff8800', badgeName: 'Crew', months: 3 });
    expect(await memberLook('alice', 'bob')).toBeNull();
    expect(await memberLook('alice', 'alice')).toBeNull();
    expect(await isMember('alice', 'fan~watch')).toBe(true);
  });

  it('caches looks a minute, members and non-members, and asks only for the missing ones in one call', async () => {
    const t = 1_000_000;
    await memberLooks('alice', ['fan', 'bob'], t);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('users=fan,bob');
    await memberLooks('alice', ['fan', 'bob'], t + 59_000);
    expect(calls).toHaveLength(1);
    await memberLooks('alice', ['fan', 'bob', 'carol'], t + 59_000);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain('users=carol');
    looks.delete('alice|fan');
    await memberLooks('alice', ['fan'], t + 61_000);
    expect(calls).toHaveLength(3);
    expect(await memberLook('alice', 'fan', t + 61_500)).toBeNull();
  });

  it('the checker answering 404 (its MEMBERSHIPS_ENABLED off) is memberships off: no data, no errors', async () => {
    off = true;
    expect(await memberLook('alice', 'fan')).toBeNull();
    expect(await activeSettings('alice')).toBeNull();
    expect(await memberDiscountPct('alice', 'fan')).toBe(0);
    expect(await membershipCheck('alice', 'fan')).toBeNull();
    expect(await pollMembershipEvents()).toBe(0);
  });

  it('a checker that cannot be reached means not a member, and is asked again', async () => {
    down = true;
    expect(await isMember('alice', 'fan')).toBe(false);
    down = false;
    expect(await isMember('alice', 'fan')).toBe(true);
  });

  it('forgetMembership asks again at once', async () => {
    const t = 2_000_000;
    expect(await isMember('alice', 'bob', t)).toBe(false);
    looks.set('alice|bob', { color: '', badgeName: '', months: 0 });
    expect(await isMember('alice', 'bob', t + 1000)).toBe(false);
    forgetMembership('alice', 'bob');
    expect(await isMember('alice', 'bob', t + 2000)).toBe(true);
  });

  it('parses the settings: colour, perks, discount clamped to 50', async () => {
    settings.set('carol', { ...ALICE, channel: 'carol', shopDiscountPct: 90, color: 'red', perks: { emotes: false } });
    const s = await activeSettings('carol');
    expect(s).toMatchObject({ enabled: true, shopDiscountPct: 50, color: '' });
    expect(s?.perks).toMatchObject({ emotes: false, chatOnly: false, polls: false });
    expect(await activeSettings('alice')).toMatchObject({ color: '#ff8800', badgeName: 'Crew', shopDiscountPct: 20 });
    expect(await emotesMembersOnly('alice')).toBe(true);
    expect(await emotesMembersOnly('carol')).toBe(false);
    settings.set('dave', { ...ALICE, enabled: false });
    expect(await activeSettings('dave')).toBeNull();
  });

  it('the shop discount: members only, never on your own channel, never below 1 point', async () => {
    expect(await memberDiscountPct('alice', 'fan')).toBe(20);
    expect(await memberDiscountPct('alice', 'bob')).toBe(0);
    expect(await memberDiscountPct('alice', 'alice')).toBe(0);
    expect(discounted(500, 20)).toBe(400);
    expect(discounted(999, 25)).toBe(749);
    expect(discounted(1, 50)).toBe(1);
    expect(discounted(500, 0)).toBe(500);
    expect(discounted(500, 80)).toBe(250);
  });

  it('membershipCheck reads the full answer, uncached', async () => {
    expect(await membershipCheck('alice', 'fan')).toMatchObject({ member: true, months: 3, paidUntil: '2026-12-01T00:00:00Z' });
    expect(await membershipCheck('alice', 'bob')).toMatchObject({ member: false });
    await membershipCheck('alice', 'bob');
    expect(calls.filter((c) => c.startsWith('/memberships/check'))).toHaveLength(3);
  });
});

describe('new-member alert', () => {
  const live = (name: string, host: string) => ({ name, metadata: JSON.stringify({ host }) });

  it('puts a member line in the live rooms of the channel, once', async () => {
    resetMemberAlerts('2026-11-28T00:00:00.000Z');
    lk.rooms = [live('alice-live1', 'alice'), live('bob-live1', 'bob')];
    events = [{ channel: 'alice', member: 'fan', at: '2026-11-28T10:00:00.000Z' }, { channel: 'zed', member: 'fan', at: '2026-11-28T10:00:01.000Z' }];
    expect(await pollMembershipEvents()).toBe(1);
    expect(lk.sent).toHaveLength(1);
    expect(lk.sent[0]).toMatchObject({
      room: 'alice-live1', topic: 'chat',
      payload: { type: 'system', identity: 'fan', system: { kind: 'member', from: 'fan', badge: 'Crew', months: 3 } },
    });
    expect((await getBacklog('alice-live1'))[0].system).toMatchObject({ kind: 'member', from: 'fan' });
    expect(calls.some((c) => c.startsWith('/memberships/events?since=2026-11-28T00%3A00%3A00.000Z'))).toBe(true);
    // Asked again from the checker's `next`; the same event is not announced twice.
    expect(await pollMembershipEvents()).toBe(0);
    expect(calls.filter((c) => c.startsWith('/memberships/events')).pop()).toContain('since=2026-11-28T10%3A00%3A01.000Z');
    expect(lk.sent).toHaveLength(1);
  });

  it('stays quiet when the creator turned the alert off, or memberships are off', async () => {
    resetMemberAlerts('2026-11-28T00:00:00.000Z');
    settings.set('alice', { ...ALICE, perks: { ...ALICE.perks, newMemberAlert: false } });
    lk.rooms = [live('alice-live1', 'alice')];
    events = [{ channel: 'alice', member: 'fan', at: '2026-11-28T10:00:00.000Z' }];
    expect(await pollMembershipEvents()).toBe(0);
    (config as { MEMBERSHIPS_API_URL: string }).MEMBERSHIPS_API_URL = '';
    expect(await pollMembershipEvents()).toBe(0);
    expect(lk.sent).toHaveLength(0);
  });
});
