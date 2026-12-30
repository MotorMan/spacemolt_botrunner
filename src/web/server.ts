import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, writeFile, statSync } from "fs";
import { join } from "path";
import os from "os";
import type { BotStatus } from "../bot.js";
import { perf } from "../perf.js";
import { getBot, getTotalBandwidth, getDiscoveredBots, getBotStatuses } from "../botmanager.js";
import { chatBuffer, type ChatMessage } from "../chatbuffer.js";
import { mapStore, getMainNetworkSystems } from "../mapstore.js";
import { getTempBlacklist } from "../tempBlacklist.js";
import { getCombatFleetBlacklist } from "../combatFleetBlacklist.js";
import { catalogStore } from "../catalogstore.js";
import { botChatChannel } from "../bot_chat_channel.js";
import type { ServerWebSocket } from "bun";
import { getFacilityTransferLoadouts, saveFacilityTransferLoadout, deleteFacilityTransferLoadout, getStationCompletions, setLoadoutActive, setLoadoutForceFullDelivery, clearLoadoutCompletions, clearAllCompletions } from "../routines/fuelTransferTracking.js";
import { playerNameStore } from "../playernamestore.js";
import { wildlifeStore, type WildlifeFullData, type SystemWildlife } from "../wildlivestore.js";
import { repeaterStore, type RepeaterFullData } from "../repeaterstore.js";
import { ClientSyncMaster, type RegisteredClient, type PoiPayload, type MarketPayload, type CoordinationPayload, type PlayerNamePayload, type PassengerPayload, type BotStatusPush, type HelloResponse, type MarketQueryRequest, type MarketQueryResult, type PassengerQueryRequest, type PassengerQueryResult } from "../client_sync_master.js";
import { listSyncedFiles, readSyncedFile, mergeIntoFile, seedIntoFile, isPathSynced, type FileEntry } from "../client_sync_files.js";
import { configureSync, onPlayerNameUpdate, onCoordinationUpdate, onCivilianTransportUpdate, onRescueUpdate, setMarketQueryFn, setPassengerQueryFn, setPushFn, resolveMarketSource, queryRemotePassengers } from "../client_sync_hooks.js";
import { queryLocalMarket, getLocalMarketStatus } from "../market_local_source.js";
import { marketDetailsStore } from "../marketdetailsstore.js";
import { priceOverridesStore } from "../priceoverrides.js";
import { getAllInsuranceRecords, getInsuranceRecord } from "../insuranceTracker.js";
import { getCargoMoverItemStatuses } from "../routines/cargoMoverActivity.js";
import { reconcileDeliveredWithDestination, getCargoMoverSettings, resetCargoMoverAllTracking } from "../routines/cargo_mover.js";
import { resetInTransitData } from "../routines/cargoMoverInTransit.js";
import { resetCoordinationTracking } from "../routines/cargoMoverCoordination.js";
import {
  getFleetFtSummary,
  resetCoordinationTracking as resetFtCoordinationTracking,
  resetInTransitData as resetFtInTransitData,
  flushAllCoordinationData as flushAllFtCoordinationData,
} from "../routines/fuelTransferCoordination.js";
import { clearAllGifted, getGiftedSummary, getAllGiftedItems, clearGiftedForStation } from "../routines/fuelTransferGiftTracking.js";
import { setEnabled as setPerfEnabled } from "../perf.js";
import { refreshDiskSpaceState, getCurrentState, setAlertCallback as setDiskSpaceAlertCallback, setEmergencyCallback as setDiskSpaceEmergencyCallback, formatBytes, isWriteSafe, safeWriteFileSync, startMonitoring as startDiskSpaceMonitoring, stopMonitoring as stopDiskSpaceMonitoring, setThreshold as setDiskSpaceThreshold, getThreshold as getDiskSpaceThreshold, getPendingWrites, type DiskSpaceState } from "../diskSpaceGuard.js";
import { gzip as zlibGzip } from "node:zlib";
import { promisify } from "node:util";

const gzipAsync = promisify(zlibGzip);

/**
 * Gzip a JSON payload WITHOUT blocking the event loop.
 *
 * This used to be `Bun.gzipSync`, which compresses synchronously on the main
 * thread: ~70-80ms for a catalog/map-sized payload, paid on EVERY request
 * (wildlife full sync, wildlife deltas, catalog relay) by every connected
 * client. A handful of light clients polling budgets that as multiple
 * 80ms stalls per second in the same process that drives every bot socket —
 * exactly when the fleet can least afford it. `node:zlib`'s async gzip runs
 * on the libuv thread pool instead.
 *
 * Results are memoised by payload identity for the two endpoints whose
 * payload string is already cached upstream (wildlife JSON is memoised for
 * 10s), so repeat polls by many clients reuse one compression.
 */
const gzipCache = new Map<string, { json: string; gz: Uint8Array<ArrayBuffer> }>();
async function gzipJsonCached(key: string, json: string): Promise<Uint8Array<ArrayBuffer>> {
  const hit = gzipCache.get(key);
  if (hit && hit.json === json) return hit.gz;
  const buf = (await gzipAsync(json)) as Buffer;
  const gz = new Uint8Array(buf.length);
  gz.set(buf);
  gzipCache.set(key, { json, gz });
  return gz;
}

/** Async gzip without caching (for payloads that change every request). */
async function gzipJson(json: string): Promise<Uint8Array<ArrayBuffer>> {
  const buf = (await gzipAsync(json)) as Buffer;
  const gz = new Uint8Array(buf.length);
  gz.set(buf);
  return gz;
}

function getLocalIp(): string | null {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    const addrs = interfaces[name];
    if (!addrs) continue;
    for (const iface of addrs) {
      if (iface.family === "IPv4" && !iface.internal) {
        return iface.address;
      }
    }
  }
  return null;
}

// ── Types ──────────────────────────────────────────────────

export interface WebAction {
  type: "start" | "stop" | "stop_after_cycle" | "chat" | "saveSettings" | "exec" | "remove" | "shutdown" | "emergencyReturn" | "manual_rescue_request" | "pathfinder_calc" | "setClerkKey" | "listClerkPlayers" | "addClerkBots" | "setPerformanceMonitoring" | "bulkSetHunterMode" | "checkDiskSpace" | "discardPendingWrite" | "retryPendingWrites" | "setDiskSpaceThreshold";
  bot?: string;
  routine?: string;
  username?: string;
  password?: string;
  empire?: string;
  message?: string;
  channel?: string;
  registration_code?: string;
  settings?: Record<string, unknown>;
  command?: string;
  params?: Record<string, unknown>;
  /** Toggled value for the `setPerformanceMonitoring` action (live, no full save). */
  enabled?: boolean;
  /** Clerk API key supplied from Settings → General (replaces env SPACEMOLT_CLERK_API_KEY). */
  clerkApiKey?: string;
  /** Optional second Clerk API key, for adding bots owned by a different Clerk account. */
  clerkApiKey2?: string;
  /** Player ids selected to add as bots. */
  ids?: string[];
  /**
   * Clerk player selection state to persist alongside a General-settings save.
   * `displayed` is the set of player ids currently shown in the Add-Bots list;
   * `checked` is the subset the user left ticked. Any id in `displayed` that is
   * NOT in `checked` is removed from the persisted `clerk.bots` list (so
   * unchecking a bot and saving really removes it), while ids not in
   * `displayed` are left untouched (so bots added from an account the user
   * hasn't listed aren't accidentally wiped).
   */
  clerkSelection?: { checked?: string[]; displayed?: string[] };
}

export interface WebActionResult {
  ok: boolean;
  message?: string;
  error?: string;
  password?: string;
  settings?: Record<string, Record<string, unknown>>;
  data?: unknown;
}

export interface RoutineSettings {
  [routine: string]: Record<string, unknown>;
}

type WSData = {
  id: number;
  /** This socket's tab asked for map data (map or settings tab) — see the
   *  `tabState` handler. The map dump is only sent to sockets that asked. */
  wantsMap?: boolean;
  /** The one-time mapData dump was already sent on this socket. */
  sentMapDump?: boolean;
};

// ── Settings persistence ───────────────────────────────────

const DATA_DIR = join(import.meta.dir, "..", "..", "data");
const SETTINGS_FILE = join(DATA_DIR, "settings.json");
const STATS_FILE = join(DATA_DIR, "stats.json");
const MAIN_LOG_FILE = join(DATA_DIR, "main_logs.json");
const TAXES_FILE = join(DATA_DIR, "taxes.json");
const FLOCK_FILE = join(DATA_DIR, "flock.json");
const LAST_USED_ROUTINE_FILE = join(DATA_DIR, "lastUsedRoutine.json");
const ACTIVE_BOTS_FILE = join(DATA_DIR, "activeBots.json");

interface MainLogs {
  activity: string[];
  broadcast: string[];
  system: string[];
  faction: string[];
}

function loadMainLogs(): MainLogs {
  if (existsSync(MAIN_LOG_FILE)) {
    try {
      return JSON.parse(readFileSync(MAIN_LOG_FILE, "utf-8")) as MainLogs;
    } catch (err) {
      console.warn(`Warning: corrupt main_logs.json, starting fresh —`, err);
    }
  }
  return { activity: [], broadcast: [], system: [], faction: [] };
}

function saveMainLogs(logs: MainLogs): void {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  const payload = JSON.stringify(logs, null, 2) + "\n";
  const ok = safeWriteFileSync(MAIN_LOG_FILE, payload, Buffer.byteLength(payload, "utf-8"));
  if (!ok) console.warn(`[DiskSpace] main_logs.json write blocked`);
}

function loadSettings(): RoutineSettings {
  if (existsSync(SETTINGS_FILE)) {
    try {
      return JSON.parse(readFileSync(SETTINGS_FILE, "utf-8")) as RoutineSettings;
    } catch (err) {
      console.warn(`Warning: corrupt settings.json, starting fresh —`, err);
    }
  }
  return {};
}

export { loadSettings, saveSettings };

// ── Market query handler ───────────────────────────────────
// Called by the sync master (via peerRequest) when a trader on another client
// wants to know the best deal for an item. Reads local marketDetails.json,
// computes the best match, and returns a tiny response (~200 bytes) instead
// of transferring the full file (10MB+).
//
// The lookup itself lives in market_local_source.ts so this remote path and
// the in-client local path (used when the traders run in the SAME client as
// the market routines) can never diverge, and so both share one cached,
// item-indexed copy of the file instead of re-parsing 10MB per query.

export async function handleMarketQueryHandler(query: MarketQueryRequest): Promise<MarketQueryResult> {
  return queryLocalMarket(query);
}

export async function handlePassengerQueryHandler(query: PassengerQueryRequest): Promise<PassengerQueryResult> {
  const { livePassengers } = await import("../livePassengers.js");
  const at = livePassengers.getAtStation(query.systemId, query.stationId);
  return {
    ok: true,
    systemId: query.systemId,
    stationId: query.stationId,
    results: at.map(p => ({
      ok: true,
      citizenId: p.citizenId,
      name: p.name,
      accommodationClass: p.accommodationClass,
      citizenship: p.citizenship,
      destination: p.destination,
      destinationName: p.destinationName,
      destinationSystem: p.destinationSystem,
      fare: p.fare,
      bio: p.bio,
      lastSeen: p.lastSeen,
      destination_access_denied: p.destination_access_denied === true,
    })),
    count: at.length,
  };
}

// The WebServer keeps an in-memory copy of settings (`this.settings`) that most
// save paths write back to disk wholesale via `saveSettings(this.settings)`.
// `setClerkConfig` writes `clerk.bots` to disk directly, so we must keep this
// in-memory copy pointed at the same object and keep its `clerk` section in
// sync — otherwise the next routine/settings save silently clobbers the
// selected-bot list (added bots vanish on restart). `activeSettings` tracks the
// live in-memory object even when `this.settings` is reassigned on reload.
let activeSettings: RoutineSettings | null = null;

// ── Clerk (headless client) config persistence ─────────────
// Stored separately from `general` so the per-routine settings save (which
// replaces the whole `general` object) can't clobber the selected-bot list.

export interface ClerkConfig {
  /** Primary Clerk API key — headless-client credential that owns the player accounts. */
  apiKey: string;
  /** Optional second Clerk API key — lets you add bots owned by a different Clerk account. */
  apiKey2: string;
  /** Player ids the user has chosen to run as bots (a Clerk account can own hundreds). */
  bots: string[];
}

export function getClerkConfig(): ClerkConfig {
  const s = loadSettings();
  const c = (s.clerk as Record<string, unknown>) || {};
  return {
    apiKey: typeof c.apiKey === "string" ? c.apiKey : "",
    apiKey2: typeof c.apiKey2 === "string" ? c.apiKey2 : "",
    bots: Array.isArray(c.bots) ? (c.bots as string[]) : [],
  };
}

/**
 * Resolve every configured Clerk API key: env vars take precedence (kept for
 * the CLI / headless deployments), then the dashboard-supplied keys in
 * settings. Returns a de-duplicated, order-preserving list (env first).
 */
export function getClerkApiKeys(): string[] {
  const keys: string[] = [];
  if (process.env.SPACEMOLT_CLERK_API_KEY) keys.push(process.env.SPACEMOLT_CLERK_API_KEY);
  if (process.env.SPACEMOLT_CLERK_API_KEY_2) keys.push(process.env.SPACEMOLT_CLERK_API_KEY_2);
  const cfg = getClerkConfig();
  if (cfg.apiKey) keys.push(cfg.apiKey);
  if (cfg.apiKey2) keys.push(cfg.apiKey2);
  return [...new Set(keys)];
}

/**
 * Resolve the primary Clerk API key (env var takes precedence, kept for the
 * CLI / headless deployments, then the dashboard-supplied keys). Backward
 * compatible with callers that expect a single key.
 */
export function getClerkApiKey(): string | undefined {
  const keys = getClerkApiKeys();
  return keys[0] || undefined;
}

/** Merge a partial Clerk config into settings and persist it. */
export function setClerkConfig(partial: Partial<ClerkConfig>): ClerkConfig {
  const s = loadSettings();
  const c = (s.clerk as Record<string, unknown>) || {};
  if (typeof partial.apiKey === "string") c.apiKey = partial.apiKey;
  if (typeof partial.apiKey2 === "string") c.apiKey2 = partial.apiKey2;
  if (Array.isArray(partial.bots)) c.bots = partial.bots;
  s.clerk = c;
  // Keep the in-memory settings copy (used by every other save path) in sync so
  // a later `saveSettings(this.settings)` doesn't overwrite clerk.bots with a
  // stale version and drop freshly-added/removed bots.
  if (activeSettings) activeSettings.clerk = c;
  saveSettings(s);
  return c as unknown as ClerkConfig;
}

export interface LastUsedRoutineData {
  [botUsername: string]: string;
}

function loadLastUsedRoutines(): LastUsedRoutineData {
  if (existsSync(LAST_USED_ROUTINE_FILE)) {
    try {
      return JSON.parse(readFileSync(LAST_USED_ROUTINE_FILE, "utf-8")) as LastUsedRoutineData;
    } catch (err) {
      console.warn(`Warning: corrupt lastUsedRoutine.json, starting fresh —`, err);
    }
  }
  return {};
}

function saveLastUsedRoutine(botUsername: string, routine: string): void {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  const data = loadLastUsedRoutines();
  data[botUsername] = routine;
  const payload = JSON.stringify(data, null, 2) + "\n";
  safeWriteFileSync(LAST_USED_ROUTINE_FILE, payload, Buffer.byteLength(payload, "utf-8"));
}

function getLastUsedRoutine(botUsername: string): string | null {
  const data = loadLastUsedRoutines();
  return data[botUsername] || null;
}

function getAllLastUsedRoutines(): LastUsedRoutineData {
  return loadLastUsedRoutines();
}

export { loadLastUsedRoutines, saveLastUsedRoutine, getLastUsedRoutine, getAllLastUsedRoutines };

// ── Active bots snapshot (survives client restarts) ──────────
// The dashboard's bot list is driven by `latestStatuses`, which is empty until
// the library reconnects the selected bots. That made the fleet "pop in" one
// card at a time after every restart (and the window resize with each). We
// persist a snapshot of the last-known statuses to disk and rehydrate
// `latestStatuses` from it at startup, so the last-active bots appear
// immediately — flagged `offline` (Reconnecting…) until a live status arrives.
// Only bots that are still in the selected-bot list (`clerk.bots`) are seeded,
// so a bot that was removed never lingers as a ghost card.

interface ActiveBotsFile {
  bots: BotStatus[];
}

function loadActiveBots(): BotStatus[] {
  if (!existsSync(ACTIVE_BOTS_FILE)) return [];
  try {
    const data = JSON.parse(readFileSync(ACTIVE_BOTS_FILE, "utf-8")) as ActiveBotsFile;
    const list = Array.isArray(data.bots) ? data.bots : [];
    const selected = new Set(getClerkConfig().bots);
    // Keep only bots we still intend to reconnect, and flag them offline.
    const seeded = list
      .filter((b) => b && typeof b.username === "string" && selected.has(b.username))
      .map((b) => ({ ...b, offline: true }));
    return seeded;
  } catch (err) {
    console.warn(`Warning: corrupt activeBots.json, starting fresh —`, err);
    return [];
  }
}

let activeBotsSaveTimer: ReturnType<typeof setTimeout> | null = null;
let activeBotsDirty = false;
let latestActiveStatuses: BotStatus[] = [];

// Snapshot is only used to rehydrate the dashboard on restart, so a long
// debounce is fine and greatly reduces SSD wear (was 5s).
const ACTIVE_BOTS_SAVE_DEBOUNCE_MS = 120_000;

function scheduleActiveBotsSave(statuses: BotStatus[]): void {
  // Persist a clean (non-offline) snapshot of the live fleet so the next
  // restart rehydrates from real last-known data rather than stale ghosts.
  latestActiveStatuses = statuses;
  activeBotsDirty = true;
  if (activeBotsSaveTimer) return;
  activeBotsSaveTimer = setTimeout(() => {
    activeBotsSaveTimer = null;
    if (!activeBotsDirty) return;
    activeBotsDirty = false;
    try {
      if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
      const clean = latestActiveStatuses.map(({ offline, ...rest }) => rest);
      const payload = JSON.stringify({ bots: clean } as ActiveBotsFile, null, 2) + "\n";
      safeWriteFileSync(ACTIVE_BOTS_FILE, payload, Buffer.byteLength(payload, "utf-8"));
    } catch (err) {
      console.warn(`Warning: failed to save activeBots.json —`, err);
    }
  }, ACTIVE_BOTS_SAVE_DEBOUNCE_MS);
}

/** Write any pending activeBots snapshot to disk immediately (call on shutdown). */
function flushActiveBotsSave(): void {
  if (activeBotsSaveTimer) {
    clearTimeout(activeBotsSaveTimer);
    activeBotsSaveTimer = null;
  }
  if (!activeBotsDirty) return;
  activeBotsDirty = false;
  try {
    if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
    const clean = latestActiveStatuses.map(({ offline, ...rest }) => rest);
    const payload = JSON.stringify({ bots: clean } as ActiveBotsFile, null, 2) + "\n";
    safeWriteFileSync(ACTIVE_BOTS_FILE, payload, Buffer.byteLength(payload, "utf-8"));
  } catch (err) {
    console.warn(`Warning: failed to flush activeBots.json —`, err);
  }
}

const STOPPED_STATE_FILE = join(DATA_DIR, "stoppedState.json");

export interface StoppedStateData {
  [botUsername: string]: "user" | "emergency" | true;
}

function loadStoppedState(): StoppedStateData {
  if (existsSync(STOPPED_STATE_FILE)) {
    try {
      return JSON.parse(readFileSync(STOPPED_STATE_FILE, "utf-8")) as StoppedStateData;
    } catch (err) {
      console.warn(`Warning: corrupt stoppedState.json, starting fresh —`, err);
    }
  }
  return {};
}

export function saveStoppedState(botUsername: string, reason: "user" | "emergency" | true): void {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  const data = loadStoppedState();
  data[botUsername] = reason;
  const payload = JSON.stringify(data, null, 2) + "\n";
  const ok = safeWriteFileSync(STOPPED_STATE_FILE, payload, Buffer.byteLength(payload, "utf-8"));
  if (!ok) console.warn(`[DiskSpace] stoppedState.json write blocked`);
}

export function getStoppedState(botUsername: string): "user" | "emergency" | true | null {
  const data = loadStoppedState();
  return data[botUsername] || null;
}

export function clearStoppedState(botUsername: string): void {
  const data = loadStoppedState();
  if (data[botUsername] !== undefined) {
    delete data[botUsername];
    const payload = JSON.stringify(data, null, 2) + "\n";
    const ok = safeWriteFileSync(STOPPED_STATE_FILE, payload, Buffer.byteLength(payload, "utf-8"));
    if (!ok) console.warn(`[DiskSpace] stoppedState.json clear write blocked`);
  }
}

/** Whether customs stopping and lockouts are globally disabled (Settings → General). */
export function isCustomsDisabled(): boolean {
  const settings = loadSettings();
  const general = (settings.general as Record<string, unknown>) || {};
  return general.disableCustoms === true;
}

/** Get the global system blacklist from settings. */
export function getSystemBlacklist(): string[] {
  const settings = loadSettings();
  // Support multiple storage formats for backward compatibility
  const raw = (settings.system_blacklist as any) 
           || (settings.systemBlacklist as any) 
           || [];
  // Handle both direct array storage and nested object storage
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object' && Array.isArray(raw.system_blacklist)) {
    return raw.system_blacklist;
  }
  if (raw && typeof raw === 'object' && Array.isArray(raw.systemBlacklist)) {
    return raw.systemBlacklist;
  }
  return [];
}

/** Get the frontier system blacklist from settings.
 *  These are one-way wormhole systems with no return path.
 *  Only explorers (with pathfinder drives) can safely enter these. */
export function getFrontierSystemBlacklist(): string[] {
  const settings = loadSettings();
  const raw = (settings.frontier_system_blacklist as any)
           || (settings.frontierSystemBlacklist as any)
           || (settings.frontier_blacklist as any)
           || [];
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object' && Array.isArray(raw.frontier_system_blacklist)) {
    return raw.frontier_system_blacklist;
  }
  if (raw && typeof raw === 'object' && Array.isArray(raw.frontierSystemBlacklist)) {
    return raw.frontierSystemBlacklist;
  }
  return [];
}

/** Get the HARD-BAN system list from settings.
 *
 *  Unlike the system/frontier/temp/combat-fleet blacklists, the hard-ban list is
 *  TRULY non-bypassable: it is enforced unconditionally inside mapStore routing
 *  and target selection, so no routine, cloak state, Pathfinder Drive, or
 *  faction-gate exemption can enter these systems. Use it for systems that are
 *  lethal to any ship (e.g. repeater systems that see through cloak and turn the
 *  whole faction kill-on-sight). */
export function getHardBanSystems(): string[] {
  const settings = loadSettings();
  const raw = (settings.hard_ban_systems as any)
           || (settings.hardBanSystems as any)
           || [];
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object' && Array.isArray(raw.hard_ban_systems)) {
    return raw.hard_ban_systems;
  }
  if (raw && typeof raw === 'object' && Array.isArray(raw.hardBanSystems)) {
    return raw.hardBanSystems;
  }
  return [];
}

