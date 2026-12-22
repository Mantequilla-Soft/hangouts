import { config } from './config.js';
import { buildApp } from './app.js';
import { startBoostListener } from './lib/boostListener.js';
import { roomService } from './lib/livekit.js';
import { sweepEndedRooms } from './lib/guestBans.js';
import { sweepPublishStates } from './lib/streamVodPublish.js';
import { startStreamStatsSampler } from './lib/streamStats.js';
import { reconcileHeadlessRooms } from './lib/headlessStreams.js';
import { startGpuRelay, relayEnabled } from './lib/gpuRelay.js';
import { startRelayFeeds } from './lib/relayFeed.js';
import { startStudioObsRelay } from './lib/studioObsRelay.js';
import { sweepBacklogs, flushBacklog } from './lib/chatBacklog.js';
import { reportPredictions, sweepPolls } from './lib/polls.js';
import { sweepRaids } from './lib/raids.js';
import { flushPoints, startPointsSampler, sweepPoints } from './lib/points.js';
import { pointsApiConfigured, startPointsOutbox } from './lib/pointsClient.js';
import { startLiveSpends } from './lib/liveSpend.js';
import { startMemberAlerts } from './lib/memberAlerts.js';
import { sweepShopRooms } from './lib/liveShop.js';

const server = await buildApp();
await server.listen({ port: config.PORT, host: '0.0.0.0' });
startBoostListener((msg, detail) => {
  if (detail) server.log.info({ detail }, msg);
  else server.log.info(msg);
});
// Poll live standalone streams for peak viewers + end/duration (no LiveKit
// webhook is wired). No-op unless STREAM_STATS_SECRET is set.
startStreamStatsSampler();
// 3Speak Points are the checker's: watching, chatting and streaming are
// counted here once a minute and sent in batches (the outbox keeps them while
// the checker is down); live spends waiting for Magi are followed here.
if (!pointsApiConfigured()) server.log.warn('[Points] POINTS_API_URL or POINTS_INTERNAL_SECRET not set: earnings wait in the outbox, spends answer 503');
startPointsSampler();
startPointsOutbox((msg) => server.log.warn(msg));
void startLiveSpends();
// The running predictions, every minute: the checker gives back the stakes
// of one this server lost (a restart).
setInterval(() => { void reportPredictions(); }, 60 * 1000).unref();
// New channel members announced in their channel's live rooms (off without
// MEMBERSHIPS_API_URL).
startMemberAlerts((msg) => server.log.warn(msg));

// Headless (OBS) streams live in an in-memory session map, which a restart
// loses. Re-adopt any that are still publishing and tear down the rest — now,
// and again on the 10-minute sweep below as a backstop for half-finished
// teardowns. GPU relay boxes load first (a no-op while GPU_RELAY_MODE=off):
// a re-adopted stream that went through one gets its relay leg back, and so
// does a studio OBS source that went through one.
void startGpuRelay()
  .catch((err) => server.log.warn({ err }, 'GPU relay start failed'))
  .finally(() => {
    // The relay boxes' HLS files: the sweep, and what an earlier run left.
    if (relayEnabled()) startRelayFeeds();
    void reconcileHeadlessRooms();
    void startStudioObsRelay().catch((err) => server.log.warn({ err }, 'studio relay start failed'));
  });

// Periodic cleanup of in-memory maps that would otherwise grow unbounded:
// guest IP registry (PII) + ban sets for rooms that self-expired, and settled
// VOD-publish states. Every 10 minutes.
setInterval(() => {
  void (async () => {
    try {
      const rooms = await roomService.listRooms();
      const names = new Set(rooms.map((r) => r.name));
      sweepEndedRooms(names);
      // Chat backlogs, polls and raid countdowns of rooms that are gone.
      sweepBacklogs(names);
      sweepPolls(names);
      sweepPoints();
      sweepRaids(names);
      if (pointsApiConfigured()) await sweepShopRooms(names).catch((err) => server.log.warn({ err }, 'points shop room sweep failed'));
    } catch (err) {
      server.log.warn({ err }, 'room-data sweep failed');
    }
    sweepPublishStates();
    await reconcileHeadlessRooms().catch((err) => server.log.warn({ err }, 'headless reconcile failed'));
  })();
}, 10 * 60 * 1000).unref();

// Write the last few seconds of chat backlog before a clean shutdown.
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, () => {
    // Never hold a shutdown up for long: three seconds, then exit regardless.
    setTimeout(() => process.exit(0), 3000).unref();
    // Put the earnings of the batch not cut yet into the outbox (sent after
    // the restart: no time to wait for the checker now).
    void Promise.allSettled([flushBacklog(), flushPoints(Date.now(), { send: false })]).finally(() => process.exit(0));
  });
}
