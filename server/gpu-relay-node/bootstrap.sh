#!/bin/bash
# 3Speak GPU relay node: setup. vast's onstart (lib/gpuRelay.ts ONSTART)
# fetches this from the API and runs it at every container start, after it
# started watchdog.sh (the box destroys itself once the API lets it go).
#
# Installs MediaMTX and ffmpeg (pinned versions, sha256-checked), builds the
# NVENC fix for multi-GPU hosts (nvenc_onegpu.c), relay-sender (sender/) and
# MediaMTX with room for resent packets (both with a pinned Go), tests the GPU encoder, the all-GPU path (decode, scale,
# encode without leaving the GPU), how many encodes the GPU runs at once and
# the several-quality path, starts MediaMTX and tells the API the box is ready.
#
# On a home machine RELAY_CACHE_DIR is our volume: the binaries an earlier box
# installed are taken from there (by the pinned hash they were made from), and
# what this box has to download is put there for the next one.
#
# From the instance env: RELAY_NODE_ID, RELAY_NODE_TOKEN, RELAY_PUB_USER,
# RELAY_PUB_PASS, RELAY_PUBLIC_BASE, RELAY_VIDEO_KBPS, RELAY_CACHE_DIR
# (optional); from vast: PUBLIC_IPADDR, VAST_TCP_PORT_70001,
# VAST_UDP_PORT_70000 (identity ports).
set -u
log() { echo "[$(date -u +%H:%M:%S)] $*"; }
log "relay setup for node ${RELAY_NODE_ID:-?}"

MTX_URL=https://github.com/bluenviron/mediamtx/releases/download/v1.22.1/mediamtx_v1.22.1_linux_amd64.tar.gz
MTX_SHA256=654fefeaefacec7af6b439ab918cddef24189111a50a6df23ee29aa0c0c31d13
# The same version's source, for build_mtx below.
MTX_SRC_URL=https://github.com/bluenviron/mediamtx/archive/refs/tags/v1.22.1.tar.gz
MTX_SRC_SHA256=c153694cf5c5474cb4db741e7cd57e4d2d0f297d5381b5e2eeff45b4516eef9d
# A month-end BtbN build: those are kept, the daily ones are deleted after a while.
FFMPEG_URL=https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz
FFMPEG_SHA256=3bd3f0fbc19de29dc1ab395ca8539cd4f202d6a95be6a7ff7a8e2ddb966f92da
# Builds relay-sender (sender/main.go; its modules are pinned by sender/go.sum)
# and MediaMTX (pinned by its own go.sum).
GO_URL=https://go.dev/dl/go1.27.5.linux-amd64.tar.gz
GO_SHA256=174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91

R=${RELAY_DIR:-/opt/relay}
BIN=${RELAY_BIN_DIR:-/usr/local/bin}
HTTP_PORT=${VAST_TCP_PORT_70001:-}
UDP_PORT=${VAST_UDP_PORT_70000:-}
if [ -z "$HTTP_PORT" ] || [ -z "$UDP_PORT" ] || [ -z "${PUBLIC_IPADDR:-}" ]; then
  log "no identity ports or public address from vast, giving up"; exit 1
fi
mkdir -p $R && cd $R || exit 1

fetch() { # url sha256 file
  for i in 1 2 3; do
    if curl -fsSL --max-time 300 "$1" -o "$3" && echo "$2  $3" | sha256sum -c --quiet -; then return 0; fi
    log "download of $1 failed (try $i)"; rm -f "$3"; sleep 5
  done
  return 1
}

# The volume of a home machine, when there is one we can write to.
C=${RELAY_CACHE_DIR:-}
if [ -n "$C" ] && mkdir -p "$C" 2>/dev/null && [ -w "$C" ]; then :; else C=''; fi
OS=$(. /etc/os-release 2>/dev/null; echo "${VERSION_CODENAME:-os}")
MISSES=0
# from_cache NAME DEST: copy the volume's NAME to DEST; false when it has none.
from_cache() { [ -n "$C" ] && [ -s "$C/$1" ] && cp "$C/$1" "$2" && chmod 755 "$2"; }
# to_cache SRC NAME: keep SRC on the volume as NAME, dropping older versions of it.
to_cache() {
  [ -n "$C" ] || return 0
  MISSES=$((MISSES + 1))
  rm -f "$C/${2%%-*}"-*
  cp "$1" "$C/$2.tmp" && mv "$C/$2.tmp" "$C/$2" || rm -f "$C/$2.tmp"
}

