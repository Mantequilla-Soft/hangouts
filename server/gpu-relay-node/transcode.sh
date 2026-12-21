#!/bin/bash
# 3Speak GPU relay node: MediaMTX starts this (runOnReady) when OBS's stream on
# path $MTX_PATH is up. It re-encodes the stream (GPU when the box has one that
# works, else x264) and sends it on to the 3Speak API over WHIP, which forwards
# it to the stream's ingress. MediaMTX restarts it when it exits and stops it
# (SIGINT to this script) when OBS goes away. One box runs one of these per
# stream it carries.
#
# On the GPU the frames never leave it when the box passed the all-GPU test
# (RELAY_ZEROCOPY=1): NVDEC decodes, scale_cuda caps the height at
# RELAY_MAX_HEIGHT, NVENC encodes. A stream that path cannot take (its first
# run dies within seconds) gets the old path from then on: GPU decode, copy to
# the CPU, scale there, GPU encode.
set -u
R=${RELAY_DIR:-/opt/relay}
. "$R/env"
RID=${MTX_PATH#s-}
KBPS=${RELAY_VIDEO_KBPS:-6000}
BUF=$((KBPS * 2))
MAXH=${RELAY_MAX_HEIGHT:-1080}
# A keyframe every 2 s, whatever the frame rate (viewers join fast, HLS cuts clean).
KEYS='expr:gte(t,n_forced*2)'
# Set when this stream's all-GPU run failed once.
PLAIN=$R/plain-$RID
ZC=0

if [ "${RELAY_ENCODER:-x264}" = nvenc ]; then
  [ "${RELAY_SHIM:-0}" = 1 ] && export LD_PRELOAD=$R/libnvenc_onegpu.so
  # forced-idr: the 2 s keyframes are real IDR frames (players and HLS can
  # start there); spatial-aq: better detail at the same bitrate.
  V=(-c:v h264_nvenc -preset p4 -tune ll -rc cbr -b:v "${KBPS}k" -maxrate "${KBPS}k" -bufsize "${BUF}k"
     -bf 0 -profile:v high -forced-idr 1 -spatial-aq 1 -force_key_frames "$KEYS")
  if [ "${RELAY_ZEROCOPY:-0}" = 1 ] && [ ! -e "$PLAIN" ]; then
    ZC=1
    IN=(-hwaccel cuda -hwaccel_output_format cuda)
    VF=(-vf "scale_cuda=w=-2:h='min(ih,$MAXH)'")
  else
    IN=(-hwaccel cuda)
    VF=(-vf "scale=w=-2:h='min(ih,$MAXH)'")
  fi
else
  IN=()
  VF=(-vf "scale=w=-2:h='min(ih,$MAXH)'")
  V=(-c:v libx264 -preset veryfast -tune zerolatency -b:v "${KBPS}k" -maxrate "${KBPS}k" -bufsize "${BUF}k"
     -bf 0 -pix_fmt yuv420p -force_key_frames "$KEYS")
fi

STARTED=$SECONDS
ffmpeg -hide_banner -loglevel warning -nostats \
  "${IN[@]}" -rtsp_transport tcp -i "rtsp://127.0.0.1:8554/$MTX_PATH" \
  -map '0:v:0?' -map '0:a:0?' "${VF[@]}" "${V[@]}" -c:a libopus -b:a 128k -ar 48000 -ac 2 \
  -authorization "$RELAY_NODE_TOKEN" \
  -f whip "$RELAY_PUBLIC_BASE/whip/_relay/$RID?enc=$RELAY_ENCODER" >> "$R/ffmpeg-$RID.log" 2>&1 &
FF=$!
# MediaMTX signals only this script: pass it on (as TERM: a background job of
# a script ignores INT), then wait for ffmpeg to finish.
STOPPED=0
trap 'STOPPED=1; kill -TERM $FF 2>/dev/null' INT TERM
wait $FF
RC=$?
while kill -0 $FF 2>/dev/null; do wait $FF; RC=$?; done
if [ "$ZC" = 1 ] && [ "$STOPPED" = 0 ] && [ $((SECONDS - STARTED)) -lt 20 ]; then
  echo "all-GPU path failed for this stream (exit $RC), the next run decodes the old way" >> "$R/ffmpeg-$RID.log"
  : > "$PLAIN"
fi
exit $RC
