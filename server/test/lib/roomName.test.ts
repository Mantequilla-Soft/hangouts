import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateRoomName } from '../../src/lib/livekit.js';
import { publicRoomRef } from '../../src/lib/publicRoomRef.js';

afterEach(() => { vi.restoreAllMocks(); });

describe('room names', () => {
  it('are the host and 7 characters from a secure source (an unlisted room\'s name is its only key)', () => {
    const random = vi.spyOn(Math, 'random');
    const names = Array.from({ length: 300 }, () => generateRoomName('alice', 'My Stream'));
    expect(random).not.toHaveBeenCalled();
    // Clients strip `-[a-z0-9]{7}` to get the host: always exactly 7.
    for (const n of names) expect(n).toMatch(/^alice-[a-z0-9]{7}$/);
    expect(new Set(names).size).toBe(names.length);
    // Every character turns up: the whole alphabet is used.
    expect(new Set(names.join('').replace(/^alice-|alice-/g, '')).size).toBe(36);
  });
});

describe('publicRoomRef', () => {
  it('names a listed room, and gives an unlisted one a stand-in that stays the same and does not contain it', () => {
    expect(publicRoomRef('alice-abc1234', 'public')).toBe('alice-abc1234');
    expect(publicRoomRef('alice-abc1234', undefined)).toBe('alice-abc1234');
    expect(publicRoomRef('alice-abc1234', 'hive-internal')).toBe('alice-abc1234');
    const ref = publicRoomRef('alice-abc1234', 'unlisted');
    expect(ref).toMatch(/^unlisted-[0-9a-f]{16}$/);
    expect(ref).not.toContain('alice');
    expect(publicRoomRef('alice-abc1234', 'unlisted')).toBe(ref);
    expect(publicRoomRef('alice-abc1235', 'unlisted')).not.toBe(ref);
  });
});
