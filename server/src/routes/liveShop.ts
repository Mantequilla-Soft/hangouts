import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { requireAuth } from '../middleware/requireAuth.js';
import { isHostOrMod, readRoomMeta, streamOffset } from '../lib/liveRoom.js';
import { createPoll, PollError, toView } from '../lib/polls.js';
import { internalSecretMatches } from '../lib/pointsClient.js';
import {
  LiveShopError, closeBounty, liveRoomInfo, parseAction, pollSuggestions, resolveOrder, rewardQueue, roomBounties, runEffects,
  shopOrder, type EffectAction,
} from '../lib/liveShop.js';

/**
 * The live side of the points shop (lib/liveShop.ts). The checker sells the
 * live items and asks this server about the room and for the room effects
 * (/points-live/*, x-points-internal). Hosts handle what viewers bought here
 * (suggested polls, the reward queue, bounties): the host check is this
 * server's, the orders and points are the checker's.
 */

const nameParam = { type: 'object', required: ['name'], properties: { name: { type: 'string', maxLength: 128 } } } as const;
const idParams = {
  type: 'object', required: ['name', 'id'],
  properties: { name: { type: 'string', maxLength: 128 }, id: { type: 'string', maxLength: 128 } },
} as const;

function fail(reply: FastifyReply, err: unknown) {
  if (err instanceof LiveShopError) return reply.code(err.status).send({ message: err.message, ...(err.code ? { code: err.code } : {}) });
  if (err instanceof PollError) return reply.code(err.status).send({ message: err.message });
  throw err;
}

