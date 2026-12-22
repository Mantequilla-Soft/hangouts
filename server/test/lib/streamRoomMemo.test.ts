import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/livekit.js', () => ({
  roomService: { createRoom: vi.fn(async (o: { name: string; metadata: string }) => ({ name: o.name, metadata: o.metadata })) },
  generateRoomName: vi.fn(() => 'alice-abc1234'),
}));

const { createStreamRoom } = await import('../../src/lib/streamRoom.js');
const { publicRoomRef } = await import('../../src/lib/publicRoomRef.js');
const { roomService } = await import('../../src/lib/livekit.js');

describe('a new room\'s boost settings', () => {
  it('an unlisted room gets the stand-in a Hive boost memo names instead of the room (the memo is on chain)', async () => {
    const { name, metadata } = await createStreamRoom({ host: 'alice', title: 'Private', visibility: 'unlisted', boost: { enabled: true, minBoostUsd: 2 } });
    expect(name).toBe('alice-abc1234');
    expect(metadata.boost).toEqual({ enabled: true, minBoostUsd: 2, creatorPayoutAccount: 'alice', memoRoom: publicRoomRef('alice-abc1234', 'unlisted') });
    expect(metadata.boost?.memoRoom).toMatch(/^unlisted-[0-9a-f]{16}$/);
    // What LiveKit stores is the same.
    const stored = JSON.parse(vi.mocked(roomService.createRoom).mock.calls.at(-1)![0].metadata as string);
    expect(stored.boost.memoRoom).toBe(metadata.boost?.memoRoom);
  });

  it('a listed room needs none: its name is public anyway', async () => {
    for (const visibility of ['public', 'hive-internal', undefined]) {
      const { metadata } = await createStreamRoom({ host: 'alice', title: 'Open', visibility });
      expect(metadata.boost).not.toHaveProperty('memoRoom');
    }
  });
});
