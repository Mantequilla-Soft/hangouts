import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { requireAuth } from '../middleware/requireAuth.js';
import { checkBan } from '../middleware/checkBan.js';
import { readRoomMeta, sessionUser } from '../lib/liveRoom.js';
import { mutateRoomMetadata } from '../lib/roomMeta.js';
import { activeSettings, memberDiscountPct, memberLook, membershipsEnabled } from '../lib/memberships.js';
import { MemberPayError, payView, payWithPoints, planJoin, planPlaylist, planPost, pointsAsset } from '../lib/membershipPay.js';
import { PointsSpendError, tokenLive } from '../lib/pointsToken.js';
import { sendSpendError } from './pointsToken.js';
import { forgetKnownRoom } from './chat.js';

/**
 * Channel memberships in the live rooms (lib/memberships.ts) and paying for
 * them with points (lib/membershipPay.ts):
 *
 *   GET  /channels/:owner/membership   what the channel offers and, signed in,
 *                                      whether you are a member (your look,
 *                                      your shop discount)
 *   PUT  /rooms/:name/members-only     the host turns members-only chat on/off
 *   POST /points/memberships/join      join with 3SP (approve + subs pay_offer)
 *   POST /points/playlists/buy         buy a paid playlist with 3SP (members only)
 *   POST /points/posts/buy             buy one members-only post its author sells once
 */

const ACCOUNT = '^[a-z][a-z0-9.-]{2,15}$';
const TX = '^[0-9a-fA-F]{40}$';

function fail(reply: FastifyReply, err: unknown) {
  if (err instanceof MemberPayError) return reply.code(err.status).send({ message: err.message, code: err.code, ...err.extra });
  if (err instanceof PointsSpendError) return sendSpendError(reply, err);
  throw err;
}

/** The token must be live: memberships with points are paid on Magi only. */
async function payGate(reply: FastifyReply): Promise<FastifyReply | null> {
  if (!membershipsEnabled()) return reply.code(404).send({ message: 'Memberships are not available here.', code: 'off' });
  if (!(await tokenLive())) {
    return reply.code(409).send({ message: 'Paying a membership with points needs the 3SP token, which is not live yet.', code: 'token_required' });
  }
  return null;
}

