import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useConnectionState, useLocalParticipant, useParticipants, useRoomInfo, useTracks } from '@livekit/components-react';
import { ConnectionQuality, ConnectionState, ParticipantEvent, Track, type RemoteTrackPublication } from 'livekit-client';
import { useHangoutsContext } from '../../context/HangoutsContext.js';
import { usePremiumStatus } from '../../hooks/usePremiumStatus.js';
import { useWhipIngress } from '../../hooks/useWhipIngress.js';
import { useGpuRelay } from '../../hooks/useGpuRelay.js';
import { GpuRelayStatusLine } from './GpuRelayStatusLine.js';
import type { GpuRelayLabels } from '../../lib/gpuRelay.js';
import { useUndecodableVideo } from '../../lib/undecodableVideo.js';
import { PhoneScreenSourceDialog, DEFAULT_PHONE_SCREEN_LABELS, type PhoneScreenSourceLabels } from './PhoneScreenSourceDialog.js';
import { useHandRaise } from '../../hooks/useHandRaise.js';
import { useHostControls } from '../../hooks/useHostControls.js';
import { ChatPanel } from './ChatPanel.js';
import { AUTO_VOD_KEY, AUTO_VOD_DEFAULT, ALLOW_CLIPS_KEY, readPref, writePref } from '../../utils/streamRecordingPrefs.js';
import { resolveStreamCap, FREE_STREAM_CAP_LABEL } from '../../lib/streamLimits.js';
import { readPostDraft, writePostDraft } from '../../lib/postDraft.js';
import { readStudioSetup, writeStudioSetup, saveStudioFile, deleteStudioFile, loadStudioFiles } from '../../lib/studioSetup.js';
import { isChromium } from '../../lib/browser.js';
import { PHONE_STUDIO_QUERY, useIsMobile } from '../../hooks/useIsMobile.js';
// The SDK's OWN chat hook — NOT LiveKit's. ChatPanel speaks this protocol; the
// two are different transports and don't see each other's messages.
import { useChat } from '../../hooks/useChat.js';
import { MobileSheet } from './MobileSheet.js';
import {
  IconAspect, IconAudio, IconBoost, IconChat, IconCheck, IconFlipCamera, IconGuest, IconLens,
  IconBroadcast, IconPause, IconPlay, IconPost, IconRotate, IconShare, IconStop, IconZoomIn, IconZoomOut,
} from './StudioIcons.js';
import { BoostOverlay } from './BoostOverlay.js';
import { useBoostStore } from '../../hooks/useBoosts.js';
import { useRoomBoost, useGoalCelebration } from '../../hooks/useRoomBoost.js';
import { useBoostAlerts } from '../../hooks/useBoostAlerts.js';
import { boostAmountText, boostTier, boostTierColorVar, pickPinnedBoosts, readBoostConfig, parseRoomMeta } from '../../lib/boostGoals.js';
import { playBoostChime } from '../../lib/boostChime.js';
import { StreamBoostGoal } from './StreamBoostGoal.js';
import { nodeIn } from '../../lib/audioNodeCache.js';
import { BoostSettingsPanel } from './BoostSettingsPanel.js';
import { StudioLivePanel, IconLive } from './StudioLivePanel.js';
import { BattlePanel, BattleInviteCard } from './BattlePanel.js';
import { StreamBattleBar } from './StreamBattleBar.js';
import { useStudioBattle } from '../../hooks/useBattle.js';
import { battleTiles, coverCrop, drawBattleLayer, type BattleRect } from '../../lib/battleLayout.js';
import { useStreaming } from '../../hooks/useStreaming.js';
import { StreamingPanel, StopStreamingPanel } from './StreamingPanel.js';
import { useDvr } from '../../hooks/useDvr.js';
// H17 overlays, H19 phone version, H20 stream health (each in its own module).
import { OverlayLayerList, FadeTransition, type FrameInfo, type OutputShape } from '../../lib/studioOverlays.js';
import { useStudioOverlays } from '../../hooks/useStudioOverlays.js';
import { StudioOverlaysPanel } from './StudioOverlaysPanel.js';
import {
  formatZoom, lensMatchesFacing, lensWidthRank, listLenses, loadLensPrefs, renameLens, saveLensPrefs, SOFT_ZOOM, stepZoom,
  toggleFavLens, type Facing, type LensPrefs, type ZoomRange,
} from '../../lib/cameraLenses.js';
import { useVerticalOutput } from '../../hooks/useVerticalOutput.js';
import { VerticalCropBox, VerticalSettings } from './VerticalCropBox.js';
import { STUDIO_PROGRAM_TRACK, STUDIO_VERTICAL_TRACK, followTarget, sceneRegions } from '../../lib/verticalCrop.js';
import { useStreamHealth } from '../../hooks/useStreamHealth.js';
import { StreamHealthPanel, StreamHealthDetails, StreamHealthRailButton } from './StreamHealthPanel.js';
import { StudioSubtabs } from './StudioSubtabs.js';
import { useStudioCaptions, type StudioCaptionsOptions } from '../../hooks/useStudioCaptions.js';
import { LiveCaptionsToggle } from './LiveCaptionsToggle.js';
import type { CaptionCue } from '../../lib/liveCaptions.js';
import { useStreamExtra } from '../../hooks/useShopData.js';
import { useReadAloud } from '../../hooks/useReadAloud.js';
import { readAloudOn } from '../../lib/pointsShop.js';
import { shopLabels as resolveShopLabels, type ShopLabels } from '../../lib/shopLabels.js';
import { BuyStreamTimeButton, ReadAloudAlerts } from './ShopHostPanels.js';

/** Program canvas resolution — every scene composites into this fixed
 *  16:9 frame, and this exact frame is what gets published. */
const CANVAS_W = 1280;
const CANVAS_H = 720;
const PIP_MARGIN = 20;
const SPLIT_BAR = 6;
const MAX_MEDIA_BYTES = 100 * 1024 * 1024;
const MAX_GIF_FRAMES = 300;
const MAX_SHARES = 4;
const MAX_TAGS = 10;

/** Remembered device choices — a host who picked the back camera or a USB-C
 *  mic last time should not have to pick again every stream. */
const CAM_FACING_KEY = 'hh-studio-cam-facing';
const CAM_MIRROR_KEY = 'hh-studio-cam-mirror';
const MIC_DEVICE_KEY = 'hh-studio-mic-device';
const ORIENTATION_KEY = 'hh-studio-orientation';
/** A phone's stream shape (upright / sideways), its own key: the desktop one
 *  is about the desktop studio. */
const PHONE_SHAPE_KEY = 'hh-studio-phone-shape';
const phoneShapeIsPortrait = () => {
  try { return localStorage.getItem(PHONE_SHAPE_KEY) !== 'landscape'; } catch { return true; }
};
const CAM_DEVICE_KEY = 'hh-studio-cam-device';
/** Quarter-turns needed to bring each sensor upright, per facing.
 *  Sensor mounting varies by device AND between the front/back sensors of the
 *  same phone, and nothing in the Web API reports it — so this is remembered
 *  per camera and correctable by the host. */
const CAM_ROTATION_KEY = 'hh-studio-cam-rotation';

/** Android exposes audio ROUTES as separate inputs. "Speakerphone" is an
 *  output route, useless as a capture source, so it's hidden; "Headset
 *  earpiece" is whatever is plugged in or paired, which reads better as a
 *  plain "External device". */
const HIDDEN_AUDIO_INPUT = /speakerphone/i;
function micLabel(label: string, index: number): string {
  if (/headset\s*earpiece/i.test(label)) return 'External device';
  return label || `Microphone ${index + 1}`;
}

/** Streamer source-quality tiers — cap both RESOLUTION (the published program
 *  canvas is sized to width×height) and bitrate/framerate. Non-premium is
 *  capped at `medium` (480p); premium unlocks `high` (720p). */
const STREAM_QUALITY = {
  low: { label: '360p · ~0.6 Mbps', width: 640, height: 360, maxBitrate: 600_000, maxFramerate: 30 },
  medium: { label: '480p · ~1.2 Mbps', width: 854, height: 480, maxBitrate: 1_200_000, maxFramerate: 30 },
  high: { label: '720p · ~2.5 Mbps', width: 1280, height: 720, maxBitrate: 2_500_000, maxFramerate: 30 },
} as const;
type StreamQuality = keyof typeof STREAM_QUALITY;

/** Broadcast-quality options for the mobile picker popup — label, a compact
 *  value for the header button, and a one-line explanation. */
const QUALITY_OPTIONS: { value: StreamQuality; label: string; short: string; desc: string; pro?: boolean }[] = [
  { value: 'low', label: 'Low · 360p', short: '360p', desc: 'Lightest on data and battery — best on a weak connection.' },
  { value: 'medium', label: 'Medium · 480p', short: '480p', desc: 'A balance of clarity and bandwidth. Recommended for most streams.' },
  { value: 'high', label: 'High · 720p', short: '720p', desc: 'Sharpest picture, but needs the most upload. 3Speak Pro only.', pro: true },
];
/** How the encoder gives ground when it can't hold both — the mobile popup. */
const PRIORITY_OPTIONS: { value: RTCDegradationPreference; label: string; desc: string }[] = [
  { value: 'maintain-framerate', label: 'Smooth motion', desc: 'Keep movement fluid; let the picture soften if your phone can’t keep up.' },
  { value: 'balanced', label: 'Balanced', desc: 'Let the encoder trade sharpness against smoothness on its own.' },
  { value: 'maintain-resolution', label: 'Sharp image', desc: 'Keep the picture crisp; let the frame rate dip under load.' },
];

/** Audio-mixer key for the collab guest. The one source kept OUT of the guest's
 *  mix-minus monitor bus, so they don't hear themselves. Mirrors the local
 *  GUEST_SOURCE_ID (defined inside the component) but is needed up here by the
 *  audio-graph helpers. */
const GUEST_SOURCE_KEY = 'guest';
/** Audio-mixer key for the other host in a live battle. Like the guest, kept
 *  out of the mix-minus monitor, which is what the other studio plays. */
const BATTLE_SOURCE_KEY = 'battle';
/** Name of the published mix-minus track the on-air guest listens to. */
const HOST_MONITOR_TRACK = 'host-monitor';
/** How long to keep a DISCONNECTED collab guest's slot + grant before giving up
 *  on them. A phone dropping (airplane mode / tunnel) disconnects them from the
 *  room, but the approval persists in room metadata so they reconnect straight
 *  back on air — as long as we haven't demoted them in the meantime. */
const GUEST_DROP_GRACE_MS = 120_000;

/** Layout scene — independent of which SOURCE is selected. */
export type StudioSceneId = 'cam' | 'fullscreen' | 'overlay' | 'split' | 'splitv';
/** Camera placement: <vertical><horizontal>, v = t|c|b, h = l|c|r.
 *  'cc' centres it outright. Legacy values (tl/tr/bl/br) still parse. */
export type PipCorner =
  | 'tl' | 'tc' | 'tr'
  | 'cl' | 'cc' | 'cr'
  | 'bl' | 'bc' | 'br';
type SourceKey = `share:${string}` | `media:${string}`;
type StreamState = 'standby' | 'live' | 'paused';

const SCENES: Array<{ id: StudioSceneId; label: string; hint: string }> = [
  { id: 'cam', label: 'Camera', hint: 'Fullscreen camera' },
  { id: 'fullscreen', label: 'Fullscreen', hint: 'The selected source, fullscreen — switch sources in the list below' },
  { id: 'overlay', label: 'Cam overlay', hint: 'The selected source with your camera on top — drag it to a corner, resize with the handle' },
  { id: 'split', label: 'Split', hint: 'Selected source and camera side by side — drag the spacer' },
  // Portrait's split: a side-by-side pair in a 9:16 frame gives two slivers,
  // so a vertical stack is the only usable shape — and it's the natural one
  // for a guest collab (you on top, them underneath).
  { id: 'splitv', label: 'Stacked', hint: 'Selected source and camera in equal halves, one above the other' },
];

/** How the camera PiP is masked. A square at 50% corner radius IS a circle,
 *  so there's no separate circle shape. */
type CamShape = 'rect' | 'square';

interface SceneParams {
  scene: StudioSceneId;
  source: SourceKey | null;
  pipCorner: PipCorner;
  pipSize: number;
  splitRatio: number;
  /** Feed labels — only the draw loop needs these, so callers that just want
   *  geometry (pipRect) can omit them. */
  hostName?: string;
  guestName?: string | null;
  camShape: CamShape;
  /** 0-50 — percentage of the short edge used as the corner radius. */
  camRadius: number;
  /** 1-3 — how far the camera image is zoomed INSIDE the mask. */
  camZoom: number;
  /** -1..1 — pan the image inside the mask (0 = centred). */
  camPanX: number;
  camPanY: number;
}

interface MediaEntry {
  id: string;
  name: string;
  kind: 'image' | 'gif' | 'video';
  url: string;
  img?: HTMLImageElement;
  video?: HTMLVideoElement;
  gif?: { frames: Array<{ bmp: ImageBitmap; end: number }>; total: number; startedAt: number };
  audioNode?: MediaElementAudioSourceNode;
}
interface MediaListItem { id: string; name: string; kind: MediaEntry['kind']; url: string; }

interface ShareEntry {
  id: string;
  label: string;
  stream: MediaStream;
  video: HTMLVideoElement;
  audioSrc?: MediaStreamAudioSourceNode;
  gainNode?: GainNode;
  analyser?: AnalyserNode;
  hasAudio: boolean;
  /** Kept for OBS so a lost attach can be re-made without waiting for a
   *  track event — see the self-heal in drawSourceInto. */
  reattach?: (el: HTMLVideoElement) => void;
}
interface ShareListItem { id: string; label: string; hasAudio: boolean; gain: number; muted: boolean; }

/** Remembers the camera mask look (shape / corner radius / zoom). */
const CAM_MASK_KEY = 'hh-studio-cam-mask';


/** Set once the host has acknowledged the non-Chromium compatibility notice. */
const BROWSER_WARN_KEY = 'hh-studio-browser-warned';

/** A looping audio clip added via Add source → Sound → Audio file. */
interface SoundEntry {
  id: string;
  label: string;
  el: HTMLAudioElement;
  gainNode: GainNode;
  analyser: AnalyserNode;
}
interface SoundListItem { id: string; label: string; gain: number; muted: boolean; playing: boolean; loop: boolean; }

type Drawable = HTMLVideoElement | HTMLImageElement | ImageBitmap;

function dimsOf(s: Drawable): { w: number; h: number } {
  if (s instanceof HTMLVideoElement) return { w: s.videoWidth, h: s.videoHeight };
  if (typeof ImageBitmap !== 'undefined' && s instanceof ImageBitmap) return { w: s.width, h: s.height };
  const img = s as HTMLImageElement;
  return { w: img.naturalWidth, h: img.naturalHeight };
}
function drawCover(ctx: CanvasRenderingContext2D, s: Drawable, x: number, y: number, w: number, h: number) {
  const { w: vw, h: vh } = dimsOf(s);
  if (!vw || !vh) return;
  const scale = Math.max(w / vw, h / vh);
  const sw = w / scale, sh = h / scale;
  ctx.drawImage(s, (vw - sw) / 2, (vh - sh) / 2, sw, sh, x, y, w, h);
}
/** drawCover, but zoomed: a larger zoom samples a SMALLER centred region of
 *  the source, so the subject fills more of the mask. */
function drawCoverZoom(
  ctx: CanvasRenderingContext2D, s: Drawable,
  x: number, y: number, w: number, h: number,
  zoom: number, panX = 0, panY = 0,
) {
  const { w: vw, h: vh } = dimsOf(s);
  if (!vw || !vh) return;
  const scale = Math.max(w / vw, h / vh) * Math.max(1, zoom);
  const sw = w / scale, sh = h / scale;
  // Slack is whatever the crop leaves over on each axis; pan spends it.
  // Note a 16:9 camera in a SQUARE mask has horizontal slack even at zoom 1,
  // so panning is useful without zooming.
  const slackX = Math.max(0, (vw - sw) / 2);
  const slackY = Math.max(0, (vh - sh) / 2);
  const sx = Math.min(vw - sw, Math.max(0, slackX + panX * slackX));
  const sy = Math.min(vh - sh, Math.max(0, slackY + panY * slackY));
  ctx.drawImage(s, sx, sy, sw, sh, x, y, w, h);
}

/**
 * Fit a source whose aspect doesn't match the target, filling the leftover with
 * a blurred blow-up of the same frame — the treatment Reels/TikTok use.
 *
 * Phones routinely refuse a portrait capture and hand back a landscape frame
 * (1280×720 even when 720×1280 was requested). Covering a 9:16 canvas from that
 * samples barely 31% of the sensor width, so the shot looks permanently zoomed
 * in. Fitting instead keeps the WHOLE camera image visible at zoom 1, and the
 * blurred backdrop means no dead black bars.
 *
 * `zoom` scales the fitted image: 1 shows everything, higher crops in.
 */
function drawFitWithBackdrop(
  ctx: CanvasRenderingContext2D, s: Drawable,
  x: number, y: number, w: number, h: number, zoom = 1,
) {
  const { w: vw, h: vh } = dimsOf(s);
  if (!vw || !vh) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();

  // Backdrop: cover + blur, slightly overscanned so the blur's soft edge never
  // reveals the canvas behind it.
  ctx.filter = 'blur(28px)';
  const pad = Math.max(w, h) * 0.06;
  drawCover(ctx, s, x - pad, y - pad, w + pad * 2, h + pad * 2);
  ctx.filter = 'none';

  // Foreground: the real image, whole at zoom 1.
  const scale = Math.min(w / vw, h / vh) * Math.max(1, zoom);
  const dw = vw * scale, dh = vh * scale;
  ctx.drawImage(s, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
  ctx.restore();
}

/**
 * Draw a sideways sensor frame upright, filling the target.
 *
 * Android camera sensors are mounted landscape, so the raw frame is rotated
 * relative to an upright phone. Firefox rotates it for you (it reports a
 * 1920×824 track but hands the element 824×1920); Chrome does not, which is
 * why Chrome looked landscape while Firefox looked correct ON THE SAME DEVICE.
 *
 * Rotating here recovers the full frame: a 1920×1080 sensor frame becomes
 * 1080×1920, which is exactly 9:16 — it fills a portrait canvas with NO crop
 * and no letterboxing. Back sensors are typically mounted at 90°, front ones
 * at 270°, hence the direction depending on `facing`.
 */
function drawRotatedCover(
  ctx: CanvasRenderingContext2D, s: Drawable,
  w: number, h: number, quarterTurns: number, zoom = 1,
) {
  const { w: vw, h: vh } = dimsOf(s);
  if (!vw || !vh) return;
  const swaps = Math.abs(quarterTurns) % 2 === 1;
  ctx.save();
  ctx.translate(w / 2, h / 2);
  ctx.rotate((quarterTurns * Math.PI) / 2);
  // An odd quarter turn swaps the source's axes, so cover against the swapped
  // dimensions; an even one (180°) keeps them.
  const scale = swaps
    ? Math.max(w / vh, h / vw) * Math.max(1, zoom)
    : Math.max(w / vw, h / vh) * Math.max(1, zoom);
  const dw = vw * scale, dh = vh * scale;
  ctx.drawImage(s, -dw / 2, -dh / 2, dw, dh);
  ctx.restore();
}

function drawContain(ctx: CanvasRenderingContext2D, s: Drawable, x: number, y: number, w: number, h: number) {
  const { w: vw, h: vh } = dimsOf(s);
  if (!vw || !vh) return;
  const scale = Math.min(w / vw, h / vh);
  const dw = vw * scale, dh = vh * scale;
  ctx.drawImage(s, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
}
/** Wrap `text` to `maxW`, returning at most `maxLines` lines (last one ellipsed). */
function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxW: number, maxLines: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (ctx.measureText(next).width <= maxW) { line = next; continue; }
    if (line) lines.push(line);
    line = word;
    if (lines.length >= maxLines) { line = ''; break; }
  }
  if (lines.length < maxLines && line) lines.push(line);
  if (lines.length === maxLines && line && lines[maxLines - 1] !== line) {
    let last = lines[maxLines - 1];
    while (last.length > 1 && ctx.measureText(`${last}…`).width > maxW) last = last.slice(0, -1);
    lines[maxLines - 1] = `${last}…`;
  }
  return lines;
}

/**
 * A boost, drawn INTO the program canvas.
 *
 * Boosts used to exist only as a DOM overlay, which meant they were absent from
 * the recording and from any player that isn't our own watch page — the person
 * who paid got nothing in the VOD. Compositing them makes them part of the
 * picture everywhere the picture goes.
 */
/**
 * A theme token (`--hh-primary`) as a colour canvas understands: rendered
 * through a probe element so `var()` chains and `color-mix()` from a skin come
 * back as plain rgb(). Empty when it can't be resolved.
 */
function resolveTokenColor(host: HTMLElement, token: string): string {
  try {
    const probe = document.createElement('span');
    probe.style.cssText = `position:absolute;visibility:hidden;pointer-events:none;color:var(${token})`;
    host.appendChild(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color || '';
  } catch {
    return '';
  }
}

/** How a boost card is drawn: its tier (null = tiers off, the classic card)
 *  and the tier's accent colour, resolved from the theme tokens. */
export interface BoostCardStyle {
  level: number | null;
  accent: string;
}

/** Border width multiplier and title size multiplier, per tier. */
const TIER_WEIGHT = [1, 1.5, 2.2, 3.2];
const TIER_TITLE = [1, 1, 1.06, 1.14];

function drawBoostCard(
  ctx: CanvasRenderingContext2D,
  boost: { displayName?: string; sender: string; message: string; amount: string; asset: string },
  x: number, y: number, w: number,
  style: BoostCardStyle = { level: null, accent: '' },
): number {
  const lvl = style.level;
  const pad = Math.round(w * 0.022);
  const titlePx = Math.max(15, Math.round(w * 0.028 * (lvl === null ? 1 : TIER_TITLE[lvl] ?? 1)));
  const bodyPx = Math.max(14, Math.round(w * 0.025));
  const innerW = w - pad * 2;

  ctx.save();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.font = `600 ${bodyPx}px system-ui, -apple-system, "Segoe UI", sans-serif`;
  // The whole message. Capped at 140 characters by both the dialog and the
  // server, so the card can't run away — and truncating something someone paid
  // to say is the one thing this card must not do.
  const lines = wrapLines(ctx, boost.message, innerW, 6);
  const boxH = pad * 2 + titlePx + (lines.length ? lines.length * (bodyPx * 1.3) + bodyPx * 0.35 : 0);

  const r = Math.min(14, boxH / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + boxH, r);
  ctx.arcTo(x + w, y + boxH, x, y + boxH, r);
  ctx.arcTo(x, y + boxH, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
  ctx.fillStyle = 'rgba(13, 13, 18, 0.88)';
  ctx.fill();
  // Tiers: the accent comes from the theme token for the tier, and the bigger
  // tiers get a heavier frame, so they read apart even where a skin maps two
  // tokens to one colour. Tiers off (or no colour resolved): the classic card.
  const tiered = lvl !== null && !!style.accent;
  ctx.strokeStyle = tiered ? style.accent : 'rgba(227, 19, 55, 0.75)';
  ctx.lineWidth = Math.max(1, Math.round(w * 0.0022 * (tiered ? TIER_WEIGHT[lvl] ?? 1 : 1)));
  ctx.stroke();

  ctx.font = `800 ${titlePx}px system-ui, -apple-system, "Segoe UI", sans-serif`;
  // The smallest tier keeps a white title (its muted token would be too faint
  // over video); the others take their accent.
  ctx.fillStyle = tiered ? (lvl === 0 ? '#fff' : style.accent) : '#ff5a6e';
  const title = `\u{1F680} @${boost.displayName || boost.sender}`;
  ctx.fillText(title, x + pad, y + pad + titlePx * 0.85);
  const amount = boostAmountText(boost);
  const amtW = ctx.measureText(amount).width;
  ctx.fillStyle = '#fff';
  ctx.fillText(amount, x + w - pad - amtW, y + pad + titlePx * 0.85);

  ctx.font = `600 ${bodyPx}px system-ui, -apple-system, "Segoe UI", sans-serif`;
  ctx.fillStyle = 'rgba(255,255,255,0.92)';
  lines.forEach((ln, i) => {
    ctx.fillText(ln, x + pad, y + pad + titlePx + bodyPx * 0.35 + (i + 1) * (bodyPx * 1.3) - bodyPx * 0.3);
  });
  ctx.restore();
  return boxH;
}

/**
 * Name chip in the bottom-left of a region, so viewers can tell who is who in a
 * two-up shot. Sized off the region rather than the canvas: the same tag has to
 * read in a full-width strip and in half a portrait frame.
 */
function drawNameTag(
  ctx: CanvasRenderingContext2D, name: string,
  x: number, y: number, w: number, h: number,
  place: 'top' | 'bottom' = 'bottom',
) {
  if (!name || w < 80 || h < 60) return;   // no room — a clipped tag is worse than none
  const fontPx = Math.max(14, Math.round(Math.min(w, h) * 0.045));
  const padX = Math.round(fontPx * 0.6);
  const padY = Math.round(fontPx * 0.38);
  const margin = Math.round(fontPx * 0.7);
  ctx.save();
  ctx.font = `600 ${fontPx}px system-ui, -apple-system, "Segoe UI", sans-serif`;
  // Set BOTH explicitly. drawPlaceholder/drawSlate set textAlign='center' and
  // never restore it, so inheriting it centred this label on the chip's left
  // edge — the text sat outside its own background.
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  const label = `@${name}`;
  const textW = ctx.measureText(label).width;
  const boxW = textW + padX * 2;
  const boxH = fontPx + padY * 2;
  // Horizontally centred within this region (a guest split), so each person's
  // name sits under the middle of their own half rather than off to one edge.
  const bx = x + Math.round((w - boxW) / 2);
  const by = place === 'top' ? y + margin : y + h - margin - boxH;
  const r = Math.min(boxH / 2, 12);
  ctx.beginPath();
  ctx.moveTo(bx + r, by);
  ctx.arcTo(bx + boxW, by, bx + boxW, by + boxH, r);
  ctx.arcTo(bx + boxW, by + boxH, bx, by + boxH, r);
  ctx.arcTo(bx, by + boxH, bx, by, r);
  ctx.arcTo(bx, by, bx + boxW, by, r);
  ctx.closePath();
  ctx.fillStyle = 'rgba(0,0,0,0.55)';
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.fillText(label, bx + padX, by + padY + fontPx * 0.82);
  ctx.restore();
}

function drawPlaceholder(ctx: CanvasRenderingContext2D, text: string, sub: string, x: number, y: number, w: number, h: number) {
  // Neutral dark ground and grey text: no tint, so it reads as "nothing here
  // yet" in any integrator's theme.
  ctx.fillStyle = '#111111';
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = '#a3a3a3';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `700 ${Math.max(16, Math.round(w / 32))}px Roboto, system-ui, sans-serif`;
  ctx.fillText(text, x + w / 2, y + h / 2 - 14);
  if (sub) {
    ctx.fillStyle = '#737373';
    ctx.font = `${Math.max(12, Math.round(w / 52))}px Roboto, system-ui, sans-serif`;
    ctx.fillText(sub, x + w / 2, y + h / 2 + 16);
  }
}
function drawSlate(ctx: CanvasRenderingContext2D, w: number, h: number, title: string, now: number, kind: 'soon' | 'brb', opts?: { headline?: string }) {
  // Scale font sizes off the height so the slate reads the same at any
  // published resolution.
  const k = h / 720;
  /** Shrink a font until the text fits `maxW`. Sizing purely off height blew
   *  the headline far past the edges in portrait (h=1280 → a 114px headline on
   *  a 720px-wide canvas), which is why "STARTING SOON" was clipped. */
  const fitFont = (weight: number, basePx: number, text: string, maxW: number) => {
    let size = Math.round(basePx * k);
    ctx.font = `${weight} ${size}px system-ui, sans-serif`;
    const width = ctx.measureText(text).width;
    if (width > maxW && width > 0) {
      size = Math.max(10, Math.floor((size * maxW) / width));
      ctx.font = `${weight} ${size}px system-ui, sans-serif`;
    }
    return size;
  };
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, '#12121e');
  grad.addColorStop(1, '#08080f');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);
  // The host's own Be right back message (Overlays panel) replaces the default.
  const headline = opts?.headline || (kind === 'soon' ? 'STARTING SOON' : "WE'LL BE RIGHT BACK");
  const dotColor = kind === 'soon' ? '227, 19, 55' : '241, 196, 15';
  const pulse = 0.55 + 0.45 * Math.sin(now / 500);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  // Leave room for the pulsing dot and a margin on both sides.
  const headSize = fitFont(800, kind === 'soon' ? 64 : 56, headline, w * 0.74);
  // Offsets follow the FITTED size, so the dot stays glued to the text.
  const dotGap = headSize * 0.53;
  const dotR = headSize * 0.19;
  ctx.fillStyle = '#e8e8f0';
  ctx.fillText(headline, w / 2 + dotGap / 2, h / 2 - 20 * k);
  ctx.fillStyle = `rgba(${dotColor}, ${pulse.toFixed(3)})`;
  ctx.beginPath();
  const textW = ctx.measureText(headline).width;
  ctx.arc(w / 2 + dotGap / 2 - textW / 2 - dotGap, h / 2 - 20 * k, dotR, 0, Math.PI * 2);
  ctx.fill();
  if (title) {
    fitFont(500, 30, title, w * 0.86);
    ctx.fillStyle = '#8a8a9a';
    ctx.fillText(title, w / 2, h / 2 + 44 * k);
  }
}
async function decodeAnimatedImage(file: File): Promise<{ frames: Array<{ bmp: ImageBitmap; end: number }>; total: number } | null> {
  interface ImageDecoderLike {
    tracks: { ready: Promise<void>; selectedTrack: { frameCount: number } | null };
    decode(opts: { frameIndex: number }): Promise<{ image: VideoFrame }>;
    close(): void;
  }
  const Ctor = (globalThis as unknown as {
    ImageDecoder?: { new (init: { data: ArrayBuffer; type: string }): ImageDecoderLike; isTypeSupported?(type: string): Promise<boolean>; };
  }).ImageDecoder;
  if (!Ctor) return null;
  try {
    if (Ctor.isTypeSupported && !(await Ctor.isTypeSupported(file.type))) return null;
    const decoder = new Ctor({ data: await file.arrayBuffer(), type: file.type });
    await decoder.tracks.ready;
    const track = decoder.tracks.selectedTrack;
    if (!track || track.frameCount <= 1) { decoder.close(); return null; }
    const count = Math.min(track.frameCount, MAX_GIF_FRAMES);
    const frames: Array<{ bmp: ImageBitmap; end: number }> = [];
    let total = 0;
    for (let i = 0; i < count; i++) {
      const { image } = await decoder.decode({ frameIndex: i });
      total += (image.duration ? image.duration / 1000 : 100) || 100;
      const bmp = await createImageBitmap(image);
      image.close();
      frames.push({ bmp, end: total });
    }
    decoder.close();
    return { frames, total };
  } catch { return null; }
}
function pipRect(p: SceneParams) {
  const w0 = p.pipSize * CANVAS_W;
  const h = (w0 * 9) / 16;
  // A square mask makes the BOX square (side = the 16:9 height) rather than
  // leaving dead space inside a wider box — so it still sits PIP_MARGIN from
  // the edge instead of appearing inset.
  const w = p.camShape === 'square' ? h : w0;
  const v = (p.pipCorner || 'br')[0];
  const hz = (p.pipCorner || 'br')[1];
  const x = hz === 'l' ? PIP_MARGIN
    : hz === 'c' ? (CANVAS_W - w) / 2
    : CANVAS_W - w - PIP_MARGIN;
  const y = v === 't' ? PIP_MARGIN
    : v === 'c' ? (CANVAS_H - h) / 2
    : CANVAS_H - h - PIP_MARGIN;
  return { x, y, w, h };
}
/**
 * Map an RMS level onto 0..1 for the meters.
 *
 * Full scale is 0 dBFS — i.e. the top of the meter means ACTUAL clipping. The
 * old mapping topped out at −6 dBFS, so ordinary speech peaking at −12..−6 sat
 * in the red and looked like it was clipping when it wasn't.
 *
 * With a −60 dB floor: −20 → 0.67 (green), −15 → 0.75, −6 → 0.90 (amber/red
 * edge), 0 → 1.0 (red).
 */
function rmsToLevel(rms: number): number {
  const db = 20 * Math.log10(rms || 1e-8);
  const lvl = (db + 60) / 60;
  if (lvl < 0.06) return 0;
  return Math.max(0, Math.min(1, lvl));
}
/** Free-tier watermark, baked into the composite (top-left). Drawn last so
 *  it sits above everything, and burned into the published pixels so viewers
 *  can't strip it. Scales off the canvas height. */
function drawWatermark(
  ctx: CanvasRenderingContext2D, w: number, h: number,
  logo?: HTMLImageElement | null,
  opts?: { align?: 'left' | 'right'; scale?: number },
) {
  const align = opts?.align ?? 'left';
  const scale = opts?.scale ?? 1;
  const k = h / 720;
  const margin = Math.round(16 * k);
  // Real logo image (integrator-provided). A tainting/broken image has
  // naturalWidth 0 → skip it and fall through to the text mark.
  if (logo && logo.complete && logo.naturalWidth > 0) {
    const lh = Math.round(h * 0.06 * scale);
    const lw = Math.round(lh * (logo.naturalWidth / logo.naturalHeight));
    const lx = align === 'right' ? w - margin - lw : margin;
    ctx.save();
    ctx.globalAlpha = 0.9;
    ctx.drawImage(logo, lx, margin, lw, lh);
    ctx.restore();
    return;
  }
  const font = Math.round(26 * k * scale);
  const padX = Math.round(14 * k * scale);
  const padY = Math.round(9 * k * scale);
  ctx.save();
  ctx.font = `800 ${font}px system-ui, -apple-system, sans-serif`;
  ctx.textBaseline = 'middle';
  const label = '3Speak';
  const tri = font * 0.7;
  const gap = font * 0.35;
  const textW = ctx.measureText(label).width;
  const boxW = padX * 2 + tri + gap + textW;
  const boxH = font + padY * 2;
  const x = align === 'right' ? w - margin - boxW : margin, y = margin;
  ctx.globalAlpha = 0.5;
  ctx.fillStyle = '#000';
  if (typeof ctx.roundRect === 'function') { ctx.beginPath(); ctx.roundRect(x, y, boxW, boxH, boxH / 2); ctx.fill(); }
  else ctx.fillRect(x, y, boxW, boxH);
  ctx.globalAlpha = 0.95;
  const cy = y + boxH / 2;
  const tx = x + padX;
  ctx.fillStyle = '#e31337';
  ctx.beginPath();
  ctx.moveTo(tx, cy - tri * 0.55);
  ctx.lineTo(tx + tri, cy);
  ctx.lineTo(tx, cy + tri * 0.55);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.fillText(label, tx + tri + gap, cy + k);
  ctx.restore();
}
function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  const pad = (n: number) => n.toString().padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

