/**
 * Rescue Queue System - Manages queued rescues for our own bots.
 * Batches multiple rescues and optimizes routes to avoid unnecessary travel.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { join } from "path";
import { safeWriteFileSync } from "./diskSpaceGuard.js";

const DATA_DIR = join(process.cwd(), "data");
const QUEUE_FILE = join(DATA_DIR, "rescueQueue.json");

export interface QueuedRescue {
  /** Unique ID for this queued rescue */
  id: string;
  /** Username of the bot to rescue */
  targetUsername: string;
  /** System where the bot is located */
  system: string;
  /** POI where the bot is located */
  poi: string;
  /** Current fuel percentage */
  fuelPct: number;
  /** Whether the bot is docked */
  docked: boolean;
  /** When this rescue was added to the queue */
  addedAt: number;
  /** Whether this rescue has been completed */
  completed: boolean;
  /** Number of attempts made */
  attempts: number;
  /** Last attempt timestamp */
  lastAttemptAt?: number;
  /** Bot that has claimed this rescue (prevents duplicate work) */
  claimedBy?: string;
  /** When this rescue was claimed */
  claimedAt?: number;
}

export interface RescueQueueData {
  /** Queue of pending rescues */
  pending: QueuedRescue[];
  /** History of completed rescues */
  completed: QueuedRescue[];
  /** Current optimization plan */
  currentRoute?: {
    /** Systems to visit in order */
    systems: string[];
    /** Current index in the route */
    currentIndex: number;
    /** When this route was calculated */
    calculatedAt: number;
  };
}

export interface RescueQueue {
  pending: QueuedRescue[];
  completed: QueuedRescue[];
  currentRoute?: {
    systems: string[];
    currentIndex: number;
    calculatedAt: number;
  };
}

/**
 * Load the rescue queue from disk.
 */
export function loadRescueQueue(): RescueQueueData {
  try {
    if (existsSync(QUEUE_FILE)) {
      return JSON.parse(readFileSync(QUEUE_FILE, "utf-8"));
    }
  } catch (err) {
    console.warn("Could not load rescueQueue.json:", err);
  }
  return { pending: [], completed: [], currentRoute: undefined };
}

/**
 * Save the rescue queue to disk.
 */
export function saveRescueQueue(data: RescueQueueData): void {
  try {
    if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
    const payload = JSON.stringify(data, null, 2) + "\n";
    safeWriteFileSync(QUEUE_FILE, payload, Buffer.byteLength(payload, "utf-8"));
  } catch (err) {
    console.error("Error saving rescueQueue.json:", err);
  }
}

/**
 * Get the current rescue queue.
 */
export function getRescueQueue(): RescueQueue {
  const data = loadRescueQueue();
  return {
    pending: data.pending || [],
    completed: data.completed || [],
    currentRoute: data.currentRoute,
  };
}

/**
 * Add a rescue to the queue.
 * Returns the queued rescue if added, or existing if already queued.
 */
export function addToRescueQueue(
  targetUsername: string,
  system: string,
  poi: string,
  fuelPct: number,
  docked: boolean
): { added: boolean; rescue: QueuedRescue } {
  const data = loadRescueQueue();

  // Check if already in queue
  const existing = data.pending.find(
    r => r.targetUsername === targetUsername && !r.completed
  );

  if (existing) {
    // Update existing entry with latest info
    existing.system = system;
    existing.poi = poi;
    existing.fuelPct = fuelPct;
    existing.docked = docked;
    return { added: false, rescue: existing };
  }

  const rescue: QueuedRescue = {
    id: `${targetUsername}_${Date.now()}`,
    targetUsername,
    system,
    poi,
    fuelPct,
    docked,
    addedAt: Date.now(),
    completed: false,
    attempts: 0,
  };

  data.pending.push(rescue);
  saveRescueQueue(data);

  return { added: true, rescue };
}

/**
 * Get the next rescue to perform, optionally optimized by location.
 * If currentSystem is provided, returns rescues in the same system first.
 */
export function getNextRescue(currentSystem?: string): QueuedRescue | null {
  const data = loadRescueQueue();

  if (data.pending.length === 0) {
    return null;
  }

  // If we have a current system, prioritize rescues in the same system
  if (currentSystem) {
    const normalize = (s: string) => s.toLowerCase().replace(/_/g, ' ').trim();
    const sameSystemRescues = data.pending.filter(
      r => normalize(r.system) === normalize(currentSystem) && !r.completed
    );

    if (sameSystemRescues.length > 0) {
      // Return the most critical (lowest fuel) rescue in this system
      sameSystemRescues.sort((a, b) => a.fuelPct - b.fuelPct);
      return sameSystemRescues[0];
    }
  }

  // Otherwise, return the most critical rescue overall
  const pending = data.pending.filter(r => !r.completed);
  if (pending.length > 0) {
    pending.sort((a, b) => a.fuelPct - b.fuelPct);
    return pending[0];
  }

  return null;
}

