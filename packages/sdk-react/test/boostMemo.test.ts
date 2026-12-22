import { describe, expect, it } from 'vitest';
import { boostMemo } from '../src/lib/boostMemo.js';

const base = { roomName: 'alice-abc1234', message: '  Great   stream! ', sender: 'fan', nonce: 'n-1', maxMessage: 140 };

describe('boostMemo', () => {
  it('names the room, as the server reads it', () => {
    expect(JSON.parse(boostMemo({ ...base, boostConfig: {} }))).toEqual({
      version: 1, room: 'alice-abc1234', message: 'Great   stream!', sender: 'fan', nonce: 'n-1',
    });
  });

  it('an unlisted room goes on chain as its stand-in, never by name', () => {
    const memo = boostMemo({ ...base, boostConfig: { memoRoom: 'unlisted-0123456789abcdef' }, recipient: 'guest1' });
    expect(JSON.parse(memo)).toMatchObject({ room: 'unlisted-0123456789abcdef', recipient: 'guest1' });
    expect(memo).not.toContain('alice-abc1234');
  });

  it('keeps the message to the limit', () => {
    expect(JSON.parse(boostMemo({ ...base, boostConfig: {}, message: 'x'.repeat(200) })).message).toHaveLength(140);
  });
});
