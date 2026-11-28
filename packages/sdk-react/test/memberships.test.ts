import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement as h, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RoomContext } from '@livekit/components-react';
import { Room } from 'livekit-client';
import { readChatPacket } from '../src/lib/dataTrust.js';
import { parseBacklog } from '../src/lib/chatBacklog.js';
import {
  memberBadgeText, memberPrice, membersOnlyChatOf, nameColor, parseChannelMembership, parseMemberLook, payWithPoints, visibleInChat,
} from '../src/lib/memberships.js';
import { spendPoints } from '../src/lib/pointsSpend.js';
import { DEFAULT_LIVE_LABELS } from '../src/lib/liveLabels.js';
import { ChatBubble, ChatSystemLine } from '../src/components/room/ChatPanel.js';
import { PollCardView } from '../src/components/room/StreamPolls.js';
import { __chatStore, __resetChatStore } from '../src/hooks/useChat.js';
import { __resetShopCaches, primeCosmetics } from '../src/hooks/useShopData.js';
import { HangoutsContext, type HangoutsContextValue } from '../src/context/HangoutsContext.js';
import type { PollView } from '../src/lib/polls.js';

const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
const SERVER = undefined;
const NOW = 1_700_000_000_000;
const API = 'https://live.test';
const LOOK = { color: '#ff8800', badgeName: 'Crew', months: 4 };

const ctx = () => ({
  apiBaseUrl: API, apiClient: { getSessionToken: () => 'tok' }, isAuthenticated: true, username: 'fan', pro: {},
}) as unknown as HangoutsContextValue;

function render(el: ReactElement): string {
  return renderToStaticMarkup(h(HangoutsContext.Provider, { value: ctx() }, h(RoomContext.Provider, { value: new Room() }, el)));
}

