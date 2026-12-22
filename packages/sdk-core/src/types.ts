/** Visibility / access tier the host picked when creating the room. */
export type RoomVisibility = 'public' | 'hive-internal' | 'unlisted';

/** Room mode picked at creation:
 *  - `conference` (default): classic multi-participant hangout.
 *  - `standalone`: one-man livestream studio — only the host publishes a
 *    client-composited program feed; everyone else is a watch-only viewer
 *    with chat. */
export type RoomMode = 'conference' | 'standalone';

export interface BoostConfig {
  enabled: boolean;
  minBoostUsd: number;
  creatorPayoutAccount?: string;
  /** Unlisted rooms only: what a Hive boost's memo names instead of the room.
   *  The memo is on chain, and an unlisted room's name is its link. */
  memoRoom?: string;
}

export type BoostRejectReason =
  | 'invalid_memo'
  | 'invalid_asset'
  | 'room_not_found'
  | 'below_minimum'
  | 'invalid_destination'
  | 'duplicate_transfer'
  | 'payout_failed'
  | 'internal_error';

export interface BoostEvent {
  type: 'boost';
  id: string;
  room: string;
  sender: string;
  displayName?: string;
  message: string;
  amount: string;
  /** POINTS: paid with channel points (no money moved, nobody paid). */
  asset: 'HIVE' | 'HBD' | 'POINTS';
  usdAmount: number;
  feeAmount: string;
  payoutAmount: string;
  recipient: string;
  txId: string;
  blockNum: number;
  timestamp: number;
  /** Set by the server when the amount was below the host's minBoostUsd floor.
   *  Clients suppress the overlay card but show a badged entry in history. */
  belowMinimum?: boolean;
}

export interface Room {
  name: string;
  title: string;
  host: string;
  description?: string;
  backgroundImage?: string;
  numParticipants?: number;
  maxParticipants?: number;
  createdAt: string;
  /** Hostname of the site that created this room (e.g. "3speak.tv").
   *  Set by the server from the create request's Origin header.
   *  Use to pick share URLs that drop recipients back into the same surface. */
  origin?: string;
  /** `public` (default) — listed and open to guests; `hive-internal` —
   *  listed but Hive-only (no guest listeners); `unlisted` — hidden
   *  from the lobby, link-only, guests still allowed. Optional; pre-
   *  existing rooms behave as `public`. */
  visibility?: RoomVisibility;
  /** BCP-47 language tag shown in the room list. */
  language?: string;
  /** Boost/superchat configuration for this room. */
  boost?: BoostConfig;
  /** `conference` (default) or `standalone` one-man livestream.
   *  Optional; pre-existing rooms behave as `conference`. */
  mode?: RoomMode;
  /** Feed-post details for a standalone stream (composed in the studio's
   *  post editor). Title falls back to `title`. */
  post?: StreamPost;
}

/** Feed-post details attached to a standalone stream. */
export interface StreamPost {
  title?: string;
  thumbnail?: string;
  description?: string;
  tags?: string[];
}

export interface CreateRoomResponse {
  room: Room;
  token: string;
  isPremium?: boolean;
}

export interface JoinRoomResponse {
  token: string;
  roomName: string;
  identity: string;
  isHost: boolean;
  isPremium?: boolean;
  /**
   * True when the participant is an unauthenticated guest. The server
   * stamps `guest-{random}` identities. A guest joins without media
   * publishing, but its token has `canPublishData`, so it can chat and
   * raise a hand (and could publish anything on any data topic: the SDK's
   * listeners check the LiveKit sender, see the integrator guide).
   */
  isGuest?: boolean;
  /**
   * True when the host (or the on-air co-host) joined from a second device
   * while their first device is still connected: this device gets a
   * watch-only `<user>~watch` identity so it does not kick the broadcasting
   * one off the stream. Joining again after that device left takes over.
   */
  liveElsewhere?: boolean;
}

export interface AuthSession {
  token: string;
  username: string;
}

export interface ChallengeResponse {
  challenge: string;
  expires: number;
}

export type ParticipantRole = 'host' | 'speaker' | 'listener';

export interface HandRaiseEvent {
  type: 'hand_raise';
  raised: boolean;
  identity: string;
  timestamp: number;
}

export interface DataMessage {
  type: string;
  [key: string]: unknown;
}

