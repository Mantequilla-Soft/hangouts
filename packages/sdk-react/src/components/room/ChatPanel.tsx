import { useRef, useEffect, useState, useCallback, useMemo, type CSSProperties } from 'react';
import { useLocalParticipant, useLocalParticipantPermissions, useParticipants, useRoomInfo } from '@livekit/components-react';
import { useChat, dropChatMessage, type ChatMessage } from '../../hooks/useChat.js';
import { useHangoutsContext } from '../../context/HangoutsContext.js';
import { fillLabel, liveLabels, type LiveLabels } from '../../lib/liveLabels.js';
import { PollResult, StreamPollCard } from './StreamPolls.js';
import { usePolls } from '../../hooks/usePolls.js';
import { endedAt, type PollView } from '../../lib/polls.js';
import { useHiveAvatar } from '../../hooks/useHiveAvatar.js';
import { useHostControls } from '../../hooks/useHostControls.js';
import { useModerators } from '../../hooks/useModerators.js';
import { useStreamContext } from './StandaloneWatch.js';
import { hostFromMetadata } from '../../lib/dataTrust.js';
import { chatLook, DEFAULT_STICKERS, ownsStickers, stickerIdOf, stickerText, type PinnedChat } from '../../lib/pointsShop.js';
import { useChannelSupporters, useCosmetics, usePinnedChat, useShopCatalog } from '../../hooks/useShopData.js';
import { useChannelMembership } from '../../hooks/useChannelMembership.js';
import { memberBadgeText, membersOnlyChatOf, nameColor, visibleInChat, type MemberLook } from '../../lib/memberships.js';

const QUICK_EMOJIS = ['👍','❤️','😂','🔥','👏','😮','🙌','💯','🎉','🤔','😎','✋'];

/** Split a message into plain-text and @mention segments for rendering. */
function parseMentions(text: string): Array<{ type: 'text' | 'mention'; value: string }> {
  return text.split(/(@\S+)/).map(part =>
    /^@\S+$/.test(part) ? { type: 'mention', value: part } : { type: 'text', value: part },
  );
}

export interface ChatPanelProps {
  /** Called when the user clicks the collapse button in the chat header. */
  onClose?: () => void;
  /** Anonymous guest. Only a fallback until LiveKit reports this
   *  participant's permissions: guests hold `canPublishData` and CAN chat
   *  (under the name they picked; who sent a line is always the LiveKit
   *  sender, see lib/dataTrust.ts). Use `readOnly` to keep them out. */
  isGuest?: boolean;
  /** Force read-only regardless of the LiveKit publish permission. Use for
   *  watch-page embeds where anonymous viewers may hold a chat-capable guest
   *  token but shouldn't be able to post (e.g. "sign in to chat"). */
  readOnly?: boolean;
  /** Message shown in place of the composer when chat is read-only. */
  readOnlyNotice?: string;
  /** Fired after a message is sent, so an integrator can mirror it elsewhere
   *  (3Speak posts each line as a timecoded Hive comment). Must not throw —
   *  it is intentionally not awaited, so chat never waits on a network call. */
  onMessageSent?: (text: string) => void;
  /** Translated text for the poll card and the raid line (see LiveLabels). */
  liveLabels?: Partial<LiveLabels>;
  /** The running poll or prediction above the messages, on a stream. Default true. */
  showPolls?: boolean;
}

type ModTarget = { identity: string; name: string; messageId?: string };

export interface ChatBubbleProps {
  id: string;
  identity: string;
  name: string;
  text: string;
  /** The local viewer's name, to mark lines that @mention them. */
  localName: string;
  onModerate?: (target: ModTarget) => void;
  /** The room's host: whose sticker set `:st-<id>:` lines need, whose supporters get the mark. */
  host?: string | null;
  /** The host's supporter badges (lower case). */
  supporters?: readonly string[];
  /** The sticker set (GET /points/shop `stickers`). */
  stickers?: Readonly<Record<string, string>>;
  /** A highlighted message (points shop): it stands out. */
  highlight?: boolean;
  /** The author is a member of the room's channel (from the server): a member
   *  badge with their months, and the member colour (over a bought one). */
  member?: MemberLook | null;
  /** The channel's sticker set is its members' (member emotes on). */
  memberEmotes?: boolean;
  liveLabels?: Partial<LiveLabels>;
}