export const liveShopRoutes: FastifyPluginAsync = async (fastify) => {
  // ── what the checker asks (x-points-internal) ───────────────────────────

  fastify.get('/points-live/rooms/:name', { schema: { params: nameParam } }, async (request, reply) => {
    if (!internalSecretMatches(request.headers['x-points-internal'])) return reply.code(404).send({ message: 'Not found' });
    const info = await liveRoomInfo((request.params as { name: string }).name);
    reply.header('Cache-Control', 'no-store');
    if (!info) return reply.code(404).send({ message: 'This stream is not live.' });
    return reply.send(info);
  });

  fastify.post('/points-live/effect', {
    schema: { body: { type: 'object', required: ['actions'], properties: { actions: { type: 'array', maxItems: 20 } } } },
  }, async (request, reply) => {
    if (!internalSecretMatches(request.headers['x-points-internal'])) return reply.code(404).send({ message: 'Not found' });
    const raw = (request.body as { actions: unknown[] }).actions;
    const actions = raw.map(parseAction);
    if (actions.some((a) => a === null)) return reply.code(400).send({ message: 'Unknown action.' });
    if (!(await runEffects(actions as EffectAction[]))) {
      return reply.code(503).send({ message: 'The message could not reach the stream.', code: 'unavailable' });
    }
    return reply.send({ ok: true });
  });

  // ── suggested polls (host or mod decides) ───────────────────────────────

  fastify.get('/rooms/:name/poll-suggestions', { schema: { params: nameParam } }, async (request, reply) => {
    const { name } = request.params as { name: string };
    reply.header('Cache-Control', 'no-store');
    try { return reply.send({ suggestions: await pollSuggestions(name) }); } catch (err) { return fail(reply, err); }
  });

  fastify.post('/rooms/:name/poll-suggestions/:id/:action', {
    preHandler: [requireAuth],
    config: { rateLimit: { max: 30, timeWindow: '1 minute' }, dock: true },
    schema: {
      params: { ...idParams, required: ['name', 'id', 'action'], properties: { ...idParams.properties, action: { type: 'string', enum: ['accept', 'reject'] } } },
      body: { type: ['object', 'null'], properties: { durationSec: { type: 'integer', minimum: 15, maximum: 600 } } },
    },
  }, async (request, reply) => {
    const { name, id, action } = request.params as { name: string; id: string; action: 'accept' | 'reject' };
    const meta = await readRoomMeta(name);
    if (!meta) return reply.notFound('Room not found');
    if (!isHostOrMod(meta, request.username)) return reply.forbidden('Only the host can do that');
    try {
      if (action === 'reject') {
        const done = await resolveOrder(id, { item: 'suggestpoll', room: name }, { refund: true, reason: 'The host did not run it.' });
        if (!done) return reply.notFound('That suggestion is gone');
        return reply.send({ ok: true });
      }
      const o = await shopOrder(id);
      if (!o || o.item !== 'suggestpoll' || o.status !== 'held' || o.data.room !== name) return reply.notFound('That suggestion is gone');
      const durationSec = (request.body as { durationSec?: number } | null)?.durationSec ?? 60;
      const poll = createPoll(name, String(meta.host), {
        kind: 'poll', question: String(o.data.question), options: o.data.options as string[], durationSec,
        visibility: meta.visibility,
      }, streamOffset(meta));
      await resolveOrder(id, { item: 'suggestpoll', room: name }, { done: true, result: { poll: poll.id } });
      return reply.code(201).send({ poll: toView(poll) });
    } catch (err) { return fail(reply, err); }
  });

  // ── channel rewards: the host's queue ───────────────────────────────────

  fastify.get('/rooms/:name/rewards/queue', { preHandler: [requireAuth], config: { dock: true }, schema: { params: nameParam } }, async (request, reply) => {
    const { name } = request.params as { name: string };
    const meta = await readRoomMeta(name);
    if (!meta) return reply.notFound('Room not found');
    if (!isHostOrMod(meta, request.username)) return reply.forbidden('Only the host can see the queue');
    reply.header('Cache-Control', 'no-store');
    try { return reply.send({ queue: await rewardQueue(String(meta.host)) }); } catch (err) { return fail(reply, err); }
  });

  fastify.post('/rooms/:name/rewards/:id/:action', {
    preHandler: [requireAuth],
    config: { rateLimit: { max: 60, timeWindow: '1 minute' }, dock: true },
    schema: { params: { ...idParams, required: ['name', 'id', 'action'], properties: { ...idParams.properties, action: { type: 'string', enum: ['done', 'refund'] } } } },
  }, async (request, reply) => {
    const { name, id, action } = request.params as { name: string; id: string; action: 'done' | 'refund' };
    const meta = await readRoomMeta(name);
    if (!meta) return reply.notFound('Room not found');
    if (!isHostOrMod(meta, request.username)) return reply.forbidden('Only the host can do that');
    try {
      // Only this host's own queue (the checker matches `host`).
      const match = { item: 'reward' as const, host: String(meta.host) };
      const done = await (action === 'done'
        ? resolveOrder(id, match, { done: true })
        : resolveOrder(id, match, { refund: true, reason: 'The host gave the points back.' }));
      if (!done) return reply.notFound('That redemption is handled already');
      return reply.send({ ok: true });
    } catch (err) { return fail(reply, err); }
  });

  // ── bounties ────────────────────────────────────────────────────────────

  fastify.get('/rooms/:name/bounties', { schema: { params: nameParam } }, async (request, reply) => {
    const { name } = request.params as { name: string };
    reply.header('Cache-Control', 'no-store');
    try { return reply.send({ bounties: await roomBounties(name) }); } catch (err) { return fail(reply, err); }
  });

  fastify.post('/rooms/:name/bounties/:id/:action', {
    preHandler: [requireAuth],
    config: { rateLimit: { max: 30, timeWindow: '1 minute' }, dock: true },
    schema: { params: { ...idParams, required: ['name', 'id', 'action'], properties: { ...idParams.properties, action: { type: 'string', enum: ['done', 'decline'] } } } },
  }, async (request, reply) => {
    const { name, id, action } = request.params as { name: string; id: string; action: 'done' | 'decline' };
    const meta = await readRoomMeta(name);
    if (!meta) return reply.notFound('Room not found');
    if (meta.host !== request.username) return reply.forbidden('Only the host can do that');
    try {
      return reply.send({ bounty: await closeBounty(name, request.username, id, action === 'done') });
    } catch (err) { return fail(reply, err); }
  });
};
