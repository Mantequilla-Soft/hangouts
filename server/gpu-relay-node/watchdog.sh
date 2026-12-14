#!/bin/bash
# 3Speak GPU relay node: watchdog. vast's onstart (lib/gpuRelay.ts ONSTART)
# starts it before the setup; it runs for the box's whole life.
#
# Every RELAY_BEAT_SEC it tells the API it is alive (POST
# /gpu-relay/node/heartbeat). The box destroys itself with the key vast gives
# every instance (that key can only start, stop or destroy this one instance):
#  - at once, when the API says it no longer wants the box ("keep":false: the
#    API does not know it, is ending it, or the relay is off);
#  - when the API has not said "keep" for RELAY_LOST_SEC, or for
#    RELAY_LOST_STREAM_SEC while the box carries a stream (an ffmpeg runs).
# So a box never runs on, and costs money, after the API that rented it is gone.
#
# From the instance env: RELAY_NODE_ID, RELAY_NODE_TOKEN, RELAY_PUBLIC_BASE;
# from vast: CONTAINER_ID, CONTAINER_API_KEY (else the key file vast writes).
set -u
log() { echo "[$(date -u +%H:%M:%S)] watchdog: $*"; }

R=${RELAY_DIR:-/opt/relay}
BEAT=${RELAY_BEAT_SEC:-60}
LOST=${RELAY_LOST_SEC:-900}
LOST_STREAM=${RELAY_LOST_STREAM_SEC:-7200}
VAST_API=${RELAY_VAST_API:-https://console.vast.ai/api/v0}
PROC=${RELAY_PROC_DIR:-/proc}
KEY_FILE=${RELAY_VAST_KEY_FILE:-/root/.vast_api_key}

mkdir -p "$R" || exit 1
# One watchdog per box.
if command -v flock >/dev/null 2>&1; then
  exec 9>"$R/watchdog.lock"
  flock -n 9 || { log "already running"; exit 0; }
fi

# vast's instance id: digits only (the API may also tell us, see below).
INSTANCE=$(printf '%s' "${CONTAINER_ID:-}" | tr -cd 0-9)

# The two keys go to curl from root-only files, never on its command line.
umask 077
printf 'Authorization: Bearer %s\n' "$(printf '%s' "${RELAY_NODE_TOKEN:-}" | tr -d '\r\n ')" > "$R/.beat-auth"
VKEY=${CONTAINER_API_KEY:-}
[ -n "$VKEY" ] || VKEY=$(cat "$KEY_FILE" 2>/dev/null)
VKEY=$(printf '%s' "$VKEY" | tr -d '\r\n ')
if [ -n "$VKEY" ]; then
  printf 'Authorization: Bearer %s\n' "$VKEY" > "$R/.vast-auth"
else
  rm -f "$R/.vast-auth"
  log "no vast key on this box: it cannot destroy itself"
fi
unset VKEY
umask 022

long_wait() { local i; for i in 1 2 3 4 5; do sleep "$BEAT"; done; }

# Destroy this instance; vast then tears the box down. Retried until it does.
destroy_self() {
  local try=0 code
  while true; do
    try=$((try + 1))
    if [ -z "$INSTANCE" ] || [ ! -s "$R/.vast-auth" ]; then
      log "no instance id or vast key, cannot destroy this box (try $try)"
    else
      code=$(curl -s -o "$R/.destroy.out" -w '%{http_code}' --max-time 30 -X DELETE \
        -H @"$R/.vast-auth" "$VAST_API/instances/$INSTANCE/")
      if [ "$code" = 200 ] && grep -Eq '"success" *: *true' "$R/.destroy.out" 2>/dev/null; then
        log "vast is destroying instance $INSTANCE"
        long_wait; continue
      else
        log "destroy of instance $INSTANCE failed (http $code, try $try): $(head -c 200 "$R/.destroy.out" 2>/dev/null | tr -c '[:alnum:] .,:_-' ' ')"
      fi
    fi
    if [ $try -lt 10 ]; then sleep "$BEAT"; else long_wait; fi
  done
}

# A stream on the box: transcode.sh runs ffmpeg for it.
streaming() { grep -qsx ffmpeg "$PROC"/[0-9]*/comm; }

log "watching node ${RELAY_NODE_ID:-?}, instance ${INSTANCE:-unknown}"
last_keep=$(date +%s)   # it just fetched this script from the API
quiet_logged=0
while true; do
  if streaming; then live=true; else live=false; fi
  reply=$(curl -s --max-time 15 -w '\n%{http_code}' -X POST -H @"$R/.beat-auth" \
    -H 'Content-Type: application/json' \
    -d "{\"node\":\"${RELAY_NODE_ID:-}\",\"instance\":${INSTANCE:-null},\"streaming\":$live}" \
    "${RELAY_PUBLIC_BASE:-}/gpu-relay/node/heartbeat")
  code=${reply##*$'\n'}
  body=${reply%$'\n'*}
  now=$(date +%s)
  if printf '%s' "$body" | grep -Eq '"keep" *: *false'; then
    reason=$(printf '%s' "$body" | grep -oE '"reason" *: *"[a-z_]{1,40}"' | head -1 | tr -cd 'a-z_:' | cut -d: -f2)
    log "the API no longer wants this box (http $code, ${reason:-no reason}): destroying it"
    destroy_self
  elif [ "$code" = 200 ] && printf '%s' "$body" | grep -Eq '"keep" *: *true'; then
    [ $quiet_logged = 1 ] && log "the API answers again"
    last_keep=$now
    quiet_logged=0
    if [ -z "$INSTANCE" ]; then
      INSTANCE=$(printf '%s' "$body" | grep -oE '"instance" *: *[0-9]+' | head -1 | tr -cd 0-9)
      [ -n "$INSTANCE" ] && log "instance $INSTANCE (from the API)"
    fi
  else
    quiet=$((now - last_keep))
    limit=$LOST
    $live && limit=$LOST_STREAM
    [ $quiet_logged = 0 ] && log "no answer from the API (http ${code:-none})"
    quiet_logged=1
    if [ $quiet -ge "$limit" ]; then
      log "no answer from the API for ${quiet}s (streaming: $live): destroying this box"
      destroy_self
    fi
  fi
  sleep "$BEAT"
done