/**
 * One chat line. The author's points shop cosmetics show here: a badge before
 * the name, the name colour, an avatar frame, and a mark for the host's
 * supporters. A line that is exactly `:st-<id>:` is a big sticker when the
 * author owns the host's sticker set, else plain text.
 */
export function ChatBubble({ id, identity, name, text, localName, onModerate, host, supporters, stickers = DEFAULT_STICKERS, highlight = false, member = null, memberEmotes = false, liveLabels: labels }: ChatBubbleProps) {
  const L = liveLabels(labels);
  const avatar = useHiveAvatar(identity, 'small');
  const cosmetics = useCosmetics(identity);
  const look = chatLook(cosmetics);
  const supporter = !!supporters && supporters.includes(identity.toLowerCase());
  const stickerId = stickerIdOf(text, stickers);
  const sticker = stickerId && (ownsStickers(cosmetics, host) || (!!member && memberEmotes)) ? stickers[stickerId] : null;
  const color = nameColor(member, look.color);
  const segments = parseMentions(text);
  // Highlight this bubble if the local user is mentioned (match on display name or identity)
  const isMentioned = localName && segments.some(
    s => s.type === 'mention' && s.value.toLowerCase() === `@${localName.toLowerCase()}`,
  );
  // The colour is mixed with the surface's own name colour (src/styles/points-shop.css),
  // so it stays readable on a light and a dark chat.
  const nameContent = (
    <>
      {look.badge && <span className="hh-chat__badge" aria-hidden="true">{look.badge}</span>}
      {color
        ? <span className="hh-chat__name-tint" style={{ '--hh-tint': color } as CSSProperties}>{name}</span>
        : name}
      {member && (
        <span
          className="hh-chat__member"
          style={member.color ? { '--hh-tint': member.color } as CSSProperties : undefined}
          title={fillLabel(L.memberTitle, { badge: member.badgeName || L.memberBadgeDefault, months: member.months })}
        >
          {memberBadgeText(member, L)}
        </span>
      )}
      {supporter && <span className="hh-chat__supporter" title={L.supporterMark} aria-label={L.supporterMark} role="img">🏅</span>}
    </>
  );

  return (
    <div className={`hh-chat__msg${isMentioned ? ' hh-chat__msg--mentioned' : ''}${highlight ? ' hh-chat__msg--highlight' : ''}${sticker ? ' hh-chat__msg--sticker' : ''}`}>
      <img className={`hh-chat__msg-avatar${look.frameClass ? ` ${look.frameClass}` : ''}`} src={avatar} alt={name} />
      <div className="hh-chat__msg-body">
        {highlight && <span className="hh-chat__highlight-tag">✨ {L.highlightTag}</span>}
        {onModerate ? (
          <button
            type="button"
            className="hh-chat__msg-name hh-chat__msg-name--tappable"
            onClick={() => onModerate({ identity, name, messageId: id })}
            title={`Moderate ${name}`}
          >
            {nameContent}
          </button>
        ) : (
          <span className="hh-chat__msg-name">{nameContent}</span>
        )}
        {sticker ? (
          <span className="hh-chat__sticker" role="img" aria-label={stickerId!}>{sticker}</span>
        ) : (
          <span className="hh-chat__msg-text">
            {segments.map((seg, i) =>
              seg.type === 'mention'
                ? <span key={i} className="hh-chat__mention">{seg.value}</span>
                : seg.value
            )}
          </span>
        )}
      </div>
    </div>
  );
}

const SYSTEM_ICONS = { raid: '🚀', reward: '🎁', bounty: '🎯', bountydone: '🏆', member: '🎉' } as const;

/** A line the server wrote: a raid, a reward redeemed, a bounty put up or done
 *  (a highlight is the viewer's own message, drawn by ChatBubble). */
