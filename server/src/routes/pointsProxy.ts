import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { requireAuth } from '../middleware/requireAuth.js';
import { checkBan } from '../middleware/checkBan.js';
import { sessionUser } from '../lib/liveRoom.js';
import { POINTS_API_RETRIES, PointsApiUnavailable, PointsSpendError, pointsCall } from '../lib/pointsClient.js';
import { liveSpendView } from '../lib/liveSpend.js';

/**
 * 3Speak Points are the checker's. The SDK (and older clients) still call
 * this server for them, so every public points route is a thin proxy: the
 * same method, path, query and JSON body go to the checker's own route, with
 * `x-points-internal` and `x-points-user` (the account of THIS server's
 * session). The checker answers; its status, body and Cache-Control come
 * back as they are. Bans are this server's (checkBan) before anything goes.
 *
 * GET /points/spends/:id also says what this server knows: a live spend whose
 * room effect has not played yet reads `sent`, and a points boost carries its
 * `boost` (lib/liveSpend.ts).
 */

/** A spend that could not go through, as JSON the SDK reads: `code` says
 *  what to do (sign: the op is in `op`; insufficient: `onChain`, `unminted`). */
export function sendSpendError(reply: FastifyReply, err: PointsSpendError) {
  return reply.code(err.status).send({ message: err.message, code: err.code, ...err.extra });
}

/** A spend still waiting for Magi: the client polls GET /points/spends/:id. */
export function sendSpendPending(reply: FastifyReply, spendId: string) {
  return reply.code(202).send({
    pending: true,
    spendId,
    message: 'Your points are being spent. It goes through as soon as that is confirmed.',
  });
}

const UNAVAILABLE = { message: 'Points are not available right now. Try again in a minute.', code: 'unavailable' };

type Auth = 'session' | 'optional' | 'none';

/** Who the call is for: the session's account (required, optional, or nobody). */
async function userOf(request: FastifyRequest, auth: Auth): Promise<string | null> {
  if (auth === 'session') return request.username ?? null;
  if (auth === 'optional') return sessionUser(request);
  return null;
}

/** Forward the request to the checker's route of the same path. */
export async function forwardPoints(request: FastifyRequest, reply: FastifyReply, user: string | null): Promise<{ status: number; body: unknown } | null> {
  const method = request.method.toUpperCase();
  const reading = method === 'GET';
  try {
    const res = await pointsCall(request.url, {
      method,
      ...(reading ? {} : { body: request.body ?? {} }),
      user,
      // A read may be tried again; a spend or any other write only when it never got there.
      ...(reading ? { retries: POINTS_API_RETRIES } : { unsafe: true }),
      ...(typeof request.headers['accept-language'] === 'string' ? { headers: { 'Accept-Language': request.headers['accept-language'] } } : {}),
    });
    const cache = res.headers.get('cache-control');
    reply.header('Cache-Control', cache ?? 'no-store');
    return { status: res.status, body: res.body ?? {} };
  } catch (err) {
    if (!(err instanceof PointsApiUnavailable)) throw err;
    reply.header('Cache-Control', 'no-store');
    reply.code(503).send(UNAVAILABLE);
    return null;
  }
}

interface ProxyRoute {
  method: 'GET' | 'POST' | 'PUT';
  url: string;
  auth: Auth;
  /** checkBan after the session (the routes that spend or change something). */
  ban?: boolean;
  rateLimit?: { max: number; timeWindow: string };
  /** The OBS dock's session may call it. */
  dock?: boolean;
}

/** Every public points route the checker answers now, with this server's
 *  session and limits as they were. */
