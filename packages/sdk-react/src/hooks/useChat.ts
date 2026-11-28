import { useCallback, useContext, useEffect, useSyncExternalStore } from 'react';
import { useConnectionState, useDataChannel, useLocalParticipant, useRoomContext } from '@livekit/components-react';
import { ConnectionState } from 'livekit-client';
import { HangoutsContext } from '../context/HangoutsContext.js';
import { useStreamContext } from '../components/room/StandaloneWatch.js';
import { mergeChatLines, parseBacklog, type ChatSystemInfo } from '../lib/chatBacklog.js';
import { readChatPacket, type DataSender } from '../lib/dataTrust.js';
import type { MemberLook } from '../lib/memberships.js';

export interface ChatMessage {
  id: string;
  identity: string;
  /** Display name — participant.name when set (e.g. a guest's chosen name),
   *  otherwise falls back to identity. */
  name: string;
  text: string;
  timestamp: number;
  /** A line the server wrote, not a person: a raid arriving. ChatPanel draws
   *  it from labels; `text` is the English fallback. */
  system?: ChatSystemInfo;
  /** The author is a member of the room's channel: their member colour,
   *  badge name and months. Only from the server (the backlog, or its
   *  `chat-member` packet), never from the sender. */
  member?: MemberLook;
}

const TOPIC = 'chat';

/**
 * Chat state is SHARED across every useChat() caller in a room.
 *
 * It used to live in the hook's own useState, so each caller kept a private
 * list. That broke in two ways that both looked like "chat is broken":
 *   - a panel mounted later (a sheet the host opens, an overlay toggled on)
 *     started empty and never saw anything sent before it appeared;
 *   - a composer rendered separately from the panel echoed its own message
 *     into a list nobody was displaying.
 *
 * A module-level store keyed on the room fixes both — one list per room, every
 * caller reading and writing the same thing.
 */
let messages: ChatMessage[] = [];
/** The Room the log belongs to — the OBJECT, not its name. See the effect. */
let currentRoom: unknown = null;
const listeners = new Set<() => void>();
/** Taken down by a moderator, or written by someone they banned, in this room:
 *  kept so a backlog that arrives later cannot bring them back. */
let removedIds = new Set<string>();
let purgedIdentities = new Set<string>();
/** Member looks the server vouched for in this room, by identity: a member's
 *  next live line wears it at once, before its own packet arrives. */
let memberLooks = new Map<string, MemberLook>();
/** When the backlog was last asked for, per Room object (one fetch per connect,
 *  however many useChat callers mount). */
let backlogAskedAt = new WeakMap<object, number>();

function emit() {
  for (const l of listeners) l();
}

function pushMessage(msg: ChatMessage) {
  // Several hook instances subscribe to the same topic, so the same message
  // arrives more than once. Dedupe on id (identity + timestamp).
  if (messages.some((m) => m.id === msg.id)) return;
  if (removedIds.has(msg.id) || purgedIdentities.has(msg.identity)) return;
  const known = !msg.system && !msg.member ? memberLooks.get(msg.identity) : undefined;
  messages = [...messages, known ? { ...msg, member: known } : msg];
  emit();
}

/** The server says this line's author is a member of the channel. */
function markMember(id: string, identity: string, member: MemberLook) {
  memberLooks.set(identity, member);
  if (!messages.some((m) => m.id === id || (m.identity === identity && !m.member && !m.system))) return;
  messages = messages.map((m) => ((m.id === id || (m.identity === identity && !m.system)) ? { ...m, member } : m));
  emit();
}

/** Lines from the server's backlog, merged under what arrived live. */
function mergeBacklog(lines: ChatMessage[]) {
  for (const l of lines) if (l.member && !memberLooks.has(l.identity)) memberLooks.set(l.identity, l.member);
  // A line that arrived live before the server's look gets it from its backlog copy.
  const looks = new Map(lines.filter((l) => l.member).map((l) => [l.id, l.member!]));
  if (looks.size && messages.some((m) => !m.member && looks.has(m.id))) {
    messages = messages.map((m) => (!m.member && looks.has(m.id) ? { ...m, member: looks.get(m.id) } : m));
  }
  const next = mergeChatLines(messages, lines, removedIds, purgedIdentities);
  if (next === messages) return;
  messages = next;
  emit();
}

function removeMessage(id: string) {
  removedIds.add(id);
  if (!messages.some((m) => m.id === id)) return;
  messages = messages.filter((m) => m.id !== id);
  emit();
}

