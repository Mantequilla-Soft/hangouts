#!/bin/bash
# 3Speak GPU relay node: MediaMTX starts this (runOnReady) when OBS's stream on
# path $MTX_PATH is up. It re-encodes the stream (GPU when the box has one that
# works, else x264) and sends it on to the 3Speak API over WHIP, which forwards
# it to the stream's ingress. MediaMTX restarts it when it exits and stops it
# (SIGINT to this script) when OBS goes away. One box runs one of these per
# stream it carries.
#
# Three qualities (RELAY_LAYERS=3, set by bootstrap.sh when the box passed the
# test): ONE ffmpeg decodes once and encodes 1080p, 720p and 360p (capped at
# the source's height). relay-sender sends the three to the API as simulcast
# layers of one WebRTC stream (LiveKit gives each viewer the one their
# connection carries) and uploads the same qualities as HLS files, which the
# API serves to HLS viewers and keeps for rewind, clips and the replay. A
# stream that path cannot take (its first run dies within seconds) gets one
# quality from then on, sent by ffmpeg's own WHIP output, as before.
#
# On the GPU the frames never leave it when the box passed the all-GPU test
# (RELAY_ZEROCOPY=1): NVDEC decodes, scale_cuda scales, NVENC encodes. A
# stream that path cannot take gets the old path from then on: GPU decode,
# copy to the CPU, scale there, GPU encode.
#
# TRANSCODE_PROBE=<file>: bootstrap.sh's test. Reads 2 s of the file instead
# of OBS's stream, writes the same outputs with nobody listening, starts no
# sender and leaves no markers.
set -u
R=${RELAY_DIR:-/opt/relay}
. "$R/env"
RID=${MTX_PATH#s-}
PROBE=${TRANSCODE_PROBE:-}
KBPS=${RELAY_VIDEO_KBPS:-6000}
MAXH=${RELAY_MAX_HEIGHT:-1080}
# A keyframe every 2 s, whatever the frame rate (viewers join fast, HLS cuts clean).
KEYS='expr:gte(t,n_forced*2)'
# Set when this stream's all-GPU run failed once.
PLAIN=$R/plain-$RID
# Set when this stream's three-quality run failed once.
SINGLE=$R/single-$RID
SENDER=$R/relay-sender
LAYERS=${RELAY_LAYERS:-1}
if [ -z "$PROBE" ] && { [ -e "$SINGLE" ] || [ ! -x "$SENDER" ]; }; then LAYERS=1; fi
# The API asks for one quality with ?q=1 on OBS's WHIP address (MediaMTX
# passes the query on, URL-encoded): a studio's OBS source, or a stream whose
# ingress re-encodes.
Q=${MTX_QUERY:-}
Q=${Q//%3D/=}
Q=${Q//%3d/=}
Q=${Q//%26/\&}
case "&$Q&" in *'&q=1&'*) LAYERS=1 ;; esac
ZC=0

if [ -n "$PROBE" ]; then
  IN=(-t 2 -i "$PROBE")
else
  IN=(-rtsp_transport tcp -i "rtsp://127.0.0.1:8554/$MTX_PATH")
fi
SCALE=scale
if [ "${RELAY_ENCODER:-x264}" = nvenc ]; then
  [ "${RELAY_SHIM:-0}" = 1 ] && export LD_PRELOAD=$R/libnvenc_onegpu.so
  # forced-idr: the 2 s keyframes are real IDR frames (players and HLS can
  # start there); spatial-aq: better detail at the same bitrate.
  ENC=(-c:v h264_nvenc -preset p4 -tune ll -rc cbr -bf 0 -profile:v high -forced-idr 1 -spatial-aq 1)
  if [ "${RELAY_ZEROCOPY:-0}" = 1 ] && [ ! -e "$PLAIN" ]; then
    ZC=1
    HW=(-hwaccel cuda -hwaccel_output_format cuda)
    SCALE=scale_cuda
  else
    HW=(-hwaccel cuda)
  fi
else
  HW=()
  ENC=(-c:v libx264 -preset veryfast -tune zerolatency -bf 0 -pix_fmt yuv420p)
fi
# rate KBPS [STREAM]: constant bitrate, for one video output stream or all.
rate() { local s=${2:+:$2}; echo "-b:v$s ${1}k -maxrate:v$s ${1}k -bufsize:v$s $(($1 * 2))k"; }

LOG=$R/ffmpeg-$RID.log
[ -n "$PROBE" ] && LOG=$R/probe.log
STARTED=$SECONDS
PIDS=()
if [ "$LAYERS" = 3 ]; then
  # Eight local ports per stream (three qualities and the sound, with room), from a shared counter.
  exec 9>"$R/ports.lock"
  flock 9
  N=$(( $(cat "$R/ports.next" 2>/dev/null || echo 0) % 2000 ))
  echo $((N + 1)) > "$R/ports.next"
  flock -u 9
  exec 9>&-
  P=$((30000 + N * 8))
  D=$R/hls-$RID
  [ -n "$PROBE" ] && D=$R/hls-probe
  rm -rf "$D" && mkdir -p "$D"
  # New segment names on every run: the API and a CDN keep segments by name.
  PFX=$(head -c4 /dev/urandom | od -An -tx1 | tr -d ' \n')
  # The best quality is the source's height up to MAXH; then 2/3 and 1/3 of it.
  FC="[0:v]$SCALE=w=-2:h='min(ih,$MAXH)'[t];[t]split=3[v0][s1][s2];[s1]$SCALE=w=-2:h='trunc(ih*2/3/2)*2'[v1];[s2]$SCALE=w=-2:h='trunc(ih/3/2)*2'[v2]"
  RTP="rtpflags=skip_rtcp"
  U="?pkt_size=1150"
  # One output, five destinations: the three qualities and the sound to the
  # sender as RTP, and the same encodes as HLS (an HLS failure leaves the
  # stream alone). Each HLS quality needs its own AAC encode. The sound is
  # put on an even clock first (WebRTC's arrives with jitter), so the HLS
  # files and the replay have clean timestamps.
  TEE="[f=rtp:select=\'v:0\':$RTP]rtp://127.0.0.1:$P$U|[f=rtp:select=\'v:1\':$RTP]rtp://127.0.0.1:$((P + 1))$U"
  TEE+="|[f=rtp:select=\'v:2\':$RTP]rtp://127.0.0.1:$((P + 2))$U|[f=rtp:select=\'a:0\':$RTP]rtp://127.0.0.1:$((P + 3))$U"
  TEE+="|[f=hls:select=\'v:0,v:1,v:2,a:1,a:2,a:3\':onfail=ignore:hls_time=2:hls_list_size=6"
  TEE+=":hls_flags=independent_segments+delete_segments+temp_file:master_pl_name=master.m3u8"
  TEE+=":hls_segment_filename=$D/${PFX}_%v_%05d.ts:var_stream_map=\'v:0,a:0 v:1,a:1 v:2,a:2\']$D/v%v.m3u8"
  if [ -z "$PROBE" ]; then
    RELAY_NODE_TOKEN=$RELAY_NODE_TOKEN "$SENDER" \
      -whip "$RELAY_PUBLIC_BASE/whip/_relay/$RID?enc=$RELAY_ENCODER" \
      -video "127.0.0.1:$P,127.0.0.1:$((P + 1)),127.0.0.1:$((P + 2))" -audio "127.0.0.1:$((P + 3))" \
      -hls-dir "$D" -hls-url "$RELAY_PUBLIC_BASE/gpu-relay/feed/$RID" >> "$R/sender-$RID.log" 2>&1 &
    PIDS+=($!)
  fi
  # shellcheck disable=SC2046
  ffmpeg -hide_banner -loglevel warning -nostats \
    "${HW[@]}" "${IN[@]}" -filter_complex "$FC" \
    -map '[v0]' -map '[v1]' -map '[v2]' -map 0:a:0 -map 0:a:0 -map 0:a:0 -map 0:a:0 \
    "${ENC[@]}" $(rate "$KBPS" 0) $(rate $((KBPS * 45 / 100)) 1) $(rate $((KBPS * 13 / 100)) 2) -force_key_frames:v "$KEYS" \
    -af aresample=async=1 -c:a:0 libopus -c:a:1 aac -c:a:2 aac -c:a:3 aac -b:a 128k -ar 48000 -ac 2 \
    -f tee "$TEE" >> "$LOG" 2>&1 &
  PIDS+=($!)
else
  if [ -n "$PROBE" ]; then OUT=(-f null -); else
    OUT=(-authorization "$RELAY_NODE_TOKEN" -f whip "$RELAY_PUBLIC_BASE/whip/_relay/$RID?enc=$RELAY_ENCODER")
  fi
  # shellcheck disable=SC2046
  ffmpeg -hide_banner -loglevel warning -nostats \
    "${HW[@]}" "${IN[@]}" -map '0:v:0?' -map '0:a:0?' -vf "$SCALE=w=-2:h='min(ih,$MAXH)'" \
    "${ENC[@]}" $(rate "$KBPS") -force_key_frames "$KEYS" -c:a libopus -b:a 128k -ar 48000 -ac 2 \
    "${OUT[@]}" >> "$LOG" 2>&1 &
  PIDS+=($!)
fi

# MediaMTX signals only this script: pass it on (as TERM: a background job of
# a script ignores INT). When one process ends, the other goes too.
STOPPED=0
trap 'STOPPED=1; kill -TERM "${PIDS[@]}" 2>/dev/null' INT TERM
wait -n "${PIDS[@]}"
RC=$?
kill -TERM "${PIDS[@]}" 2>/dev/null
for p in "${PIDS[@]}"; do while kill -0 "$p" 2>/dev/null; do wait "$p"; done; done
[ "$LAYERS" = 3 ] && rm -rf "$D"
[ -n "$PROBE" ] && exit $RC
if [ "$STOPPED" = 0 ] && [ $((SECONDS - STARTED)) -lt 20 ]; then
  if [ "$LAYERS" = 3 ]; then
    echo "three-quality path failed for this stream (exit $RC), the next run sends one quality" >> "$LOG"
    : > "$SINGLE"
  elif [ "$ZC" = 1 ]; then
    echo "all-GPU path failed for this stream (exit $RC), the next run decodes the old way" >> "$LOG"
    : > "$PLAIN"
  fi
fi
exit $RC