function looksLikeId(s: string): boolean {
  if (!s) return true;
  if (s.includes('://')) return true;
  if (/^[0-9a-f]{16,}$/i.test(s)) return true;
  if (/^[0-9a-f-]{32,}$/i.test(s)) return true;
  return false;
}
async function uploadImage(file: File, apiKey: string): Promise<string> {
  const formData = new FormData();
  formData.append('image', file);
  const res = await fetch('https://images.3speak.tv/upload', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: formData,
  });
  const data = await res.json() as { success: boolean; url: string };
  if (!data.success || !data.url) throw new Error('Image upload failed');
  return data.url;
}
/** Tiny markdown → HTML for the description preview (escaped first). */
function renderMarkdown(md: string): string {
  let h = md.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  h = h
    .replace(/^### (.*)$/gm, '<h3>$1</h3>')
    .replace(/^## (.*)$/gm, '<h2>$1</h2>')
    .replace(/^# (.*)$/gm, '<h1>$1</h1>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/`(.+?)`/g, '<code>$1</code>')
    .replace(/\[(.+?)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/^\s*[-*] (.*)$/gm, '<li>$1</li>');
  h = h.replace(/(<li>[\s\S]*?<\/li>)/g, '<ul>$1</ul>');
  h = h.split(/\n{2,}/).map((block) =>
    /^<(h\d|ul|li)/.test(block.trim()) ? block : `<p>${block.replace(/\n/g, '<br/>')}</p>`,
  ).join('');
  return h;
}

/** What the studio hands the integrator when a recording is ready to publish. */
export interface StreamVodResult {
  roomName: string;
  /** Present when the SERVER is publishing the VOD itself (the normal path):
   *  the integrator polls this URL for progress instead of getting a blob. */
  publishStatusUrl?: string;
  /** Legacy client-side path — the file to publish. Absent for server-side. */
  blob?: Blob;
  filename?: string;
  duration?: number;
  size?: number;
  /** Live captions the host ran during the recording, timed from its start,
   *  for the replay's subtitles. Absent when captions were off. */
  captions?: { lang: string; cues: CaptionCue[] };
}

export interface StandaloneStudioProps {
  roomName: string;
  title: string;
  onEndRoom: () => void;
  shareUrl?: string | null;
  /** Premium OVERRIDE. Video recording, clipping, the 4h cap and the
   *  watermark-free stream are Pro-only — the same gate the conference egress
   *  enforces. Leave unset: the SDK resolves premium itself from the hangouts
   *  API. Pass a boolean only to force the answer (e.g. from the create/join
   *  response, which already carries `isPremium`). */
  isPremium?: boolean;
  /** @deprecated No longer called. Recording is entirely server-side now; the
   *  studio no longer captures a file in the browser, so there's nothing to
   *  hand off. Kept for API compatibility. */
  onVideoHandoff?: (file: { blob: Blob; filename: string; duration: number; size: number }) => void;
  /** Logo image URL burned into non-premium streams (top-left watermark).
   *  Integrator-provided so each site brands its own free tier. MUST be
   *  same-origin or CORS-enabled — a tainting image is ignored (falls back
   *  to a text mark) so it can never break the canvas capture. When unset,
   *  the free-tier mark is text. */
  watermarkLogoUrl?: string;
  /** Pre-fill the post composer (title/description/thumbnail/tags) — e.g.
   *  from the create-room inputs, or a previously-saved stream post. */
  initialPost?: { title?: string; description?: string; thumbnail?: string; tags?: string[] };
  /** Fired ONCE, the first time the host hits "Start Stream" (standby → live).
   *  Carries the host's LATEST post-composer details so the integrator's
   *  announcement reflects edits made in the studio (not the create-time
   *  values). Use it to defer side effects — e.g. posting the Hive
   *  announcement — until the stream is actually broadcasting, not at room
   *  creation. Not re-fired on pause/resume. */
  /** `orientation` is the composited output's shape, not the host's screen —
   *  the integrator uses it to describe the stream in its Hive announcement. */
  onStreamStart?: (post?: { title?: string; description?: string; thumbnail?: string; tags?: string[]; orientation?: 'landscape' | 'vertical' }) => void;
  /** Extra controls rendered at the bottom of the post-composer tab — e.g. a
   *  3Speak community / payout / beneficiaries picker for the Hive
   *  announcement. Editable right up until the host hits Start. */
  renderPostExtras?: React.ReactNode;
  /** Unlisted streams are never announced, so the post editor is pointless. */
  isUnlisted?: boolean;
  /** Close the studio (leave, WITHOUT ending the room). Renders an ✕ in the
   *  header; the studio confirms before calling it. */
  onClose?: () => void;
  /** Pro only: when the host ticks "Replace stream with a VOD", the studio
   *  records the whole broadcast automatically and hands the finished file
   *  here the moment they end the stream (before the room is torn down), so
   *  the integrator can publish it as the session's video-on-demand — now via
   *  a status URL the server publishes behind, not a blob. */
  onStreamVod?: (file: StreamVodResult) => void;
  /** False when the integrator has nothing for the VOD to replace (e.g. the
   *  host turned the Hive announcement off). Hides the "replace the stream
   *  with a video" option and stops it taking effect. Default true. */
  canPublishVod?: boolean;
  /** Base host for the OBS **output** (browser-source) URL a streamer pastes
   *  into OBS to pull their own stream in — same page the rooms use. */
  obsBaseUrl?: string;
  /** Text of the "Phone or tablet screen" source (menu item and dialog), for
   *  translation. English by default. */
  phoneSourceLabels?: Partial<PhoneScreenSourceLabels>;
  /** Offer live captions (host opt-in): the integrator's speech-to-text for
   *  the host's mic, sent to viewers on the data channel. See useStudioCaptions. */
  captions?: StudioCaptionsOptions;
  /** The points shop's text (host panels, read-aloud, extra stream time), for
   *  translation. English by default (see ShopLabels). */
  shopLabels?: Partial<ShopLabels>;
  /** Text of the GPU relay line in the OBS dialog (GpuRelayStatusLine), for
   *  translation. English by default. */
  gpuRelayLabels?: Partial<GpuRelayLabels>;
}


/** The studio's right-rail panels, top to bottom in the vertical tab strip. */
type RailTab = 'chat' | 'post' | 'live' | 'overlays' | 'boosts' | 'health' | 'settings';
const RAIL_TABS: { id: RailTab; icon: string; label: string; title: string }[] = [
  { id: 'chat', icon: '💬', label: 'Chat', title: 'Chat' },
  { id: 'post', icon: '📝', label: 'Post', title: 'The announcement post' },
  { id: 'live', icon: '📊', label: 'Live', title: 'Polls, predictions and raids' },
  { id: 'overlays', icon: 'Aa', label: 'Overlays', title: 'Lower third, ticker, countdown, be right back' },
  { id: 'boosts', icon: '🚀', label: 'Boosts', title: 'Boosts: goal, history, alerts, amounts' },
  { id: 'health', icon: '📶', label: 'Health', title: 'Stream health: upload, frame rate, loss, Auto quality' },
  { id: 'settings', icon: '⚙️', label: 'Settings', title: 'Stream settings' },
];

/** Set in this browser once OBS's H.264 could not be shown here: its OBS
 *  address is re-encoded (VP8) from then on. */
const OBS_VP8_KEY = 'hh-obs-vp8';
function obsNeedsVp8(): boolean {
  try { return localStorage.getItem(OBS_VP8_KEY) === '1'; } catch { return false; }
}
function rememberObsNeedsVp8(): void {
  try { localStorage.setItem(OBS_VP8_KEY, '1'); } catch { /* private mode: asks again next time */ }
}

export function StandaloneStudio({ roomName, title, onEndRoom, shareUrl, isPremium: isPremiumOverride, watermarkLogoUrl, initialPost, onStreamStart, renderPostExtras, onClose, onStreamVod, canPublishVod = true, isUnlisted = false, obsBaseUrl = 'https://hangout.3speak.tv', phoneSourceLabels, captions, shopLabels, gpuRelayLabels }: StandaloneStudioProps) {
  // Resolves itself unless the integrator forces it. Starts false, so the
  // free-tier watermark and the short cap apply until premium is confirmed —
  // erring the safe way for a gate that's also enforced server-side.
  const { isPremium: resolvedPremium } = usePremiumStatus(undefined, { enabled: isPremiumOverride === undefined });
  const isPremium = isPremiumOverride ?? resolvedPremium;

  const { localParticipant } = useLocalParticipant();
  const localParticipantRef = useRef(localParticipant);
  localParticipantRef.current = localParticipant;
  const connectionState = useConnectionState();

  // Host upload/connection health. Surfaced so the streamer can tell when a
  // problem is THEIR link (viewers buffering) versus something they'd fix in
  // the mixer — LiveKit's own quality estimate for the local publisher.
  const [connQuality, setConnQuality] = useState<ConnectionQuality>(ConnectionQuality.Unknown);
  useEffect(() => {
    const lp = localParticipant;
    if (!lp) return undefined;
    const sync = () => setConnQuality(lp.connectionQuality);
    sync();
    lp.on(ParticipantEvent.ConnectionQualityChanged, sync);
    return () => { lp.off(ParticipantEvent.ConnectionQualityChanged, sync); };
  }, [localParticipant]);

  const participants = useParticipants();
  const { imageServerApiKey, apiClient, apiBaseUrl, livekitServerUrl, username: setupUser } = useHangoutsContext();
  // The host's last studio setup (lib/studioSetup), as the starting values
  // below when the host is already known at the first render. The restore
  // effect ("restore the last setup") applies it again once the username is
  // there, and brings back the scene and the media/sound files.
  const savedSetup = useMemo(() => readStudioSetup(setupUser), []);  // eslint-disable-line react-hooks/exhaustive-deps
  const savedNum = (v: unknown, lo: number, hi: number, dflt: number) =>
    (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : dflt);
  // OBS/WHIP ingest goes through the SDK hook rather than a hand-rolled fetch,
  // so integrators get the same path we do. The hook keeps the raw-fetch
  // fallback for older bundled cores.
  const { start: startWhipIngress, error: whipError } = useWhipIngress(roomName);
  const watermarkLogoRef = useRef<HTMLImageElement | null>(null);

  // Raw authed PATCH — used for the stream's post + broadcast endpoints so
  // they DON'T depend on the bundled apiClient having those (newer) methods.
  // Only needs apiBaseUrl + getSessionToken, present in every core version;
  // this sidesteps the recurring "method is not a function" stale-bundle trap.
  const authedPost = useCallback(async (path: string, body: unknown = {}) => {
    const token = apiClient.getSessionToken?.();
    const res = await fetch(`${apiBaseUrl.replace(/\/$/, '')}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      // Always send a body: declaring application/json with an EMPTY body makes
      // Fastify's JSON parser fail with "Body cannot be empty".
      body: JSON.stringify(body ?? {}),
    });
    if (!res.ok) {
      const e = await res.json().catch(() => ({})) as { message?: string };
      throw new Error(e.message || `HTTP ${res.status}`);
    }
    return res.json();
  }, [apiBaseUrl, apiClient]);

  const authedPatch = useCallback(async (path: string, body: unknown) => {
    const token = apiClient.getSessionToken?.();
    const res = await fetch(`${apiBaseUrl.replace(/\/$/, '')}${path}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const e = await res.json().catch(() => ({})) as { message?: string };
      throw new Error(e.message || `HTTP ${res.status}`);
    }
    return res.json();
  }, [apiBaseUrl, apiClient]);

  // ---- scene + source ----------------------------------------------------
  const [scene, setScene] = useState<StudioSceneId>('cam');
  const [source, setSource] = useState<SourceKey | null>(null);
  // The camera's whole look — mask shape, corner radius, zoom, and where the
  // host last dragged/resized the PiP — persisted together so framing survives
  // a reload.
  const camLookInit = (() => {
    const clamp = (n: unknown, lo: number, hi: number, dflt: number) =>
      typeof n === 'number' && Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
    try {
      const raw = window.localStorage.getItem(CAM_MASK_KEY);
      const v = raw ? JSON.parse(raw) as Record<string, unknown> : null;
      const corner = v?.corner;
      const valid: PipCorner[] = ['tl', 'tc', 'tr', 'cl', 'cc', 'cr', 'bl', 'bc', 'br'];
      // Old saves may hold shape:'circle' — that's now square @ 50% corners.
      const wasCircle = v?.shape === 'circle';
      return {
        shape: (wasCircle || v?.shape === 'square') ? 'square' as CamShape : 'rect' as CamShape,
        radius: wasCircle ? 50 : clamp(v?.radius, 0, 50, 8),
        zoom: clamp(v?.zoom, 1, 3, 1),
        panX: clamp(v?.panX, -1, 1, 0),
        panY: clamp(v?.panY, -1, 1, 0),
        corner: valid.includes(corner as PipCorner) ? corner as PipCorner : 'br' as PipCorner,
        size: clamp(v?.size, 0.08, 1, 0.24),
      };
    } catch {
      return { shape: 'rect' as CamShape, radius: 8, zoom: 1, panX: 0, panY: 0, corner: 'br' as PipCorner, size: 0.24 };
    }
  })();
  const [pipCorner, setPipCorner] = useState<PipCorner>(camLookInit.corner);
  const [pipSize, setPipSize] = useState(camLookInit.size);
  const [splitRatio, setSplitRatio] = useState(() => savedNum(savedSetup.splitRatio, 0.15, 0.85, 0.5));
  const [camShape, setCamShape] = useState<CamShape>(camLookInit.shape);
  const [camRadius, setCamRadius] = useState(camLookInit.radius);
  const [camZoom, setCamZoom] = useState(camLookInit.zoom);
  const [camPanX, setCamPanX] = useState(camLookInit.panX);
  const [camPanY, setCamPanY] = useState(camLookInit.panY);
  // Collapsed by default — it's fine-tuning, not something you touch every stream.
  const [camLookOpen, setCamLookOpen] = useState(false);
  const paramsRef = useRef<SceneParams>({
    scene, source, pipCorner, pipSize, splitRatio, camShape, camRadius, camZoom, camPanX, camPanY,
    hostName: '', guestName: null,
  });

  useEffect(() => {
    try {
      window.localStorage.setItem(CAM_MASK_KEY, JSON.stringify({
        shape: camShape, radius: camRadius, zoom: camZoom,
        panX: camPanX, panY: camPanY,
        corner: pipCorner, size: pipSize,
      }));
    } catch { /* non-critical */ }
  }, [camShape, camRadius, camZoom, camPanX, camPanY, pipCorner, pipSize]);

  // Names shown on each feed in a two-up shot. Refs because the draw loop is
  // bound once and must not re-bind when a guest arrives or leaves.
  // Boosts are burned into the PROGRAM canvas so they survive into the stream
  // and the VOD. A ref, because the draw loop binds once.
  const boostList = useBoostStore();
  const boostsRef = useRef<typeof boostList>([]);
  boostsRef.current = boostList;
  const hostNameRef = useRef('');
  const guestNameRef = useRef<string | null>(null);
  hostNameRef.current = localParticipant?.name || localParticipant?.identity || '';
  paramsRef.current = {
    scene, source, pipCorner, pipSize, splitRatio, camShape, camRadius, camZoom, camPanX, camPanY,
    hostName: hostNameRef.current, guestName: guestNameRef.current,
  };

  // ---- stream lifecycle --------------------------------------------------
  const [streamState, setStreamState] = useState<StreamState>('standby');
  const streamStateRef = useRef<StreamState>('standby');
  const titleRef = useRef(title);
  titleRef.current = title;
  // Non-premium streams carry a baked-in watermark. Ref so the rAF draw
  // loop always reads the current value without re-binding.
  const showWatermarkRef = useRef(!isPremium);
  showWatermarkRef.current = !isPremium;

  // Load the integrator's watermark logo (non-premium only). crossOrigin
  // 'anonymous' means a cross-origin logo without CORS simply fails to load
  // (naturalWidth 0) → drawWatermark falls back to text, never tainting the
  // canvas (which would break captureStream).
  useEffect(() => {
    if (isPremium || !watermarkLogoUrl) { watermarkLogoRef.current = null; return undefined; }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => { watermarkLogoRef.current = img; };
    img.onerror = () => { watermarkLogoRef.current = null; };
    img.src = watermarkLogoUrl;
    return () => { watermarkLogoRef.current = null; };
  }, [isPremium, watermarkLogoUrl]);

  // ---- sources -----------------------------------------------------------
  const [camOn, setCamOn] = useState(false);
  const [shares, setShares] = useState<ShareListItem[]>([]);
  const [mediaItems, setMediaItems] = useState<MediaListItem[]>([]);
  const [sounds, setSounds] = useState<SoundListItem[]>([]);
  const [micOn, setMicOn] = useState(false);
  const [micMuted, setMicMuted] = useState(false);
  const [micGain, setMicGain] = useState(() => savedNum(savedSetup.micGain, 0, 1.5, 1));
  const [mediaGain, setMediaGain] = useState(() => savedNum(savedSetup.mediaGain, 0, 1.5, 1));
  const [mediaMuted, setMediaMuted] = useState(() => savedSetup.mediaMuted === true);
  const [auxDevices, setAuxDevices] = useState<Array<{ deviceId: string; label: string }>>([]);
  const [auxDeviceId, setAuxDeviceId] = useState('');
  const [auxGain, setAuxGain] = useState(() => savedNum(savedSetup.auxGain, 0, 1.5, 1));
  const [auxMuted, setAuxMuted] = useState(() => savedSetup.auxMuted === true);
  const [mediaError, setMediaError] = useState('');
  // Boost settings, changeable mid-stream: on/off, the minimum to show a boost
  // on screen, the payout account. Read live from the room metadata, so the
  // button and the panel follow what the server stored (the panel's save goes
  // through PATCH /rooms/:name/boost, which updates that metadata).
  const roomInfo = useRoomInfo();
  const boostConfig = useMemo(() => readBoostConfig(parseRoomMeta(roomInfo.metadata)), [roomInfo.metadata]);
  const boostsOff = boostConfig?.enabled === false;
  const boostConfigForPanel = useMemo(
    () => (boostConfig ? { ...boostConfig, enabled: boostConfig.enabled ?? true, minBoostUsd: boostConfig.minBoostUsd ?? 0 } : undefined),
    [boostConfig],
  );
  // Goal, tiers and alerts (Boost settings). Alerts play here, on the host's
  // own speakers: a chime per boost, optionally read aloud, and a run of notes
  // when the goal is reached.
  const roomBoost = useRoomBoost();
  const boostTiersRef = useRef(roomBoost.tiersOn);
  boostTiersRef.current = roomBoost.tiersOn;
  useBoostAlerts(boostList, roomBoost.alerts);
  // Read-aloud messages viewers bought with points: spoken when the host reads
  // boosts aloud (whatever the boost minimum) and has not switched them off.
  const shopText = useMemo(() => resolveShopLabels(shopLabels), [shopLabels]);
  const readAlouds = useReadAloud(
    { tts: roomBoost.alerts.tts, readAloud: readAloudOn(roomBoost.alerts) },
    { speechTemplate: shopText.readAloudSpeech },
  );
  useGoalCelebration(roomBoost.stats, roomBoost.loaded, () => {
    if (roomBoost.alerts.sound) playBoostChime('goal');
  });
  const [copied, setCopied] = useState(false);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  // OBS / external encoder ingest (WHIP).
  const [obsInfo, setObsInfo] = useState<{ whipUrl: string } | null>(null);
  const [obsOpen, setObsOpen] = useState(false);
  // The WHIP ingress serves two sources: OBS (Pro) and a phone or tablet
  // screen through a broadcast app (free). One slot, so one kind at a time.
  const [externalKind, setExternalKind] = useState<'obs' | 'phone'>('obs');
  const externalKindRef = useRef<'obs' | 'phone'>('obs');
  const phoneLabels = { ...DEFAULT_PHONE_SCREEN_LABELS, ...phoneSourceLabels };
  const [obsBusy, setObsBusy] = useState(false);
  const [obsError, setObsError] = useState('');
  const [obsLive, setObsLive] = useState(false);
  // GPU relay (lib/gpuRelay.ts): the host's GPU server for OBS, where the
  // server has the relay on for them. Read once (is it on for this host?),
  // kept current while the OBS dialog is open or OBS is connected.
  const gpuRelay = useGpuRelay({ apiBaseUrl, token: apiClient.getSessionToken?.(), active: obsOpen || obsLive });
  // This browser couldn't show OBS's H.264 as it is, so the OBS address was
  // swapped for a re-encoded (VP8) one: the dialog asks for the new address.
  const [obsSwitched, setObsSwitched] = useState(false);
  // Bumped to force the OBS-detection effect to re-run and re-add the source
  // after the host removed the tile while OBS is still publishing (the effect
  // otherwise only wakes on a remoteTracks change, which a steady OBS feed
  // doesn't produce — so the scene couldn't be brought back).
  const [obsRestoreTick, setObsRestoreTick] = useState(0);
  const restoreObs = useCallback(() => setObsRestoreTick((t) => t + 1), []);
  const [streamQuality, setStreamQuality] = useState<StreamQuality>(() => (
    savedSetup.streamQuality && savedSetup.streamQuality in STREAM_QUALITY ? savedSetup.streamQuality as StreamQuality : 'medium'));
  const streamQualityRef = useRef<StreamQuality>(streamQuality);
  streamQualityRef.current = streamQuality;
  // How the encoder should give ground when it can't hold both, streamer's
  // choice, on desktop and mobile alike.
  //
  // 'maintain-framerate' (smooth, sheds sharpness), 'maintain-resolution'
  // (sharp, sheds smoothness), or 'balanced' (encoder decides). 'balanced' is
  // the default on desktop and mobile alike. Applied live via
  // setDegradationPreference — no republish.
  //
  // A saved value only wins when the host actually PICKED it. The setup saver
  // used to store whatever was current, so every desktop host carries the old
  // 'maintain-resolution' default without ever having chosen it.
  const degradeChosenRef = useRef(savedSetup.degradePrefChosen === true);
  const [degradePref, setDegradePref] = useState<RTCDegradationPreference>(
    () => (degradeChosenRef.current && ['balanced', 'maintain-framerate', 'maintain-resolution'].includes(savedSetup.degradePref || '')
      ? savedSetup.degradePref as RTCDegradationPreference
      : 'balanced'),
  );
  const chooseDegradePref = (v: RTCDegradationPreference) => {
    degradeChosenRef.current = true;
    setDegradePref(v);
  };
  const degradePrefRef = useRef<RTCDegradationPreference>(degradePref);
  degradePrefRef.current = degradePref;
  // Pro: record the whole broadcast and publish it as the session's VOD when
  // the host ends the stream. Persisted so the preference sticks per host.
  const [autoVod, setAutoVod] = useState(() => {
    return readPref(AUTO_VOD_KEY, AUTO_VOD_DEFAULT);
  });
  const [savingVod, setSavingVod] = useState(false);
  // Chromium-only capture features (tab picking + tab/system audio) shape both
  // the copy and a one-time heads-up for Firefox/Safari hosts.
  const chromium = useMemo(() => isChromium(), []);
  const [showBrowserWarn, setShowBrowserWarn] = useState(false);
  useEffect(() => {
    if (chromium) return;
    try { if (window.localStorage.getItem(BROWSER_WARN_KEY) === '1') return; } catch { /* ignore */ }
    setShowBrowserWarn(true);
  }, [chromium]);
  const autoVodRef = useRef(false);
  // Free hosts publish the replay too, as long as their stream (FREE_STREAM_CAP).
  // (No separate "download it when it ends" any more: the published VOD can be
  // downloaded later, owner 2026-11-17.)
  autoVodRef.current = autoVod && canPublishVod;

  // ---- post composer (pre-filled from create-room inputs / saved post) ----
  // Falls back to the host's last-used draft in localStorage, so title,
  // thumbnail, description and tags come back pre-filled next time. Values
  // that came with the room (create-dialog / saved post) always win.
  const postDraft = useMemo(() => readPostDraft(), []);
  const [postTitle, setPostTitle] = useState(() => initialPost?.title || postDraft?.title || '');
  const [postThumb, setPostThumb] = useState(() => initialPost?.thumbnail || postDraft?.thumbnail || '');
  const [postThumbUploading, setPostThumbUploading] = useState(false);
  const [postDesc, setPostDesc] = useState(() => initialPost?.description || postDraft?.description || '');
  const [descPreview, setDescPreview] = useState(false);
  const [postTags, setPostTags] = useState<string[]>(() => (initialPost?.tags?.length ? initialPost.tags : postDraft?.tags) ?? []);
  const [tagInput, setTagInput] = useState('');
  const [postModalOpen, setPostModalOpen] = useState(false);
  // Post tab first — hosts set up the stream's post details before going live.
  // Once live the post is locked, so the studio flips to chat (effect below).
  const [rightTab, setRightTab] = useState<RailTab>(() => (streamState === 'standby' ? 'post' : 'chat'));
  const postLocked = streamState !== 'standby';
  // Sub-tabs of the Post and Settings panels; the first holds what is needed most.
  const [postTab, setPostTab] = useState<'post' | 'more'>('post');
  const [settingsTab, setSettingsTab] = useState<'quality' | 'recording' | 'more'>('quality');

  // ---- panel sizing ------------------------------------------------------
  const [leftW, setLeftW] = useState(() => savedNum(savedSetup.leftW, 150, 340, 184));
  const [chatW, setChatW] = useState(() => savedNum(savedSetup.chatW, 230, 480, 430));
  const [faderH, setFaderH] = useState(() => savedNum(savedSetup.faderH, 70, 240, 120));
  const [leftCollapsed, setLeftCollapsed] = useState(() => savedSetup.leftCollapsed === true);
  // The right rail: pinned open (false) or unpinned (true: slid away, shown
  // while the pointer is over its tabs or the panel, `railPeek`).
  const [chatCollapsed, setChatCollapsed] = useState(() => savedSetup.chatCollapsed === true);
  const [railPeek, setRailPeek] = useState(false);
  const railPeekTimer = useRef<number | undefined>(undefined);
  // Leaving closes after a moment, so crossing the gap between the strip and
  // the panel (or a twitch of the mouse) doesn't snap it shut.
  const peekRail = useCallback((open: boolean) => {
    window.clearTimeout(railPeekTimer.current);
    if (open) setRailPeek(true);
    else railPeekTimer.current = window.setTimeout(() => setRailPeek(false), 350);
  }, []);
  useEffect(() => () => window.clearTimeout(railPeekTimer.current), []);
  // Unpinned, pointing at a tab opens it (after a beat, so sweeping across the
  // strip on the way to the panel doesn't flip through every tab). Pinned,
  // tabs switch on click only.
  const tabHoverTimer = useRef<number | undefined>(undefined);
  const hoverTab = useCallback((id: RailTab | null) => {
    window.clearTimeout(tabHoverTimer.current);
    if (id) tabHoverTimer.current = window.setTimeout(() => setRightTab(id), 140);
  }, []);
  useEffect(() => () => window.clearTimeout(tabHoverTimer.current), []);
  const [mixerCollapsed, setMixerCollapsed] = useState(() => savedSetup.mixerCollapsed === true);

  // ---- mobile ------------------------------------------------------------
  const isMobile = useIsMobile(PHONE_STUDIO_QUERY);
  const isMobileRef = useRef(isMobile);
  isMobileRef.current = isMobile;
  type MobileSheetId = 'chat' | 'post' | 'mic' | 'lens' | 'share' | 'guests' | 'settings' | 'live' | 'view';
  const [mobileSheet, setMobileSheet] = useState<MobileSheetId | null>(null);

  // Going live locks the post, and chat is what the host needs from then on:
  // switch the rail to chat. On a phone an open sheet becomes the chat sheet;
  // a closed one stays closed so the preview isn't covered unasked.
  const prevStreamStateRef = useRef(streamState);
  useEffect(() => {
    const prev = prevStreamStateRef.current;
    prevStreamStateRef.current = streamState;
    if (prev !== 'standby' || streamState !== 'live') return;
    setRightTab('chat');
    setMobileSheet((v) => (v ? 'chat' : v));
    // The picture gets the room: the rail slides away (pin it to keep it open).
    setChatCollapsed(true);
    setRailPeek(false);
  }, [streamState]);

  // Restream to YouTube/Twitch/a custom server + bring in OBS (Pro). Its own overlay (not a
  // MobileSheet) because StreamingPanel is absolutely-positioned and would
  // otherwise float out of the sheet. The server enforces the Pro gate.
  const restream = useStreaming(roomName);
  const [restreamOpen, setRestreamOpen] = useState(false);
  // OBS OUTPUT: a chrome-free browser-source URL of THIS stream, to pull it INTO
  // OBS. The /obs renderer's `room+show` mode hardcodes the prod backend, so it
  // only works for streams on that one deployment. OpenPods runs several
  // endpoints (each with its OWN LiveKit), so instead we drive the SAME renderer
  // in `url+token` mode: point it at this stream's LiveKit and hand it a 12h
  // read-only `obs-` observer token minted by THIS room's backend. Minted lazily
  // when the panel opens (the token round-trips to the endpoint the stream is on).
  const [obsSourceUrl, setObsSourceUrl] = useState('');
  const [obsUrlErr, setObsUrlErr] = useState(false);
  // Serve the /obs renderer from the integrator's OWN origin (current SDK,
  // multi-endpoint aware) rather than a shared static host that may be stale.
  const obsRenderBase = (obsBaseUrl || (typeof window !== 'undefined' ? window.location.origin : '')).replace(/\/$/, '');
  useEffect(() => {
    if (!restreamOpen || obsSourceUrl || !roomName || !apiBaseUrl || !livekitServerUrl) return;
    let alive = true;
    setObsUrlErr(false);
    (async () => {
      try {
        const r = await fetch(`${apiBaseUrl}/rooms/${encodeURIComponent(roomName)}/listen`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ silent: true }),
        });
        if (!r.ok) throw new Error(String(r.status));
        const { token } = (await r.json()) as { token?: string };
        if (!alive) return;
        if (!token) throw new Error('no token');
        const q = new URLSearchParams({ url: livekitServerUrl, token, room: roomName });
        // The overlay picks the program feed by track name, but pass the host
        // identity as a fallback so it never latches onto a guest's raw camera.
        const hostId = localParticipantRef.current?.identity;
        if (hostId) q.set('host', hostId);
        setObsSourceUrl(`${obsRenderBase}/obs?${q.toString()}`);
      } catch {
        if (alive) setObsUrlErr(true);
      }
    })();
    return () => { alive = false; };
  }, [restreamOpen, obsSourceUrl, roomName, apiBaseUrl, livekitServerUrl, obsRenderBase]);
  // DVR (Pro): rolling segment recording so VIEWERS can clip the last ~30s.
  // Started silently for a Pro host while live; the clip button lives on the
  // viewer's watch page, not here.
  const dvr = useDvr(roomName);
  const dvrStartRef = useRef(dvr.start); dvrStartRef.current = dvr.start;
  const dvrStopRef = useRef(dvr.stop); dvrStopRef.current = dvr.stop;
  const dvrAutoRef = useRef(false);
  // Host opt-out (Pro): when off, DVR never runs, so the viewer clip button
  // (gated on /dvr/status recording:true) disappears. Chosen in the create-room
  // dialog and still editable in the post tab — synced via streamRecordingPrefs.
  const [allowClips, setAllowClips] = useState(() => readPref(ALLOW_CLIPS_KEY, true));
  useEffect(() => { writePref(ALLOW_CLIPS_KEY, allowClips); }, [allowClips]);
  // Run DVR while a Pro host is live/paused AND clips are allowed; stop it
  // otherwise (clips turned off, or the stream ended) so the viewer button hides.
  useEffect(() => {
    const shouldRun = isPremium && !!roomName && allowClips
      && (streamState === 'live' || streamState === 'paused');
    if (shouldRun && !dvrAutoRef.current) {
      dvrAutoRef.current = true;
      void dvrStartRef.current();
    } else if (!shouldRun && dvrAutoRef.current) {
      dvrAutoRef.current = false;
      void dvrStopRef.current();
    }
  }, [streamState, isPremium, roomName, allowClips]);
  // Stop the recording (and its egress) when the studio goes away.
  useEffect(() => () => { if (dvrAutoRef.current) void dvrStopRef.current(); }, []);
  // Phones shoot both ways. The whole compositor (preview canvas, program
  // canvas, published track) swaps to 9:16 rather than letterboxing a portrait
  // camera into a landscape frame.
  // A phone opens in the shape it streamed last (upright unless the host chose
  // sideways in the Camera popup, rotateStudio).
  const [portrait, setPortrait] = useState(() => {
    if (typeof window !== 'undefined' && window.matchMedia?.(PHONE_STUDIO_QUERY).matches) return phoneShapeIsPortrait();
    try { return localStorage.getItem(ORIENTATION_KEY) === 'portrait'; } catch { return false; }
  });
  const portraitRef = useRef(portrait);
  portraitRef.current = portrait;
  // The placeholder must not tell a phone user to press a button that only
  // exists in the desktop rail.
  const camHintRef = useRef('Add it with Add source');
  /** Last good camera frame, painted while a new camera opens so the swap
   *  doesn't flash a "Camera is off" placeholder for 1-2 seconds. */
  const camFreezeRef = useRef<HTMLCanvasElement | null>(null);
  // The DISPLAY canvas the compositor draws EVERY frame. On desktop it's the
  // full 1280×720; on a PHONE we composite at the PUBLISHED resolution instead.
  //
  // A full 720×1280 canvas-2D composite at 30fps is what a mid-range phone SoC
  // can't sustain — it falls below 30, so the published stream (and its
  // recording) stutter for everyone. There's no point drawing more pixels than
  // we encode: the quality tier already caps the published size (medium =
  // 480×854 portrait), so matching the display canvas to it roughly halves the
  // per-frame work AND makes the program mirror a 1:1 copy instead of a scale.
  const _q = STREAM_QUALITY[streamQuality];
  const _qShort = Math.min(_q.width, _q.height);
  const _qLong = Math.max(_q.width, _q.height);
  const canvasW = isMobile ? (portrait ? _qShort : _qLong) : (portrait ? CANVAS_H : CANVAS_W);
  const canvasH = isMobile ? (portrait ? _qLong : _qShort) : (portrait ? CANVAS_W : CANVAS_H);
  // Per-sheet heights so resizing chat doesn't shrink the post editor.
  const [sheetH, setSheetH] = useState<Record<MobileSheetId, number>>(() => {
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    // Post is a full editor (title, thumbnail, tags, community, beneficiaries)
    // so it opens near full-screen; chat deliberately doesn't, so the camera
    // stays visible behind it.
    return {
      chat: Math.round(vh * 0.62), post: Math.round(vh * 0.92),
      mic: Math.round(vh * 0.5), lens: Math.round(vh * 0.5), share: Math.round(vh * 0.42),
      guests: Math.round(vh * 0.45), settings: Math.round(vh * 0.75), live: Math.round(vh * 0.7),
      view: Math.round(vh * 0.5),
    };
  });

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const obsVideoElRef = useRef<HTMLVideoElement>(null);
  const obsHealAtRef = useRef(0);
  const programCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const programStreamRef = useRef<MediaStream | null>(null);
  const publishedVideoTrackRef = useRef<MediaStreamTrack | null>(null);
  // The published studio-mix (program audio) track, kept in a ref so the
  // unmount teardown can release it without the publish effect owning a cleanup.
  const publishedAudioTrackRef = useRef<MediaStreamTrack | null>(null);
  // The published mix-minus track (see preMasterMonitor). Published only while a
  // collab guest is on air; kept in a ref so the teardown can unpublish it.
  const monitorTrackRef = useRef<MediaStreamTrack | null>(null);
  // Serializes monitor publish/unpublish. Both are async; without a chain, a
  // guest who leaves before publishTrack resolves races unpublish against it and
  // orphans the track (published, ref null) so no later guest gets a monitor.
  const monitorOpRef = useRef<Promise<void>>(Promise.resolve());
  const previewRef = useRef<HTMLDivElement>(null);
  // Boost tier colours for the canvas, from the theme tokens as the studio's
  // skin sets them (canvas can't read CSS variables, so they are resolved to
  // plain colours here and re-read now and then, e.g. after a theme switch).
  const tierColorsRef = useRef<string[]>([]);
  /** The theme accent for the text overlays (lower third edge, ticker). */
  const accentRef = useRef('');
  useEffect(() => {
    const resolve = () => {
      const el = previewRef.current;
      if (!el) return;
      tierColorsRef.current = [0, 1, 2, 3].map((lvl) => resolveTokenColor(el, boostTierColorVar(lvl)));
      accentRef.current = resolveTokenColor(el, '--hh-primary');
    };
    resolve();
    const t = window.setInterval(resolve, 5000);
    return () => window.clearInterval(t);
  }, []);
  const frameRef = useRef<HTMLDivElement>(null);
  const camStreamRef = useRef<MediaStream | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  // Live captions (opt-in): the host's own mic, only while live and unmuted.
  const studioCaptions = useStudioCaptions({
    roomName,
    options: captions,
    live: streamState === 'live',
    track: micOn && !micMuted ? micStreamRef.current?.getAudioTracks()[0] ?? null : null,
  });
  const studioCaptionsRef = useRef(studioCaptions);
  studioCaptionsRef.current = studioCaptions;
  const camVideoRef = useRef<HTMLVideoElement | null>(null);
  const sharesMapRef = useRef<Map<string, ShareEntry>>(new Map());
  const mediaMapRef = useRef<Map<string, MediaEntry>>(new Map());
  const soundsMapRef = useRef<Map<string, SoundEntry>>(new Map());
  const shareCounterRef = useRef(0);
  const mediaInputRef = useRef<HTMLInputElement>(null);
  const soundInputRef = useRef<HTMLInputElement>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const micGainNodeRef = useRef<GainNode | null>(null);
  const mediaGainNodeRef = useRef<GainNode | null>(null);
  const auxGainNodeRef = useRef<GainNode | null>(null);
  const preMasterRef = useRef<GainNode | null>(null);   // FULL mix (incl. guest) → here
  const masterGainNodeRef = useRef<GainNode | null>(null); // live gate → published dest
  // Mix-minus bus for the collab guest. Every source EXCEPT the guest sums here;
  // this bus in turn feeds the full preMaster (so the studio-mix is complete)
  // AND its own destination, which is published as a second "host-monitor" track
  // that only the on-air guest listens to — so they hear the host without
  // hearing their own voice bounced back through the mix.
  const preMasterMonitorRef = useRef<GainNode | null>(null);
  // The monitor's own copy of the live gate, kept in lock-step with the master
  // gate so the guest hears EXACTLY what's being broadcast (minus themselves) —
  // silence included. Without it the monitor was ungated, so the guest kept
  // hearing the host after the host had cut their audio at the output/standby
  // level.
  const monitorMasterRef = useRef<GainNode | null>(null);
  const monitorDestRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const micSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const auxStreamRef = useRef<MediaStream | null>(null);
  const auxSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const destRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const publishedRef = useRef(false);
  const analysersRef = useRef<Record<string, AnalyserNode>>({});
  const meterFillRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const ensureProgramCanvas = useCallback(() => {
    if (!programCanvasRef.current) {
      const c = document.createElement('canvas');
      c.width = portraitRef.current ? CANVAS_H : CANVAS_W;
      c.height = portraitRef.current ? CANVAS_W : CANVAS_H;
      programCanvasRef.current = c;
    }
    return programCanvasRef.current;
  }, []);

  const ensureProgramStream = useCallback(() => {
    if (!programStreamRef.current) programStreamRef.current = ensureProgramCanvas().captureStream(30);
    return programStreamRef.current;
  }, [ensureProgramCanvas]);

  const ensureAudioGraph = useCallback(() => {
    if (!audioCtxRef.current) {
      const Ctor = (window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext) as typeof AudioContext;
      const ctx = new Ctor();
      audioCtxRef.current = ctx;
      destRef.current = ctx.createMediaStreamDestination();
      monitorDestRef.current = ctx.createMediaStreamDestination();
      // preMaster carries the FULL mix; master applies the live gate before the
      // published dest. preMasterMonitor carries everything EXCEPT the guest —
      // it feeds preMaster (so the studio-mix stays complete) and, through its
      // OWN live gate, the guest's mix-minus monitor. Gating the monitor in
      // lock-step with the master means the guest hears exactly the broadcast
      // minus themselves: mute the mic, drop a fader, go to standby — whatever
      // the streamer does to their audio, the guest's monitor follows.
      preMasterRef.current = ctx.createGain();
      preMasterMonitorRef.current = ctx.createGain();
      masterGainNodeRef.current = ctx.createGain();
      monitorMasterRef.current = ctx.createGain();
      const gate = streamStateRef.current === 'live' ? 1 : 0;
      masterGainNodeRef.current.gain.value = gate;
      monitorMasterRef.current.gain.value = gate;
      preMasterMonitorRef.current.connect(preMasterRef.current);
      preMasterMonitorRef.current.connect(monitorMasterRef.current);
      monitorMasterRef.current.connect(monitorDestRef.current);
      preMasterRef.current.connect(masterGainNodeRef.current);
      masterGainNodeRef.current.connect(destRef.current);
      micGainNodeRef.current = ctx.createGain();
      mediaGainNodeRef.current = ctx.createGain();
      auxGainNodeRef.current = ctx.createGain();
      // Connect via the per-track auto limiter (default ON).
      connectAudioTrack('mic', micGainNodeRef.current);
      connectAudioTrack('media', mediaGainNodeRef.current);
      connectAudioTrack('aux', auxGainNodeRef.current);
      mediaGainNodeRef.current.connect(ctx.destination);
      const gains: Record<string, GainNode> = {
        mic: micGainNodeRef.current, aux: auxGainNodeRef.current, media: mediaGainNodeRef.current,
      };
      for (const key of Object.keys(gains)) {
        const an = ctx.createAnalyser();
        an.fftSize = 512;
        gains[key].connect(an);
        analysersRef.current[key] = an;
      }
    }
    void audioCtxRef.current.resume().catch(() => { /* needs a gesture */ });
    return audioCtxRef.current;
  }, []);

  // --- per-track auto limiter --------------------------------------------
  // "Auto" caps a track's peaks at a ceiling so one loud source (a hot mic, a
  // clipping share) can't blow out the mix — on both desktop and mobile. Default
  // ON for every track. Implemented as a DynamicsCompressor patched between the
  // track's gain node and the preMaster bus; the meter's analyser edge is left
  // alone (disconnect(dest) cuts only that one edge).
  const LIMITER_CEILING_DB = -3;
  const limiterMapRef = useRef<Map<string, DynamicsCompressorNode>>(new Map());
  /** This track's limiter in `ctx`; one cached from an earlier context is
   *  dropped (connecting across contexts throws and took the studio down). */
  const limiterIn = useCallback((key: string, ctx: AudioContext) => nodeIn(limiterMapRef.current, key, ctx), []);
  const [autoLimit, setAutoLimit] = useState<Record<string, boolean>>({});
  const autoLimitRef = useRef<Record<string, boolean>>({});
  autoLimitRef.current = autoLimit;
  const isLimited = useCallback((key: string) => autoLimitRef.current[key] !== false, []);

  const makeLimiter = useCallback((ctx: AudioContext) => {
    const c = ctx.createDynamicsCompressor();
    c.threshold.value = LIMITER_CEILING_DB;
    c.knee.value = 0;      // hard knee → brick-wall-ish limiting, not gentle compression
    c.ratio.value = 20;
    c.attack.value = 0.003;
    c.release.value = 0.25;
    return c;
  }, []);

  /** The bus a source feeds: the guest goes straight to the FULL mix; everyone
   *  else feeds the mix-minus monitor bus (which itself feeds the full mix), so
   *  the monitor the guest hears carries every source but their own. */
  const busFor = useCallback((key: string): GainNode | null =>
    (key === GUEST_SOURCE_KEY || key === BATTLE_SOURCE_KEY ? preMasterRef.current : preMasterMonitorRef.current), []);

  /** Connect a track's gain node to its bus, through its limiter when Auto is
   *  on. Call this INSTEAD OF gainNode.connect(preMaster). */
  const connectAudioTrack = useCallback((key: string, gainNode: GainNode) => {
    const ctx = audioCtxRef.current, pre = busFor(key);
    if (!ctx || !pre) { try { gainNode.connect(busFor(key)!); } catch { /* not ready */ } return; }
    if (isLimited(key)) {
      let comp = limiterIn(key, ctx);
      if (!comp) { comp = makeLimiter(ctx); limiterMapRef.current.set(key, comp); }
      gainNode.connect(comp);
      comp.connect(pre);
    } else {
      gainNode.connect(pre);
    }
  }, [isLimited, makeLimiter, busFor, limiterIn]);

  const gainNodeFor = useCallback((key: string): GainNode | null => {
    if (key === 'mic') return micGainNodeRef.current;
    if (key === 'media') return mediaGainNodeRef.current;
    if (key === 'aux') return auxGainNodeRef.current;
    return sharesMapRef.current.get(key)?.gainNode ?? soundsMapRef.current.get(key)?.gainNode ?? null;
  }, []);

  /** Flip Auto for one track, re-patching its live audio graph. */
  const toggleAutoLimit = useCallback((key: string) => {
    const on = !isLimited(key);
    setAutoLimit((prev) => ({ ...prev, [key]: on }));
    autoLimitRef.current = { ...autoLimitRef.current, [key]: on };
    const gn = gainNodeFor(key), pre = busFor(key), ctx = audioCtxRef.current;
    if (!gn || !pre || !ctx) return;
    let comp = limiterIn(key, ctx);
    try {
      if (on) {
        gn.disconnect(pre);                       // cut the direct edge only
        if (!comp) { comp = makeLimiter(ctx); limiterMapRef.current.set(key, comp); }
        gn.connect(comp); comp.connect(pre);
      } else if (comp) {
        gn.disconnect(comp); comp.disconnect(pre);
        gn.connect(pre);
      }
    } catch { /* edge already in the desired state */ }
  }, [isLimited, gainNodeFor, makeLimiter, busFor, limiterIn]);

  useEffect(() => { if (micGainNodeRef.current) micGainNodeRef.current.gain.value = micMuted ? 0 : micGain; }, [micGain, micMuted]);
  useEffect(() => { if (mediaGainNodeRef.current) mediaGainNodeRef.current.gain.value = mediaMuted ? 0 : mediaGain; }, [mediaGain, mediaMuted]);
  useEffect(() => { if (auxGainNodeRef.current) auxGainNodeRef.current.gain.value = auxMuted ? 0 : auxGain; }, [auxGain, auxMuted]);

  const setShareGain = useCallback((id: string, gain: number) => {
    setShares((prev) => prev.map((s) => {
      if (s.id !== id) return s;
      const node = sharesMapRef.current.get(id)?.gainNode;
      if (node) node.gain.value = s.muted ? 0 : gain;
      return { ...s, gain };
    }));
  }, []);
  const toggleShareMute = useCallback((id: string) => {
    setShares((prev) => prev.map((s) => {
      if (s.id !== id) return s;
      const muted = !s.muted;
      const node = sharesMapRef.current.get(id)?.gainNode;
      if (node) node.gain.value = muted ? 0 : s.gain;
      return { ...s, muted };
    }));
  }, []);
  const renameShare = useCallback((id: string) => {
    const cur = sharesMapRef.current.get(id);
    const picked = window.prompt('Rename this share:', cur?.label ?? '');
    if (!picked || !picked.trim()) return;
    const label = picked.trim();
    if (cur) cur.label = label;
    setShares((prev) => prev.map((s) => (s.id === id ? { ...s, label } : s)));
  }, []);

  const setSoundGain = useCallback((id: string, gain: number) => {
    setSounds((prev) => prev.map((s) => {
      if (s.id !== id) return s;
      const node = soundsMapRef.current.get(id)?.gainNode;
      if (node) node.gain.value = s.muted ? 0 : gain;
      return { ...s, gain };
    }));
  }, []);
  const toggleSoundMute = useCallback((id: string) => {
    setSounds((prev) => prev.map((s) => {
      if (s.id !== id) return s;
      const muted = !s.muted;
      const node = soundsMapRef.current.get(id)?.gainNode;
      if (node) node.gain.value = muted ? 0 : s.gain;
      return { ...s, muted };
    }));
  }, []);
  const removeSound = useCallback((id: string) => {
    const e = soundsMapRef.current.get(id);
    if (e) {
      e.el.pause();
      e.gainNode.disconnect();
      e.analyser.disconnect();
      URL.revokeObjectURL(e.el.src);
      soundsMapRef.current.delete(id);
    }
    delete analysersRef.current[id];
    delete meterFillRefs.current[id];
    setSounds((prev) => prev.filter((s) => s.id !== id));
    void deleteStudioFile(setupUser, id);
  }, [setupUser]);

  useEffect(() => {
    streamStateRef.current = streamState;
    const gate = streamState === 'live' ? 1 : 0;
    if (masterGainNodeRef.current) masterGainNodeRef.current.gain.value = gate;
    // Keep the guest's monitor gate in lock-step — see monitorMasterRef.
    if (monitorMasterRef.current) monitorMasterRef.current.gain.value = gate;
  }, [streamState]);

  // Fire onStreamStart exactly once — the first time the host goes live —
  // carrying the LATEST post-composer details so the integrator's announcement
  // reflects studio edits, not the create-time values. Not re-fired on
  // pause → resume. A ref mirrors the post state to avoid a stale closure.
  const postRef = useRef({ title: '', description: '', thumbnail: '', tags: [] as string[] });
  postRef.current = { title: postTitle, description: postDesc, thumbnail: postThumb, tags: postTags };

  // Remember the post composer between sessions so the next stream opens
  // pre-filled with what the host used last.
  useEffect(() => {
    writePostDraft(postRef.current);
  }, [postTitle, postDesc, postThumb, postTags]);

  // Auto-save the stream post to the server — there's no Save button. Debounced
  // so typing doesn't PATCH on every keystroke, skipped on the first render (we
  // don't want to write the pre-filled draft over a room's own saved post), and
  // skipped once the post is locked (stream running).
  const postAutoSaveReadyRef = useRef(false);
  useEffect(() => {
    if (!postAutoSaveReadyRef.current) { postAutoSaveReadyRef.current = true; return undefined; }
    if (postLocked) return undefined;
    const t = setTimeout(() => { void savePost(); }, 900);
    return () => clearTimeout(t);
  }, [postTitle, postDesc, postThumb, postTags]);
  /**
   * Server-side recording (LiveKit egress) for BOTH the published VOD and the
   * host's download. There is no client-side recorder anymore — one egress
   * recording serves both, so the host's device never runs a second encode.
   *
   * (The browser's MediaRecorder could not survive the page being discarded — the
   * recorder and its buffered chunks live in that page's heap — so a host who
   * switched apps lost the recording, and restarting it produced a video whose
   * timeline no longer matched the chat comments (those are timecoded from
   * go-live). Egress runs on the server and keeps rolling regardless of what
   * the host's phone does.)
   */
  const egressStartedRef = useRef(false);
  const startVodEgressRef = useRef<() => Promise<void>>(async () => {});
  const stopVodEgressRef = useRef<() => Promise<void>>(async () => {});
  const startVodEgress = useCallback(async () => {
    if (egressStartedRef.current) return;
    // Record on the SERVER (egress) when the host wants a published VOD.
    const publish = autoVodRef.current && !!onStreamVod;
    if (!publish) return;
    egressStartedRef.current = true;
    try {
      await authedPost(`/rooms/${encodeURIComponent(roomName)}/record/start`, {
        mode: 'video', layout: 'single', publish, download: false,
      });
      studioCaptionsRef.current.markRecordingStart();
    } catch (err) {
      egressStartedRef.current = false;
      // Non-fatal: the stream itself is unaffected, but say so — silently
      // ending up with no replay is the worst outcome.
      setMediaError(`Could not start the recording: ${err instanceof Error ? err.message : String(err)}. The stream is live, but there will be no video afterwards.`);
    }
  }, [authedPost, roomName, onStreamVod]);

  const stopVodEgress = useCallback(async () => {
    if (!egressStartedRef.current) return;
    egressStartedRef.current = false;
    try {
      // The server now uploads the recording itself, straight from disk — no
      // multi-GB round-trip through the browser, and it survives the studio
      // closing. We just hand the integrator the status URL to poll.
      const res = await authedPost(`/rooms/${encodeURIComponent(roomName)}/record/stop`, {}) as {
        publishStatusUrl?: string;
      };
      const abs = (u?: string) => (u ? `${apiBaseUrl.replace(/\/$/, '')}${u}` : undefined);

      // Server publishes the VOD itself — hand the integrator the status URL to
      // poll for toasts.
      if (res?.publishStatusUrl && onStreamVod) {
        onStreamVod({ roomName, publishStatusUrl: abs(res.publishStatusUrl), captions: studioCaptionsRef.current.takeCues() ?? undefined });
      }
    } catch (err) {
      setMediaError(`The recording finished but could not be collected: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [authedPost, apiBaseUrl, onStreamVod, roomName]);
  startVodEgressRef.current = startVodEgress;
  stopVodEgressRef.current = stopVodEgress;

  const streamStartFiredRef = useRef(false);
  // First go-live timestamp (ms) for the free-stream cap; null until live.
  const streamStartedAtRef = useRef<number | null>(null);
  // A dismissible banner shown as the free cap approaches, and the fired marks.
  const [timeWarning, setTimeWarning] = useState('');
  const warnedRemainingRef = useRef<Set<number>>(new Set());
  // Redraw the elapsed/remaining counter every second while broadcasting.
  const [, setClockTick] = useState(0);
  useEffect(() => {
    if (streamState !== 'live' && streamState !== 'paused') return undefined;
    const id = window.setInterval(() => setClockTick((t) => t + 1), 1000);
    return () => window.clearInterval(id);
  }, [streamState]);

  // A free host can buy 30 more minutes with points (the points shop's
  // `minutes`): today's bought time adds to the free cap.
  const streamExtra = useStreamExtra(!isPremium);
  const extraMs = streamExtra.extraMs;
  // More time bought: the warnings it pushed back may fire again later.
  useEffect(() => {
    if (!extraMs) return;
    const startedAt = streamStartedAtRef.current;
    const remaining = resolveStreamCap(isPremium, extraMs).capMs - (startedAt == null ? 0 : Date.now() - startedAt);
    warnedRemainingRef.current = new Set([...warnedRemainingRef.current].filter((m) => remaining <= m));
    setTimeWarning('');
  }, [extraMs, isPremium]);

  // BOTH tiers are time-capped (free short, Pro long — a safety ceiling under
  // the egress janitor's 6h kill). Warn as the cap nears, then stop exactly like
  // the host hitting Stop, so the VOD is saved either way.
  useEffect(() => {
    const cap = resolveStreamCap(isPremium, extraMs);
    const tick = () => {
      const startedAt = streamStartedAtRef.current;
      if (startedAt == null || streamStateRef.current !== 'live') return;
      const remaining = cap.capMs - (Date.now() - startedAt);
      if (remaining <= 0) {
        setTimeWarning(cap.isPro
          ? `Your stream reached the ${cap.label} limit and has ended.`
          : `Your free stream reached the ${cap.label} limit and has ended. Upgrade to 3Speak Pro for longer streams.`);
        void finishStreamRef.current();
        return;
      }
      // Fire each remaining-time mark once, as the countdown crosses it.
      for (const mark of cap.warnMs) {
        if (remaining <= mark && !warnedRemainingRef.current.has(mark)) {
          warnedRemainingRef.current.add(mark);
          const mins = Math.max(1, Math.round(mark / 60000));
          setTimeWarning(cap.isPro
            ? `Heads up — your stream ends in about ${mins} minute${mins === 1 ? '' : 's'} (${cap.label} max).`
            : `Heads up — your free stream ends in about ${mins} minute${mins === 1 ? '' : 's'}. Upgrade to 3Speak Pro for longer streams.`);
        }
      }
    };
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [isPremium, extraMs]);


  /**
   * Pick a stream back up after the page was thrown away.
   *
   * Switching apps can make a mobile browser discard the page; it reloads and
   * the studio mounts in `standby`, so viewers get "Starting soon" over a
   * stream the host believes is still running — and the host has to press Start
   * again. The SERVER knows better: `broadcasting` stays true until the host
   * pauses or ends, so trust it and resume.
   *
   * Crucially this also sets streamStartFiredRef, so onStreamStart does NOT
   * fire again — otherwise every recovery would publish a second Hive
   * announcement for the same stream.
   *
   * 🚨 Two ways this used to lose the stream on a reload:
   * - A "checked once" ref was set BEFORE the answer arrived. React StrictMode
   *   (dev) mounts twice: the first mount's answer was dropped by its cleanup
   *   and the second mount saw the ref and never asked. Now every mount asks and
   *   only a still-mounted one applies the answer.
   * - The broadcast effect below reported the fresh mount's `standby` straight
   *   away, racing this read; landing first, it cleared the very flag being
   *   read. It now waits for `resumeChecked`.
   * Bounded by RESUME_CHECK_MS so a hung request cannot hold the broadcast state
   * back: a host who hits Start must still be reported live.
   */
  const RESUME_CHECK_MS = 5000;
  const [resumeChecked, setResumeChecked] = useState(false);
  useEffect(() => {
    if (!roomName || !apiBaseUrl) { setResumeChecked(true); return undefined; }
    setResumeChecked(false);
    let alive = true;
    const ac = new AbortController();
    const timer = window.setTimeout(() => ac.abort(), RESUME_CHECK_MS);
    fetch(`${apiBaseUrl.replace(/\/$/, '')}/rooms/${encodeURIComponent(roomName)}`, { signal: ac.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((room: { broadcasting?: boolean; liveAt?: string; willPublishVod?: boolean } | null) => {
        if (!alive || !room?.broadcasting) return;
        streamStartFiredRef.current = true;   // already announced — don't post again
        // Anchor the cap to the ORIGINAL go-live from the server, not now — a
        // reload mustn't reset a free streamer's clock.
        if (streamStartedAtRef.current == null) {
          const t = typeof room.liveAt === 'string' ? Date.parse(room.liveAt) : NaN;
          streamStartedAtRef.current = Number.isFinite(t) ? t : Date.now();
        }
        setStreamState('live');
        // The recording is server-side egress and kept rolling the whole time —
        // nothing to restart. BUT this fresh mount doesn't know it's running, so
        // mark it started; otherwise End would skip stopVodEgress and the VOD
        // would be orphaned to the 6h janitor instead of published.
        if (room.willPublishVod) egressStartedRef.current = true;
      })
      .catch(() => { /* offline, gone or too slow — leave the host in standby */ })
      .finally(() => {
        window.clearTimeout(timer);
        if (alive) setResumeChecked(true);
      });
    return () => { alive = false; window.clearTimeout(timer); ac.abort(); };
  }, [roomName, apiBaseUrl]);
  useEffect(() => {
    if (streamState === 'live' && !streamStartFiredRef.current) {
      streamStartFiredRef.current = true;
      // Anchor the free-stream cap to the first go-live. Wall-clock from here,
      // so pausing doesn't buy extra time — the cap is on how long the stream
      // has been up, not on active broadcasting minutes.
      if (streamStartedAtRef.current == null) streamStartedAtRef.current = Date.now();
      // Orientation comes from the same ref that sizes the composite canvas, so
      // what the integrator announces always matches what viewers actually get.
      onStreamStart?.({ ...postRef.current, orientation: portraitRef.current ? 'vertical' : 'landscape' });
      // Tell the server we're live so it can stamp the moment (viewers anchor
      // chat timecodes to it) and record whether a VOD is coming. Fire-and-
      // forget: a failure here must never block going live.
      void authedPatch(`/rooms/${encodeURIComponent(roomName)}/live`, {
        willPublishVod: autoVodRef.current && !!onStreamVod,
        portrait: portraitRef.current,
      }).catch(() => { /* timecodes fall back to the post's timestamp */ });
      // Start server-side recording the moment we go live, if the host wants a
      // published VOD and/or a download. startVodEgress decides from the prefs
      // and records once for both.
      void startVodEgressRef.current();
    }
  }, [streamState, onStreamStart, authedPatch, roomName, onStreamVod]);

  // Remember the Pro auto-VOD preference between sessions.
  useEffect(() => {
    writePref(AUTO_VOD_KEY, autoVod);
  }, [autoVod]);

  // Reflect the live state server-side so the stream appears in the live
  // feeds only while actually broadcasting (live), not standby/paused.
  // A heartbeat re-asserts `true` while live so the flag self-heals even if
  // an out-of-order request (dev StrictMode double-mount, network reorder)
  // left a stale `false` behind.
  // Not before the resume check has answered: a fresh mount is in `standby`, and
  // reporting that would clear the flag the check is reading (see above).
  useEffect(() => {
    if (!resumeChecked) return undefined;
    const live = streamState === 'live';
    const send = () => authedPatch(`/rooms/${encodeURIComponent(roomName)}/broadcast`, { broadcasting: live })
      .catch(() => { /* best-effort */ });
    send();
    if (!live) return undefined;
    const t = setInterval(send, 15000);
    return () => clearInterval(t);
  }, [streamState, roomName, authedPatch, resumeChecked]);

  // ---- level meters ------------------------------------------------------
  const preflightMeterRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    let raf = 0;
    const buf = new Float32Array(512);
    const levels: Record<string, number> = {};
    const tick = () => {
      for (const key of Object.keys(meterFillRefs.current)) {
        const el = meterFillRefs.current[key];
        if (!el) continue;
        const an = analysersRef.current[key];
        if (!an) { el.style.setProperty('--lvl', '0'); continue; }
        an.getFloatTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        const lvl = rmsToLevel(Math.sqrt(sum / buf.length));
        levels[key] = Math.max(lvl, (levels[key] ?? 0) * 0.88);
        el.style.setProperty('--lvl', levels[key].toFixed(3));
      }
      // Pre-flight mic check uses a HORIZONTAL bar (its fill grows by width),
      // driven straight off the mic analyser independent of the vertical meters.
      const pm = preflightMeterRef.current;
      if (pm) {
        const an = analysersRef.current.mic;
        if (an) {
          an.getFloatTimeDomainData(buf);
          let sum = 0;
          for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
          const lvl = rmsToLevel(Math.sqrt(sum / buf.length));
          levels.__pf = Math.max(lvl, (levels.__pf ?? 0) * 0.85);
          pm.style.width = `${Math.round(levels.__pf * 100)}%`;
        } else {
          pm.style.width = '0%';
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  // ---- device selection --------------------------------------------------
  // Phones have two cameras and often an external mic; both choices are
  // remembered. Refs shadow the state so the acquisition callbacks can read
  // the current value without being rebuilt (and re-running their effects).
  const [camFacing, setCamFacing] = useState<'user' | 'environment'>(() => {
    try { return localStorage.getItem(CAM_FACING_KEY) === 'environment' ? 'environment' : 'user'; } catch { return 'user'; }
  });
  const camFacingRef = useRef(camFacing);
  camFacingRef.current = camFacing;

  // Horizontal mirror of the CAMERA IMAGE ONLY (selfie view). Applied inside the
  // compositor as a transform wrapped tightly around the camera draw calls, so
  // burnt-in text — the watermark and the guest/creator name badges — is drawn
  // outside it and never renders reversed.
  const [camMirror, setCamMirror] = useState<boolean>(() => {
    try { return localStorage.getItem(CAM_MIRROR_KEY) === '1'; } catch { return false; }
  });
  const camMirrorRef = useRef(camMirror);
  camMirrorRef.current = camMirror;

  const toggleCamMirror = useCallback(() => {
    setCamMirror((v) => {
      const next = !v;
      camMirrorRef.current = next;
      try { localStorage.setItem(CAM_MIRROR_KEY, next ? '1' : '0'); } catch { /* private mode */ }
      return next;
    });
  }, []);

  const [micDeviceId, setMicDeviceId] = useState<string>(() => {
    try { return localStorage.getItem(MIC_DEVICE_KEY) || ''; } catch { return ''; }
  });
  const micDeviceIdRef = useRef(micDeviceId);
  micDeviceIdRef.current = micDeviceId;

  // Camera zoom. Prefers the REAL lens (Android exposes a `zoom` capability
  // and switching past ~2× picks the tele lens where one exists); falls back to
  // cropping the canvas when the browser has no zoom capability, so the control
  // works everywhere.
  const [camZoomLevel, setCamZoomLevel] = useState(1);
  const camZoomRef = useRef(1);
  camZoomRef.current = camZoomLevel;
  const softZoomRef = useRef(1);
  // The open lens's own zoom range (hardware: the real zoom factors, below 1×
  // when the phone switches to its ultra-wide itself), else a 1–4× crop.
  const [zoomRange, setZoomRange] = useState<ZoomRange>(SOFT_ZOOM);
  const zoomRangeRef = useRef<ZoomRange>(SOFT_ZOOM);
  /** The lens actually open (ticked in the camera popup). */
  const [openCamId, setOpenCamId] = useState('');
  // The host's own names and favourites for the cameras, kept in the browser.
  const [lensPrefs, setLensPrefs] = useState<LensPrefs>(() => loadLensPrefs());
  const updateLensPrefs = useCallback((change: (p: LensPrefs) => LensPrefs) => {
    setLensPrefs((prev) => { const next = change(prev); saveLensPrefs(next); return next; });
  }, []);
  /** The camera being renamed in the popup, and the name typed so far. */
  const [lensEdit, setLensEdit] = useState<{ id: string; name: string } | null>(null);

  // Phones expose each LENS as its own videoinput (main, ultra-wide, tele), and
  // `facingMode` only ever reaches the default one. Enumerate them so the host
  // can pick the actual lens — zoom alone can't cross to a different camera.
  const [camDeviceId, setCamDeviceId] = useState<string>(() => {
    try { return localStorage.getItem(CAM_DEVICE_KEY) || ''; } catch { return ''; }
  });
  const camDeviceIdRef = useRef(camDeviceId);
  camDeviceIdRef.current = camDeviceId;
  const [videoInputs, setVideoInputs] = useState<MediaDeviceInfo[]>([]);
  // Back sensors on Android are usually mounted at 90°; front sensors vary and
  // frequently arrive already upright. Defaults reflect that, and the Lens
  // sheet lets the host fix whichever one their phone disagrees about.
  // Keyed by LENS, not just by side: on the same phone the default front
  // camera can need a different turn than a manually-picked front lens, which
  // is exactly what "selecting a lens manually fixes it" means.
  const [camRot, setCamRot] = useState<Record<string, number>>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(CAM_ROTATION_KEY) || 'null');
      if (raw && typeof raw === 'object') return raw as Record<string, number>;
    } catch { /* fall through to defaults */ }
    return {};
  });
  const camRotRef = useRef(camRot);
  camRotRef.current = camRot;
  // Back sensors on Android are usually mounted at 90°; front ones frequently
  // arrive upright already. Used until the host corrects a given lens.
  const rotKeyRef = useRef('environment');
  /** What the compositor worked out on its own for the current frame. */
  const camAutoTurnsRef = useRef(0);
  /** Landscape modes we had to reject while hunting for a portrait one. */
  const camTriedModesRef = useRef<string[]>([]);
  const [effTurns, setEffTurns] = useState(0);
  const effTurnsRef = useRef(0);
  const resetCameraRotation = useCallback(() => {
    setCamRot((prev) => {
      const next = { ...prev };
      delete next[rotKeyRef.current];
      try { localStorage.setItem(CAM_ROTATION_KEY, JSON.stringify(next)); } catch { /* private mode */ }
      return next;
    });
  }, []);

  const rotateCamera = useCallback(() => {
    setCamRot((prev) => {
      const key = rotKeyRef.current;
      const cur = prev[key] ?? camAutoTurnsRef.current;
      const next = { ...prev, [key]: (cur + 1) % 4 };   // 0 → 90 → 180 → 270
      try { localStorage.setItem(CAM_ROTATION_KEY, JSON.stringify(next)); } catch { /* private mode */ }
      return next;
    });
  }, []);
  const [lensError, setLensError] = useState('');
  // What the sensor is ACTUALLY delivering. Shown in the lens sheet because a
  // portrait canvas fed by a landscape frame is indistinguishable from "the
  // zoom is broken" — the numbers tell you which it is.
  const [camDiag, setCamDiag] = useState('');
  // Unread chat while the sheet is closed. Counted from the message list so we
  // don't need a second subscription — the sheet reads the same source.
  const [chatUnread, setChatUnread] = useState(0);
  const { messages: chatMessages } = useChat();
  const seenChatRef = useRef(0);
  useEffect(() => {
    const total = chatMessages.length;
    if (mobileSheet === 'chat') {
      // Sheet is open — everything is read.
      seenChatRef.current = total;
      setChatUnread(0);
      return;
    }
    setChatUnread(Math.max(0, total - seenChatRef.current));
  }, [chatMessages, mobileSheet]);

  const [audioInputs, setAudioInputs] = useState<MediaDeviceInfo[]>([]);
  const refreshAudioInputs = useCallback(async () => {
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      setAudioInputs(list.filter((d) => d.kind === 'audioinput' && d.deviceId));
      const cams = list.filter((d) => d.kind === 'videoinput' && d.deviceId);
      setVideoInputs(cams);

      // Prefer the widest lens — but ONLY when a label actually identifies one,
      // and only if the host hasn't already chosen. Guessing from an
      // uninformative label ("camera2 1, facing back") could pin a telephoto.
      if (!camDeviceIdRef.current && !autoWidestTriedRef.current && isMobileRef.current) {
        autoWidestTriedRef.current = true;
        const ranked = cams
          .filter((d) => d.label && lensMatchesFacing(d.label, camFacingRef.current))
          .map((d) => ({ d, rank: lensWidthRank(d.label) }))
          .filter((x): x is { d: MediaDeviceInfo; rank: number } => x.rank !== null)
          .sort((a, b) => a.rank - b.rank);
        if (ranked.length && ranked[0].rank === 0) {
          void selectCameraRef.current?.(ranked[0].d.deviceId);
        }
      }
    } catch { /* enumeration needs permission; retried after startMic */ }
  }, []);
  const autoWidestTriedRef = useRef(false);
  const selectCameraRef = useRef<((id: string) => Promise<void>) | null>(null);
  // startMic refreshes the list once permission lands, but is declared above
  // this point — route through a ref instead of reordering the file.
  const refreshAudioInputsRef = useRef<(() => Promise<void>) | null>(null);
  refreshAudioInputsRef.current = refreshAudioInputs;

  // ---- input sources -----------------------------------------------------
  const startMic = useCallback(async (deviceId?: string) => {
    if (micStreamRef.current) return;
    const wanted = deviceId ?? micDeviceIdRef.current;
    const open = (id: string) => navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        ...(id ? { deviceId: { exact: id } } : {}),
      },
    });
    let stream: MediaStream;
    try {
      stream = await open(wanted);
    } catch {
      if (!wanted) { setMediaError('Microphone access denied.'); return; }
      // A remembered device can simply be gone — an unplugged USB-C mic is the
      // common case on a phone. Fall back to the system default rather than
      // leaving the host silent.
      try {
        stream = await open('');
        setMicDeviceId('');
        micDeviceIdRef.current = '';
      } catch { setMediaError('Microphone access denied.'); return; }
    }
    const ctx = ensureAudioGraph();
    micStreamRef.current = stream;
    micSourceRef.current = ctx.createMediaStreamSource(stream);
    micSourceRef.current.connect(micGainNodeRef.current!);
    setMicOn(true);
    // Device labels stay blank until mic permission is granted, so this is the
    // first moment a picker can show real names.
    void refreshAudioInputsRef.current?.();
  }, [ensureAudioGraph]);
  const stopMic = useCallback(() => {
    micStreamRef.current?.getTracks().forEach((t) => t.stop());
    micStreamRef.current = null;
    micSourceRef.current?.disconnect();
    micSourceRef.current = null;
    setMicOn(false);
  }, []);

  const startCam = useCallback(async (facing?: 'user' | 'environment', deviceId?: string) => {
    if (camStreamRef.current) return;
    const want = facing ?? camFacingRef.current;
    const id = deviceId ?? camDeviceIdRef.current;
    // Deliberately NO size or aspect constraints.
    //
    // Asking for 1280×720 was actively counter-productive: the browser picks
    // the nearest supported mode, and on Android that pinned the capture to
    // LANDSCAPE even on a portrait page. Left alone, the browser hands back its
    // natural orientation — which follows the device. Whatever shape arrives,
    // the compositor fits it (see drawFitWithBackdrop), so there's nothing to
    // gain by fighting the camera for a specific resolution.
    // Resolution has to be set HERE, at open time. applyConstraints on a live
    // track can only crop DOWN from the mode the camera was opened with — it
    // cannot promote 640×480 to 1080p, which is why every post-open upgrade
    // silently did nothing and the frame stayed at the 640×480 default.
    //
    // Portrait shape first (some devices honour it), then a high-res landscape
    // mode, then bare. Each result is measured below and the best kept.
    const base: MediaTrackConstraints = id
      ? { deviceId: { exact: id } }
      : { facingMode: { ideal: want } };
    // Open ONCE with no size constraints — this always works and is what the
    // browser considers natural for the device. Only if the RENDERED frame
    // comes back landscape do we probe a couple of portrait modes, and we keep
    // a working stream the whole time.
    const openWith = async (extra: MediaTrackConstraints) => {
      try { return await navigator.mediaDevices.getUserMedia({ video: { ...base, ...extra } }); }
      catch (err) { lastErr = err; return null; }
    };

    // Orientation MUST be judged from the video element, not getSettings():
    // Firefox rotates for you and reports a landscape track (1920×824) while
    // the element renders portrait (824×1920). Trusting the track settings
    // made us "fix" a stream that was already correct, which is what broke
    // Firefox after Chrome started working.
    const attach = (ms: MediaStream) => new Promise<HTMLVideoElement>((resolve) => {
      const v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.srcObject = ms;
      void v.play().catch(() => { /* drawn once frames arrive */ });
      if (v.readyState >= 1 && v.videoWidth) { resolve(v); return; }
      const done = () => resolve(v);
      v.addEventListener('loadedmetadata', done, { once: true });
      setTimeout(done, 1200);   // never hang on a camera that won't report
    });

    let stream: MediaStream | null = null;
    let lastErr: unknown = null;
    const triedModes: string[] = [];

    stream = await openWith({});
    // NotReadableError / AbortError both mean "the source couldn't start" — busy,
    // still releasing from a previous open, or (common in a desktop browser /
    // DevTools device emulation) the facingMode constraint tripped it up. Give
    // it a beat and retry, then as a last resort drop facingMode entirely and
    // take whatever camera the browser will give.
    const startFailed = () => /NotReadableError|AbortError/.test((lastErr as { name?: string } | null)?.name ?? '');
    if (!stream && startFailed()) {
      await new Promise((r) => setTimeout(r, 500));
      stream = await openWith({});
      if (!stream) {
        try { stream = await navigator.mediaDevices.getUserMedia({ video: true }); }
        catch (err) { lastErr = err; }
      }
    }
    let el = stream ? await attach(stream) : null;

    if (stream && el && portraitRef.current && el.videoWidth >= el.videoHeight && el.videoWidth) {
      triedModes.push(`${el.videoWidth}x${el.videoHeight}`);
      // At most TWO probes, each with the camera fully released first.
      for (const mode of [
        { width: { ideal: 1080 }, height: { ideal: 1920 } },
        { width: { ideal: 720 }, height: { ideal: 1280 } },
      ]) {
        stream.getTracks().forEach((t) => t.stop());
        await new Promise((r) => setTimeout(r, 200));
        const candidate = await openWith(mode);
        if (!candidate) {
          // Camera refused — reopen the plain one so we're never left empty.
          stream = await openWith({});
          el = stream ? await attach(stream) : null;
          break;
        }
        stream = candidate;
        el = await attach(candidate);
        if (el.videoHeight > el.videoWidth) break;         // portrait — done
        triedModes.push(`${el.videoWidth}x${el.videoHeight}`);
      }
    }

    // Resolution top-up — RESOLUTION ONLY, never shape.
    //
    // Hard-won: when the browser already hands back a pre-rotated portrait
    // frame (Firefox does), any attempt to renegotiate its SHAPE makes things
    // worse. Asking for a bigger long edge alone got an ultra-wide 1920×824
    // (correct orientation, some crop); asking for whole 16:9 modes made
    // Firefox stop pre-rotating altogether, so the frame came back landscape
    // and the compositor's auto-rotation spun the picture.
    //
    // So: one axis, and only when the frame is genuinely small. Anything that
    // disturbs the rendered orientation is reverted immediately.
    if (stream && el) {
      const track = stream.getVideoTracks()[0];
      const st0 = track?.getSettings?.() ?? {};
      const sw0 = st0.width ?? 0, sh0 = st0.height ?? 0;
      const elem = el;
      const longEdge = Math.max(elem.videoWidth, elem.videoHeight);
      const wasTall = elem.videoHeight > elem.videoWidth;

      const settle = () => new Promise<void>((resolve) => {
        let done = false;
        const finish = () => { if (done) return; done = true; elem.removeEventListener('resize', finish); resolve(); };
        elem.addEventListener('resize', finish);
        setTimeout(finish, 700);
      });

      if (track && sw0 && sh0 && longEdge > 0 && longEdge < 1280) {
        try {
          await track.applyConstraints(
            sh0 >= sw0 ? { height: { ideal: 1920 } } : { width: { ideal: 1920 } },
          );
          await settle();
          // The ONLY thing that disqualifies the upgrade: the rendered frame
          // changed orientation. That flips the compositor's rotation decision
          // and shows the picture sideways.
          if (wasTall !== (elem.videoHeight > elem.videoWidth)) {
            await track.applyConstraints({ width: { ideal: sw0 }, height: { ideal: sh0 } });
            await settle();
          }
        } catch { /* keep whatever we already have */ }
      }
    }

    if (!stream) {
      if (id) {
        // The chosen lens genuinely won't open. Revert to automatic so the host
        // still has a picture, and record why so the picker can explain itself
        // instead of appearing to silently snap back.
        setCamDeviceId('');
        camDeviceIdRef.current = '';
        try { localStorage.removeItem(CAM_DEVICE_KEY); } catch { /* private mode */ }
        const name = (lastErr as { name?: string } | null)?.name ?? '';
        setLensError(
          name === 'NotReadableError'
            ? 'That lens is busy or unavailable — another app may be using it.'
            : "Your browser wouldn't open that lens directly.",
        );
        return startCamRef.current?.(want, '');
      }
      // Report the ACTUAL failure — "denied" is misleading when the camera was
      // allowed but is busy (NotReadableError: another tab/app holds it, common
      // when debugging in a desktop browser) or genuinely absent.
      const errName = (lastErr as { name?: string } | null)?.name ?? '';
      setMediaError(
        errName === 'NotAllowedError' || errName === 'SecurityError'
          ? 'Camera access denied.'
          : errName === 'NotReadableError' || errName === 'AbortError'
            ? 'The camera could not be started — it may be in use by another app or browser tab. Close it, then try again.'
            : errName === 'NotFoundError' || errName === 'OverconstrainedError'
              ? 'No usable camera was found.'
              : `Could not open the camera${errName ? ` (${errName})` : ''}.`,
      );
      return;
    }

    camTriedModesRef.current = triedModes;
    // Which rotation entry applies to the lens we just opened.
    const openedId = stream.getVideoTracks()[0]?.getSettings?.().deviceId;
    rotKeyRef.current = openedId || want;

    camStreamRef.current = stream;
    const v = el ?? await attach(stream);
    camVideoRef.current = v;
    setCamOn(true);
    // Drop the frozen frame as soon as the new camera produces one.
    const clearFreeze = () => { camFreezeRef.current = null; };
    if (v.readyState >= 2 && v.videoWidth) clearFreeze();
    else v.addEventListener('loadeddata', clearFreeze, { once: true });
    setOpenCamId(openedId || '');
    // The lens's own zoom, if it has one. A new track starts at its default
    // (1×): restore whatever the host had picked on it (a lens change resets
    // that to 1× first).
    const zcaps = (stream.getVideoTracks()[0]?.getCapabilities?.() as { zoom?: { min: number; max: number } } | undefined)?.zoom;
    const range: ZoomRange = zcaps && zcaps.max > zcaps.min ? { min: zcaps.min, max: zcaps.max, hardware: true } : SOFT_ZOOM;
    zoomRangeRef.current = range;
    setZoomRange(range);
    const keep = Math.min(range.max, Math.max(range.min, camZoomRef.current));
    const opened = (stream.getVideoTracks()[0]?.getSettings?.() as { zoom?: number } | undefined)?.zoom;
    softZoomRef.current = 1;
    // Some lenses open at their own default instead of 1×: set ours.
    if (keep !== 1 || (range.hardware && opened != null && Math.abs(opened - 1) > 0.05)) {
      setTimeout(() => applyZoomRef.current?.(keep), 0);
    } else setCamZoomLevel(1);
    // Adding a camera almost always means you want to be heard too — bring the
    // mic along unless it's already running.
    if (!micStreamRef.current) void startMic();
  }, [startMic]);
  const startCamRef = useRef<((f?: 'user' | 'environment', d?: string) => Promise<void>) | null>(null);
  const stopCam = useCallback((freeze = false) => {
    // Grab the current frame BEFORE tearing the track down, so the compositor
    // has something to show while the next camera spins up.
    const v = camVideoRef.current;
    if (freeze && v && v.videoWidth > 0) {
      const c = camFreezeRef.current ?? document.createElement('canvas');
      c.width = v.videoWidth;
      c.height = v.videoHeight;
      try {
        c.getContext('2d')?.drawImage(v, 0, 0);
        camFreezeRef.current = c;
      } catch { camFreezeRef.current = null; }
    } else if (!freeze) {
      camFreezeRef.current = null;
    }
    camStreamRef.current?.getTracks().forEach((t) => t.stop());
    camStreamRef.current = null;
    camVideoRef.current = null;
    setCamOn(false);
  }, []);

  startCamRef.current = startCam;

  /** Flip between the front and back camera. Safe while live: the compositor
   *  reads whatever `camVideoRef` currently points at, and the PUBLISHED track
   *  is the program canvas — not the camera — so viewers see no renegotiation,
   *  just the picture changing. */
  const switchCamera = useCallback(async () => {
    const next = camFacingRef.current === 'user' ? 'environment' : 'user';
    camFacingRef.current = next;
    setCamFacing(next);
    camZoomRef.current = 1;
    // Clear any pinned lens: it belongs to the side we're leaving, and an
    // explicit deviceId outranks facingMode, so flipping would do nothing.
    setCamDeviceId('');
    camDeviceIdRef.current = '';
    try {
      localStorage.setItem(CAM_FACING_KEY, next);
      localStorage.removeItem(CAM_DEVICE_KEY);
    } catch { /* private mode */ }
    stopCam(true);
    await startCam(next, '');
  }, [startCam, stopCam]);

  useEffect(() => {
    if (mobileSheet !== 'lens') return;
    const tick = () => {
      const v = camVideoRef.current;
      const track = camStreamRef.current?.getVideoTracks()[0];
      const st = (track?.getSettings?.() ?? {}) as { width?: number; height?: number };
      const caps = track?.getCapabilities?.() as {
        zoom?: { min: number; max: number };
        width?: { min?: number; max?: number };
        height?: { min?: number; max?: number };
        aspectRatio?: { min?: number; max?: number };
      } | undefined;
      const c = canvasRef.current;
      const frame = v ? `${v.videoWidth}×${v.videoHeight}` : 'none';
      const shape = v && v.videoHeight > v.videoWidth ? 'portrait' : 'landscape';
      const eff = (((camRotRef.current[rotKeyRef.current] ?? camAutoTurnsRef.current) % 4) + 4) % 4;
      effTurnsRef.current = eff;
      setEffTurns(eff);
      setCamDiag(
        `sensor ${st.width ?? '?'}×${st.height ?? '?'} · frame ${frame} (${shape})`
        + ` · canvas ${c?.width ?? 0}×${c?.height ?? 0}`
        + ` · rot auto ${camAutoTurnsRef.current * 90}° applied ${effTurnsRef.current * 90}°`
        + `${camRotRef.current[rotKeyRef.current] === undefined ? '' : ' (override)'}`
        + ` · rejected [${camTriedModesRef.current.join(' ') || 'none'}]`
        + ` · screen ${(screen.orientation?.type ?? '?')}@${screen.orientation?.angle ?? '?'}°`
        + ` · zoom ${caps?.zoom ? `hardware ${caps.zoom.min}–${caps.zoom.max}` : 'software'}`
        + ` @${camZoomLevel.toFixed(1)}×`
        + ` · supports w ${caps?.width?.min ?? '?'}–${caps?.width?.max ?? '?'}`
        + ` h ${caps?.height?.min ?? '?'}–${caps?.height?.max ?? '?'}`
        + ` ar ${caps?.aspectRatio?.min?.toFixed(2) ?? '?'}–${caps?.aspectRatio?.max?.toFixed(2) ?? '?'}`,
      );
    };
    tick();
    const id = window.setInterval(tick, 800);
    return () => window.clearInterval(id);
  }, [mobileSheet, camZoomLevel]);

  /** Pick a specific lens (main / ultra-wide / tele), on either side. */
  const selectCamera = useCallback(async (deviceId: string, facing?: Facing | null) => {
    setLensError('');
    setCamDeviceId(deviceId);
    camDeviceIdRef.current = deviceId;
    camZoomRef.current = 1;
    if (facing && facing !== camFacingRef.current) {
      camFacingRef.current = facing;
      setCamFacing(facing);
      try { localStorage.setItem(CAM_FACING_KEY, facing); } catch { /* private mode */ }
    }
    try {
      if (deviceId) localStorage.setItem(CAM_DEVICE_KEY, deviceId);
      else localStorage.removeItem(CAM_DEVICE_KEY);
    } catch { /* private mode */ }
    stopCam(true);
    // Phones need a moment to actually release the previous lens; reopening
    // immediately gets a NotReadableError on some Android builds.
    await new Promise((r) => setTimeout(r, 150));
    await startCam(undefined, deviceId);
  }, [startCam, stopCam]);
  selectCameraRef.current = selectCamera;

  const applyZoomRef = useRef<((n: number) => void) | null>(null);
  const applyZoom = useCallback((level: number) => {
    const range = zoomRangeRef.current;
    const next = Math.max(range.min, Math.min(range.max, Math.round(level * 100) / 100));
    setCamZoomLevel(next);
    camZoomRef.current = next;
    const track = camStreamRef.current?.getVideoTracks()[0];
    if (track && range.hardware) {
      // The lens's own zoom, in its own factors: the phone can switch to
      // another physical lens (ultra-wide below 1×, tele) instead of cropping.
      softZoomRef.current = 1;
      // `zoom` is a standard capability but isn't in lib.dom's constraint type.
      void track.applyConstraints({ advanced: [{ zoom: next }] } as unknown as MediaTrackConstraints)
        .catch(() => { softZoomRef.current = Math.max(1, next); });
    } else {
      softZoomRef.current = next;
    }
  }, []);

  applyZoomRef.current = applyZoom;

  /** Switch the main microphone (internal ↔ USB-C/Bluetooth). */
  const selectMic = useCallback(async (deviceId: string) => {
    setMicDeviceId(deviceId);
    micDeviceIdRef.current = deviceId;
    try { localStorage.setItem(MIC_DEVICE_KEY, deviceId); } catch { /* private mode */ }
    stopMic();
    await startMic(deviceId);
  }, [startMic, stopMic]);

  // --- OBS / external encoder (WHIP ingress) -------------------------------
  // The ingress joins the room as its own participant (identity
  // `obs-ingress-<room>`, already excluded from viewer counts by the `obs-`
  // rule). We attach its video track to a hidden <video> and register it as a
  // normal source, so every scene — fullscreen, PiP overlay, split — works
  // with it exactly like a screen share.
  // --- collab guest -------------------------------------------------------
  // A viewer the host promoted. Exactly one at a time (enforced server-side):
  // the stacked scene has room for one, and a second remote decode on top of
  // compositing + encoding is what tips a phone into dropping frames.
  //
  // Deliberately identified by "a remote participant publishing video that
  // isn't the OBS ingress" rather than by reading room metadata: the track
  // arriving IS the thing we need, and keying off it means the source appears
  // and disappears exactly when there are frames to show.
  const GUEST_SOURCE_ID = 'guest';
  const { raisedHands, lowerHandFor } = useHandRaise();
  const { promote, demote, pending: modPending } = useHostControls(roomName);
  const [collabError, setCollabError] = useState('');

  const OBS_SOURCE_ID = 'obs';
  const remoteTracks = useTracks([Track.Source.Camera, Track.Source.Microphone], { onlySubscribed: false });

  // OBS's H.264 that this browser can't show: remember it, swap the OBS
  // address for a re-encoded one and ask for it in the OBS dialog.
  const obsVideoPub = useMemo(() => (remoteTracks.find(
    (t) => t.participant.identity.startsWith('obs-ingress-') && t.publication?.kind === 'video',
  )?.publication ?? null) as RemoteTrackPublication | null, [remoteTracks]);
  const switchObsToVp8 = useCallback(async () => {
    rememberObsNeedsVp8();
    setObsBusy(true);
    setObsError('');
    try {
      const info = await startWhipIngress({ transcode: true });
      if (!info) throw new Error('Could not set up OBS ingest');
      setObsInfo(info);
      setObsSwitched(true);
    } catch (err) {
      setObsError(err instanceof Error ? err.message : 'Could not set up OBS ingest');
    } finally {
      setObsBusy(false);
      setExternalKind('obs');
      externalKindRef.current = 'obs';
      setObsOpen(true);
    }
  }, [startWhipIngress]);
  useUndecodableVideo(obsVideoPub, () => { void switchObsToVp8(); });

  // One collab guest at a time. The button also disables on `guestIdentity`,
  // but that state only lands once the guest's track ARRIVES — so two quick taps
  // on different raised hands would promote both before it populates. Gate
  // synchronously on a ref, and stays claimed until the guest actually leaves
  // (reset in the teardown) so the window between promote and track-arrival is
  // covered too.
  const pendingGuestRef = useRef(false);
  const [accepting, setAccepting] = useState(false);
  // A battle takes the whole screen (and the mix-minus): no guest during one.
  const battleOnAirRef = useRef(false);
  const acceptGuest = useCallback(async (identity: string) => {
    if (pendingGuestRef.current || guestIdentityRef.current) return;
    if (battleOnAirRef.current) { setCollabError('Not during a battle'); return; }
    pendingGuestRef.current = true;
    setAccepting(true);
    setCollabError('');
    try {
      await promote(identity);
      lowerHandFor(identity);
      // Straight to the mixer. The first thing that matters after a guest joins
      // is their level, and they arrive at whatever gain their mic happens to
      // have — leaving the host to find the audio sheet themselves while a
      // stranger is already talking over them.
      setMobileSheet('mic');
      // The scene switch happens when their track actually ARRIVES, not here —
      // flipping to a stacked layout before there are frames shows a dead half.
    } catch (err) {
      pendingGuestRef.current = false;   // failed — free the slot for a retry
      setCollabError(err instanceof Error ? err.message : 'Could not bring them on');
    } finally {
      setAccepting(false);
    }
  }, [promote, lowerHandFor]);

  const declineGuest = useCallback((identity: string) => {
    lowerHandFor(identity);
  }, [lowerHandFor]);

  const removeGuest = useCallback((_identity: string) => {
    // Immediate, full teardown (demotes + clears the source + slot + monitor).
    // Not just demote(): with the drop-grace in place, a demoted-but-still-
    // connected guest would otherwise be "held" rather than removed.
    setCollabError('');
    tearDownGuestRef.current();
  }, []);

  const guestVideoElRef = useRef<HTMLVideoElement | null>(null);
  const [guestIdentity, setGuestIdentity] = useState<string | null>(null);
  // Mirrors guestIdentity for the track effect, which must not re-run (and
  // re-subscribe) every time the identity state changes.
  const guestIdentityRef = useRef<string | null>(null);
  // True while we've collapsed the split because the guest's camera went muted
  // (backgrounded / toggled off) but they're STILL connected — so the next tick
  // that sees their video again knows to restore the split rather than leaving
  // it on the host's camera.
  const guestSceneHeldRef = useRef(false);
  // Pending "the guest disconnected" timer. Started on a drop, cancelled if they
  // reconnect within GUEST_DROP_GRACE_MS; only on expiry do we actually demote
  // and free the slot.
  const guestDropTimerRef = useRef<number | null>(null);

  // Publish/unpublish the mix-minus monitor, SERIALIZED through monitorOpRef so
  // rapid guest churn can't race the two async LiveKit calls into an orphaned
  // track. Each op re-checks the current ref, so back-to-back publish or
  // unpublish is idempotent.
  const publishMonitor = useCallback(() => {
    monitorOpRef.current = monitorOpRef.current.then(async () => {
      const lp = localParticipantRef.current;
      const mt = monitorDestRef.current?.stream.getAudioTracks()[0];
      if (!lp || !mt || monitorTrackRef.current) return;
      try {
        await lp.publishTrack(mt, { source: Track.Source.Microphone, name: HOST_MONITOR_TRACK });
        monitorTrackRef.current = mt;
      } catch { /* leave ref null — retried when the next guest comes on */ }
    });
  }, []);
  const unpublishMonitor = useCallback(() => {
    monitorOpRef.current = monitorOpRef.current.then(async () => {
      const lp = localParticipantRef.current;
      const mt = monitorTrackRef.current;
      if (!mt) return;
      // Keep the track alive (stopTrack=false): it belongs to the persistent
      // audio graph and is re-published for the next guest.
      try { await lp?.unpublishTrack(mt, false); } catch { /* already gone */ }
      monitorTrackRef.current = null;
    });
  }, []);

  // Fully release the collab guest: revoke the grant (which also clears the
  // room's `collabGuest` approval server-side, freeing the single slot), drop
  // their mixer source, and stop the monitor. Called on an explicit Remove or
  // when the drop-grace expires — NOT on a transient mute/reconnect.
  const tearDownGuest = useCallback(() => {
    if (guestDropTimerRef.current !== null) { clearTimeout(guestDropTimerRef.current); guestDropTimerRef.current = null; }
    guestSceneHeldRef.current = false;
    pendingGuestRef.current = false;
    const leaving = guestIdentityRef.current;
    if (leaving) {
      guestIdentityRef.current = null;
      void demote(leaving).catch(() => { /* host can still Remove manually */ });
    }
    if (sharesMapRef.current.has(GUEST_SOURCE_ID)) {
      const gone = sharesMapRef.current.get(GUEST_SOURCE_ID);
      try { gone?.audioSrc?.disconnect(); gone?.gainNode?.disconnect(); } catch { /* already torn down */ }
      delete analysersRef.current[GUEST_SOURCE_ID];
      sharesMapRef.current.delete(GUEST_SOURCE_ID);
      setShares((prev) => prev.filter((x) => x.id !== GUEST_SOURCE_ID));
      setSource((prev) => (prev === `share:${GUEST_SOURCE_ID}` ? null : prev));
    }
    unpublishMonitor();
    guestNameRef.current = null;
    setGuestIdentity(null);
  }, [demote, unpublishMonitor]);
  const tearDownGuestRef = useRef(tearDownGuest);
  tearDownGuestRef.current = tearDownGuest;

  useEffect(() => {
    // A collab guest is a REMOTE participant publishing video that isn't the
    // OBS ingress.
    //
    // `!t.participant.isLocal` is load-bearing: useTracks returns the local
    // participant's tracks too, so without it the studio matched its OWN
    // published program feed, registered itself as a guest source and flipped
    // to the stacked scene — the program composited into itself. (The OBS
    // effect never hit this because `obs-ingress-` can't match a local
    // identity.)
    // `!isMuted` is what makes LEAVING work. setCameraEnabled(false) on the
    // guest's side mutes the publication rather than removing it, so matching
    // on the publication alone left the studio believing a guest was still on
    // air: the stacked scene stayed, and the host was left as a cropped strip
    // in the top half with a dead region underneath.
    const guestPub = remoteTracks.find(
      (t) => !t.participant.isLocal
        && !t.participant.identity.startsWith('obs-')
        && t.publication?.kind === 'video'
        && t.publication?.isMuted !== true,
    );

    if (!guestPub) {
      // Was a guest ACTUALLY on air? This effect re-runs on every remoteTracks
      // tick — and most of the time there is no guest at all. Only react when
      // the thing that went away was the guest.
      const hadGuest = !!guestIdentityRef.current || sharesMapRef.current.has(GUEST_SOURCE_ID);
      if (!hadGuest) return;

      // Collapse the split — a muted or absent guest leaves a dead half.
      setScene((prev) => (prev === 'splitv' || prev === 'split' ? 'cam' : prev));
      guestSceneHeldRef.current = true;

      // MUTE vs DROP. `guestPub` requires an UNMUTED video, so a guest who
      // backgrounds their phone (LiveKit auto-mutes the track) or toggles their
      // camera off lands here alongside one who fully disconnected.
      const stillConnected = !!guestIdentityRef.current
        && participants.some((p) => p.identity === guestIdentityRef.current);
      if (stillConnected) {
        // Muted but present — hold indefinitely; cancel any pending drop timer.
        if (guestDropTimerRef.current !== null) { clearTimeout(guestDropTimerRef.current); guestDropTimerRef.current = null; }
        return;
      }

      // Disconnected. This is a phone dropping (airplane mode / tunnel) as often
      // as a real leave. DON'T demote yet: the approval lives in room metadata
      // (`collabGuest`) so a reconnecting guest is re-granted publish and comes
      // straight back on air — demoting here would revoke that and force them to
      // ask again. Give them a grace window; only tear down if they don't
      // return. (An explicit host Remove tears down immediately.)
      if (guestDropTimerRef.current === null) {
        guestDropTimerRef.current = window.setTimeout(() => {
          guestDropTimerRef.current = null;
          tearDownGuestRef.current();
        }, GUEST_DROP_GRACE_MS);
      }
      return;
    }

    // Guest video is present → they're here (or just reconnected). Cancel any
    // pending drop timer so a returning guest keeps their slot + grant.
    if (guestDropTimerRef.current !== null) { clearTimeout(guestDropTimerRef.current); guestDropTimerRef.current = null; }

    const identity = guestPub.participant.identity;
    // Prefer the display NAME the server attached to the token. /listen sets it
    // to the signed-in Hive username, so this shows "@alice" rather than the
    // raw participant id — and for a genuine anonymous viewer it falls back to
    // the identity, which is all there is.
    const displayName = guestPub.participant.name || identity;
    const pub = guestPub.publication;
    if (pub && !pub.isSubscribed && 'setSubscribed' in pub) {
      (pub as { setSubscribed(v: boolean): void }).setSubscribed(true);
    }
    const track = pub?.track?.mediaStreamTrack;
    if (!track) return;

    let el = guestVideoElRef.current;
    if (!el) {
      el = document.createElement('video');
      el.muted = true;
      el.playsInline = true;
      guestVideoElRef.current = el;
    }
    const attachTo = (target: HTMLVideoElement) => {
      target.srcObject = new MediaStream([track]);
      void target.play().catch(() => { /* autoplay of a muted el rarely fails */ });
    };

    // Wire the guest's mic into the studio mixer: a fader for the host, behind
    // the live/standby gate, and INTO studio-mix (so viewers + the recording get
    // it). This MUST be retried on later ticks: goOnAir() enables camera then
    // mic, so the audio publication usually lands a tick AFTER the video — on
    // the first pass there's no audio track yet. Missing this left the guest
    // unmixed: no fader, ungated, and (now that RoomAudio no longer plays raw
    // guest mics) inaudible. Returns true the tick it succeeds.
    const wireGuestAudio = (entry: ShareEntry): boolean => {
      if (entry.hasAudio) return false;
      const audioPub = remoteTracks.find(
        (t) => !t.participant.isLocal
          && t.participant.identity === identity
          && t.publication?.kind === 'audio',
      )?.publication;
      if (audioPub && !audioPub.isSubscribed && 'setSubscribed' in audioPub) {
        (audioPub as { setSubscribed(v: boolean): void }).setSubscribed(true);
      }
      const audioTrack = audioPub?.track?.mediaStreamTrack;
      if (!audioTrack) return false;
      const ctx = ensureAudioGraph();
      const gainNode = ctx.createGain();
      gainNode.gain.value = 1;
      connectAudioTrack(GUEST_SOURCE_ID, gainNode);
      entry.audioSrc = ctx.createMediaStreamSource(new MediaStream([audioTrack]));
      entry.audioSrc.connect(gainNode);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      gainNode.connect(analyser);
      entry.gainNode = gainNode;
      entry.analyser = analyser;
      analysersRef.current[GUEST_SOURCE_ID] = analyser;
      entry.hasAudio = true;
      return true;
    };

    // Re-attach rather than bail — same StrictMode/remount trap as OBS, where
    // a stale <video> with no srcObject sat in the compositor forever.
    const existing = sharesMapRef.current.get(GUEST_SOURCE_ID);
    if (existing) {
      if (existing.video !== el || !el.srcObject) { existing.video = el; attachTo(el); }
      // Audio commonly arrives after the video — wire it now if it just landed,
      // and surface the fader (renders only when hasAudio).
      if (wireGuestAudio(existing)) {
        setShares((prev) => prev.map((x) => (x.id === GUEST_SOURCE_ID ? { ...x, hasAudio: true } : x)));
      }
      // Their camera is back after a mute-hold — restore the split we collapsed.
      if (guestSceneHeldRef.current) {
        guestSceneHeldRef.current = false;
        setScene((prev) => (prev === 'cam' ? 'splitv' : prev));
      }
      guestNameRef.current = displayName;
      guestIdentityRef.current = identity;
      setGuestIdentity(identity);
      return;
    }

    attachTo(el);

    const entry: ShareEntry = {
      id: GUEST_SOURCE_ID,
      label: displayName,
      stream: new MediaStream(),
      video: el,
      hasAudio: false,
      reattach: attachTo,
    };
    wireGuestAudio(entry);

    sharesMapRef.current.set(GUEST_SOURCE_ID, entry);
    setShares((prev) => [...prev, { id: GUEST_SOURCE_ID, label: displayName, hasAudio: entry.hasAudio, gain: 1, muted: false }]);
    setSource(`share:${GUEST_SOURCE_ID}`);
    setScene('splitv');
    guestNameRef.current = displayName;
    guestIdentityRef.current = identity;
    setGuestIdentity(identity);

    // Publish the mix-minus monitor now that there's a guest to hear it (a
    // second Microphone track named HOST_MONITOR_TRACK — the on-air guest
    // subscribes to THIS instead of studio-mix, so they hear the room minus
    // their own bounced-back voice). Serialized against unpublish.
    publishMonitor();
  }, [remoteTracks, participants, ensureAudioGraph, demote, localParticipant, publishMonitor, unpublishMonitor]);

  // --- live battle (H16) -------------------------------------------------
  // The state, actions and the cross-room link live in useStudioBattle; the
  // picture is one layer (lib/battleLayout) drawn in place of the scene. Here:
  // the other host's audio into the mix (kept out of our monitor), and our
  // monitor published so THEY can mix us without hearing themselves.
  const battleGet = useCallback(async (path: string) => {
    const token = apiClient.getSessionToken?.();
    const res = await fetch(`${apiBaseUrl.replace(/\/$/, '')}${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }, [apiBaseUrl, apiClient]);
  const battleApi = useMemo(() => ({ post: authedPost, get: battleGet }), [authedPost, battleGet]);
  const battle = useStudioBattle(roomName, localParticipant?.identity || setupUser || '', livekitServerUrl, battleApi);
  battleOnAirRef.current = battle.onAir;
  const [battleOpen, setBattleOpen] = useState(false);
  // The Live tab (and on phones the Live sheet, which replaced the Battle rail
  // button) opens the battle panel too.
  const liveBattle = useMemo(() => ({
    onAir: battle.onAir,
    opponent: battle.them?.host ?? null,
    onOpen: () => { setMobileSheet(null); setBattleOpen(true); },
  }), [battle.onAir, battle.them?.host]);
  const battleDrawRef = useRef<{ video: HTMLVideoElement | null; waiting: string } | null>(null);
  battleDrawRef.current = battle.onAir
    ? { video: battle.link.video, waiting: `Connecting to @${battle.them?.host ?? ''}…` }
    : null;

  useEffect(() => {
    const track = battle.link.audio;
    if (!track) return undefined;
    const ctx = ensureAudioGraph();
    const gain = ctx.createGain();
    gain.gain.value = 1;
    connectAudioTrack(BATTLE_SOURCE_KEY, gain);
    const src = ctx.createMediaStreamSource(new MediaStream([track]));
    src.connect(gain);
    return () => {
      try { src.disconnect(); gain.disconnect(); } catch { /* already gone */ }
      const lim = limiterMapRef.current.get(BATTLE_SOURCE_KEY);
      if (lim) { try { lim.disconnect(); } catch { /* already gone */ } limiterMapRef.current.delete(BATTLE_SOURCE_KEY); }
    };
  }, [battle.link.audio, ensureAudioGraph, connectAudioTrack]);

  useEffect(() => {
    if (!battle.onAir) return undefined;
    ensureAudioGraph();
    publishMonitor();
    return () => { if (!guestIdentityRef.current) unpublishMonitor(); };
  }, [battle.onAir, ensureAudioGraph, publishMonitor, unpublishMonitor]);

  const { eligible: relayEligible, warm: warmRelay } = gpuRelay;
  const openObsSetup = useCallback(async () => {
    setExternalKind('obs');
    externalKindRef.current = 'obs';
    // The GPU server takes minutes to start: start it while OBS is set up.
    if (relayEligible) void warmRelay();
    setObsBusy(true);
    setObsError('');
    try {
      // H.264 as OBS sends it, not re-encoded: re-encoding cost the server
      // about a CPU core per OBS source, and the studio re-encodes its canvas
      // anyway. A browser that can't show H.264 (Firefox without OpenH264
      // and the like) can't be told apart up front: getCapabilities() and an
      // SDP probe both claim H.264 there. So the studio watches instead (the
      // effect below): no frame from an H.264 OBS source within a few seconds
      // switches this browser to a VP8 address, for good (OBS_VP8_KEY).
      const info = await startWhipIngress({ transcode: obsNeedsVp8() });
      if (!info) throw new Error(whipError || 'Could not set up OBS ingest');
      setObsInfo(info);
      setObsOpen(true);
    } catch (err) {
      setObsError(err instanceof Error ? err.message : 'Could not set up OBS ingest');
      setObsOpen(true);
    } finally {
      setObsBusy(false);
    }
  }, [startWhipIngress, whipError, roomName, relayEligible, warmRelay]);

  // The phone / tablet screen: a guide to mirror it to this computer, then the
  // window is shared like any other (addShare). No ingress, no app on the phone.
  const [phoneGuideOpen, setPhoneGuideOpen] = useState(false);

  useEffect(() => {
    // Match on the PUBLICATION only — deliberately NOT on `publication.track`,
    // which is undefined until we subscribe. Requiring it here meant the
    // publication was never found, so the setSubscribed() call below was
    // unreachable and the feed never arrived.
    const obsVideo = remoteTracks.find(
      (t) => t.participant.identity.startsWith('obs-ingress-')
        && t.publication?.kind === 'video',
    );

    // Gone (OBS disconnected) → drop the source so scenes fall back.
    if (!obsVideo) {
      if (sharesMapRef.current.has(OBS_SOURCE_ID)) {
        const gone = sharesMapRef.current.get(OBS_SOURCE_ID);
        gone?.audioSrc?.disconnect();
        gone?.gainNode?.disconnect();
        gone?.analyser?.disconnect();
        delete analysersRef.current[OBS_SOURCE_ID];
        try { obsVideoElRef.current?.pause(); } catch { /* ignore */ }
        sharesMapRef.current.delete(OBS_SOURCE_ID);
        setShares((prev) => prev.filter((x) => x.id !== OBS_SOURCE_ID));
        setSource((prev) => (prev === `share:${OBS_SOURCE_ID}` ? null : prev));
        setObsLive(false);
      }
      return;
    }

    // Make sure we're actually subscribed — without this the publication can
    // sit there unsubscribed and no frames ever arrive.
    const pub = obsVideo.publication!;
    if (!pub.isSubscribed && 'setSubscribed' in pub) {
      (pub as { setSubscribed(v: boolean): void }).setSubscribed(true);
      return; // re-runs once the track lands
    }
    if (!pub.track) return;
    // Belt and braces: make sure the server is actually sending this track at
    // full quality even if some adaptive logic decided otherwise.
    try {
      (pub as { setEnabled?(v: boolean): void }).setEnabled?.(true);
      (pub as { setVideoQuality?(q: number): void }).setVideoQuality?.(2 /* HIGH */);
    } catch { /* older SDKs */ }

    const track = obsVideo.publication!.track!;
    const el = obsVideoElRef.current;
    if (!el) return; // element not mounted yet — effect re-runs
    const attachTo = (video: HTMLVideoElement) => {
      video.muted = true;         // audio is mixed separately, never from here
      try { track.attach(video); } catch { /* already attached */ }
      void video.play().catch(() => { /* drawn once frames arrive */ });
    };

    // Already wired? Re-attach rather than bail. A remount (React StrictMode
    // under the dev server, or any parent re-key) throws away the <video> and
    // LiveKit detaches the track with it — but sharesMapRef is a ref, so it
    // survives and still points at the dead element. Bailing here left that
    // stale element in the compositor forever: no srcObject, no frames, and
    // LiveKit dropping the layers because nothing was attached anymore.
    // Route OBS / phone audio through the studio mixer rather than letting
    // viewers hear the raw ingress track: that gives it a fader AND puts it
    // behind the live/standby gate (preMaster → master), so it can't leak over
    // the "Starting soon" slate. RoomAudio drops `obs-` identities so nobody
    // hears it twice. The audio track often lands a moment AFTER the video
    // (and the app may only start sending sound later), so this runs on every
    // pass until it is wired, not just when the source is first registered.
    const wireAudio = (entry: ShareEntry): boolean => {
      if (entry.audioSrc) return false;
      const obsAudioPub = remoteTracks.find(
        (t) => t.participant.identity.startsWith('obs-ingress-')
          && t.publication?.kind === 'audio',
      )?.publication;
      if (obsAudioPub && !obsAudioPub.isSubscribed && 'setSubscribed' in obsAudioPub) {
        (obsAudioPub as { setSubscribed(v: boolean): void }).setSubscribed(true);
      }
      const obsAudioTrack = obsAudioPub?.track?.mediaStreamTrack;
      if (!obsAudioTrack) return false;
      const ctx = ensureAudioGraph();
      const gainNode = ctx.createGain();
      gainNode.gain.value = 1;
      connectAudioTrack(OBS_SOURCE_ID, gainNode);
      entry.audioSrc = ctx.createMediaStreamSource(new MediaStream([obsAudioTrack]));
      entry.audioSrc.connect(gainNode);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      gainNode.connect(analyser);
      entry.gainNode = gainNode;
      entry.analyser = analyser;
      analysersRef.current[OBS_SOURCE_ID] = analyser;
      entry.hasAudio = true;
      return true;
    };

    const existing = sharesMapRef.current.get(OBS_SOURCE_ID);
    if (existing) {
      if (existing.video !== el || !el.srcObject) {
        existing.video = el;
        attachTo(el);
      }
      // Sound that arrived after the picture: add it to the mixer now.
      if (wireAudio(existing)) {
        setShares((prev) => prev.map((x) => (x.id === OBS_SOURCE_ID ? { ...x, hasAudio: true } : x)));
      }
      return;
    }

    attachTo(el);

    // The host's phone ingress joins as "Phone" (it follows them into each new
    // room, so it can arrive without the phone dialog having been opened).
    const externalLabel = externalKindRef.current === 'phone' || obsVideo.participant.name === 'Phone'
      ? phoneLabels.sourceName : 'OBS';
    const entry: ShareEntry = {
      id: OBS_SOURCE_ID,
      label: externalLabel,
      stream: new MediaStream(),
      video: el,
      hasAudio: false,
      reattach: attachTo,
    };
    wireAudio(entry);

    sharesMapRef.current.set(OBS_SOURCE_ID, entry);
    setShares((prev) => [...prev, { id: OBS_SOURCE_ID, label: externalLabel, hasAudio: entry.hasAudio, gain: 1, muted: false }]);
    setSource(`share:${OBS_SOURCE_ID}`);
    setScene((prev) => (prev === 'cam' ? 'fullscreen' : prev));
    setObsLive(true);
    setObsOpen(false); // setup done — close the instructions
  }, [remoteTracks, obsRestoreTick]);

  const removeShare = useCallback((id: string) => {
    const entry = sharesMapRef.current.get(id);
    if (entry) {
      entry.stream.getTracks().forEach((t) => t.stop());
      entry.audioSrc?.disconnect();
      entry.gainNode?.disconnect();
      entry.analyser?.disconnect();
      sharesMapRef.current.delete(id);
    }
    delete analysersRef.current[id];
    delete meterFillRefs.current[id];
    setShares((prev) => prev.filter((s) => s.id !== id));
  }, []);

  const addShare = useCallback(async () => {
    if (sharesMapRef.current.size >= MAX_SHARES) return;
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 30 },
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        systemAudio: 'include', suppressLocalAudioPlayback: false,
      } as DisplayMediaStreamOptions);
      const id = Math.random().toString(36).slice(2, 10);
      const videoTrack = stream.getVideoTracks()[0];
      const surface = (videoTrack?.getSettings?.() as { displaySurface?: string } | undefined)?.displaySurface;
      const base = surface === 'browser' ? 'Tab' : surface === 'monitor' ? 'Screen' : surface === 'window' ? 'Window' : 'Share';
      shareCounterRef.current += 1;
      const raw = (videoTrack?.label || '').trim();
      let label: string;
      if (raw && !looksLikeId(raw)) label = raw;
      else {
        const suggested = `${base} ${shareCounterRef.current}`;
        const picked = window.prompt('Name this share (the browser can\'t read the tab title here):', suggested);
        label = (picked && picked.trim()) || suggested;
      }
      const v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.srcObject = stream;
      void v.play().catch(() => { /* drawn once frames arrive */ });
      const entry: ShareEntry = { id, label, stream, video: v, hasAudio: false };
      const audioTrack = stream.getAudioTracks()[0];
      if (audioTrack) {
        const ctx = ensureAudioGraph();
        const gainNode = ctx.createGain();
        gainNode.gain.value = 1;
        connectAudioTrack(id, gainNode);
        entry.audioSrc = ctx.createMediaStreamSource(new MediaStream([audioTrack]));
        entry.audioSrc.connect(gainNode);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        gainNode.connect(analyser);
        entry.gainNode = gainNode; entry.analyser = analyser;
        analysersRef.current[id] = analyser;
        entry.hasAudio = true;
      }
      videoTrack?.addEventListener('ended', () => removeShare(id));
      sharesMapRef.current.set(id, entry);
      setShares((prev) => [...prev, { id, label, hasAudio: entry.hasAudio, gain: 1, muted: false }]);
      setSource(`share:${id}`);
      setScene((prev) => (prev === 'cam' ? 'fullscreen' : prev));
    } catch { /* cancelled */ }
  }, [ensureAudioGraph, removeShare]);

  const stopAux = useCallback(() => {
    auxStreamRef.current?.getTracks().forEach((t) => t.stop());
    auxStreamRef.current = null;
    auxSourceRef.current?.disconnect();
    auxSourceRef.current = null;
  }, []);
  const selectAuxDevice = useCallback(async (deviceId: string) => {
    stopAux();
    setAuxDeviceId(deviceId);
    if (!deviceId) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: { exact: deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      const ctx = ensureAudioGraph();
      auxStreamRef.current = stream;
      auxSourceRef.current = ctx.createMediaStreamSource(stream);
      auxSourceRef.current.connect(auxGainNodeRef.current!);
    } catch { setAuxDeviceId(''); setMediaError('Could not open that audio input.'); }
  }, [ensureAudioGraph, stopAux]);

  useEffect(() => {
    let disposed = false;
    const refresh = async () => {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        if (disposed) return;
        setAuxDevices(devices
          .filter((d) => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default')
          .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Audio input ${i + 1}` })));
      } catch { /* unavailable */ }
    };
    void refresh();
    navigator.mediaDevices?.addEventListener?.('devicechange', refresh);
    return () => { disposed = true; navigator.mediaDevices?.removeEventListener?.('devicechange', refresh); };
  }, [micOn]);

  // One media file in. `presetId` is set when the file comes back from the
  // saved setup (keeps its id, so the saved active source still points at it);
  // a file the host just picked is also stored for next time.
  const addMediaFile = useCallback(async (file: File, presetId?: string) => {
    {
      if (file.size > MAX_MEDIA_BYTES) { setMediaError(`${file.name}: too large`); return; }
      const isVideo = file.type.startsWith('video/');
      const isImage = file.type.startsWith('image/');
      if (!isVideo && !isImage) { setMediaError(`${file.name}: unsupported type`); return; }
      const id = presetId || Math.random().toString(36).slice(2, 10);
      if (!presetId) void saveStudioFile(setupUser, 'media', id, file);
      const url = URL.createObjectURL(file);
      const entry: MediaEntry = { id, name: file.name, kind: 'image', url };
      if (isVideo) {
        entry.kind = 'video';
        const v = document.createElement('video');
        v.src = url; v.loop = true; v.playsInline = true; v.preload = 'auto';
        entry.video = v;
      } else {
        const img = new Image();
        img.src = url; entry.img = img;
        const animated = await decodeAnimatedImage(file);
        if (animated) { entry.kind = 'gif'; entry.gif = { ...animated, startedAt: 0 }; }
      }
      mediaMapRef.current.set(id, entry);
      setMediaItems((prev) => [...prev, { id, name: file.name, kind: entry.kind, url }]);
    }
  }, [setupUser]);
  const addMediaFiles = useCallback(async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    for (const file of Array.from(files)) await addMediaFile(file);
  }, [addMediaFile]);
  const removeMedia = useCallback((id: string) => {
    const entry = mediaMapRef.current.get(id);
    if (entry) {
      entry.video?.pause();
      entry.audioNode?.disconnect();
      entry.gif?.frames.forEach((f) => f.bmp.close());
      URL.revokeObjectURL(entry.url);
      mediaMapRef.current.delete(id);
    }
    setMediaItems((prev) => prev.filter((m) => m.id !== id));
    setSource((s) => (s === `media:${id}` ? null : s));
    void deleteStudioFile(setupUser, id);
  }, [setupUser]);

  // One sound in. From the saved setup (`saved`) it keeps its id, level, mute
  // and loop, and comes back STOPPED: a clip blaring the moment the studio opens
  // would be a nasty surprise. A file the host just picked plays and is stored.
  const addSoundFile = useCallback((file: File, saved?: { id: string; gain: number; muted: boolean; loop: boolean }) => {
    {
      if (!file.type.startsWith('audio/')) { setMediaError(`${file.name}: not an audio file`); return; }
      const id = saved?.id || Math.random().toString(36).slice(2, 10);
      if (!saved) void saveStudioFile(setupUser, 'sound', id, file);
      const url = URL.createObjectURL(file);
      const el = document.createElement('audio');
      el.src = url; el.loop = true; el.crossOrigin = 'anonymous';
      const ctx = ensureAudioGraph();
      const gainNode = ctx.createGain();
      gainNode.gain.value = saved ? (saved.muted ? 0 : saved.gain) : 1;
      if (saved) el.loop = saved.loop;
      connectAudioTrack(id, gainNode);
      gainNode.connect(ctx.destination); // local monitor
      const node = ctx.createMediaElementSource(el);
      node.connect(gainNode);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      gainNode.connect(analyser);
      analysersRef.current[id] = analyser;
      // When a non-looping clip finishes, reflect stopped state in the UI.
      el.addEventListener('ended', () => {
        if (!el.loop) setSounds((prev) => prev.map((s) => (s.id === id ? { ...s, playing: false } : s)));
      });
      if (!saved) void el.play().catch(() => { /* gesture */ });
      soundsMapRef.current.set(id, { id, label: file.name, el, gainNode, analyser });
      setSounds((prev) => [...prev, saved
        ? { id, label: file.name, gain: saved.gain, muted: saved.muted, playing: false, loop: saved.loop }
        : { id, label: file.name, gain: 1, muted: false, playing: true, loop: true }]);
    }
  }, [ensureAudioGraph, setupUser]);
  const addSoundFiles = useCallback((files: FileList | null) => {
    if (!files) return;
    for (const file of Array.from(files)) addSoundFile(file);
  }, [addSoundFile]);

  const toggleSoundPlay = useCallback((id: string) => {
    const e = soundsMapRef.current.get(id);
    if (!e) return;
    if (e.el.paused) { void e.el.play().catch(() => { /* gesture */ }); setSounds((prev) => prev.map((s) => (s.id === id ? { ...s, playing: true } : s))); }
    else { e.el.pause(); e.el.currentTime = 0; setSounds((prev) => prev.map((s) => (s.id === id ? { ...s, playing: false } : s))); }
  }, []);
  const toggleSoundLoop = useCallback((id: string) => {
    const e = soundsMapRef.current.get(id);
    if (!e) return;
    e.el.loop = !e.el.loop;
    setSounds((prev) => prev.map((s) => (s.id === id ? { ...s, loop: e.el.loop } : s)));
  }, []);


  // ---- restore the last setup (lib/studioSetup) --------------------------
  // The saved media and sounds come back first (same ids, from IndexedDB); the
  // saved scene is applied after that, once what it shows exists: its media
  // source, and the camera for a two-up scene. A scene that showed a screen
  // share is not restored (the share is gone), and nothing waits forever: a
  // camera that is not on within 15 s leaves the studio on its default scene.
  // Run ONCE per studio, guarded by a ref rather than cancelled on cleanup, so
  // a development double-mount neither restores twice nor aborts the restore.
  //
  // 🚨 Waits for the USERNAME. The studio can mount before the host's session
  // has landed; restoring then found nothing, marked itself done, and the save
  // below wrote the studio's defaults (no camera, no media) over the real setup
  // the moment the username arrived.
  const [setupRestored, setSetupRestored] = useState(false);
  const restoreStartedRef = useRef(false);
  const pendingSceneRef = useRef<{ scene: StudioSceneId; source: SourceKey; until: number } | null>(null);
  useEffect(() => {
    if (!setupUser || restoreStartedRef.current) return;
    restoreStartedRef.current = true;
    const saved = readStudioSetup(setupUser);
    // The starting values above only had the setup if the username was known at
    // the first render; set them again either way.
    if (typeof saved.splitRatio === 'number') setSplitRatio(savedNum(saved.splitRatio, 0.15, 0.85, 0.5));
    if (typeof saved.micGain === 'number') setMicGain(savedNum(saved.micGain, 0, 1.5, 1));
    if (typeof saved.mediaGain === 'number') setMediaGain(savedNum(saved.mediaGain, 0, 1.5, 1));
    if (typeof saved.mediaMuted === 'boolean') setMediaMuted(saved.mediaMuted);
    if (typeof saved.auxGain === 'number') setAuxGain(savedNum(saved.auxGain, 0, 1.5, 1));
    if (typeof saved.auxMuted === 'boolean') setAuxMuted(saved.auxMuted);
    if (saved.streamQuality && saved.streamQuality in STREAM_QUALITY) setStreamQuality(saved.streamQuality as StreamQuality);
    if (saved.degradePrefChosen === true && ['balanced', 'maintain-framerate', 'maintain-resolution'].includes(saved.degradePref || '')) {
      degradeChosenRef.current = true;
      setDegradePref(saved.degradePref as RTCDegradationPreference);
    }
    if (typeof saved.leftW === 'number') setLeftW(savedNum(saved.leftW, 150, 340, 184));
    if (typeof saved.chatW === 'number') setChatW(savedNum(saved.chatW, 230, 480, 430));
    if (typeof saved.faderH === 'number') setFaderH(savedNum(saved.faderH, 70, 240, 120));
    if (typeof saved.leftCollapsed === 'boolean') setLeftCollapsed(saved.leftCollapsed);
    if (typeof saved.chatCollapsed === 'boolean') setChatCollapsed(saved.chatCollapsed);
    if (typeof saved.mixerCollapsed === 'boolean') setMixerCollapsed(saved.mixerCollapsed);
    void (async () => {
      try {
        const files = await loadStudioFiles(setupUser);
        const byId = new Map(files.map((f) => [f.id, f]));
        const used = new Set<string>();
        for (const m of saved.media ?? []) {
          const f = byId.get(m.id);
          if (f && f.kind === 'media' && !used.has(m.id)) { used.add(m.id); await addMediaFile(f.file, m.id); }
        }
        for (const snd of saved.sounds ?? []) {
          const f = byId.get(snd.id);
          if (f && f.kind === 'sound' && !used.has(snd.id)) { used.add(snd.id); addSoundFile(f.file, snd); }
        }
        // Files no saved setup refers to any more (e.g. a tab closed mid-change).
        for (const f of files) if (!used.has(f.id) && f.kind !== 'overlay') void deleteStudioFile(setupUser, f.id);
        // Camera / mic back on if they were. Phones open them on their own (see
        // requestDevices); on a desktop the host otherwise has to add them again.
        // With the permission already granted this asks nothing.
        // One line in the console, so "my setup did not come back" can be read
        // off the host's own browser (no file names, no content).
        console.info(`[studio] restoring setup for @${setupUser}: cam=${!!saved.camOn} mic=${!!saved.micOn} scene=${saved.scene || '-'} media=${used.size}/${(saved.media || []).length} sounds=${(saved.sounds || []).length}${isMobileRef.current ? ' (phone: camera starts on its own)' : ''}`);
        if (!isMobileRef.current) {
          try {
            if (saved.camOn) await startCam();
            else if (saved.micOn && !micStreamRef.current) await startMic();
          } catch (err) { console.warn('[studio] could not restore the camera/mic', err); }
        }
        const src = saved.source;
        if (saved.scene && saved.scene !== 'cam' && typeof src === 'string'
          && src.startsWith('media:') && used.has(src.slice(6))) {
          pendingSceneRef.current = { scene: saved.scene, source: src as SourceKey, until: Date.now() + 15000 };
        }
      } finally {
        setSetupRestored(true);
      }
    })();
  }, [setupUser]);  // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const p = pendingSceneRef.current;
    if (!p || !setupRestored) return;
    if (Date.now() > p.until || !mediaMapRef.current.has(p.source.slice(6))) { pendingSceneRef.current = null; return; }
    // Side by side is a landscape shape, stacked a portrait one.
    const scene: StudioSceneId = portraitRef.current
      ? (p.scene === 'split' ? 'splitv' : p.scene)
      : (p.scene === 'splitv' ? 'split' : p.scene);
    if ((scene === 'overlay' || scene === 'split' || scene === 'splitv') && !camOn) return;   // wait for the camera
    pendingSceneRef.current = null;
    setSource(p.source);
    setScene(scene);
  }, [setupRestored, camOn, mediaItems]);

  // Saved on every change, once the restore is done (so the defaults the studio
  // starts with never overwrite the setup being restored).
  useEffect(() => {
    if (!setupRestored) return;
    writeStudioSetup(setupUser, {
      scene,
      source: source && source.startsWith('media:') ? source : null,
      splitRatio, camOn, micOn, micGain, mediaGain, mediaMuted, auxGain, auxMuted, streamQuality, degradePref,
      degradePrefChosen: degradeChosenRef.current,
      leftW, chatW, faderH, leftCollapsed, chatCollapsed, mixerCollapsed,
      media: mediaItems.map((m) => ({ id: m.id, name: m.name })),
      sounds: sounds.map((x) => ({ id: x.id, label: x.label, gain: x.gain, muted: x.muted, loop: x.loop })),
    });
  }, [setupRestored, setupUser, scene, source, splitRatio, camOn, micOn, micGain, mediaGain, mediaMuted, auxGain, auxMuted,
    streamQuality, degradePref, leftW, chatW, faderH, leftCollapsed, chatCollapsed, mixerCollapsed, mediaItems, sounds]);

  // Media video playback follows the active source.
  useEffect(() => {
    const activeMediaId = source?.startsWith('media:') && scene !== 'cam' ? source.slice(6) : null;
    for (const [id, m] of mediaMapRef.current) {
      if (m.video) {
        if (id === activeMediaId) {
          const ctx = ensureAudioGraph();
          if (!m.audioNode) {
            try { m.audioNode = ctx.createMediaElementSource(m.video); m.audioNode.connect(mediaGainNodeRef.current!); }
            catch { /* routed */ }
          }
          m.video.currentTime = 0;
          void m.video.play().catch(() => { /* gesture */ });
        } else if (!m.video.paused) m.video.pause();
      }
      if (m.gif && id === activeMediaId) m.gif.startedAt = performance.now();
    }
  }, [source, scene, ensureAudioGraph]);

  // Keep source + scene valid.
  useEffect(() => {
    const sourceValid = source
      ? (source.startsWith('share:') ? sharesMapRef.current.has(source.slice(6)) : mediaMapRef.current.has(source.slice(6)))
      : false;
    if (!sourceValid) {
      const nextShare = shares[shares.length - 1];
      const next: SourceKey | null = nextShare ? `share:${nextShare.id}` : mediaItems.length ? `media:${mediaItems[0].id}` : null;
      setSource(next);
      if (!next && scene !== 'cam') setScene('cam');
    }
    if ((scene === 'split' || scene === 'splitv' || scene === 'overlay') && !camOn) setScene(source ? 'fullscreen' : 'cam');
  }, [shares, mediaItems, source, scene, camOn]);

  useEffect(() => {
    const onDown = () => { void audioCtxRef.current?.resume().catch(() => { /* not yet */ }); };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, []);

  // ---- 16:9 frame fitting ------------------------------------------------
  const [frameSize, setFrameSize] = useState<{ w: number; h: number } | null>(null);
  useEffect(() => {
    const el = previewRef.current;
    if (!el) return;
    const fit = () => {
      const r = el.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) return;
      const ar = portraitRef.current ? 9 / 16 : 16 / 9;
      let w = r.width, h = w / ar;
      if (h > r.height) { h = r.height; w = h * ar; }
      setFrameSize({ w, h });
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [portrait]);

  // ---- overlays (H17), phone version (H19), stream health (H20) ----------
  // The compositor draws `overlayLayersRef` over the scene on every output
  // (program, vertical, the host's preview). Other features that burn
  // something into the stream add a layer there instead of editing the loop.
  const overlayLayersRef = useRef<OverlayLayerList | null>(null);
  if (!overlayLayersRef.current) overlayLayersRef.current = new OverlayLayerList();
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
  const lpName = localParticipant?.name && localParticipant.name !== localParticipant.identity
    ? localParticipant.name : (localParticipant?.identity ? `@${localParticipant.identity}` : '');
  const overlays = useStudioOverlays({
    layers: overlayLayersRef.current,
    streamState,
    getAudio: () => { const ctx = ensureAudioGraph(); return destRef.current ? { ctx, dest: destRef.current } : null; },
    defaultName: lpName,
    defaultTitle: postTitle || title,
  });
  const overlayConfigRef = overlays.configRef;
  const [programPublished, setProgramPublished] = useState(false);
  const vertical = useVerticalOutput({
    roomName, localParticipant, published: programPublished,
    available: !isMobile && !portrait,
    programHeight: STREAM_QUALITY[streamQuality].height,
    programMaxBitrate: STREAM_QUALITY[streamQuality].maxBitrate,
    degradePref,
  });
  const verticalOutRef = useRef(vertical.output);
  verticalOutRef.current = vertical.output;
  /** Frames the compositor drew since the health hook last read it. */
  const composedFramesRef = useRef(0);
  const health = useStreamHealth({
    localParticipant, published: programPublished,
    trackNames: [STUDIO_PROGRAM_TRACK, STUDIO_VERTICAL_TRACK],
    framesRef: composedFramesRef, connectionQuality: connQuality,
  });

  // ---- draw loop ---------------------------------------------------------
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const program = ensureProgramCanvas();
    const pctx = program.getContext('2d');
    if (!pctx) return;
    let raf = 0;
    const ready = (v: HTMLVideoElement | null | undefined): v is HTMLVideoElement =>
      !!v && v.readyState >= 2 && v.videoWidth > 0;
    // H17 fades: one for scene changes (on the display canvas, so every output
    // carries it), one for the program going in and out of the slates.
    const sceneFade = new FadeTransition(400);
    const programFade = new FadeTransition(450);
    let previewOverlayDrawn = false;
    const drawMediaInto = (id: string, x: number, y: number, w: number, h: number, now: number) => {
      const m = mediaMapRef.current.get(id);
      if (!m) { drawPlaceholder(ctx, 'Media removed', '', x, y, w, h); return; }
      if (m.kind === 'video' && ready(m.video)) drawContain(ctx, m.video, x, y, w, h);
      else if (m.kind === 'gif' && m.gif && m.gif.frames.length > 0) {
        const t = (now - m.gif.startedAt) % m.gif.total;
        const frame = m.gif.frames.find((f) => t < f.end) ?? m.gif.frames[m.gif.frames.length - 1];
        drawContain(ctx, frame.bmp, x, y, w, h);
      } else if (m.img && m.img.complete && m.img.naturalWidth > 0) drawContain(ctx, m.img, x, y, w, h);
      else drawPlaceholder(ctx, 'Loading media…', m.name, x, y, w, h);
    };
    const drawSourceInto = (src: SourceKey | null, x: number, y: number, w: number, h: number, now: number) => {
      if (!src) { drawPlaceholder(ctx, 'No source selected', 'Pick a share or media on the left', x, y, w, h); return; }
      if (src.startsWith('share:')) {
        const id = src.slice(6);
        const e = sharesMapRef.current.get(id);
        if (e && ready(e.video)) drawContain(ctx, e.video, x, y, w, h);
        else if (id === OBS_SOURCE_ID) {
          // Self-heal: an empty srcObject means the attach was lost. Re-make
          // it against the element that's live right now, at most once a
          // second, so the feed recovers without a reconnect.
          const liveEl = obsVideoElRef.current;
          if (e?.reattach && liveEl && !liveEl.srcObject) {
            const now = performance.now();
            if (now - obsHealAtRef.current > 1000) {
              obsHealAtRef.current = now;
              e.video = liveEl;
              e.reattach(liveEl);
            }
          }
          drawPlaceholder(ctx, 'OBS: waiting for video…', '', x, y, w, h);

        }
        else drawPlaceholder(ctx, 'Share ended', '', x, y, w, h);
      } else drawMediaInto(src.slice(6), x, y, w, h, now);
    };
    /** Run `fn` with a horizontal mirror about the rect spanning [x, x+w].
     *
     *  Deliberately scoped: it wraps CAMERA PIXELS ONLY. Every text overlay —
     *  the watermark, the guest/creator name badges, the "Camera is off"
     *  placeholder — is drawn outside this transform, so mirroring the shot
     *  never reverses the lettering burnt into the stream. */
    const withCamMirror = (x: number, w: number, fn: () => void) => {
      if (!camMirrorRef.current) { fn(); return; }
      ctx.save();
      ctx.translate(x * 2 + w, 0);
      ctx.scale(-1, 1);
      fn();
      ctx.restore();
    };
    const drawCamPip = (p: SceneParams, cam: HTMLVideoElement) => {
      // pipRect already returns a square box for the square mask, so the
      // camera keeps its normal margin to the frame edge.
      const m = pipRect(p);
      const radius = Math.min(m.w, m.h) * (Math.min(50, Math.max(0, p.camRadius)) / 100);

      const path = () => {
        ctx.beginPath();
        if (typeof ctx.roundRect === 'function') ctx.roundRect(m.x, m.y, m.w, m.h, radius);
        else ctx.rect(m.x, m.y, m.w, m.h);
      };

      ctx.save();
      path();
      ctx.clip();
      withCamMirror(m.x, m.w, () => drawCoverZoom(ctx, cam, m.x, m.y, m.w, m.h, p.camZoom, p.camPanX, p.camPanY));
      ctx.restore();

      ctx.strokeStyle = 'rgba(255,255,255,0.75)';
      ctx.lineWidth = 2;
      path();
      ctx.stroke();
    };
    const drawBoostsInto = (c: CanvasRenderingContext2D, w: number, h: number, box?: { x: number; y: number; w: number; h: number } | null) => {
      // Boosts ride on the OUTPUTS only (program, vertical). The host already has
      // the DOM overlay as their monitor, and drawing here keeps them clear of
      // the stacked-scene strip swap above.
      // In a battle, inside our own half of the program: the other studio cuts
      // that half out of our program, so our boosts show on their stream too.
      const cardBox = box ?? { x: 0, y: 0, w, h };
      const cardW = Math.min(cardBox.w * 0.62, cardBox.w - 24);
      let cardY = cardBox.y + Math.round(cardBox.h * 0.04);
      // WALL CLOCK, not `now`. `now` here is performance.now() — ms since page
      // load — while a boost's timestamp is a Unix epoch. Subtracting them
      // gives a huge negative number that is always under the window, so the
      // card never expired and sat burned into the stream forever.
      const boostNow = Date.now();
      // Each boost stays for its tier's time; with more up than the two
      // slots, the bigger tiers keep theirs.
      const tiersOn = boostTiersRef.current;
      const live = pickPinnedBoosts(boostsRef.current, boostNow, tiersOn, 2);
      for (const b of live) {
        const level = tiersOn ? boostTier(b.usdAmount).level : null;
        const accent = level === null ? '' : tierColorsRef.current[level] ?? '';
        cardY += drawBoostCard(c, b, Math.round(cardBox.x + (cardBox.w - cardW) / 2), cardY, cardW, { level, accent }) + 10;
      }
    };
    const draw = () => {
      const now = performance.now();
      const p = paramsRef.current;
      const cam = camVideoRef.current;
      // Off the element, not the module constants — the canvas flips to
      // portrait (720×1280) on mobile and every rect below must follow.
      const CW = ctx.canvas.width;
      const CH = ctx.canvas.height;
      composedFramesRef.current += 1;
      const fadeOn = overlayConfigRef.current.fade;
      sceneFade.track(`${battleDrawRef.current ? 'battle' : p.scene}|${p.source ?? ''}|${p.guestName ?? ''}`, canvas, now, fadeOn);
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, CW, CH);
      const battleDraw = battleDrawRef.current;
      if (battleDraw) {
        // Live battle: our camera (or the selected source when the camera is
        // off) in our half, the other host cut out of their program in theirs.
        drawBattleLayer(ctx, {
          W: CW,
          H: CH,
          drawSelf: (r) => {
            if (ready(cam)) withCamMirror(r.x, r.w, () => drawCover(ctx, cam, r.x, r.y, r.w, r.h));
            else if (p.source) drawSourceInto(p.source, r.x, r.y, r.w, r.h, now);
            else drawPlaceholder(ctx, 'Camera is off', '', r.x, r.y, r.w, r.h);
          },
          opponent: battleDraw.video,
          selfName: p.hostName ?? '',
          waitingText: battleDraw.waiting,
        });
      } else switch (p.scene) {
        case 'cam':
          if (!ready(cam) && camFreezeRef.current) {
            // Mid-swap: hold the last frame instead of flashing "Camera is off".
            withCamMirror(0, CW, () => drawCover(ctx, camFreezeRef.current as unknown as Drawable, 0, 0, CW, CH));
            break;
          }
          if (ready(cam)) {
            const z = softZoomRef.current;
            const { w: cw, h: ch } = dimsOf(cam);
            // Cover (fill the frame) whenever the source shares the canvas's
            // ORIENTATION — a 3:4 portrait camera in a 9:16 canvas only loses
            // 25% of its width, which is a normal crop. The blurred backdrop is
            // reserved for a genuinely opposite orientation, where covering
            // would throw away ~70% of the frame.
            const srcTall = ch > cw;
            const dstTall = CH > CW;
            // Sideways sensor frame (Chrome doesn't rotate it) → turn it
            // upright rather than cropping a portrait slice out of it. This
            // keeps the ENTIRE frame: no crop, no letterbox, no backdrop.
            // AUTO first: a frame whose orientation is opposite the canvas is
            // sideways and needs a quarter turn; one that already matches needs
            // none. 1.5.0 applied a stored turn unconditionally, so a back
            // camera that now arrives portrait got rotated anyway — sideways.
            // The stored value is only an OVERRIDE for when auto guesses wrong.
            const opposed = cw > 0 && ch > 0 && srcTall !== dstTall;
            const auto = opposed ? 1 : 0;
            camAutoTurnsRef.current = auto;
            const stored = camRotRef.current[rotKeyRef.current];
            const turns = (((stored ?? auto) % 4) + 4) % 4;
            withCamMirror(0, CW, () => {
              if (turns) {
                drawRotatedCover(ctx, cam, CW, CH, turns, z);
              } else if (opposed) {
                // Upright content in a landscape frame: nothing to rotate, so
                // keep the whole frame rather than cropping into it.
                drawFitWithBackdrop(ctx, cam, 0, 0, CW, CH, z);
              }
              else if (z > 1) drawCoverZoom(ctx, cam, 0, 0, CW, CH, z, 0, 0);
              else drawCover(ctx, cam, 0, 0, CW, CH);
            });
          }
          else drawPlaceholder(ctx, 'Camera is off', camHintRef.current, 0, 0, CW, CH);
          break;
        case 'fullscreen':
        case 'overlay':
          drawSourceInto(p.source, 0, 0, CW, CH, now);
          if (p.scene === 'overlay' && ready(cam)) drawCamPip(p, cam);
          break;
        case 'split': {
          const x = p.splitRatio * CW;
          const leftW2 = Math.max(0, x - SPLIT_BAR / 2);
          const rightX = x + SPLIT_BAR / 2;
          const rightW = Math.max(0, CW - rightX);
          drawSourceInto(p.source, 0, 0, leftW2, CH, now);
          if (ready(cam)) withCamMirror(rightX, rightW, () => drawCover(ctx, cam, rightX, 0, rightW, CH));
          else drawPlaceholder(ctx, 'Camera is off', '', rightX, 0, rightW, CH);
          ctx.fillStyle = '#2c2c3a';
          ctx.fillRect(x - SPLIT_BAR / 2, 0, SPLIT_BAR, CH);
          if (p.guestName) {
            drawNameTag(ctx, p.guestName, 0, 0, leftW2, CH, 'bottom');
            drawNameTag(ctx, p.hostName ?? '', rightX, 0, rightW, CH, 'bottom');
          }
          break;
        }
        case 'splitv': {
          // Fixed 50/50, deliberately not resizable. The program swaps the two
          // strips so viewers see the host first, and an uneven split put the
          // divider at a different height for them than for the host — the
          // layout looked wrong to whoever wasn't dragging it. Equal halves
          // make the swap symmetric, and two people on camera want equal
          // billing anyway.
          // Camera on TOP, source underneath — the host stays in the position
          // a viewer's eye goes to first, and a guest reads as joining them.
          const y = CH / 2;
          const topH = Math.max(0, y - SPLIT_BAR / 2);
          const botY = y + SPLIT_BAR / 2;
          const botH = Math.max(0, CH - botY);
          // GUEST on top, host underneath — on the host's own screen. The
          // program swaps the two strips back (host first) for viewers; see
          // the mirror below. The host is looking at their guest, not at
          // themselves, so they get the better half.
          if (p.guestName) {
            drawSourceInto(p.source, 0, 0, CW, topH, now);
            if (ready(cam)) drawCover(ctx, cam, 0, botY, CW, botH);
            else drawPlaceholder(ctx, 'Camera is off', '', 0, botY, CW, botH);
            drawNameTag(ctx, p.guestName, 0, 0, CW, topH, 'top');
            drawNameTag(ctx, p.hostName ?? '', 0, botY, CW, botH, 'bottom');
          } else {
            if (ready(cam)) drawCover(ctx, cam, 0, 0, CW, topH);
            else drawPlaceholder(ctx, 'Camera is off', '', 0, 0, CW, topH);
            drawSourceInto(p.source, 0, botY, CW, botH, now);
          }
          ctx.fillStyle = '#2c2c3a';
          ctx.fillRect(0, y - SPLIT_BAR / 2, CW, SPLIT_BAR);
          break;
        }
      }

      sceneFade.paint(ctx, CW, CH, now);

      // Program output — scaled into the (resolution-capped) program canvas.
      const state = streamStateRef.current;
      const pw = program.width, ph = program.height;
      const wall = Date.now();
      const frameInfo = (shape: OutputShape, st = state): FrameInfo => ({ state: st, shape, now, wall, accent: accentRef.current });
      // The overlay layers over a whole output, or only inside `own` (a battle).
      const drawLayersInto = (c: CanvasRenderingContext2D, w: number, h: number, shape: OutputShape, own: BattleRect | null, st = state): boolean => {
        if (!own) return overlayLayersRef.current?.draw(c, w, h, frameInfo(shape, st)) ?? false;
        c.save();
        c.beginPath();
        c.rect(own.x, own.y, own.w, own.h);
        c.clip();
        c.translate(own.x, own.y);
        const drew = overlayLayersRef.current?.draw(c, own.w, own.h, frameInfo('portrait', st)) ?? false;
        c.restore();
        return drew;
      };
      // Everything an output gets on top of its picture: the slate when not
      // live, the overlay layers, and (live) the boost cards. Shared by the
      // program and the vertical phone version, each at its own size.
      // `own`: in a battle, our half of the program. The other studio cuts that
      // half out of our program, so overlays and boosts drawn inside it show on
      // both streams, and nothing of ours lands on their half.
      const drawExtras = (c: CanvasRenderingContext2D, w: number, h: number, shape: OutputShape, own: BattleRect | null = null) => {
        if (state !== 'live') {
          const brbHeadline = state === 'paused' ? overlayConfigRef.current.brb.message : '';
          drawSlate(c, w, h, titleRef.current, now, state === 'standby' ? 'soon' : 'brb', { headline: brbHeadline });
        }
        drawLayersInto(c, w, h, shape, state === 'live' ? own : null);
        if (state === 'live') drawBoostsInto(c, w, h, own);
      };
      programFade.track(state, program, now, fadeOn);
      if (state === 'live') {
        if (p.scene === 'splitv' && p.guestName) {
          // The host's canvas has the guest on top; viewers want the host on
          // top. Rather than compositing the whole scene a second time — a
          // second full draw per frame is exactly what tips a phone into
          // dropping frames — blit the two finished strips in the other order.
          // Each keeps its own height, so nothing is stretched, and the name
          // tags travel with their strip.
          const sy = ph / CH;
          const yb = CH / 2;   // fixed 50/50 — see the splitv case
          const guestH = Math.max(0, yb - SPLIT_BAR / 2);
          const hostY = yb + SPLIT_BAR / 2;
          const hostH = Math.max(0, CH - hostY);
          const hostDstH = hostH * sy;
          pctx.drawImage(canvas, 0, hostY, CW, hostH, 0, 0, pw, hostDstH);
          pctx.fillStyle = '#2c2c3a';
          pctx.fillRect(0, hostDstH, pw, SPLIT_BAR * sy);
          pctx.drawImage(canvas, 0, 0, CW, guestH, 0, hostDstH + SPLIT_BAR * sy, pw, guestH * sy);
        } else {
          pctx.drawImage(canvas, 0, 0, pw, ph);
        }
      }
      drawExtras(pctx, pw, ph, portraitRef.current ? 'portrait' : 'landscape', battleDrawRef.current ? battleTiles(pw, ph).self : null);
      programFade.paint(pctx, pw, ph, now);

      // Watermark LAST, stamped onto EACH canvas at its OWN top-left. Stamping
      // it on the display BEFORE the program's stacked-scene strip swap made it
      // ride down with the guest strip into the program's BOTTOM half — landing
      // over the guest's name for viewers. Independent stamps keep it in the
      // true top-left of both the host's preview and the published program.
      if (showWatermarkRef.current) {
        // Top-LEFT on both, with the name tags moved to the right so they don't
        // collide. Mobile keeps it a touch smaller.
        const wmOpts = isMobileRef.current ? { scale: 0.82 } : undefined;
        drawWatermark(pctx, pw, ph, watermarkLogoRef.current, wmOpts);
        drawWatermark(ctx, CW, CH, watermarkLogoRef.current, wmOpts);
      }

      // H19: the 9:16 phone version, cropped from the composed landscape scene.
      const vo = verticalOutRef.current;
      if (vo.mode !== 'off' && !portraitRef.current) {
        const pr = pipRect(p);
        const regions = sceneRegions(p.scene, p.splitRatio,
          { x: pr.x / CANVAS_W, y: pr.y / CANVAS_H, w: pr.w / CANVAS_W, h: pr.h / CANVAS_H }, ready(cam), !!p.source);
        vo.step(now, followTarget(vo.follow, regions), CW, CH);
        if (vo.mode === 'track') {
          // In a battle a 9:16 crop would show one side only: stack the two
          // halves instead, us on top, the other host underneath.
          const stacked = battleDrawRef.current
            ? (c: CanvasRenderingContext2D, w: number, h: number) => {
              const t = battleTiles(CW, CH);
              const half = Math.floor(h / 2);
              const top = coverCrop(t.self, w, half);
              const bottom = coverCrop(t.other, w, h - half);
              c.drawImage(canvas, top.x, top.y, top.w, top.h, 0, 0, w, half);
              c.drawImage(canvas, bottom.x, bottom.y, bottom.w, bottom.h, 0, half, w, h - half);
              c.fillStyle = '#2c2c3a';
              c.fillRect(0, half - 1, w, 2);
            }
            : undefined;
          vo.render(canvas, state === 'live', now, `${state}|${stacked ? 'battle' : ''}`, fadeOn,
            (c, w, h) => drawExtras(c, w, h, 'vertical'),
            (c, w, h) => { if (showWatermarkRef.current) drawWatermark(c, w, h, watermarkLogoRef.current); },
            stacked);
        }
      }

      // The host's preview of the overlays: a transparent canvas over the
      // preview, so the display canvas (which the outputs copy) stays clean.
      // Drawn as if live, so a lower third can be checked before going live.
      const oc = overlayCanvasRef.current;
      const octx = oc?.getContext('2d');
      if (oc && octx) {
        if (oc.width !== CW || oc.height !== CH) { oc.width = CW; oc.height = CH; previewOverlayDrawn = true; }
        // Cleared only after a frame that drew something: an idle overlay
        // canvas costs nothing.
        if (previewOverlayDrawn) octx.clearRect(0, 0, CW, CH);
        previewOverlayDrawn = drawLayersInto(octx, CW, CH, portraitRef.current ? 'portrait' : 'landscape',
          battleDrawRef.current ? battleTiles(CW, CH).self : null, 'live');
      }
    };
    // Cap compositing at ~30fps (the capture rate). rAF fires at the display
    // refresh (often 60/120Hz); drawing every tick doubles/triples the
    // main-thread cost for no gain and can starve the video encoder — which
    // shows up as laggy video while the (separate-thread) audio stays smooth.
    let lastT = 0;
    const TARGET_MS = 1000 / 30;
    const loop = (t: number) => {
      raf = requestAnimationFrame(loop);
      if (t - lastT < TARGET_MS - 2) return;
      lastT = t;
      draw();
    };
    raf = requestAnimationFrame(loop);
    // rAF stops dead when the tab hides or the phone locks, which freezes the
    // program canvas and kills the broadcast. Keep compositing off a timer in
    // that case — timers are throttled too, but far less aggressively, so the
    // stream degrades instead of stopping.
    const safety = window.setInterval(() => {
      if (document.visibilityState === 'hidden') draw();
    }, TARGET_MS);
    return () => { cancelAnimationFrame(raf); window.clearInterval(safety); };
  }, [ensureProgramCanvas]);

  // ---- publish -----------------------------------------------------------
  // (Re)publish the program video at the selected quality: cap RESOLUTION by
  // sizing the program canvas, plus bitrate/framerate. Simulcast is on so
  // viewers get layers to pick from; dynacast (room-level) pauses layers
  // nobody watches. Resizing the canvas changes the captured track's
  // dimensions, so we recreate the capture stream and swap the published
  // track when the resolution tier changes.
  const publishVideo = useCallback(async () => {
    const lp = localParticipant;
    if (!lp) return;
    const q = STREAM_QUALITY[streamQualityRef.current];
    const prog = ensureProgramCanvas();
    // Portrait swaps the tier's dimensions, so 480p means 480×854 rather than
    // 854×480 — same pixel budget, upright.
    const qw = portraitRef.current ? q.height : q.width;
    const qh = portraitRef.current ? q.width : q.height;
    if (prog.width !== qw || prog.height !== qh) {
      prog.width = qw;
      prog.height = qh;
      // A resized canvas needs a fresh capture stream so LiveKit re-derives
      // its simulcast layers at the new resolution.
      programStreamRef.current?.getVideoTracks().forEach((t) => t.stop());
      programStreamRef.current = null;
    }
    const track = ensureProgramStream().getVideoTracks()[0];
    if (!track) return;
    const old = publishedVideoTrackRef.current;
    try {
      if (old && old !== track) await lp.unpublishTrack(old, true);
      else if (old === track) await lp.unpublishTrack(track, false);
    } catch { /* wasn't published */ }
    await lp.publishTrack(track, {
      source: Track.Source.Camera,
      name: STUDIO_PROGRAM_TRACK,
      // Simulcast means encoding the program canvas 3× in parallel. A phone
      // SoC is already running the compositor's captureStream at 30fps, so
      // the extra layers are what tips it into dropping frames — publish a
      // single layer there and let viewers take it as-is.
      simulcast: !isMobileRef.current,
      videoEncoding: { maxBitrate: q.maxBitrate, maxFramerate: q.maxFramerate },
      // DESKTOP ONLY: keep the resolution NAILED, drop framerate instead if
      // pushed.
      //
      // LiveKit defaults a sub-1080p Camera-source track to 'balanced', under
      // which Chrome "aggressively resizes stating quality-limitation:bandwidth
      // even when BW isn't an issue" (their words). For a composited studio
      // program — a shared screen, text, a face — a smaller-then-larger
      // resolution swim is far more offensive than a momentary framerate dip,
      // and it was landing in the RECORDING as a stretch of soft footage on
      // stable connections. 'maintain-resolution' pins the frame size; the
      // encoder sheds framerate under pressure rather than sharpness.
      //
      // The streamer's choice (degradePref) — defaulting to 'balanced' (on a
      // phone, pinning resolution and giving up framerate is what makes it
      // skip frames). A live change goes through
      // the effect below via setDegradationPreference, not a republish.
      degradationPreference: degradePrefRef.current,
    });
    publishedVideoTrackRef.current = track;
  }, [localParticipant, ensureProgramCanvas, ensureProgramStream]);

  // Publish the program exactly ONCE, on the first Connected.
  //
  // Deliberately no teardown here. This used to unpublish + STOP the program
  // video and studio-mix tracks in its cleanup — but the cleanup fires on every
  // dep change, and connectionState flaps Connected→Reconnecting→Connected on a
  // routine network blip. That stopped the canvas-capture and dest tracks
  // (which are created once and never rebuilt), so the re-run republished
  // dead tracks → frozen frame + silence for the rest of the session. LiveKit
  // already auto-republishes across a reconnect, so we simply hold. Teardown is
  // unmount-only (the effect below).
  useEffect(() => {
    if (publishedRef.current) return;
    if (connectionState !== ConnectionState.Connected || !localParticipant) return;
    publishedRef.current = true;
    (async () => {
      try {
        // publishVideo owns the program video track (it may swap it on a
        // resolution change), so it's cleaned up via publishedVideoTrackRef.
        await publishVideo();
        setProgramPublished(true);
        ensureAudioGraph();
        const audioTrack = destRef.current?.stream.getAudioTracks()[0];
        if (audioTrack) {
          await localParticipant.publishTrack(audioTrack, { source: Track.Source.Microphone, name: 'studio-mix' });
          publishedAudioTrackRef.current = audioTrack;
        }
      } catch (err) {
        publishedRef.current = false;
        // eslint-disable-next-line no-console
        console.error('[Hangouts] Studio publish failed:', err);
        setMediaError('Could not publish the stream — please leave and rejoin.');
      }
    })();
  }, [connectionState, localParticipant, ensureAudioGraph, publishVideo]);

  // Unmount ONLY: release the published program + monitor tracks. Uses refs and
  // empty deps so it can never fire on a reconnect. stopTrack=true is correct
  // here — the studio is actually closing.
  useEffect(() => () => {
    const lp = localParticipantRef.current;
    for (const ref of [publishedAudioTrackRef, publishedVideoTrackRef, monitorTrackRef]) {
      const t = ref.current;
      if (t) { try { void lp?.unpublishTrack(t, true); } catch { /* already gone */ } ref.current = null; }
    }
    if (guestDropTimerRef.current !== null) { clearTimeout(guestDropTimerRef.current); guestDropTimerRef.current = null; }
  }, []);

  // Republish when the streamer changes quality (only after initial publish).
  useEffect(() => {
    if (!publishedRef.current) return;
    void publishVideo();
  }, [streamQuality, portrait, publishVideo]);

  // Apply a degradation-preference change LIVE — mid-broadcast, no republish.
  //
  // setDegradationPreference just re-runs sender.setParameters() on the already
  // negotiated RTP sender, so the switch is seamless: no reconnect, no track
  // swap, no black frame, and the recording keeps rolling. Runs on the initial
  // publish too, which is harmless (it re-asserts what publishVideo just set).
  useEffect(() => {
    if (!publishedRef.current || !localParticipant) return;
    const pub = [...localParticipant.videoTrackPublications.values()]
      .find((p) => p.source === Track.Source.Camera);
    const vt = pub?.track as { setDegradationPreference?(p: RTCDegradationPreference): Promise<void> } | undefined;
    void vt?.setDegradationPreference?.(degradePref).catch(() => { /* sender gone / not renegotiable */ });
  }, [degradePref, localParticipant]);

  // Non-premium streamers are capped at Medium.
  useEffect(() => {
    if (!isPremium && streamQuality === 'high') setStreamQuality('medium');
  }, [isPremium, streamQuality]);

  // ---- teardown ----------------------------------------------------------
  useEffect(() => {
    const mediaMap = mediaMapRef.current;
    const sharesMap = sharesMapRef.current;
    const soundsMap = soundsMapRef.current;
    return () => {
      programStreamRef.current?.getTracks().forEach((t) => t.stop());
      camStreamRef.current?.getTracks().forEach((t) => t.stop());
      micStreamRef.current?.getTracks().forEach((t) => t.stop());
      auxStreamRef.current?.getTracks().forEach((t) => t.stop());
      for (const s of sharesMap.values()) s.stream.getTracks().forEach((t) => t.stop());
      sharesMap.clear();
      for (const s of soundsMap.values()) { s.el.pause(); URL.revokeObjectURL(s.el.src); }
      soundsMap.clear();
      for (const m of mediaMap.values()) { m.video?.pause(); m.gif?.frames.forEach((f) => f.bmp.close()); URL.revokeObjectURL(m.url); }
      mediaMap.clear();
      void audioCtxRef.current?.close().catch(() => { /* closed */ });
      audioCtxRef.current = null;
      // Every node below belonged to that context.
      limiterMapRef.current.clear();
      analysersRef.current = {};
    };
  }, []);

  // ---- preview drag (pip / split) + panel resize -------------------------
  const dragKindRef = useRef<null | 'pip-move' | 'pip-resize' | 'split'>(null);
  const panelDragRef = useRef<null | { kind: 'left' | 'chat' | 'mixer'; start: number; startVal: number }>(null);
  const relPos = useCallback((e: PointerEvent | React.PointerEvent) => {
    const rect = frameRef.current?.getBoundingClientRect();
    if (!rect) return { rx: 0.5, ry: 0.5 };
    return {
      rx: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
      ry: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)),
    };
  }, []);
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const pd = panelDragRef.current;
      if (pd) {
        if (pd.kind === 'left') setLeftW(Math.min(340, Math.max(150, pd.startVal + (e.clientX - pd.start))));
        else if (pd.kind === 'chat') setChatW(Math.min(480, Math.max(230, pd.startVal - (e.clientX - pd.start))));
        else if (pd.kind === 'mixer') setFaderH(Math.min(240, Math.max(70, pd.startVal - (e.clientY - pd.start))));
        return;
      }
      const kind = dragKindRef.current;
      if (!kind) return;
      const { rx, ry } = relPos(e);
      if (kind === 'split') setSplitRatio(Math.min(0.85, Math.max(0.15, rx)));
      else if (kind === 'pip-move') {
        // Snap to the nearest of nine zones (thirds on each axis) so the
        // camera can sit centred on an edge, or dead centre.
        const band = (n: number) => (n < 1 / 3 ? 0 : n < 2 / 3 ? 1 : 2);
        const vPos = (['t', 'c', 'b'] as const)[band(ry)];
        const hPos = (['l', 'c', 'r'] as const)[band(rx)];
        setPipCorner(`${vPos}${hPos}` as PipCorner);
      }
      else if (kind === 'pip-resize') {
        const p = paramsRef.current;
        const hPos = (p.pipCorner || 'br')[1]; // 'l' | 'c' | 'r'
        const marginFrac = PIP_MARGIN / CANVAS_W;

        // Width implied by the pointer, measured from whichever edge the
        // camera is actually pinned to. Deriving the anchor from the placement
        // letter matters: 'cl' is LEFT-anchored, and testing only tl/bl made
        // it resize from the right instead — which felt inverted.
        let widthFrac: number;
        if (hPos === 'c') {
          widthFrac = 2 * Math.abs(rx - 0.5); // centred: grows both ways
        } else {
          const anchorX = hPos === 'l' ? marginFrac : 1 - marginFrac;
          widthFrac = Math.abs(rx - anchorX);
        }

        // pipSize describes the 16:9 box; a SQUARE mask uses that box's HEIGHT
        // as its side, so the on-screen width is 9/16 of it. Convert back or
        // the handle jumps by 16/9 the instant you grab it.
        const size = p.camShape === 'square' ? widthFrac * (16 / 9) : widthFrac;
        // Up to the full frame — the host decides how big the camera gets.
        setPipSize(Math.min(1, Math.max(0.08, size)));
      }
    };
    const onUp = () => { dragKindRef.current = null; panelDragRef.current = null; };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); };
  }, [relPos]);

  const pipStyle = useMemo(() => {
    const r = pipRect({ scene, source, pipCorner, pipSize, splitRatio, camShape, camRadius, camZoom, camPanX, camPanY });
    return { left: `${(r.x / CANVAS_W) * 100}%`, top: `${(r.y / CANVAS_H) * 100}%`, width: `${(r.w / CANVAS_W) * 100}%`, height: `${(r.h / CANVAS_H) * 100}%` };
  }, [scene, source, pipCorner, pipSize, splitRatio, camShape, camRadius, camZoom, camPanX, camPanY]);
  const resizeHandleClass = useMemo(() => {
    // Put the resize grip on the corner furthest from where the camera is
    // anchored, so dragging it grows the box away from the edge it's pinned to.
    // Centred placements get a bottom-right grip by convention.
    const opposite: Record<PipCorner, string> = {
      tl: 'br', tc: 'br', tr: 'bl',
      cl: 'br', cc: 'br', cr: 'bl',
      bl: 'tr', bc: 'tr', br: 'tl',
    };
    return `hh-studio__pip-resize hh-studio__pip-resize--${opposite[pipCorner]}`;
  }, [pipCorner]);

  const viewerCount = participants.filter((p) => !p.isLocal && !p.identity.startsWith('obs-')).length;
  const copyShareUrl = async () => {
    if (!shareUrl) return;
    try { await navigator.clipboard.writeText(shareUrl); setCopied(true); setTimeout(() => setCopied(false), 2000); }
    catch { /* unavailable */ }
  };

  const mediaFaderActive = source?.startsWith('media:')
    ? mediaItems.find((m) => `media:${m.id}` === source)?.kind === 'video' : false;
  const hasVideoMedia = mediaItems.some((m) => m.kind === 'video');
  const shareOn = shares.length > 0;
  const shareHasAudio = shares.some((s) => s.hasAudio);
  const shareSupported = typeof navigator !== 'undefined' && !!navigator.mediaDevices && 'getDisplayMedia' in navigator.mediaDevices;

  const sceneDisabled = (id: StudioSceneId): { disabled: boolean; reason?: string } => {
    if (id === 'cam') return camOn ? { disabled: false } : { disabled: true, reason: 'Turn the camera on first' };
    if (id === 'fullscreen') return source ? { disabled: false } : { disabled: true, reason: 'Add a share or media source first' };
    if (id === 'overlay') {
      if (!source) return { disabled: true, reason: 'Add a share or media source first' };
      if (!camOn) return { disabled: true, reason: 'Turn the camera on first' };
      return { disabled: false };
    }
    if (!camOn && !source) return { disabled: true, reason: 'Needs the camera and a source' };
    if (!source) return { disabled: true, reason: 'Add a share or media source first' };
    if (!camOn) return { disabled: true, reason: 'Turn the camera on first' };
    return { disabled: false };
  };

  // The battle layer replaces the scene, so its drag handles go too.
  const showPipOverlay = scene === 'overlay' && camOn && !battle.onAir;
  const stateBadge = streamState === 'live'
    ? { cls: '', symbol: '●', word: 'LIVE', tip: 'Live to viewers' }
    : streamState === 'paused'
      ? { cls: ' hh-studio__live--paused', symbol: '❚❚', word: 'PAUSED', tip: 'Viewers see "We\'ll be right back"' }
      : { cls: ' hh-studio__live--standby', symbol: '◌', word: 'STANDBY', tip: 'Viewers see the "Starting soon" slate' };
  const previewTag = streamState === 'standby' ? 'Preview — viewers see “Starting soon”'
    : streamState === 'paused' ? 'Paused — viewers see “We\'ll be right back”' : null;

  // Connection-health pill shown beside the LIVE/STANDBY badge. Only meaningful
  // once LiveKit has an estimate (skip 'Unknown', e.g. before publishing).
  const connBad = connQuality === ConnectionQuality.Poor || connQuality === ConnectionQuality.Lost;
  const connBadge = connQuality === ConnectionQuality.Poor
    ? { cls: ' hh-studio__conn--poor', label: 'Weak', tip: 'Weak upload — viewers may see buffering or reduced quality. Move closer to Wi‑Fi, or pick a lower quality.' }
    : connQuality === ConnectionQuality.Lost
      ? { cls: ' hh-studio__conn--lost', label: 'Lost', tip: 'Connection lost — trying to recover. Your stream may be interrupted.' }
      : { cls: ' hh-studio__conn--good', label: 'Good', tip: 'Your connection to the streaming server is strong.' };

  const addTag = (raw?: string) => {
    // Strip a leading # and anything non-slug so tags never start with '#'.
    const t = (raw ?? tagInput).trim().toLowerCase().replace(/^#+/, '').replace(/[^a-z0-9-]/g, '');
    if (t && postTags.length < MAX_TAGS && !postTags.includes(t)) setPostTags((p) => [...p, t]);
    setTagInput('');
  };
  const onThumbChange = async (file?: File) => {
    if (!file || !imageServerApiKey) return;
    setPostThumbUploading(true);
    try { setPostThumb(await uploadImage(file, imageServerApiKey)); }
    catch { setMediaError('Thumbnail upload failed'); }
    finally { setPostThumbUploading(false); }
  };

  // Open a file picker created on the spot. renderPostEditor() renders in TWO
  // places (the sidebar tab AND the ⤢ expand modal), so a single shared
  // <input ref> broke: when the modal's copy unmounted React nulled the shared
  // ref and the still-mounted sidebar button silently stopped working.
  const pickThumbnail = useCallback(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.onchange = () => { void onThumbChange(input.files?.[0] ?? undefined); };
    input.click();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imageServerApiKey]);

  const [postSaved, setPostSaved] = useState(false);
  // Persist the composed post into the room metadata so the watch page (and
  // later the discover feed) can show title/thumbnail/description/tags.
  const savePost = useCallback(async () => {
    try {
      await authedPatch(`/rooms/${encodeURIComponent(roomName)}/post`, {
        title: postTitle.trim(),
        thumbnail: postThumb,
        description: postDesc,
        tags: postTags,
      });
      setPostSaved(true);
      setTimeout(() => setPostSaved(false), 2000);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMediaError(`Could not save the stream details: ${msg}`);
    }
  }, [authedPatch, roomName, postTitle, postThumb, postDesc, postTags]);

  const renderMeter = (key: string, active: boolean) => {
    if (!active) return <div className="hh-meter hh-meter--idle" aria-hidden="true" />;
    return <div className="hh-meter" aria-hidden="true"><div className="hh-meter__fill" ref={(el) => { meterFillRefs.current[key] = el; }} /></div>;
  };
  const renderFader = (
    key: string, icon: string, label: string, active: boolean, muted: boolean, gain: number,
    onMute: () => void, onGain: (g: number) => void, valueText: string, muteTitle: string,
    labelTitle?: string, onRemove?: () => void, extra?: React.ReactNode,
  ) => (
    <div className="hh-studio__fader" key={key} style={{ '--fader-h': `${faderH}px` } as React.CSSProperties}>
      <span className="hh-studio__fader-value">{valueText}</span>
      <div className="hh-studio__fader-body">
        <input type="range" min={0} max={150} value={Math.round(gain * 100)} disabled={!active}
          onChange={(e) => onGain(Number(e.target.value) / 100)} className="hh-studio__fader-slider" aria-label={`${label} volume`} />
        {renderMeter(key, active && !muted)}
      </div>
      {extra && <div className="hh-studio__fader-extra">{extra}</div>}
      <label className="hh-studio__fader-auto" title="Auto-limit: cap peaks so this source can't blow out the mix">
        <input type="checkbox" checked={isLimited(key)} onChange={() => toggleAutoLimit(key)} />
        <span>Auto</span>
      </label>
      <button className={`hh-studio__fader-mute${muted || !active ? ' hh-studio__fader-mute--off' : ''}`} onClick={onMute} title={muteTitle}>{icon}</button>
      <span className="hh-studio__fader-label" title={labelTitle ?? label}>{label}</span>
      {onRemove && <button className="hh-studio__fader-remove" onClick={onRemove} title={`Remove ${label}`}>×</button>}
    </div>
  );

  const hasAnyChannel = micOn || shareHasAudio || sounds.length > 0 || hasVideoMedia || !!auxDeviceId;

  const renderPostEditor = (inModal: boolean) => (
    <div className={`hh-post${inModal ? ' hh-post--modal' : ''}`}>
      {/* In the rail, the integrator's extras get their own sub-tab; the
          large editor shows everything. */}
      {!inModal && renderPostExtras && (
        <StudioSubtabs
          tabs={[{ id: 'post', label: 'Post' }, { id: 'more', label: 'More' }]}
          active={postTab}
          onChange={setPostTab}
          label="Post"
        />
      )}
      <div className="hh-post__head">
        <span className="hh-post__title-label">Stream post {postLocked && <em>(locked — live)</em>}</span>
        {/* Saves itself — no Save button. This just reports what's happening. */}
        {!postLocked && (
          <span className={`hh-post__saved${postSaved ? ' hh-post__saved--on' : ''}`}>
            {postSaved ? '✓ Saved' : 'Saves automatically'}
          </span>
        )}
        {!inModal && (
          <button className="hh-post__expand" onClick={() => setPostModalOpen(true)} title="Open in a larger editor">⤢</button>
        )}
      </div>
      {(inModal || postTab === 'post' || !renderPostExtras) && (
        <>
          <input className="hh-post__input" type="text" placeholder="Post title" value={postTitle}
            maxLength={120} disabled={postLocked} onChange={(e) => setPostTitle(e.target.value)} />

          <div className="hh-post__thumb">
            {postThumb ? (
              <div className="hh-post__thumb-preview" style={{ backgroundImage: `url(${postThumb})` }}>
                {!postLocked && <button className="hh-post__thumb-remove" onClick={() => setPostThumb('')} title="Remove thumbnail">×</button>}
              </div>
            ) : (
              <button className="hh-post__thumb-add" disabled={postLocked || postThumbUploading || !imageServerApiKey}
                onClick={pickThumbnail}
                title={imageServerApiKey ? 'Upload a thumbnail' : 'Image uploads not configured'}>
                {postThumbUploading ? 'Uploading…' : '+ Thumbnail'}
              </button>
            )}
          </div>

          <div className="hh-post__desc">
            <div className="hh-post__desc-tabs">
              <button className={!descPreview ? 'is-active' : ''} onClick={() => setDescPreview(false)} disabled={postLocked}>Write</button>
              <button className={descPreview ? 'is-active' : ''} onClick={() => setDescPreview(true)}>Preview</button>
              <span className="hh-post__desc-hint">Markdown</span>
            </div>
            {descPreview
              ? <div className="hh-post__desc-preview" dangerouslySetInnerHTML={{ __html: renderMarkdown(postDesc || '_Nothing yet._') }} />
              : <textarea className="hh-post__desc-input" placeholder="Description (markdown supported)" value={postDesc}
                  disabled={postLocked} rows={inModal ? 12 : 4} onChange={(e) => setPostDesc(e.target.value)} />}
          </div>

          <div className="hh-post__tags">
            <div className="hh-post__tag-chips">
              {postTags.map((t) => (
                <span key={t} className="hh-post__tag">{t}{!postLocked && <button onClick={() => setPostTags((p) => p.filter((x) => x !== t))}>×</button>}</span>
              ))}
            </div>
            {!postLocked && postTags.length < MAX_TAGS && (
              <input className="hh-post__tag-input" type="text" placeholder={`Add tag — space to add (${postTags.length}/${MAX_TAGS})`} value={tagInput}
                onChange={(e) => {
                  // Space (or comma) commits the tag; the separator itself is
                  // consumed, not carried into the next tag.
                  const v = e.target.value;
                  if (/[\s,]/.test(v)) addTag(v);
                  else setTagInput(v);
                }}
                onKeyDown={(e) => { if (e.key === ',') { e.preventDefault(); addTag(); } }}
                onBlur={() => addTag()} />
            )}
          </div>
        </>
      )}

      {/* Integrator-owned extras (e.g. 3Speak community / payout /
          beneficiaries for the Hive announcement) — still editable here in
          the studio, right up until the host hits Start. */}
      {renderPostExtras && (inModal || postTab === 'more') && <div className="hh-post__extras">{renderPostExtras}</div>}
    </div>
  );

  // Settings tab (desktop rail) / sheet (phone): broadcast quality, what the
  // encoder gives up under load, and the Pro recording + clip switches. Kept
  // out of the post tab, which locks once the stream is live.
  // Phone: Mirror and the stream's shape behind one button (View). The shape is
  // set before going live: viewers and the post are told it once.
  const lenses = listLenses(videoInputs, lensPrefs);
  const saveLensName = () => {
    if (!lensEdit) return;
    updateLensPrefs((p) => renameLens(p, lensEdit.id, lensEdit.name));
    setLensEdit(null);
  };
  const renderViewSheet = () => (
    <div className="hh-post hh-settings">
      <div className="hh-settings__group">
        <div className="hh-settings__title">Camera</div>
        {lenses.map((l) => {
          const on = (openCamId || camDeviceId) === l.deviceId;
          const renamed = l.name !== l.osName;
          const tag = l.kind === 'ultrawide' ? ' (wide)' : l.kind === 'tele' ? ' (zoom)' : l.kind === 'main' ? ' (main)' : '';
          if (lensEdit?.id === l.deviceId) {
            return (
              <form key={l.deviceId} className="hh-lens-row" onSubmit={(e) => { e.preventDefault(); saveLensName(); }}>
                <input
                  className="hh-lens-row__input"
                  value={lensEdit.name}
                  maxLength={40}
                  placeholder={l.osName}
                  aria-label={`Name for ${l.osName}`}
                  autoFocus
                  onChange={(e) => setLensEdit({ id: l.deviceId, name: e.target.value })}
                  onKeyDown={(e) => { if (e.key === 'Escape') setLensEdit(null); }}
                />
                <button type="submit" className="hh-lens-row__btn" title="Save the name" aria-label="Save the name">✓</button>
              </form>
            );
          }
          return (
            <div key={l.deviceId} className="hh-lens-row">
              <button
                type="button"
                className={`hh-optsheet__opt${on ? ' hh-optsheet__opt--on' : ''}`}
                aria-pressed={on}
                onClick={() => { if (!on) void selectCamera(l.deviceId, l.facing); }}
              >
                <span className="hh-optsheet__opt-label">{l.name}{renamed ? '' : tag}{on ? ' ✓' : ''}</span>
                {renamed && <span className="hh-optsheet__opt-desc">{l.osName}{tag}</span>}
              </button>
              <button
                type="button"
                className={`hh-lens-row__btn${l.fav ? ' hh-lens-row__btn--on' : ''}`}
                aria-pressed={l.fav}
                title={l.fav ? 'Remove from favourites' : 'Add to favourites (listed first)'}
                aria-label={l.fav ? `Remove ${l.name} from favourites` : `Add ${l.name} to favourites`}
                onClick={() => updateLensPrefs((p) => toggleFavLens(p, l.deviceId))}
              >{l.fav ? '★' : '☆'}</button>
              <button
                type="button"
                className="hh-lens-row__btn"
                title="Give it your own name"
                aria-label={`Rename ${l.name}`}
                onClick={() => setLensEdit({ id: l.deviceId, name: renamed ? l.name : '' })}
              >✎</button>
            </div>
          );
        })}
        {lensError && <p className="hh-studio__device-error">{lensError}</p>}
        <p className="hh-settings__intro">
          {lenses.length === 0
            ? 'Turn the camera on once so the browser lists your cameras.'
            : zoomRange.hardware && zoomRange.min < 1
              ? `This camera zooms out to ${formatZoom(zoomRange.min)}: Zoom out for the wide lens.`
              : 'Each lens your phone lets the browser use is listed here. Try them: the preview switches right away. Star your favourites and give them names (✎): this browser remembers them.'}
        </p>
      </div>
      <div className="hh-settings__group">
        <div className="hh-settings__title">Mirror</div>
        <button
          type="button"
          className={`hh-optsheet__opt${camMirror ? ' hh-optsheet__opt--on' : ''}`}
          disabled={!camOn}
          aria-pressed={camMirror}
          onClick={toggleCamMirror}
        >
          <span className="hh-optsheet__opt-label">Mirror the camera{camMirror ? ' ✓' : ''}</span>
          <span className="hh-optsheet__opt-desc">The selfie view. Text on screen is never mirrored.</span>
        </button>
      </div>
      <div className="hh-settings__group">
        <div className="hh-settings__title">Stream shape</div>
        {streamState === 'standby' ? (
          <>
            {([[true, 'Upright', 'A tall picture, like a short.'], [false, 'Sideways', 'A wide picture: turn the phone sideways.']] as const).map(([up, label, desc]) => (
              <button
                key={label}
                type="button"
                className={`hh-optsheet__opt${portrait === up ? ' hh-optsheet__opt--on' : ''}`}
                aria-pressed={portrait === up}
                onClick={() => { if (portrait !== up) { setMobileSheet(null); void rotateStudio(); } }}
              >
                <span className="hh-optsheet__opt-label">{label}{portrait === up ? ' ✓' : ''}</span>
                <span className="hh-optsheet__opt-desc">{desc}</span>
              </button>
            ))}
          </>
        ) : (
          <p className="hh-settings__intro">
            {portrait ? 'This stream is upright.' : 'This stream is sideways.'} The shape is set before going live.
          </p>
        )}
      </div>
    </div>
  );

  const renderSettings = () => (
    <div className="hh-post hh-settings">
      <StudioSubtabs
        tabs={[{ id: 'quality', label: 'Quality' }, { id: 'recording', label: 'Recording' }, { id: 'more', label: 'More' }]}
        active={settingsTab}
        onChange={setSettingsTab}
        label="Settings"
      />
      {settingsTab === 'quality' && (
        <>
          {isMobile && (
            <div className="hh-settings__group">
              <div className="hh-settings__title">Connection</div>
              <StreamHealthDetails state={health} />
            </div>
          )}
          <div className="hh-settings__group">
            <div className="hh-settings__title"><span className="hh-settings__icon hh-settings__icon--quality" aria-hidden="true">📶</span>Broadcast quality</div>
            <p className="hh-settings__intro">Higher quality looks better but needs more upload. Change it any time, it applies live.</p>
            {QUALITY_OPTIONS.map((o) => {
              const locked = !!o.pro && !isPremium;
              return (
                <button
                  key={o.value}
                  type="button"
                  className={`hh-optsheet__opt${streamQuality === o.value ? ' hh-optsheet__opt--on' : ''}`}
                  disabled={locked}
                  onClick={() => setStreamQuality(o.value)}
                >
                  <span className="hh-optsheet__opt-label">
                    {o.label}{locked ? ' 🔒' : ''}{streamQuality === o.value ? ' ✓' : ''}
                  </span>
                  <span className="hh-optsheet__opt-desc">{o.desc}</span>
                </button>
              );
            })}
          </div>

          <div className="hh-settings__group">
            <div className="hh-settings__title"><span className="hh-settings__icon hh-settings__icon--priority" aria-hidden="true">🎚️</span>Quality priority</div>
            <p className="hh-settings__intro">When the connection or device can’t send a picture that’s both smooth and sharp, this decides which one wins.</p>
            {PRIORITY_OPTIONS.map((o) => (
              <button
                key={o.value}
                type="button"
                className={`hh-optsheet__opt${degradePref === o.value ? ' hh-optsheet__opt--on' : ''}`}
                onClick={() => chooseDegradePref(o.value)}
              >
                <span className="hh-optsheet__opt-label">{o.label}{degradePref === o.value ? ' ✓' : ''}</span>
                <span className="hh-optsheet__opt-desc">{o.desc}</span>
              </button>
            ))}
          </div>
        </>
      )}
      {settingsTab === 'recording' && (
        <div className="hh-settings__group">
          {/* Publish the recording as this session's video when the stream ends,
              so the same link plays the VOD afterwards instead of a dead stream.
              Everyone (owner, 2026-10-21): a free replay is as long as a free
              stream, and the server stops the recording there too. */}
          {onStreamVod && canPublishVod && (
            <label className="hh-post__vod">
              <input
                type="checkbox"
                checked={autoVod}
                disabled={streamState !== 'standby'}
                onChange={(e) => setAutoVod(e.target.checked)}
              />
              <span>
                🎬 Replace the stream with a video when it ends
                <em className="hh-post__vod-hint">
                  {streamState !== 'standby'
                    ? 'Locked while the stream is running.'
                    : isPremium
                      ? 'Records the whole broadcast and adds it as the VOD on your announcement post.'
                      : `Records the broadcast (up to ${FREE_STREAM_CAP_LABEL}) and adds it as the VOD on your announcement post.`}
                </em>
              </span>
            </label>
          )}

          {/* Pro: let viewers clip the last 30s. Toggleable ANY time — turning it
              off stops the DVR recording, so the viewer "30 sec" button vanishes. */}
          <label className={`hh-post__vod${isPremium ? '' : ' hh-post__vod--locked'}`}>
            <input
              type="checkbox"
              checked={allowClips && isPremium}
              disabled={!isPremium}
              onChange={(e) => setAllowClips(e.target.checked)}
            />
            <span>
              ✂ Let viewers clip the last 30 seconds
              {!isPremium && ' 🔒'}
              <em className="hh-post__vod-hint">
                {!isPremium
                  ? 'Only available with 3Speak Pro — viewers can save and share a 30-second clip of your live stream.'
                  : 'Viewers get a “30 sec” button to save and share a clip. Turn this off to hide it.'}
              </em>
            </span>
          </label>
        </div>
      )}
      {settingsTab === 'more' && (
        <>
          <VerticalSettings api={vertical} />
          <LiveCaptionsToggle captions={studioCaptions} />
        </>
      )}
    </div>
  );

  // Mobile is a camera-only studio: no scene compositor, no screen share, no
  // OBS ingest. Pin the scene so a layout picked on desktop can't leave a
  // phone rendering a source it has no way to select.
  useEffect(() => {
    camHintRef.current = isMobile ? 'Tap to start the camera' : 'Add it with Add source';
    if (!isMobile) return;
    setScene('cam');
    setSource(null);
    const up = phoneShapeIsPortrait();
    setPortrait(up);
    portraitRef.current = up;
  }, [isMobile]);

  // Camera and mic are MANDATORY on mobile — there are no toggles for them, so
  // the studio acquires both on open. One automatic attempt: if permission is
  // refused we show a prompt rather than re-firing getUserMedia on every
  // render, which would spam the browser dialog.
  const autoCamTriedRef = useRef(false);
  const requestingRef = useRef(false);
  const requestDevices = useCallback(async () => {
    // Re-entrancy guard: a failed acquisition sets mediaError, which renders
    // the prompt, whose button calls back in here. Without this a camera that
    // can't open (e.g. busy) puts the prompt in a self-retriggering loop.
    if (requestingRef.current) return;
    requestingRef.current = true;
    setMediaError('');
    try {
      await startCam();
      if (!micStreamRef.current) await startMic();
    } finally {
      requestingRef.current = false;
    }
  }, [startCam, startMic]);
  useEffect(() => {
    if (!isMobile || autoCamTriedRef.current) return;
    autoCamTriedRef.current = true;
    void requestDevices();
  }, [isMobile, requestDevices]);

  // Flipping the aspect changes the SHAPE we want from the sensor, so the
  // track has to be reopened — otherwise a landscape frame keeps getting
  // cropped into the portrait canvas and looks zoomed in.
  const lastPortraitRef = useRef(portrait);
  useEffect(() => {
    if (lastPortraitRef.current === portrait) return;
    lastPortraitRef.current = portrait;
    if (!isMobile || !camStreamRef.current) return;
    stopCam();
    void startCam();
  }, [portrait, isMobile, startCam, stopCam]);

  // Browsers only grant fullscreen from a user gesture, so this is wired to the
  // rail/transport taps rather than fired on mount. It's what actually gets rid
  // of the mobile address bar — there's no API to hide it directly, and a tall
  // page just becomes scrollable instead.
  // Screen Wake Lock: the real fix for "locking the phone stops the stream".
  // Re-requested on visibility change because the lock is dropped whenever the
  // page is hidden, and would otherwise not come back.
  // ---- backgrounding: pause deliberately, don't rot ----------------------
  //
  // rAF stops dead when the phone locks or the host switches apps. The timer
  // fallback in the compositor keeps SOMETHING flowing, but mobile throttles
  // background timers hard enough that the broadcast degrades into a stuttering
  // mess rather than surviving.
  //
  // So pause on purpose instead: viewers get the "we'll be right back" slate,
  // audio drops out (master gain already follows streamState) and — the point
  // of the exercise — the LiveKit connection and published tracks stay up, so
  // coming back is instant with no renegotiation. Held for five minutes; past
  // that the stream stops on its own rather than sitting on a slate forever.
  const BACKGROUND_GRACE_MS = 5 * 60 * 1000;
  const autoPausedRef = useRef(false);
  useEffect(() => {
    let timer: number | null = null;
    const clearTimer = () => { if (timer !== null) { window.clearTimeout(timer); timer = null; } };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        // MOBILE ONLY. A phone throttles/kills the rAF compositor when it locks
        // or backgrounds, so the program feed freezes and the broadcast has to
        // be paused deliberately. A desktop keeps rendering a background tab
        // fine, so switching tabs there must NOT interrupt the stream.
        if (!isMobileRef.current) return;
        // Only OUR pause is auto-resumable. A host who hit Pause themselves and
        // then locked the phone must come back to a paused stream, not a live one.
        if (streamStateRef.current !== 'live') return;
        autoPausedRef.current = true;
        setStreamState('paused');
        clearTimer();
        timer = window.setTimeout(() => {
          autoPausedRef.current = false;
          void (async () => {
            // Stop + publish the recording BEFORE dropping to standby. Without
            // this the server-side egress keeps rolling on the "be right back"
            // slate until the 6h janitor kills it — the host's VOD is orphaned
            // (and truncated), exactly what the graceful End flow prevents.
            if (egressStartedRef.current) {
              setSavingVod(true);
              try { await stopVodEgressRef.current(); } finally { setSavingVod(false); }
              egressStartedRef.current = false;
            }
            setStreamState('standby');
            setMediaError('Your stream was paused for 5 minutes while the app was in the background, so it has been stopped. Hit Start to go live again.');
          })();
        }, BACKGROUND_GRACE_MS);
        return;
      }

      clearTimer();
      if (autoPausedRef.current) {
        autoPausedRef.current = false;
        setStreamState('live');
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      clearTimer();
    };
  }, []);

  const wakeLockRef = useRef<{ release: () => Promise<void> } | null>(null);
  useEffect(() => {
    if (!isMobile) return;
    let cancelled = false;
    const nav = navigator as Navigator & {
      wakeLock?: { request: (t: 'screen') => Promise<{ release: () => Promise<void> }> };
    };
    const acquire = async () => {
      if (cancelled || !nav.wakeLock || document.visibilityState !== 'visible') return;
      try { wakeLockRef.current = await nav.wakeLock.request('screen'); }
      catch { /* denied or unsupported — the timer fallback still applies */ }
    };
    const onVisible = () => { if (document.visibilityState === 'visible') void acquire(); };
    void acquire();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      void wakeLockRef.current?.release().catch(() => { /* already gone */ });
      wakeLockRef.current = null;
    };
  }, [isMobile]);

  const orientationLockedRef = useRef(false);
  const goFullscreen = useCallback(async () => {
    if (!isMobileRef.current) return;
    const el = document.documentElement as HTMLElement & { webkitRequestFullscreen?: () => Promise<void> };
    if (!document.fullscreenElement) {
      try {
        await (el.requestFullscreen?.({ navigationUI: 'hide' }) ?? el.webkitRequestFullscreen?.());
      } catch { /* iOS Safari refuses; the dvh layout still works */ }
    }
    // Once only. This used to run on every Flip, and its stop/re-acquire raced
    // with switchCamera's own stop/start — leaving the camera on the side you
    // just left, so a second Flip appeared to do nothing.
    if (orientationLockedRef.current) return;
    orientationLockedRef.current = true;
    try {
      const o = screen.orientation as ScreenOrientation & { lock?: (t: string) => Promise<void> };
      await o?.lock?.(portraitRef.current ? 'portrait' : 'landscape');
      // The already-open track keeps the OLD orientation, so re-acquire it.
      if (camStreamRef.current) {
        stopCam();
        await new Promise((r) => setTimeout(r, 150));
        await startCamRef.current?.();
      }
    } catch { /* lock unsupported or refused — nothing lost */ }
  }, [stopCam]);

  // Phone only, before going live: turn the stream between upright (9:16) and
  // sideways (16:9). The screen is locked to the new shape first so the camera
  // reopens (the portrait effect above) delivering frames that already match.
  // Where the lock is refused (iOS) the host turns the phone by hand.
  const rotateStudio = useCallback(async () => {
    if (!isMobileRef.current) return;
    const next = !portraitRef.current;
    const el = document.documentElement as HTMLElement & { webkitRequestFullscreen?: () => Promise<void> };
    if (!document.fullscreenElement) {
      try { await (el.requestFullscreen?.({ navigationUI: 'hide' }) ?? el.webkitRequestFullscreen?.()); }
      catch { /* iOS Safari refuses */ }
    }
    try {
      const o = screen.orientation as ScreenOrientation & { lock?: (t: string) => Promise<void> };
      await o?.lock?.(next ? 'portrait' : 'landscape');
      orientationLockedRef.current = true;
    } catch { /* lock unsupported or refused */ }
    portraitRef.current = next;
    setPortrait(next);
    try { localStorage.setItem(PHONE_SHAPE_KEY, next ? 'portrait' : 'landscape'); } catch { /* private mode */ }
  }, []);

  // Opened sideways (the remembered shape): the screen can only be locked to
  // landscape from a tap, so the first one does it.
  useEffect(() => {
    if (!isMobile || portrait || orientationLockedRef.current) return undefined;
    const onFirst = () => { void goFullscreen(); };
    document.addEventListener('pointerdown', onFirst, { once: true });
    return () => document.removeEventListener('pointerdown', onFirst);
  }, [isMobile, portrait, goFullscreen]);

  // The actual teardown — no confirm. Used by the Stop button (after its
  // prompt) AND by the free-stream time cap, which must stop without asking.
  const finishingRef = useRef(false);
  const finishStream = useCallback(async () => {
    // Idempotent. finishStream doesn't flip streamState, so the 1s cap tick
    // keeps satisfying `remaining <= 0` and would call this (and onEndRoom /
    // room.endRoom) repeatedly; the manual and ✕-close paths can also overlap.
    if (finishingRef.current) return;
    finishingRef.current = true;
    // One server-side recording covers both the published VOD and the download,
    // and stopping it needs the room to still exist — so do it BEFORE teardown.
    if (egressStartedRef.current) {
      setSavingVod(true);
      try { await stopVodEgressRef.current(); } finally { setSavingVod(false); }
    }
    onEndRoom();
  }, [onEndRoom]);
  const finishStreamRef = useRef(finishStream);
  finishStreamRef.current = finishStream;

  const endStream = useCallback(async () => {
    const willPublish = egressStartedRef.current;
    const msg = willPublish
      ? 'End the stream? All viewers will be disconnected, and the recording will be published as this session\'s video.'
      : 'End the stream? All viewers will be disconnected.';
    if (!window.confirm(msg)) return;
    await finishStream();
  }, [finishStream]);

  // Shared by both layouts — the desktop rail/mixer shell and the mobile
  // cam-only shell render the identical preview surface.
  const previewFrameEl = (
  <div className="hh-studio__preview" ref={previewRef}>
    <div className="hh-studio__frame" ref={frameRef} style={frameSize ? { width: `${frameSize.w}px`, height: `${frameSize.h}px` } : undefined}>
      {/* With no camera the canvas draws a "Camera is off — add it via
          ＋ Add source" placeholder; make that whole surface a shortcut
          straight to the Add-source picker. */}
      <canvas
        ref={canvasRef}
        width={canvasW}
        height={canvasH}
        className={`hh-studio__canvas${isMobile ? (portrait ? ' hh-studio__canvas--cover' : ' hh-studio__canvas--contain') : ''}`}
        onClick={!camOn ? () => (isMobile ? void startCam() : setAddMenuOpen(true)) : undefined}
        style={!camOn ? { cursor: 'pointer' } : undefined}
        title={!camOn ? (isMobile ? 'Start camera' : 'Add a source') : undefined}
      />
      {/* The text overlays as the host sees them (H17): their own transparent
          layer, so the outputs never copy them twice. */}
      <canvas
        ref={overlayCanvasRef}
        className={`hh-studio__canvas hh-studio__overlay-canvas${isMobile ? (portrait ? ' hh-studio__canvas--cover' : ' hh-studio__canvas--contain') : ''}`}
        aria-hidden="true"
      />
      {/* The phone crop box; a battle stacks both halves for phones instead. */}
      {vertical.available && vertical.prefs.mode !== 'off' && !battle.onAir && <VerticalCropBox api={vertical} />}
      {/* The OBS ingest feed. Rendered by React (never createElement +
          appendChild) because Firefox only decodes a <video> that is
          actually in the document — audio worked without it, video
          didn't. Invisible via opacity; the canvas is what's shown. */}
      <video
        ref={obsVideoElRef}
        className="hh-studio__obs-host"
        muted
        playsInline
        autoPlay
        aria-hidden="true"
      />
      {previewTag && <span className="hh-studio__preview-tag">{previewTag}</span>}
      {showPipOverlay && (
        <div className="hh-studio__pip-overlay" style={pipStyle}
          onPointerDown={(e) => { e.preventDefault(); dragKindRef.current = 'pip-move'; }} title="Drag to a corner">
          <span className={resizeHandleClass}
            onPointerDown={(e) => { e.preventDefault(); e.stopPropagation(); dragKindRef.current = 'pip-resize'; }} title="Drag to resize" />
        </div>
      )}
      {/* Only the side-by-side split is resizable — the stacked collab view is
          locked to equal halves. */}
      {scene === 'split' && !battle.onAir && (
        <div
          className="hh-studio__split-handle"
          style={{ left: `${splitRatio * 100}%` }}
          onPointerDown={(e) => { e.preventDefault(); dragKindRef.current = 'split'; }}
          title="Drag to resize the split"
        ><span /></div>
      )}
      <BoostOverlay />
      {/* The host's goal bar, on the monitor only: viewers get the SDK's own
          bar over the player, so it is not burned into the stream. */}
      <StreamBoostGoal variant="overlay" className="hh-studio__boost-goal" />
      <StreamBattleBar variant="overlay" all host={localParticipant?.identity} className="hh-studio__battle-bar" />
      <BattleInviteCard battle={battle} className="hh-studio__battle-invite" />
    </div>
  </div>
  );

  // Browsers throttle hidden tabs (timers, rAF), which stalls the compositor,
  // so this stays in the host's eyeline and can't be dismissed. Desktop: at the
  // top of the scenes rail, short; in the header when the rail is collapsed.
  // Mobile: written out in the header, between the state and the close button.
  const warnInRail = !isMobile && !leftCollapsed;
  const throttleWarning = (
    <span className={`hh-studio__warn${warnInRail ? ' hh-studio__warn--rail' : ''}`} role="alert">
      {!isMobile && <span className="hh-studio__warn-icon" aria-hidden="true">⚠️</span>}
      <span className="hh-studio__warn-text">
        {isMobile
          ? 'Keep this screen on and stay in the app, or your stream stops.'
          : 'Keep this browser tab and browser in front, or your stream will stutter.'}
      </span>
    </span>
  );

  return (
    <div className="hh-studio">
      <header className={`hh-studio__header${isMobile ? ' hh-studio__header--mobile' : ''}`}>
        {/* Mobile: just the dot/symbol — no word — to keep the header slim. */}
        <span className={`hh-studio__live${stateBadge.cls}`} title={stateBadge.tip}>
          {stateBadge.symbol}{!isMobile && ` ${stateBadge.word}`}
        </span>
        {/* Uplink health — always visible (incl. the collapsed mobile header) so
            the host learns of a weak connection the moment it happens. Bars are
            static; the modifier class colours + fills them by quality. */}
        {/* H20: the pill opens the stream health panel (bitrate, frame rate,
            dropped frames, loss, what viewers get, Auto quality). */}
        {!isMobile && (connQuality !== ConnectionQuality.Unknown || health.health) && (
          <StreamHealthPanel
            badge={connBadge}
            showLabel={!isMobile || connBad}
            state={health}
            // Desktop: the details live in the rail's Health tab.
            onOpen={isMobile ? undefined : () => { setRightTab('health'); if (chatCollapsed) setRailPeek(true); }}
            active={rightTab === 'health' && (!chatCollapsed || railPeek)}
          />
        )}
        {/* Title eats a whole row on a phone and isn't needed there (the host
            knows their own stream) — desktop keeps it. */}
        {!isMobile && <h2 className="hh-studio__title">{title}</h2>}
        {/* Browsers throttle timers/rAF in hidden tabs, stalling the compositor
            — the host has to know. Always up: written out in the phone header,
            in the header or the scenes rail on desktop. */}
        {(isMobile || !warnInRail) && throttleWarning}
        <div className="hh-studio__header-actions">
          {(streamState === 'live' || streamState === 'paused') && streamStartedAtRef.current != null && (() => {
            const cap = resolveStreamCap(isPremium, extraMs);
            const elapsed = Date.now() - streamStartedAtRef.current;
            const remaining = Math.max(0, cap.capMs - elapsed);
            return (
              <>
                <span
                  className={`hh-studio__timer${remaining <= 60_000 ? ' hh-studio__timer--low' : ''}`}
                  title={`Streamed ${formatDuration(elapsed)}, ${formatDuration(remaining)} left (${cap.label} max)`}
                >
                  ⏱ {formatDuration(elapsed)}
                  <span className="hh-studio__timer-left"> · {formatDuration(remaining)} left</span>
                </span>
                {/* Free: 30 more minutes for points (the phone header only once time runs short). */}
                {!cap.isPro && remaining > 0 && (!isMobile || remaining <= 15 * 60_000) && (
                  <BuyStreamTimeButton labels={shopLabels} onBought={() => void streamExtra.refresh()} className="hh-btn hh-btn--secondary hh-btn--small hh-studio__buytime" />
                )}
              </>
            );
          })()}
          {isMobile ? (
            /* The phone header is the state, the warning and ✕ (plus the
               viewer count once live); every control is on the rails. */
            streamState !== 'standby' && (
              <span className="hh-studio__viewers" title="Viewers watching"><span className="hh-studio__viewers-icon" aria-hidden="true">👁</span>{viewerCount}</span>
            )
          ) : (
            <>
              <span className="hh-studio__viewers" title="Viewers watching"><span className="hh-studio__viewers-icon" aria-hidden="true">👁</span>{viewerCount}</span>
            </>
          )}
          {!isMobile && shareUrl && <button className="hh-btn hh-btn--secondary hh-btn--small hh-studio__share-btn" onClick={copyShareUrl}>{copied ? <><span className="hh-studio__icon" aria-hidden="true">✓</span>Copied</> : <><span className="hh-studio__icon" aria-hidden="true">🔗</span>Share</>}</button>}
          {onClose && (
            <button
              className="hh-studio__close"
              aria-label="Close the stream studio"
              title="Close the stream studio"
              onClick={async () => {
                // Standby: just leave the setup. LIVE: closing is ENDING — run
                // the full end flow so the recording is published as the VOD
                // (and any download saved) instead of being abandoned to the
                // crash watchdog. Without this, closing via ✕ while "replace
                // the stream with a video" was on left the post with no VOD.
                if (streamState === 'standby') {
                  if (window.confirm('Close the stream studio? Your setup will be lost — the session stays open and you can come back to it.')) onClose();
                  return;
                }
                if (!window.confirm('Close the stream studio? You are LIVE — this ends your broadcast and publishes the recording.')) return;
                await finishStream();
              }}
            >
              Close
            </button>
          )}
        </div>
      </header>

      {/* Free-stream time cap countdown — a dismissible popup shown in BOTH the
          desktop and mobile studio, since the cap applies to whoever is live. */}
      {timeWarning && (
        <div className="hh-studio__timecap" role="alertdialog" aria-label="Streaming time limit">
          <div className="hh-studio__timecap-card">
            <span className="hh-studio__timecap-icon" aria-hidden="true">⏳</span>
            <p className="hh-studio__timecap-text">{timeWarning}</p>
            {!isPremium && (streamState === 'live' || streamState === 'paused') && (
              <BuyStreamTimeButton labels={shopLabels} onBought={() => void streamExtra.refresh()} className="hh-btn hh-btn--primary hh-btn--small hh-studio__timecap-buy" />
            )}
            <button className="hh-studio__timecap-close" onClick={() => setTimeWarning('')} aria-label="Dismiss">✕</button>
          </div>
        </div>
      )}
      {/* Points shop read-aloud messages as they arrive (spoken with the boosts' voice). */}
      <ReadAloudAlerts events={readAlouds} labels={shopLabels} className="hh-studio__readaloud" />

      {isMobile ? (
        <div className={`hh-studio__body hh-studio__body--mobile${mobileSheet ? ' hh-studio__body--sheet' : ''}${mobileSheet === 'chat' ? ' hh-studio__body--chatsheet' : ''}`}>
          {previewFrameEl}

          {mediaError && (
            <div className="hh-studio__permask" role="dialog" aria-label="Permissions needed">
              <div className="hh-studio__permask-card">
                <h3>Camera &amp; microphone needed</h3>
                <p>
                  Streaming from a phone needs both. {mediaError}
                </p>
                <p className="hh-studio__permask-hint">
                  If you dismissed the prompt, allow access for this site in your
                  browser&rsquo;s address-bar permissions, then try again.
                </p>
                <button className="hh-btn hh-btn--primary" onClick={() => { void goFullscreen(); void requestDevices(); }}>
                  Allow access
                </button>
              </div>
            </div>
          )}

          {/* Optional pre-flight: only while in standby (before going live), a
              compact at-a-glance check of the three things a stream needs —
              camera, mic (live level meter, so you SEE your voice register),
              and connection. Everything here also exists elsewhere (preview,
              Audio sheet, header pill); this just gathers it so a new streamer
              isn't hunting right before they hit Start. */}
          {streamState === 'standby' && (
            <div className="hh-studio__preflight" role="status" aria-label="Go-live readiness check">
              <span className="hh-studio__preflight-title">Ready to go live?</span>
              <div className={`hh-studio__preflight-row${camOn ? ' is-ok' : ' is-bad'}`}>
                <span className="hh-studio__preflight-key">📷 Camera</span>
                <span className="hh-studio__preflight-val">{camOn ? 'On' : 'Off — tap the preview'}</span>
              </div>
              <div className={`hh-studio__preflight-row${micOn ? ' is-ok' : ' is-bad'}`}>
                <span className="hh-studio__preflight-key">🎤 Mic</span>
                {micOn
                  ? <span className="hh-studio__preflight-hmeter"><i ref={preflightMeterRef} /></span>
                  : <span className="hh-studio__preflight-val">Off — open Audio</span>}
              </div>
              <div className={`hh-studio__preflight-row${connBad ? ' is-bad' : connQuality !== ConnectionQuality.Unknown ? ' is-ok' : ''}`}>
                <span className="hh-studio__preflight-key">📶 Connection</span>
                <span className="hh-studio__preflight-val">{connQuality === ConnectionQuality.Unknown ? 'Checking…' : connBadge.label}</span>
              </div>
              <span className="hh-studio__preflight-hint">Say a few words — the mic bar should move. Then tap <b>Start</b>.</span>
            </div>
          )}

          {/* Camera controls on the LEFT, session controls on the RIGHT, so
              the thumb framing the shot isn't the one that can end the
              broadcast. */}
          <div className="hh-studio__rail hh-studio__rail--left">
            <button
              className="hh-studio__rbtn"
              onClick={() => applyZoom(stepZoom(zoomRange, camZoomRef.current, 1))}
              disabled={!camOn || camZoomLevel >= zoomRange.max - 0.05}
              title="Zoom in"
            >
              <IconZoomIn />
              <span className="hh-studio__rbtn-label">{formatZoom(camZoomLevel)}</span>
            </button>
            <button
              className="hh-studio__rbtn"
              onClick={() => applyZoom(stepZoom(zoomRange, camZoomRef.current, -1))}
              disabled={!camOn || camZoomLevel <= zoomRange.min + 0.05}
              title="Zoom out"
            >
              <IconZoomOut />
              <span className="hh-studio__rbtn-label">Out</span>
            </button>
            <button
              className="hh-studio__rbtn"
              onClick={() => { void goFullscreen(); void switchCamera(); }}
              disabled={!camOn}
              title={camFacing === 'user' ? 'Switch to the back camera' : 'Switch to the front camera'}
            >
              <IconFlipCamera />
              <span className="hh-studio__rbtn-label">Flip</span>
            </button>
            {/* The stream's shape, upright (9:16) or sideways (16:9), in one
                tap. Only before going live: the shape is fixed once on air. */}
            {streamState === 'standby' && (
              <button
                className="hh-studio__rbtn"
                onClick={() => { setMobileSheet(null); void rotateStudio(); }}
                title={portrait ? 'Stream sideways (wide picture)' : 'Stream upright (tall picture)'}
              >
                <IconRotate />
                <span className="hh-studio__rbtn-label">Rotate</span>
              </button>
            )}
            {/* The lens, Mirror and the stream's shape share one popup. */}
            <button
              className={`hh-studio__rbtn${mobileSheet === 'view' ? ' hh-studio__rbtn--on' : ''}`}
              onClick={() => { void refreshAudioInputs(); setMobileSheet((v) => (v === 'view' ? null : 'view')); }}
              title="Pick a camera, mirror it, stream upright or sideways"
            >
              <IconLens />
              <span className="hh-studio__rbtn-label">Camera</span>
            </button>
            {/* Connection bars: stream health and the quality settings. */}
            <StreamHealthRailButton
              badge={connBadge}
              known={connQuality !== ConnectionQuality.Unknown}
              state={health}
              active={mobileSheet === 'settings'}
              onClick={() => setMobileSheet((v) => (v === 'settings' ? null : 'settings'))}
            />
            {shareUrl && (
              <button
                className={`hh-studio__rbtn${mobileSheet === 'share' ? ' hh-studio__rbtn--on' : ''}`}
                onClick={() => setMobileSheet((v) => (v === 'share' ? null : 'share'))}
                title="Share this stream"
              >
                <IconShare />
                <span className="hh-studio__rbtn-label">Share</span>
              </button>
            )}
          </div>

          <div className="hh-studio__rail hh-studio__rail--right">
            <button
              className={`hh-studio__rbtn${mobileSheet === 'mic' ? ' hh-studio__rbtn--on' : ''}`}
              onClick={() => {
                void refreshAudioInputs();
                setMobileSheet((v) => (v === 'mic' ? null : 'mic'));
              }}
              title="Choose which microphone to use"
            >
              <IconAudio />
              <span className="hh-studio__rbtn-label">Audio</span>
            </button>
            <button
              className={`hh-studio__rbtn${mobileSheet === 'chat' ? ' hh-studio__rbtn--on' : ''}`}
              onClick={() => setMobileSheet((v) => (v === 'chat' ? null : 'chat'))}
              title="Chat"
            >
              <IconChat />
              {chatUnread > 0 && (
                <span className="hh-studio__rbtn-badge" aria-label={`${chatUnread} unread messages`}>
                  {chatUnread > 9 ? '9+' : chatUnread}
                </span>
              )}
              <span className="hh-studio__rbtn-label">Chat</span>
            </button>
            {/* Polls, the overlays, raids and the live battle (StudioLivePanel). */}
            <button
              className={`hh-studio__rbtn${mobileSheet === 'live' || battleOpen ? ' hh-studio__rbtn--on' : ''}${battle.onAir ? ' hh-studio__rbtn--live' : ''}`}
              onClick={() => setMobileSheet((v) => (v === 'live' ? null : 'live'))}
              title="Polls, overlays, raids and battles"
            >
              <IconLive />
              <span className="hh-studio__rbtn-label">Polls</span>
            </button>
            {/* Unlisted streams are never announced — no post to write. */}
            {!isUnlisted && (
              <button
                className={`hh-studio__rbtn${mobileSheet === 'post' ? ' hh-studio__rbtn--on' : ''}`}
                onClick={() => setMobileSheet((v) => (v === 'post' ? null : 'post'))}
                title={postLocked ? 'Stream post (locked once live)' : 'Stream post'}
              >
                <IconPost />
                {streamState === 'standby' && <span className="hh-studio__rbtn-dot" aria-hidden="true" />}
                <span className="hh-studio__rbtn-label">Post</span>
              </button>
            )}
            {(raisedHands.size > 0 || guestIdentity) && (
              <button
                className={`hh-studio__rbtn${mobileSheet === 'guests' ? ' hh-studio__rbtn--on' : ''}`}
                onClick={() => setMobileSheet((v) => (v === 'guests' ? null : 'guests'))}
                title="Requests to join"
              >
                <IconGuest />
                {raisedHands.size > 0 && (
                  <span className="hh-studio__rbtn-badge" aria-label={`${raisedHands.size} waiting to join`}>
                    {raisedHands.size > 9 ? '9+' : raisedHands.size}
                  </span>
                )}
                <span className="hh-studio__rbtn-label">Guests</span>
              </button>
            )}
            {isPremium && (
              <button
                className={`hh-studio__rbtn${restreamOpen ? ' hh-studio__rbtn--on' : ''}${restream.isStreaming ? ' hh-studio__rbtn--live' : ''}`}
                onClick={() => setRestreamOpen((v) => !v)}
                title="Restream to YouTube, Twitch or another platform, or bring in OBS (Pro)"
              >
                <IconBroadcast />
                <span className="hh-studio__rbtn-label">Restream</span>
              </button>
            )}
            {streamState === 'standby' && (
              <button
                className="hh-studio__rbtn hh-studio__rbtn--go"
                onClick={() => { void goFullscreen(); void savePost(); setStreamState('live'); }}
                title="Cut the program and audio over to your viewers"
              >
                <IconPlay className="hh-studio__rbtn-go-icon" />
                <span className="hh-studio__rbtn-label">Start</span>
              </button>
            )}
            {streamState === 'live' && (
              <button className="hh-studio__rbtn hh-studio__rbtn--live" onClick={() => setStreamState('paused')} title="Pause the stream">
                <IconPause className="hh-studio__rbtn-live-icon" />
                <span className="hh-studio__rbtn-label">Pause</span>
              </button>
            )}
            {streamState === 'paused' && (
              <button className="hh-studio__rbtn hh-studio__rbtn--go" onClick={() => setStreamState('live')} title="Back to the program">
                <IconPlay className="hh-studio__rbtn-go-icon" />
                <span className="hh-studio__rbtn-label">Resume</span>
              </button>
            )}
            {streamState !== 'standby' && (
              <button className="hh-studio__rbtn hh-studio__rbtn--end" disabled={savingVod} onClick={() => void endStream()} title="End the stream">
                <IconStop className="hh-studio__rbtn-stop-icon" />
                <span className="hh-studio__rbtn-label">{savingVod ? 'Saving' : 'End'}</span>
              </button>
            )}
          </div>


          {mobileSheet && (
            <MobileSheet
              title={mobileSheet === 'chat' ? 'Chat'
                : mobileSheet === 'post' ? 'Stream post'
                : mobileSheet === 'lens' ? 'Camera'
                : mobileSheet === 'share' ? 'Share this stream'
                : mobileSheet === 'guests' ? 'Requests to join'
                : mobileSheet === 'settings' ? 'Quality and settings'
                : mobileSheet === 'view' ? 'Camera'
                : mobileSheet === 'live' ? 'Polls and overlays' : 'Microphone'}
              onClose={() => setMobileSheet(null)}
              height={sheetH[mobileSheet]}
              onHeightChange={(h) => setSheetH((prev) => ({ ...prev, [mobileSheet]: h }))}
              /* Chat stays translucent so the host can watch the preview through it. */
              transparent={mobileSheet === 'chat'}
            >
              {mobileSheet === 'chat' && <ChatPanel readOnly readOnlyNotice="" />}
              {mobileSheet === 'post' && renderPostEditor(false)}
              {mobileSheet === 'settings' && renderSettings()}
              {mobileSheet === 'live' && (
                <StudioLivePanel
                  roomName={roomName}
                  battle={liveBattle}
                  shopLabels={shopLabels}
                  overlays={<StudioOverlaysPanel api={overlays} streamState={streamState} onClose={() => setMobileSheet(null)} embedded />}
                />
              )}
              {mobileSheet === 'view' && renderViewSheet()}
              {mobileSheet === 'guests' && (
                <div className="hh-guests">
                  {collabError && <p className="hh-guests__error">{collabError}</p>}

                  {guestIdentity && (
                    <div className="hh-guests__row hh-guests__row--live">
                      <span className="hh-guests__name">@{guestIdentity}</span>
                      <span className="hh-guests__tag">On air</span>
                      <button
                        className="hh-guests__btn hh-guests__btn--danger"
                        disabled={modPending.has(guestIdentity)}
                        onClick={() => void removeGuest(guestIdentity)}
                      >
                        Remove
                      </button>
                    </div>
                  )}

                  {[...raisedHands.keys()].map((identity) => (
                    <div className="hh-guests__row" key={identity}>
                      <span className="hh-guests__name">@{identity}</span>
                      <button
                        className="hh-guests__btn hh-guests__btn--primary"
                        /* One guest at a time — server-enforced, but a disabled
                           button explains it better than a 409 would. `accepting`
                           covers the promote-in-flight window before guestIdentity
                           lands, so a second hand can't be promoted in parallel. */
                        disabled={!!guestIdentity || accepting || modPending.has(identity)}
                        title={guestIdentity ? 'Remove the current guest first' : 'Bring them on'}
                        onClick={() => void acceptGuest(identity)}
                      >
                        Bring on
                      </button>
                      <button className="hh-guests__btn" onClick={() => declineGuest(identity)}>
                        Decline
                      </button>
                    </div>
                  ))}

                  {raisedHands.size === 0 && !guestIdentity && (
                    <p className="hh-guests__empty">Nobody is asking to join right now.</p>
                  )}
                </div>
              )}
              {mobileSheet === 'share' && (
                <div className="hh-studio__share-sheet">
                  <p className="hh-studio__share-hint">Anyone with this link can watch:</p>
                  {/* Shown as text, not a copy-code field: the host is mid-stream
                      and shouldn't be nudged into leaving the tab to paste it. */}
                  <p className="hh-studio__share-url">
                    {(() => {
                      const url = shareUrl ?? '';
                      const cut = url.lastIndexOf('/');
                      if (cut < 0) return url;
                      return (
                        <>
                          {url.slice(0, cut + 1)}
                          <strong>{url.slice(cut + 1)}</strong>
                        </>
                      );
                    })()}
                  </p>
                  <p className="hh-studio__share-warn">
                    ⚠️ Share it <strong>after</strong> your stream, or from another device.
                    Switching apps puts this tab in the background, which can stall or end
                    your broadcast.
                  </p>
                </div>
              )}
              {mobileSheet === 'lens' && (
                <div className="hh-studio__devices">
                  <button
                    className={`hh-studio__device${!camDeviceId ? ' hh-studio__device--on' : ''}`}
                    onClick={() => void selectCamera('')}
                  >
                    Automatic ({camFacing === 'user' ? 'front' : 'back'})
                  </button>
                  {videoInputs
                    .filter((d) => !d.label || lensMatchesFacing(d.label, camFacing))
                    .map((d, i) => (
                    <button
                      key={d.deviceId}
                      className={`hh-studio__device${camDeviceId === d.deviceId ? ' hh-studio__device--on' : ''}`}
                      onClick={() => void selectCamera(d.deviceId)}
                    >
                      {d.label || `Camera ${i + 1}`}
                      {lensWidthRank(d.label || '') === 0 && (
                        <span className="hh-studio__device-tag">widest</span>
                      )}
                    </button>
                  ))}
                  {videoInputs.filter((d) => !d.label || lensMatchesFacing(d.label, camFacing)).length === 0 && (
                    <p className="hh-studio__device-hint">
                      No cameras listed yet — grant camera access so the browser will name them.
                    </p>
                  )}
                  <button className="hh-studio__device" onClick={rotateCamera}>
                    Rotate this camera
                    <span className="hh-studio__device-tag">{effTurns * 90}°</span>
                  </button>
                  {camRot[rotKeyRef.current] !== undefined && (
                    <button className="hh-studio__device" onClick={resetCameraRotation}>
                      Reset rotation to automatic
                    </button>
                  )}
                  {lensError && <p className="hh-studio__device-error">{lensError}</p>}
                  <p className="hh-studio__device-hint">{camDiag}</p>
                  <p className="hh-studio__device-hint">
                    Wide and telephoto lenses are separate cameras on most phones. Zoom stays
                    within one lens, so pick the lens here.
                  </p>
                </div>
              )}
              {mobileSheet === 'mic' && (
                <div className="hh-studio__mic-sheet">
                  <div className="hh-studio__devices hh-studio__devices--compact">
                    <button
                      className={`hh-studio__device${!micDeviceId ? ' hh-studio__device--on' : ''}`}
                      onClick={() => void selectMic('')}
                    >
                      System default
                    </button>
                    {audioInputs
                      .filter((d) => !HIDDEN_AUDIO_INPUT.test(d.label))
                      .map((d, i) => (
                        <button
                          key={d.deviceId}
                          className={`hh-studio__device${micDeviceId === d.deviceId ? ' hh-studio__device--on' : ''}`}
                          onClick={() => void selectMic(d.deviceId)}
                        >
                          {micLabel(d.label, i)}
                        </button>
                      ))}
                    {audioInputs.filter((d) => !HIDDEN_AUDIO_INPUT.test(d.label)).length === 0 && (
                      <p className="hh-studio__device-hint">
                        No microphones listed yet — turn the mic on once so the browser will name them.
                      </p>
                    )}
                  </div>
                  {/* The desktop mixer's own fader: level meter, gain slider and
                      mute, so mobile shows the same thing rather than a
                      lookalike that could drift from it. */}
                  <div className="hh-studio__mic-fader">
                    {renderFader('mic', '🎤', 'Mic', micOn, micMuted, micGain,
                      () => setMicMuted((v) => !v), (g) => setMicGain(g),
                      micMuted ? 'mute' : `${Math.round(micGain * 100)}`,
                      micMuted ? 'Unmute mic' : 'Mute mic')}
                    {/* A guest is a full participant in the mix, so they need
                        their own fader here — a host who can't ride or cut a
                        guest's level has no answer to a bad mic on air. */}
                    {shares.filter((sh) => sh.id === GUEST_SOURCE_ID && sh.hasAudio).map((sh) => (
                      renderFader(sh.id, '👤', sh.label, true, sh.muted, sh.gain,
                        () => toggleShareMute(sh.id), (g) => setShareGain(sh.id, g),
                        sh.muted ? 'mute' : `${Math.round(sh.gain * 100)}`,
                        sh.muted ? `Unmute ${sh.label}` : `Mute ${sh.label}`)
                    ))}
                  </div>
                </div>
              )}
            </MobileSheet>
          )}

          {restreamOpen && (
            <div className="hh-studio__rs-overlay" onClick={() => setRestreamOpen(false)}>
              <div className="hh-studio__rs-modal" onClick={(e) => e.stopPropagation()}>
                {restream.isStreaming && restream.platform ? (
                  <StopStreamingPanel
                    platform={restream.platform}
                    viewerUrl=""
                    isLoading={restream.isLoading}
                    error={restream.error}
                    onStop={() => void restream.stopStream()}
                    onClose={() => setRestreamOpen(false)}
                  />
                ) : (
                  <StreamingPanel
                    videoEnabled
                    isLoading={restream.isLoading}
                    error={restream.error}
                    onStart={(platform, streamKey, bgUrl) => void restream.startStream(platform, streamKey, bgUrl, true)}
                    onClose={() => setRestreamOpen(false)}
                  />
                )}
                <div className="hh-studio__rs-obs">
                  <p>Show this stream <b>inside OBS</b>: add a <b>Browser Source</b> and paste this URL (tick <em>Allow transparency</em>).</p>
                  <div className="hh-studio__obs-url">
                    <input
                      readOnly
                      value={obsSourceUrl || (obsUrlErr ? 'Could not prepare the URL — close and reopen to retry.' : 'Preparing OBS URL…')}
                      onFocus={(e) => { if (obsSourceUrl) e.currentTarget.select(); }}
                    />
                    <button
                      className="hh-btn hh-btn--primary hh-btn--small"
                      disabled={!obsSourceUrl}
                      onClick={() => { if (obsSourceUrl) void navigator.clipboard?.writeText(obsSourceUrl); }}
                    >
                      Copy
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      ) : (
      <div className="hh-studio__body">
        {/* Left rail */}
        {leftCollapsed ? (
          <button className="hh-studio__reopen" onClick={() => setLeftCollapsed(false)} title="Show scenes & sources">🎬 ▸</button>
        ) : (
          <aside className="hh-studio__scenes" style={{ width: leftW }}>
            {warnInRail && throttleWarning}
            <div className="hh-studio__panel-head">
              <span>Scenes</span>
              <button className="hh-studio__collapse" onClick={() => setLeftCollapsed(true)} title="Collapse">‹</button>
            </div>
            {SCENES.map((s) => {
              const gate = sceneDisabled(s.id);
              return (
                <button key={s.id} className={`hh-studio__scene${scene === s.id ? ' hh-studio__scene--active' : ''}`}
                  onClick={() => setScene(s.id)} disabled={gate.disabled} title={gate.reason ?? s.hint}>
                  <span className={`hh-studio__scene-icon hh-studio__scene-icon--${s.id}`} aria-hidden="true"><i /><i /></span>
                  {s.label}
                </button>
              );
            })}

            <div className="hh-studio__rail-label hh-studio__rail-label--media">Sources</div>
            {shares.map((s) => (
              <button key={s.id} className={`hh-studio__scene hh-studio__scene--media${source === `share:${s.id}` ? ' hh-studio__scene--active' : ''}`}
                onClick={() => { setSource(`share:${s.id}`); setScene((p) => (p === 'cam' ? 'fullscreen' : p)); }} title={`${s.label} — click to make it the active source`}>
                <span className="hh-studio__scene-icon hh-studio__scene-icon--screen" aria-hidden="true"><i /><i /></span>
                <span className="hh-studio__media-name">{s.label}{s.hasAudio ? ' 🔊' : ''}</span>
                <span className="hh-studio__media-icon" role="button" aria-label={`Rename ${s.label}`} title="Rename" onClick={(e) => { e.stopPropagation(); renameShare(s.id); }}>✎</span>
                <span className="hh-studio__media-remove" role="button" aria-label={`Stop ${s.label}`} title="Stop this share" onClick={(e) => { e.stopPropagation(); removeShare(s.id); }}>×</span>
              </button>
            ))}
            {mediaItems.map((m) => (
              <button key={m.id} className={`hh-studio__scene hh-studio__scene--media${source === `media:${m.id}` ? ' hh-studio__scene--active' : ''}`}
                onClick={() => { setSource(`media:${m.id}`); setScene((p) => (p === 'cam' ? 'fullscreen' : p)); }} title={m.name}>
                {m.kind === 'video' ? <video className="hh-studio__media-thumb" src={m.url} muted preload="metadata" /> : <img className="hh-studio__media-thumb" src={m.url} alt="" />}
                <span className="hh-studio__media-name">{m.name}</span>
                <span className="hh-studio__media-remove" role="button" aria-label={`Remove ${m.name}`} title="Remove" onClick={(e) => { e.stopPropagation(); removeMedia(m.id); }}>×</span>
              </button>
            ))}

            {/* Inputs: the camera and mic, listed while they are on, so the rail
                shows everything that is live (a restored setup brings them back
                without the host touching "Add source"). Deliberately NOT styled
                or behaving like the scene / source buttons above: they switch
                nothing. Mic: clicking mutes/unmutes. × turns either off, the same
                as the Add source menu. */}
            {(camOn || micOn) && (
              <div className="hh-studio__inputs">
                <div className="hh-studio__rail-label hh-studio__rail-label--media">Inputs</div>
                {camOn && (
                  <div className="hh-studio__input" title="Camera">
                    <video className="hh-studio__media-thumb" muted autoPlay playsInline aria-hidden="true"
                      ref={(v) => { if (v && camStreamRef.current && v.srcObject !== camStreamRef.current) v.srcObject = camStreamRef.current; }} />
                    <span className="hh-studio__input-name">Camera</span>
                    <button type="button" className="hh-studio__input-off" aria-label="Turn the camera off" title="Turn the camera off" onClick={() => stopCam()}>×</button>
                  </div>
                )}
                {micOn && (
                  <div className={`hh-studio__input${micMuted ? ' is-muted' : ''}`}>
                    <button type="button" className="hh-studio__input-main" onClick={() => setMicMuted((v) => !v)}
                      title={micMuted ? 'Microphone is muted — click to unmute' : 'Click to mute the microphone'}>
                      <span className="hh-studio__source-glyph" aria-hidden="true">🎤</span>
                      <span className="hh-studio__input-name">{micMuted ? 'Microphone (muted)' : 'Microphone'}</span>
                    </button>
                    <button type="button" className="hh-studio__input-off" aria-label="Turn the microphone off" title="Turn the microphone off" onClick={() => stopMic()}>×</button>
                  </div>
                )}
              </div>
            )}

            {/* Camera look — only useful once there's a camera, and only the
                PiP scenes actually show the mask. Everything here persists. */}
            {camOn && (
              <div className="hh-studio__cam-look">
                <button
                  type="button"
                  className="hh-studio__cam-toggle"
                  onClick={() => setCamLookOpen((v) => !v)}
                  aria-expanded={camLookOpen}
                  title={camLookOpen ? 'Hide camera settings' : 'Show camera settings'}
                >
                  <span>Camera mask</span>
                  <span className="hh-studio__cam-caret" aria-hidden="true">{camLookOpen ? '▾' : '▸'}</span>
                </button>
                {camLookOpen && (<>
                <div className="hh-studio__cam-shapes">
                  {([
                    ['rect', '▭', 'Rectangle'],
                    ['square', '◻', 'Square — set corners to 50% for a circle'],
                  ] as const).map(([id, icon, label]) => (
                    <button
                      key={id}
                      className={`hh-studio__cam-shape${camShape === id ? ' is-active' : ''}`}
                      onClick={() => setCamShape(id)}
                      title={label}
                    >
                      <span aria-hidden="true">{icon}</span>
                    </button>
                  ))}
                </div>
                <label className="hh-studio__cam-slider">
                  <span>Corners {Math.round(camRadius)}%{camShape === 'square' && camRadius >= 50 ? ' (circle)' : ''}</span>
                  <input type="range" min={0} max={50} step={1} value={camRadius}
                    onChange={(e) => setCamRadius(Number(e.target.value))} />
                </label>
                <label className="hh-studio__cam-slider">
                  <span>Size {Math.round(pipSize * 100)}%</span>
                  <input type="range" min={0.08} max={1} step={0.01} value={pipSize}
                    onChange={(e) => setPipSize(Number(e.target.value))} />
                </label>
                <label className="hh-studio__cam-slider">
                  <span>Zoom {camZoom.toFixed(1)}×</span>
                  <input type="range" min={1} max={3} step={0.1} value={camZoom}
                    onChange={(e) => setCamZoom(Number(e.target.value))} />
                </label>
                <label className="hh-studio__cam-slider">
                  <span>Move ↔ {Math.round(camPanX * 100)}</span>
                  <input type="range" min={-1} max={1} step={0.02} value={camPanX}
                    onChange={(e) => setCamPanX(Number(e.target.value))} />
                </label>
                <label className="hh-studio__cam-slider">
                  <span>Move ↕ {Math.round(camPanY * 100)}</span>
                  <input type="range" min={-1} max={1} step={0.02} value={camPanY}
                    onChange={(e) => setCamPanY(Number(e.target.value))} />
                </label>
                <p className="hh-studio__cam-hint">Drag the camera in the preview to reposition it (nine spots, incl. centred) or drag its corner to resize. Move ↔/↕ shifts the image <em>inside</em> the mask.</p>
                </>)}
              </div>
            )}

            <button className="hh-studio__scene hh-studio__scene--add" onClick={() => setAddMenuOpen(true)} title="Add a camera, share, media, or audio source">
              <span className="hh-studio__icon hh-studio__add-plus" aria-hidden="true">＋</span>Add source
            </button>
            <input ref={mediaInputRef} type="file" accept="image/*,video/*" multiple style={{ display: 'none' }}
              onChange={(e) => { void addMediaFiles(e.target.files); e.target.value = ''; }} />
            <input ref={soundInputRef} type="file" accept="audio/*" multiple style={{ display: 'none' }}
              onChange={(e) => { addSoundFiles(e.target.files); e.target.value = ''; }} />
            {mediaError && <span className="hh-studio__error">{mediaError}</span>}
          </aside>
        )}

        {!leftCollapsed && (
          <div className="hh-studio__resizer" onPointerDown={(e) => { e.preventDefault(); panelDragRef.current = { kind: 'left', start: e.clientX, startVal: leftW }; }} title="Drag to resize" />
        )}

        {/* Center */}
        <div className="hh-studio__center">
          {previewFrameEl}

          {/* Mixer */}
          <div className={`hh-studio__mixer${mixerCollapsed ? ' hh-studio__mixer--collapsed' : ''}`}>
            {!mixerCollapsed && (
              <div className="hh-studio__mixer-resizer"
                onPointerDown={(e) => { e.preventDefault(); panelDragRef.current = { kind: 'mixer', start: e.clientY, startVal: faderH }; }} title="Drag to resize" />
            )}
            <div className="hh-studio__panel-head">
              <span>Audio mixer</span>
              <button className="hh-studio__collapse" onClick={() => setMixerCollapsed((v) => !v)} title={mixerCollapsed ? 'Expand' : 'Collapse'}>{mixerCollapsed ? '▴' : '▾'}</button>
            </div>
            {!mixerCollapsed && (
              <>
                <div className="hh-studio__mixer-strip">
                  {micOn && renderFader('mic', '🎤', 'Mic', true, micMuted, micGain,
                    () => setMicMuted((v) => !v), (g) => setMicGain(g), micMuted ? 'mute' : `${Math.round(micGain * 100)}`,
                    micMuted ? 'Unmute mic' : 'Mute mic')}
                  {shares.filter((s) => s.hasAudio).map((s) => renderFader(s.id, '🔊', s.label, true, s.muted, s.gain,
                    () => toggleShareMute(s.id), (g) => setShareGain(s.id, g), s.muted ? 'mute' : `${Math.round(s.gain * 100)}`,
                    s.muted ? 'Unmute this share' : 'Mute this share', s.label))}
                  {sounds.map((s) => renderFader(s.id, '🎵', s.label, true, s.muted, s.gain,
                    () => toggleSoundMute(s.id), (g) => setSoundGain(s.id, g), s.muted ? 'mute' : `${Math.round(s.gain * 100)}`,
                    s.muted ? 'Unmute' : 'Mute', s.label, () => removeSound(s.id),
                    <>
                      <button className={`hh-studio__clip-btn${s.playing ? ' hh-studio__clip-btn--on' : ''}`}
                        onClick={() => toggleSoundPlay(s.id)} title={s.playing ? 'Stop' : 'Play'}>{s.playing ? '⏹' : '▶'}</button>
                      <button className={`hh-studio__clip-btn${s.loop ? ' hh-studio__clip-btn--on' : ''}`}
                        onClick={() => toggleSoundLoop(s.id)} title={s.loop ? 'Loop on' : 'Loop off'}>🔁</button>
                    </>))}
                  {hasVideoMedia && renderFader('media', '🎬', 'Media', mediaFaderActive, mediaMuted || !mediaFaderActive, mediaGain,
                    () => setMediaMuted((v) => !v), (g) => setMediaGain(g),
                    !mediaFaderActive ? '—' : mediaMuted ? 'mute' : `${Math.round(mediaGain * 100)}`,
                    mediaFaderActive ? (mediaMuted ? 'Unmute media' : 'Mute media') : 'Active when the video source plays')}
                  {auxDeviceId && renderFader('aux', '🎚️', 'Aux', true, auxMuted, auxGain,
                    () => setAuxMuted((v) => !v), (g) => setAuxGain(g), auxMuted ? 'mute' : `${Math.round(auxGain * 100)}`,
                    auxMuted ? 'Unmute aux' : 'Mute aux', 'Aux / desktop audio', () => void selectAuxDevice(''))}
                  {!hasAnyChannel && <div className="hh-studio__mixer-empty">No audio yet. Add a mic, a shared tab or a sound with Add source.</div>}
                </div>
                {shareOn && !shareHasAudio && (
                  <p className="hh-studio__mixer-hint">Shares only carry audio from a <strong>browser tab</strong> shared with <strong>“share tab audio”</strong> ticked.</p>
                )}
              </>
            )}
          </div>
        </div>

        {!chatCollapsed && (
          <div className="hh-studio__resizer" onPointerDown={(e) => { e.preventDefault(); panelDragRef.current = { kind: 'chat', start: e.clientX, startVal: chatW }; }} title="Drag to resize" />
        )}

        {/* Right rail: the panel, and a vertical strip of tabs along the edge.
            Pinned, the panel sits beside the preview; unpinned (going live
            unpins it) it slides away and slides back in while the pointer is
            over the strip or the panel. */}
        <div
          className={`hh-studio__side${chatCollapsed ? ' hh-studio__side--floating' : ''}${chatCollapsed && railPeek ? ' hh-studio__side--peek' : ''}`}
          onMouseEnter={() => peekRail(true)}
          onMouseLeave={() => peekRail(false)}
          onFocus={() => peekRail(true)}
          onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) peekRail(false); }}
        >
          <aside className="hh-studio__chat" style={{ width: chatW }} aria-hidden={chatCollapsed && !railPeek ? true : undefined}>
            <div className="hh-studio__side-head">
              <span>{RAIL_TABS.find((t) => t.id === rightTab)?.label}</span>
              <button
                type="button"
                className={`hh-studio__side-pin${chatCollapsed ? '' : ' hh-studio__side-pin--on'}`}
                onClick={() => { setChatCollapsed((v) => !v); setRailPeek(false); }}
                aria-pressed={!chatCollapsed}
                title={chatCollapsed ? 'Pin the panel open' : 'Unpin: the panel slides away and opens when you point at the tabs'}
                aria-label={chatCollapsed ? 'Pin the panel open' : 'Unpin the panel'}
              >📌</button>
            </div>
            <div className="hh-studio__tab-body">
              {rightTab === 'chat' ? <ChatPanel /> : rightTab === 'settings' ? renderSettings()
                : rightTab === 'live' ? <StudioLivePanel roomName={roomName} battle={liveBattle} shopLabels={shopLabels} />
                : rightTab === 'health' ? <div className="hh-post hh-settings hh-studio__health"><StreamHealthDetails state={health} /></div>
                : rightTab === 'overlays' ? (
                  <StudioOverlaysPanel embedded api={overlays} streamState={streamState} onClose={() => setRightTab('chat')} />
                ) : rightTab === 'boosts' ? (
                  <BoostSettingsPanel
                    embedded
                    roomName={roomName}
                    currentConfig={boostConfigForPanel}
                    shopLabels={shopLabels}
                    onClose={() => setRightTab('chat')}
                    onSaved={() => { /* the room metadata update re-renders the goal and the tab */ }}
                  />
                ) : renderPostEditor(false)}
            </div>
            <div className="hh-studio__transport">
              {streamState === 'standby' && <button className="hh-studio__go-btn" onClick={() => { void savePost(); setStreamState('live'); }} title="Cut the program and audio over to your viewers"><span className="hh-studio__icon" aria-hidden="true">🔴</span>Start stream</button>}
              {streamState === 'live' && <button className="hh-studio__pause-btn" onClick={() => setStreamState('paused')} title="Viewers get a “We'll be right back” screen and silence"><span className="hh-studio__icon" aria-hidden="true">❚❚</span>Pause stream</button>}
              {streamState === 'paused' && <button className="hh-studio__go-btn" onClick={() => setStreamState('live')} title="Back to the program"><span className="hh-studio__icon" aria-hidden="true">▶</span>Resume stream</button>}
              {streamState !== 'standby' && (
                <button
                  className="hh-studio__end-btn"
                  disabled={savingVod}
                  onClick={() => void endStream()}
                >
                  {savingVod ? <><span className="hh-studio__icon" aria-hidden="true">💾</span>Saving video…</> : <><span className="hh-studio__icon" aria-hidden="true">■</span>End stream</>}
                </button>
              )}
            </div>
          </aside>
          <nav className="hh-studio__vtabs" aria-label="Studio panels">
            {RAIL_TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                className={`hh-studio__vtab hh-studio__vtab--${t.id}${rightTab === t.id ? ' hh-studio__vtab--active' : ''}`}
                onClick={() => { hoverTab(null); setRightTab(t.id); if (chatCollapsed) setRailPeek(true); }}
                onMouseEnter={chatCollapsed ? () => hoverTab(t.id) : undefined}
                onMouseLeave={chatCollapsed ? () => hoverTab(null) : undefined}
                title={t.id === 'boosts' && boostsOff ? 'Boosts are off' : t.title}
                aria-pressed={rightTab === t.id}
              >
                <span className="hh-studio__vtab-icon" aria-hidden="true">{t.icon}</span>
                <span className="hh-studio__vtab-label">{t.id === 'boosts' && boostsOff ? `${t.label} off` : t.label}</span>
                {t.id === 'post' && postLocked && <span className="hh-studio__vtab-lock" aria-hidden="true">🔒</span>}
                {/* Unsent: the announcement goes out at Start, the last chance
                    to check the title, community and payout. */}
                {t.id === 'post' && streamState === 'standby' && <span className="hh-studio__rbtn-dot" aria-hidden="true" />}
                {/* A weak upload: worth a look at the numbers. */}
                {t.id === 'health' && health.assessment && health.assessment.verdict !== 'good' && <span className="hh-studio__rbtn-dot" aria-hidden="true" />}
              </button>
            ))}
          </nav>
        </div>
      </div>
      )}

      {/* Overlays are direct children of .hh-studio (position: relative) so
          they cover the whole studio, escape the rail's overflow clipping,
          and still inherit the studio's theme vars. */}
      {/* Non-Chromium heads-up. Tab picking and tab/system audio capture are
          Chromium-only, so a Firefox/Safari host would otherwise discover
          mid-stream that their share is silent. Shown once, then remembered. */}
      {showBrowserWarn && (
        <div className="hh-studio__modal-overlay">
          <div className="hh-studio__browser-warn">
            <div className="hh-studio__modal-head"><span>⚠️ Browser compatibility</span></div>
            {isMobile ? (
              /* The desktop copy is about tab sharing and system audio, none of
                 which exists on a phone. What actually bites mobile Firefox is
                 the camera. */
              <>
                <p>
                  For streaming from a phone we recommend <strong>Chrome</strong> or another
                  {' '}<strong>Chromium-based browser</strong>.
                </p>
                <p className="hh-studio__browser-warn-detail">
                  Your camera still works here, but in this browser:
                </p>
                <ul className="hh-studio__browser-warn-list">
                  <li>
                    only the <strong>default camera per side</strong> is usually offered — extra
                    lenses (ultra-wide, telephoto) often don't appear in the Lens list;
                  </li>
                  <li>
                    <strong>zoom is done in software</strong> rather than by the lens, so it's
                    softer than the real thing;
                  </li>
                  <li>
                    the camera may hand back a <strong>wider frame</strong> than the stream shape,
                    so a little is trimmed off the top and bottom.
                  </li>
                </ul>
                <p className="hh-studio__browser-warn-detail">
                  Microphone, chat and going live all work normally.
                </p>
              </>
            ) : (
              <>
                <p>
                  For streaming we recommend a <strong>Chromium-based browser</strong>
                  {' '}(Chrome, Edge, Brave or Opera).
                </p>
                <p className="hh-studio__browser-warn-detail">
                  In your current browser you can still share a <strong>window or screen</strong>, but:
                </p>
                <ul className="hh-studio__browser-warn-list">
                  <li>you <strong>cannot pick a single browser tab</strong> — that's Chromium-only;</li>
                  <li>screen shares carry <strong>no audio</strong> — tab and system audio capture is Chromium-only.</li>
                </ul>
                <p className="hh-studio__browser-warn-detail">
                  Your microphone, camera, media files and sound clips all work normally. To get
                  desktop audio here, route it in as a virtual input device and pick it as your mic.
                </p>
              </>
            )}
            <div className="hh-studio__browser-warn-actions">
              <button
                className="hh-btn hh-btn--primary hh-btn--small"
                onClick={() => {
                  try { window.localStorage.setItem(BROWSER_WARN_KEY, '1'); } catch { /* ignore */ }
                  setShowBrowserWarn(false);
                }}
              >
                Got it — don't show again
              </button>
              <button className="hh-btn hh-btn--secondary hh-btn--small" onClick={() => setShowBrowserWarn(false)}>
                Remind me next time
              </button>
            </div>
          </div>
        </div>
      )}

      {phoneGuideOpen && (
        <PhoneScreenSourceDialog
          onShareWindow={() => { void addShare(); }}
          onClose={() => setPhoneGuideOpen(false)}
          labels={phoneLabels}
        />
      )}

      {obsOpen && externalKind !== 'phone' && (
        <div className="hh-studio__modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) setObsOpen(false); }}>
          <div className="hh-studio__obs-modal">
            <div className="hh-studio__modal-head">
              <span>🎥 Publish from OBS</span>
              <button className="hh-studio__collapse" onClick={() => setObsOpen(false)} title="Close">×</button>
            </div>

            {obsError ? (
              <p className="hh-studio__obs-error">{obsError}</p>
            ) : (
              <>
                {obsSwitched && (
                  <p className="hh-studio__obs-error" role="status">
                    This browser can't show OBS's video as OBS sends it, so you have a new
                    address that converts it. Paste it into OBS as the <strong>Server</strong>{' '}
                    and start streaming again. Chrome or Edge can show it without converting.
                  </p>
                )}
                <p className="hh-studio__obs-lead">
                  In OBS: <strong>Settings → Stream</strong>, set <strong>Service</strong> to{' '}
                  <strong>WHIP</strong>, paste this as the <strong>Server</strong>, leave the
                  Bearer Token empty, then hit <strong>Start Streaming</strong>.
                </p>
                <div className="hh-studio__obs-url">
                  <input readOnly value={obsInfo?.whipUrl || ''} onFocus={(e) => e.currentTarget.select()} />
                  <button
                    className="hh-btn hh-btn--primary hh-btn--small"
                    onClick={() => { void navigator.clipboard?.writeText(obsInfo?.whipUrl || ''); }}
                  >
                    Copy
                  </button>
                </div>
                <GpuRelayStatusLine relay={gpuRelay} labels={gpuRelayLabels} streamLive={obsLive} />
                <p className="hh-studio__obs-note">
                  ⏱ OBS input reaches the studio with a short delay. To keep your voice
                  in sync with the picture, run <strong>everything through OBS</strong> —
                  your camera and microphone included — rather than mixing it with the
                  studio's own camera and mic. Combining the two makes the delayed OBS
                  feed drift noticeably against the live ones.
                </p>
                <ul className="hh-studio__obs-hints">
                  <li>Needs <strong>OBS 30 or newer</strong> — that's when the WHIP output landed.</li>
                  <li>Keep this key private: anyone with the URL can publish into your stream.</li>
                  <li>Once OBS connects it appears here as an <strong>OBS</strong> source, usable in any scene.</li>
                </ul>
                <p className="hh-studio__obs-status">
                  {obsLive ? '✅ OBS is connected.' : '⏳ Waiting for OBS to connect…'}
                </p>
              </>
            )}
          </div>
        </div>
      )}

      {addMenuOpen && (
        <div className="hh-studio__modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) setAddMenuOpen(false); }}>
          <div className="hh-studio__add-popup">
            <div className="hh-studio__modal-head">
              <span>Add source</span>
              <button className="hh-studio__collapse" onClick={() => setAddMenuOpen(false)} title="Close">×</button>
            </div>
            <button className="hh-studio__add-item" onClick={() => { setAddMenuOpen(false); if (camOn) stopCam(); else void startCam(); }}>
              <span className="hh-studio__add-icon hh-studio__add-icon--camera" aria-hidden="true">📷</span>Camera <span className="hh-studio__add-state">{camOn ? 'on ✓' : ''}</span>
            </button>
            <button className="hh-studio__add-item" disabled={!shareSupported || shares.length >= MAX_SHARES}
              onClick={() => { setAddMenuOpen(false); void addShare(); }}
              title={!shareSupported ? 'Not available on this device' : shares.length >= MAX_SHARES ? `Max ${MAX_SHARES} shares` : undefined}>
              <span className="hh-studio__add-icon hh-studio__add-icon--share" aria-hidden="true">🖥️</span>{chromium ? 'Share a tab / screen' : 'Share a window / screen'}
            </button>
            {(() => {
              // OBS still publishing but its source tile was removed → offer to
              // bring the scene back instead of trying to set up a fresh ingress.
              const obsSourceGone = obsLive && !shares.some((s) => s.id === OBS_SOURCE_ID);
              // OBS is a 3Speak Pro feature; the server refuses the ingress for
              // free hosts too (pro_required). A feed that is already connected
              // can always be brought back. A GPU relay test account may use
              // OBS without Pro (the server lets it, while the relay is on).
              const obsLocked = !isPremium && !relayEligible && !obsLive;
              return (
                <button className="hh-studio__add-item" disabled={obsBusy || obsLocked}
                  onClick={() => { setAddMenuOpen(false); if (obsSourceGone) restoreObs(); else void openObsSetup(); }}
                  title={obsLocked ? 'Streaming from OBS is part of 3Speak Pro'
                    : obsSourceGone ? 'Bring the connected OBS feed back as a source' : 'Publish from OBS (or any WHIP encoder) into this stream'}>
                  <span className="hh-studio__add-icon hh-studio__add-icon--obs" aria-hidden="true">🎥</span>{obsSourceGone ? 'Reconnect OBS scene' : 'OBS / external encoder'}{obsLocked ? <span className="hh-studio__add-lock" aria-hidden="true">🔒</span> : null}
                  <span className="hh-studio__add-state">{obsLocked ? '3Speak Pro' : obsSourceGone ? 'tap to restore' : obsLive ? 'connected ✓' : obsBusy ? 'setting up…' : ''}</span>
                </button>
              );
            })()}
            {/* How to mirror a phone or tablet to this computer and share the
                window (no app on the phone, nothing through our server). */}
            <button className="hh-studio__add-item"
              onClick={() => { setAddMenuOpen(false); setPhoneGuideOpen(true); }}
              title={phoneLabels.menuHint}>
              <span className="hh-studio__add-icon hh-studio__add-icon--phone" aria-hidden="true">📱</span>{phoneLabels.menuItem}
            </button>
            <button className="hh-studio__add-item" onClick={() => { setAddMenuOpen(false); mediaInputRef.current?.click(); }}>
              <span className="hh-studio__add-icon hh-studio__add-icon--media" aria-hidden="true">🖼️</span>Media file (image / GIF / video)
            </button>
            <div className="hh-studio__add-sep">Sound</div>
            <button className="hh-studio__add-item" onClick={() => { setAddMenuOpen(false); if (micOn) stopMic(); else void startMic(); }}>
              <span className="hh-studio__add-icon hh-studio__add-icon--mic" aria-hidden="true">🎤</span>Microphone <span className="hh-studio__add-state">{micOn ? 'on ✓' : ''}</span>
            </button>
            <button className="hh-studio__add-item" onClick={() => { setAddMenuOpen(false); soundInputRef.current?.click(); }}>
              <span className="hh-studio__add-icon hh-studio__add-icon--sound" aria-hidden="true">🎵</span>Audio file (music / jingle)
            </button>
            <div className="hh-studio__add-sub"><span className="hh-studio__add-icon hh-studio__add-icon--aux" aria-hidden="true">🎚️</span>Desktop / aux audio</div>
            {auxDevices.length === 0 && <div className="hh-studio__add-empty">No input devices found — grant mic access first</div>}
            {auxDevices.map((d) => (
              <button key={d.deviceId} className="hh-studio__add-item hh-studio__add-item--sub"
                onClick={() => { setAddMenuOpen(false); void selectAuxDevice(d.deviceId); }}>
                {auxDeviceId === d.deviceId ? <span className="hh-studio__add-radio hh-studio__add-radio--on" aria-hidden="true">●</span> : <span className="hh-studio__add-radio" aria-hidden="true">○</span>}{d.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {postModalOpen && (
        <div className="hh-studio__modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) setPostModalOpen(false); }}>
          <div className="hh-studio__modal">
            <div className="hh-studio__modal-head">
              <span>Stream post</span>
              <button className="hh-studio__collapse" onClick={() => setPostModalOpen(false)} title="Close">×</button>
            </div>
            {renderPostEditor(true)}
          </div>
        </div>
      )}

      {battleOpen && (
        <BattlePanel
          battle={battle}
          streamLive={streamState === 'live'}
          hasGuest={!!guestIdentity}
          onClose={() => setBattleOpen(false)}
        />
      )}
    </div>
  );
}