export function ChatSystemLine({ msg, liveLabels: labels }: { msg: ChatMessage; liveLabels?: Partial<LiveLabels> }) {
  const L = liveLabels(labels);
  const sys = msg.system;
  if (!sys || sys.kind === 'highlight') return null;
  const points = sys.kind === 'bounty' || sys.kind === 'bountydone' ? sys.points.toLocaleString('en-US') : '';
  const text = sys.kind === 'raid' ? fillLabel(L.raidLine, { name: sys.from, count: sys.viewers })
    : sys.kind === 'member' ? fillLabel(L.memberLine, { name: sys.from })
    : sys.kind === 'reward' ? fillLabel(L.rewardLine, { name: sys.from, title: sys.title })
      : fillLabel(sys.kind === 'bounty' ? L.bountyLine : L.bountyDoneLine, { name: sys.from, title: sys.title, points });
  return (
    <div className={`hh-chat__msg hh-chat__msg--system hh-chat__msg--${sys.kind}`} role="status">
      <span className="hh-chat__system-icon" aria-hidden="true">{SYSTEM_ICONS[sys.kind]}</span>
      <span className="hh-chat__msg-text">{text}</span>
    </div>
  );
}

/** The highlighted message pinned on top of the chat until its time is up. */
export function PinnedChatBar({ pin, liveLabels: labels }: { pin: PinnedChat | null; liveLabels?: Partial<LiveLabels> }) {
  const L = liveLabels(labels);
  if (!pin) return null;
  return (
    <div className="hh-chat__pinned" role="status" aria-label={L.pinnedTag}>
      <span className="hh-chat__pinned-tag"><span aria-hidden="true">📌</span> {L.pinnedTag}</span>
      <span className="hh-chat__pinned-line">
        <span className="hh-chat__msg-name hh-chat__pinned-name">@{pin.from}</span> <span className="hh-chat__msg-text hh-chat__pinned-text">{pin.text}</span>
      </span>
    </div>
  );
}

/**
 * Moderation actions for one chatter, opened by tapping their name.
 *
 * Available to the host AND host-appointed moderators. Kick removes them from
 * this stream (they can come back); ban is persistent for the room. Both are
 * destructive and easy to mis-tap on a phone held one-handed while streaming,
 * so ban asks for a second tap to confirm. Granting/revoking moderator is
 * host-only and offered only for signed-in Hive users (who can authenticate
 * their own moderation actions — anonymous guests can't be mods).
 */