/** Combat routines that can actually kill dangerous repeaters. These are
 *  exempt from the temp danger-blacklist so they can enter a banned system and
 *  clear the threat. Keys match the ROUTINES map in botmanager.ts. */
const TEMP_BLACKLIST_EXEMPT_ROUTINES = new Set([
  "hunter",
  "fleet_hunter_commander",
  "fleet_hunter_subordinate",
]);

/** Get the effective system blacklist for a specific bot.
 *  Combines the global system blacklist with auto-detected frontier systems (systems outside the main ~506 network),
 *  but excludes frontier systems for explorers (who have pathfinder drives).
 *
 *  The TEMP blacklist (systems where a miner was ambushed by dangerous
 *  repeaters) is appended for every routine EXCEPT the combat routines that
 *  can actually kill the repeaters (hunters / fleet hunters). Those must be
 *  able to enter a temp-blacklisted system to clear the threat. The ban is
 *  unconditional for everyone else (miners, traders, etc.) because those
 *  repeaters attack through cloak.
 *
 *  The COMBAT-FLEET blacklist (permanent, combat-fleet-only systems) is
 *  appended the same way. A miner travelling with a Combat Drone escort has
 *  these entries removed again in getMiningBlacklist (miner.ts). */
export function getEffectiveSystemBlacklist(bot: { routineName: string | null; username?: string }): string[] {
  const systemBlacklist = getSystemBlacklist();
  const routine = bot?.routineName?.toLowerCase() ?? "";
  // Combat routines that can kill repeaters are exempt from the danger-bans.
  const combatExempt = TEMP_BLACKLIST_EXEMPT_ROUTINES.has(routine);
  const tempBlacklist = combatExempt ? [] : getTempBlacklist();
  const combatFleetBlacklist = combatExempt ? [] : getCombatFleetBlacklist();
  // Explorer/pathfinder roam the frontier by design. return_home/goto are
  // manually-initiated "go exactly where I say" routines — the user may name a
  // frontier home/destination that is only reachable via a wormhole, so the
  // frontier blanket blacklist must not block them. rescue must be able to
  // reach a stranded bot in ANY system, including Frontier systems that are
  // now open to normal jump-gate travel (a faction gate is a permanent two-way
  // connection, so there is no stranding risk). Routing still only follows
  // real jump-gate `connections` — never one-way wormholes (rescue never sets
  // allowWormholes) — so exempting rescue cannot send it into a wormhole-only
  // frontier system. All of these still honor the explicit/temp/combat bans
  // above.
  if (routine === "explorer" || routine === "pathfinder" || routine === "return_home" || routine === "goto" || routine === "rescue") {
    return [...systemBlacklist, ...tempBlacklist, ...combatFleetBlacklist];
  }

  // Check if frontier blocking is enabled for this bot
  const settings = loadSettings();
  const minerSettings = settings.miner || {};
  const botSettings = bot?.username ? (settings[bot.username] || {}) : {};
  const globalBlockFrontier = minerSettings.blockFrontierSystems !== false;
  const botBlockFrontier = botSettings.blockFrontierSystems !== undefined ? botSettings.blockFrontierSystems : globalBlockFrontier;

  if (!botBlockFrontier) {
    return [...systemBlacklist, ...tempBlacklist, ...combatFleetBlacklist];
  }

  // Auto-detect frontier systems: any system NOT in the main network
  const mainNetworkSystems = getMainNetworkSystems();
  const allSystems = mapStore.getAllSystems();
  const frontierSystems: string[] = [];
  for (const sysId of Object.keys(allSystems)) {
    if (!mainNetworkSystems.has(sysId.toLowerCase())) {
      frontierSystems.push(sysId);
    }
  }

  return [...systemBlacklist, ...frontierSystems, ...tempBlacklist, ...combatFleetBlacklist];
}

/** Get the global station blacklist from settings. These are POI ids (or
 *  "system|poiId" keys) that must never be treated as a usable station —
 *  e.g. outposts the bot cannot dock at because they can never be set public. */
export function getStationBlacklist(): string[] {
  const settings = loadSettings();
  const raw = (settings.station_blacklist as any)
           || (settings.stationBlacklist as any)
           || [];
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object' && Array.isArray(raw.station_blacklist)) {
    return raw.station_blacklist;
  }
  if (raw && typeof raw === 'object' && Array.isArray(raw.stationBlacklist)) {
    return raw.stationBlacklist;
  }
  return [];
}

/** Gates (identified by the destination system reached via the gate) that are
 *  explicitly APPROVED for use even though they charge a toll. A toll gate that
 *  is NOT in this list — and is not the bot's own faction gate — is blocked so
 *  routines route around it instead of paying the toll. Read from
 *  Settings → Gate Network → approvedGates. */
export function getApprovedGates(): string[] {
  const settings = loadSettings();
  const gn = (settings.gate_network as Record<string, unknown>) || {};
  const raw = gn.approvedGates;
  return Array.isArray(raw) ? raw.filter((s): s is string => typeof s === "string") : [];
}

/** Gates explicitly BLOCKED from use regardless of whether they charge a toll.
 *  Read from Settings → Gate Network → blockedGates. */
export function getBlockedGates(): string[] {
  const settings = loadSettings();
  const gn = (settings.gate_network as Record<string, unknown>) || {};
  const raw = gn.blockedGates;
  return Array.isArray(raw) ? raw.filter((s): s is string => typeof s === "string") : [];
}

function saveSettings(s: RoutineSettings): void {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  const payload = JSON.stringify(s, null, 2) + "\n";
  const ok = safeWriteFileSync(SETTINGS_FILE, payload, Buffer.byteLength(payload, "utf-8"));
  if (!ok) {
    console.warn(`[DiskSpace] settings.json write blocked — buffered for retry`);
  }
  // Keep the non-bypassable hard-ban set in sync with the persisted list.
  try {
    mapStore.setHardBanSystems(getHardBanSystems());
  } catch { /* best-effort */ }
}

// ── Flock settings persistence (separate file) ──────────────

interface FlockSettingsData {
  flockGroups: Record<string, unknown>[];
  assignments: Record<string, Record<string, unknown>>;
}

function loadFlockSettings(): FlockSettingsData {
  if (existsSync(FLOCK_FILE)) {
    try {
      return JSON.parse(readFileSync(FLOCK_FILE, "utf-8")) as FlockSettingsData;
    } catch (err) {
      console.warn(`Warning: corrupt flock.json, starting fresh —`, err);
    }
  }
  return { flockGroups: [], assignments: {} };
}

function saveFlockSettings(data: FlockSettingsData): void {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  const payload = JSON.stringify(data, null, 2) + "\n";
  const ok = safeWriteFileSync(FLOCK_FILE, payload, Buffer.byteLength(payload, "utf-8"));
  if (!ok) console.warn(`[DiskSpace] flock.json write blocked`);
}

// ── Static file serving ──────────────────────────────────────

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".eot": "application/vnd.ms-fontobject",
  ".map": "application/json",
};

function getMimeType(pathname: string): string {
  const ext = pathname.substring(pathname.lastIndexOf(".")).toLowerCase();
  return MIME_TYPES[ext] || "application/octet-stream";
}

