#!/bin/bash
# 3Speak GPU relay node: MediaMTX starts this (runOnReady) when OBS's stream on
# path $MTX_PATH is up. It re-encodes the stream (GPU when the box has one that
# works, else x264) and sends it on to the 3Speak API over WHIP, which forwards
# it to the stream's ingress. MediaMTX restarts it when it exits and stops it
# (SIGINT to this script) when OBS goes away. One box runs one of these per
# stream it carries.
#
# Several qualities (RELAY_LAYERS=2, set by bootstrap.sh when the box passed
# the test): ONE ffmpeg decodes once and encodes the source's height up to
# 1080 and 2/3 of it (1080p and 720p; 3 adds 1/3, 360p). relay-sender sends
# them to the API as simulcast layers of one WebRTC stream (LiveKit gives each
# viewer the one their connection carries) and uploads the same qualities as
# HLS files, which the API serves to HLS viewers and keeps for rewind, clips
# and the replay. A stream that path cannot take (its first run dies within
# seconds) gets one quality from then on, sent by ffmpeg's own WHIP output,
# as before.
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
# Set when this stream's several-quality run failed once.
SINGLE=$R/single-$RID
SENDER=$R/relay-sender
LAYERS=${RELAY_LAYERS:-1}
case "$LAYERS" in 2|3) ;; *) LAYERS=1 ;; esac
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
if [ "$LAYERS" -gt 1 ]; then
  # Eight local ports per stream (the qualities and the sound, with room), from a shared counter.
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
  # Quality i: its height (the best is the source's up to MAXH, then 2/3 and
  # 1/3 of that) and its share of the bitrate.
  HEIGHT=("min(ih,$MAXH)" 'trunc(ih*2/3/2)*2' 'trunc(ih/3/2)*2')
  SHARE=(100 45 13)
  RTP="rtpflags=skip_rtcp"
  # ffmpeg writes a frame's packets all at once, and the sender's socket holds
  # only some 180 of them (the kernel's limit): of a big 1080p frame the rest
  # was lost before it was ever sent, which froze the picture for viewers. So
  # the video goes out at 40 Mbit/s at most, in bursts of 50 KB: a 300 KB
  # frame takes 50 ms.
  U="?pkt_size=1150&bitrate=40000000&burst_bits=400000"
  # One output, several destinations: each quality and the sound to the
  # sender as RTP, and the same encodes as HLS (an HLS failure leaves the
  # stream alone). Each HLS quality needs its own AAC encode (a:1 on). The
  # sound is put on an even clock first (WebRTC's arrives with jitter), so
  # the HLS files and the replay have clean timestamps.
  FC="[0:v]$SCALE=w=-2:h='${HEIGHT[0]}'[t];[t]split=$LAYERS[v0]"
  MAPS=(-map '[v0]')
  RATES=$(rate "$KBPS" 0)
  ACODECS=(-c:a:0 libopus -c:a:1 aac)
  TEE="[f=rtp:select=\'v:0\':$RTP]udp://127.0.0.1:$P$U"
  SEL='v:0'
  VMAP='v:0,a:0'
  VIDEO="127.0.0.1:$P"
  for ((i = 1; i < LAYERS; i++)); do
    FC+="[s$i]"
    MAPS+=(-map "[v$i]")
    RATES+=" $(rate $((KBPS * SHARE[i] / 100)) $i)"
    ACODECS+=(-c:a:$((i + 1)) aac)
    TEE+="|[f=rtp:select=\'v:$i\':$RTP]udp://127.0.0.1:$((P + i))$U"
    SEL+=",v:$i"
    VMAP+=" v:$i,a:$i"
    VIDEO+=",127.0.0.1:$((P + i))"
  done
  for ((i = 1; i < LAYERS; i++)); do FC+=";[s$i]$SCALE=w=-2:h='${HEIGHT[i]}'[v$i]"; done
  # The sound: once for the sender (Opus), once per HLS quality (AAC).
  for ((i = 0; i <= LAYERS; i++)); do MAPS+=(-map 0:a:0); done
  for ((i = 1; i <= LAYERS; i++)); do SEL+=",a:$i"; done
  TEE+="|[f=rtp:select=\'a:0\':$RTP]rtp://127.0.0.1:$((P + LAYERS))?pkt_size=1150"
  TEE+="|[f=hls:select=\'$SEL\':onfail=ignore:hls_time=2:hls_list_size=6"
  TEE+=":hls_flags=independent_segments+delete_segments+temp_file:master_pl_name=master.m3u8"
  TEE+=":hls_segment_filename=$D/${PFX}_%v_%05d.ts:var_stream_map=\'$VMAP\']$D/v%v.m3u8"
  if [ -z "$PROBE" ]; then
    RELAY_NODE_TOKEN=$RELAY_NODE_TOKEN "$SENDER" \
      -whip "$RELAY_PUBLIC_BASE/whip/_relay/$RID?enc=$RELAY_ENCODER" \
      -video "$VIDEO" -audio "127.0.0.1:$((P + LAYERS))" \
      -hls-dir "$D" -hls-url "$RELAY_PUBLIC_BASE/gpu-relay/feed/$RID" >> "$R/sender-$RID.log" 2>&1 &
    PIDS+=($!)
  fi
  # shellcheck disable=SC2046,SC2086
  ffmpeg -hide_banner -loglevel warning -nostats \
    "${HW[@]}" "${IN[@]}" -filter_complex "$FC" "${MAPS[@]}" \
    "${ENC[@]}" $RATES -force_key_frames:v "$KEYS" \
    -af aresample=async=1 "${ACODECS[@]}" -b:a 128k -ar 48000 -ac 2 \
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
[ "$LAYERS" -gt 1 ] && rm -rf "$D"
[ -n "$PROBE" ] && exit $RC
if [ "$STOPPED" = 0 ] && [ $((SECONDS - STARTED)) -lt 20 ]; then
  if [ "$LAYERS" -gt 1 ]; then
    echo "several-quality path failed for this stream (exit $RC), the next run sends one quality" >> "$LOG"
    : > "$SINGLE"
  elif [ "$ZC" = 1 ]; then
    echo "all-GPU path failed for this stream (exit $RC), the next run decodes the old way" >> "$LOG"
    : > "$PLAIN"
  fi
fi
exit $RC