function ModerationPopup({ target, roomName, isHost, targetIsMod, onClose }: {
  target: ModTarget;
  roomName: string;
  isHost: boolean;
  targetIsMod: boolean;
  onClose: () => void;
}) {
  const { kick, ban, setModerator, pending } = useHostControls(roomName);
  const { apiBaseUrl, apiClient } = useHangoutsContext();
  // Take one line down for everyone, and out of the server's chat backlog.
  const deleteMessage = async (id: string) => {
    const token = apiClient.getSessionToken();
    const res = await fetch(`${apiBaseUrl}/rooms/${encodeURIComponent(roomName)}/chat/${encodeURIComponent(id)}`, {
      method: 'DELETE', headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok && res.status !== 404) throw new Error('Could not delete the message');
    dropChatMessage(id);
  };
  const [confirmBan, setConfirmBan] = useState(false);
  const [error, setError] = useState('');
  const busy = pending.has(target.identity) || pending.has(target.identity.toLowerCase());
  // Only Hive users (identity === username) can be moderators; guests can't.
  const canManageMods = isHost && !target.identity.startsWith('guest-');

  const run = async (action: () => Promise<void>) => {
    setError('');
    try { await action(); onClose(); }
    catch (err) { setError(err instanceof Error ? err.message : 'That did not work'); }
  };

  return (
    <div className="hh-modsheet" role="dialog" aria-label={`Moderate ${target.name}`}>
      <div className="hh-modsheet__backdrop" onClick={onClose} />
      <div className="hh-modsheet__panel">
        <div className="hh-modsheet__head">
          <strong>@{target.name}</strong>
          <button className="hh-modsheet__close" onClick={onClose} aria-label="Close">✕</button>
        </div>

        {error && <p className="hh-modsheet__error">{error}</p>}

        {target.messageId && (
          <button
            className="hh-modsheet__action"
            disabled={busy}
            onClick={() => void run(() => deleteMessage(target.messageId!))}
          >
            🗑️ Delete this message
            <em>Gone for everyone, also for viewers who join later.</em>
          </button>
        )}

        {canManageMods && (
          <button
            className="hh-modsheet__action"
            disabled={busy}
            onClick={() => void run(() => setModerator(target.identity, !targetIsMod))}
          >
            {targetIsMod ? '🛡️ Remove as moderator' : '🛡️ Make moderator'}
            <em>{targetIsMod
              ? 'They keep chatting but can no longer remove or ban others.'
              : 'Lets them remove and ban disruptive viewers, like you can.'}</em>
          </button>
        )}

        <button
          className="hh-modsheet__action"
          disabled={busy}
          onClick={() => void run(() => kick(target.identity))}
        >
          👢 Remove from this stream
          <em>They can rejoin if they still have the link.</em>
        </button>

        <button
          className={`hh-modsheet__action hh-modsheet__action--danger${confirmBan ? ' is-confirming' : ''}`}
          disabled={busy}
          onClick={() => {
            if (!confirmBan) { setConfirmBan(true); return; }
            void run(() => ban(target.identity));
          }}
        >
          {confirmBan ? '⛔ Tap again to confirm ban' : '⛔ Ban from this room'}
          <em>Blocks them for the rest of the session.</em>
        </button>
      </div>
    </div>
  );
}

export function ChatPanel({ onClose, isGuest = false, readOnly = false, readOnlyNotice, onMessageSent, liveLabels: liveLabelsProp, showPolls = true }: ChatPanelProps = {}) {
  const L = liveLabels(liveLabelsProp);
  const { messages, sendMessage } = useChat();
  const permissions = useLocalParticipantPermissions();
  const { localParticipant } = useLocalParticipant();
  const participants = useParticipants();
  // Moderation is offered only to the stream's host, and never on their own
  // messages. Outside a stream context (a plain conference) there is no host
  // identity, so names stay inert.
  const { hostIdentity, roomName: streamRoom } = useStreamContext();
  const isHost = !!hostIdentity && !!localParticipant
    && localParticipant.identity === hostIdentity;
  // Points shop: the pinned highlight, cosmetics, stickers and supporter marks
  // need the host, also where there is no stream context (the studio).
  const { metadata } = useRoomInfo();
  const host = hostIdentity || hostFromMetadata(metadata) || null;
  const pin = usePinnedChat(metadata);
  const supporters = useChannelSupporters(host);
  const stickers = useShopCatalog()?.stickers ?? DEFAULT_STICKERS;
  // Channel memberships: the member look on lines, members-only chat, member emotes.
  const { membership } = useChannelMembership(host);
  const memberEmotes = !!membership?.perks?.emotes;
  const amMember = !!membership?.you?.member;
  const membersOnly = membersOnlyChatOf(metadata);
  const myStickers = ownsStickers(useCosmetics(localParticipant?.identity), host) || (amMember && memberEmotes);
  // Host-appointed moderators can moderate too (see useModerators).
  const { moderators, isCurrentUserMod } = useModerators();
  const canModerate = isHost || isCurrentUserMod;
  const [modTarget, setModTarget] = useState<ModTarget | null>(null);
  const localIdentity = localParticipant?.identity ?? '';
  const amHost = isHost || (!!host && localIdentity.replace(/~watch$/, '') === host);
  // While only members may chat, everyone else reads (the server refuses their lines too).
  const membersOnlyLocked = membersOnly && !amHost && !isCurrentUserMod && !amMember;
  const canChat = readOnly || membersOnlyLocked ? false : (permissions ? (permissions.canPublishData ?? false) : !isGuest);
  const { apiBaseUrl: chatApi, apiClient: chatClient } = useHangoutsContext();
  const [toggling, setToggling] = useState(false);
  const toggleMembersOnly = async () => {
    const roomName = streamRoom;
    if (!roomName || toggling) return;
    setToggling(true);
    try {
      const token = chatClient.getSessionToken();
      await fetch(`${chatApi}/rooms/${encodeURIComponent(roomName)}/members-only`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ chat: !membersOnly }),
      });
    } catch { /* the room metadata shows what really is */ } finally { setToggling(false); }
  };
  const showMembersToggle = amHost && !!streamRoom && (membersOnly || (!!membership?.enabled && !!membership.perks?.chatOnly));
  // The running poll sits above the messages; finished ones are entries among
  // them, at the time they ended, and stay there (folded after five minutes).
  const polls = usePolls(showPolls && streamRoom ? streamRoom : '', { history: showPolls && !!streamRoom });
  const lines = useMemo(() => {
    type Line = { kind: 'msg'; msg: typeof messages[number] } | { kind: 'poll'; poll: PollView };
    const out: Line[] = [];
    let r = 0;
    const shown = membersOnly
      ? messages.filter((m) => visibleInChat(m, { membersOnly, host, mods: moderators, local: localIdentity }))
      : messages;
    for (const msg of shown) {
      while (r < polls.results.length && endedAt(polls.results[r]) <= msg.timestamp) out.push({ kind: 'poll', poll: polls.results[r++] });
      out.push({ kind: 'msg', msg });
    }
    while (r < polls.results.length) out.push({ kind: 'poll', poll: polls.results[r++] });
    return out;
  }, [messages, polls.results, membersOnly, host, moderators, localIdentity]);

  // The name to match against incoming @mentions for highlight
  const localName = localParticipant
    ? (localParticipant.name || localParticipant.identity)
    : '';

  // Autocomplete: detect a trailing @query in the input
  const [input, setInput] = useState('');
  const [emojiOpen, setEmojiOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);

  const mentionQuery = useMemo(() => {
    const m = input.match(/(?:^|\s)@(\S*)$/);
    return m ? m[1] : null;
  }, [input]);

  const mentionCandidates = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    return participants
      .filter(p => p.identity !== localParticipant?.identity)
      .map(p => ({ identity: p.identity, name: p.name || p.identity }))
      .filter(p => p.name.toLowerCase().includes(q))
      .slice(0, 6);
  }, [mentionQuery, participants, localParticipant]);

  const insertMention = useCallback((name: string) => {
    // Replace the trailing @query with the selected @name
    setInput(prev => prev.replace(/(?:^|(\s))@\S*$/, (_, space) => `${space ?? ''}@${name} `));
    inputRef.current?.focus();
  }, []);

  const insertEmoji = useCallback((emoji: string) => {
    setInput(prev => prev + emoji);
    setEmojiOpen(false);
    inputRef.current?.focus();
  }, []);

  // Mounted only when the chat is visible — the parent (HangoutsRoom)
  // unmounts us when the user collapses the panel via the toggle in the
  // controls bar, so isOpen state lives one level up.
  //
  // Scrolls the message list ITSELF to its newest line. scrollIntoView would
  // also scroll every scrollable ancestor, so on a page that embeds the chat
  // (a watch page) each new message, and every Enter, jerked the page around.
  useEffect(() => {
    const el = messagesRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [messages.length, polls.results.length]);

  // A sticker is a line of its own (`:st-<id>:`), sent at once.
  const sendSticker = (id: string) => {
    const text = stickerText(id);
    sendMessage(text);
    setEmojiOpen(false);
    try { onMessageSent?.(text); } catch { /* integrator's problem, not chat's */ }
  };

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    const text = input.trim();
    if (!text) return;
    sendMessage(input);
    setInput('');
    // Deliberately not awaited: mirroring to Hive is slow and must never hold
    // up the in-stream message.
    try { onMessageSent?.(text); } catch { /* integrator's problem, not chat's */ }
  };

  return (
    <div className="hh-chat">
      {modTarget && streamRoom && (
        <ModerationPopup
          target={modTarget}
          roomName={streamRoom}
          isHost={isHost}
          targetIsMod={moderators.includes(modTarget.identity.toLowerCase())}
          onClose={() => setModTarget(null)}
        />
      )}
      <div className="hh-chat__header">
        <span className="hh-chat__title">Chat</span>
        {membersOnly && !showMembersToggle && <span className="hh-chat__members-only" role="status">🔒 {L.membersOnlyChatOn}</span>}
        {showMembersToggle && (
          <button
            type="button"
            className={`hh-chat__members-toggle${membersOnly ? ' is-on' : ''}`}
            aria-pressed={membersOnly}
            disabled={toggling}
            onClick={() => void toggleMembersOnly()}
            title={membersOnly ? 'Open the chat to everyone again' : 'Only your members can chat'}
          >
            🔒 {L.membersOnlyChatOn}
          </button>
        )}
        {onClose && (
          <button
            className="hh-chat__collapse"
            onClick={onClose}
            aria-label="Collapse chat"
            title="Collapse chat"
          >
            ›
          </button>
        )}
      </div>
      {showPolls && streamRoom && <StreamPollCard roomName={streamRoom} labels={liveLabelsProp} className="hh-chat__poll" polls={polls} showFinished={false} />}
      <PinnedChatBar pin={pin} liveLabels={liveLabelsProp} />
      <div className="hh-chat__messages" ref={messagesRef}>
        {lines.length === 0 && (
          <div className="hh-chat__empty">No messages yet</div>
        )}
        {lines.map((line) => {
          if (line.kind === 'poll') {
            return (
              <div key={`poll-${line.poll.id}`} className="hh-chat__result">
                <PollResult
                  poll={line.poll}
                  labels={liveLabelsProp}
                  myVote={polls.poll?.id === line.poll.id ? polls.myVote : null}
                  myStake={polls.poll?.id === line.poll.id ? polls.myStake : null}
                />
              </div>
            );
          }
          const msg = line.msg;
          return msg.system && msg.system.kind !== 'highlight' ? (
            <ChatSystemLine key={msg.id} msg={msg} liveLabels={liveLabelsProp} />
          ) : (
            <ChatBubble
              key={msg.id}
              id={msg.id}
              identity={msg.identity}
              name={msg.name}
              text={msg.text}
              localName={localName}
              host={host}
              supporters={supporters}
              stickers={stickers}
              highlight={msg.system?.kind === 'highlight'}
              member={msg.member ?? null}
              memberEmotes={memberEmotes}
              liveLabels={liveLabelsProp}
              onModerate={canModerate && msg.identity !== hostIdentity && msg.identity !== localParticipant?.identity ? setModTarget : undefined}
            />
          );
        })}
      </div>
      {!canChat ? (
        /* An EMPTY notice means "render nothing" — `??` only falls back on
           undefined, so passing '' previously produced an empty prompt box
           that still carried its border and read as an input field. */
        readOnlyNotice === '' && !membersOnlyLocked ? null : (
          <div className="hh-chat__guest-prompt">
            {membersOnlyLocked && !readOnly ? L.membersOnlyChat : (readOnlyNotice ?? '🔒 Sign in with Hive to chat.')}
          </div>
        )
      ) : (
        <div className="hh-chat__compose">
          {mentionCandidates.length > 0 && (
            <div className="hh-chat__mention-tray">
              {mentionCandidates.map(p => (
                <button
                  key={p.identity}
                  type="button"
                  className="hh-chat__mention-candidate"
                  onClick={() => insertMention(p.name)}
                >
                  @{p.name}
                </button>
              ))}
            </div>
          )}
          {emojiOpen && myStickers && (
            <div className="hh-chat__emoji-tray hh-chat__sticker-tray" role="group" aria-label={L.stickersRow}>
              {Object.entries(stickers).map(([id, e]) => (
                <button
                  key={id}
                  className="hh-chat__emoji-btn hh-chat__sticker-btn"
                  onClick={() => sendSticker(id)}
                  type="button"
                  aria-label={id}
                  title={stickerText(id)}
                >
                  {e}
                </button>
              ))}
            </div>
          )}
          {emojiOpen && (
            <div className="hh-chat__emoji-tray">
              {QUICK_EMOJIS.map(e => (
                <button
                  key={e}
                  className="hh-chat__emoji-btn"
                  onClick={() => insertEmoji(e)}
                  type="button"
                  aria-label={e}
                >
                  {e}
                </button>
              ))}
            </div>
          )}
          <form className="hh-chat__input-row" onSubmit={handleSend}>
            <button
              type="button"
              className="hh-chat__emoji-toggle"
              onClick={() => setEmojiOpen(v => !v)}
              aria-label="Emoji"
              title="Emoji"
            >
              😊
            </button>
            <input
              ref={inputRef}
              className="hh-chat__input"
              type="text"
              placeholder="Say something..."
              value={input}
              onChange={(e) => setInput(e.target.value)}
            />
            <button className="hh-btn hh-btn--primary hh-btn--small" type="submit" disabled={!input.trim()}>
              Send
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