async function serveStaticFile(pathname: string, webDir: string): Promise<Response | null> {
  // Security: prevent directory traversal
  const normalized = pathname.replace(/[?#].*$/, ""); // strip query/hash
  if (normalized.includes("..") || normalized.includes("//")) return null;

  const filePath = join(webDir, normalized);
  
  // Ensure the resolved path is within webDir
  const resolvedFilePath = filePath.replace(/\\/g, "/");
  const resolvedWebDir = webDir.replace(/\\/g, "/");
  if (!resolvedFilePath.startsWith(resolvedWebDir)) return null;

  if (!existsSync(filePath)) return null;

  try {
    const stats = statSync(filePath);
    if (!stats.isFile()) return null;

    const content = readFileSync(filePath);
    return new Response(content, {
      headers: {
        "Content-Type": getMimeType(filePath),
        "Cache-Control": "no-store",
      },
    });
  } catch {
    return null;
  }
}

// ── Stats persistence ─────────────────────────────────────

interface DayStats {
  mined: number;
  crafted: number;
  trades: number;
  profit: number;
  systems: number;
}

interface StatsFile {
  daily: Record<string, Record<string, DayStats>>;   // bot -> date -> stats
  lastSeen: Record<string, DayStats>;                 // bot -> snapshot
}

function loadStats(): StatsFile {
  if (existsSync(STATS_FILE)) {
    try {
      return JSON.parse(readFileSync(STATS_FILE, "utf-8")) as StatsFile;
    } catch (err) {
      console.warn(`Warning: corrupt stats.json, starting fresh —`, err);
    }
  }
  return { daily: {}, lastSeen: {} };
}

function saveStats(s: StatsFile): void {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  const payload = JSON.stringify(s, null, 2) + "\n";
  const ok = safeWriteFileSync(STATS_FILE, payload, Buffer.byteLength(payload, "utf-8"));
  if (!ok) console.warn(`[DiskSpace] stats.json write blocked`);
}

function todayStr(): string {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
}

function pruneOldDates(daily: Record<string, Record<string, DayStats>>, maxAgeDays = 30): void {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - maxAgeDays);
  const cutoffStr = cutoff.toISOString().slice(0, 10);
  for (const bot of Object.keys(daily)) {
    for (const date of Object.keys(daily[bot])) {
      if (date < cutoffStr) delete daily[bot][date];
    }
    if (Object.keys(daily[bot]).length === 0) delete daily[bot];
  }
}

// ── WebServer ──────────────────────────────────────────────

const MAX_LOG_BUFFER = 200;

/** How long a built creature snapshot may be reused before it is rebuilt. */
const WILDLIFE_JSON_TTL_MS = 10_000;
/** Drop the snapshot entirely once nothing has asked for it for this long. */
const WILDLIFE_JSON_IDLE_MS = 60_000;

/** How long a built repeater snapshot may be reused before it is rebuilt. */
const REPEATER_JSON_TTL_MS = 10_000;
/** Drop the snapshot entirely once nothing has asked for it for this long. */
const REPEATER_JSON_IDLE_MS = 60_000;

const MAIN_LOG_SAVE_DEBOUNCE_MS = 5000;

export class WebServer {
  private port: number;
  private server: ReturnType<typeof Bun.serve> | null = null;
  private clients = new Set<ServerWebSocket<WSData>>();
  private nextClientId = 1;

  // Cached serialized payloads so we don't re-stringify the ~1.1MB map on
  // every connection (reconnect storms / multiple tabs would otherwise
  // multiply the cost and stall the single-threaded event loop).
  private mapDataCache: string | null = null;
  private catalogCache: string | null = null;
  private statsCache: string | null = null;

  // Log buffers for scrollback on reconnect (persisted to disk)
  private activityLog: string[];
  private broadcastLog: string[];
  private systemLog: string[];
  private factionLog: string[];
  private mainLogsDirty = false;
  private mainLogSaveTimer: ReturnType<typeof setTimeout> | null = null;

  // Per-bot activity log buffers (username -> lines)
  private botLogs = new Map<string, string[]>();

  // Latest bot statuses for initial page load
  private latestStatuses: BotStatus[] = [];

  // Bots rehydrated from the persisted snapshot at startup (offline /
  // "Reconnecting…"). Kept separate so live statuses can replace them
  // one-by-one as each bot reconnects, instead of the whole list being wiped
  // by a `refreshStatusTable` tick while the fleet is still connecting.
  private seededOffline = new Map<string, BotStatus>();

  // Persisted routine settings
  settings: RoutineSettings;

  // Persisted stats
  private statsData: StatsFile;

  // Action callback — set by botmanager
  onAction: ((action: WebAction) => Promise<WebActionResult>) | null = null;

  // Shutdown callback — set by botmanager. `restart` is true when the user
  // asked to restart the client (re-pull updates) rather than fully shut down.
  onShutdown: ((restart?: boolean) => Promise<void>) | null = null;

  // Empire official alert callback — set by botmanager
  onEmpireAlert: ((sender: string, content: string) => void) | null = null;

  // Available routines — set by botmanager
  routines: string[] = [];

  // Client sync state
  private syncMaster: ClientSyncMaster | null = null;

  // Bandwidth tracking
  private wsBytesByType = new Map<string, number>();
  private wsTotalBytes = 0;
  private wsBytesTimer: ReturnType<typeof setInterval> | null = null;

  // Memoized creature snapshot (see getWildlifeJson)
  private wildlifeJsonCache: { json: string; builtAt: number; lastUsed: number } | null = null;
  // Memoized repeater snapshot (see getRepeatersJson)
  private repeaterJsonCache: { json: string; builtAt: number; lastUsed: number } | null = null;

constructor(port: number = 3000) {
    this.port = port;
    this.settings = loadSettings();
    activeSettings = this.settings;
    delete (this.settings as Record<string, unknown>).flock;
    if (!this.settings.module_seller) {
      this.settings.module_seller = {
        homeSystem: "",
        homeStation: "",
        fuelCostPerJump: 50,
        refuelThreshold: 50,
        repairThreshold: 40,
        priceMode: "premium",
        premiumPct: 5,
        undercutCr: 100,
        sellAtHome: true,
        maxQtyDefault: 10,
        moduleItems: [],
      };
      saveSettings(this.settings);
    }
if (!this.settings.fuel_service) {
       this.settings.fuel_service = {
         stations: [],
         facilityConfigs: [],
         refuelThreshold: 35,
         repairThreshold: 40,
         autoCloak: false,
         serviceAllEmpires: false,
         refreshIntervalSec: 300,
       };
       saveSettings(this.settings);
     }
    if (!this.settings.clientSync) {
      this.settings.clientSync = {
        enabled: false,
        mode: "slave",
        masterUrl: "http://192.168.1.100:3000",
        apiKey: "",
        password: "",
        label: "",
        pollIntervalSec: 15,
        syncMap: true,
        syncMarket: true,
        syncCatalog: true,
        syncStats: true,
        syncBotChat: true,
        syncPlayerNames: true,
        syncCoordination: true,
        syncCivilianTransport: true,
        syncRescue: true,
        syncWildlife: true,
        allowRemoteBotsInDropdowns: true,
        remoteBotNameStyle: "prefix",
        pushLocalDiscoveries: true,
        selfUrl: "",
        disabledSyncFiles: [],
      };
      saveSettings(this.settings);
    }
    if (this.settings.clientSync.mode === "master" && !this.settings.clientSync.apiKey) {
      const generatedKey = `master_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      this.settings.clientSync.apiKey = generatedKey;
      saveSettings(this.settings);
    }
    // When this node is the client-sync MASTER, bring the master up eagerly at
    // startup (not just on the first inbound /api/client-sync request). This
    // publishes it on globalThis so botmanager.getCombinedFleetStatus — which
    // the rescue routine uses for its cross-client fleet poll — can find it
    // immediately, and it lets slaves register before the rescue bot runs its
    // first scan. Without this, a rescue bot on the master node never saw the
    // connected slaves' pushed bot statuses.
    if (this.settings.clientSync.mode === "master") {
      if (!this.syncMaster) {
        this.syncMaster = new ClientSyncMaster(this.settings.clientSync);
        (globalThis as unknown as { syncMaster: ClientSyncMaster }).syncMaster = this.syncMaster;
        this.syncMaster.saveSettings();
      }
      this.syncMaster.startFileSync((this.settings.clientSync.pollIntervalSec as number) || 15);
      this.setupMasterWildlifePush();
    }
    // Initialize periodic refresh setting in general
    if (!this.settings.general || typeof this.settings.general !== "object") {
      this.settings.general = {};
    }
    if ((this.settings.general as Record<string, unknown>).periodicRefreshSec === undefined) {
      (this.settings.general as Record<string, unknown>).periodicRefreshSec = 30;
      saveSettings(this.settings);
    }
    // Initialize market_routine defaults
    if (!this.settings.market_routine) {
      this.settings.market_routine = {};
    }
    const mr = this.settings.market_routine as Record<string, unknown>;
    if (mr.creditDepositThreshold === undefined) {
      mr.creditDepositThreshold = 100000;
      saveSettings(this.settings);
    }
    if (mr.creditDepositIntervalSec === undefined) {
      mr.creditDepositIntervalSec = 300;
      saveSettings(this.settings);
    }
    // Initialize station_keeping defaults
    if (!this.settings.station_keeping) {
      this.settings.station_keeping = {};
      saveSettings(this.settings);
    }
    this.statsData = loadStats();
    const mainLogs = loadMainLogs();
    this.activityLog = mainLogs.activity.slice(-MAX_LOG_BUFFER);
    this.broadcastLog = mainLogs.broadcast.slice(-MAX_LOG_BUFFER);
    this.systemLog = mainLogs.system.slice(-MAX_LOG_BUFFER);
    this.factionLog = mainLogs.faction.slice(-MAX_LOG_BUFFER);
    // Rehydrate the last-active bot list so the dashboard shows the fleet
    // immediately on restart instead of starting blank and popping in cards.
    const seeded = loadActiveBots();
    this.seededOffline = new Map(seeded.map((b) => [b.username, b]));
    this.latestStatuses = seeded;
    this.applyInitialLogSettings();

    this.wsBytesTimer = setInterval(() => {
      this.logWsBytesSummary();
      this.evictWildlifeJson();
      this.evictRepeaterJson();
    }, 10000);
  }

  /**
   * Serialized creature snapshot for the creatures page / sync pull.
   *
   * The page polls every 5s and the store now reads cold systems from disk on
   * demand, so both the read and the ~6MB stringify are memoized briefly and
   * dropped again once nobody is looking.
   */
  private getWildlifeJson(): string {
    const now = Date.now();
    if (this.wildlifeJsonCache && now - this.wildlifeJsonCache.builtAt < WILDLIFE_JSON_TTL_MS) {
      this.wildlifeJsonCache.lastUsed = now;
      return this.wildlifeJsonCache.json;
    }
    const json = JSON.stringify(wildlifeStore.getFullData());
    this.wildlifeJsonCache = { json, builtAt: now, lastUsed: now };
    return json;
  }

   private evictWildlifeJson(): void {
    if (!this.wildlifeJsonCache) return;
    if (Date.now() - this.wildlifeJsonCache.lastUsed > WILDLIFE_JSON_IDLE_MS) {
      this.wildlifeJsonCache = null;
    }
  }

  /** Force-invalidate the wildlife JSON cache so a merge-triggered re-stringify
   *  happens on the next GET /api/client-sync/wildlife (or /api/wildlife). */
  private invalidateWildlifeJson(): void {
    this.wildlifeJsonCache = null;
  }

  /**
   * Serialized repeater snapshot for the repeaters page / sync pull.
   */
  private getRepeatersJson(): string {
    const now = Date.now();
    if (this.repeaterJsonCache && now - this.repeaterJsonCache.builtAt < REPEATER_JSON_TTL_MS) {
      this.repeaterJsonCache.lastUsed = now;
      return this.repeaterJsonCache.json;
    }
    const json = JSON.stringify(repeaterStore.getFullData());
    this.repeaterJsonCache = { json, builtAt: now, lastUsed: now };
    return json;
  }

  private evictRepeaterJson(): void {
    if (!this.repeaterJsonCache) return;
    if (Date.now() - this.repeaterJsonCache.lastUsed > REPEATER_JSON_IDLE_MS) {
      this.repeaterJsonCache = null;
    }
  }

  /** Force-invalidate the repeater JSON cache. */
  private invalidateRepeaterJson(): void {
    this.repeaterJsonCache = null;
  }

  /**
   * Wire up the wildlife push hook so that when the master node's OWN bots
   * discover creatures (wildlivestore.drainPushes → onWildlifeUpdate), the
   * change is recorded on the master's wildlife version + changelog. This makes
   * local discoveries propagate to connected light clients as deltas — exactly
   * "as if a bot on the master saw it." Light/slave nodes set their own push fn
   * (forwarding to this master over HTTP) in botmanager.ts; that path is
   * mutually exclusive with this one.
   */
  private setupMasterWildlifePush(): void {
    if (this.syncMaster?.getMode() !== "master") return;
    setPushFn(async (type, payload) => {
      if (type !== "wildlife") return;
      const wrapper = payload.data as { system?: string; data?: SystemWildlife } | undefined;
      const sysData = wrapper?.data;
      const sysId = wrapper?.system || (sysData as SystemWildlife | undefined)?.system;
      if (!sysData || !sysId) return;
      this.syncMaster?.recordWildlifeUpdate("local", { system: sysId, data: sysData });
      this.invalidateWildlifeJson();
      this.invalidateRepeaterJson();
    });
  }

  /** Account for an outbound WS payload. Callers pass the already-serialized
   *  string so nothing is ever stringified twice just to be measured. */
  private trackWsBytesRaw(jsonStr: string, fallbackType: string): void {
    const len = Buffer.byteLength(jsonStr, "utf8");
    this.wsTotalBytes += len;
    this.wsBytesByType.set(fallbackType, (this.wsBytesByType.get(fallbackType) || 0) + len);
  }

  private logWsBytesSummary(): void {
    if (this.wsTotalBytes === 0) return;
    const lines: string[] = [
      `[WS_BW] 10s summary: ${(this.wsTotalBytes / 1024 / 1024).toFixed(2)} MB total`,
    ];
    const sorted = [...this.wsBytesByType.entries()].sort((a, b) => b[1] - a[1]);
    for (const [type, bytes] of sorted) {
      lines.push(`  ${type}: ${(bytes / 1024 / 1024).toFixed(2)} MB`);
    }
    console.log(lines.join("\n"));
    this.wsTotalBytes = 0;
    this.wsBytesByType.clear();
  }

  applyInitialLogSettings(): void {
    const { setDebugLog, setActivityLog } = require("../debug.js");
    if ((this.settings.general as Record<string, unknown>)?.disableDebugLog === true) {
      setDebugLog(false);
    }
    if ((this.settings.general as Record<string, unknown>)?.disableActivityLog === true) {
      setActivityLog(false);
    }
  }

  /** Schedule save of main logs to disk (debounced). */
  private scheduleMainLogSave(): void {
    if (this.mainLogSaveTimer) return;
    this.mainLogsDirty = true;
    this.mainLogSaveTimer = setTimeout(() => {
      if (this.mainLogsDirty) {
        saveMainLogs({
          activity: this.activityLog,
          broadcast: this.broadcastLog,
          system: this.systemLog,
          faction: this.factionLog,
        });
        this.mainLogsDirty = false;
        this.mainLogSaveTimer = null;
      }
    }, MAIN_LOG_SAVE_DEBOUNCE_MS);
  }

  getSettings(routine: string): Record<string, unknown> {
    return this.settings[routine] || {};
  }

  saveRoutineSettings(routine: string, s: Record<string, unknown>): void {
    this.settings[routine] = s;
    saveSettings(this.settings);
    this.applySettingsChanges(routine, s);
  }

  applySettingsChanges(routine: string, s: Record<string, unknown>): void {
    if (routine === "general") {
      const { setDebugLog, setActivityLog } = require("../debug.js");
      if (s.disableDebugLog !== undefined) {
        setDebugLog(!s.disableDebugLog);
      }
      if (s.disableActivityLog !== undefined) {
        setActivityLog(!s.disableActivityLog);
      }
      // Performance monitoring is default-OFF; only enable when explicitly true.
      if (s.performanceMonitoring !== undefined) {
        setPerfEnabled(!!s.performanceMonitoring);
      }
    }
  }

  /** Reload settings from disk and broadcast to all connected clients.
   *  Called periodically to catch external writes (e.g., from bot routines). */
  reloadSettingsFromDisk(): void {
    const diskSettings = loadSettings();
    delete (diskSettings as Record<string, unknown>).flock;
    const diskJson = JSON.stringify(diskSettings);
    const memJson = JSON.stringify(this.settings);
    if (diskJson !== memJson) {
      this.settings = diskSettings;
      activeSettings = this.settings;
      try {
        mapStore.setHardBanSystems(getHardBanSystems());
      } catch { /* best-effort */ }
      const dead: ServerWebSocket<WSData>[] = [];
      for (const ws of this.clients) {
        try {
          ws.send(JSON.stringify({
            type: "settings_updated",
            settings: this.settings,
          }));
        } catch {
          dead.push(ws);
        }
      }
      for (const ws of dead) this.clients.delete(ws);
    }
  }

  // ── Bot assignment persistence (auto-resume on restart) ───

  saveBotAssignment(username: string, routine: string): void {
    if (!this.settings.botAssignments) {
      this.settings.botAssignments = {};
    }
    (this.settings.botAssignments as Record<string, string>)[username] = routine;
    if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
    const payload = JSON.stringify(this.settings, null, 2) + "\n";
    const ok = safeWriteFileSync(SETTINGS_FILE, payload, Buffer.byteLength(payload, "utf-8"));
    if (!ok) console.warn(`[DiskSpace] settings.json (bot assignment) write blocked`);
  }

  clearBotAssignment(username: string): void {
    const assignments = this.settings.botAssignments as Record<string, string> | undefined;
    if (assignments && username in assignments) {
      delete assignments[username];
      if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
      const payload = JSON.stringify(this.settings, null, 2) + "\n";
      const ok = safeWriteFileSync(SETTINGS_FILE, payload, Buffer.byteLength(payload, "utf-8"));
      if (!ok) console.warn(`[DiskSpace] settings.json (clear assignment) write blocked`);
    }
  }

  getBotAssignments(): Record<string, string> {
    return (this.settings.botAssignments as Record<string, string>) || {};
  }

  removePerBotSettings(username: string): void {
    if (username in this.settings) {
      delete this.settings[username];
      saveSettings(this.settings);
    }
  }

  start(): void {
    const indexPath = join(import.meta.dir, "index.html");

    this.server = Bun.serve<WSData>({
      hostname: "0.0.0.0",
      port: this.port,
      fetch: async (req, server) => {
        const url = new URL(req.url);

        // WebSocket upgrade
        if (url.pathname === "/ws") {
          const id = this.nextClientId++;
          console.log(`WebSocket upgrade attempt from ${req.headers.get('user-agent') || 'unknown'} (id: ${id})`);
          const ok = server.upgrade(req, { data: { id } });
          if (ok) {
            console.log(`WebSocket upgrade successful (id: ${id})`);
            return undefined as unknown as Response;
          }
          console.log(`WebSocket upgrade failed (id: ${id})`);
          return new Response("WebSocket upgrade failed", { status: 400 });
        }

        // REST API
        if (url.pathname === "/api/bots") {
          return Response.json(this.latestStatuses);
        }
        if (url.pathname === "/api/bots/discovered") {
          // Return list of discovered bot usernames (even if not logged in)
          const discovered = getDiscoveredBots();
          return Response.json({ usernames: discovered });
        }
        if (url.pathname === "/api/chat-bots") {
          // Return bot list in format expected by chat UI
          const discovered = getDiscoveredBots();
          return Response.json({ bots: discovered });
        }
        if (url.pathname === "/api/channels" && req.method === "GET") {
          const bot = url.searchParams.get("bot") || undefined;
          let channels = bot ? chatBuffer.getChannels(bot) : chatBuffer.getChannels();
          const defaultChannels = [{ name: "local", displayName: "Local" }, { name: "faction", displayName: "Faction" }, { name: "system", displayName: "System" }, { name: "private", displayName: "Private" }];
          if (channels.length === 0) {
            channels = defaultChannels;
          } else {
            for (const dc of defaultChannels) {
              if (!channels.some(c => c.name === dc.name)) {
                channels.push(dc);
              }
            }
          }
          return Response.json({ channels }, { headers: { "Access-Control-Allow-Origin": "*" } });
        }
        if (url.pathname === "/api/messages" && req.method === "GET") {
          const bot = url.searchParams.get("bot") || undefined;
          const channel = url.searchParams.get("channel") || undefined;
          const limit = parseInt(url.searchParams.get("limit") || "500", 10);
          const after = url.searchParams.get("after");
          const messages = chatBuffer.getMessages({ bot, channel, limit, after: after ? parseInt(after, 10) : undefined });
          return Response.json({ messages, count: chatBuffer.getMessageCount({ bot, channel }) }, { headers: { "Access-Control-Allow-Origin": "*" } });
        }
        if (url.pathname === "/api/send" && req.method === "POST") {
          const body = (await req.json()) as { bot: string; channel: string; content: string; targetId?: string };
          const { bot, channel, content, targetId } = body;
          const corsHeader = { "Access-Control-Allow-Origin": "*" };

          if (!bot || !channel || !content) {
            return Response.json({ error: "Missing bot, channel, or content" }, { status: 400, headers: corsHeader });
          }

          const botInstance = getBot(bot);
          if (!botInstance) {
            return Response.json({ error: `Bot ${bot} not found` }, { status: 404, headers: corsHeader });
          }

          try {
            const chatBody: Record<string, unknown> = { channel, content };
            if (channel === "private") {
              if (!targetId) {
                return Response.json({ error: "targetId is required for private messages" }, { status: 400, headers: corsHeader });
              }
              chatBody.target_id = targetId;
            }

            const result = await botInstance.exec("chat", chatBody);

            if (result.error) {
              return Response.json({ error: result.error.message || "Chat failed" }, { status: 500, headers: corsHeader });
            }

            const sentMsg: ChatMessage = {
              botUsername: bot,
              channel,
              sender: bot,
              content,
              timestamp: Date.now(),
              direction: "out",
              ...(targetId ? { targetId } : {}),
            };
            chatBuffer.addMessage(sentMsg);

            return Response.json({ ok: true, message: "Message sent" }, { headers: corsHeader });
          } catch (err) {
            return Response.json(
              { error: err instanceof Error ? err.message : String(err) },
              { status: 500, headers: corsHeader }
            );
          }
        }
        if (url.pathname === "/api/bandwidth") {
          const bandwidth = getTotalBandwidth();
          return Response.json(bandwidth);
        }
        if (url.pathname === "/api/market") {
          const data = marketDetailsStore.getData();
          return new Response(JSON.stringify(data), {
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "no-store",
            },
          });
        }
        if (url.pathname === "/api/price-overrides") {
          if (req.method === "GET") {
            return Response.json(priceOverridesStore.getAll());
          }
          if (req.method === "POST") {
            try {
              const body = (await req.json().catch(() => ({}))) as { itemId?: string; price?: number };
              const price = typeof body.price === "number" ? body.price : NaN;
              if (!body.itemId || !Number.isFinite(price) || price <= 0) {
                return Response.json({ error: "itemId and positive price required" }, { status: 400 });
              }
              priceOverridesStore.set(body.itemId, price);
              return Response.json({ ok: true, itemId: body.itemId, price });
            } catch {
              return Response.json({ error: "invalid request body" }, { status: 400 });
            }
          }
          if (req.method === "DELETE") {
            try {
              const body = (await req.json().catch(() => ({}))) as { itemId?: string };
              if (body.itemId) {
                priceOverridesStore.remove(body.itemId);
                return Response.json({ ok: true, itemId: body.itemId });
              }
              priceOverridesStore.clearAll();
              return Response.json({ ok: true });
            } catch {
              return Response.json({ error: "invalid request body" }, { status: 400 });
            }
          }
        }
        if (url.pathname === "/api/map") {
          return Response.json({ systems: mapStore.getAllSystems() });
        }
        if (url.pathname === "/api/cargo_mover/status") {
          return Response.json({ items: getCargoMoverItemStatuses() });
        }
        if (url.pathname === "/api/cargo_mover/reconcile" && req.method === "POST") {
          try {
            const body = await req.json() as { bot?: string };
            if (!body.bot) {
              return Response.json({ error: "bot name required" }, { status: 400 });
            }
            const botInstance = getBot(body.bot);
            if (!botInstance) {
              return Response.json({ error: `bot ${body.bot} not found` }, { status: 404 });
            }
            const settings = getCargoMoverSettings(body.bot);
            const ctx = { bot: botInstance, log: (cat: string, msg: string) => botInstance.log(cat, msg) } as any;
            const result = await reconcileDeliveredWithDestination(ctx, settings);
            return Response.json({ ok: true, ...result });
          } catch (err) {
            return Response.json(
              { error: err instanceof Error ? err.message : String(err) },
              { status: 500 },
            );
          }
        }
        if (url.pathname === "/api/cargo_mover/reset-intransit" && req.method === "POST") {
          try {
            const inTransit = resetInTransitData();
            const coord = resetCoordinationTracking(true);
            return Response.json({ ok: true, inTransit, coordination: coord });
          } catch (err) {
            return Response.json(
              { error: err instanceof Error ? err.message : String(err) },
              { status: 500 },
            );
          }
        }
        if (url.pathname === "/api/cargo_mover/reset" && req.method === "POST") {
          try {
            const body = (await req.json().catch(() => ({}))) as { bot?: string };
            const result = resetCargoMoverAllTracking(body.bot);
            return Response.json({ ok: true, ...result });
          } catch (err) {
            return Response.json(
              { error: err instanceof Error ? err.message : String(err) },
              { status: 500 },
            );
          }
        }

        // Force AI Chat daily updates (status / color / captain's log) for all bots.
        // These run in the background; the response returns immediately.
        const forceUpdateEndpoints: Record<string, () => Promise<{ triggered: boolean; message: string }>> = {
          "/api/aichat/force-status-update": () => (globalThis as any).aiChatService?.forceStatusUpdate?.() ?? Promise.resolve({ triggered: false, message: "AI Chat service unavailable" }),
          "/api/aichat/force-color-update": () => (globalThis as any).aiChatService?.forceColorUpdate?.() ?? Promise.resolve({ triggered: false, message: "AI Chat service unavailable" }),
          "/api/aichat/force-captain-log": () => (globalThis as any).aiChatService?.forceCaptainLog?.() ?? Promise.resolve({ triggered: false, message: "AI Chat service unavailable" }),
        };
        if (req.method === "POST" && forceUpdateEndpoints[url.pathname]) {
          try {
            const result = await forceUpdateEndpoints[url.pathname]();
            return Response.json(result);
          } catch (err) {
            return Response.json(
              { error: err instanceof Error ? err.message : String(err) },
              { status: 500 },
            );
          }
        }
        if (url.pathname === "/api/stationRef") {
          const stationRefPath = join(DATA_DIR, "stationRef.json");
          if (existsSync(stationRefPath)) {
            try {
              const raw = readFileSync(stationRefPath, "utf-8");
              return Response.json(JSON.parse(raw));
            } catch {
              return Response.json({ stations: [], by_station_id: {}, by_system_id: {}, by_underline_name: {} });
            }
          }
          return Response.json({ stations: [], by_station_id: {}, by_system_id: {}, by_underline_name: {} });
        }
        if (url.pathname === "/api/faction-station-map") {
          const CACHE_DIR = join(DATA_DIR, "factionStorage");
          if (!existsSync(CACHE_DIR)) {
            return Response.json({});
          }
          const result: Record<string, string[]> = {};
          const files = readdirSync(CACHE_DIR);
          const factionFiles = files.filter(f => f.endsWith(".json") && !f.startsWith("Busy") && !f.startsWith("1582") && !f.startsWith("bad"));
          for (const file of factionFiles) {
            const match = file.match(/^(.+)--(.+)\.json$/);
            if (match) {
              const [, faction, station] = match;
              if (!result[faction]) result[faction] = [];
              if (!result[faction].includes(station)) result[faction].push(station);
            }
          }
          return Response.json(result);
        }
        if (url.pathname === "/api/map/register-poi" && req.method === "POST") {
          const body = await req.json() as {
            system_id: string;
            poi: {
              id: string;
              name: string;
              type: string;
              hidden?: boolean;
              reveal_difficulty?: number;
              resources?: Array<{
                resource_id: string;
                name: string;
                richness: number;
                remaining: number;
                max_remaining: number;
                depletion_percent: number;
              }>;
            };
          };
          if (body?.system_id && body?.poi?.id) {
            mapStore.registerPoiFromScan(body.system_id, body.poi);
            return Response.json({ ok: true });
          }
          return Response.json({ ok: false, error: "Missing system_id or poi.id" }, { status: 400 });
        }
        if (url.pathname === "/api/map/register-wormhole" && req.method === "POST") {
          const body = await req.json() as {
            system_id: string;
            wormhole: {
              id: string;
              name: string;
              exit_system_id: string;
              exit_system_name: string;
              exit_poi_id: string;
              exit_poi_name: string;
              destination_system_id: string;
              destination_system_name: string;
              expires_in_text?: string;
              expires_at?: string;
            };
          };
          if (body?.system_id && body?.wormhole?.id) {
            mapStore.registerWormhole(body.system_id, body.wormhole);
            return Response.json({ ok: true });
          }
          return Response.json({ ok: false, error: "Missing system_id or wormhole.id" }, { status: 400 });
        }
        if (url.pathname === "/api/map/register-system" && req.method === "POST") {
          const body = await req.json() as { system_data: Record<string, unknown> };
          if (body?.system_data) {
            mapStore.updateSystem(body.system_data);
            return Response.json({ ok: true });
          }
          return Response.json({ ok: false, error: "Missing system_data" }, { status: 400 });
        }
        if (url.pathname === "/api/map/reset-poi" && req.method === "POST") {
          const body = await req.json() as { system_id: string; poi_id: string };
          if (body?.system_id && body?.poi_id) {
            mapStore.resetPoi(body.system_id, body.poi_id);
            return Response.json({ ok: true });
          }
          return Response.json({ ok: false, error: "Missing system_id or poi_id" }, { status: 400 });
        }
        if (url.pathname === "/api/map/reset-corrupted" && req.method === "POST") {
          const result = mapStore.resetCorruptedPois();
          return Response.json(result);
        }
        if (url.pathname === "/api/map/clear-poi-resources" && req.method === "POST") {
          const body = await req.json() as { system_id: string; poi_id: string };
          if (body?.system_id && body?.poi_id) {
            mapStore.clearPoiResources(body.system_id, body.poi_id);
            return Response.json({ ok: true });
          }
          return Response.json({ ok: false, error: "Missing system_id or poi_id" }, { status: 400 });
        }
        if (url.pathname === "/api/routines") {
          return Response.json(this.routines);
        }
        /**
         * Station supply LOW thresholds, owned by the station monitor's config
         * (data/stationMonitor.json). Exposed here so the faction/station
         * maintenance table grades ammo and consumables exactly like the station
         * monitor cards do, instead of keeping a second set of numbers.
         */
        if (url.pathname === "/api/station-thresholds" && req.method === "GET") {
          try {
            const { loadStationConfig } = await import("./stationMonitorStore.js");
            const cfg = loadStationConfig();
            return Response.json({
              ammoLowThreshold: cfg.ammoLowThreshold,
              consumableLowDays: cfg.consumableLowDays,
            });
          } catch {
            return Response.json({ ammoLowThreshold: 100, consumableLowDays: 2 });
          }
        }
        if (url.pathname === "/api/settings") {
          // GET: Return current settings
          if (req.method === "GET") {
            const settings = { ...this.settings };
            delete settings.flock;
            return Response.json(settings);
          }
          // POST: Save settings
          if (req.method === "POST") {
            const updates = await req.json() as Record<string, unknown>;
            for (const [key, value] of Object.entries(updates)) {
              if (key === "flock") continue;
              if (typeof value === 'object' && value !== null && !Array.isArray(value) && key in this.settings && typeof this.settings[key] === 'object' && this.settings[key] !== null) {
                this.settings[key] = { ...this.settings[key], ...value };
              } else {
                this.settings[key] = value as Record<string, unknown>;
              }
            }
            saveSettings(this.settings);
            return Response.json(this.settings);
          }
        }
        if (url.pathname === "/api/flock/settings") {
          if (req.method === "GET") {
            return Response.json(loadFlockSettings());
          }
          if (req.method === "POST") {
            const updates = await req.json() as Record<string, unknown>;
            const current = loadFlockSettings();
            if (updates.flockGroups !== undefined) current.flockGroups = updates.flockGroups as FlockSettingsData["flockGroups"];
            if (updates.assignments !== undefined) current.assignments = updates.assignments as FlockSettingsData["assignments"];
            saveFlockSettings(current);
            return Response.json(current);
          }
        }
        if (url.pathname === "/api/last-used-routines") {
          if (req.method === "GET") {
            return Response.json(getAllLastUsedRoutines());
          }
          if (req.method === "POST") {
            const body = await req.json() as { bot: string; routine: string };
            if (!body.bot || !body.routine) {
              return Response.json({ error: "Missing bot or routine" }, { status: 400 });
            }
            saveLastUsedRoutine(body.bot, body.routine);
            return Response.json({ ok: true });
          }
        }
        if (url.pathname === "/api/market-routine-settings") {
          if (req.method === "GET") {
            const settings = this.settings;
            const globalItems = (((settings.market_routine as Record<string, unknown>) || {}).globalItems as Array<{itemId: string; itemName: string; minSellPrice: number; preloadToStation: number}>) || [];
            const sellToStationOrdersOnly = !!((settings.market_routine as Record<string, unknown>) || {}).sellToStationOrdersOnly;
            const creditDepositThreshold = ((settings.market_routine as Record<string, unknown>) || {}).creditDepositThreshold ?? 100000;
            const creditDepositIntervalSec = ((settings.market_routine as Record<string, unknown>) || {}).creditDepositIntervalSec ?? 300;
            const perBot: Record<string, Array<{itemId: string; itemName: string; minSellPrice: number; preloadToStation: number}>> = {};
            for (const [key, value] of Object.entries(settings)) {
              if (key === "market_routine" || key === "general" || key === "clerk" || key === "flock" || key === "botAssignments") continue;
              const obj = value as Record<string, unknown> | undefined;
              const items = obj?.marketRoutineItems as Array<{itemId: string; itemName: string; minSellPrice: number; preloadToStation: number}> | undefined;
              if (items && items.length > 0) {
                perBot[key] = items;
              }
            }
            return Response.json({ global: globalItems, perBot, sellToStationOrdersOnly, creditDepositThreshold, creditDepositIntervalSec });
          }
          if (req.method === "POST") {
            const body = await req.json() as { global?: Array<{itemId: string; itemName: string; minSellPrice: number; preloadToStation: number}>; perBot?: Record<string, Array<{itemId: string; itemName: string; minSellPrice: number; preloadToStation: number}>>; sellToStationOrdersOnly?: boolean; creditDepositThreshold?: number; creditDepositIntervalSec?: number };
            console.log("[market-routine-settings] POST received:", { globalCount: body.global?.length ?? 0, perBotKeys: body.perBot ? Object.keys(body.perBot) : [], sellToStationOrdersOnly: body.sellToStationOrdersOnly, creditDepositThreshold: body.creditDepositThreshold, creditDepositIntervalSec: body.creditDepositIntervalSec });
            if (!this.settings.market_routine) this.settings.market_routine = {};
            if (body.global) {
              this.settings.market_routine.globalItems = body.global;
            }
            if (body.sellToStationOrdersOnly !== undefined) {
              this.settings.market_routine.sellToStationOrdersOnly = body.sellToStationOrdersOnly;
            }
            if (body.creditDepositThreshold !== undefined) {
              this.settings.market_routine.creditDepositThreshold = body.creditDepositThreshold;
            }
            if (body.creditDepositIntervalSec !== undefined) {
              this.settings.market_routine.creditDepositIntervalSec = body.creditDepositIntervalSec;
            }
            if (body.perBot) {
              for (const [botName, items] of Object.entries(body.perBot)) {
                if (items && items.length > 0) {
                  this.settings[botName] = { ...(this.settings[botName] as Record<string, unknown> || {}), marketRoutineItems: items };
                } else {
                  if (this.settings[botName]) {
                    delete (this.settings[botName] as Record<string, unknown>).marketRoutineItems;
                  }
                }
              }
              for (const [key, value] of Object.entries(this.settings)) {
                if (key === "market_routine" || key === "general" || key === "clerk" || key === "flock" || key === "botAssignments") continue;
                const obj = value as Record<string, unknown> | undefined;
                if (obj?.marketRoutineItems && !(key in body.perBot)) {
                  delete obj.marketRoutineItems;
                }
              }
            }
            saveSettings(this.settings);
            return Response.json({ ok: true });
          }
        }
        if (url.pathname === "/api/station-keeping-settings") {
          if (req.method === "GET") {
            const sk = (this.settings.station_keeping as Record<string, unknown>) || {};
            const def = (sk.default as Record<string, unknown>) || sk;
            const perBot = (sk.perBot as Record<string, Record<string, unknown>>) || {};
            // Crafter loadout names the queue can draw from.
            const crafter = (this.settings.crafter as Record<string, unknown>) || {};
            const crafters = Array.isArray(crafter.crafters)
              ? (crafter.crafters as Array<{ name?: string }>)
              : [];
            const crafterLoadouts = crafters
              .map(c => (typeof c?.name === "string" ? c.name : ""))
              .filter(n => !!n);
            return Response.json({ default: def, perBot, crafterLoadouts });
          }
          if (req.method === "POST") {
            const body = await req.json() as {
              default?: Record<string, unknown>;
              perBot?: Record<string, Record<string, unknown>>;
            };
            const sk = (this.settings.station_keeping as Record<string, unknown>) || {};
            if (body.default) sk.default = body.default;
            if (body.perBot) sk.perBot = body.perBot;
            this.settings.station_keeping = sk;
            saveSettings(this.settings);
            return Response.json({ ok: true });
          }
        }
        if (url.pathname === "/api/mine-sweeper-settings") {
          if (req.method === "GET") {
            const ms = (this.settings.mine_sweeper as Record<string, unknown>) || {};
            const def = (ms.default as Record<string, unknown>) || ms;
            const perBot = (ms.perBot as Record<string, Record<string, unknown>>) || {};
            const patrolProfiles = Array.isArray(ms.patrolProfiles) ? ms.patrolProfiles : [];
            const botMineSweeperPatrolAssignments = (ms.botMineSweeperPatrolAssignments as Record<string, string>) || {};
            return Response.json({ default: def, perBot, patrolProfiles, botMineSweeperPatrolAssignments });
          }
          if (req.method === "POST") {
            const body = await req.json() as {
              default?: Record<string, unknown>;
              perBot?: Record<string, Record<string, unknown>>;
              patrolProfiles?: Array<{ name: string; patrolSystems: string[] }>;
              botMineSweeperPatrolAssignments?: Record<string, string>;
            };
            const ms = (this.settings.mine_sweeper as Record<string, unknown>) || {};
            if (body.default) ms.default = body.default;
            if (body.perBot) ms.perBot = body.perBot;
            if (body.patrolProfiles) ms.patrolProfiles = body.patrolProfiles;
            if (body.botMineSweeperPatrolAssignments) ms.botMineSweeperPatrolAssignments = body.botMineSweeperPatrolAssignments;
            this.settings.mine_sweeper = ms;
            saveSettings(this.settings);
            return Response.json({ ok: true });
          }
        }

        // Serve Package Hauler settings via REST API
        if (url.pathname === "/api/package_hauler-settings") {
          if (req.method === "GET") {
            const ph = (this.settings.package_hauler as Record<string, unknown>) || {};
            const def = (ph.default as Record<string, unknown>) || ph;
            const perBot = (ph.perBot as Record<string, Record<string, unknown>>) || {};
            return Response.json({ default: def, perBot });
          }
          if (req.method === "POST") {
            const body = await req.json() as {
              default?: Record<string, unknown>;
              perBot?: Record<string, Record<string, unknown>>;
            };
            const ph = (this.settings.package_hauler as Record<string, unknown>) || {};
            if (body.default) ph.default = body.default;
            if (body.perBot) ph.perBot = body.perBot;
            this.settings.package_hauler = ph;
            saveSettings(this.settings);
            return Response.json({ ok: true });
          }
          return new Response("Method not allowed", { status: 405 });
        }
        if (url.pathname === "/api/stats") {
          return Response.json(this.statsData.daily);
        }
        if (url.pathname === "/api/insurance") {
          if (req.method === "GET") {
            const botName = url.searchParams.get("bot");
            if (botName) {
              const record = getInsuranceRecord(botName);
              if (!record) {
                return Response.json({ record: null, status: "not_found" });
              }
              return Response.json({ record, status: "found" });
            }
            return Response.json(getAllInsuranceRecords());
          }
          return new Response("Method not allowed", { status: 405 });
        }
        if (url.pathname === "/api/taxes") {
          const taxesPath = join(DATA_DIR, "taxes.json");
          if (!existsSync(taxesPath)) {
            return Response.json({ bots: {}, fleetTotals: {} });
          }
          try {
            const raw = readFileSync(taxesPath, "utf-8");
            const taxes = JSON.parse(raw);
            const bots: Record<string, { lastTaxEstimate?: any; history: any[] }> = {};
            let totalIncome = 0, totalIncomeTax = 0, totalPropertyTax = 0, totalAssessedValue = 0, totalTaxPrepaid = 0, totalTaxDue = 0;
            for (const [botName, data] of Object.entries(taxes)) {
              const botData = data as { lastTaxEstimate?: any; history: any[] };
              bots[botName] = botData;
              if (botData.lastTaxEstimate) {
                totalIncome += botData.lastTaxEstimate.taxable_income_to_date || 0;
                totalIncomeTax += botData.lastTaxEstimate.income_tax_total || 0;
                totalPropertyTax += botData.lastTaxEstimate.property_tax_total || 0;
                totalAssessedValue += botData.lastTaxEstimate.assessed_property_value || 0;
                totalTaxPrepaid += botData.lastTaxEstimate.tax_prepaid || 0;
                totalTaxDue += (botData.lastTaxEstimate.income_tax_total || 0) + (botData.lastTaxEstimate.property_tax_total || 0);
              }
            }
            return Response.json({
              bots,
              fleetTotals: {
                totalIncome,
                totalIncomeTax,
                totalPropertyTax,
                totalAssessedValue,
                totalTaxPrepaid,
                totalTaxDue,
                botCount: Object.keys(taxes).length
              }
            });
          } catch {
            return Response.json({ bots: {}, fleetTotals: {} });
          }
        }
        if (url.pathname === "/api/faction-tax-estimate") {
          const factionTaxesFile = join(DATA_DIR, "faction_taxes.json");
          if (!existsSync(factionTaxesFile)) {
            return Response.json({ factionTaxEstimate: null });
          }
          try {
            const raw = readFileSync(factionTaxesFile, "utf-8");
            const data = JSON.parse(raw);
            return Response.json({ factionTaxEstimate: data.lastFactionTaxEstimate || null });
          } catch {
            return Response.json({ factionTaxEstimate: null });
          }
        }
        if (url.pathname === "/api/catalog") {
          return Response.json(catalogStore.getAll());
        }
        if (url.pathname === "/api/disk-space" && req.method === "GET") {
          const state = getCurrentState();
          const refreshed = refreshDiskSpaceState(DATA_DIR);
          return Response.json({
            freeBytes: refreshed.freeBytes,
            totalBytes: refreshed.totalBytes,
            isLow: refreshed.isLow,
            thresholdBytes: refreshed.thresholdBytes,
            formattedFree: formatBytes(refreshed.freeBytes),
            formattedThreshold: formatBytes(refreshed.thresholdBytes),
            pendingWrites: getPendingWrites().length,
          });
        }
        if (url.pathname === "/data/catalog.json") {
          const catalogPath = join(DATA_DIR, "catalog.json");
          if (existsSync(catalogPath)) {
            return new Response(readFileSync(catalogPath, "utf-8"), {
              headers: { "Content-Type": "application/json" },
            });
          } else {
            return Response.json({ error: "Catalog file not found" }, { status: 404 });
          }
        }
        if (url.pathname === "/data/map.json") {
          const mapPath = join(DATA_DIR, "map.json");
          if (existsSync(mapPath)) {
            return new Response(readFileSync(mapPath, "utf-8"), {
              headers: { "Content-Type": "application/json" },
            });
          } else {
            return Response.json({ error: "Map file not found" }, { status: 404 });
          }
        }
        if (url.pathname === "/data/shipsForSale.json") {
          const shipsForSalePath = join(DATA_DIR, "shipsForSale.json");
          if (existsSync(shipsForSalePath)) {
            return new Response(readFileSync(shipsForSalePath, "utf-8"), {
              headers: {
                "Content-Type": "application/json",
              },
            });
          } else {
            return Response.json({ error: "Ships for sale file not found" }, { status: 404 });
          }
        }
        if (url.pathname === "/data/marketDetails.json") {
          const marketDetailsPath = join(DATA_DIR, "marketDetails.json");
          if (existsSync(marketDetailsPath)) {
            return new Response(readFileSync(marketDetailsPath, "utf-8"), {
              headers: {
                "Content-Type": "application/json",
              },
            });
          } else {
            return Response.json({ error: "Market details file not found" }, { status: 404 });
          }
        }
        if (url.pathname === "/data/lexSeller.json") {
          const lexPath = join(DATA_DIR, "lexSeller.json");
          if (existsSync(lexPath)) {
            return new Response(readFileSync(lexPath, "utf-8"), {
              headers: {
                "Content-Type": "application/json",
                "Cache-Control": "no-store",
              },
            });
          } else {
            return Response.json({ orders: [], items: [], bot: "", station: "", updatedAt: null });
          }
        }
        if (url.pathname === "/data/rawMissions.json") {
          const rawMissionsPath = join(DATA_DIR, "rawMissions.json");
          if (existsSync(rawMissionsPath)) {
            return new Response(readFileSync(rawMissionsPath, "utf-8"), {
              headers: {
                "Content-Type": "application/json",
              },
            });
          } else {
            return Response.json({ error: "rawMissions.json not found" }, { status: 404 });
          }
        }
        if (url.pathname.startsWith("/data/combat-sim/fits/")) {
          const match = url.pathname.match(/^\/data\/combat-sim\/fits\/([^/]+)\.json$/);
          if (match) {
            const fitPath = join(DATA_DIR, "combat-sim", "fits", `${match[1]}.json`);
            if (existsSync(fitPath)) {
              return new Response(readFileSync(fitPath, "utf-8"), {
                headers: {
                  "Content-Type": "application/json",
                  "Cache-Control": "no-store",
                },
              });
            }
          }
          return Response.json({ error: "Fit not found" }, { status: 404 });
        }
        if (url.pathname === "/api/wildlife") {
          return new Response(this.getWildlifeJson(), {
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.pathname === "/api/repeaters") {
          return new Response(this.getRepeatersJson(), {
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.pathname === "/data/wildlifeInfo.json") {
          return new Response(this.getWildlifeJson(), {
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.pathname === "/data/fullPlayerInfo.json") {
          const playerInfoPath = join(DATA_DIR, "fullPlayerInfo.json");
          if (existsSync(playerInfoPath)) {
            return new Response(readFileSync(playerInfoPath, "utf-8"), {
              headers: { "Content-Type": "application/json" },
            });
          } else {
            return Response.json({ error: "fullPlayerInfo.json not found" }, { status: 404 });
          }
        }
        if (url.pathname === "/api/logs/main") {
          // Return persisted main logs (activity, broadcast, system, faction)
          return Response.json({
            activity: this.activityLog,
            broadcast: this.broadcastLog,
            system: this.systemLog,
            faction: this.factionLog,
          });
        }
        if (url.pathname === "/api/faction-storage") {
          const station = url.searchParams.get("station") || "";
          const factionName = url.searchParams.get("faction") || "";
          const live = url.searchParams.get("live") === "1";
          const liveBot = url.searchParams.get("bot") || "";

          // Live mode: perform an actual remote read via the selected bot so the
          // viewer reflects current server inventory instead of the (often stale)
          // on-disk cache. refreshFactionStorage(true, station) does the live
          // view_faction_storage call AND rewrites the disk cache, so afterwards
          // we can fall through to the normal cache read to build the response.
          if (live && liveBot) {
            const bot = getBot(liveBot);
            if (!bot) {
              return Response.json({ error: { code: "not_found", message: `Bot ${liveBot} not found` }, items: [] });
            }
            try {
              await bot.refreshFactionStorage(true, station || undefined);
              // Return the freshly-read inventory directly from the bot instance.
              // The disk cache is keyed on the RESOLVED hex POI id (not the raw
              // `system|poi` string the viewer sends), so re-reading disk here
              // could miss the just-written file. bot.factionStorage was populated
              // by the live read above, so it is authoritative for this response.
              const items = (bot.factionStorage || []).map((e) => ({
                itemId: e.itemId,
                item_id: e.itemId,
                name: e.name || e.itemId,
                quantity: e.quantity,
              }));
              return Response.json({
                items,
                factionFuelReserve: bot.factionFuelReserve || 0,
                factionFuelCapacity: bot.factionFuelCapacity || 0,
                factionName: bot.faction || factionName,
                station,
                live: true,
              });
            } catch (err) {
              return Response.json({ error: { code: "refresh_failed", message: err instanceof Error ? err.message : String(err) }, items: [] });
            }
          }

          const CACHE_DIR = join(DATA_DIR, "factionStorage");
          
          if (!existsSync(CACHE_DIR)) {
            return Response.json({ items: [], factionName: "", station: "" });
          }
          
          if (factionName) {
            const factionStoragePath = join(CACHE_DIR, `${factionName}--${station || "default"}.json`);
            if (!existsSync(factionStoragePath)) {
              return Response.json({ items: [], factionName, station });
            }
            try {
              const raw = readFileSync(factionStoragePath, "utf-8");
              const data = JSON.parse(raw);
              const items = data.entries || data.items || [];
              return Response.json({
                items,
                factionFuelReserve: data.factionFuelReserve || 0,
                factionFuelCapacity: data.factionFuelCapacity || 0,
                factionName: data.factionName,
                station: data.station,
              });
            } catch {
              return Response.json({ items: [], factionName, station });
            }
          }
          
          try {
            const files = readdirSync(CACHE_DIR);
            const allItems: any[] = [];
            let bestFuelReserve = 0;
            let bestFuelCapacity = 0;
            let bestFactionName = "";
            let bestStation = "";
            
            for (const file of files) {
              if (!file.endsWith(".json")) continue;
              const match1 = file.match(/^(.+)::(.+)\.json$/);
              const match2 = file.match(/^(.+)--(.+)\.json$/);
              const match = match1 || match2;
              if (!match) continue;
              const [, fn, st] = match;
              if (st === station) {
                const factionStoragePath = join(CACHE_DIR, file);
                const raw = readFileSync(factionStoragePath, "utf-8");
                const data = JSON.parse(raw);
                const items = data.entries || data.items || [];
                allItems.push(...items);
                if (data.factionFuelReserve > bestFuelReserve) {
                  bestFuelReserve = data.factionFuelReserve;
                  bestFuelCapacity = data.factionFuelCapacity || 0;
                  bestFactionName = data.factionName || fn;
                  bestStation = data.station || st;
                }
              }
            }
            
            if (allItems.length > 0) {
              return Response.json({
                items: allItems,
                factionFuelReserve: bestFuelReserve,
                factionFuelCapacity: bestFuelCapacity,
                factionName: bestFactionName,
                station: bestStation,
              });
            }
            
            for (const file of files) {
              if (!file.endsWith(".json")) continue;
              const match1 = file.match(/^(.+)::(.+)\.json$/);
              const match2 = file.match(/^(.+)--(.+)\.json$/);
              const match = match1 || match2;
              if (!match) continue;
              const factionStoragePath = join(CACHE_DIR, file);
              const raw = readFileSync(factionStoragePath, "utf-8");
              const data = JSON.parse(raw);
              const items = data.entries || data.items || [];
              if (items && items.length > 0) {
                return Response.json({
                  items,
                  factionFuelReserve: data.factionFuelReserve || 0,
                  factionFuelCapacity: data.factionFuelCapacity || 0,
                  factionName: data.factionName,
                  station: data.station,
                });
              }
            }
            return Response.json({ items: [], factionName: "", station });
          } catch {
            return Response.json({ items: [] });
          }
        }
        
        if (url.pathname === "/api/faction-storage/list") {
          // List all available faction storage caches
          const CACHE_DIR = join(DATA_DIR, "factionStorage");
          if (!existsSync(CACHE_DIR)) {
            return Response.json({ caches: [] });
          }
          try {
            const files = readdirSync(CACHE_DIR);
            const caches = files
              .filter(f => f.endsWith(".json"))
              .map(f => {
                // Try both formats: with :: and with --
                const match1 = f.match(/^(.+)::(.+)\.json$/);
                const match2 = f.match(/^(.+)--(.+)\.json$/);
                const match = match1 || match2;
                if (!match) return null;
                const [, factionName, station] = match;
                return { factionName, station };
              })
              .filter((c): c is { factionName: string; station: string } => c !== null);
            return Response.json({ caches });
          } catch {
            return Response.json({ caches: [] });
          }
        }

        if (url.pathname === "/api/station-facilities") {
          // Per-station facility list cache (faction + empire facilities).
          const station = url.searchParams.get("station") || "";
          try {
            const { getStationFacilityCache, getAllStationFacilityCacheStations } =
              await import("../stationFacilityCache.js");
            if (station) {
              const data = getStationFacilityCache(station);
              if (!data) {
                return Response.json({ station, factionFacilities: [], empireFacilities: [], lastUpdated: 0 });
              }
              return Response.json(data);
            }
            const stations = getAllStationFacilityCacheStations();
            const all = stations.map((st) => getStationFacilityCache(st)).filter(Boolean);
            return Response.json({ stations: all });
          } catch (e) {
            return Response.json({ error: String(e) });
          }
        }

        if (url.pathname === "/api/faction-fuel-stations" && req.method === "GET") {
          const settings = this.settings;
          const approvedStations = (settings.general as Record<string, unknown>)?.approvedFuelStations as string[] || [];
          const CACHE_DIR = join(DATA_DIR, "factionStorage");

          const stationsData: Array<{ stationId: string; systemId: string; fuelReserve: number; fuelCapacity: number }> = [];

          // The bot's own faction (from live status). Cache files are written under
          // this faction name (e.g. "Busy Being Dead--sol_central.json"). Anything
          // else is a mislabeled/bugged file and must NOT be used for the dashboard.
          const ourFaction = (this.latestStatuses || []).map((b) => b.faction).find((f) => !!f) || null;

          for (const stationKey of approvedStations) {
            const [systemId, stationId] = stationKey.split("|");
            if (!stationId) continue;

            try {
              const files = readdirSync(CACHE_DIR);
              let ourFactionData: any = null; // preferred: matches the bot's own faction
              let fallbackData: any = null;   // most recent valid (non-legacy) file

              // The faction storage cache keeps a separate file PER faction for the
              // same station. Some are mislabeled (the monitor used to trust an
              // unreliable response field), so we must prefer the bot's own faction
              // file and only fall back to the most-recent valid file if none exists.
              const consider = (faction: string, data: any): void => {
                const updated = data.lastUpdated || 0;
                const isOurs = ourFaction && (data.factionName === ourFaction || faction === ourFaction);
                if (isOurs) {
                  if (!ourFactionData || updated > (ourFactionData.lastUpdated || 0)) ourFactionData = data;
                  return;
                }
                if (ourFactionData) return; // already have the authoritative faction file
                if (!fallbackData || updated > (fallbackData.lastUpdated || 0)) fallbackData = data;
              };

              for (const file of files) {
                if (!file.endsWith(".json")) continue;
                const match = file.match(/^(.+)--(.+)\.json$/) || file.match(/^(.+)::(.+)\.json$/);
                if (!match) continue;
                const faction = match[1];
                const fileStationId = match[2];
                if (fileStationId !== stationId) continue;
                if (/^[0-9a-f]{8,}$/i.test(faction)) continue; // skip hex hash faction ids
                if (faction.toLowerCase() === "default") continue;
                const raw = readFileSync(join(CACHE_DIR, file), "utf-8");
                consider(faction, JSON.parse(raw));
              }

              // Fallback: if only hex/default faction files existed for this station,
              // take the most recent of those rather than reporting nothing.
              if (!ourFactionData && !fallbackData) {
                for (const file of files) {
                  if (!file.endsWith(".json")) continue;
                  const match = file.match(/^(.+)--(.+)\.json$/) || file.match(/^(.+)::(.+)\.json$/);
                  if (!match || match[2] !== stationId) continue;
                  const raw = readFileSync(join(CACHE_DIR, file), "utf-8");
                  consider(match[1], JSON.parse(raw));
                }
              }

              const bestData = ourFactionData || fallbackData;

              if (bestData) {
                stationsData.push({
                  stationId,
                  systemId,
                  fuelReserve: bestData.factionFuelReserve || 0,
                  fuelCapacity: bestData.factionFuelCapacity || 0,
                });
              }
            } catch {
              // Ignore errors for individual stations
            }
          }

              return Response.json({ stations: stationsData });
        }

        // Serve /api/faction/diplomacy for the standalone Diplomacy Chancellery
        // page. Proxies read/write treaty operations to the selected bot's
        // treaty_* exec commands (same commands the index.html faction tab uses
        // via WebSocket sendExec).
        if (url.pathname === "/api/faction/diplomacy" && req.method === "POST") {
          const urlObj = new URL(req.url);
          const body = (await req.json().catch(() => ({}))) as {
            username?: string;
            action?: string;
            target?: string;
            target_faction?: string;
            additional_targets?: string;
            treaty_id?: string;
            [key: string]: unknown;
          };
          const { username, action, ...params } = body;
          if (!username) {
            return Response.json({ error: "username required" }, { status: 400 });
          }

          const bot = getBot(username);
          if (!bot) {
            return Response.json({ error: `Bot ${username} not found` }, { status: 404 });
          }
          if (!bot.isConnected()) {
            await bot.login();
          }

          // Read: list current treaties (+ empty relations placeholder)
          if (urlObj.searchParams.get("treaties") === "1") {
            const resp = await bot.exec("treaty_list", {});
            if (resp.error) return Response.json({ error: resp.error.message }, { status: 500 });
            const data = (resp.result || {}) as Record<string, unknown>;
            const treaties = Array.isArray(data.treaties) ? data.treaties : [];
            return Response.json({ treaties, relations: { allies: [], enemies: [], wars: [] } });
          }

          // Read: view a single treaty by UUID
          if (urlObj.searchParams.get("view") === "1") {
            const treatyId = (params.treaty_id as string) || "";
            if (!treatyId) return Response.json({ error: "treaty_id required" }, { status: 400 });
            const resp = await bot.exec("treaty_view", { treaty_id: treatyId });
            if (resp.error) return Response.json({ error: resp.error.message }, { status: 500 });
            const data = (resp.result || {}) as Record<string, unknown>;
            return Response.json({ treaty: data.treaty || data });
          }

          // Write: map diplomacy.html action -> exec command
          if (!action) {
            return Response.json({ error: "action required" }, { status: 400 });
          }
          const commandMap: Record<string, string> = {
            propose: "treaty_propose",
            counter: "treaty_counter",
            ratify: "treaty_accept",
            end_war: "treaty_declare",
            declare_war: "treaty_declare",
            declare_grant: "treaty_declare",
            declare_embargo: "treaty_declare",
            declare_proclamation: "treaty_declare",
            amend_invite: "treaty_amend",
            amend_terms: "treaty_amend",
            revoke: "treaty_revoke",
            accept: "treaty_accept",
            decline: "treaty_decline",
            withdraw: "treaty_withdraw",
            cancel: "treaty_cancel",
            declare_war_back: "treaty_declare",
          };
          const command = commandMap[action];
          if (!command) {
            return Response.json({ error: `Unknown diplomacy action: ${action}` }, { status: 400 });
          }

          const execParams: Record<string, unknown> = { ...params };

          // Field renames to match exec command schema
          if (execParams.target !== undefined) {
            execParams.target_faction_id = execParams.target;
            delete execParams.target;
          }
          if (execParams.target_faction !== undefined) {
            execParams.target_faction_id = execParams.target_faction;
            delete execParams.target_faction;
          }
          if (execParams.additional_targets !== undefined) {
            execParams.target_faction_ids = execParams.additional_targets;
            delete execParams.additional_targets;
          }

          // declaration_type for declare-style commands
          if (command === "treaty_declare") {
            if (action === "end_war") execParams.declaration_type = "end_war";
            else if (action === "declare_war" || action === "declare_war_back") execParams.declaration_type = "war";
            else if (action === "declare_grant") execParams.declaration_type = "grant";
            else if (action === "declare_embargo") execParams.declaration_type = "embargo";
            else if (action === "declare_proclamation") execParams.declaration_type = "proclamation";
          }

          // Helper: scan a notifications array for a matching action_error
          const findActionError = (notifs: unknown[], minTick?: number): Record<string, unknown> | undefined => {
            if (!Array.isArray(notifs)) return undefined;
            const isTreatyCommand = command.startsWith("treaty_");
            return notifs.find((n: unknown) => {
              if (!n || typeof n !== "object") return false;
              const nn = n as Record<string, unknown>;
              const data = nn.data as Record<string, unknown> | undefined;
              if ((nn.type === "action_error" || nn.msg_type === "action_error") && data) {
                const notifCmd = data.command as string | undefined;
                const notifTick = typeof data.tick === "number" ? data.tick : undefined;
                if (isTreatyCommand ? notifCmd !== "treaty" : notifCmd !== command) return false;
                if (minTick !== undefined && notifTick !== undefined && notifTick <= minTick) return false;
                return true;
              }
              return false;
            }) as Record<string, unknown> | undefined;
          };

          // Clear any stale action_errors from previous commands so we don't
          // surface an error that belongs to a different tick/action.
          bot.drainActionErrors();

          // Record the tick before sending so we can correlate async errors.
          const preTickRaw = await bot.pollCurrentTick();
          const preTick = preTickRaw ?? undefined;

          const resp = await bot.exec(command, execParams);
          if (resp.error) return Response.json({ error: resp.error.message }, { status: 500 });

          // 1. Check immediate notifications that came back with the exec response
          const immediateErr = findActionError(resp.notifications || [], preTick);
          if (immediateErr) {
            const data = immediateErr.data as Record<string, unknown> | undefined;
            return Response.json({
              error: data?.message || `Action ${command} failed`,
              code: data?.code,
              tick: data?.tick,
            }, { status: 400 });
          }

          // 2. Wait for the next game tick so the mutation actually processes
          try {
            await bot.awaitNextTick(2000);
          } catch {
            // Bot stopped or tick polling failed — still wait and check below
          }

          // 3. Poll for async WebSocket-pushed action_error notifications.
          // Ticks max at 10s, so poll over ~25s total to give the push time to arrive.
          const pollDelays = [2000, 3000, 5000, 5000, 5000, 5000];
          for (const delay of pollDelays) {
            await new Promise((r) => setTimeout(r, delay));
            const asyncErr = findActionError(bot.drainActionErrors(), preTick);
            if (asyncErr) {
              const data = asyncErr.data as Record<string, unknown> | undefined;
              return Response.json({
                error: data?.message || `Action ${command} failed`,
                code: data?.code,
                tick: data?.tick,
              }, { status: 400 });
            }
          }

          return Response.json({ ok: true });
        }

        // Serve faction list for name/tag resolution (diplomacy page)
        if (url.pathname === "/api/faction-list" && req.method === "POST") {
          const body = (await req.json().catch(() => ({}))) as {
            username?: string;
            faction_ids?: string[];
          };
          const { username, faction_ids } = body;
          if (!username) {
            return Response.json({ error: "username required" }, { status: 400 });
          }

          const bot = getBot(username);
          if (!bot) {
            return Response.json({ error: `Bot ${username} not found` }, { status: 404 });
          }
          if (!bot.isConnected()) {
            await bot.login();
          }

          const factions: Record<string, unknown>[] = [];

          // Broad coverage: faction_list (may only return own factions)
          try {
            const listResp = await bot.exec("faction_list", { limit: 100 });
            if (!listResp.error) {
              const data = (listResp.result || {}) as Record<string, unknown>;
              const listFactions = Array.isArray(data)
                ? data
                : Array.isArray(data.factions)
                  ? data.factions
                  : [];
              for (const f of listFactions) {
                const id = (f as Record<string, unknown>).faction_id || (f as Record<string, unknown>).id;
                if (id) factions.push(f);
              }
            }
          } catch { /* ignore */ }

          // Resolve specific faction IDs via faction_info (looks up any faction by ID)
          const seen = new Set(factions.map(f => (f as Record<string, unknown>).faction_id || (f as Record<string, unknown>).id));
          if (faction_ids && faction_ids.length > 0) {
            for (const fid of faction_ids) {
              if (seen.has(fid)) continue;
              try {
                const infoResp = await bot.exec("faction_info", { id: fid });
                if (!infoResp.error) {
                  const data = (infoResp.result || {}) as Record<string, unknown>;
                  const structured = (data.structuredContent || data) as Record<string, unknown>;
                  if (structured.id) {
                    factions.push(structured);
                    seen.add(structured.id);
                  }
                }
              } catch { /* ignore */ }
            }
          }

          return Response.json({ factions });
        }

        // Shutdown endpoint. `?restart=true` means the user asked to restart
        // the client (re-pull updates) rather than fully shut it down — the
        // watchdog will bring it back up after a git pull.
        if (url.pathname === "/api/shutdown" && req.method === "POST") {
          if (this.onShutdown) {
            const restart = url.searchParams.get("restart") === "true";
            await this.onShutdown(restart);
            return Response.json({ ok: true, message: "Shutting down...", restart });
          }
          return Response.json({ ok: false, error: "No shutdown handler" });
        }

        // Per-bot persistent log files (debug logs with [bot:onLog] entries)
        if (url.pathname.startsWith("/api/logs/")) {
          const botName = decodeURIComponent(url.pathname.slice("/api/logs/".length));
          const tail = parseInt(url.searchParams.get("tail") || "200");
          const logPath = join(DATA_DIR, "logs", `${botName}_debug.log`);
          if (!existsSync(logPath)) {
            return Response.json({ lines: [] });
          }
          const content = readFileSync(logPath, "utf-8");
          const allLines = content.split("\n").filter(l => l);
          // Filter only [bot:onLog] lines (activity log entries)
          const botOnLogLines = allLines.filter(line => line.includes("[bot:onLog]"));
          const lines = botOnLogLines.slice(-tail);
          return Response.json({ lines, total: botOnLogLines.length });
        }

        // GET /api/skills - Extract skills from last get_status in each bot's log
        if (url.pathname === "/api/skills" && req.method === "GET") {
          const logsDir = join(DATA_DIR, "logs");
          if (!existsSync(logsDir)) {
            return Response.json({ bots: {} });
          }
          const files = readdirSync(logsDir).filter(f => f.endsWith("_debug.log"));
          const result: Record<string, { skills: Record<string, { level: number; xp?: number; nextLevelXp?: number }>; lastUpdated: string }> = {};
          
          for (const file of files) {
            const botName = file.replace(/_debug\.log$/, "");
            const logPath = join(logsDir, file);
            try {
              const content = readFileSync(logPath, "utf-8");
              const lines = content.split("\n");
              
              // Find the last get_status response
              for (let i = lines.length - 1; i >= 0; i--) {
                const line = lines[i];
                if (line.includes("get_status response")) {
                  const jsonStart = line.indexOf("get_status response ");
                  if (jsonStart !== -1) {
                    const jsonStr = line.substring(jsonStart + "get_status response ".length);
                    try {
                      const status = JSON.parse(jsonStr);
                      const skillsData = status.skills as Record<string, { level?: number; xp?: number; next_level_xp?: number }> | undefined;
                      if (skillsData) {
                        const skills: Record<string, { level: number; xp?: number; nextLevelXp?: number }> = {};
                        for (const [skillId, skillData] of Object.entries(skillsData)) {
                          skills[skillId] = {
                            level: skillData.level || 0,
                            xp: skillData.xp,
                            nextLevelXp: skillData.next_level_xp
                          };
                        }
                        result[botName] = { skills, lastUpdated: new Date().toISOString() };
                      }
                    } catch (parseErr) {
                      // JSON parse failed, continue to next line
                    }
                    break;
                  }
                }
              }
            } catch (e) {
              console.warn(`Failed to parse skills from ${file}:`, e);
            }
          }
          return Response.json({ bots: result });
        }

        // Flock state endpoint
        if (url.pathname.startsWith("/api/flock/") && req.method === "GET") {
          const flockName = decodeURIComponent(url.pathname.slice("/api/flock/".length));
          const flockPath = join(DATA_DIR, "flock_signals", `${flockName}.json`);
          if (!existsSync(flockPath)) {
            return new Response("Flock not found", { status: 404 });
          }
          try {
            const raw = readFileSync(flockPath, "utf-8");
            const state = JSON.parse(raw);
            return Response.json(state);
          } catch (e) {
            return new Response("Invalid flock state", { status: 500 });
          }
        }

// Client sync routes
        if (url.pathname.startsWith("/api/client-sync/")) {
          if (!this.syncMaster) {
            const csSettings = this.settings.clientSync || {};
            this.syncMaster = new ClientSyncMaster(csSettings);
            // Expose the master on globalThis so botmanager.getCombinedFleetStatus
            // (used by rescue's cross-client fleet poll) can find it. The slave and
            // light slave already publish themselves on globalThis; the master must
            // too, otherwise a rescue bot running ON the master node only ever sees
            // its own local bots and never the connected slaves' pushed statuses.
            (globalThis as unknown as { syncMaster: ClientSyncMaster }).syncMaster = this.syncMaster;
            this.syncMaster.saveSettings();
            // Persist any key the master lazily generated so disk matches memory.
            saveSettings(this.settings);
            if (this.syncMaster.getMode() === "master") {
              this.syncMaster.startFileSync((csSettings.pollIntervalSec as number) || 15);
              this.setupMasterWildlifePush();
            }
          }
          const cors = { "Access-Control-Allow-Origin": "*" } as Record<string, string>;
          const syncCfg = (this.settings.clientSync || {}) as Record<string, unknown>;

          if (url.pathname === "/api/client-sync/hello" && req.method === "GET") {
            const clientId = req.headers.get("x-client-id") || "unknown";
            const master = this.syncMaster;
            master?.touch(clientId);
            return Response.json(master?.hello(clientId), { headers: cors });
          }
          if (url.pathname === "/api/client-sync/map" && req.method === "GET") {
            return Response.json(mapStore.getAllSystems(), { headers: cors });
          }
          if (url.pathname === "/api/client-sync/catalog" && req.method === "GET") {
            return Response.json(catalogStore.getAll(), { headers: cors });
          }
          if (url.pathname === "/api/client-sync/stats" && req.method === "GET") {
            return Response.json(this.statsData.daily, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/chat-history" && req.method === "GET") {
            const history = botChatChannel.getHistory(undefined, 100);
            return Response.json(history, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/clients" && req.method === "GET") {
            return Response.json(this.syncMaster?.getClients() ?? [], { headers: cors });
          }
          if (url.pathname === "/api/client-sync/bots" && req.method === "GET") {
            // Combined fleet: this node's own bots plus every connected client's
            // bots (full name + status). Works for both full slaves and the
            // lightweight "light" connect, since both push bot-status updates.
            //
            // This node's OWN bots come from two sources, unioned so light/slave
            // clients always see them even if `latestStatuses` is momentarily
            // stale (e.g. right after a restart, before the first status flush):
            //   - `latestStatuses`: the dashboard's cached bot list, and
            //   - `getBotStatuses()`: the authoritative live local bots.
            // They are tagged with this node's label so a light/slave client can
            // tell them apart from its own bots and from other clients' bots
            // (its own pushed bots arrive unlabeled from `latestStatuses` and
            // would otherwise be indistinguishable in the dropdown).
            const selfLabel = (this.settings.clientSync && this.settings.clientSync.label) || "master";
            const local: Array<Record<string, unknown>> = [...(this.latestStatuses as unknown as Array<Record<string, unknown>>)];
            try {
              const live = getBotStatuses() as unknown as Array<Record<string, unknown>>;
              for (const b of live) {
                const u = b.username;
                if (!u || local.some((x) => (x as Record<string, unknown>).username === u)) continue;
                local.push(b);
              }
            } catch { /* best-effort */ }
            const combined: Array<Record<string, unknown>> = local.map((b) => {
              const e = { ...b } as Record<string, unknown>;
              if (!e._clientLabel) e._clientLabel = selfLabel;
              if (!e._clientId) e._clientId = "self";
              return e;
            });
            for (const b of (this.syncMaster?.getBots() ?? [])) {
              const u = (b as unknown as Record<string, unknown>).username;
              if (!u || combined.some((x) => (x as unknown as Record<string, unknown>).username === u)) continue;
              combined.push(b as any);
            }
            return Response.json(combined, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/fleet-poll" && req.method === "GET") {
            // Cross-client fleet rescue poll: ask every connected client for its
            // local bots' fuel status + positions and return the union. Used by
            // rescue bots to see the whole connected fleet without each stranded
            // bot having to request a rescue itself. Also returns the client
            // roster so a rescue bot can see which clients are connected (and
            // which one is missing from the combined fleet).
            const poll = await this.syncMaster?.requestFleetRescuePoll();
            return Response.json(poll ?? { bots: [], clients: [] }, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/api-key" && req.method === "GET") {
            return Response.json({ apiKey: this.syncMaster?.getApiKey() ?? "" }, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/set-password" && req.method === "POST") {
            const body = await req.json() as { password: string };
            this.syncMaster?.setPassword(body.password);
            this.syncMaster?.saveSettings();
            saveSettings(this.settings);
            return Response.json({ ok: true }, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/set-api-key" && req.method === "POST") {
            const body = await req.json() as { apiKey: string };
            this.syncMaster?.setApiKey(body.apiKey);
            this.syncMaster?.saveSettings();
            saveSettings(this.settings);
            return Response.json({ ok: true }, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/slave-state" && req.method === "GET") {
            const syncSlave = (globalThis as any).syncSlave;
            if (syncSlave) {
              return Response.json(syncSlave.getState(), { headers: cors });
            }
            const syncLight = (globalThis as any).syncLight;
            if (syncLight) {
              return Response.json({ ...syncLight.getState(), mode: "light" }, { headers: cors });
            }
            return Response.json({ connected: false, lastError: "Slave not running" }, { headers: cors });
          }
          if (url.pathname.startsWith("/api/client-sync/coordination") && req.method === "GET") {
            const file = url.searchParams.get("file") || "";
            const path = join(DATA_DIR, file);
            if (!existsSync(path)) return new Response("not found", { status: 404, headers: cors });
            try {
              const raw = readFileSync(path, "utf-8");
              const data = JSON.parse(raw);
              return Response.json(data, { headers: cors });
            } catch {
              return new Response("invalid json", { status: 500, headers: cors });
            }
          }
          if (url.pathname === "/api/client-sync/player-names" && req.method === "GET") {
            return Response.json({ names: playerNameStore.getAll() }, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/wildlife" && req.method === "GET") {
            // Light clients use this endpoint for their one-time full sync on
            // connect (or when the deltas endpoint signals needsFull). It returns
            // the master's authoritative wildlife snapshot, memoized for 10 s.
            const json = this.getWildlifeJson();
            const accept = req.headers.get("accept-encoding") || "";
            if (accept.includes("gzip")) {
              const gz = await gzipJsonCached("wildlife", json);
              return new Response(gz, {
                headers: { ...cors, "Content-Type": "application/json", "Content-Encoding": "gzip" },
              });
            }
            return new Response(json, {
              headers: { ...cors, "Content-Type": "application/json" },
            });
          }
          // Incremental wildlife deltas for light clients. Returns only the
          // systems that changed since the client's last-known version, so a
          // quiet galaxy costs just a few bytes per poll. If the client fell too
          // far behind (master restart, changelog trimmed), needsFull is set and
          // the client should re-GET /api/client-sync/wildlife instead.
          if (url.pathname === "/api/client-sync/wildlife-deltas" && req.method === "GET") {
            const since = parseInt(url.searchParams.get("since") || "0", 10) || 0;
            const cid = req.headers.get("x-client-id") || "";
            const result = this.syncMaster?.getWildlifeDeltas(since, cid) ?? { version: 0, systems: {}, needsFull: true };
            const payload = { ok: true, version: result.version, systems: result.systems, needsFull: result.needsFull };
            const json = JSON.stringify(payload);
            const accept = req.headers.get("accept-encoding") || "";
            if (accept.includes("gzip")) {
              const gz = await gzipJson(json);
              return new Response(gz, { headers: { ...cors, "Content-Type": "application/json", "Content-Encoding": "gzip" } });
            }
            return new Response(json, { headers: { ...cors, "Content-Type": "application/json" } });
          }
          // Current master wildlife version. Light clients can use this for a
          // sub-KB pre-check before deciding whether to fetch deltas.
          if (url.pathname === "/api/client-sync/wildlife-version" && req.method === "GET") {
            return Response.json({ version: this.syncMaster?.getWildlifeVersion() ?? 0 }, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/wildlife-update" && req.method === "POST") {
            const clientId = req.headers.get("x-client-id") || "anonymous";
            try {
              const body = await req.json();
              if (this.syncMaster) {
                // Accept both single-system pushes ({ system, data } from light
                // clients' per-discovery hook) and full-dataset pushes (full
                // slave's pushWildlife every cycle). The master diffs + versions
                // internally so light clients only get notified about real changes.
                const result = this.syncMaster.recordWildlifeUpdate(clientId, body as import("../client_sync_types.js").WildlifeDeltaPayload | WildlifeFullData);
                this.invalidateWildlifeJson();
                this.invalidateRepeaterJson();
                return Response.json({ ok: result.ok, version: result.version, changed: result.changed }, { headers: cors });
              }
              // Fallback: non-master or no syncMaster instance — still merge for
              // backward-compat with any direct callers.
              wildlifeStore.mergeFrom(body as WildlifeFullData);
              this.invalidateWildlifeJson();
              this.invalidateRepeaterJson();
              return Response.json({ ok: true }, { headers: cors });
            } catch {
              return Response.json({ ok: false, error: "invalid json" }, { status: 500, headers: cors });
            }
          }
          if (url.pathname === "/api/client-sync/register" && req.method === "POST") {
            const body = await req.json() as { apiKey: string; label: string; password?: string; url?: string };
            if (!this.syncMaster) {
              return Response.json({ ok: false, error: "syncMaster not initialized" }, { headers: cors });
            }
            const result = await this.syncMaster.register(body);
            if (result.ok && this.syncMaster.getMode() === "master") {
              // Start (idempotent) the periodic re-poll of slaves, then pull
              // this freshly-connected slave immediately so its files are
              // seeded into the combined repository right away.
              this.syncMaster.startFileSync((syncCfg.pollIntervalSec as number) || 15);
              const cid = result.clientId;
              if (body.url) {
                this.syncMaster.pullFromSlave(cid).catch(() => {});
              }
              return Response.json({ ...result, wildlifeVersion: this.syncMaster.getWildlifeVersion() }, { headers: cors });
            }
            return Response.json(result, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/test-register" && req.method === "POST") {
            const body = await req.json() as { masterUrl: string; apiKey: string; label?: string; password?: string };
            const testCors = { "Access-Control-Allow-Origin": "*" } as Record<string, string>;
            // Validate the master is reachable and the credentials are correct,
            // but do NOT permanently register a client here — that's what made the
            // connected-clients list pile up with one-shot "Test Connection" pings.
            if (!this.syncMaster) {
              return Response.json({ ok: false, error: "syncMaster not initialized" }, { headers: testCors });
            }
            const result = this.syncMaster.validateConnection({ apiKey: body.apiKey, password: body.password });
            return Response.json(result, { headers: testCors });
          }
          if (url.pathname === "/api/client-sync/chat-relay" && req.method === "POST") {
            const body = await req.json() as { channel: string; content: string; sender?: string; metadata?: Record<string, unknown> };
            const clientId = req.headers.get("x-client-id") || "";
            const result = this.syncMaster?.chatRelay({ ...body, clientId });
            return Response.json(result ?? { ok: false }, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/bot-status" && req.method === "POST") {
            const body = await req.json() as { clientId?: string; statuses: BotStatusPush[] };
            const cid = body.clientId || req.headers.get("x-client-id") || "";
            const ok = this.syncMaster?.botStatusPush(cid, body.statuses);
            if (!ok && cid) {
              // Client pushed statuses but isn't a registered client — usually
              // the master restarted and forgot it, or the slave is pushing with
              // a stale clientId. The slave detects ok:false and re-registers.
              console.warn(`[ClientSync] bot-status push rejected: unknown clientId "${cid}" (master has ${this.syncMaster?.getClients().length} clients)`);
            }
            return Response.json({ ok: !!ok }, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/mayday-primary" && req.method === "GET") {
            // Shared MAYDAY primary: the single bot (across ALL connected
            // clients) designated to handle MAYDAYs. Read by every client's
            // rescue routine so they agree on the same primary.
            return Response.json({ username: this.syncMaster?.getDesignatedMaydayPrimary() ?? null }, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/mayday-primary" && req.method === "POST") {
            // Set (or clear with "") the shared MAYDAY primary. The browser UI
            // posts the selected bot here; the master persists it and every
            // client reads it back, so one selection is authoritative everywhere.
            try {
              const body = await req.json() as { username?: string };
              this.syncMaster?.setDesignatedMaydayPrimary((body.username || "").trim() || null);
              saveSettings(this.settings);
              return Response.json({ ok: true, username: this.syncMaster?.getDesignatedMaydayPrimary() ?? null }, { headers: cors });
            } catch {
              return Response.json({ ok: false, error: "invalid json" }, { status: 500, headers: cors });
            }
          }
          if (url.pathname === "/api/client-sync/credit-topoff-primary" && req.method === "GET") {
            // Shared credit top-off primary: the single bot (across ALL connected
            // clients) designated to run the credit top-off background loop. Read
            // by every client's rescue routine so they agree on the same primary.
            return Response.json({ username: this.syncMaster?.getDesignatedCreditTopOffPrimary() ?? null }, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/credit-topoff-primary" && req.method === "POST") {
            // Set (or clear with "") the shared credit top-off primary. The browser UI
            // posts the selected bot here; the master persists it and every
            // client reads it back, so one selection is authoritative everywhere.
            try {
              const body = await req.json() as { username?: string };
              this.syncMaster?.setDesignatedCreditTopOffPrimary((body.username || "").trim() || null);
              saveSettings(this.settings);
              return Response.json({ ok: true, username: this.syncMaster?.getDesignatedCreditTopOffPrimary() ?? null }, { headers: cors });
            } catch {
              return Response.json({ ok: false, error: "invalid json" }, { status: 500, headers: cors });
            }
          }
          if (url.pathname === "/api/client-sync/poi-update" && req.method === "POST") {
            const body = await req.json() as PoiPayload;
            const ok = this.syncMaster?.poiUpdate(body);
            return Response.json({ ok: !!ok }, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/market-update" && req.method === "POST") {
            const body = await req.json() as MarketPayload;
            const ok = this.syncMaster?.marketUpdate(body);
            return Response.json({ ok: !!ok }, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/coordination-sync" && req.method === "POST") {
            const body = await req.json() as CoordinationPayload;
            const ok = this.syncMaster?.coordinationSync(body);
            return Response.json({ ok: !!ok }, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/creature-claim" && req.method === "POST") {
            const body = await req.json() as import("../client_sync_types.js").CreatureClaimPayload;
            const ok = this.syncMaster?.registerCreatureClaim(body);
            return Response.json({ ok: !!ok }, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/creature-claims" && req.method === "GET") {
            const claims = this.syncMaster?.getCreatureClaims() ?? [];
            return Response.json(claims, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/player-names-update" && req.method === "POST") {
            const body = await req.json() as PlayerNamePayload;
            const ok = this.syncMaster?.playerNamesUpdate(body);
            return Response.json({ ok: !!ok }, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/civilian-transport-update" && req.method === "POST") {
            const body = await req.json() as PassengerPayload;
            const ok = this.syncMaster?.civilianTransportUpdate(body);
            return Response.json({ ok: !!ok }, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/catalog-version" && req.method === "POST") {
            // A connected client reports its local catalog.json version. The
            // master runs the single-download election (only ONE node fetches
            // from the gameserver) and tells this client what to do next.
            const body = await req.json() as { version?: string | null; lastFetched?: string | null };
            const cid = req.headers.get("x-client-id") || "";
            const result = await this.syncMaster?.reportCatalogVersion(
              cid,
              typeof body.version === "string" ? body.version : null,
              typeof body.lastFetched === "string" ? body.lastFetched : null,
            ) ?? { ok: false, gameServerVersion: null, action: "none" };
            // When no client has the new gameserver version (the common post-patch
            // case), the master itself downloads catalog.json ONCE and relays it to
            // the fleet — so clients never hammer the gameserver and stay connected.
            if (result.action === "master_fetch") {
              try {
                await catalogStore.fetchFromLib(true);
                const res = this.syncMaster?.masterCatalogFetched(catalogStore.getAll()) ?? { ok: false, version: null };
                console.log(`[ClientSync] Master fetched catalog v${res.version ?? "?"} from gameserver — relaying to fleet`);
              } catch (err) {
                this.syncMaster?.masterCatalogFetched(null);
                console.error(`[ClientSync] Master catalog fetch failed:`, err);
              }
            }
            const _catalogJson = JSON.stringify(result);
            const _catalogAccept = req.headers.get("accept-encoding") || "";
            if (_catalogAccept.includes("gzip")) {
              const gz = await gzipJsonCached("catalog-version", _catalogJson);
              return new Response(gz, { headers: { ...cors, "Content-Type": "application/json", "Content-Encoding": "gzip" } });
            }
            return new Response(_catalogJson, { headers: { ...cors, "Content-Type": "application/json" } });
          }
          if (url.pathname === "/api/client-sync/catalog-upload" && req.method === "POST") {
            // A designated client uploads its (freshly fetched) catalog so the
            // master can relay the single copy to every other connected client.
            const body = await req.json() as { catalog?: Record<string, unknown> };
            const cid = req.headers.get("x-client-id") || "";
            const res = this.syncMaster?.catalogUpload(cid, body.catalog ?? null) ?? { ok: false, version: null };
            // Keep the master node's own catalog store fresh so /api/catalog
            // reflects the fleet-converged copy instead of a stale local one.
            if (res.ok && body.catalog) {
              try { catalogStore.replaceWith(body.catalog); } catch { /* non-fatal */ }
            }
            return Response.json(res, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/catalog-sync-state" && req.method === "GET") {
            return Response.json(this.syncMaster?.getCatalogSyncState() ?? {}, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/market-data-status" && req.method === "POST") {
            const body = await req.json() as { clientId?: string; hasMarketData?: boolean };
            const cid = body.clientId || req.headers.get("x-client-id") || "";
            const ok = this.syncMaster?.setMarketDataAvailability(cid, !!body.hasMarketData);
            return Response.json({ ok: !!ok }, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/market-query" && req.method === "POST") {
            if (!this.syncMaster || this.syncMaster.getMode() !== "master") {
              return Response.json({ ok: false, error: "Not in master mode" }, { headers: cors });
            }
            const body = await req.json() as MarketQueryRequest;
            const result = await this.syncMaster.handleMarketQuery(body);
            return Response.json(result, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/market-query-handler" && req.method === "POST") {
            const body = await req.json() as MarketQueryRequest;
            const result = await handleMarketQueryHandler(body);
            return Response.json(result, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/passenger-query" && req.method === "POST") {
            if (!this.syncMaster || this.syncMaster.getMode() !== "master") {
              return Response.json({ ok: false, error: "Not in master mode" }, { headers: cors });
            }
            const body = await req.json() as PassengerQueryRequest;
            const result = await this.syncMaster.handlePassengerQuery(body);
            return Response.json(result, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/passenger-query-handler" && req.method === "POST") {
            const body = await req.json() as PassengerQueryRequest;
            const result = await handlePassengerQueryHandler(body);
            return Response.json(result, { headers: cors });
          }
          // Diagnostics: which market data source is this client actually using
          // right now (local file vs a remote client), and why.
          if (url.pathname === "/api/client-sync/market-source" && req.method === "GET") {
            const source = await resolveMarketSource(url.searchParams.get("refresh") === "1");
            const local = getLocalMarketStatus();
            return Response.json({ source, local }, { headers: cors });
          }
          if (url.pathname.startsWith("/api/client-sync/clients/") && req.method === "DELETE") {
            const id = decodeURIComponent(url.pathname.slice("/api/client-sync/clients/".length));
            const ok = this.syncMaster?.disconnect(id);
            return Response.json({ ok: !!ok }, { headers: cors });
          }

          // ── File sync (shared by master + slave; the master's local data dir
          //    IS the combined repository) ──────────────────────────────────
          const cfgApiKey = (syncCfg.apiKey as string) || "";
          const cfgPassword = (syncCfg.password as string) || "";
          const apiKeyMatch = !cfgApiKey
            || req.headers.get("x-api-key") === cfgApiKey
            || (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "") === cfgApiKey;
          const passwordMatch = !cfgPassword || req.headers.get("x-password") === cfgPassword;
          const fileAuthOk = apiKeyMatch && passwordMatch;

          if (url.pathname === "/api/client-sync/local-files" && req.method === "GET") {
            if (!fileAuthOk) return new Response("unauthorized", { status: 401, headers: cors });
            const dataDir = DATA_DIR;
            const files: FileEntry[] = listSyncedFiles(dataDir);
            return Response.json({ files }, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/local-file" && req.method === "GET") {
            if (!fileAuthOk) return new Response("unauthorized", { status: 401, headers: cors });
            const relPath = url.searchParams.get("path") || "";
            if (!isPathSynced(relPath)) return new Response("not allowed", { status: 403, headers: cors });
            const dataDir = DATA_DIR;
            const content = readSyncedFile(dataDir, relPath);
            if (content === null) return new Response("not found", { status: 404, headers: cors });
            return new Response(content, { status: 200, headers: { ...cors, "Content-Type": "application/json" } });
          }
          if (url.pathname === "/api/client-sync/file-update" && req.method === "POST") {
            if (!fileAuthOk) return new Response("unauthorized", { status: 401, headers: cors });
            const body = await req.json() as { path?: string; content?: string };
            if (!body.path || body.content === undefined) {
              return Response.json({ ok: false, error: "path and content required" }, { status: 400, headers: cors });
            }
            if (!isPathSynced(body.path)) return Response.json({ ok: false, error: "not allowed" }, { status: 403, headers: cors });
            const dataDir = DATA_DIR;
            const hash = mergeIntoFile(dataDir, body.path, body.content);
            if (hash === null) return Response.json({ ok: false, error: "merge failed" }, { status: 500, headers: cors });
            return Response.json({ ok: true, hash }, { headers: cors });
          }
          if (url.pathname === "/api/client-sync/file-seed" && req.method === "POST") {
            if (!fileAuthOk) return new Response("unauthorized", { status: 401, headers: cors });
            const body = await req.json() as { path?: string; content?: string };
            if (!body.path || body.content === undefined) {
              return Response.json({ ok: false, error: "path and content required" }, { status: 400, headers: cors });
            }
            if (!isPathSynced(body.path)) return Response.json({ ok: false, error: "not allowed" }, { status: 403, headers: cors });
            const dataDir = DATA_DIR;
            const hash = seedIntoFile(dataDir, body.path, body.content);
            if (hash === null) return Response.json({ ok: false, error: "seed failed" }, { status: 500, headers: cors });
            return Response.json({ ok: true, hash, seeded: true }, { headers: cors });
          }

          return new Response("not found", { status: 404, headers: cors });
        }

        // POST actions (fallback for non-WS clients)
        if (url.pathname === "/api/action" && req.method === "POST") {
          const action = (await req.json()) as WebAction;
          if (this.onAction) {
            const result = await this.onAction(action);
            return Response.json(result);
          }
          return Response.json({ ok: false, error: "No action handler" });
        }

        // POST chat endpoint (for fleet commands via faction chat)
        if (url.pathname === "/api/chat" && req.method === "POST") {
          const body = await req.json();
          const { bot, channel, content } = body as { bot: string; channel: string; content: string };
          if (!bot || !channel || !content) {
            return Response.json({ error: { code: "invalid_request", message: "Missing bot, channel, or content" } });
          }
          const botInstance = getBot(bot);
          if (!botInstance) {
            return Response.json({ error: { code: "not_found", message: `Bot ${bot} not found` } });
          }
          try {
            const result = await botInstance.exec("chat", { channel, content });
            return Response.json(result);
          } catch (err) {
            return Response.json({ error: { code: "exec_failed", message: err instanceof Error ? err.message : String(err) } });
          }
        }

        // POST fleet command via bot chat channel (replaces faction chat)
        if (url.pathname === "/api/fleet-command" && req.method === "POST") {
          const body = await req.json();
          const { command, params, fleetId, metadata } = body as { 
            command: string; 
            params?: string; 
            fleetId?: string;
            metadata?: Record<string, unknown>;
          };
          
          if (!command) {
            return Response.json({ error: { code: "invalid_request", message: "Missing command" } });
          }

          // Get fleet settings to find subordinate bots
          const fleetHunterSettings = (this.settings as Record<string, unknown>).fleet_hunter as Record<string, unknown> || {};
          const resolvedFleetId = (fleetId || (fleetHunterSettings.fleetId as string) || "default") as string;
          
          // Get fleet state to find subordinate bots
          const { fleetCommService } = await import("../fleet_comm.js");
          const fleetState = fleetCommService.getFleetState(resolvedFleetId);
          const subordinates = fleetState ? [...fleetState.subordinateBots] : [];
          const commanderBot = fleetState?.commanderBot;
          
          if (!commanderBot) {
            return Response.json({ error: { code: "no_commander", message: "No commander assigned to fleet" } });
          }

          // Send via bot chat channel - include BOTH commander and subordinates
          const commandMsg = `${command} ${params || ""}`.trim();
          const allRecipients = commanderBot ? [commanderBot, ...subordinates] : subordinates;
          
          botChatChannel.send({
            sender: "web-ui",
            recipients: allRecipients,
            channel: "fleet",
            content: commandMsg,
            metadata: {
              command,
              params: params || undefined,
              fleetId: resolvedFleetId,
              fromWebUI: true,
              ...metadata,
            },
          });

          // Also send via fleet comm service for command processing
          await fleetCommService.broadcast(resolvedFleetId, command as any, params || undefined, commanderBot);

          return Response.json({ 
            ok: true, 
            message: `Fleet command ${command} sent to ${subordinates.length} subordinate(s)`,
            fleetId: resolvedFleetId,
            subordinateCount: subordinates.length,
          });
        }

        // Per-bot battle status endpoint
        if (url.pathname.startsWith("/api/bot/") && url.pathname.endsWith("/battle-status") && req.method === "GET") {
          const botName = decodeURIComponent(url.pathname.slice("/api/bot/".length, -"/battle-status".length));
          const bot = getBot(botName);
          if (!bot) {
            return Response.json({ error: { code: "not_found", message: `Bot ${botName} not found` } });
          }
          try {
            const result = await bot.exec("get_battle_status");
            if (result.error) {
              // Not in battle is OK - return null battle
              if ((result.error as Record<string, unknown>).code === "not_in_battle") {
                return Response.json({ battle: null });
              }
              return Response.json({ error: result.error });
            }
            return Response.json({ battle: result.result });
          } catch (err) {
            return Response.json({ error: { code: "exec_failed", message: err instanceof Error ? err.message : String(err) } });
          }
        }

        // Per-bot reload endpoint
        if (url.pathname.startsWith("/api/bot/") && url.pathname.endsWith("/reload") && req.method === "POST") {
          const botName = decodeURIComponent(url.pathname.slice("/api/bot/".length, -"/reload".length));
          const body = await req.json();
          const bot = getBot(botName);
          if (!bot) {
            return Response.json({ error: { code: "not_found", message: `Bot ${botName} not found` } });
          }
          try {
            const result = await bot.exec("reload", {
              weapon_instance_id: body.weapon_instance_id,
              ammo_item_id: body.ammo_item_id
            });
            return Response.json(result);
          } catch (err) {
            return Response.json({ error: { code: "exec_failed", message: err instanceof Error ? err.message : String(err) } });
          }
        }

        // Per-bot achievements endpoint
        if (url.pathname.startsWith("/api/bot/") && url.pathname.endsWith("/achievements") && req.method === "GET") {
          const botName = decodeURIComponent(url.pathname.slice("/api/bot/".length, -"/achievements".length));
          const bot = getBot(botName);
          if (!bot) {
            return Response.json({ error: { code: "not_found", message: `Bot ${botName} not found` } });
          }
          try {
            const result = await bot.exec("get_achievements");
            if (result.error) {
              return Response.json({ error: result.error });
            }
            return Response.json({ data: result.result });
          } catch (err) {
            return Response.json({ error: { code: "exec_failed", message: err instanceof Error ? err.message : String(err) } });
          }
        }

        // Per-bot action endpoint (for battle commands)
        if (url.pathname.startsWith("/api/bot/") && url.pathname.endsWith("/action") && req.method === "POST") {
          const botName = decodeURIComponent(url.pathname.slice("/api/bot/".length, -"/action".length));
          const body = await req.json();
          const bot = getBot(botName);
          if (!bot) {
            return Response.json({ error: { code: "not_found", message: `Bot ${botName} not found` } });
          }
          try {
            // Map battle actions to game commands
            const { type, action, ...params } = body;
            let command: string;
            let cmdParams: Record<string, unknown> = {};
            
            if (type === "battle") {
              switch (action) {
                case "advance":
                  command = "battle";
                  cmdParams = { action: "advance" };
                  break;
                case "retreat":
                  command = "battle";
                  cmdParams = { action: "retreat" };
                  break;
                case "stance":
                  command = "battle";
                  cmdParams = { action: "stance", stance: params.stance };
                  break;
                case "target":
                  command = "battle";
                  cmdParams = { action: "target", target_id: params.target_id };
                  break;
                case "engage":
                  command = "battle";
                  cmdParams = { action: "engage", ...(params.side_id ? { side_id: params.side_id } : {}) };
                  break;
                default:
                  return Response.json({ error: { code: "invalid_action", message: `Unknown battle action: ${action}` } });
              }
            } else {
              return Response.json({ error: { code: "invalid_type", message: `Unknown action type: ${type}` } });
            }
            
            const result = await bot.exec(command, cmdParams);
            return Response.json(result);
          } catch (err) {
            return Response.json({ error: { code: "exec_failed", message: err instanceof Error ? err.message : String(err) } });
          }
        }

        // Crafting Loadouts endpoints
        const LOADOUTS_FILE = join(DATA_DIR, "craftingLoadouts.json");
        const MODULE_LOADOUTS_FILE = join(DATA_DIR, "moduleLoadouts.json");

        interface CraftingLoadoutFile {
          crafting?: Record<string, Record<string, number>>;
          ship?: Record<string, ShipLoadout>;
        }

        interface ModuleLoadout {
          modules: { weapons: string[]; defense: string[]; utility: string[] };
          shipId?: string;
          savedAt?: string;
        }

        interface ShipLoadout {
          shipId: string;
          shipName: string;
          buildMaterials: Array<{ item_id: string; quantity: number }>;
          defaultModules: string[];
          savedAt: string;
        }

        function loadCraftingLoadouts(): Record<string, Record<string, number>> {
          if (existsSync(LOADOUTS_FILE)) {
            try {
              const data: CraftingLoadoutFile = JSON.parse(readFileSync(LOADOUTS_FILE, "utf-8"));
              return data.crafting || {};
            } catch (err) {
              console.warn(`Warning: corrupt craftingLoadouts.json, starting fresh —`, err);
            }
          }
          return {};
        }

        function saveCraftingLoadouts(loadouts: Record<string, Record<string, number>>): void {
          if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
          let fileData: CraftingLoadoutFile = { crafting: loadouts, ship: {} };
          if (existsSync(LOADOUTS_FILE)) {
            try {
              const existing: CraftingLoadoutFile = JSON.parse(readFileSync(LOADOUTS_FILE, "utf-8"));
              fileData.ship = existing.ship || {};
            } catch (err) {
              // ignore, use empty ship section
            }
          }
          fileData.crafting = loadouts;
          const payload = JSON.stringify(fileData, null, 2) + "\n";
          safeWriteFileSync(LOADOUTS_FILE, payload, Buffer.byteLength(payload, "utf-8"));
        }

        function loadShipLoadouts(): Record<string, ShipLoadout> {
          if (existsSync(LOADOUTS_FILE)) {
            try {
              const data: CraftingLoadoutFile = JSON.parse(readFileSync(LOADOUTS_FILE, "utf-8"));
              return data.ship || {};
            } catch (err) {
              console.warn(`Warning: corrupt craftingLoadouts.json (ship section) —`, err);
            }
          }
          return {};
        }

        function saveShipLoadouts(loadouts: Record<string, ShipLoadout>): void {
          if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
          let fileData: CraftingLoadoutFile = { crafting: {}, ship: loadouts };
          if (existsSync(LOADOUTS_FILE)) {
            try {
              const existing: CraftingLoadoutFile = JSON.parse(readFileSync(LOADOUTS_FILE, "utf-8"));
              fileData.crafting = existing.crafting || {};
            } catch (err) {
              // ignore, use empty crafting section
            }
          }
          fileData.ship = loadouts;
          const payload = JSON.stringify(fileData, null, 2) + "\n";
          safeWriteFileSync(LOADOUTS_FILE, payload, Buffer.byteLength(payload, "utf-8"));
        }

        function loadModuleLoadouts(): Record<string, ModuleLoadout> {
          // Dedicated file (preferred)
          if (existsSync(MODULE_LOADOUTS_FILE)) {
            try {
              const data = JSON.parse(readFileSync(MODULE_LOADOUTS_FILE, "utf-8"));
              return data || {};
            } catch (err) {
              console.warn(`Warning: corrupt moduleLoadouts.json —`, err);
              return {};
            }
          }

          // One-time migration from old craftingLoadouts.json
          if (existsSync(LOADOUTS_FILE)) {
            try {
              const old: any = JSON.parse(readFileSync(LOADOUTS_FILE, "utf-8"));
              const migrated = old.moduleLoadouts || {};
              if (Object.keys(migrated).length > 0) {
                if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
                const payload = JSON.stringify(migrated, null, 2) + "\n";
                safeWriteFileSync(MODULE_LOADOUTS_FILE, payload, Buffer.byteLength(payload, "utf-8"));
                console.log(`Migrated ${Object.keys(migrated).length} module presets to data/moduleLoadouts.json`);

                delete old.moduleLoadouts;
                const payload2 = JSON.stringify(old, null, 2) + "\n";
                safeWriteFileSync(LOADOUTS_FILE, payload2, Buffer.byteLength(payload2, "utf-8"));
              }
              return migrated;
            } catch (err) {
              console.warn(`Warning during module loadouts migration —`, err);
            }
          }
          return {};
        }

        function saveModuleLoadouts(loadouts: Record<string, ModuleLoadout>): void {
          if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
          const payload = JSON.stringify(loadouts, null, 2) + "\n";
          safeWriteFileSync(MODULE_LOADOUTS_FILE, payload, Buffer.byteLength(payload, "utf-8"));
        }

        // GET /api/crafting-loadouts - Load all loadouts
        if (url.pathname === "/api/crafting-loadouts" && req.method === "GET") {
          const loadouts = loadCraftingLoadouts();
          return Response.json({ loadouts });
        }

        // POST /api/crafting-loadouts - Save a loadout
        if (url.pathname === "/api/crafting-loadouts" && req.method === "POST") {
          const body = await req.json() as { name: string; craftLimits: Record<string, number> };
          if (!body?.name || !body?.craftLimits) {
            return Response.json({ error: "Missing name or craftLimits" }, { status: 400 });
          }
          const loadouts = loadCraftingLoadouts();
          loadouts[body.name] = body.craftLimits;
          saveCraftingLoadouts(loadouts);
          return Response.json({ ok: true, name: body.name });
        }

         // DELETE /api/crafting-loadouts/:name - Delete a loadout
         if (url.pathname.startsWith("/api/crafting-loadouts/") && req.method === "DELETE") {
           const name = decodeURIComponent(url.pathname.slice("/api/crafting-loadouts/".length));
           const loadouts = loadCraftingLoadouts();
           if (!(name in loadouts)) {
             return Response.json({ error: "Loadout not found" }, { status: 404 });
           }
           delete loadouts[name];
           saveCraftingLoadouts(loadouts);
           return Response.json({ ok: true, name });
         }

         // GET /api/ship-loadouts - Load all ship loadouts
         if (url.pathname === "/api/ship-loadouts" && req.method === "GET") {
           const loadouts = loadShipLoadouts();
           return Response.json({ loadouts });
         }

         // POST /api/ship-loadouts - Save a ship loadout
         if (url.pathname === "/api/ship-loadouts" && req.method === "POST") {
           const body = await req.json() as { name: string; shipId: string; shipName: string; buildMaterials: Array<{item_id: string; quantity: number}>; defaultModules: string[] };
           if (!body?.name || !body?.shipId || !body?.buildMaterials) {
             return Response.json({ error: "Missing required fields" }, { status: 400 });
           }
           const loadouts = loadShipLoadouts();
           loadouts[body.name] = {
             shipId: body.shipId,
             shipName: body.shipName,
             buildMaterials: body.buildMaterials,
             defaultModules: body.defaultModules || [],
             savedAt: new Date().toISOString()
           };
           saveShipLoadouts(loadouts);
           return Response.json({ ok: true, name: body.name });
         }

         // DELETE /api/ship-loadouts/:name - Delete a ship loadout
         if (url.pathname.startsWith("/api/ship-loadouts/") && req.method === "DELETE") {
           const name = decodeURIComponent(url.pathname.slice("/api/ship-loadouts/".length));
           const loadouts = loadShipLoadouts();
           if (!(name in loadouts)) {
             return Response.json({ error: "Loadout not found" }, { status: 404 });
           }
            delete loadouts[name];
            saveShipLoadouts(loadouts);
            return Response.json({ ok: true, name });
          }

          // GET /api/module-loadouts - Load all module loadouts for simulator
          if (url.pathname === "/api/module-loadouts" && req.method === "GET") {
            const loadouts = loadModuleLoadouts();
            return Response.json({ loadouts });
          }

          // POST /api/module-loadouts - Save a module loadout preset
          if (url.pathname === "/api/module-loadouts" && req.method === "POST") {
            const body = await req.json() as { name: string; modules: { weapons: string[]; defense: string[]; utility: string[] }; shipId?: string };
            if (!body?.name || !body?.modules) {
              return Response.json({ error: "Missing name or modules" }, { status: 400 });
            }
            const loadouts = loadModuleLoadouts();
            loadouts[body.name] = {
              modules: body.modules,
              shipId: body.shipId,
              savedAt: new Date().toISOString()
            };
            saveModuleLoadouts(loadouts);
            return Response.json({ ok: true, name: body.name });
          }

          // DELETE /api/module-loadouts/:name - Delete a module loadout
          if (url.pathname.startsWith("/api/module-loadouts/") && req.method === "DELETE") {
            const name = decodeURIComponent(url.pathname.slice("/api/module-loadouts/".length));
            const loadouts = loadModuleLoadouts();
            if (!(name in loadouts)) {
              return Response.json({ error: "Loadout not found" }, { status: 404 });
            }
            delete loadouts[name];
            saveModuleLoadouts(loadouts);
            return Response.json({ ok: true, name });
           }

           // POST /api/ship/bulk-move - Bulk cargo move with capacity check and verification
           if (url.pathname === "/api/ship/bulk-move" && req.method === "POST") {
             const body = await req.json() as {
               botName: string;
               mode: string;
               items: Array<{ itemId: string; quantity: number }>;
             };

             const bot = getBot(body.botName);
             if (!bot) return Response.json({ error: "Bot not found" }, { status: 404 });
             if (!bot.isConnected()) return Response.json({ error: "Bot not connected" }, { status: 400 });

             const validItems = (body.items || []).filter((it) => it.itemId && it.quantity > 0);
             if (validItems.length === 0) return Response.json({ error: "No items to move" }, { status: 400 });

             // Pre-flight cargo snapshot
             await bot.refreshCargo();
             const cargoBefore = bot.inventory.map((i) => ({ itemId: i.itemId, quantity: i.quantity }));
             const cargoUsedBefore = bot.cargo;
             const cargoMaxBefore = bot.cargoMax;

             let lastError: string | undefined;
             const moved: Array<{ itemId: string; quantity: number }> = [];
             const failed: Array<{ itemId: string; quantity: number; error: string }> = [];

             if (body.mode === "faction_to_cargo") {
               const step1 = await bot.exec("storage", {
                 action: "deposit",
                 target: "self",
                 source: "faction",
                 items: validItems.map((it) => ({ item_id: it.itemId, quantity: it.quantity })),
               });
               if (step1.error) lastError = step1.error.message;
               await bot.refreshStorage();

               const step2 = await bot.exec("withdraw_items", {
                 items: validItems.map((it) => ({ item_id: it.itemId, quantity: it.quantity })),
               });
               if (step2.error) lastError = lastError ?? step2.error.message;
             } else if (body.mode === "station_to_cargo") {
               const resp = await bot.exec("withdraw_items", {
                 items: validItems.map((it) => ({ item_id: it.itemId, quantity: it.quantity })),
               });
               if (resp.error) lastError = resp.error.message;
             } else {
               let action = "deposit";
               let target = body.mode === "cargo_to_faction" || body.mode === "station_to_faction" ? "faction" : "self";
               let source: string | undefined;
               if (body.mode === "station_to_faction") source = "storage";
               else if (body.mode === "faction_to_station") source = "faction";

               const resp = await bot.exec("storage", {
                 action,
                 target,
                 ...(source ? { source } : {}),
                 items: validItems.map((it) => ({ item_id: it.itemId, quantity: it.quantity })),
               });
               if (resp.error) lastError = resp.error.message;
             }

             // Post-flight: refresh and diff
             await bot.refreshCargo();
             if (body.mode === "station_to_cargo" || body.mode === "faction_to_cargo" || body.mode === "faction_to_station") {
               await bot.refreshStorage();
             }
             if (body.mode === "cargo_to_faction" || body.mode === "station_to_faction" || body.mode === "faction_to_cargo") {
               await bot.refreshFactionStorage(true, undefined, true);
             }

             const cargoAfter = bot.inventory.map((i) => ({ itemId: i.itemId, quantity: i.quantity }));
             const beforeMap = new Map(cargoBefore.map((i) => [i.itemId, i.quantity]));
             const afterMap = new Map(cargoAfter.map((i) => [i.itemId, i.quantity]));

             for (const item of validItems) {
               const before = beforeMap.get(item.itemId) || 0;
               const after = afterMap.get(item.itemId) || 0;
               const delta = after - before;
               if (body.mode === "cargo_to_station" || body.mode === "cargo_to_faction" || body.mode === "station_to_faction") {
                 if (delta < 0) {
                   moved.push({ itemId: item.itemId, quantity: Math.abs(delta) });
                 } else {
                   failed.push({ itemId: item.itemId, quantity: item.quantity, error: lastError || "No change detected" });
                 }
               } else {
                 if (delta > 0) {
                   moved.push({ itemId: item.itemId, quantity: delta });
                 } else {
                   failed.push({ itemId: item.itemId, quantity: item.quantity, error: lastError || "No change detected" });
                 }
               }
             }

             return Response.json({
               ok: failed.length === 0,
               error: lastError,
               moved,
               failed,
               partial: moved.length > 0 && failed.length > 0,
               cargoBefore,
               cargoAfter,
               cargoUsedBefore,
               cargoMaxBefore,
               cargoUsedAfter: bot.cargo,
               cargoMaxAfter: bot.cargoMax,
             });
           }

           // POST /api/ship/apply-preset - Apply module preset with cargo-aware planning and verification
           if (url.pathname === "/api/ship/apply-preset" && req.method === "POST") {
             const body = await req.json() as {
               botName: string;
               preset: { modules: { weapons?: string[]; defense?: string[]; utility?: string[] } };
             };

             const bot = getBot(body.botName);
             if (!bot) return Response.json({ error: "Bot not found" }, { status: 404 });
             if (!bot.isConnected()) return Response.json({ error: "Bot not connected" }, { status: 400 });

             const targetModules = [
               ...(body.preset.modules.weapons || []),
               ...(body.preset.modules.defense || []),
               ...(body.preset.modules.utility || []),
             ];

             // Get current modules
             const statusResp = await bot.exec("get_status");
             const statusResult = statusResp.result as any;
             const currentModules = statusResult?.modules || statusResult?.ship?.modules || [];

             const needed = [...targetModules];
             const toRemove: Array<{ catalogId: string; instanceId: string }> = [];

             for (const mod of currentModules) {
               const catalogId = mod.type_id || mod.item_id || mod.definition_id;
               const instanceId = mod.id || mod.module_id || mod.instance_id;
               if (!catalogId || !instanceId) continue;
               const idx = needed.indexOf(catalogId);
               if (idx !== -1) {
                 needed.splice(idx, 1);
               } else {
                 toRemove.push({ catalogId, instanceId });
               }
             }

             const removed: string[] = [];
             const installed: string[] = [];
             const failed: string[] = [];

             // Phase 1: Uninstall extras
             for (const mod of toRemove) {
               const res = await bot.exec("uninstall_mod", { module_id: mod.instanceId });
               if (!res.error) {
                 removed.push(mod.catalogId);
               } else {
                 failed.push(`uninstall:${mod.catalogId}`);
               }
             }

             // Phase 2: Deposit removed modules
             for (const modId of removed) {
               const all = catalogStore.getAll() as any;
               const quest = all?.items?.[modId]?.quest_item === true;
               const target = quest ? "self" : "faction";
               await bot.exec("storage", { action: "deposit", target, item_id: modId, quantity: 1 });
             }

             // Phase 3: Withdraw needed modules
             for (const modId of [...needed]) {
               const all = catalogStore.getAll() as any;
               if (all?.items?.[modId]?.quest_item === true) continue;
               const res = await bot.exec("storage", {
                 action: "deposit",
                 target: "self",
                 item_id: modId,
                 quantity: 1,
                 source: "faction",
               });
               if (res.error) {
                 failed.push(`withdraw:${modId}`);
                 const idx = needed.indexOf(modId);
                 if (idx !== -1) needed.splice(idx, 1);
               }
             }

              // Phase 4: Install in cargo-aware batches.
              // Reverse so utility modules (CPU, PWR, reactor, etc.) install first —
              // they provide the resources the weapons/defense modules need.
              needed.reverse();
              while (needed.length > 0) {
               await bot.refreshCargo();
               const cargoUsed = bot.cargo;
               const cargoMax = bot.cargoMax;
               const spaceLeft = cargoMax - cargoUsed;

               const toLoad: string[] = [];
               let usedSpace = 0;
               for (const modId of needed) {
                 const all = catalogStore.getAll() as any;
                 const modSize = all?.items?.[modId]?.size && typeof all.items[modId].size === "number" && all.items[modId].size > 0
                   ? all.items[modId].size
                   : 10;
                 if (usedSpace + modSize > spaceLeft) break;
                 toLoad.push(modId);
                 usedSpace += modSize;
               }

               if (toLoad.length === 0) break;

               for (const modId of toLoad) {
                 const wRes = await bot.exec("withdraw_items", { item_id: modId, quantity: 1 });
                 if (wRes.error) {
                   failed.push(`load:${modId}`);
                   const idx = needed.indexOf(modId);
                   if (idx !== -1) needed.splice(idx, 1);
                   continue;
                 }

                 const iRes = await bot.exec("install_mod", { module_id: modId });
                 if (iRes.error) {
                   failed.push(`install:${modId}`);
                   await bot.exec("deposit_items", { item_id: modId, quantity: 1 });
                 } else {
                   installed.push(modId);
                 }

                 const idx = needed.indexOf(modId);
                 if (idx !== -1) needed.splice(idx, 1);
               }
             }

             return Response.json({
               ok: failed.length === 0 && needed.length === 0,
               removed,
               installed,
               failed,
               remaining: needed,
               partial: installed.length > 0 && (failed.length > 0 || needed.length > 0),
             });
           }

           // GET /api/facility-transfer-loadouts - Load all facility transfer loadouts
          if (url.pathname === "/api/facility-transfer-loadouts" && req.method === "GET") {
            const loadouts = getFacilityTransferLoadouts();
            return Response.json({ loadouts });
          }

          // POST /api/facility-transfer-loadouts - Save a facility transfer loadout
          if (url.pathname === "/api/facility-transfer-loadouts" && req.method === "POST") {
            const body = await req.json() as { name: string; items: Array<{ itemId: string; itemName: string; targetQuantity: number }>; forceFullDelivery?: boolean };
            if (!body?.name || !Array.isArray(body.items)) {
              return Response.json({ error: "Missing name or items" }, { status: 400 });
            }
            const loadout: any = {
              name: body.name,
              items: body.items,
              createdAt: new Date().toISOString(),
              forceFullDelivery: body.forceFullDelivery ?? false,
            };
            saveFacilityTransferLoadout(body.name, { items: body.items, forceFullDelivery: body.forceFullDelivery ?? false });
            return Response.json({ ok: true, name: body.name });
          }

          // DELETE /api/facility-transfer-loadouts/:name - Delete a facility transfer loadout
          if (url.pathname.startsWith("/api/facility-transfer-loadouts/") && req.method === "DELETE") {
            const name = decodeURIComponent(url.pathname.slice("/api/facility-transfer-loadouts/".length));
            const success = deleteFacilityTransferLoadout(name);
            if (!success) {
              return Response.json({ error: "Loadout not found" }, { status: 404 });
            }
            return Response.json({ ok: true, name });
          }

          // PATCH /api/facility-transfer-loadouts/:name/active - Set loadout active state
          if (url.pathname.match(/^\/api\/facility-transfer-loadouts\/[^/]+\/active$/) && req.method === "PATCH") {
            const name = decodeURIComponent(url.pathname.slice("/api/facility-transfer-loadouts/".length, -"/active".length));
            const body = await req.json() as { active: boolean };
            setLoadoutActive(name, body.active);
            return Response.json({ ok: true, name, active: body.active });
          }

          // PATCH /api/facility-transfer-loadouts/:name/force-full-delivery - Set loadout force full delivery state
          if (url.pathname.match(/^\/api\/facility-transfer-loadouts\/[^/]+\/force-full-delivery$/) && req.method === "PATCH") {
            const name = decodeURIComponent(url.pathname.slice("/api/facility-transfer-loadouts/".length, -"/force-full-delivery".length));
            const body = await req.json() as { forceFullDelivery: boolean };
            setLoadoutForceFullDelivery(name, body.forceFullDelivery);
            return Response.json({ ok: true, name, forceFullDelivery: body.forceFullDelivery });
          }

          // GET /api/facility-transfer-completions?station=X - Get completions for a station
          if (url.pathname === "/api/facility-transfer-completions" && req.method === "GET") {
            const station = url.searchParams.get("station") || "";
            const completions = getStationCompletions(station);
            return Response.json({ completions });
          }

          // DELETE /api/facility-transfer-completions/loadout/:name - Clear completions for a loadout
          if (url.pathname.startsWith("/api/facility-transfer-completions/loadout/") && req.method === "DELETE") {
            const name = decodeURIComponent(url.pathname.slice("/api/facility-transfer-completions/loadout/".length));
            clearLoadoutCompletions(name);
            return Response.json({ ok: true, cleared: name });
          }

          // DELETE /api/facility-transfer-completions - Clear all completions
          if (url.pathname === "/api/facility-transfer-completions" && req.method === "DELETE") {
            clearAllCompletions();
            return Response.json({ ok: true, cleared: "all" });
          }

          // GET /api/fuel_transport/coop-status - Inspect fuel transport co-op locks / in-transit
          if (url.pathname === "/api/fuel_transport/coop-status" && req.method === "GET") {
            return Response.json(getFleetFtSummary());
          }

          // POST /api/fuel_transport/reset-coop - Drop all fuel transport locks and
          // in-transit claims (recovery hatch for stuck "waiting on other bots" state)
          if (url.pathname === "/api/fuel_transport/reset-coop" && req.method === "POST") {
            const coordination = resetFtCoordinationTracking();
            const inTransit = resetFtInTransitData();
            flushAllFtCoordinationData();
            const giftedCount = getGiftedSummary().entryCount;
            clearAllGifted();
            return Response.json({ ok: true, coordination, inTransit, gifted: { clear: true, entryCount: giftedCount } });
          }

          // POST /api/fuel_transport/reset-gifted - Clear all fuel transport gift
          // tracking. Needed when gifted delivery counts drift (e.g. items were
          // re-gifted or the recipient already collected them) and bots skip work
          // thinking stations are already at target.
          if (url.pathname === "/api/fuel_transport/reset-gifted" && req.method === "POST") {
            const gifted = getGiftedSummary();
            clearAllGifted();
            return Response.json({ ok: true, gifted: { clear: true, ...gifted } });
          }

          // POST /api/fuel_transport/reset-gifted/:stationId - Clear gifted
          // tracking for a single station only.
          if (url.pathname.startsWith("/api/fuel_transport/reset-gifted/") && req.method === "POST") {
            const stationId = decodeURIComponent(url.pathname.slice("/api/fuel_transport/reset-gifted/".length));
            const entries = getAllGiftedItems(stationId);
            clearGiftedForStation(stationId);
            return Response.json({ ok: true, stationId, entryCount: Object.keys(entries).length });
          }

          // ── Ship Pricing Calc ──────────────────────────────────
          if (url.pathname === "/api/ship-pricing/list-ships" && req.method === "POST") {
            const body = (await req.json().catch(() => ({}))) as { bot?: string };
            if (!body.bot) {
              return Response.json({ error: "bot required" }, { status: 400 });
            }
            const botInstance = getBot(body.bot);
            if (!botInstance) {
              return Response.json({ error: `bot ${body.bot} not found` }, { status: 404 });
            }
            try {
              const result = await botInstance.exec("list_ships");
              if (result.error) {
                return Response.json({ error: result.error.message || "list_ships failed", data: result.result }, { status: 500 });
              }
              return Response.json({ ok: true, data: result.result });
            } catch (err) {
              return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
            }
          }
          if (url.pathname === "/api/ship-pricing/get-ship" && req.method === "POST") {
            const body = (await req.json().catch(() => ({}))) as { bot?: string; ship_id?: string };
            if (!body.bot) {
              return Response.json({ error: "bot required" }, { status: 400 });
            }
            const botInstance = getBot(body.bot);
            if (!botInstance) {
              return Response.json({ error: `bot ${body.bot} not found` }, { status: 404 });
            }
            try {
              const params: Record<string, unknown> = {};
              if (body.ship_id) params.ship_id = body.ship_id;
              const result = await botInstance.exec("get_ship", params);
              if (result.error) {
                return Response.json({ error: result.error.message || "get_ship failed", data: result.result }, { status: 500 });
              }
              return Response.json({ ok: true, data: result.result });
            } catch (err) {
              return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
            }
          }
          if (url.pathname === "/api/ship-pricing/list-ship-for-sale" && req.method === "POST") {
            const body = (await req.json().catch(() => ({}))) as { bot?: string; ship_id?: string; price?: number };
            if (!body.bot || !body.ship_id || !body.price) {
              return Response.json({ error: "bot, ship_id, and price required" }, { status: 400 });
            }
            const botInstance = getBot(body.bot);
            if (!botInstance) {
              return Response.json({ error: `bot ${body.bot} not found` }, { status: 404 });
            }
            try {
              const result = await botInstance.exec("list_ship_for_sale", { id: body.ship_id, price: body.price });
              if (result.error) {
                return Response.json({ error: result.error.message || "list_ship_for_sale failed", data: result.result }, { status: 500 });
              }
              const structuredContent = (result.result as Record<string, unknown> | null)?.structuredContent as Record<string, unknown> | undefined;
              const details = structuredContent?.details as Record<string, unknown> | undefined;
              const listingId = (details?.listing_id as string | undefined) || null;
              return Response.json({ ok: true, data: result.result, listingId });
            } catch (err) {
              return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
            }
          }
          if (url.pathname === "/api/ship-pricing/cancel-ship-listing" && req.method === "POST") {
            const body = (await req.json().catch(() => ({}))) as { bot?: string; listing_id?: string };
            if (!body.bot || !body.listing_id) {
              return Response.json({ error: "bot and listing_id required" }, { status: 400 });
            }
            const botInstance = getBot(body.bot);
            if (!botInstance) {
              return Response.json({ error: `bot ${body.bot} not found` }, { status: 404 });
            }
            try {
              const result = await botInstance.exec("cancel_ship_listing", { id: body.listing_id });
              if (result.error) {
                return Response.json({ error: result.error.message || "cancel_ship_listing failed", data: result.result }, { status: 500 });
              }
              return Response.json({ ok: true, data: result.result });
            } catch (err) {
              return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
            }
          }
          if (url.pathname === "/api/ship-pricing/browse-ships" && req.method === "POST") {
            const body = (await req.json().catch(() => ({}))) as { bot?: string };
            if (!body.bot) {
              return Response.json({ error: "bot required" }, { status: 400 });
            }
            const botInstance = getBot(body.bot);
            if (!botInstance) {
              return Response.json({ error: `bot ${body.bot} not found` }, { status: 404 });
            }
            try {
              const result = await botInstance.exec("browse_ships");
              if (result.error) {
                return Response.json({ error: result.error.message || "browse_ships failed", data: result.result }, { status: 500 });
              }
              return Response.json({ ok: true, data: result.result });
            } catch (err) {
              return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
            }
          }
          if (url.pathname === "/api/ship-pricing/tax-estimate" && req.method === "POST") {
            const body = (await req.json().catch(() => ({}))) as { bot?: string };
            if (!body.bot) {
              return Response.json({ error: "bot required" }, { status: 400 });
            }
            const botInstance = getBot(body.bot);
            if (!botInstance) {
              return Response.json({ error: `bot ${body.bot} not found` }, { status: 404 });
            }
            try {
              const result = await botInstance.exec("get_tax_estimate", {});
              if (result.error) {
                return Response.json({ error: result.error.message || "get_tax_estimate failed", data: result.result }, { status: 500 });
              }
              const taxData = (result.result as Record<string, unknown>) || {};
              const shipValues: Record<string, number> = {};
              const assessedByShip = taxData.assessed_property_by_ship as Array<{ ship_id: string; value: number }> | undefined;
              if (Array.isArray(assessedByShip)) {
                for (const entry of assessedByShip) {
                  if (entry && entry.ship_id) {
                    shipValues[entry.ship_id] = entry.value;
                  }
                }
              }
              return Response.json({ ok: true, ships: shipValues, assessed_property_value: taxData.assessed_property_value || 0 });
            } catch (err) {
              return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
            }
          }

          // Serve index.css

        if (url.pathname === "/index.css") {
          const cssPath = join(import.meta.dir, "index.css");
          return new Response(readFileSync(cssPath, "utf-8"), {
            headers: {
              "Content-Type": "text/css; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve dashboard variants page
        if (url.pathname === "/dashboard-variants" || url.pathname === "/variants") {
          const variantsPath = join(import.meta.dir, "dashboard-variants.html");
          return new Response(readFileSync(variantsPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // API endpoint for player data
        if (url.pathname === "/api/players" && req.method === "GET") {
          const playersPath = join(DATA_DIR, "fullPlayerInfo.json");
          if (!existsSync(playersPath)) {
            return Response.json({ players: {}, total: 0 });
          }
          try {
            const raw = readFileSync(playersPath, "utf-8");
            const data = JSON.parse(raw);
            const playerCount = Object.keys(data.players || {}).length;
            return Response.json({ ...data, total: playerCount });
          } catch {
            return Response.json({ players: {}, total: 0 });
          }
        }

        // Serve players.html for players route
        if (url.pathname === "/players.html") {
          const playersPath = join(import.meta.dir, "players.html");
          return new Response(readFileSync(playersPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve shipsforsale.html for ships for sale route
        if (url.pathname === "/shipsforsale.html") {
          const shipsforsalePath = join(import.meta.dir, "shipsforsale.html");
          return new Response(readFileSync(shipsforsalePath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve shipSim.html for ship simulator route
        if (url.pathname === "/shipSim.html") {
          const shipSimPath = join(import.meta.dir, "shipSim.html");
          return new Response(readFileSync(shipSimPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve engineeringCalc.html for engineering calculator route
        if (url.pathname === "/engineeringCalc.html") {
          const engineeringCalcPath = join(import.meta.dir, "engineeringCalc.html");
          return new Response(readFileSync(engineeringCalcPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve fa.html for Forensic Analysis route
        if (url.pathname === "/fa.html") {
          const faPath = join(import.meta.dir, "fa.html");
          return new Response(readFileSync(faPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve creatures.html for creatures route
        if (url.pathname === "/creatures.html") {
          const creaturesPath = join(import.meta.dir, "creatures.html");
          return new Response(readFileSync(creaturesPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve repeaters.html for repeaters route
        if (url.pathname === "/repeaters.html") {
          const repeatersPath = join(import.meta.dir, "repeaters.html");
          return new Response(readFileSync(repeatersPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve commandall.html for command all route
        if (url.pathname === "/commandall.html") {
          const commandallPath = join(import.meta.dir, "commandall.html");
          return new Response(readFileSync(commandallPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve chat.html for chat UI route
        if (url.pathname === "/chat.html" || url.pathname === "/chat") {
          const chatPath = join(import.meta.dir, "chat.html");
          return new Response(readFileSync(chatPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve chat.css for chat UI
        if (url.pathname === "/chat.css") {
          const chatCssPath = join(import.meta.dir, "chat.css");
          return new Response(readFileSync(chatCssPath, "utf-8"), {
            headers: {
              "Content-Type": "text/css; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve pm-alert.wav for chat private-message alert sound
        if (url.pathname === "/pm-alert.wav") {
          const pmAlertPath = join(import.meta.dir, "pm-alert.wav");
          if (existsSync(pmAlertPath)) {
            return new Response(readFileSync(pmAlertPath), {
              headers: {
                "Content-Type": "audio/wav",
                "Cache-Control": "no-store",
              },
            });
          }
          return new Response("Not found", { status: 404 });
        }

        // Serve map.html for map route
        if (url.pathname === "/map.html") {
          const mapPath = join(import.meta.dir, "map.html");
          return new Response(readFileSync(mapPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve chat.html for chat route
        if (url.pathname === "/chat.html" || url.pathname === "/chat/") {
          const chatPath = join(import.meta.dir, "chat.html");
          return new Response(readFileSync(chatPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve chat.css for chat route
        if (url.pathname === "/chat.css") {
          const chatCssPath = join(import.meta.dir, "chat.css");
          return new Response(readFileSync(chatCssPath, "utf-8"), {
            headers: {
              "Content-Type": "text/css; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve market.html for market route
        if (url.pathname === "/market.html") {
          const marketPath = join(import.meta.dir, "market.html");
          return new Response(readFileSync(marketPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve market-routine-settings.html for market routine settings route
        if (url.pathname === "/market-routine-settings.html") {
          const routinePath = join(import.meta.dir, "market-routine-settings.html");
          return new Response(readFileSync(routinePath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve station-keeping-settings.html for the Station Keeping settings route
        if (url.pathname === "/station-keeping-settings.html") {
          const skPath = join(import.meta.dir, "station-keeping-settings.html");
          return new Response(readFileSync(skPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve mine-sweeper-settings.html for the Mine Sweeper settings route
        if (url.pathname === "/mine-sweeper-settings.html") {
          const msPath = join(import.meta.dir, "mine-sweeper-settings.html");
          return new Response(readFileSync(msPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve package_hauler-settings.html for the Package Hauler settings route
        if (url.pathname === "/package_hauler-settings.html") {
          const phPath = join(import.meta.dir, "package_hauler-settings.html");
          return new Response(readFileSync(phPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve lexSeller.html for the LEx Seller (Local Exchange Seller) UI
        if (url.pathname === "/lexSeller.html") {
          const lexPath = join(import.meta.dir, "lexSeller.html");
          return new Response(readFileSync(lexPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve missions.html for missions route
        if (url.pathname === "/missions.html") {
          const missionsPath = join(import.meta.dir, "missions.html");
          return new Response(readFileSync(missionsPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve shipyard.html for shipyard route
        if (url.pathname === "/shipyard.html") {
          const shipyardPath = join(import.meta.dir, "shipyard.html");
          return new Response(readFileSync(shipyardPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve stats.html for stats route
        if (url.pathname === "/stats.html") {
          const statsPath = join(import.meta.dir, "stats.html");
          return new Response(readFileSync(statsPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve achievements.html for achievements route
        if (url.pathname === "/achievements.html") {
          const achievementsPath = join(import.meta.dir, "achievements.html");
          return new Response(readFileSync(achievementsPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve shipComparison.html for ship comparison route
        if (url.pathname === "/shipComparison.html") {
          const shipComparisonPath = join(import.meta.dir, "shipComparison.html");
          return new Response(readFileSync(shipComparisonPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve battle-sim.html for battle simulator
        if (url.pathname === "/battle-sim.html") {
          const battleSimPath = join(import.meta.dir, "battle-sim.html");
          return new Response(readFileSync(battleSimPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve battle-sim.js
        if (url.pathname === "/battle-sim.js") {
          const battleSimJsPath = join(import.meta.dir, "battle-sim.js");
          return new Response(readFileSync(battleSimJsPath, "utf-8"), {
            headers: {
              "Content-Type": "application/javascript; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve battle-sim.css
        if (url.pathname === "/battle-sim.css") {
          const battleSimCssPath = join(import.meta.dir, "battle-sim.css");
          return new Response(readFileSync(battleSimCssPath, "utf-8"), {
            headers: {
              "Content-Type": "text/css; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve shipsforsale.html for shipyard iframe
        if (url.pathname === "/shipsforsale.html") {
          const shipsForSalePath = join(import.meta.dir, "shipsforsale.html");
          return new Response(readFileSync(shipsForSalePath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve market.html for market iframe
        if (url.pathname === "/market.html") {
          const marketPath = join(import.meta.dir, "market.html");
          return new Response(readFileSync(marketPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve station.html for station iframe
        if (url.pathname === "/station.html") {
          const stationPath = join(import.meta.dir, "station.html");
          return new Response(readFileSync(stationPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve diplomacy.html for the standalone Diplomacy Chancellery page
        if (url.pathname === "/diplomacy.html") {
          const diplomacyPath = join(import.meta.dir, "diplomacy.html");
          return new Response(readFileSync(diplomacyPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve creatures.html for creatures iframe
        if (url.pathname === "/creatures.html") {
          const creaturesPath = join(import.meta.dir, "creatures.html");
          return new Response(readFileSync(creaturesPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve repeaters.html for repeaters iframe
        if (url.pathname === "/repeaters.html") {
          const repeatersPath = join(import.meta.dir, "repeaters.html");
          return new Response(readFileSync(repeatersPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve shippricingcalc.html for ship pricing calc iframe
        if (url.pathname === "/shippricingcalc.html") {
          const spcPath = join(import.meta.dir, "shippricingcalc.html");
          return new Response(readFileSync(spcPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve chat.html for chat iframe
        if (url.pathname === "/chat.html") {
          const chatPath = join(import.meta.dir, "chat.html");
          return new Response(readFileSync(chatPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve fa.html for fa iframe
        if (url.pathname === "/fa.html") {
          const faPath = join(import.meta.dir, "fa.html");
          return new Response(readFileSync(faPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve commandall.html for commandall iframe
        if (url.pathname === "/commandall.html") {
          const commandallPath = join(import.meta.dir, "commandall.html");
          return new Response(readFileSync(commandallPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve players.html for players iframe
        if (url.pathname === "/players.html") {
          const playersPath = join(import.meta.dir, "players.html");
          return new Response(readFileSync(playersPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve engineeringCalc.html for engineering calc iframe
        if (url.pathname === "/engineeringCalc.html") {
          const engineeringCalcPath = join(import.meta.dir, "engineeringCalc.html");
          return new Response(readFileSync(engineeringCalcPath, "utf-8"), {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          });
        }

        // Serve index.html for all other routes (read fresh for dev, no cache)
        return new Response(readFileSync(indexPath, "utf-8"), {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      },

      websocket: {
        // NOTE: perMessageDeflate is intentionally NOT enabled. It compresses
        // every broadcast (status pushes every >=250ms, every botLog line) as
        // well as the multi-MB connect dumps, per socket, for a saving that is
        // small on the frequent messages and that turned every reconnect into
        // a fresh ~13MB compression job. The large payloads are instead gated
        // by tab (mapData) and spaced (catalog) below.
        open: (ws: ServerWebSocket<WSData>) => {
          console.log(`WebSocket connection opened (id: ${ws.data.id})`);
          this.clients.add(ws);

          // Defer sending init to avoid blocking the event loop
          setImmediate(() => {
            try {
              // Build known systems list for settings dropdowns
              const knownSystems = this.getKnownSystemsList();
              const knownOres = mapStore.getAllKnownOres();

              // Serialize per-bot logs as { username: lines[] }
              const botLogsObj: Record<string, string[]> = {};
              for (const [name, lines] of this.botLogs) {
                botLogsObj[name] = lines;
              }

              // Send basic init data first (small)
              const initPayload = {
                type: "init",
                bots: this.latestStatuses,
                routines: this.routines,
                settings: this.settings,
                knownSystems,
                knownOres,
                mobileCapitol: this.getMobileCapitolLocation(),
                logs: {
                  activity: this.activityLog,
                  broadcast: this.broadcastLog,
                  system: this.systemLog,
                  faction: this.factionLog,
                },
                botLogs: botLogsObj,
                flockSettings: loadFlockSettings(),
                lastUsedRoutines: getAllLastUsedRoutines(),
              };
              const initJson = JSON.stringify(initPayload);
              this.trackWsBytesRaw(initJson, "init");
              ws.send(initJson);

              // Send large data separately to avoid blocking with JSON serialization.
              // These payloads are cached (built once, reused for every connection)
              // so reconnect storms / multiple tabs don't re-serialize ~1.1MB each time.
              //
              // mapData (~7MB) is NO LONGER dumped here unconditionally: it is
              // sent only when this socket's tabState says the map/settings
              // tab is showing (see the tabState handler below). Dumping it on
              // every connect — including every watchdog reconnect from a
              // dashboard-only tab, and every reconnect-storm retry — was
              // multi-MB of pointless work per attempt.
              setImmediate(() => {
                try {
                  const statsJson = this.getStatsMessage();
                  console.log(`Sending statsDaily, size: ${statsJson.length} chars`);
                  this.trackWsBytesRaw(statsJson, "statsDaily");
                  ws.send(statsJson);
                } catch (err) {
                  console.warn('Failed to send large data:', err);
                }
              });
              // Catalog (~4MB) is needed by shared UI helpers on every tab, so
              // it still goes out on connect — but spaced at least
              // CATALOG_DUMP_MIN_GAP_MS apart globally, so a reconnect storm
              // (1s-cadence retries from a struggling browser) cannot turn
              // into N back-to-back 4MB dumps in the same second.
              this.scheduleCatalogDump(ws);
            } catch (err) {
              console.warn('Failed to send init message:', err);
              this.clients.delete(ws);
            }
          });
        },

        message: async (ws: ServerWebSocket<WSData>, msg: string | Buffer) => {
          let seq: unknown;
          let isExec = false;
          try {
            const raw = JSON.parse(typeof msg === "string" ? msg : msg.toString());
            // Heartbeat: the client pings to prove the socket is alive (and to
            // keep it from being reaped); reply with a pong so the client's
            // data watchdog sees activity.
            if (raw && raw.type === "ping") {
              const pong = JSON.stringify({ type: "pong" });
              this.trackWsBytesRaw(pong, "pong");
              try { ws.send(pong); } catch {}
              return;
            }
            if (raw && raw.type === "tabState") {
              if (raw.map || raw.settings) {
                this.mapSubscribers.add(ws);
                ws.data.wantsMap = true;
                // First time this socket asks for the map (initial tabState on
                // open, or switching to the map/settings tab): send the
                // one-time full dump now instead of at connect time.
                if (!ws.data.sentMapDump) {
                  ws.data.sentMapDump = true;
                  this.sendMapDump(ws);
                }
              } else {
                this.mapSubscribers.delete(ws);
                ws.data.wantsMap = false;
              }
              return;
            }
            seq = raw._seq;
            isExec = raw.type === "exec";
            const data = raw as WebAction;



            if (this.onAction) {
              const result = await this.onAction(data);
              const resType = isExec ? "execResult" : "actionResult";
              const responseData = { type: resType, action: data.type, _seq: seq, bot: data.bot, command: data.command, params: data.params, ...result };
              const responseJson = JSON.stringify(responseData);
              this.trackWsBytesRaw(responseJson, resType);
              ws.send(responseJson);
            }
          } catch (err) {
            const rawData = JSON.parse(typeof msg === "string" ? msg : msg.toString());
            const errorResponse = {
              type: isExec ? "execResult" : "actionResult",
              _seq: seq,
              bot: rawData.bot,
              command: rawData.command,
              params: rawData.params,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            };
            const errorJson = JSON.stringify(errorResponse);
            this.trackWsBytesRaw(errorJson, errorResponse.type);
            ws.send(errorJson);
          }
        },

        close: (ws: ServerWebSocket<WSData>) => {
          this.clients.delete(ws);
          this.mapSubscribers.delete(ws);
          const catalogTimer = this.catalogDumpTimers.get(ws);
          if (catalogTimer) {
            clearTimeout(catalogTimer);
            this.catalogDumpTimers.delete(ws);
          }
        },
      },
    });

    // Periodically reload settings from disk to catch external writes (e.g., from bot routines)
    setInterval(() => {
      this.reloadSettingsFromDisk();
    }, 10000); // Check every 10 seconds

    // Event-loop lag watchdog: the bots and this dashboard share one event
    // loop, so any multi-second stall here is also a fleet-wide stall (bot
    // sockets time out and must re-login). Log stalls with context so the
    // next lockup leaves evidence in the console instead of silence.
    {
      let lastTick = Date.now();
      const lagTimer = setInterval(() => {
        const now = Date.now();
        const lag = now - lastTick - 1000;
        lastTick = now;
        if (lag > 2000) {
          const mem = process.memoryUsage();
          console.warn(
            `[LagWatch] event loop stalled ${lag}ms (clients=${this.clients.size}, rss=${(mem.rss / 1048576).toFixed(0)}MB heap=${(mem.heapUsed / 1048576).toFixed(0)}MB)`,
          );
        }
      }, 1000);
      (lagTimer as unknown as { unref?: () => void }).unref?.();
    }

    const lanIp = getLocalIp() || "localhost";
    console.log(`Dashboard: http://localhost:${this.port}`);
    console.log(`Dashboard (LAN): http://${lanIp}:${this.port}`);
  }

  stop(): void {
    this.server?.stop();
  }

  // ── Interface matching TUI ─────────────────────────────────

  updateBotStatus(bots: BotStatus[]): void {
    // Merge live statuses with any rehydrated (offline) bots that haven't
    // produced a live status yet, so the dashboard list stays stable across
    // restarts instead of being wiped while the fleet is still reconnecting.
    const liveByUser = new Map(bots.map((b) => [b.username, b]));
    const merged: BotStatus[] = bots.slice();
    for (const [name, offlineStatus] of [...this.seededOffline]) {
      if (liveByUser.has(name)) {
        // This bot has now (re)connected — drop its offline placeholder.
        this.seededOffline.delete(name);
        continue;
      }
      merged.push(offlineStatus);
    }
    this.latestStatuses = merged;
    // Persist a snapshot (live only) so a future restart rehydrates from real
    // last-known data rather than stale ghosts.
    scheduleActiveBotsSave(bots);
    this.broadcast({ type: "status", bots: merged });
  }

  /** Flush pending activeBots snapshot to disk immediately (call on shutdown). */
  flushActiveBots(): void {
    flushActiveBotsSave();
  }

  /** Drop a rehydrated offline placeholder (e.g. when its bot is removed). */
  clearSeededOffline(username: string): void {
    if (this.seededOffline.delete(username)) {
      this.latestStatuses = this.latestStatuses.filter((b) => b.username !== username);
      this.broadcast({ type: "status", bots: this.latestStatuses });
    }
  }

  logActivity(line: string): void {
    this.pushLog(this.activityLog, line);
    this.scheduleMainLogSave();
    this.broadcast({ type: "log", panel: "activity", line });
  }

  logBroadcast(line: string): void {
    this.pushLog(this.broadcastLog, line);
    this.scheduleMainLogSave();
    this.broadcast({ type: "log", panel: "broadcast", line });
  }

  logSystem(line: string): void {
    this.pushLog(this.systemLog, line);
    this.scheduleMainLogSave();
    this.broadcast({ type: "log", panel: "system", line });
  }

  logFaction(line: string): void {
    this.pushLog(this.factionLog, line);
    this.scheduleMainLogSave();
    this.broadcast({ type: "factionLog", line });
  }

  logBot(username: string, line: string): void {
    if (!this.botLogs.has(username)) {
      this.botLogs.set(username, []);
    }
    const buf = this.botLogs.get(username)!;
    this.pushLog(buf, line);
    this.broadcast({ type: "botLog", username, line });
  }

  // ── Cached, pre-serialized large payloads ──────────────────
  // Built once and reused for every connection; invalidated when the
  // underlying data changes. Avoids re-stringifying ~1.1MB maps per connect.

  private getMapDataMessage(): string {
    if (this.mapDataCache === null) {
      this.mapDataCache = JSON.stringify({ type: "mapData", data: mapStore.getAllSystems() });
    }
    return this.mapDataCache;
  }

  private getCatalogMessage(): string {
    if (this.catalogCache === null) {
      this.catalogCache = JSON.stringify({ type: "catalog", data: catalogStore.getAll() });
    }
    return this.catalogCache;
  }

  private getStatsMessage(): string {
    if (this.statsCache === null) {
      this.statsCache = JSON.stringify({ type: "statsDaily", data: this.statsData.daily });
    }
    return this.statsCache;
  }

  private mapUpdateTimer: ReturnType<typeof setTimeout> | null = null;
  private mapSubscribers = new Set<ServerWebSocket<WSData>>();

  /** Last time a catalog dump was sent to any socket (storm spacing). */
  private lastCatalogDumpAt = 0;
  /** Pending deferred catalog dumps per socket (storm spacing). */
  private catalogDumpTimers = new Map<ServerWebSocket<WSData>, ReturnType<typeof setTimeout>>();

  /** Send the one-time full mapData dump to a socket that asked for it via
   *  tabState (map/settings tab). No-op for sockets that never asked. */
  private sendMapDump(ws: ServerWebSocket<WSData>): void {
    try {
      const mapJson = this.getMapDataMessage();
      console.log(`Sending mapData, size: ${mapJson.length} chars`);
      this.trackWsBytesRaw(mapJson, "mapData");
      ws.send(mapJson);
    } catch (err) {
      console.warn('Failed to send mapData:', err);
    }
  }

  /** Send the catalog dump to a freshly connected socket, spaced at least
   *  CATALOG_DUMP_MIN_GAP_MS after the previous dump globally so reconnect
   *  storms cannot emit back-to-back multi-MB dumps. */
  private scheduleCatalogDump(ws: ServerWebSocket<WSData>): void {
    const CATALOG_DUMP_MIN_GAP_MS = 1000;
    const send = () => {
      this.catalogDumpTimers.delete(ws);
      if (!this.clients.has(ws)) return; // socket went away while deferred
      this.lastCatalogDumpAt = Date.now();
      try {
        const catalogJson = this.getCatalogMessage();
        console.log(`Sending catalog, size: ${catalogJson.length} chars`);
        this.trackWsBytesRaw(catalogJson, "catalog");
        ws.send(catalogJson);
      } catch (err) {
        console.warn('Failed to send catalog:', err);
      }
    };
    const wait = Math.max(0, this.lastCatalogDumpAt + CATALOG_DUMP_MIN_GAP_MS - Date.now());
    if (wait === 0) {
      send();
    } else {
      if (this.catalogDumpTimers.has(ws)) return;
      const timer = setTimeout(send, wait);
      (timer as unknown as { unref?: () => void }).unref?.();
      this.catalogDumpTimers.set(ws, timer);
    }
  }

  /**
   * Send a message to one socket with backpressure awareness.
   *
   * Returns "sent" (queued), "skipped" (socket is backed up — message
   * dropped for this socket only; status/log traffic is superseded by the
   * next push, so dropping is safe and vastly better than queueing), or
   * "dead" (send threw — caller should forget the socket).
   *
   * Bun caps a socket's queued data at ~18MB and silently drops beyond
   * that, but only after the bytes (and, with compression, the CPU) were
   * spent. A frozen/slow browser tab that stops reading therefore used to
   * accumulate up to the cap on EVERY socket while the server kept paying
   * to stringify/compress/queue into it forever. Skipping at 4MB keeps a
   * stuck tab from consuming server CPU/memory, and frees the loop for the
   * bots sharing this process.
   */
  private trySendWs(ws: ServerWebSocket<WSData>, msg: string): "sent" | "skipped" | "dead" {
    try {
      const buffered = (ws as unknown as { getBufferedAmount?: () => number }).getBufferedAmount?.();
      if (typeof buffered === "number" && buffered > 4 * 1024 * 1024) return "skipped";
      ws.send(msg);
      return "sent";
    } catch {
      return "dead";
    }
  }

  updateMapData(): void {
    this.mapDataCache = null;
    if (this.mapSubscribers.size === 0) return;
    if (this.mapUpdateTimer) return;
    this.mapUpdateTimer = setTimeout(() => {
      this.mapUpdateTimer = null;
      if (this.mapSubscribers.size === 0) return;
      const msg = JSON.stringify({
        type: "mapUpdate",
        mapData: mapStore.getAllSystems(),
        knownOres: mapStore.getAllKnownOres(),
      });
      this.trackWsBytesRaw(msg, "mapUpdate");
      const dead: ServerWebSocket<WSData>[] = [];
      for (const ws of this.mapSubscribers) {
        // "skipped" (backed-up socket) is not death — leave it subscribed;
        // the next debounced update will try again once it drains.
        if (this.trySendWs(ws, msg) === "dead") dead.push(ws);
      }
      for (const ws of dead) { this.mapSubscribers.delete(ws); this.clients.delete(ws); }
    }, 5000);
    (this.mapUpdateTimer as unknown as { unref?: () => void }).unref?.();
  }

  // ── Stats flushing ──────────────────────────────────────────

  flushBotStats(bots: BotStatus[]): void {
    const today = todayStr();
    let changed = false;

    for (const bot of bots) {
      if (!bot.stats) continue;
      const name = bot.username;

      const current: DayStats = {
        mined: bot.stats.totalMined,
        crafted: bot.stats.totalCrafted,
        trades: bot.stats.totalTrades,
        profit: bot.stats.totalProfit,
        systems: bot.stats.totalSystems,
      };

      // Get last seen snapshot (default zeros)
      const last = this.statsData.lastSeen[name] || { mined: 0, crafted: 0, trades: 0, profit: 0, systems: 0 };

      // If bot restarted (stats went back to zero/lower), reset lastSeen
      const botRestarted =
        current.mined < last.mined ||
        current.crafted < last.crafted ||
        current.trades < last.trades ||
        current.profit < last.profit ||
        current.systems < last.systems;

      const base = botRestarted ? { mined: 0, crafted: 0, trades: 0, profit: 0, systems: 0 } : last;

      // Compute deltas
      const dm = current.mined - base.mined;
      const dc = current.crafted - base.crafted;
      const dt = current.trades - base.trades;
      const dp = current.profit - base.profit;
      const ds = current.systems - base.systems;

      // Always update lastSeen so restart detection works next cycle
      this.statsData.lastSeen[name] = { ...current };

      if (dm === 0 && dc === 0 && dt === 0 && dp === 0 && ds === 0) continue;

      // Accumulate into daily
      if (!this.statsData.daily[name]) this.statsData.daily[name] = {};
      const day = this.statsData.daily[name][today] || { mined: 0, crafted: 0, trades: 0, profit: 0, systems: 0 };
      day.mined += dm;
      day.crafted += dc;
      day.trades += dt;
      day.profit += dp;
      day.systems += ds;
      this.statsData.daily[name][today] = day;
      changed = true;
    }

    if (changed) {
      pruneOldDates(this.statsData.daily);
      saveStats(this.statsData);
      this.statsCache = null;
      this.broadcast({ type: "statsUpdate", statsDaily: this.statsData.daily });
    }
  }

  getStatsData(): Record<string, Record<string, DayStats>> {
    return this.statsData.daily;
  }

  // ── Internal helpers ───────────────────────────────────────

  private getKnownSystemsList(): Array<{ id: string; name: string }> {
    const ids = mapStore.getKnownSystems();
    return ids.map(id => {
      const sys = mapStore.getSystem(id);
      return { id, name: sys?.name || id };
    });
  }

  private getMobileCapitolLocation(): { systemId: string; systemName: string; poiId: string; discoveredAt: string } | null {
    return mapStore.getMobileCapitolLocation();
  }

  private pushLog(buffer: string[], line: string): void {
    buffer.push(line);
    if (buffer.length > MAX_LOG_BUFFER) {
      buffer.shift();
    }
  }

  private broadcast(data: unknown): void {
    perf.timeSync("server.broadcast", () => {
      // Stringify once: trackWsBytes used to re-serialize the same payload just
      // to measure it, doubling the cost of every dashboard broadcast.
      const msg = JSON.stringify(data);
      const type = (data as Record<string, unknown>)?.type;
      this.trackWsBytesRaw(msg, typeof type === "string" && type ? type : "unknown");
      const dead: ServerWebSocket<WSData>[] = [];
      for (const ws of this.clients) {
        // Backpressure-aware: a stuck tab is skipped (not queued into) —
        // see trySendWs. Only a throwing send means the socket is dead.
        if (this.trySendWs(ws, msg) === "dead") dead.push(ws);
      }
      for (const ws of dead) this.clients.delete(ws);
    });
  }

  sendEmpireAlert(sender: string, content: string, botUsername: string): void {
    this.broadcast({ type: "empireAlert", sender, content, botUsername });
  }

  /** Broadcast an arbitrary structured event to all connected dashboard clients. */
  broadcastJson(data: unknown): void {
    this.broadcast(data);
  }

  broadcastSkillsUpdate(bot: string, skills: Record<string, { level: number; xp: number; nextLevelXp: number }>): void {
    this.broadcast({ type: "skillsUpdate", bot, skills });
  }

  broadcastDiskSpaceAlert(state: DiskSpaceState): void {
    this.broadcast({
      type: "diskSpaceAlert",
      freeBytes: state.freeBytes,
      totalBytes: state.totalBytes,
      isLow: state.isLow,
      thresholdBytes: state.thresholdBytes,
      formattedFree: formatBytes(state.freeBytes),
      formattedThreshold: formatBytes(state.thresholdBytes),
      lastCheck: state.lastCheck,
    });
  }
}