export type RecordingMode = 'audio' | 'video';
export type RecordingLayout = 'speaker' | 'grid' | 'single';

export interface RecordingStartResponse {
  egressId: string;
  status: string;
  filepath: string;
  mode: RecordingMode;
  layout: RecordingLayout;
}

export interface RecordingStopResponse {
  egressId: string;
  status: string;
  filePath: string;
  duration: number;
  mode: RecordingMode;
  layout: RecordingLayout;
  /** Set for video recordings — token used by GET /record/file/:token. */
  downloadToken?: string;
}

export interface RecordingStatusResponse {
  recording: boolean;
  egressId?: string;
  mode?: RecordingMode;
  layout?: RecordingLayout;
}

export interface RecordingLayoutResponse {
  egressId: string;
  layout: RecordingLayout;
}

/** Audio recording upload response (audio.3speak.tv → IPFS). */
export interface RecordingUploadResponse {
  success: boolean;
  permlink: string;
  cid: string;
  playUrl: string;
}

/** Result of fetching the recorded MP4 from the server. */
export interface RecordingFileResult {
  blob: Blob;
  filename: string;
  duration: number;
  size: number;
}

/** `custom`: the host's own RTMP server (Restream.io, Kick, ...); its stream key is the whole rtmp(s) URL, server and key. */
export type StreamPlatform = 'youtube' | 'twitch' | 'custom';

export interface StreamStartResponse {
  egressId: string;
  status: string;
  platform: StreamPlatform;
}

export interface StreamStopResponse {
  egressId: string;
  status: string;
}

export interface StreamStatusResponse {
  streaming: boolean;
  egressId: string | null;
}

// Event scheduling

export type EventStatus = 'scheduled' | 'live' | 'ended' | 'cancelled';
export type EventVisibility = 'public' | 'unlisted';

export interface HangoutsEvent {
  id: string;
  title: string;
  description?: string;
  hostUsername: string;
  scheduledAt: string;
  coverImage?: string;
  tags?: string[];
  attendees: string[];
  attendeeCount: number;
  status: EventStatus;
  roomName?: string;
  visibility: EventVisibility;
  createdAt: string;
  updatedAt: string;
}

export interface CreateEventInput {
  title: string;
  description?: string;
  scheduledAt: string;
  coverImage?: string;
  tags?: string[];
  visibility?: EventVisibility;
}

export interface UpdateEventInput {
  title?: string;
  description?: string;
  scheduledAt?: string;
  coverImage?: string;
  tags?: string[];
  visibility?: EventVisibility;
}

export interface UserPresence {
  online: boolean;
  roomName?: string;
  roomTitle?: string;
  role?: 'host' | 'speaker' | 'listener';
}

export interface StartEventResponse {
  event: HangoutsEvent;
  room: Room;
  token: string;
  isPremium?: boolean;
}

// Games

export interface GameInfo {
  id: string;
  name: string;
  description: string;
  minPlayers: number;
  maxPlayers: number;
}

export interface ActiveGame {
  gameId: string;
  participants: string[];
  startedAt: number;
  state: unknown;
  boardState?: unknown;
  isSpectator?: boolean;
  /** Server wall-clock at response time, for client clock-skew correction. */
  serverTime?: number;
}

export interface GameStartResponse {
  gameId: string;
  participants: string[];
  startedAt: number;
}

export interface GameActionResponse {
  ended: boolean;
}

/** Data channel messages received on the "game" topic. */
export type GameMessage =
  | { type: 'game:started'; gameId: string; participants: string[]; broadcast: unknown }
  | { type: 'game:state'; payload: unknown }
  | { type: 'game:broadcast'; payload: unknown }
  | { type: 'game:feedback'; message: string }
  | { type: 'game:ended'; gameId?: string; players?: string[]; startedAt?: number; endedAt?: number; duration?: number; result?: unknown };

/** Final snapshot delivered to the onGameEnd prop on <HangoutsRoom>. */
export interface GameResultPayload {
  /** Plugin identifier: 'chess' | 'fast-draw' | 'word-guess'. */
  gameId: string;
  /** Hive usernames of everyone who played (not spectators). */
  players: string[];
  /** Unix ms timestamp when the game started. */
  startedAt: number;
  /** Unix ms timestamp when the game ended. */
  endedAt: number;
  /** Duration in seconds. */
  duration: number;
  /** Game-specific final state. Cast to ChessGameResult or FastDrawGameResult based on gameId. */
  result: unknown;
}