if [ ! -x $R/mediamtx ] && ! from_cache "mediamtx-$MTX_SHA256" $R/mediamtx; then
  fetch "$MTX_URL" "$MTX_SHA256" mediamtx.tar.gz && tar xzf mediamtx.tar.gz mediamtx && rm -f mediamtx.tar.gz \
    || { log "MediaMTX install failed"; exit 1; }
  to_cache $R/mediamtx "mediamtx-$MTX_SHA256"
fi
if [ ! -x "$BIN/ffmpeg" ] && ! from_cache "ffmpeg-$FFMPEG_SHA256" "$BIN/ffmpeg"; then
  fetch "$FFMPEG_URL" "$FFMPEG_SHA256" ffmpeg.tar.xz \
    && tar xJf ffmpeg.tar.xz --strip-components=2 -C "$BIN" --wildcards '*/bin/ffmpeg' && rm -f ffmpeg.tar.xz \
    || { log "ffmpeg install failed"; exit 1; }
  to_cache "$BIN/ffmpeg" "ffmpeg-$FFMPEG_SHA256"
fi
for f in nvenc_onegpu.c transcode.sh; do
  curl -fsS --max-time 30 "$RELAY_PUBLIC_BASE/gpu-relay/node/$f" -o "$R/$f" || { log "fetch of $f failed"; exit 1; }
done
chmod 755 $R/transcode.sh

# Two Go programs, built in the background (Go, the modules and the builds take
# about a minute) while the GPU is tested; from the volume when it has this
# version.
#
# relay-sender: sends the qualities as one simulcast WebRTC stream and
# uploads the HLS files. Without it every stream gets one quality, as before.
#
# MediaMTX with room for resent packets. The release keeps 64 packets of video
# while it waits for one that OBS sends again, about 0.1 s at 6 Mbit/s, and its
# SRTP layer refuses packets that are more than 64 behind (the replay window).
# Asking takes up to 0.1 s and the answer a round trip, so a resend came too
# late nearly every time and one lost packet broke the picture until the next
# keyframe (vertical bars, smearing). Here both hold more than the 512 packets
# OBS keeps for resending, about 0.8 s; only a gap in the stream waits that
# long. Without it the release runs, as before.
mkdir -p $R/sender
SENDER_OK=1
for f in main.go go.mod go.sum; do
  curl -fsS --max-time 30 "$RELAY_PUBLIC_BASE/gpu-relay/node/sender-$f" -o "$R/sender/$f" || { log "fetch of sender/$f failed"; SENDER_OK=0; }