export const PROXIED: ProxyRoute[] = [
  // balance, wallet, history (checker services/points/points.js)
  { method: 'GET', url: '/points', auth: 'session', rateLimit: { max: 30, timeWindow: '1 minute' } },
  { method: 'GET', url: '/points/:channel', auth: 'session', rateLimit: { max: 30, timeWindow: '1 minute' } },
  { method: 'GET', url: '/users/:account/points', auth: 'none', rateLimit: { max: 60, timeWindow: '1 minute' } },
  { method: 'GET', url: '/users/:account/points/history', auth: 'none', rateLimit: { max: 60, timeWindow: '1 minute' } },
  { method: 'POST', url: '/points/transfer', auth: 'session', ban: true, rateLimit: { max: 10, timeWindow: '1 minute' } },
  // awards and engagement
  { method: 'POST', url: '/points/daily', auth: 'session', rateLimit: { max: 10, timeWindow: '1 minute' } },
  { method: 'GET', url: '/points/notifications', auth: 'session', rateLimit: { max: 60, timeWindow: '1 minute' } },
  { method: 'GET', url: '/points/awards/config', auth: 'none' },
  { method: 'GET', url: '/points/events', auth: 'none' },
  { method: 'GET', url: '/points/quests', auth: 'none', rateLimit: { max: 60, timeWindow: '1 minute' } },
  { method: 'POST', url: '/points/pwa', auth: 'session', rateLimit: { max: 5, timeWindow: '1 minute' } },
  { method: 'GET', url: '/points/streak', auth: 'session' },
  // promote
  { method: 'GET', url: '/points/promote/quote', auth: 'none' },
  { method: 'POST', url: '/points/promote', auth: 'session', ban: true, rateLimit: { max: 10, timeWindow: '1 minute' } },
  // the shop (the live items too: the checker sells them, routes/liveShop.ts plays them)
  { method: 'GET', url: '/points/shop', auth: 'none' },
  { method: 'POST', url: '/points/shop/buy', auth: 'session', ban: true, rateLimit: { max: 20, timeWindow: '1 minute' } },
  { method: 'GET', url: '/points/shop/orders', auth: 'session' },
  { method: 'GET', url: '/points/shop/orders/:id', auth: 'session' },
  { method: 'GET', url: '/points/stream-extra', auth: 'session', dock: true },
  { method: 'GET', url: '/points/audio-grants', auth: 'session' },
  { method: 'GET', url: '/users/:account/cosmetics', auth: 'none' },
  { method: 'PUT', url: '/points/cosmetics', auth: 'session', ban: true, rateLimit: { max: 30, timeWindow: '1 minute' } },
  { method: 'GET', url: '/channels/:owner/supporters', auth: 'none' },
  { method: 'GET', url: '/points/supporters', auth: 'none' },
  { method: 'GET', url: '/points/requests', auth: 'session' },
  { method: 'GET', url: '/channels/:owner/requests', auth: 'none' },
  { method: 'POST', url: '/points/requests/:id/:action', auth: 'session', ban: true, rateLimit: { max: 30, timeWindow: '1 minute' } },
  { method: 'GET', url: '/points/spotlight', auth: 'optional' },
  { method: 'GET', url: '/channels/:owner/rewards', auth: 'none' },
  { method: 'PUT', url: '/channels/rewards', auth: 'session', ban: true, rateLimit: { max: 20, timeWindow: '1 minute' }, dock: true },
  // memberships paid with points (the checker has the membership data)
  { method: 'GET', url: '/channels/:owner/membership', auth: 'optional', rateLimit: { max: 60, timeWindow: '1 minute' } },
  { method: 'POST', url: '/points/memberships/join', auth: 'session', ban: true, rateLimit: { max: 10, timeWindow: '1 minute' } },
  { method: 'POST', url: '/points/playlists/buy', auth: 'session', ban: true, rateLimit: { max: 10, timeWindow: '1 minute' } },
  { method: 'POST', url: '/points/posts/buy', auth: 'session', ban: true, rateLimit: { max: 10, timeWindow: '1 minute' } },
];

function register(fastify: FastifyInstance, r: ProxyRoute): void {
  const preHandler: preHandlerHookHandler[] = [];
  if (r.auth === 'session') preHandler.push(requireAuth as preHandlerHookHandler);
  if (r.ban) preHandler.push(checkBan as preHandlerHookHandler);
  fastify.route({
    method: r.method,
    url: r.url,
    ...(preHandler.length ? { preHandler } : {}),
    config: { ...(r.rateLimit ? { rateLimit: r.rateLimit } : {}), ...(r.dock ? { dock: true } : {}) },
    handler: async (request, reply) => {
      const out = await forwardPoints(request, reply, await userOf(request, r.auth));
      if (!out) return reply;
      return reply.code(out.status).send(out.body);
    },
  });
}

export const pointsProxyRoutes: FastifyPluginAsync = async (fastify) => {
  for (const r of PROXIED) register(fastify, r);

  // A spend of the signed-in account (a pending points boost, stake, shop
  // order, promotion, membership): the checker's, with what this server
  // knows about the room effect.
  fastify.get('/points/spends/:id', {
    preHandler: [requireAuth],
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string', maxLength: 64 } } } },
  }, async (request, reply) => {
    const out = await forwardPoints(request, reply, request.username);
    if (!out) return reply;
    if (out.status === 200 && out.body && typeof out.body === 'object') {
      const body = { ...(out.body as Record<string, unknown>) };
      const live = liveSpendView((request.params as { id: string }).id);
      // Paid, but the boost or stake is not in the room yet.
      if (live && 'waiting' in live && body.status === 'ok') body.status = 'sent';
      if (live && 'effect' in live && live.effect === 'boost' && body.boost === undefined && live.result) body.boost = live.result;
      reply.header('Cache-Control', 'no-store');
      return reply.send(body);
    }
    return reply.code(out.status).send(out.body);
  });
};