function purgeIdentity(identity: string) {
  purgedIdentities.add(identity);
  if (!messages.some((m) => m.identity === identity)) return;
  messages = messages.filter((m) => m.identity !== identity);
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
const getSnapshot = () => messages;

export function useChat() {
  const { localParticipant } = useLocalParticipant();
  const room = useRoomContext();

  // Clear the log when the room changes — messages must not leak between rooms.
  //
  // Keyed on the Room INSTANCE, not `room.name`. The name is empty until the
  // socket connects and filling it in does not re-render, so a hook instance
  // created before connect keeps observing `''` forever. Keying on the name
  // meant the first component to mount AFTER connect (the chat sheet the host
  // opens) rendered with the real name, read that as "the room changed", and
  // wiped a log that already had messages in it — losing exactly the first
  // message, once per session. The Room object is stable from first render and
  // a genuinely different room is a different object.
  useEffect(() => {
    if (!room || currentRoom === room) return;
    currentRoom = room;
    messages = [];
    removedIds = new Set();
    purgedIdentities = new Set();
    memberLooks = new Map();
    emit();
  }, [room]);

  const current = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  // The backlog: what was said before this page connected (a reload, a late
  // join, a reconnect after a network drop). Asked for on every connect, once
  // per Room however many callers there are; the merge dedupes on id.
  const ctx = useContext(HangoutsContext);
  const { livekitToken } = useStreamContext();
  const state = useConnectionState(room);
  const apiBaseUrl = ctx?.apiBaseUrl;
  useEffect(() => {
    if (state !== ConnectionState.Connected || !room?.name || !apiBaseUrl) return;
    const last = backlogAskedAt.get(room) ?? 0;
    if (Date.now() - last < 2000) return;
    backlogAskedAt.set(room, Date.now());
    const token = ctx?.apiClient.getSessionToken();
    let alive = true;
    fetch(`${apiBaseUrl}/rooms/${encodeURIComponent(room.name)}/chat`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => { if (alive && currentRoom === room) mergeBacklog(parseBacklog(body)); })
      .catch(() => { /* an older server, or offline: live chat still works */ });
    return () => { alive = false; };
  }, [state, room, apiBaseUrl, ctx]);

  // Who sent it comes from LiveKit, never from the payload: anyone in the room
  // can publish on this topic (lib/dataTrust.ts). Deletes, purges and system
  // lines count only when the server sent them.
  const onMessage = useCallback((msg: { payload: Uint8Array; from?: DataSender }) => {
    const packet = readChatPacket(msg.payload, msg.from);
    if (!packet) return;
    if (packet.kind === 'delete') removeMessage(packet.id);
    else if (packet.kind === 'purge') purgeIdentity(packet.identity);
    else if (packet.kind === 'member') markMember(packet.id, packet.identity, packet.member);
    else pushMessage(packet.line);
  }, []);

  const { send } = useDataChannel(TOPIC, onMessage);

  const sendMessage = useCallback((text: string) => {
    if (!localParticipant || !text.trim()) return;

    const event = {
      type: 'chat',
      identity: localParticipant.identity,
      name: localParticipant.name || localParticipant.identity,
      text: text.trim(),
      timestamp: Date.now(),
    };

    const payload = new TextEncoder().encode(JSON.stringify(event));
    send(payload, { reliable: true });

    // Echo locally — LiveKit doesn't loop your own data messages back.
    pushMessage({
      id: `${event.identity}-${event.timestamp}`,
      identity: event.identity,
      name: event.name,
      text: event.text,
      timestamp: event.timestamp,
    });

    // The server's copy for the backlog. Fire and forget: chat never waits on
    // it, and an older server without the route just answers 404.
    const roomName = room?.name;
    const token = ctx?.apiClient.getSessionToken();
    if (apiBaseUrl && roomName && (token || livekitToken)) {
      fetch(`${apiBaseUrl}/rooms/${encodeURIComponent(roomName)}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({
          text: event.text,
          timestamp: event.timestamp,
          identity: event.identity,
          name: event.name,
          ...(token ? {} : { livekitToken }),
        }),
      }).catch(() => { /* best effort */ });
    }
  }, [localParticipant, send, room, ctx, apiBaseUrl, livekitToken]);

  return { messages: current, sendMessage };
}

/** Drop one line from everyone's list right away (the moderator who deleted it). */
export function dropChatMessage(id: string): void {
  removeMessage(id);
}

/** Test helper: reset the shared store. */
export function __resetChatStore(): void {
  messages = [];
  currentRoom = null;
  removedIds = new Set();
  purgedIdentities = new Set();
  memberLooks = new Map();
  backlogAskedAt = new WeakMap();
  emit();
}

/** Test helpers: what the shared store does with the server's packets. */
export const __chatStore = {
  push: (m: ChatMessage) => pushMessage(m),
  markMember: (id: string, identity: string, member: MemberLook) => markMember(id, identity, member),
  mergeBacklog: (lines: ChatMessage[]) => mergeBacklog(lines),
  get: () => messages,
};