/** Chess result shape inside GameResultPayload.result when gameId === 'chess'. */
export interface ChessGameResult {
  fen: string;
  players: { w: string; b: string };
  turn: 'w' | 'b' | null;
  status: 'playing' | 'checkmate' | 'resigned' | 'draw' | 'stalemate';
  winner: string | null;
  moveHistory: string[];
}

/** Fast Draw result shape inside GameResultPayload.result when gameId === 'fast-draw'. */
export interface FastDrawGameResult {
  phase: 'drawing' | 'reveal' | 'game_over';
  theme: string;
  winners: string[];
  scores: Record<string, number>;
  roundNumber: number;
  drawer: string;
  revealedWord: string | null;
}

/** One finisher's row in a Word Guess leaderboard, in finish order. */
export interface WordGuessLeaderboardEntry {
  identity: string;
  /** 1-indexed finish order. */
  place: number;
  word: string;
  solveTimeMs: number;
  wrongAttempts: number;
}

/** Word Guess result shape inside GameResultPayload.result when gameId === 'word-guess'. */
export interface WordGuessGameResult {
  theme: string;
  playerCount: number;
  /** Every participant's word, full reveal — including anyone who never finished if the host ended the round early. */
  words: Record<string, string>;
  /** Only participants who finished, in finish order — may be shorter than `words` if the round ended early. */
  leaderboard: WordGuessLeaderboardEntry[];
}

export interface WordCollection {
  id: string;
  name: string;
  wordCount: number;
}

/** A WHIP ingress: what OBS / ffmpeg / a hardware encoder needs to publish. */
export interface WhipIngressInfo {
  ingressId: string;
  /** Paste this WHOLE url into OBS's WHIP output — the stream key is the last
   *  path segment, so no bearer token is needed. */
  whipUrl: string;
  streamKey: string;
  /** The ingress joins the room under this identity (`obs-ingress-<room>`). */
  participantIdentity: string;
}

/**
 * The streamer's GPU relay server for OBS (GET /gpu-relay/status). Only on a
 * server that has the relay on; `eligible` says whether it is on for this
 * streamer. Until the server is `ready`, OBS goes straight to the ingress.
 */
export interface GpuRelayStatus {
  enabled: boolean;
  eligible: boolean;
  state: 'off' | 'idle' | 'starting' | 'ready' | 'live' | 'failed';
  /** When the current state began (ms since epoch). */
  since: number | null;
  gpu: string | null;
  /** Where the server is, as its host says ("Spain, ES"). */
  location: string | null;
  /** 'nvenc' (the GPU) or 'x264' (CPU). */
  encoder: string | null;
  /** Why it failed (no_offer, boot_timeout, ...). */
  error: string | null;
  /** Minutes until an unused ready server is switched off. */
  idleMinutesLeft: number | null;
}

export interface StartWhipIngressOptions {
  /**
   * Re-encode the incoming stream to VP8 instead of forwarding OBS's H.264
   * untouched. Defaults to true on the server, and you almost certainly want
   * it: plenty of Firefox builds offer only VP8/VP9/AV1, and the SFU then
   * cannot bind an H.264 track at all — the host sees a permanently black
   * source. Pass false only if you know every viewer can receive H.264.
   */
  transcode?: boolean;
}

/** 3Speak Pro / premium status for one account. */
export interface PremiumStatus {
  username: string;
  premium: boolean;
  /** 'subs' (on-chain subscription), 'testing' (free trial), 'manual', or null. */
  premium_source: string | null;
  /** ISO timestamp, or null for perpetual/manual grants. */
  premium_expires_at: string | null;
  /** Sticky ISO timestamp of the user's one-and-only free-trial claim. */
  testing_started: string | null;
  /** Whether this deployment offers the free trial at all. Clients should use
   *  this instead of their own flag, so the button can never be shown when the
   *  server would only 403 it. */
  testing_available: boolean;
  testing_hours: number;
}

export interface PremiumSubscriber {
  username: string;
  premium_source: string | null;
  premium_expires_at: string | null;
}

export interface StartProTrialResponse {
  ok: true;
  /** ISO timestamp when the trial lapses. */
  expiresAt: string;
  hours: number;
}
