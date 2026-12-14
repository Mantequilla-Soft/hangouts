#!/bin/bash
# 3Speak GPU relay node: setup. vast's onstart (lib/gpuRelay.ts ONSTART)
# fetches this from the API and runs it at every container start, after it
# started watchdog.sh (the box destroys itself once the API lets it go).
#
# Installs MediaMTX and ffmpeg (pinned versions, sha256-checked), builds the
# NVENC fix for multi-GPU hosts (nvenc_onegpu.c), tests the GPU encoder,
# starts MediaMTX and tells the API the box is ready.
#
# From the instance env: RELAY_NODE_ID, RELAY_NODE_TOKEN, RELAY_PUB_USER,
# RELAY_PUB_PASS, RELAY_PUBLIC_BASE, RELAY_VIDEO_KBPS; from vast:
# PUBLIC_IPADDR, VAST_TCP_PORT_70001, VAST_UDP_PORT_70000 (identity ports).
set -u
log() { echo "[$(date -u +%H:%M:%S)] $*"; }
log "relay setup for node ${RELAY_NODE_ID:-?}"

MTX_URL=https://github.com/bluenviron/mediamtx/releases/download/v1.22.1/mediamtx_v1.22.1_linux_amd64.tar.gz
MTX_SHA256=654fefeaefacec7af6b439ab918cddef24189111a50a6df23ee29aa0c0c31d13
# A month-end BtbN build: those are kept, the daily ones are deleted after a while.
FFMPEG_URL=https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz
FFMPEG_SHA256=3bd3f0fbc19de29dc1ab395ca8539cd4f202d6a95be6a7ff7a8e2ddb966f92da

R=/opt/relay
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

if [ ! -x $R/mediamtx ]; then
  fetch "$MTX_URL" "$MTX_SHA256" mediamtx.tar.gz && tar xzf mediamtx.tar.gz mediamtx && rm -f mediamtx.tar.gz \
    || { log "MediaMTX install failed"; exit 1; }
fi
if [ ! -x /usr/local/bin/ffmpeg ]; then
  fetch "$FFMPEG_URL" "$FFMPEG_SHA256" ffmpeg.tar.xz \
    && tar xJf ffmpeg.tar.xz --strip-components=2 -C /usr/local/bin --wildcards '*/bin/ffmpeg' && rm -f ffmpeg.tar.xz \
    || { log "ffmpeg install failed"; exit 1; }
fi
for f in nvenc_onegpu.c transcode.sh; do
  curl -fsS --max-time 30 "$RELAY_PUBLIC_BASE/gpu-relay/node/$f" -o "$R/$f" || { log "fetch of $f failed"; exit 1; }
done
chmod 755 $R/transcode.sh
gcc -shared -fPIC -O2 -o $R/libnvenc_onegpu.so $R/nvenc_onegpu.c -ldl || log "NVENC fix did not build"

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
} > $R/env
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
nohup setsid bash -c "while true; do $R/mediamtx $R/mediamtx.yml >> $R/mediamtx.log 2>&1; sleep 2; done" >/dev/null 2>&1 &
for i in $(seq 1 30); do
  curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$HTTP_PORT/" && break
  sleep 1
done

for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 -X POST \
    -H "Authorization: Bearer $RELAY_NODE_TOKEN" -H 'Content-Type: application/json' \
    -d "{\"node\":\"$RELAY_NODE_ID\",\"encoder\":\"$ENCODER\",\"note\":\"$NOTE\"}" \
    "$RELAY_PUBLIC_BASE/gpu-relay/node/ready")
  if [ "$code" = 200 ]; then log "ready (http $HTTP_PORT, udp $UDP_PORT)"; break; fi
  if [ "$code" = 401 ] || [ "$code" = 404 ]; then log "the API does not know this box ($code)"; break; fi
  sleep 5
done