/**
 * Get all rescues in a specific system.
 */
export function getRescuesInSystem(system: string): QueuedRescue[] {
  const data = loadRescueQueue();
  const normalize = (s: string) => s.toLowerCase().replace(/_/g, ' ').trim();
  return data.pending.filter(
    r => normalize(r.system) === normalize(system) && !r.completed
  );
}

/**
 * Mark a rescue as completed.
 */
export function markRescueCompleted(rescueId: string): void {
  const data = loadRescueQueue();

  const index = data.pending.findIndex(r => r.id === rescueId);
  if (index !== -1) {
    const rescue = data.pending[index];
    rescue.completed = true;
    rescue.lastAttemptAt = Date.now();

    // Move to completed history
    data.completed.unshift(rescue);
    if (data.completed.length > 100) {
      data.completed = data.completed.slice(0, 100);
    }

    // Remove from pending
    data.pending.splice(index, 1);
    saveRescueQueue(data);
  }
}

/**
 * Increment attempt counter for a rescue.
 */
export function incrementRescueAttempt(rescueId: string): void {
  const data = loadRescueQueue();

  const rescue = data.pending.find(r => r.id === rescueId);
  if (rescue) {
    rescue.attempts++;
    rescue.lastAttemptAt = Date.now();
    saveRescueQueue(data);
  }
}

/**
 * Claim a rescue for a specific bot to prevent duplicate work.
 * Returns true if successfully claimed, false if already claimed by another bot.
 */
export function claimRescue(rescueId: string, botUsername: string): boolean {
  const data = loadRescueQueue();

  const rescue = data.pending.find(r => r.id === rescueId);
  if (!rescue) {
    return false; // Rescue not found
  }

  if (rescue.claimedBy && rescue.claimedBy !== botUsername) {
    // Already claimed by another bot
    return false;
  }

  // Claim it
  rescue.claimedBy = botUsername;
  rescue.claimedAt = Date.now();
  saveRescueQueue(data);
  return true;
}

/**
 * Release a claim on a rescue (when completed, failed, or abandoned).
 */
export function releaseRescueClaim(rescueId: string, botUsername: string): void {
  const data = loadRescueQueue();

  const rescue = data.pending.find(r => r.id === rescueId);
  if (rescue && rescue.claimedBy === botUsername) {
    rescue.claimedBy = undefined;
    rescue.claimedAt = undefined;
    saveRescueQueue(data);
  }
}

/**
 * Check if a rescue is already claimed by another bot.
 */
export function isRescueClaimed(rescueId: string, excludeBot?: string): boolean {
  const data = loadRescueQueue();

  const rescue = data.pending.find(r => r.id === rescueId);
  if (!rescue || !rescue.claimedBy) {
    return false;
  }

  return rescue.claimedBy !== excludeBot;
}

/**
 * Get all unclaimed rescues in a specific system.
 */
export function getUnclaimedRescuesInSystem(system: string): QueuedRescue[] {
  const data = loadRescueQueue();
  const normalize = (s: string) => s.toLowerCase().replace(/_/g, ' ').trim();
  return data.pending.filter(
    r => normalize(r.system) === normalize(system) && !r.completed && !r.claimedBy
  );
}

/**
 * Clean up stale claims (older than 30 minutes - assumes bot died or got stuck).
 */
export function cleanupStaleClaims(maxAgeMs: number = 30 * 60 * 1000): void {
  const data = loadRescueQueue();
  const now = Date.now();

  data.pending.forEach(rescue => {
    if (rescue.claimedAt && (now - rescue.claimedAt) > maxAgeMs) {
      console.log(`[rescueQueue] Releasing stale claim on ${rescue.targetUsername} by ${rescue.claimedBy} (expired)`);
      rescue.claimedBy = undefined;
      rescue.claimedAt = undefined;
    }
  });

  saveRescueQueue(data);
}

/**
 * Optimize the rescue route based on current location.
 * Returns an ordered list of systems to visit.
 */
export function optimizeRescueRoute(
  currentSystem: string,
  maxStops?: number
): string[] {
  const data = loadRescueQueue();
  const pending = data.pending.filter(r => !r.completed);

  if (pending.length === 0) {
    return [];
  }

  // Group rescues by system
  const systemCounts = new Map<string, number>();
  for (const rescue of pending) {
    systemCounts.set(
      rescue.system,
      (systemCounts.get(rescue.system) || 0) + 1
    );
  }

  // Simple optimization: start from current system, visit systems with most rescues first
  const systems = Array.from(systemCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([system]) => system);

  // Limit stops if specified
  if (maxStops && systems.length > maxStops) {
    return systems.slice(0, maxStops);
  }

  return systems;
}

/**
 * Set the current optimized route.
 */