beforeEach(() => { __resetShopCaches(); __resetChatStore(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('member looks on the wire', () => {
  it('a chat-member note counts only from the server, with a checked look', () => {
    const note = { type: 'chat-member', id: 'fan-1', identity: 'fan', member: { color: '#FF8800', badgeName: ' Crew ', months: 4.7 } };
    expect(readChatPacket(enc(note), SERVER, NOW)).toEqual({ kind: 'member', id: 'fan-1', identity: 'fan', member: LOOK });
    expect(readChatPacket(enc(note), { identity: 'fan', name: 'fan' }, NOW)).toBeNull();
    expect(readChatPacket(enc({ ...note, member: 'gold' }), SERVER, NOW)).toBeNull();
  });

  it('a member look in a peer-to-peer chat line is ignored', () => {
    const p = readChatPacket(enc({ type: 'chat', text: 'hi', timestamp: NOW, member: LOOK }), { identity: 'bob', name: 'bob' }, NOW);
    expect(p?.kind).toBe('line');
    expect((p as { line: Record<string, unknown> }).line.member).toBeUndefined();
  });

  it('backlog lines keep a checked member look, and the member system line', () => {
    const lines = parseBacklog({
      messages: [
        { id: 'a', identity: 'fan', name: 'fan', text: 'hi', timestamp: 1, member: { color: 'javascript:x', badgeName: 'Crew', months: 2 } },
        { id: 'b', identity: 'fan', name: 'fan', text: '', timestamp: 2, system: { kind: 'member', from: 'fan', badge: 'Crew', months: 0 } },
      ],
    });
    expect(lines[0].member).toEqual({ color: '', badgeName: 'Crew', months: 2 });
    expect(lines[1].system).toEqual({ kind: 'member', from: 'fan', badge: 'Crew', months: 0 });
  });

  it('parses looks and the channel answer', () => {
    expect(parseMemberLook(null)).toBeNull();
    expect(parseMemberLook({ months: -3 })).toEqual({ color: '', badgeName: '', months: 0 });
    expect(parseChannelMembership({ enabled: false }, 'alice')).toEqual({ enabled: false, channel: 'alice' });
    const m = parseChannelMembership({
      enabled: true, color: '#ff8800', badgeName: 'Crew', perks: { chatOnly: true, emotes: true }, shopDiscountPct: 80,
      you: { member: true, look: LOOK, discountPct: 20 },
    }, 'alice');
    expect(m.perks).toMatchObject({ chatOnly: true, emotes: true, polls: false });
    expect(m.shopDiscountPct).toBe(50);
    expect(m.you).toEqual({ member: true, look: LOOK, discountPct: 20 });
  });
});

describe('the shared chat store', () => {
  const line = (id: string, identity = 'fan') => ({ id, identity, name: identity, text: 'hi', timestamp: NOW });

  it('the server note puts the look on the line, and on that member\'s next lines at once', () => {
    __chatStore.push(line('fan-1'));
    __chatStore.push(line('bob-1', 'bob'));
    expect(__chatStore.get()[0].member).toBeUndefined();
    __chatStore.markMember('fan-1', 'fan', LOOK);
    expect(__chatStore.get().find((m) => m.id === 'fan-1')?.member).toEqual(LOOK);
    expect(__chatStore.get().find((m) => m.id === 'bob-1')?.member).toBeUndefined();
    __chatStore.push(line('fan-2'));
    expect(__chatStore.get().find((m) => m.id === 'fan-2')?.member).toEqual(LOOK);
  });

  it('a live line gets the look from its backlog copy', () => {
    __chatStore.push(line('fan-1'));
    __chatStore.mergeBacklog([{ ...line('fan-1'), member: LOOK }]);
    expect(__chatStore.get()).toHaveLength(1);
    expect(__chatStore.get()[0].member).toEqual(LOOK);
  });
});

describe('members-only chat', () => {
  const opts = { membersOnly: true, host: 'alice', mods: ['mod1'], local: 'me' };
  it('shows members, the host, moderators, your own and server lines; hides the rest', () => {
    expect(visibleInChat({ identity: 'bob' }, opts)).toBe(false);
    expect(visibleInChat({ identity: 'fan', member: LOOK }, opts)).toBe(true);
    expect(visibleInChat({ identity: 'alice' }, opts)).toBe(true);
    expect(visibleInChat({ identity: 'alice~watch' }, opts)).toBe(true);
    expect(visibleInChat({ identity: 'MOD1' }, opts)).toBe(true);
    expect(visibleInChat({ identity: 'me' }, opts)).toBe(true);
    expect(visibleInChat({ identity: 'bob', system: { kind: 'raid' } }, opts)).toBe(true);
    expect(visibleInChat({ identity: 'bob' }, { ...opts, membersOnly: false })).toBe(true);
  });

  it('reads the mode from the room metadata', () => {
    expect(membersOnlyChatOf(JSON.stringify({ host: 'alice', membersOnlyChat: true }))).toBe(true);
    expect(membersOnlyChatOf(JSON.stringify({ host: 'alice' }))).toBe(false);
    expect(membersOnlyChatOf('not json')).toBe(false);
    expect(membersOnlyChatOf(undefined)).toBe(false);
  });
});

describe('rendering', () => {
  const bubble = (props: Record<string, unknown> = {}) => render(h(ChatBubble, {
    id: 'fan-1', identity: 'fan', name: 'fan', text: 'hello', localName: 'me', host: 'alice', ...props,
  }));

  it('a member line: the badge with months, the member colour over a bought one', () => {
    primeCosmetics(API, 'fan', { owned: ['color-cyan'], equipped: { color: 'color-cyan' }, stickers: [] });
    const html = bubble({ member: LOOK });
    expect(html).toContain('hh-chat__member');
    expect(html).toContain('Crew 4 mo');
    expect(html).toContain('Crew: member for 4 months');
    expect(html).toContain('--hh-tint:#ff8800');
    expect(html).not.toContain('#13c4d6');
  });

  it('no member: as before (the bought colour, no badge)', () => {
    primeCosmetics(API, 'fan', { owned: ['color-cyan'], equipped: { color: 'color-cyan' }, stickers: [] });
    const html = bubble();
    expect(html).not.toContain('hh-chat__member');
    expect(html).toContain('--hh-tint:');
  });

  it('a member without a colour or months: the default badge, the bought colour stays', () => {
    const html = bubble({ member: { color: '', badgeName: '', months: 0 } });
    expect(html).toContain('>Member<');
    expect(nameColor({ color: '', badgeName: '', months: 0 }, '#13c4d6')).toBe('#13c4d6');
    expect(nameColor(LOOK, '#13c4d6')).toBe('#ff8800');
  });

  it('member emotes: a member\'s sticker line is a big sticker without buying the set', () => {
    expect(bubble({ text: ':st-fire:', member: LOOK, memberEmotes: true })).toContain('hh-chat__sticker');
    expect(bubble({ text: ':st-fire:', member: LOOK, memberEmotes: false })).not.toContain('hh-chat__sticker');
    expect(bubble({ text: ':st-fire:' , memberEmotes: true })).not.toContain('hh-chat__sticker');
  });

  it('the new-member line, translatable', () => {
    const msg = { id: 'mb-1', identity: 'fan', name: 'fan', text: '', timestamp: NOW, system: { kind: 'member' as const, from: 'fan', months: 0 } };
    expect(render(h(ChatSystemLine, { msg }))).toContain('@fan just became a member!');
    expect(render(h(ChatSystemLine, { msg, liveLabels: { memberLine: '{name} ist jetzt Mitglied' } }))).toContain('fan ist jetzt Mitglied');
  });

  it('a members-only poll: tagged, and a non-member sees why instead of the buttons', () => {
    const poll: PollView = {
      id: 'p1', room: 'r', host: 'alice', kind: 'poll', question: 'Next?', options: [{ label: 'A', votes: 0 }, { label: 'B', votes: 0 }],
      total: 0, status: 'open', createdAt: NOW, endsAt: NOW + 60_000, offset: null, membersOnly: true,
    };
    const locked = render(h(PollCardView, { poll, now: NOW, canVote: true, memberLocked: true }));
    expect(locked).toContain('Members only');
    expect(locked).toContain(DEFAULT_LIVE_LABELS.membersOnlyVote);
    expect(locked).not.toContain('hh-poll__choice');
    const member = render(h(PollCardView, { poll, now: NOW, canVote: true, memberLocked: false }));
    expect(member).toContain('hh-poll__choice');
    expect(member).not.toContain(DEFAULT_LIVE_LABELS.membersOnlyVote);
  });

  it('badge text and member price', () => {
    expect(memberBadgeText(LOOK, DEFAULT_LIVE_LABELS)).toBe('Crew 4 mo');
    expect(memberPrice(500, 20)).toBe(400);
    expect(memberPrice(1, 50)).toBe(1);
    expect(memberPrice(500, 0)).toBe(500);
  });
});

describe('paying with points', () => {
  it('signs the approve, then the pay, each into the field the server names', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const answers = [
      { status: 428, body: { code: 'sign', op: ['custom_json', { id: 'vsc.call', a: 1 }], txField: 'approveTx', step: 'approve' } },
      { status: 428, body: { code: 'sign', op: ['custom_json', { id: 'vsc.call', a: 2 }], txField: 'payTx', step: 'pay' } },
      { status: 201, body: { payment: { status: 'ok' }, balance: 9500 } },
    ];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      const a = answers.shift()!;
      return new Response(JSON.stringify(a.body), { status: a.status });
    }));
    const signed: unknown[] = [];
    let n = 0;
    const res = await payWithPoints({
      apiBaseUrl: API, token: 'tok', payment: { kind: 'join', channel: 'alice', offerId: 7, interval: 'monthly' },
      sign: async (ops) => { signed.push(ops[0]); n += 1; return String(n).repeat(40); },
    });
    expect(res).toMatchObject({ ok: true, body: { balance: 9500 } });
    expect(bodies[0]).toEqual({ channel: 'alice', offerId: 7, interval: 'monthly' });
    expect(bodies[1]).toEqual({ channel: 'alice', offerId: 7, interval: 'monthly', approveTx: '1'.repeat(40) });
    expect(bodies[2]).toEqual({ channel: 'alice', offerId: 7, interval: 'monthly', approveTx: '1'.repeat(40), payTx: '2'.repeat(40) });
    expect(signed).toHaveLength(2);
  });

  it('a plain spend still sends burnTx, and token_required comes back as a code', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const answers = [
      { status: 428, body: { code: 'sign', op: ['custom_json', {}] } },
      { status: 201, body: { ok: true } },
      { status: 409, body: { code: 'token_required', message: 'needs the token' } },
    ];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      const a = answers.shift()!;
      return new Response(JSON.stringify(a.body), { status: a.status });
    }));
    await spendPoints({ apiBaseUrl: API, url: `${API}/x`, body: { a: 1 }, headers: () => ({}), sign: async () => 'f'.repeat(40) });
    expect(bodies[1]).toEqual({ a: 1, burnTx: 'f'.repeat(40) });
    const res = await payWithPoints({ apiBaseUrl: API, token: null, payment: { kind: 'post', author: 'alice', permlink: 'vlog' } });
    expect(res).toEqual({ ok: false, code: 'token_required', message: 'needs the token' });
    expect(bodies[2]).toEqual({ author: 'alice', permlink: 'vlog' });
  });
});
