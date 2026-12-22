import type { BoostConfig } from '@snapie/hangouts-core';

/**
 * The memo of a Hive boost transfer (the server reads it: lib/boostTypes.ts
 * parseBoostMemo). It is on chain for good, so for an unlisted room it names
 * the room's stand-in (`boostConfig.memoRoom`), not the room: an unlisted
 * room's name is its link. The server knows which room a stand-in stands for.
 */
export function boostMemo(args: {
  roomName: string;
  boostConfig: Pick<BoostConfig, 'memoRoom'>;
  message: string;
  sender: string;
  nonce: string;
  /** Only when someone other than the host is on air; the server re-checks it. */
  recipient?: string | null;
  maxMessage: number;
}): string {
  return JSON.stringify({
    version: 1,
    room: args.boostConfig.memoRoom || args.roomName,
    message: args.message.trim().slice(0, args.maxMessage),
    sender: args.sender,
    nonce: args.nonce,
    ...(args.recipient ? { recipient: args.recipient } : {}),
  });
}
