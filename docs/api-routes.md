# OpenPods API routes

Every HTTP route of the API server (`server/`, Fastify). The full table at the end
is generated from the route registrations by `server/scripts/list-routes.ts`, so it
cannot miss a route. The sections above it explain who may call each route and
what it answers.

## Conventions

- **Base URL**: wherever you run the server (production: `https://hangout-api.3speak.tv`
  for 3Speak). Default port `3002`.
- **Session**: `Authorization: Bearer <session JWT>` from `POST /auth/verify`.
  The JWT is HS256, issuer `hive-hangouts`, subject = Hive username, valid 24 h.
  "Session" below means `requireAuth`; "+ban" means `checkBan` also runs (a
  suspended account gets 403).
- **Host**: the route also checks that the caller is the room's `host` in the room
  metadata. "Host or mod" also accepts a moderator from `meta.mods`.
- **Optional session**: the route works without a token, but reads one if it is sent.
- **Rate limits** are per client IP (`@fastify/rate-limit`, not global). The server
  trusts `X-Forwarded-For` only from `127.0.0.1` (nginx on the same box).
- **Errors** are JSON `{ statusCode, error, message }` (from `@fastify/sensible`).
  Some routes add a machine code: `error` (templates, overlays, quotas), `code`
  (battles) or `reason` (captions, rewind). WHIP routes answer plain text, because
  OBS shows the body as is.
- **Pro** means `premium: true` on the user's row in the `embed-users` collection.

To print the current list yourself:

```bash
cd server
npx tsx scripts/list-routes.ts            # Markdown table
npx tsx scripts/list-routes.ts --json     # JSON
npx tsx scripts/list-routes.ts --check ../docs/api-routes.md   # CI: fails when this file is stale
npx tsx scripts/list-routes.ts --write ../docs/api-routes.md   # refresh the table below
```

The script builds the app with dummy settings: it reads no `.env`, opens no
database or LiveKit connection and listens on no port.

## Auth

| Route | Auth | Body | Answer |
|---|---|---|---|
| `POST /auth/challenge` | none, 10/min | `{ username }` | `{ challenge, expires }`. The nonce looks like `hivehangouts:<user>:<ms>:<random>` and is valid 5 minutes, once. |
| `POST /auth/verify` | none, 15/min | `{ username, challenge, signature }` | `{ token, username }`. The signature must come from a posting key of the account, or from an account it granted posting authority to (`posting.account_auths`, e.g. a custodial service account). 400 bad or used challenge, 401 bad signature. |
| `GET /auth/me` | session | | `{ username }`. Use it to check a stored token before acting on it. |

## Rooms and streams

A room is a LiveKit room. `mode: 'conference'` is an audio room with a stage
(host, speakers, listeners). `mode: 'standalone'` is a one-person live stream
driven by the studio (or by OBS, see Templates). Room names are `<host>-<7 chars>`.
Rooms close 300 s after the last participant leaves.

