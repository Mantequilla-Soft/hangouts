import { readFile } from 'node:fs/promises';
import type { FastifyPluginAsync } from 'fastify';
import { requireAuth } from '../middleware/requireAuth.js';
import { relayEnabled, getRelayStatus, warmRelay, nodeReady } from '../lib/gpuRelay.js';

/**
 * GPU relay for OBS streams (lib/gpuRelay.ts).
 *
 *  - GET  /gpu-relay/status: the signed-in streamer's relay box (studio, the
 *    OBS dock and the templates page show it). Also with the dock's session.
 *  - POST /gpu-relay/warm: rent the box now, so it is ready when OBS connects.
 *  - GET  /gpu-relay/node/:file: the box's setup files (public, no secrets).
 *  - POST /gpu-relay/node/ready: the box reports its setup is done (node token).
 */

/** The box's setup files, served as they are in the repo. */
const NODE_FILES = new Set(['bootstrap.sh', 'transcode.sh', 'nvenc_onegpu.c']);
const NODE_DIR = new URL('../../gpu-relay-node/', import.meta.url);

export const gpuRelayRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/gpu-relay/status', {
    preHandler: [requireAuth],
    config: { rateLimit: { max: 60, timeWindow: '1 minute' }, dock: true },
  }, async (request) => getRelayStatus(request.username));

  fastify.post('/gpu-relay/warm', {
    preHandler: [requireAuth],
    config: { rateLimit: { max: 10, timeWindow: '1 minute' }, dock: true },
  }, async (request) => warmRelay(request.username));

  fastify.get('/gpu-relay/node/:file', {
    logLevel: 'warn',
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const { file } = request.params as { file: string };
    if (!relayEnabled() || !NODE_FILES.has(file)) return reply.code(404).send();
    const body = await readFile(new URL(file, NODE_DIR), 'utf8');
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
    const body = (request.body ?? {}) as { node?: unknown; encoder?: unknown; note?: unknown };
    if (!token || typeof body.node !== 'string' || !/^[A-Za-z0-9]{6,32}$/.test(body.node)) {
      return reply.code(400).send({ error: 'bad_request' });
    }
    const res = await nodeReady(body.node, token, typeof body.encoder === 'string' ? body.encoder : '',
      typeof body.note === 'string' ? body.note : '');
    if (res === 'unknown') return reply.code(404).send({ error: 'unknown_node' });
    if (res === 'denied') return reply.code(401).send({ error: 'denied' });
    return { ok: true };
  });
};
