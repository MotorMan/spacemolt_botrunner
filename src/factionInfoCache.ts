/**
 * Shared, in-memory cache for the full `faction_info` member list.
 *
 * The web faction overview (and any other UI consumer) needs the *complete*
 * member roster, but the game paginates `faction_info` at 50 members per call.
 * Fetching every page for every bot that opens the faction tab hammers the game
 * server. This cache lets the FIRST bot pay the pagination cost once; every
 * later request for the same faction issues a single `faction_info` call (for
 * the always-fresh base info: treasury, wars, roles, etc.) and reuses the cached
 * member list.
 *
 * The cached member list is validated against the live `member_count` returned
 * by that single base call: as long as the count is unchanged the roster is
 * reused verbatim. A membership change (join/leave/invite/kick) bumps the count
 * and forces a re-pagination on the next request. Web-initiated membership or
 * role mutations also call `invalidateFactionInfoCache()` to drop the cache
 * immediately (so a kick/promote shows up without waiting for the count to
 * change), and the members tab has a manual "Refresh Members" button that
 * bypasses the cache entirely.
 *
 * Deliberately process-local and dependency-free: this is a live session cache,
 * not a persisted store. It is trivially unit-testable and cannot drift from the
 * game's own data (the single base call always re-validates the count).
 */

export interface FactionInfoCacheEntry {
  /** Full, de-paginated member roster. */
  members: unknown[];
  /** Total member count the roster was built from (== members.length). */
  memberCount: number;
  /** When the roster was assembled (ms epoch). */
  updatedAt: number;
}

const cache = new Map<string, FactionInfoCacheEntry>();

/** Hard cap on cached factions before the whole cache is dropped (safety valve). */
const CACHE_MAX_ENTRIES = 64;

/** Look up a cached roster by faction id, or undefined when absent. */
export function getFactionInfoCache(factionId: string): FactionInfoCacheEntry | undefined {
  return cache.get(factionId);
}

/**
 * True when a cached roster for `factionId` is present AND still matches the
 * live `memberCount` — i.e. it is safe to reuse without re-paginating.
 */
export function isFactionInfoCacheValid(factionId: string, memberCount: number): boolean {
  const entry = cache.get(factionId);
  return !!entry && entry.memberCount === memberCount && entry.members.length === memberCount;
}

/** Store (or replace) the cached roster for a faction id. */
export function setFactionInfoCache(
  factionId: string,
  members: unknown[],
  memberCount: number,
): void {
  if (!factionId) return;
  if (cache.size > CACHE_MAX_ENTRIES && !cache.has(factionId)) cache.clear();
  cache.set(factionId, { members, memberCount, updatedAt: Date.now() });
}

/** Drop a single faction's cached roster (e.g. after a kick/invite/promote). */
export function invalidateFactionInfoCache(factionId: string): void {
  cache.delete(factionId);
}

/**
 * Drop the entire cache. Called after web-initiated membership/role mutations
 * where the affected faction id is not readily known — these actions are rare
 * and manual, so clearing everything is cheap and always correct.
 */
export function clearFactionInfoCache(): void {
  cache.clear();
}