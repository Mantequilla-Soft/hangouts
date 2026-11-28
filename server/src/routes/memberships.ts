import type { FastifyPluginAsync } from 'fastify';
import { requireAuth } from '../middleware/requireAuth.js';
import { checkBan } from '../middleware/checkBan.js';
import { readRoomMeta } from '../lib/liveRoom.js';
import { mutateRoomMetadata } from '../lib/roomMeta.js';
import { activeSettings, membershipsEnabled } from '../lib/memberships.js';
import { forgetKnownRoom } from './chat.js';

/**
 * Channel memberships in the live rooms (lib/memberships.ts, which asks the
 * checker's /memberships/* routes):
 *
 *   PUT  /rooms/:name/members-only     the host turns members-only chat on/off
 *
 * What a channel offers (GET /channels/:owner/membership) and paying for a
 * membership, a playlist or a post with points are the checker's
 * (routes/pointsProxy.ts forwards them).
 */

export const membershipRoutes: FastifyPluginAsync = async (fastify) => {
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
};
