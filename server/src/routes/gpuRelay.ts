import { readFile } from 'node:fs/promises';
import type { FastifyPluginAsync } from 'fastify';
import { requireAuth } from '../middleware/requireAuth.js';
import { relayEnabled, getRelayStatus, warmRelay, nodeReady, nodeHeartbeat } from '../lib/gpuRelay.js';
import { putFeedFile } from '../lib/relayFeed.js';

/**
 * GPU relay for OBS streams (lib/gpuRelay.ts).
 *
 *  - GET  /gpu-relay/status: the signed-in streamer's relay box (studio, the
 *    OBS dock and the templates page show it). Also with the dock's session.
 *  - POST /gpu-relay/warm: rent the box now, so it is ready when OBS connects.
 *  - GET  /gpu-relay/node/:file: the box's setup files (public, no secrets).
 *  - POST /gpu-relay/node/ready: the box reports its setup is done (node token).
 *  - POST /gpu-relay/node/heartbeat: the box's watchdog, every minute (node
 *    token). keep:false and the box destroys itself.
 *  - PUT  /gpu-relay/feed/:rid/:file: the box's HLS files of one stream (node
 *    token; lib/relayFeed.ts).
 */

/** The box's setup files, served as they are in the repo: served name → file in gpu-relay-node/. */
const NODE_FILES = new Map([
  ['bootstrap.sh', 'bootstrap.sh'], ['transcode.sh', 'transcode.sh'], ['nvenc_onegpu.c', 'nvenc_onegpu.c'], ['watchdog.sh', 'watchdog.sh'],
  ['sender-main.go', 'sender/main.go'], ['sender-go.mod', 'sender/go.mod'], ['sender-go.sum', 'sender/go.sum'],
]);
const NODE_DIR = new URL('../../gpu-relay-node/', import.meta.url);
const RELAY_ID_RE = /^[A-Za-z0-9_-]{24}$/;
const FEED_BODY_LIMIT = 16 * 1024 * 1024;

export const gpuRelayRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/gpu-relay/status', {
    preHandler: [requireAuth],
    config: { rateLimit: { max: 60, timeWindow: '1 minute' }, dock: true },
  }, async (request) => getRelayStatus(request.username));

  fastify.post('/gpu-relay/warm', {
    preHandler: [requireAuth],
    config: { rateLimit: { max: 10, timeWindow: '1 minute' }, dock: true },
  }, async (request) => warmRelay(request.username, request.ip));

  fastify.get('/gpu-relay/node/:file', {
    logLevel: 'warn',
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const { file } = request.params as { file: string };
    const path = NODE_FILES.get(file);
    if (!relayEnabled() || !path) return reply.code(404).send();
    const body = await readFile(new URL(path, NODE_DIR), 'utf8');
    return reply.type('text/plain; charset=utf-8').header('Cache-Control', 'no-store').send(body);
  });

  fastify.post('/gpu-relay/node/ready', {
    logLevel: 'warn',
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    bodyLimit: 4 * 1024,
  }, async (request, reply) => {
    if (!relayEnabled()) return reply.code(404).send();
    const auth = request.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const body = (request.body ?? {}) as {
      node?: unknown; encoder?: unknown; note?: unknown; cache?: unknown; zerocopy?: unknown; sessions?: unknown; layers?: unknown;
    };
    if (!token || typeof body.node !== 'string' || !/^[A-Za-z0-9]{6,32}$/.test(body.node)) {
      return reply.code(400).send({ error: 'bad_request' });
    }
    const res = await nodeReady(body.node, token, typeof body.encoder === 'string' ? body.encoder : '',
      typeof body.note === 'string' ? body.note : '', {
        cache: typeof body.cache === 'string' ? body.cache : undefined,
        zerocopy: body.zerocopy === 1 || body.zerocopy === true,
        sessions: typeof body.sessions === 'number' ? body.sessions : undefined,
        layers: typeof body.layers === 'number' ? body.layers : undefined,
      });
    if (res === 'unknown') return reply.code(404).send({ error: 'unknown_node' });
    if (res === 'denied') return reply.code(401).send({ error: 'denied' });
    return { ok: true };
  });

  // The box reads only "keep" from the body: a proxy's error page never makes
  // it destroy itself, it only counts as no answer.
  fastify.post('/gpu-relay/node/heartbeat', {
    logLevel: 'warn',
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    bodyLimit: 1024,
  }, async (request, reply) => {
    if (!relayEnabled()) return reply.code(410).send({ keep: false, reason: 'relay_off' });
    const auth = request.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const body = (request.body ?? {}) as { node?: unknown; instance?: unknown };
    if (!token || typeof body.node !== 'string' || !/^[A-Za-z0-9]{6,32}$/.test(body.node)) {
      return reply.code(400).send({ error: 'bad_request' });
    }
    const instance = typeof body.instance === 'number' && Number.isSafeInteger(body.instance) && body.instance > 0
      ? body.instance : null;
    const res = nodeHeartbeat(body.node, token, instance);
    if (!res) return reply.code(503).send({ error: 'starting' });
    if (res.keep) return res;
    return reply.code(res.reason === 'unknown_node' ? 404 : res.reason === 'denied' ? 401 : 410).send(res);
  });

  // The box's HLS files of one stream, as raw bytes (segments and playlists):
  // its own scope so only this route takes any content type as a buffer.
  await fastify.register(async (scope) => {
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: FEED_BODY_LIMIT }, (_req, body, done) => done(null, body));
    scope.put('/gpu-relay/feed/:rid/:file', {
      logLevel: 'warn',
      // A box with four streams puts about six files every 2 s for each.
      config: { rateLimit: { max: 1500, timeWindow: '1 minute' } },
      bodyLimit: FEED_BODY_LIMIT,
    }, async (request, reply) => {
      if (!relayEnabled()) return reply.code(404).send();
      const { rid, file } = request.params as { rid: string; file: string };
      if (!RELAY_ID_RE.test(rid)) return reply.code(404).send({ error: 'no_such_stream' });
      const auth = request.headers.authorization ?? '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      if (!token) return reply.code(401).send({ error: 'denied' });
      const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      const res = await putFeedFile(rid, token, file, body);
      if (res.status === 204) return reply.code(204).send();
      return reply.code(res.status).send({ error: res.message });
    });
  });
};