done
SENDER_KEY="relaysender-$(cat $R/sender/main.go $R/sender/go.mod $R/sender/go.sum 2>/dev/null | sha256sum | cut -c1-16)-$(echo $GO_SHA256 | cut -c1-8)"
MTX_KEY="mediamtxresend-$(echo $MTX_SRC_SHA256 | cut -c1-16)-$(echo $GO_SHA256 | cut -c1-8)-1"
go_build() { # dir output
  ( cd "$1" && CGO_ENABLED=0 GOTOOLCHAIN=local GOPATH=$R/gopath GOCACHE=$R/gocache \
      $R/go/bin/go build -trimpath -ldflags='-s -w' -o "$2" . )
}
build_sender() {
  go_build $R/sender $R/relay-sender > $R/sender-build.log 2>&1 && echo built > $R/sender.how
}
build_mtx() {
  local s=$R/mtx-src w
  w=$s/internal/protocols/webrtc
  fetch "$MTX_SRC_URL" "$MTX_SRC_SHA256" $R/mtx-src.tgz && mkdir -p $s \
    && tar xzf $R/mtx-src.tgz -C $s --strip-components=1 && rm -f $R/mtx-src.tgz || return 1
  # What its "go generate" makes: the version, and a script for HLS (off here).
  echo v1.22.1 > $s/internal/core/VERSION
  : > $s/internal/servers/hls/hls.min.js
  sed -i 's/^\t\t\treturn 0$/\t\t\treturn 512/' $w/inbound_track.go
  sed -i 's/^\(\tsettingsEngine\)\.SetIncludeLoopbackCandidate(true)$/&\n\1.SetSRTPReplayProtectionWindow(1024)/' $w/peer_connection.go
  [ "$(grep -c '^			return 512$' $w/inbound_track.go)" = 1 ] && [ "$(grep -c 'SetSRTPReplayProtectionWindow(1024)' $w/peer_connection.go)" = 1 ] || return 1
  go_build $s $R/mediamtx-resend > $R/mtx-build.log 2>&1 && $R/mediamtx-resend --version >/dev/null && echo built > $R/mtx.how
}
build_tools() {
  local sender=$SENDER_OK mtx=1
  if [ $sender = 1 ] && from_cache "$SENDER_KEY" $R/relay-sender; then echo cached > $R/sender.how; sender=0; fi
  if from_cache "$MTX_KEY" $R/mediamtx-resend; then echo cached > $R/mtx.how; mtx=0; fi
  [ $sender = 0 ] && [ $mtx = 0 ] && return 0
  if fetch "$GO_URL" "$GO_SHA256" $R/go.tgz && tar xzf $R/go.tgz -C $R; then
    if [ $sender = 1 ]; then build_sender; fi
    # A slow box starts with the release rather than late (the API gives up
    # after GPU_RELAY_BOOT_TIMEOUT_MIN).
    if [ $mtx = 1 ]; then
      export R MTX_SRC_URL MTX_SRC_SHA256
      export -f log fetch go_build build_mtx
      timeout 150 bash -c build_mtx || rm -f $R/mtx.how
    fi
  fi
  rm -rf $R/go.tgz $R/go $R/gopath $R/gocache $R/mtx-src $R/mtx-src.tgz
}
rm -f $R/sender.how $R/mtx.how
build_tools & TOOLS_PID=$!
# The NVENC fix, built once per version of its source (gcc only when needed).
SHIM_KEY="nvencfix-$OS-$(sha256sum $R/nvenc_onegpu.c | cut -c1-16).so"
if ! from_cache "$SHIM_KEY" $R/libnvenc_onegpu.so; then
  if ! command -v gcc >/dev/null; then
    { [ -n "$C" ] && ls "$C/apt-build-$OS"/*.deb >/dev/null 2>&1 && dpkg -i "$C/apt-build-$OS"/*.deb >/dev/null 2>&1; } \
      || { apt-get update -qq && apt-get install -y -qq --no-install-recommends gcc libc6-dev >/dev/null; } \
      || log "no compiler for the NVENC fix"
  fi
  gcc -shared -fPIC -O2 -o $R/libnvenc_onegpu.so $R/nvenc_onegpu.c -ldl && to_cache $R/libnvenc_onegpu.so "$SHIM_KEY" \
    || log "NVENC fix did not build"
fi

# GPU encoder: with the multi-GPU fix, then without; else x264 on the CPU.
nvenc_ok() {  # $1: where its errors go
  ffmpeg -hide_banner -loglevel error -f lavfi -i testsrc2=size=1280x720:rate=30 -t 1 \
    -c:v h264_nvenc -preset p4 -f null - >/dev/null 2>"$1"
}
ENCODER=x264
SHIM=0
if [ -f $R/libnvenc_onegpu.so ] && LD_PRELOAD=$R/libnvenc_onegpu.so nvenc_ok $R/nvenc-test.err; then
  ENCODER=nvenc; SHIM=1
elif nvenc_ok $R/nvenc-test-plain.err; then
  ENCODER=nvenc
fi
log "encoder: $ENCODER (multi-GPU fix: $SHIM)"

# The all-GPU path: decode, scale and encode without the frames leaving the
# GPU (no copies through the CPU, so one box carries more streams). Tested on
# a real clip; when it fails, transcode.sh decodes the old way.
zerocopy_ok() {
  ffmpeg -hide_banner -loglevel error -f lavfi -i testsrc2=size=1920x1080:rate=30 -f lavfi -i sine=sample_rate=48000 -t 2 \
    -c:v h264_nvenc -preset p4 -c:a aac -y $R/zc-test.mp4 >/dev/null 2>&1 \
  && ffmpeg -hide_banner -loglevel error -hwaccel cuda -hwaccel_output_format cuda -i $R/zc-test.mp4 \
    -vf "scale_cuda=w=-2:h='min(ih,720)'" -c:v h264_nvenc -preset p4 -tune ll -forced-idr 1 -spatial-aq 1 \
    -f null - >/dev/null 2>$R/zc-test.err
}
ZEROCOPY=0
if [ "$ENCODER" = nvenc ]; then
  if [ "$SHIM" = 1 ]; then LD_PRELOAD=$R/libnvenc_onegpu.so zerocopy_ok && ZEROCOPY=1; else zerocopy_ok && ZEROCOPY=1; fi
fi
log "all-GPU path: $ZEROCOPY"

# How many encodes the GPU runs at once: GeForce cards stop at 8 for the whole
# machine, others have no limit (counted up to 12). Each stream takes one per
# quality, so the API puts fewer streams on a box that runs few.
nvenc_sessions() {
  local pids=() ok=0 p
  for p in $(seq 1 12); do
    ffmpeg -hide_banner -loglevel error -re -f lavfi -i testsrc2=size=320x180:rate=30 -t 2 \
      -c:v h264_nvenc -preset p1 -f null - >/dev/null 2>&1 &
    pids+=($!)
  done
  for p in "${pids[@]}"; do wait "$p" && ok=$((ok + 1)); done
  echo $ok
}
SESSIONS=0
if [ "$ENCODER" = nvenc ]; then
  if [ "$SHIM" = 1 ]; then SESSIONS=$(LD_PRELOAD=$R/libnvenc_onegpu.so nvenc_sessions); else SESSIONS=$(nvenc_sessions); fi
fi
log "GPU encodes at once: $SESSIONS"
# Why NVENC failed, for the API's log: JSON-safe characters only.
NOTE=''
if [ "$ENCODER" != nvenc ]; then
  DRV=$(nvidia-smi --query-gpu=driver_version --format=csv,noheader 2>/dev/null | head -1)
  NOTE=$( { echo "driver ${DRV:-unknown}:"; head -c 300 $R/nvenc-test.err 2>/dev/null || head -c 300 $R/nvenc-test-plain.err 2>/dev/null; } \
    | tr -c '[:alnum:] .,:_()/=-' ' ' | tr -s ' ' | cut -c1-200)
fi

# What transcode.sh needs, for root only.
umask 077
{
  printf 'RELAY_NODE_TOKEN=%q\n' "$RELAY_NODE_TOKEN"
  printf 'RELAY_PUBLIC_BASE=%q\n' "$RELAY_PUBLIC_BASE"
  printf 'RELAY_VIDEO_KBPS=%q\n' "${RELAY_VIDEO_KBPS:-6000}"
  printf 'RELAY_ENCODER=%q\n' "$ENCODER"
  printf 'RELAY_SHIM=%q\n' "$SHIM"
  printf 'RELAY_ZEROCOPY=%q\n' "$ZEROCOPY"
} > $R/env

# Qualities per stream: 1080p and 720p (3 would add 360p; transcode.sh takes
# 2 or 3). When the sender built and the real transcode.sh command runs on the
# test clip (it reads RELAY_LAYERS from the environment while env has none
# yet); else one.
QUALITIES=2
LAYERS=1
wait "$TOOLS_PID"
case "$(cat $R/sender.how 2>/dev/null)" in
  built) to_cache $R/relay-sender "$SENDER_KEY" ;;
  cached) ;;
  *) rm -f $R/relay-sender; log "no relay-sender: $(tail -c 300 $R/sender-build.log 2>/dev/null | tr -c '[:alnum:] .,:_()/=-' ' ')" ;;
esac
MTX=$R/mediamtx
case "$(cat $R/mtx.how 2>/dev/null)" in
  built) to_cache $R/mediamtx-resend "$MTX_KEY"; MTX=$R/mediamtx-resend ;;
  cached) MTX=$R/mediamtx-resend ;;
  *) NOTE="${NOTE:+$NOTE, }MediaMTX without the resend fix"
     log "MediaMTX without the resend fix: $(tail -c 300 $R/mtx-build.log 2>/dev/null | tr -c '[:alnum:] .,:_()/=-' ' ')" ;;
esac
if [ -x $R/relay-sender ] && [ "$ENCODER" = nvenc ] && [ "$SESSIONS" -ge $QUALITIES ] && [ -s $R/zc-test.mp4 ] \
  && MTX_PATH=s-probe RELAY_LAYERS=$QUALITIES TRANSCODE_PROBE=$R/zc-test.mp4 $R/transcode.sh; then
  LAYERS=$QUALITIES
fi
rm -f $R/zc-test.mp4
log "qualities per stream: $LAYERS"
umask 077
printf 'RELAY_LAYERS=%q\n' "$LAYERS" >> $R/env
umask 022

# What the volume did for this box: none (no volume), hit (everything from
# it), filled (it was missing something, now it has it).
CACHE=none
if [ -n "$C" ]; then if [ "$MISSES" = 0 ]; then CACHE=hit; else CACHE=filled; fi; fi
log "volume cache: $CACHE"
cat > $R/mediamtx.yml <<EOF
logLevel: info
api: no
metrics: no
pprof: no
playback: no
rtmp: no
hls: no
srt: no
moq: no
# ffmpeg (transcode.sh) reads OBS's stream here, on this box only.
rtsp: yes
rtspTransports: [tcp]
rtspAddress: 127.0.0.1:8554
# OBS's WHIP: only the public address, on vast's identity UDP port.
webrtc: yes
webrtcAddress: :$HTTP_PORT
webrtcLocalUDPAddress: :$UDP_PORT
webrtcLocalTCPAddress: ''
webrtcIPsFromInterfaces: no
webrtcAdditionalHosts: [$PUBLIC_IPADDR]
authMethod: internal
authInternalUsers:
- user: '$RELAY_PUB_USER'
  pass: '$RELAY_PUB_PASS'
  ips: []
  permissions:
  - action: publish
- user: any
  pass: ''
  ips: ['127.0.0.1', '::1']
  permissions:
  - action: read
pathDefaults:
  overridePublisher: no
paths:
  '~^s-[A-Za-z0-9_-]{24}\$':
    runOnReady: $R/transcode.sh
    runOnReadyRestart: yes
EOF
umask 022

# MediaMTX, restarted if it ever exits.
nohup setsid bash -c "while true; do $MTX $R/mediamtx.yml >> $R/mediamtx.log 2>&1; sleep 2; done" >/dev/null 2>&1 &
for i in $(seq 1 30); do
  curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$HTTP_PORT/" && break
  sleep 1
done

for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 -X POST \
    -H "Authorization: Bearer $RELAY_NODE_TOKEN" -H 'Content-Type: application/json' \
    -d "{\"node\":\"$RELAY_NODE_ID\",\"encoder\":\"$ENCODER\",\"note\":\"$NOTE\",\"cache\":\"$CACHE\",\"zerocopy\":$ZEROCOPY,\"sessions\":$SESSIONS,\"layers\":$LAYERS}" \
    "$RELAY_PUBLIC_BASE/gpu-relay/node/ready")
  if [ "$code" = 200 ]; then log "ready (http $HTTP_PORT, udp $UDP_PORT)"; break; fi
  if [ "$code" = 401 ] || [ "$code" = 404 ]; then log "the API does not know this box ($code)"; break; fi
  sleep 5
done
