#!/bin/bash
# 3Speak GPU relay node: MediaMTX starts this (runOnReady) when OBS's stream on
# path $MTX_PATH is up. It re-encodes the stream (GPU when the box has one that
# works, else x264) and sends it on to the 3Speak API over WHIP, which forwards
# it to the stream's ingress. MediaMTX restarts it when it exits and stops it
# when OBS goes away.
set -u
. /opt/relay/env
RID=${MTX_PATH#s-}
KBPS=${RELAY_VIDEO_KBPS:-6000}
BUF=$((KBPS * 2))
# A keyframe every 2 s, whatever the frame rate (viewers join fast, HLS cuts clean).
KEYS='expr:gte(t,n_forced*2)'

if [ "${RELAY_ENCODER:-x264}" = nvenc ]; then
  [ "${RELAY_SHIM:-0}" = 1 ] && export LD_PRELOAD=/opt/relay/libnvenc_onegpu.so
  IN=(-hwaccel cuda)
  V=(-c:v h264_nvenc -preset p4 -tune ll -rc cbr -b:v "${KBPS}k" -maxrate "${KBPS}k" -bufsize "${BUF}k"
     -bf 0 -profile:v high -force_key_frames "$KEYS")
else
  IN=()
  V=(-c:v libx264 -preset veryfast -tune zerolatency -b:v "${KBPS}k" -maxrate "${KBPS}k" -bufsize "${BUF}k"
     -bf 0 -pix_fmt yuv420p -force_key_frames "$KEYS")
fi

exec ffmpeg -hide_banner -loglevel warning -nostats \
  "${IN[@]}" -rtsp_transport tcp -i "rtsp://127.0.0.1:8554/$MTX_PATH" \
  -map '0:v:0?' -map '0:a:0?' "${V[@]}" -c:a libopus -b:a 128k -ar 48000 -ac 2 \
  -authorization "$RELAY_NODE_TOKEN" \
  -f whip "$RELAY_PUBLIC_BASE/whip/_relay/$RID?enc=$RELAY_ENCODER" >> "/opt/relay/ffmpeg-$RID.log" 2>&1