| Route | Auth | Body | Answer |
|---|---|---|---|
| `GET /rooms` | none | | Array of rooms for the lobby, without `unlisted` ones and without `obs-*` connections in `numParticipants`. Fields: `name, title, host, description, backgroundImage, numParticipants, maxParticipants, createdAt, origin, visibility, language, boost, mode, post, liveAt, willPublishVod, collabGuest, broadcasting, portrait` (and `podcast: true` while a podcast recording runs). Cached 3 s. |
| `GET /streams` | none | | Standalone streams for discovery cards: `name, title, host, description, thumbnail, tags, visibility, mode, createdAt, live, viewers`. Live first. `no-store`. |
| `GET /health` | none | | `{ ok, uptime, sessions: { total, conference, standalone, live }, viewers }`, counts only. 503 when LiveKit is down. |
| `GET /rooms/:name` | none | | One room: the `/rooms` fields plus `broadcasting`, `headless`, `watermark` and `boostSummary`. 404 when gone. |
| `POST /rooms` | session+ban, 12/5 min | `{ title*, description, backgroundImage, visibility, language, mode, tags, boost: { enabled, minBoostUsd, creatorPayoutAccount, goal?: { title, targetHbd*, position? } } }` | 201 `{ room, token, isPremium }`. A `goal` (the create form's Boosts step) is checked like `PATCH /rooms/:name/boost`'s, a bad one is 400 before any room exists. The caller is the host and gets a publish token. A free host creating a `standalone` room who already went live in the last 24 h gets 429 `{ error: 'daily_stream_limit', message, retryAt }`. |
| `POST /rooms/:name/join` | session+ban | `{ delivery?: 'webrtc'\|'hls', hlsCapable? }` | `{ token, roomName, identity, isHost, isPremium, delivery, hlsUrl?, hlsFallback?, liveElsewhere? }`. The host and the approved collab guest get publish rights. A host already connected from another device gets the identity `<user>~watch` and `liveElsewhere: true`. |
| `POST /rooms/:name/listen` | optional session, 60/5 min | `{ displayName?, silent?, delivery?, hlsCapable? }` | `{ token, roomName, identity, isHost: false, isGuest, isPremium: false, delivery, hlsUrl?, hlsFallback? }`. Without a session the identity is `guest-<12 chars>` and the participant name is `displayName`; with a valid session it is the Hive account, and the name is the account too (`displayName` is ignored). `silent: true` gives a read-only `obs-*` identity (OBS browser source). 403 for `hive-internal` rooms and banned guest IPs. 409 when the WebRTC guest cap (`MAX_GUESTS_PER_ROOM`, default 50) is full and HLS is not possible. Token TTL 6 h (12 h for `silent`). |
| `PATCH /rooms/:name/layout` | session+ban, host | `{ layout?, focusedIdentity?, suppressScreenAutoFocus?, chatOpen? }` | `{ layout, focusedIdentity, suppressScreenAutoFocus, chatOpen }`. Stored in metadata (`recordLayout` and the view fields) so the recorder shows what the host sees. |
| `PATCH /rooms/:name/boost` | session, host | `{ enabled?, minBoostUsd?, creatorPayoutAccount?, goal?: { title, targetHbd, position? } \| null, tiers?, alerts?: { sound, tts, ttsMinHbd, readAloud } (readAloud false: no read-aloud messages bought with points), presets?: number[] }` | `{ boost }` (the merged `meta.boost`). `position` is where viewers see the goal bar: `top-right` (the default, also for a goal stored without one), `bottom-right` or `bottom-left` (the corners are a small card), `top` or `bottom` (a band); anything else is 400. |
| `GET /rooms/:name/boost/summary` | none | | `boostSummary`: goal progress, totals and top supporters. |
| `PATCH /rooms/:name/post` | session, host | `{ title?, thumbnail?, description?, tags? }` | `{ post }`, the feed post details of a stream (merged into `meta.post`). |
| `PATCH /rooms/:name/live` | session, host | `{ willPublishVod?, portrait? }` | `{ liveAt, willPublishVod, portrait }`. Stamps the go-live time once (server clock) and counts the stream for the free daily limit. 409 for OBS-driven rooms. A free host over the limit gets 429 and the room is closed. |
| `PATCH /rooms/:name/broadcast` | session, host | `{ broadcasting* }` | `{ broadcasting }`. Start/Resume set true, Pause sets false; this is what puts a stream in the live feeds. 409 for OBS-driven rooms. |
| `POST /rooms/:name/ingress` | session, host | `{ transcode?: boolean (default true), source?: 'obs'\|'phone' }` | `{ ingressId, whipUrl, streamKey, participantIdentity }`. Creates (or reuses) a LiveKit WHIP ingress that joins the room as `obs-ingress-<room>`; the studio uses it as a source. `source: 'obs'` is Pro (403 `{ error: 'pro_required' }`); with the GPU relay on for the host, its `whipUrl` is `${PUBLIC_WHIP_BASE}/studio/<room>/<streamKey>` (see GPU relay for OBS). `'phone'` (a phone or tablet screen app such as VDO.Ninja or Larix Screencaster) is free. `transcode` re-encodes to VP8 so every browser can decode it. The phone source is ONE ingress per host (`phone-<host>`, forwarded without transcoding: full resolution, ~0.05 s, almost no CPU; a Firefox without H.264 can't show it): the same address and key for every stream, moved into this room (and into each new room the host creates); 409 while it is sending into another of the host's rooms. An OBS ingress in the room gives way to it and the other way round (one outside feed per room). |
| `DELETE /rooms/:name/ingress` | session, host | | `{ ok: true }`. Deletes the room's OBS ingress; parks the phone's. |
| `PATCH /rooms/:name/vertical` | session, host, 40/min | `{ on, x, w, follow: 'manual'\|'camera'\|'source', track }` | `{ vertical }`. The 9:16 phone crop (fractions of the frame width) kept in `meta.vertical`. |
| `POST /rooms/:name/host` | session+ban, host | `{ newHost* }` | `{ host }`. Conference rooms only (403 for streams); the new host must be in the room. |
| `DELETE /rooms/:name` | session+ban, host | | 204. Ends the room (and, for an OBS stream, its ingress, recordings and WHIP session). A studio room's OBS ingress is deleted and the host's phone ingress parked (`phone-parked-<host>`), so an old address can't stream into an empty room of the same name. |

## Participants and moderation

| Route | Auth | Body | Answer |
|---|---|---|---|
| `PATCH /rooms/:name/participants/:identity/permissions` | session+ban, host | `{ canPublish* }` | `{ identity, canPublish }`. Promote to speaker or demote. In a stream this is the collab guest (one at a time, 409 if another is still there); the approval is kept in `meta.collabGuest` so a reconnect keeps it. |
| `DELETE /rooms/:name/participants/:identity` | session+ban, host or mod | | 204, kicks the participant. |
| `POST /rooms/:name/participants/:identity/ban` | session+ban, host or mod | | 204. Guests only (`guest-*`): bans their IP for this room and removes their chat lines. Hive accounts are banned platform-wide in `embed-users`. |
| `PATCH /rooms/:name/mods/:username` | session+ban, host | `{ isMod* }` | `{ mods }`, stored in `meta.mods`. Only Hive accounts can be mods. |

## Chat backlog

Chat itself travels on the LiveKit data channel (topic `chat`). These routes keep
the last lines so a viewer who joins late (or watches over HLS) sees them, and so
the VOD can replay them.

| Route | Auth | Body | Answer |
|---|---|---|---|
| `GET /rooms/:name/chat?limit=` | optional session, 60/min | | `{ messages }`, newest backlog (default size 300, `CHAT_BACKLOG_SIZE`). Lines of since-suspended accounts are dropped. 403 for `hive-internal` rooms without a session. |
| `POST /rooms/:name/chat` | session OR LiveKit room token, 30/20 s | `{ text*, timestamp?, identity?, name?, livekitToken? }` | 201 (new) or 200 (duplicate) `{ ok: true }`. Guests can chat: they prove their identity with the room token they got from `/listen` (`livekitToken`). The stored name is never the body's `name` (kept only so older clients validate): a session line is named after the account, a guest line after the name in its room token. A member of the room's channel: the line carries `member: { color, badgeName, months }` and a `{ type: 'chat-member', id, identity, member }` message goes on the `chat` topic. Members-only chat on (`meta.membersOnlyChat`): 403 `code: 'members_only'` for anyone but members, the host and moderators. |
| `DELETE /rooms/:name/chat/:id` | session, host or mod, 60/min | | 204, and a `{ type: 'chat-delete', id }` message on the `chat` topic. |

## Polls, predictions and points

One poll or prediction runs per room at a time. A poll has 2 to 4 options and one
vote per Hive account. A prediction has 2 outcomes; viewers stake 3Speak Points
(not money) and winners split the pot.

**3Speak Points are the checker's** (its `services/points`: balances, the
ledger and the chain log, the 3SP token, awards, quests, the shop, promotions,
transfers, memberships paid with points). This server only counts what happens
in a live room and talks to the checker (`lib/pointsClient.ts`, env
`POINTS_API_URL` + `POINTS_INTERNAL_SECRET`, header `x-points-internal`):

- **Earnings** (`lib/points.ts`, `lib/pointsStreamAwards.ts`): watching a live
  stream 10 a minute (signed-in and connected, WebRTC or HLS, once per
  account), chat 1 a word (at most 20 a message and 50 a minute), streaming 100
  a minute while live with an audience, a raid 500 to the raider and a
  full-time battle 500 to both hosts (once an hour per pair), a boost paid in
  HBD 100 plus 100 per HBD (at most 2,000), and the live awards (collab, watch
  party, peak10, first stream, clip, poll vote, raided, a scheduled event
  started on time). They are summed per account and kind for
  `POINTS_BATCH_MIN` (5) minutes and sent as rows with a stable id to
  `POST /points/internal/earn`, through an outbox (`points-earn-outbox`) that
  keeps every row until the checker answered for it, so a checker that is down
  loses nothing and a resend pays nothing twice. The checker applies the daily
  caps, double points and the award amounts and limits; watch rows carry their
  minutes (`units`) for its live-watching quest. Watching and chat name no
  stream (viewing history stays private).
- **Spends in the room** (`lib/liveSpend.ts`): a points boost
  (`POST /rooms/:name/boosts/points`, at least `POINTS_BOOST_MIN`; 10,000
  points count as 1 HBD for the alert size and the host's minimum; nobody is
  paid and it counts toward no goal or battle) and a prediction stake are spent
  on the checker first (`POST /points/internal/spend` with this server's id, so
  a retry is the same spend), and the room effect plays only once they are
  paid, then `POST /points/internal/complete` (the checker counts the points
  for the channel's supporters there). When the effect cannot happen the points
  come back (`POST /points/internal/refund`). A burn still waiting for Magi
  answers 202 and is followed here (`points-live-waiting`, so a restart picks
  it up); the checker gives back a paid live spend nobody completed within ten
  minutes. A prediction is settled on the checker (`POST /points/internal/settle`:
  the winners split the pot of its stakes, a cancelled or lapsed one gives every
  stake back), and the running predictions are reported every minute
  (`POST /points/internal/polls-live`) so the checker gives back the stakes of
  one a restart lost.
- **Everything else** (balance, wallet, history, daily sign-in, awards config,
  quests, notifications, promote, transfer, the shop, memberships paid with
  points) is a thin proxy (`routes/pointsProxy.ts`): the same method, path,
  query and body go to the checker's own route with `x-points-internal` and
  `x-points-user` (this server's session account; bans checked here first),
  and its answer comes back as it is. The answers are the checker's (its
  routes keep the shapes listed below). `GET /points/spends/:id` also says
  `sent` for a live spend whose effect has not played yet, and carries the
  boost once it has. Checker down: 503 `code: 'unavailable'`.

Every poll change is broadcast on the `poll` data topic, at most about once a second.

| Route | Auth | Body | Answer |
|---|---|---|---|
| `GET /rooms/:name/polls/active` | optional session, 60/min | | `{ poll \| null, myVote?, myStake?, balance? }` |
| `GET /rooms/:name/polls` | none, 30/min | | `{ polls }`, finished polls of the stream (kept a year, for the VOD). |
| `GET /points` | session, 30/min, proxied | | `{ balance }` |
| `GET /users/:account/points` | none, 60/min, proxied | | `{ account, balance, expiresAt, start, ttlDays, earn, boostMin }`, for a wallet or profile page. |
| `GET /users/:account/points/history` | none, 60/min, proxied | `?before=<ms>&limit=` | `{ account, items: [{ id, delta, kind, ref?, at, tx }], next }`, newest first. |
| `GET /points/:channel` | session, 30/min, proxied | | `{ channel, balance }`, the same global balance (older clients). |
| `POST /rooms/:name/boosts/points` | session+ban, 10/min | `{ amount*, message*, displayName?, recipient? }` | 201 `{ boost, balance }`; 400 too few points or below the minimum, 403 own stream, 409 boosts off. |
| `POST /points/daily` | session, 10/min, proxied | | `{ awarded, points, balance }`: the day's sign-in point, and on the first sign-in of a day the `streak`, `week5` and `anniv` awards. |
| `GET /points/notifications` | session, 60/min, proxied | `?limit=` (1..50, default 30) | `{ items: [{ id, kind, points, count, kinds?, from?, ref?, at }] }`: the signed-in account's earnings of the last 30 days for 3Speak's notification bell, newest first (the checker's notify.js). Positive ledger rows only (no spends, no `expire`). The quiet kinds (watch, chat, stream, login, vodtime, listen, first5) are one item per UTC day, kind `activity`, id `activity:<YYYY-MM-DD>`, `kinds: { <kind>: points }`; each incoming `transfer` is its own item (the ledger row id, `from` the sender); every other kind is one item per UTC day (id `<kind>:<YYYY-MM-DD>`, `ref` when it is one row). `at` (ISO) is the item's newest row; what was seen is kept by the checker, not here. 400 not a Hive account. |
| `GET /points/awards/config` | none, cached 300 s, proxied | | `{ login, rank, remix, remixPerDay, kinds: { <kind>: amount \| { amount?, perUnit?, maxPerDay?, perDay?, maxEver?, perHbd?, max?, minViewers?, amounts? } }, double: { factor }, quests: { points, perWeek }, transfer: { min, max }, memberships }` (`transfer`: points can be sent between accounts; `memberships`: true when the checker takes memberships paid with points) |
| `GET /points/events` | none, cached 60 s, proxied | | `{ double: { active, until?, next? } }` (ISO times). |
| `GET /points/quests` | none, 60/min, proxied | `?user=<account>*` | `{ week: 'YYYY-Www', quests: [{ id, kind, target, progress, done, points: 300, title_key }] }`; a done quest not paid yet pays on this read. 400 not a Hive account. |
| `POST /points/pwa` | session, 5/min, proxied | | 200 `{ awarded: true, points: 50, balance }`; 409 claimed already. Once ever, claimed by the installed app. |
| `GET /points/promote/quote` | none, cached 300 s, proxied | | `{ per24h, maxDays: 7, enabled }`: what promoting a 3Speak video costs (`PROMOTE_POINTS_PER_24H`, 5,000 a day); `enabled` while the checker takes promotions. |
| `POST /points/promote` | session+ban, 10/min, proxied | `{ author*, permlink*, days*: 1..7, burnTx? }` | 201 `{ promotedUntil, balance }`; 202 `{ pending, spendId }` (poll `GET /points/spends/:id`, which then carries `promotedUntil`); 400 `code: 'too_long', maxDays` or `'insufficient'`; 409 `code: 'ineligible', reason` (the checker's), or `'failed'` when the checker turned the booking down ("Your points are back."); 428 `code: 'sign', op`; 503 checker unreachable. |
| `POST /points/transfer` | session+ban, 10/min, proxied | `{ to*, amount*: 1..10,000,000, post?: '<to>/<permlink>', burnTx? }` | 201 `{ balance, to, amount }`; 202 `{ pending, spendId }`; 400 `code: 'invalid'` (yourself, no such account, a tip not to the post's author) or `'insufficient'`; 428 `code: 'sign', op` (the Magi `transfer` for the wallet); 503 Hive or Magi unreachable. |
| `POST /rooms/:name/polls` | session+ban, host, 20/5 min | `{ kind?: 'poll'\|'prediction', question*, options*, durationSec*, membersOnly? }` | 201 `{ poll }`. Polls run 15 to 600 s, predictions up to 1800 s. `membersOnly`: only the channel's members vote or stake (`poll.membersOnly: true`); 409 `code: 'perk_off'` unless the channel's memberships have `perks.polls`. |
| `POST /rooms/:name/polls/:id/vote` | session+ban, 20/min | `{ option* }` | `{ poll, myVote }`; 403 `code: 'members_only'` on a members-only poll for a non-member. |
| `POST /rooms/:name/polls/:id/stake` | session+ban, 20/min | `{ option*, amount* }` | `{ poll, myStake, balance }`; 403 `code: 'members_only'` as for votes. |
| `POST /rooms/:name/polls/:id/end` | session+ban, host, 30/min | | `{ poll }` |
| `POST /rooms/:name/polls/:id/resolve` | session+ban, host, 30/min | `{ winner*: 0\|1 }` | `{ poll }` (prediction only). While stakes still wait to be confirmed the result is held: `status: 'locked'` with `settling`, paid out once they are in (at most 5 minutes). 409 when a different result was given already. |
| `POST /rooms/:name/polls/:id/cancel` | session+ban, host, 30/min | | `{ poll }` |

`poll` is a `PollView`: `{ id, room, host, kind, question, options: [{ label, votes, points? }], total, pot?, waiting?, settling?, status: 'open'|'locked'|'closed'|'resolved'|'cancelled', createdAt, endsAt, endedAt?, offset, winner? }`.
`points` and `pot` include stakes whose points are not confirmed yet; `waiting` says how many that are. `settling` is the outcome the host gave while they are.

## Points shop

The shop is the checker's (its `services/points/shop*.js`): `POST /points/shop/buy`
and every other shop route below are proxied (see above), for the live items
too. What a live item does IN the room is this server's (`lib/liveShop.ts`,
`routes/liveShop.ts`): the checker asks, with `x-points-internal`,

- `GET /points-live/rooms/:name`: 200 `{ host, readAloud?: false }` when the
  room is live (`readAloud: false` when the host set
  `boost.alerts.readAloud: false`), 404 otherwise (and without the secret);
- `POST /points-live/effect` `{ actions: [...] }` (at most 20), run in order:
  `{ do: 'line', room, line }` a system chat line (backlog too),
  `{ do: 'send', room, topic, data, required? }` room data on `chat`, `boost`,
  `poll`, `rewards` or `bounty` (503 when a `required` one did not reach the
  room: the checker refunds), `{ do: 'pin', room, pin }` the room's
  `pinnedChat`, `{ do: 'extra', user, extraMs }` bought stream minutes for a
  running OBS stream. 400 for anything else.

Hosts handle what viewers bought in their room here (suggested polls, the
reward queue, bounties): the host check is this server's, the orders are read
and finished on the checker (`/points/internal/shop/*`). Bought stream minutes
for the free cap come from `GET /points/internal/stream-extra?user=` (0 when
the checker cannot say).

Items (the checker's; prices change with `SHOP_<NAME>` in its env):

| Item | Price | Fields | What happens |
|---|---|---|---|
| `highlight` | 500 | `room*, text*` (200) | A chat line that stands out, pinned on top for a minute (`pinnedChat` in the room metadata; chat system kind `highlight`). |
| `readaloud` | 1,000 | `room*, text*` (200) | `{ type: 'readaloud', sender, message }` on the `boost` topic; the stream reads it aloud. 409 `off` when the host set `boost.alerts.readAloud: false`. |
| `suggestpoll` | 2,000 | `room*, question*, options*` (2 to 4) | Held 30 minutes for the host (`poll` topic `poll-suggestion`). Accept runs it; reject, no answer or the stream ending refunds. 3 open per viewer and stream. |
| `reward` | the host's | `room*, rewardId*, input?` | One of the host's channel rewards, queued for the host (`rewards` topic, chat system kind `reward`). Held 24 hours: done keeps it spent, refund or no answer gives it back. |
| `bounty` | 100 and up | `room*, amount*, text` (new) or `bountyId` (add to one) | Viewers pool points on a challenge (`bounty` topic). Done pays every pledge to the host; declined or 6 hours without an answer gives them back. 5 open per stream. |
| `stickers` | 1,000 | `channel*` | The channel's sticker set, for good (`GET /points/shop` `stickers`; chat shows `:st-<id>:` big for owners). |
| `minutes` | 10,000 | | 30 more minutes past the free stream cap, for today (UTC), 4 a day; not for Pro. A running OBS stream gets them at once; the free VOD records that long. |
| `cosmetic` | 2,000 to 10,000 | `id*, to?` | A chat name colour, badge, avatar frame or profile theme (`cosmetics` in `GET /points/shop`), for yourself or a gift. |
| `proday` | 20,000 | `to?` | 24 hours of Pro (`embed-users` `premium_source: 'points'`, `premium_expires_at`), from the end of a pass or trial still running. 409 `already_pro` for Pro from a subscription or given by hand. |
| `audiolong` | 5,000 | | One free audio upload 20 minutes past the cap, within 30 days (`audio_length_grants`, used up by snapieaudio). 3 open at most; not for Pro. |
| `streakfreeze` | 1,000 | `day*` | A missed sign-in day of the last 14 keeps the streak (not the 5-of-7 week). 2 a month. |
| `request` | 1,000 and up | `creator*, text*` (300), `amount*` | Held for the creator 14 days. Delivered (a post of theirs), the asker approves or it is paid in 7 days; declined, taken back or never delivered comes back. |
| `spotlight` | 20,000 and up | `author*, permlink*, bid*` | A bid for next ISO week's home spotlight, at least the top bid + 1,000. The top bid stays and lower ones come back at once; when the week starts the checker books the winner (`spotlight` grant), or it comes back. |
| `publishslot` | 25,000 | `kind*: 'video'\|'short'` | Checker: one more publish of that kind within 24 hours. |
| `story48` | 2,000 | `author*` (you), `permlink*` | Checker: your live Story kept 48 hours. |
| `storyfreeze` | 1,000 | `day*` | Checker: a missed Story day keeps the Story streak (2 a month). |
| `premierefront` | 500 | `owner*, permlink*` | Checker: your name in the premiere's front row. |
| `encode` | 5,000 | `author*` (you), `permlink*` | Checker: your waiting video encodes first. |

Prices and items are the checker's (`SHOP_<NAME>` there).

| Route | Auth | Body | Answer |
|---|---|---|---|
| `GET /points/shop` | none, cached 300 s, proxied | | `{ items: { <item>: { enabled, price?, min?, max?, ... } }, stickers, cosmetics: { <id>: { kind, price } }, supporterMin }` |
| `POST /points/shop/buy` | session+ban, 20/min, proxied | `{ item*, burnTx?, ...the item's fields }` | 201 `{ order, balance }` (`order.status` `done` or `held`, `order.result`); 202 `{ pending, spendId, orderId }` (poll `GET /points/spends/:id`, which then carries `order`); 400 `invalid` or `insufficient`; 403, 404 (no such item, off, stream not live), 409 (the item's code, or "Your points are back."), 429 a limit; 428 `code: 'sign', op`. |
| `GET /points/shop/orders` | session, proxied | `?item=` | `{ orders }`, your last 50. |
| `GET /points/shop/orders/:id` | session, proxied | | `{ order }`; 404 not yours. |
| `GET /rooms/:name/poll-suggestions` | none | | `{ suggestions: [{ id, from, question, options, at }] }` |
| `POST /rooms/:name/poll-suggestions/:id/accept\|reject` | session, host or mod, 30/min | `{ durationSec? }` (15..600, default 60) | accept 201 `{ poll }`; reject `{ ok }` (refunded). |
| `GET /channels/:owner/rewards` | none, cached 30 s, proxied | | `{ rewards: [{ id, title, cost, prompt, enabled }] }` |
| `PUT /channels/rewards` | session+ban, 20/min, proxied | `{ rewards*: [{ id?, title*, cost*: 100..1,000,000, prompt?, enabled? }] }` (12 at most) | `{ rewards }`, your channel's, saved whole. |
| `GET /rooms/:name/rewards/queue` | session, host or mod | | `{ queue: [{ id, from, rewardId, title, cost, input?, at }] }` |
| `POST /rooms/:name/rewards/:id/done\|refund` | session, host or mod, 60/min | | `{ ok }` |
| `GET /rooms/:name/bounties` | none | | `{ bounties: [{ id, text, total, backers, createdBy, ... }] }`, open ones. |
| `POST /rooms/:name/bounties/:id/done\|decline` | session, host, 30/min | | `{ bounty }` |
| `GET /points/stream-extra` | session (the OBS dock's too), proxied | | `{ extraMs }`, bought for today's streams. |
| `GET /points/streak` | session, proxied | | `{ run, today, missed: ['YYYY-MM-DD'], freezesLeft, perMonth }` |
| `GET /points/audio-grants` | session, proxied | | `{ grants: [{ extraSeconds, expiresAt }] }` |
| `GET /users/:account/cosmetics` | none, cached 60 s, proxied | | `{ owned, equipped: { color?, badge?, frame?, theme? }, stickers: [channel] }` |
| `PUT /points/cosmetics` | session+ban, 30/min, proxied | `{ color?, badge?, frame?, theme? }` (an id you own, or null) | the same as above, yours. |
| `GET /channels/:owner/supporters` | none, cached 60 s, proxied | `?month=YYYY-MM` | `{ month, top: [{ user, points }], badges: [user], min }` |
| `GET /points/supporters` | none, cached 300 s, proxied | `?month=YYYY-MM` | `{ month, top: [{ user, points, channels }] }`, who spent most on others. |
| `GET /points/requests` | session, proxied | `?role=from\|creator` | `{ requests: [{ id, from, creator, text, points, state, permlink?, at, until? }] }` |
| `GET /channels/:owner/requests` | none, cached 60 s, proxied | | `{ requests }`, open and delivered ones. |
| `POST /points/requests/:id/deliver\|decline\|approve\|cancel` | session+ban, 30/min, proxied | `{ permlink }` (deliver) | `{ request }`; 403 not yours to do, 409 the wrong state. |
| `GET /points/spotlight` | optional session, proxied | | `{ week, endsAt, min, step, top: { bid, user, author, permlink, mine } \| null }` |

## Channel memberships

The checker is the source of truth. This server reads its `/memberships/*`
routes (`MEMBERSHIPS_API_URL`, cached 60 s; empty = off: no member data,
everything as before) for the live room: a member of a room's channel (its
host) chats with the channel's member colour (it wins over a bought colour in
that room) and a badge with their months; the host can make the chat and single
polls members-only; a new member gets a
`system: { kind: 'member', from, badge?, months }` line in the channel's live
rooms when `perks.newMemberAlert` is on.

What a channel offers, member emotes, the member shop discount and paying for a
membership, a paid playlist or a post with points are the checker's: the routes
below marked proxied go there (see above) and answer as the checker does.

| Route | Auth | Body | Answer |
|---|---|---|---|
| `GET /channels/:owner/membership` | optional session, 60/min, proxied | | `{ enabled: false }`, or `{ enabled: true, channel, color, badgeName, perks, shopDiscountPct, offers: [{ offerId, asset, intervals, points }], you: { member, look, discountPct } \| null }` |
| `PUT /rooms/:name/members-only` | session+ban, host, 20/min | `{ chat* }` | `{ membersOnlyChat }` (room metadata `membersOnlyChat`); 409 `code: 'perk_off'` without `perks.chatOnly`; 404 `code: 'off'`. |
| `POST /points/memberships/join` | session+ban, 10/min, proxied | `{ channel*, offerId*, interval*, approveTx?, payTx? }` | 201 `{ payment, balance, message }`; 202 `{ pending, spendId }` (poll `GET /points/spends/:id`, ids `mp-`, `type: 'membership'`); 409 `code: 'token_required'` while the token is off, `'not_points'`, `'busy'`, `'used'`; 400 `'invalid'`, `'own'`, `'insufficient'`; 404 `'not_found'`, `'no_offer'`, `'off'`; 428 `code: 'sign'`. |
| `POST /points/playlists/buy` | session+ban, 10/min, proxied | `{ channel*, playlistId*, approveTx?, payTx? }` | as above (`type: 'playlist'`; the price is the one in the channel's `paidPlaylists`), plus 403 `code: 'members_only', channel, join: true` for non-members and 409 `'already_bought'` (checker `GET /memberships/purchases`). |
| `POST /points/posts/buy` | session+ban, 10/min, proxied | `{ author*, permlink*, approveTx?, payTx? }` | as above (`type: 'post'`, `author`, `permlink`): one members-only post its author sells once (checker `GET /memberships/posts/:author/:permlink`), for anyone but the author, the price to the author at once; 404 `code: 'not_for_sale'`, 400 `'own'`, 409 `'already_bought'`. |

## Raids

A host sends their viewers to another live stream after a countdown
(`RAID_COUNTDOWN_SEC`, default 10). Limits: one raid per host per
`RAID_COOLDOWN_MIN` (default 10), one incoming raid per stream per 2 minutes.
Unlisted and Hive-only streams are not targets.

| Route | Auth | Body | Answer |
|---|---|---|---|
| `GET /rooms/:name/raid/targets` | session, host, 20/min | | `{ targets, cooldownUntil }` |
| `GET /rooms/:name/raid` | none, 60/min | | `{ raid \| null }` |
| `POST /rooms/:name/raid` | session+ban, host, 20/10 min | `{ target* }` (room name) | 201 `{ raid }` with `{ id, from, target, viewers, endsAt, endsInMs }`. 403 when the target does not take raids. |
| `DELETE /rooms/:name/raid` | session, host, 20/min | | 204, sends `raid-cancel`. |
| `GET /raids/settings` | session, 30/min | | `{ acceptRaids }` |
| `PUT /raids/settings` | session+ban, 20/min | `{ acceptRaids* }` | `{ acceptRaids }` |

## Battles

Two browser-studio streams split the screen for 180, 300 or 600 s; the boosts each
side gets in that window decide the winner. Each side keeps its own boosts. The same
`battle` object is written into the metadata of both rooms. OBS streams cannot battle.

| Route | Auth | Body | Answer |
|---|---|---|---|
| `GET /battles/candidates` | session, 60/min | | `{ streams: [{ room, host, title, thumbnail }], durations }` |
| `GET /battles/:room` | none | | `{ battle }` |
| `POST /battles/:room/invite` | session+ban, 10/min | `{ opponent*, durationSec* }` | 201 `{ battle }`. The invite waits 60 s. `opponent`: a room name, or a host's account (their listed stream only). |
| `POST /battles/:room/respond` | session+ban, 20/min | `{ accept* }` | `{ battle }` |
| `POST /battles/:room/end` | session, 20/min | `{ reason?: 'ended'\|'dropped' }` | `{ battle }`. `dropped` only after the other host has been gone 30 s. |
| `POST /battles/:room/settle` | session, 20/min | | `{ battle }`, decides the winner once the settle time has passed. |
| `POST /battles/:room/link` | session, 20/min | | `{ token, room, host, identity }`: a hidden, subscribe-only token (`obs-battle-*`) for the other room, so the studio can draw the opponent. |

Errors carry `{ code, message }`.

## Live captions

Off unless `CAPTIONS_ENABLED=true`. The host's browser sends its own mic to the
speech server and publishes the text on the `captions` data topic; this server only
hands out slots (at most `CAPTIONS_MAX_STREAMS` at once).

| Route | Auth | Body | Answer |
|---|---|---|---|
| `GET /captions/status` | none | | `{ enabled, max, active, available }` |
| `POST /rooms/:name/captions/start` | session+ban, host, 12/min | `{ lang? }` (default `en-us`) | `{ ok, lang, renewInSec: 30, expiresInSec, enabled, max, active }`. Call again every 30 s to renew. 503 `reason: 'disabled'`, 429 `reason: 'full'`, 409 `reason` held by another session. Sets `meta.captions = { lang }`. |
| `POST /rooms/:name/captions/stop` | session+ban, 12/min | | `{ ok: true }` |

## Recording, VOD and podcast

| Route | Auth | Body | Answer |
|---|---|---|---|
| `POST /rooms/:name/record/start` | session+ban, host | `{ mode?: 'audio'\|'video', layout?, publish?, download? }` | `{ egressId, status: 'recording', mode, layout, filepath }`. Recording is Pro, with one exception: a free host may record a standalone stream with `publish: true` (capped at 30 min, no download). A standalone stream records the host's program track straight to MP4. 409 when already recording. |
| `PATCH /rooms/:name/record/layout` | session+ban, host | `{ layout* }` | `{ egressId, layout }`, video recordings only. |
| `POST /rooms/:name/record/stop` | session+ban, host | | `{ egressId, status: 'publishing'\|'stopped', mode, layout, duration, publishStatusUrl?, downloadUrl? }`. With `publish`, the server uploads the file itself as the VOD of the announcement post (embed row `{ owner: host, permlink: roomName }`). |
| `GET /rooms/:name/record/publish-status` | none | | `{ status: 'uploading'\|'processing'\|'published'\|'failed', progress, updatedAt, failed }` |
| `GET /rooms/:name/record/file/:token` | token in path | | The recorded file (MP4 for video, OGG/MP3 for audio). The token is the capability, valid 1 h after stop. |
| `GET /rooms/:name/record/status` | session+ban | | `{ recording, egressId?, mode?, layout? }` |
| `POST /rooms/:name/record/upload` | session+ban, host | `{ filePath*, duration?, title?, tags? }` | `{ success, permlink, cid, playUrl }`. Legacy: uploads an audio recording to `AUDIO_API_URL`. New integrations use the SDK's `onAudioHandoff`. |
| `PATCH /rooms/:name/record/:audioPerm/metadata` | session+ban | `{ title?, description?, tags?, post_permlink? }` | Updates that audio entry on `AUDIO_API_URL`. |
| `POST /rooms/:name/podcast/start` | session+ban, host, Pro, 10/min | | `{ recording: true, startedAt, speakers }`. Audio (conference) rooms only. One track egress per speaker. Off with `PODCAST_RECORDING_ENABLED=false` (503). |
| `POST /rooms/:name/podcast/marker` | session, host, 30/min | `{ title* }` | `{ ok, at }`: a chapter mark (seconds into the recording). |
| `POST /rooms/:name/podcast/stop` | session, host, 10/min | | An episode: `{ token, room, title, status, durationSec, createdAt, mixUrl, tracks: [{ identity, offsetSec, url }], chapters }`. One MP3 mix plus a file per speaker. |
| `GET /rooms/:name/podcast/status` | session | | `{ recording, startedAt?, speakers?, chapters? }` |
| `GET /podcast/recordings` | session | | `{ recordings }`, the caller's episodes of the last day. |
| `GET /podcast/files/:token/:file` | token in path, 60/min | | The mix or a speaker file. Kept one day. |

## Restream to YouTube, Twitch or a custom server

| Route | Auth | Body | Answer |
|---|---|---|---|
| `POST /rooms/:name/stream/start` | session+ban, host, Pro | `{ platform*: 'youtube'\|'twitch'\|'custom', streamKey*, backgroundImageUrl?, videoEnabled? }` | `{ egressId, status: 'streaming', platform }`. For `custom` the stream key is the whole `rtmp://` or `rtmps://` URL, the platform's server address and key (Restream.io, Kick, ...); it must resolve to a public address, else 400. 402 for non-Pro, 409 already streaming. |
| `POST /rooms/:name/stream/stop` | session+ban, host | | `{ egressId, status }` |
| `GET /rooms/:name/stream/status` | session+ban | | `{ streaming, egressId }` |

## DVR, clips, highlights and rewind

The DVR is a second egress (2 s HLS segments) that keeps the last `DVR_BUFFER_SEC`
(default 600) on disk while a Pro host is live. Off with `DVR_ENABLED=false`.

| Route | Auth | Body | Answer |
|---|---|---|---|
| `POST /rooms/:name/dvr/start` | session+ban, host, Pro | | `{ status: 'recording', egressId }`. Idempotent. 402 for non-Pro, 503 when disabled. |
| `POST /rooms/:name/dvr/stop` | session+ban, host | | `{ status: 'stopped' }` |
| `GET /rooms/:name/dvr/status` | none | | `{ recording }`: show the Clip button only when true. |
| `POST /rooms/:name/dvr/clip` | optional session, 6/min | | `{ path: '/dvr/clips/<file>.mp4', clip? }`. Any viewer can clip the last 30 s. A signed-in clipper is credited and the clip is kept (`clip`). |
| `GET /dvr/clips/:file` | none | | The MP4. Kept `CLIP_KEEP_HOURS` (48), at most `CLIPS_DIR_MAX_MB` on disk. |
| `GET /rooms/:name/highlights` | session, 60/min | | `{ room, host, isHost, liveAt, moments, clips }`. The host sees the chat and boost spikes (`moments`) and every kept clip; others see their own clips. While DVR runs, each moment cuts an automatic clip (`source: 'auto'`). |
| `GET /clips/mine` | session, 60/min | | `{ clips }` |
| `POST /clips/:id/vertical` | session (host or clipper), 6/min | | `{ clip }` with `vertical.path`: a 9:16 copy cut with the host's phone crop, for a Short. 400 when the stream had no crop. |
| `DELETE /clips/:id` | session (host or clipper), 30/min | | `{ deleted: true }` |
| `GET /rooms/:name/dvr/rewind` | optional session, 30/min | | `{ available, playlist?, windowSec?, liveAt? }`. `playlist` is an HLS URL viewers can seek in. 401 `login_required` for Hive-only rooms. |
| `GET /rooms/:name/dvr/hls/:token/:file` | token in path, 600/min | | `live.m3u8` or a `.ts` segment of the rewind playlist. The token is an hourly HMAC. |

A clip is `{ id, room, host, clipper, source: 'viewer'|'host'|'auto', path, offsetSec, durationSec, reasons, vertical: { available, path }, createdAt, expiresAt }`.

## HLS for large audiences

| Route | Auth | Answer |
|---|---|---|
| `GET /rooms/:name/hls/:file` | none, no limit | `live.m3u8` (cache 1 s) or a `.ts` segment (cache a day, immutable). 404 `starting` until the first playlist exists. For an OBS stream whose GPU relay box sends several qualities, `live.m3u8` is a master playlist over `v0.m3u8` (1080p) and `v1.m3u8` (720p), and `v2.m3u8` when a box sends three (same caching); those are 404 (no-store) while the stream's HLS comes from this server. |

`/join` and `/listen` decide the delivery. See the integrator guide, "HLS delivery".

## Boosts

Boosts are HIVE or HBD transfers to `BOOST_PLATFORM_ACCOUNT` with a JSON memo. The
server watches Hive (`startBoostListener`), validates, pays the host (or the collab
guest) minus `BOOST_PLATFORM_FEE_PERCENT`, refunds what it cannot place, and sends a
`boost` data message to the room.

| Route | Auth | Body | Answer |
|---|---|---|---|
| `GET /boosts/config` | none | | `{ enabled, platformAccount, feePercent }` |
| `GET /boosts/ledger?room=*` | none | | One room's ledger entries kept in memory (400 without `room`): `{ id, txId, opIndex, room, sender, message, displayName?, amount, asset, usdAmount?, payoutRecipient?, feeAmount?, payoutAmount?, rejectReason?, ... }` |
| `POST /boosts/ingest` | `x-admin-key: BOOST_INGEST_KEY` | `{ txId, opIndex, blockNum, timestamp, to, amount, memo }` | 202 `{ accepted: true }`. Manual reconciliation only; disabled (403) when the key is empty, 503 when boosts are off. |

## Templates, OBS (headless streams) and the streaming secret

A template is a saved "go live" setup (at most 20 per user). OBS streams to
`${PUBLIC_WHIP_BASE}/<owner>/<slug>` with the user's streaming secret as Bearer
Token; the server then creates the room, joins the ingress as the host, starts
VOD/DVR, posts the Hive announcement and ends it all when OBS stops. OBS is Pro.
Errors carry `error`: `invalid_input` 400, `not_found` 404, `name_taken` 409,
`live` 409, `limit_reached` 409, `storage_unavailable` 503.

| Route | Auth | Body | Answer |
|---|---|---|---|
| `GET /templates` | session+ban | | `{ templates, whipBase, chatOverlayKey }` |
| `POST /templates` | session+ban, 30/5 min | template fields | 201 `{ template }` |
| `PATCH /templates/:id` | session+ban, 60/5 min | any template fields (nested objects merge) | `{ template }`. A rename while live is 409 `live`. |
| `DELETE /templates/:id` | session+ban | | `{ ok: true }` |
| `GET /templates/:id/status` | session+ban | | `{ state, room, startedAt, capSeconds, ingress, announced, lastEnd? }` (`state: 'idle'` when not live). |
| `GET /stream-secret` | session+ban, 30/5 min | | `{ secret }` (created on first call). |
| `POST /stream-secret/reset` | session+ban, 10/5 min | | `{ secret }`. Running streams keep going. |
| `GET /overlay/:key` | key in path, 120/min | | `{ live, room }`, for the OBS chat overlay (browser dock). |
| `POST /whip/:owner/:slug` | `Authorization: Bearer <streaming secret>`, 10/min | SDP offer (`application/sdp`) | 201 SDP answer, `Location: /whip/s/<token>`. A template that is live: OBS coming back after a drop or its DELETE continues the same room, else 409. |
| `PATCH /whip/s/:token` | token in path, 120/min | trickle ICE | proxied to the ingress |
| `DELETE /whip/s/:token` | token in path, 30/min | | 200; the token is dead. A live stream ends 10 s later (2 minutes when its media had already stopped) unless OBS connects again; anything else ends now. |

Template fields: `name*, title*, description, thumbnail (http(s) URL), tags (max 10), language, visibility, boost: { enabled, minBoostUsd, creatorPayoutAccount }, recording: { publishVod, allowClips }, announce: { enabled, community, communityTitle, declineRewards, rewardPowerup, beneficiaries }`. The answer adds `id, owner, slug, whipUrl, createdAt, updatedAt, lastLiveAt`.

## GPU relay for OBS (optional)

Off unless `GPU_RELAY_MODE` is set (see the integrator guide). Status and warm
answer every signed-in user; `eligible: false` means the relay is not for them.

| Route | Auth | Body | Answer |
|---|---|---|---|
| `GET /gpu-relay/status` | session (also the OBS dock), 60/min | | `{ enabled, eligible, state, since, gpu, location, encoder, error, idleMinutesLeft, region }`; `state`: `off \| idle \| starting \| ready \| live \| failed` (`live` only while the caller's own stream goes through the box, which other streamers may share); `region`: `eu \| us \| asia`, `any` without regions. |
| `POST /gpu-relay/warm` | session (also the OBS dock), 10/min | | The same answer; if the caller is eligible and has no box, puts them on a box in their region with room, else rents one there (region from the caller's address). |
| `GET /gpu-relay/node/:file` | none, 60/min | | The box's setup files (`bootstrap.sh`, `transcode.sh`, `nvenc_onegpu.c`, `watchdog.sh`, and the sender's source: `sender-main.go`, `sender-go.mod`, `sender-go.sum`); 404 while the relay is off. |
| `POST /gpu-relay/node/ready` | `Authorization: Bearer <node token>`, 30/min | `{ node, encoder, note?, cache?, zerocopy?, sessions?, layers? }` | `{ ok: true }`; 404 unknown node, 401 wrong token. `cache`: what a home's volume did for the setup (`none`, `hit`, `filled`); `zerocopy`: `1` when the all-GPU path passed its test; `sessions`: GPU encodes the box runs at once (up to 12 counted); `layers`: how many qualities it sends per stream (`2`: 1080p and 720p; `3` adds 360p), else `1`. |
| `PUT /gpu-relay/feed/:rid/:file` | `Authorization: Bearer <node token>`, 1500/min | the raw file (playlists 64 KB, segments three times 2 s of the best quality, at least 4 MB) | The box's HLS files of one template stream: `master.m3u8`, `v0.m3u8` to `v2.m3u8`, and `<8 hex>_<0-2>_<number>.ts` segments. A playlist may only name the stream's own files; a segment must be MPEG-TS. 204; 400 other names, a playlist naming anything else or a segment that is not MPEG-TS, 401 wrong token, 404 no such leg (or the studio's OBS source: the box stops uploading), 413 too large, 429 over the stream's upload budget (about three times what its qualities carry), 507 the server's disk nearly full. |
| `POST /gpu-relay/node/heartbeat` | `Authorization: Bearer <node token>`, 30/min | `{ node, instance?, streaming? }` | The box's watchdog, every minute. `{ keep: true, instance }`, or `{ keep: false, reason }` and the box destroys itself (`reason`: `relay_off` 410, `unknown_node` 404, `denied` 401, `other_box` or `ending` 410). 503 while the API is still loading its records. |
| `POST /whip/_relay/:rid` | `Authorization: Bearer <node token>`, 30/min | SDP offer (`application/sdp`), `?enc=nvenc\|x264&layers=1\|2\|3` | 201 SDP answer from the ingress (public UDP candidates first), `Location: /whip/_relay/<rid>`. `layers` > 1: a simulcast offer (the first RID is the best quality). 409 when the stream takes one quality only (the studio's OBS source, or an ingress that re-encodes). |
| `DELETE /whip/_relay/:rid` | `Authorization: Bearer <node token>`, 30/min | | 200; ends the box's leg, not the stream. |
| `POST /whip/studio/:room/:key` | the room's stream key in the path, 10/min | SDP offer (`application/sdp`) | The studio OBS source's address when the relay is on for the host (`POST /rooms/:name/ingress` hands it out). 201 SDP answer. Through the host's ready box: `Location: /whip/studio/s/<token>`. Otherwise straight from the ingress, `Location` on the ingress. 404 unknown room or key, 415 not SDP. |
| `PATCH /whip/studio/s/:token` | token in path, 120/min | trickle ICE | passed to the box; 404 unknown token |
| `DELETE /whip/studio/s/:token` | token in path, 30/min | | 200; ends the box's leg |

## Studio overlays

| Route | Auth | Body | Answer |
|---|---|---|---|
| `GET /studio/overlays` | session | | `{ templates }` |
| `PUT /studio/overlays` | session+ban, 30/5 min, 64 KB | `{ templates* }` (at most 12) | `{ templates }` (cleaned). Each is `{ id, name, config: { lowerThird: { name, title }, ticker: { text, speed, position }, countdown: { label, minutes }, brb: { message, music, volume }, fade } }`. |

## Pro (premium)

| Route | Auth | Answer |
|---|---|---|
| `GET /premium/:username` | none | `{ premium, premium_source, premium_expires_at, testing_started, testing_available, testing_hours }`. Cached 60 s. |
| `GET /premium?limit=` | none | `{ count, subscribers: [{ username, premium_source, premium_expires_at }] }` |
| `POST /premium/start-testing` | session+ban, 5/min | `{ ok: true, expiresAt, hours }`. The one-time free trial (`PRO_TESTING_HOURS`, 24). 409 already used or already Pro, 403 when trials are off. |

## Events and presence

| Route | Auth | Body | Answer |
|---|---|---|---|
| `GET /events?status=&host=&limit=` | none (session optional) | | Array of events. Ended events only when `status=ended`; `live` events whose room is gone flip to `ended`. Unlisted events only for their host and attendees (with a session token). |
| `GET /events/:id` | none | | One event. |
| `POST /events` | session | `{ title*, scheduledAt* (future ISO), description, coverImage, tags, visibility: 'public'\|'unlisted' }` | 201 event |
| `PATCH /events/:id` | session, event host | same fields | event (scheduled events only) |
| `DELETE /events/:id` | session, event host | | 204 (cancels, or ends a live one) |
| `POST /events/:id/attend` / `DELETE /events/:id/attend` | session | | `{ attendees, attendeeCount }` |
| `POST /events/:id/start` | session, event host | | `{ event, room, token, isPremium }`: creates a conference room with `meta.eventId` and returns a host token. |
| `GET /presence/:username` | none | | `{ online: false }` or `{ online: true, roomName, roomTitle, role: 'host'\|'speaker'\|'listener' }`; unlisted rooms are left out (`{ online: false }`) |
| `POST /presence/bulk` | none, 20/min | `{ usernames* }` (1 to 50) | `{ [username]: presence }` |

An event is `{ id, title, description, hostUsername, scheduledAt, coverImage, tags, attendees, attendeeCount, status: 'scheduled'|'live'|'ended'|'cancelled', roomName, visibility, createdAt, updatedAt }`.

## Games

Built-in plugins: chess, fast draw, word guess. Game state travels on the `game` data topic.

| Route | Auth | Body | Answer |
|---|---|---|---|
| `GET /games` | none | | the registered game plugins |
| `GET /game-collections` | none | | word collections (for word guess) |
| `GET /rooms/:name/game` | session+ban | | `{ gameId, participants, startedAt, state, boardState, isSpectator, serverTime }` |
| `POST /rooms/:name/game/start` | session+ban, host | `{ gameId*, config? }` | 201 `{ gameId, participants, startedAt }` |
| `POST /rooms/:name/game/action` | session+ban, player | `{ action* }` | `{ ended }` |
| `DELETE /rooms/:name/game` | session+ban, host | | 204 |

## All routes (generated)

`preHandler` lists the Fastify hooks: `requireAuth` = session token,
`checkBan` = suspended accounts refused. Host, mod, Pro and token checks happen
inside the handlers and are described above.

<!-- routes:start (generated by server/scripts/list-routes.ts, do not edit by hand) -->
177 routes.

| Method | Path | preHandler | Rate limit | Query | Body (`*` = required) |
|---|---|---|---|---|---|
| POST | `/auth/challenge` | none | 10 / 1 minute |  | username*: string |
| GET | `/auth/me` | requireAuth | none |  |  |
| POST | `/auth/verify` | none | 15 / 1 minute |  | username*: string, challenge*: string, signature*: string |
| GET | `/battles/:room` | none | none |  |  |
| POST | `/battles/:room/end` | requireAuth | 20 / 1 minute |  | reason: ended\|dropped |
| POST | `/battles/:room/invite` | requireAuth, checkBan | 10 / 1 minute |  | opponent*: string, durationSec*: number |
| POST | `/battles/:room/link` | requireAuth | 20 / 1 minute |  |  |
| POST | `/battles/:room/respond` | requireAuth, checkBan | 20 / 1 minute |  | accept*: boolean |
| POST | `/battles/:room/settle` | requireAuth | 20 / 1 minute |  |  |
| GET | `/battles/candidates` | requireAuth | 60 / 1 minute |  |  |
| GET | `/boosts/config` | none | none |  |  |
| POST | `/boosts/ingest` | none | none |  | txId*: string, opIndex*: number, blockNum*: number, timestamp*: number, to*: string, amount*: string, memo*: string |
| GET | `/boosts/ledger` | none | none | room*: string |  |
| GET | `/captions/status` | none | none |  |  |
| GET | `/channels/:owner/membership` | none | 60 / 1 minute |  |  |
| GET | `/channels/:owner/requests` | none | none |  |  |
| GET | `/channels/:owner/rewards` | none | none |  |  |
| GET | `/channels/:owner/supporters` | none | none |  |  |
| PUT | `/channels/rewards` | requireAuth, checkBan | 20 / 1 minute |  |  |
| DELETE | `/clips/:id` | requireAuth | 30 / 1 minute |  |  |
| POST | `/clips/:id/vertical` | requireAuth | 6 / 1 minute |  |  |
| GET | `/clips/mine` | requireAuth | 60 / 1 minute |  |  |
| GET | `/dock-key` | requireAuth, checkBan | 30 / 5 minutes |  |  |
| POST | `/dock-key/reset` | requireAuth, checkBan | 10 / 5 minutes |  |  |
| GET | `/dock/clips` | requireAuth | 30 / 1 minute |  |  |
| POST | `/dock/session` | none | 20 / 1 minute |  | key*: string |
| GET | `/dvr/clips/:file` | none | none |  |  |
| GET | `/events` | none | none | status: scheduled\|live\|ended\|cancelled, host: string, limit: integer |  |
| POST | `/events` | requireAuth | none |  | title*: string, description: string, scheduledAt*: string, coverImage: string, tags: string[], visibility: public\|unlisted |
| DELETE | `/events/:id` | requireAuth | none |  |  |
| GET | `/events/:id` | none | none |  |  |
| PATCH | `/events/:id` | requireAuth | none |  | title: string, description: string, scheduledAt: string, coverImage: string, tags: string[], visibility: public\|unlisted |
| DELETE | `/events/:id/attend` | requireAuth | none |  |  |
| POST | `/events/:id/attend` | requireAuth | none |  |  |
| POST | `/events/:id/start` | requireAuth | none |  |  |
| GET | `/game-collections` | none | none |  |  |
| GET | `/games` | none | none |  |  |
| PUT | `/gpu-relay/feed/:rid/:file` | none | 1500 / 1 minute |  |  |
| GET | `/gpu-relay/node/:file` | none | 60 / 1 minute |  |  |
| POST | `/gpu-relay/node/heartbeat` | none | 30 / 1 minute |  |  |
| POST | `/gpu-relay/node/ready` | none | 30 / 1 minute |  |  |
| GET | `/gpu-relay/status` | requireAuth | 60 / 1 minute |  |  |
| POST | `/gpu-relay/warm` | requireAuth | 10 / 1 minute |  |  |
| GET | `/health` | none | none |  |  |
| GET | `/overlay/:key` | none | 120 / 1 minute |  |  |
| GET | `/podcast/files/:token/:file` | none | 60 / 1 minute |  |  |
| GET | `/podcast/recordings` | requireAuth | none |  |  |
| GET | `/points` | requireAuth | 30 / 1 minute |  |  |
| POST | `/points-live/effect` | none | none |  | actions*: any[] |
| GET | `/points-live/rooms/:name` | none | none |  |  |
| GET | `/points/:channel` | requireAuth | 30 / 1 minute |  |  |
| GET | `/points/audio-grants` | requireAuth | none |  |  |
| GET | `/points/awards/config` | none | none |  |  |
| PUT | `/points/cosmetics` | requireAuth, checkBan | 30 / 1 minute |  |  |
| POST | `/points/daily` | requireAuth | 10 / 1 minute |  |  |
| GET | `/points/events` | none | none |  |  |
| POST | `/points/memberships/join` | requireAuth, checkBan | 10 / 1 minute |  |  |
| GET | `/points/notifications` | requireAuth | 60 / 1 minute |  |  |
| POST | `/points/playlists/buy` | requireAuth, checkBan | 10 / 1 minute |  |  |
| POST | `/points/posts/buy` | requireAuth, checkBan | 10 / 1 minute |  |  |
| POST | `/points/promote` | requireAuth, checkBan | 10 / 1 minute |  |  |
| GET | `/points/promote/quote` | none | none |  |  |
| POST | `/points/pwa` | requireAuth | 5 / 1 minute |  |  |
| GET | `/points/quests` | none | 60 / 1 minute |  |  |
| GET | `/points/requests` | requireAuth | none |  |  |
| POST | `/points/requests/:id/:action` | requireAuth, checkBan | 30 / 1 minute |  |  |
| GET | `/points/shop` | none | none |  |  |
| POST | `/points/shop/buy` | requireAuth, checkBan | 20 / 1 minute |  |  |
| GET | `/points/shop/orders` | requireAuth | none |  |  |
| GET | `/points/shop/orders/:id` | requireAuth | none |  |  |
| GET | `/points/spends/:id` | requireAuth | 60 / 1 minute |  |  |
| GET | `/points/spotlight` | none | none |  |  |
| GET | `/points/streak` | requireAuth | none |  |  |
| GET | `/points/stream-extra` | requireAuth | none |  |  |
| GET | `/points/supporters` | none | none |  |  |
| POST | `/points/transfer` | requireAuth, checkBan | 10 / 1 minute |  |  |
| GET | `/premium` | none | none |  |  |
| GET | `/premium/:username` | none | none |  |  |
| POST | `/premium/start-testing` | requireAuth, checkBan | 5 / 1 minute |  |  |
| GET | `/presence/:username` | none | none |  |  |
| POST | `/presence/bulk` | none | 20 / 1 minute |  | usernames*: string[] |
| GET | `/raids/settings` | requireAuth | 30 / 1 minute |  |  |
| PUT | `/raids/settings` | requireAuth, checkBan | 20 / 1 minute |  | acceptRaids*: boolean |
| GET | `/rooms` | none | none |  |  |
| POST | `/rooms` | requireAuth, checkBan | 12 / 5 minutes |  | title*: string, description: string, backgroundImage: string, visibility: public\|hive-internal\|unlisted, language: string, mode: conference\|standalone, tags: string[], boost: object |
| DELETE | `/rooms/:name` | requireAuth, checkBan | none |  |  |
| GET | `/rooms/:name` | none | none |  |  |
| PATCH | `/rooms/:name/boost` | requireAuth | none |  | enabled: boolean, minBoostUsd: number, creatorPayoutAccount: string, goal: object\|null, tiers: boolean, alerts: object, presets: number[] |
| GET | `/rooms/:name/boost/summary` | none | none |  |  |
| POST | `/rooms/:name/boosts/points` | requireAuth, checkBan | 10 / 1 minute |  | amount*: integer, message*: string, displayName: string, recipient: string, burnTx: string |
| GET | `/rooms/:name/bounties` | none | none |  |  |
| POST | `/rooms/:name/bounties/:id/:action` | requireAuth | 30 / 1 minute |  |  |
| PATCH | `/rooms/:name/broadcast` | requireAuth | none |  | broadcasting*: boolean |
| POST | `/rooms/:name/captions/start` | requireAuth, checkBan | 12 / 1 minute |  | lang: string |
| POST | `/rooms/:name/captions/stop` | requireAuth, checkBan | 12 / 1 minute |  |  |
| GET | `/rooms/:name/chat` | none | 60 / 1 minute | limit: integer |  |
| POST | `/rooms/:name/chat` | none | 30 / 20 seconds |  | text*: string, timestamp: number, identity: string, name: string, livekitToken: string |
| DELETE | `/rooms/:name/chat/:id` | none | 60 / 1 minute |  |  |
| POST | `/rooms/:name/dvr/clip` | none | 6 / 1 minute |  |  |
| GET | `/rooms/:name/dvr/hls/:token/:file` | none | 600 / 1 minute |  |  |
| GET | `/rooms/:name/dvr/rewind` | none | 30 / 1 minute |  |  |
| POST | `/rooms/:name/dvr/start` | requireAuth, checkBan | none |  |  |
| GET | `/rooms/:name/dvr/status` | none | none |  |  |
| POST | `/rooms/:name/dvr/stop` | requireAuth, checkBan | none |  |  |
| DELETE | `/rooms/:name/game` | requireAuth, checkBan | none |  |  |
| GET | `/rooms/:name/game` | requireAuth, checkBan | none |  |  |
| POST | `/rooms/:name/game/action` | requireAuth, checkBan | none |  | action* |
| POST | `/rooms/:name/game/start` | requireAuth, checkBan | none |  | gameId*: string, config |
| GET | `/rooms/:name/highlights` | requireAuth | 60 / 1 minute |  |  |
| GET | `/rooms/:name/hls/:file` | none | none |  |  |
| POST | `/rooms/:name/host` | requireAuth, checkBan | none |  | newHost*: string |
| DELETE | `/rooms/:name/ingress` | requireAuth | none |  |  |
| POST | `/rooms/:name/ingress` | requireAuth | none |  | transcode: boolean, source: obs\|phone |
| POST | `/rooms/:name/join` | requireAuth, checkBan | none |  | delivery: webrtc\|hls, hlsCapable: boolean |
| PATCH | `/rooms/:name/layout` | requireAuth, checkBan | none |  | layout: speaker\|grid\|single, focusedIdentity: string\|null, suppressScreenAutoFocus: boolean, chatOpen: boolean |
| POST | `/rooms/:name/listen` | none | 60 / 5 minutes |  | displayName: string, silent: boolean, delivery: webrtc\|hls, hlsCapable: boolean |
| PATCH | `/rooms/:name/live` | requireAuth | none |  | willPublishVod: boolean, portrait: boolean |
| PUT | `/rooms/:name/members-only` | requireAuth, checkBan | 20 / 1 minute |  | chat*: boolean |
| PATCH | `/rooms/:name/mods/:username` | requireAuth, checkBan | none |  | isMod*: boolean |
| DELETE | `/rooms/:name/participants/:identity` | requireAuth, checkBan | none |  |  |
| POST | `/rooms/:name/participants/:identity/ban` | requireAuth, checkBan | none |  |  |
| PATCH | `/rooms/:name/participants/:identity/permissions` | requireAuth, checkBan | none |  | canPublish*: boolean |
| POST | `/rooms/:name/podcast/marker` | requireAuth | 30 / 1 minute |  | title*: string |
| POST | `/rooms/:name/podcast/start` | requireAuth, checkBan | 10 / 1 minute |  |  |
| GET | `/rooms/:name/podcast/status` | requireAuth | none |  |  |
| POST | `/rooms/:name/podcast/stop` | requireAuth | 10 / 1 minute |  |  |
| GET | `/rooms/:name/poll-suggestions` | none | none |  |  |
| POST | `/rooms/:name/poll-suggestions/:id/:action` | requireAuth | 30 / 1 minute |  | durationSec: integer |
| GET | `/rooms/:name/polls` | none | 30 / 1 minute |  |  |
| POST | `/rooms/:name/polls` | requireAuth, checkBan | 20 / 5 minutes |  | kind: poll\|prediction, question*: string, options*: string[], durationSec*: integer, membersOnly: boolean |
| POST | `/rooms/:name/polls/:id/cancel` | requireAuth, checkBan | 30 / 1 minute |  |  |
| POST | `/rooms/:name/polls/:id/end` | requireAuth, checkBan | 30 / 1 minute |  |  |
| POST | `/rooms/:name/polls/:id/resolve` | requireAuth, checkBan | 30 / 1 minute |  | winner*: integer |
| POST | `/rooms/:name/polls/:id/stake` | requireAuth, checkBan | 20 / 1 minute |  | option*: integer, amount*: integer, burnTx: string |
| POST | `/rooms/:name/polls/:id/vote` | requireAuth, checkBan | 20 / 1 minute |  | option*: integer |
| GET | `/rooms/:name/polls/active` | none | 60 / 1 minute |  |  |
| PATCH | `/rooms/:name/post` | requireAuth | none |  | title: string, thumbnail: string, description: string, tags: string[] |
| DELETE | `/rooms/:name/raid` | requireAuth | 20 / 1 minute |  |  |
| GET | `/rooms/:name/raid` | none | 60 / 1 minute |  |  |
| POST | `/rooms/:name/raid` | requireAuth, checkBan | 20 / 10 minutes |  | target*: string |
| GET | `/rooms/:name/raid/targets` | requireAuth | 20 / 1 minute |  |  |
| POST | `/rooms/:name/recap` | requireAuth | 3 / 1 minute |  | ids*: string[], vertical: boolean |
| PATCH | `/rooms/:name/record/:audioPerm/metadata` | requireAuth, checkBan | none |  | title: string, description: string, tags: string[], post_permlink: string |
| GET | `/rooms/:name/record/file/:token` | none | none |  |  |
| PATCH | `/rooms/:name/record/layout` | requireAuth, checkBan | none |  | layout*: speaker\|grid\|single |
| GET | `/rooms/:name/record/publish-status` | none | none |  |  |
| POST | `/rooms/:name/record/start` | requireAuth, checkBan | none |  | mode: audio\|video, layout: speaker\|grid\|single, publish: boolean, download: boolean |
| GET | `/rooms/:name/record/status` | requireAuth, checkBan | none |  |  |
| POST | `/rooms/:name/record/stop` | requireAuth, checkBan | none |  |  |
| POST | `/rooms/:name/record/upload` | requireAuth, checkBan | none |  | filePath*: string, duration: number, title: string, tags: string[] |
| POST | `/rooms/:name/rewards/:id/:action` | requireAuth | 60 / 1 minute |  |  |
| GET | `/rooms/:name/rewards/queue` | requireAuth | none |  |  |
| POST | `/rooms/:name/stream/start` | requireAuth, checkBan | none |  | platform*: youtube\|twitch\|custom, streamKey*: string, backgroundImageUrl: string, videoEnabled: boolean |
| GET | `/rooms/:name/stream/status` | requireAuth, checkBan | none |  |  |
| POST | `/rooms/:name/stream/stop` | requireAuth, checkBan | none |  |  |
| PATCH | `/rooms/:name/vertical` | requireAuth | 40 / 1 minute |  | on: boolean, x: number, w: number, follow: string, track: boolean |
| GET | `/stream-secret` | requireAuth, checkBan | 30 / 5 minutes |  |  |
| POST | `/stream-secret/reset` | requireAuth, checkBan | 10 / 5 minutes |  |  |
| GET | `/streams` | none | none |  |  |
| GET | `/studio/overlays` | requireAuth | none |  |  |
| PUT | `/studio/overlays` | requireAuth, checkBan | 30 / 5 minutes |  | templates*: any[] |
| GET | `/templates` | requireAuth, checkBan | none |  |  |
| POST | `/templates` | requireAuth, checkBan | 30 / 5 minutes |  |  |
| DELETE | `/templates/:id` | requireAuth, checkBan | none |  |  |
| PATCH | `/templates/:id` | requireAuth, checkBan | 60 / 5 minutes |  |  |
| GET | `/templates/:id/status` | requireAuth, checkBan | none |  |  |
| GET | `/users/:account/cosmetics` | none | none |  |  |
| GET | `/users/:account/points` | none | 60 / 1 minute |  |  |
| GET | `/users/:account/points/history` | none | 60 / 1 minute |  |  |
| DELETE | `/whip/_relay/:rid` | none | 30 / 1 minute |  |  |
| POST | `/whip/_relay/:rid` | none | 30 / 1 minute |  |  |
| POST | `/whip/:owner/:slug` | none | 10 / 1 minute |  |  |
| DELETE | `/whip/s/:token` | none | 30 / 1 minute |  |  |
| PATCH | `/whip/s/:token` | none | 120 / 1 minute |  |  |
| POST | `/whip/studio/:room/:key` | none | 10 / 1 minute |  |  |
| DELETE | `/whip/studio/s/:token` | none | 30 / 1 minute |  |  |
| PATCH | `/whip/studio/s/:token` | none | 120 / 1 minute |  |  |
<!-- routes:end -->
