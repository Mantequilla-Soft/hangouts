import { useCallback, useContext, useEffect, useSyncExternalStore } from 'react';
import { HangoutsContext } from '../context/HangoutsContext.js';
import { parseChannelMembership, type ChannelMembership } from '../lib/memberships.js';
import { isHiveAccount } from '../lib/pointsShop.js';

/**
 * What a channel offers its members and, signed in, whether you are one
 * (GET /channels/:owner/membership). Shared and cached a minute per channel
 * and viewer, like the server's own cache. Null while it loads, or on a
 * server without memberships (then everything behaves as before).
 */

const TTL_MS = 60_000;
interface Entry { value: ChannelMembership | null; at: number; loading?: boolean }
const cache = new Map<string, Entry>();
const listeners = new Set<() => void>();
const emit = () => { for (const l of listeners) l(); };
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

export async function fetchChannelMembership(apiBaseUrl: string, owner: string, token?: string | null): Promise<ChannelMembership> {
  const res = await fetch(`${apiBaseUrl}/channels/${encodeURIComponent(owner)}/membership`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) return { enabled: false, channel: owner };
  return parseChannelMembership(await res.json(), owner);
}

function load(key: string, run: () => Promise<ChannelMembership>, force = false): void {
  const e = cache.get(key);
  if (!force && e && (e.loading || Date.now() - e.at < TTL_MS)) return;
  cache.set(key, { value: e?.value ?? null, at: e?.at ?? 0, loading: true });
  run()
    .then((value) => { cache.set(key, { value, at: Date.now() }); })
    .catch(() => { cache.set(key, { value: e?.value ?? null, at: Date.now() }); })
    .finally(emit);
}

export function useChannelMembership(owner: string | null | undefined): { membership: ChannelMembership | null; refresh: () => void } {
  const ctx = useContext(HangoutsContext);
  const base = ctx?.apiBaseUrl ?? '';
  const ch = isHiveAccount(owner?.toLowerCase()) ? owner!.toLowerCase() : null;
  const viewer = ctx?.isAuthenticated ? (ctx.username ?? '') : '';
  const key = base && ch ? `${base}|${ch}|${viewer}` : null;
  const value = useSyncExternalStore(subscribe, () => (key ? cache.get(key)?.value ?? null : null), () => (key ? cache.get(key)?.value ?? null : null));
  const run = useCallback(() => fetchChannelMembership(base, ch!, viewer ? ctx?.apiClient.getSessionToken() : null), [base, ch, viewer, ctx]);
  useEffect(() => { if (key) load(key, run); }, [key, run]);
  const refresh = useCallback(() => { if (key) load(key, run, true); }, [key, run]);
  return { membership: value, refresh };
}

/** Tests and integrators: put an answer in the cache (e.g. after joining). */
export function primeChannelMembership(apiBaseUrl: string, owner: string, viewer: string, value: ChannelMembership): void {
  cache.set(`${apiBaseUrl}|${owner.toLowerCase()}|${viewer}`, { value, at: Date.now() });
  emit();
}

/** Tests. */
export function __resetChannelMemberships(): void {
  cache.clear();
  emit();
}