export const membershipRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/channels/:owner/membership', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: { params: { type: 'object', required: ['owner'], properties: { owner: { type: 'string', pattern: ACCOUNT } } } },
  }, async (request, reply) => {
    const owner = (request.params as { owner: string }).owner;
    const user = await sessionUser(request);
    reply.header('Cache-Control', user ? 'no-store' : 'public, max-age=60');
    const s = await activeSettings(owner).catch(() => null);
    if (!s) return reply.send({ enabled: false, channel: owner });
    const asset = pointsAsset();
    let you: Record<string, unknown> | null = null;
    if (user && user !== owner) {
      const look = await memberLook(owner, user).catch(() => null);
      you = { member: !!look, look, discountPct: await memberDiscountPct(owner, user).catch(() => 0) };
    } else if (user) {
      you = { member: false, look: null, discountPct: 0, owner: true };
    }
    return reply.send({
      enabled: true,
      channel: owner,
      color: s.color,
      badgeName: s.badgeName,
      perks: s.perks,
      shopDiscountPct: s.shopDiscountPct,
      // The offers, and which of them points pay (asset `token:<3SP contract>`).
      offers: s.offers.map((o) => ({ ...o, points: o.asset === asset })),
      you,
    });
  });

  fastify.put('/rooms/:name/members-only', {
    preHandler: [requireAuth, checkBan],
    config: { rateLimit: { max: 20, timeWindow: '1 minute' }, dock: true },
    schema: {
      params: { type: 'object', required: ['name'], properties: { name: { type: 'string', maxLength: 128 } } },
      body: { type: 'object', required: ['chat'], properties: { chat: { type: 'boolean' } } },
    },
  }, async (request, reply) => {
    const { name } = request.params as { name: string };
    const { chat } = request.body as { chat: boolean };
    const meta = await readRoomMeta(name);
    if (!meta) return reply.notFound('Room not found');
    if (meta.host !== request.username) return reply.forbidden('Only the host can do that');
    if (chat) {
      if (!membershipsEnabled()) return reply.code(404).send({ message: 'Memberships are not available here.', code: 'off' });
      const s = await activeSettings(request.username).catch(() => null);
      if (!s?.perks.chatOnly) {
        return reply.code(409).send({ message: 'Turn on members-only chat in your memberships first.', code: 'perk_off' });
      }
    }
    await mutateRoomMetadata(name, (m) => {
      const next = { ...m };
      if (chat) next.membersOnlyChat = true; else delete next.membersOnlyChat;
      return next;
    });
    forgetKnownRoom(name);
    return reply.send({ membersOnlyChat: chat });
  });

  const txProps = {
    // The wallet's signatures after a 428 (`txField` names which one comes next).
    approveTx: { type: 'string', pattern: TX },
    payTx: { type: 'string', pattern: TX },
  } as const;

  fastify.post('/points/memberships/join', {
    preHandler: [requireAuth, checkBan],
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: {
      body: {
        type: 'object', required: ['channel', 'offerId', 'interval'],
        properties: {
          channel: { type: 'string', pattern: '^@?[a-z][a-z0-9.-]{2,15}$' },
          offerId: { type: 'integer', minimum: 0 },
          interval: { type: 'string', minLength: 1, maxLength: 32 },
          ...txProps,
        },
      },
    },
  }, async (request, reply) => {
    const gated = await payGate(reply);
    if (gated) return gated;
    const body = request.body as { channel: string; offerId: number; interval: string; approveTx?: string; payTx?: string };
    try {
      const plan = await planJoin(request.username, body);
      const res = await payWithPoints(request.username, plan, { approveTx: body.approveTx, payTx: body.payTx });
      if (res.state === 'pending') {
        return reply.code(202).send({ pending: true, spendId: res.payment.id, message: 'Your membership is being paid. It goes through as soon as that is confirmed.' });
      }
      return reply.code(201).send({
        payment: payView(res.payment), balance: res.balance,
        message: `You are a member of @${plan.channel}. Your perks start within a few minutes.`,
      });
    } catch (err) { return fail(reply, err); }
  });

  fastify.post('/points/playlists/buy', {
    preHandler: [requireAuth, checkBan],
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: {
      body: {
        type: 'object', required: ['channel', 'playlistId'],
        properties: {
          // The playlist's channel: the checker lists paid playlists per channel.
          channel: { type: 'string', pattern: '^@?[a-z][a-z0-9.-]{2,15}$' },
          playlistId: { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,128}$' },
          ...txProps,
        },
      },
    },
  }, async (request, reply) => {
    const gated = await payGate(reply);
    if (gated) return gated;
    const body = request.body as { channel: string; playlistId: string; approveTx?: string; payTx?: string };
    try {
      const plan = await planPlaylist(request.username, body);
      const res = await payWithPoints(request.username, plan, { approveTx: body.approveTx, payTx: body.payTx });
      if (res.state === 'pending') {
        return reply.code(202).send({ pending: true, spendId: res.payment.id, message: 'Your playlist is being paid. It goes through as soon as that is confirmed.' });
      }
      return reply.code(201).send({
        payment: payView(res.payment), balance: res.balance,
        message: 'The playlist is yours. It unlocks within a few minutes.',
      });
    } catch (err) { return fail(reply, err); }
  });

  // One members-only post its author sells once (anyone but the author).
  fastify.post('/points/posts/buy', {
    preHandler: [requireAuth, checkBan],
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: {
      body: {
        type: 'object', required: ['author', 'permlink'],
        properties: {
          author: { type: 'string', pattern: '^@?[a-z][a-z0-9.-]{2,15}$' },
          permlink: { type: 'string', pattern: '^[a-z0-9-]{1,255}$' },
          ...txProps,
        },
      },
    },
  }, async (request, reply) => {
    const gated = await payGate(reply);
    if (gated) return gated;
    const body = request.body as { author: string; permlink: string; approveTx?: string; payTx?: string };
    try {
      const plan = await planPost(request.username, body);
      const res = await payWithPoints(request.username, plan, { approveTx: body.approveTx, payTx: body.payTx });
      if (res.state === 'pending') {
        return reply.code(202).send({ pending: true, spendId: res.payment.id, message: 'Your video is being paid. It goes through as soon as that is confirmed.' });
      }
      return reply.code(201).send({
        payment: payView(res.payment), balance: res.balance,
        message: 'The video is yours. It unlocks within a few minutes.',
      });
    } catch (err) { return fail(reply, err); }
  });
};