export function setCurrentRoute(systems: string[]): void {
  const data = loadRescueQueue();
  data.currentRoute = {
    systems,
    currentIndex: 0,
    calculatedAt: Date.now(),
  };
  saveRescueQueue(data);
}

/**
 * Get the current optimized route.
 */
export function getCurrentRoute(): {
  systems: string[];
  currentIndex: number;
  calculatedAt: number;
} | null {
  const data = loadRescueQueue();
  return data.currentRoute || null;
}

/**
 * Advance to the next system in the route.
 */
export function advanceRoute(): string | null {
  const data = loadRescueQueue();

  if (!data.currentRoute) {
    return null;
  }

  data.currentRoute.currentIndex++;

  if (data.currentRoute.currentIndex >= data.currentRoute.systems.length) {
    // Route completed
    data.currentRoute = undefined;
    saveRescueQueue(data);
    return null;
  }

  saveRescueQueue(data);
  return data.currentRoute.systems[data.currentRoute.currentIndex];
}

/**
 * Get the current system in the route.
 */
export function getCurrentRouteSystem(): string | null {
  const data = loadRescueQueue();

  if (!data.currentRoute) {
    return null;
  }

  return data.currentRoute.systems[data.currentRoute.currentIndex] || null;
}

/**
 * Remove any pending rescue entries for the given usernames.
 *
 * Used to clear the queue when one of our bots no longer needs rescue (e.g. it
 * refueled back above the threshold). The caller detects recovery from the same
 * cross-client fleet snapshot that originally flagged the bot, so a recovered
 * bot's stale entry is removed instead of lingering and being re-claimed forever.
 *
 * Returns the number of pending entries removed.
 */
export function removeRescuesByUsernames(usernames: string[]): number {
  if (!Array.isArray(usernames) || usernames.length === 0) return 0;
  const set = new Set(usernames.map(u => u.toLowerCase()));
  const data = loadRescueQueue();
  const before = data.pending.length;
  data.pending = data.pending.filter(r => !set.has(r.targetUsername.toLowerCase()));
  const removed = before - data.pending.length;
  if (removed > 0) saveRescueQueue(data);
  return removed;
}

/**
 * Clear the rescue queue (completed entries are kept in history).
 */
export function clearRescueQueue(): void {
  const data = loadRescueQueue();
  data.pending = [];
  saveRescueQueue(data);
}

/**
 * Get queue statistics.
 */
export function getQueueStats(): {
  pending: number;
  completed: number;
  systems: string[];
  totalRescues: number;
} {
  const data = loadRescueQueue();
  const pending = data.pending.filter(r => !r.completed);
  const systems = [...new Set(pending.map(r => r.system))];

  return {
    pending: pending.length,
    completed: data.completed.length,
    systems,
    totalRescues: pending.length + data.completed.length,
  };
}

/**
 * Remove stale entries from the queue.
 *
 * Entries are removed when any of these conditions hold:
 *  - The entry has never been attempted and is older than `maxAgeMs` (default 1h).
 *  - The entry was claimed by a bot but the claim is older than `claimTimeoutMs`
 *    (default 30 min) — the claiming bot presumably crashed or got stuck and never
 *    released the claim or marked the rescue completed.
 *
 * This prevents the queue from accumulating "zombie" entries that are claimed by a
 * dead bot and can never be re-claimed (claimRescue returns false for entries
 * claimed by another bot, and getUnclaimedRescuesInSystem skips claimed entries).
 */
export function cleanupStaleQueue(
  maxAgeMs: number = 60 * 60 * 1000,
  claimTimeoutMs: number = 30 * 60 * 1000,
): void {
  const data = loadRescueQueue();
  const now = Date.now();

  data.pending = data.pending.filter(r => {
    // Remove entries that have been attempted too many times without success —
    // these are almost certainly unresolvable (cloaked/full/moved) and would
    // otherwise block the queue indefinitely.
    if (r.attempts >= 5) {
      console.log(`[rescueQueue] Cleaning stale entry: ${r.targetUsername} (too many attempts: ${r.attempts})`);
      return false;
    }
    // Remove entries with stale claims — the claiming bot never completed or
    // released the claim within the claim timeout window. These are orphaned:
    // no other bot can re-claim them (claimRescue refuses them) and they are
    // never marked completed, so they accumulate in the file indefinitely.
    if (r.claimedBy && r.claimedAt && (now - r.claimedAt) > claimTimeoutMs) {
      console.log(`[rescueQueue] Releasing stale entry: ${r.targetUsername} claimed by ${r.claimedBy} (claim expired after ${claimTimeoutMs}ms)`);
      return false;
    }
    // Keep recent entries or ones that have been attempted (with non-stale claims)
    if (r.attempts > 0) {
      return true;
    }
    return now - r.addedAt < maxAgeMs;
  });

  saveRescueQueue(data);
}
