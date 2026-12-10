import type { Routine, RoutineContext } from "../bot.js";
import { mapStore, type StoredSystem } from "../mapstore.js";
import { extractShipModules, moduleHaystack } from "../shipmodules.js";
import { getEffectiveSystemBlacklist } from "../web/server.js";
import { botChatChannel, type BotChatMessage, type BotChatChannel } from "../bot_chat_channel.js";
import type { FaintSignature } from "../wildlivestore.js";
import { safeWriteFileSync } from "../diskSpaceGuard.js";
import {
  type SystemPOI,
  type Connection,
  isMinablePoi,
  isScenicPoi,
  isStationPoi,
  findStation,
  getSystemInfo,
  collectFromStorage,
  ensureDocked,
  ensureUndocked,
  tryRefuel,
  repairShip,
  ensureFueled,
  depositCargoAtHome,
  navigateToSystem,
  fetchSecurityLevel,
  scavengeWrecks,
  detectAndRecoverFromDeath,
  readSettings,
  writeSettings,
  getGlobalHomeBase,
  isPirateSystem,
  checkCustomsInspection,
  checkAndFleeFromPirates,
  fleeFromBattle,
  checkAndFleeFromBattle,
  checkBattleAfterCommand,
  getBattleStatus,
  type BattleState,
  getItemSize,
  getCargoFuelCells,
  parseNearbyForMirages,
  checkAndFleeFromMirages,
  parseMiragesFromBattleParticipants,
  checkAndFleeFromBattleMirages,
} from "./common.js";
import {
  calculateBearingToTarget,
  findNearestMainNetworkSystem,
  executePathfinderJumpToBearing,
  navigateFrontierToMainNetwork,
  formatBearing,
  PATHFINDER_SPEED,
} from "../pathfinder.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { marketDetailsStore, type MarketItemObservation } from "../marketdetailsstore.js";
import { explorerHistoryStore } from "../explorerhistorystore.js";
import { explorerAssignmentStore } from "../explorerassignmentstore.js";
import { explorerFixedPathStore, type ExplorerFixedPath, type FixedPathRouteEntry } from "../explorerFixedPathStore.js";
import {
  updateShipListings,
} from "../shipsforsale.js";

/** Minimum fuel % before heading back to refuel. */
const FUEL_SAFETY_PCT = 40;

// ── Market Details Storage ──────────────────────────────────

const DATA_DIR = join(process.cwd(), "data");
const RAW_MISSIONS_FILE = join(DATA_DIR, "rawMissions.json");

interface RawMissionRecord {
  missionId: string;
  data: Record<string, unknown>; // Full raw mission data
  stations: Array<{
    systemId: string;
    stationPoiId: string;
    stationName: string;
    lastSeen: string;
  }>;
  firstSeen: string;
  lastSeen: string;
}

interface RawMissionsData {
  lastSaved: string;
  missions: Record<string, RawMissionRecord>; // key: mission_id
}

function loadRawMissions(): RawMissionsData {
  if (!existsSync(DATA_DIR)) {
    mkdirSync(DATA_DIR, { recursive: true });
  }
  if (existsSync(RAW_MISSIONS_FILE)) {
    try {
      const raw = readFileSync(RAW_MISSIONS_FILE, "utf-8");
      return JSON.parse(raw) as RawMissionsData;
    } catch {
      // Corrupt file — start fresh
    }
  }
  return { lastSaved: now(), missions: {} };
}

function saveRawMissions(data: RawMissionsData): void {
  if (!existsSync(DATA_DIR)) {
    mkdirSync(DATA_DIR, { recursive: true });
  }
  data.lastSaved = now();
  const payload = JSON.stringify(data, null, 2) + "\n";
  safeWriteFileSync(RAW_MISSIONS_FILE, payload, Buffer.byteLength(payload, "utf-8"));
}

function now(): string {
  return new Date().toISOString();
}
/** Default minimum fuel % required before attempting a system jump. */
const DEFAULT_JUMP_FUEL_PCT = 50;

/** Format an ISO timestamp as a relative "time ago" string. */
function timeAgoFromIso(isoStr: string | null): string {
  if (!isoStr) return "unknown";
  const diff = Date.now() - new Date(isoStr).getTime();
  if (diff < 0) return "just now";
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

// ── Mission helpers ───────────────────────────────────────────

const EXPLORER_MISSION_KEYWORDS = [
  "explore", "survey", "scan", "chart", "discover", "map", "navigate",
  "visit", "investigate", "reconnaissance", "recon", "scout", "patrol",
  "deliver", "supply", "collect",
];

/** Accept available exploration missions at the current station. Respects 5-mission cap. */
async function checkAndAcceptMissions(ctx: RoutineContext): Promise<void> {
  const { bot } = ctx;
  if (!bot.docked) return;

  const activeResp = await bot.exec("get_active_missions");
  let activeCount = 0;
  if (activeResp.result && typeof activeResp.result === "object") {
    const r = activeResp.result as Record<string, unknown>;
    const list = Array.isArray(r) ? r : Array.isArray(r.missions) ? r.missions : [];
    activeCount = (list as unknown[]).length;
  }
  if (activeCount >= 5) return;

  const availResp = await bot.exec("get_missions");
  if (!availResp.result || typeof availResp.result !== "object") return;
  const r = availResp.result as Record<string, unknown>;
  const available = (
    Array.isArray(r) ? r :
    Array.isArray(r.missions) ? r.missions : []
  ) as Array<Record<string, unknown>>;

  for (const mission of available) {
    if (activeCount >= 5) break;
    const missionId = (mission.id as string) || (mission.mission_id as string) || "";
    if (!missionId) continue;
    const name = ((mission.name as string) || "").toLowerCase();
    const desc = ((mission.description as string) || "").toLowerCase();
    const type = ((mission.type as string) || "").toLowerCase();
    const isExplorerMission = EXPLORER_MISSION_KEYWORDS.some(kw =>
      name.includes(kw) || desc.includes(kw) || type.includes(kw)
    );
    if (!isExplorerMission) continue;
    const acceptResp = await bot.exec("accept_mission", { mission_id: missionId });
    if (!acceptResp.error) {
      activeCount++;
      ctx.log("info", `Mission accepted: ${(mission.name as string) || missionId} (${activeCount}/5 active)`);
    }
  }
}

/** Complete any active missions while docked. */
async function completeActiveMissions(ctx: RoutineContext): Promise<void> {
  const { bot } = ctx;
  if (!bot.docked) return;

  const activeResp = await bot.exec("get_active_missions");
  if (!activeResp.result || typeof activeResp.result !== "object") return;
  const r = activeResp.result as Record<string, unknown>;
  const missions = (
    Array.isArray(r) ? r :
    Array.isArray(r.missions) ? r.missions : []
  ) as Array<Record<string, unknown>>;

  for (const mission of missions) {
    const missionId = (mission.id as string) || (mission.mission_id as string) || "";
    if (!missionId) continue;
    const completeResp = await bot.exec("complete_mission", { mission_id: missionId });
    if (!completeResp.error) {
      const reward = (mission.reward as number) || (mission.reward_credits as number) || 0;
      ctx.log("trade", `Mission complete: ${(mission.name as string) || missionId}${reward > 0 ? ` (+${reward} credits)` : ""}`);
      await bot.refreshLocation();
    }
  }
}

/** Minutes before a station's market/orders/missions data is considered stale. */
const STATION_REFRESH_MINS = 30;
/** Minutes before a resource POI should be re-sampled. */
const RESOURCE_REFRESH_MINS = 120;

// ── Per-bot settings ─────────────────────────────────────────

export type ExplorerMode = "explore" | "trade_update" | "deep_core_scan" | "visit_all" | "achievement" | "fixed_route" | "frontier_exploration" | "frontier_survey" | "frontier_update";

function getExplorerSettings(username?: string): {
  mode: ExplorerMode;
  acceptMissions: boolean;
  focusAreaSystem: string | null;
  maxJumps: number;
  refuelThreshold: number;
  surveyMode: "quick" | "thorough";
  scanPois: boolean;
  directToUnknown: boolean;
  groupUnknowns: boolean;
  scavengeEnabled: boolean;
  loadFuelCellsAtHome: boolean;
  returnToHomeOnFuelCellDepletion: boolean;
  autoCloak: boolean;
  ignoreBlacklistWhenCloaked: boolean;
  ignorePirateFleeWhenCloaked: boolean;
  coordinateExplorers: boolean;
  explorerSystemTimeout: number;
  frontierMaxDepth: number;
  frontierFuelThreshold: number;
  frontierAutoReturn: boolean;
  frontierThoroughScan: boolean;
  frontierUpdateOrigin: string;
  frontierUpdateEntry: string;
  frontierUpdateMaxSystems: number;
  frontierUpdateMaxPathfinderJumps: number;
  frontierUpdateStaleMinutes: number;
} {
  const all = readSettings();
  const botOverrides = username ? (all[username] || {}) : {};
  const mode = (botOverrides.explorerMode as string) || "explore";
  const e = all.explorer || {};

  // acceptMissions: per-bot > global explorer > default true
  const acceptMissions = botOverrides.acceptMissions !== undefined
    ? Boolean(botOverrides.acceptMissions)
    : e.acceptMissions !== undefined
      ? Boolean(e.acceptMissions)
      : true;

  // Focus area settings: per-bot only (no global defaults)
  const focusAreaSystem = (botOverrides.focusAreaSystem as string) || null;
  const maxJumps = (botOverrides.maxJumps as number) || 5;

  // Refuel threshold: per-bot > global explorer > default 50%
  const refuelThreshold = (botOverrides.refuelThreshold as number) ?? e.refuelThreshold ?? DEFAULT_JUMP_FUEL_PCT;

  // Survey mode: per-bot > global explorer > default "thorough"
  const surveyMode = (botOverrides.surveyMode as "quick" | "thorough") ?? e.surveyMode ?? "thorough";

  // Scan POIs: per-bot > global explorer > default true
  const scanPois = botOverrides.scanPois !== undefined
    ? Boolean(botOverrides.scanPois)
    : e.scanPois !== undefined
      ? Boolean(e.scanPois)
      : true;

  // Direct to unknown: per-bot > global explorer > default false
  const directToUnknown = botOverrides.directToUnknown !== undefined
    ? Boolean(botOverrides.directToUnknown)
    : e.directToUnknown !== undefined
      ? Boolean(e.directToUnknown)
      : false;

  // Group unknowns: per-bot > global explorer > default true
  const groupUnknowns = botOverrides.groupUnknowns !== undefined
    ? Boolean(botOverrides.groupUnknowns)
    : e.groupUnknowns !== undefined
      ? Boolean(e.groupUnknowns)
      : true;

  // Scavenge: per-bot > global explorer > default false (unsafe near pirates)
  const scavengeEnabled = botOverrides.scavengeEnabled !== undefined
    ? Boolean(botOverrides.scavengeEnabled)
    : e.scavengeEnabled !== undefined
      ? Boolean(e.scavengeEnabled)
      : false;

  // Load fuel cells at home: per-bot > global explorer > default true
  const loadFuelCellsAtHome = botOverrides.loadFuelCellsAtHome !== undefined
    ? Boolean(botOverrides.loadFuelCellsAtHome)
    : e.loadFuelCellsAtHome !== undefined
      ? Boolean(e.loadFuelCellsAtHome)
      : true;

  // Return to home on fuel cell depletion: per-bot > global explorer > default false
  const returnToHomeOnFuelCellDepletion = botOverrides.returnToHomeOnFuelCellDepletion !== undefined
    ? Boolean(botOverrides.returnToHomeOnFuelCellDepletion)
    : e.returnToHomeOnFuelCellDepletion !== undefined
      ? Boolean(e.returnToHomeOnFuelCellDepletion)
      : false;

  // Auto cloak: per-bot > global explorer > default false
  const autoCloak = botOverrides.autoCloak !== undefined
    ? Boolean(botOverrides.autoCloak)
    : e.autoCloak !== undefined
      ? Boolean(e.autoCloak)
      : false;

  // Ignore blacklist when cloaked: per-bot > global explorer > default true (safe when cloaked)
  const ignoreBlacklistWhenCloaked = botOverrides.ignoreBlacklistWhenCloaked !== undefined
    ? Boolean(botOverrides.ignoreBlacklistWhenCloaked)
    : e.ignoreBlacklistWhenCloaked !== undefined
      ? Boolean(e.ignoreBlacklistWhenCloaked)
      : true;

  // Ignore pirate flee when cloaked: per-bot > global explorer > default true (safe when cloaked)
  const ignorePirateFleeWhenCloaked = botOverrides.ignorePirateFleeWhenCloaked !== undefined
    ? Boolean(botOverrides.ignorePirateFleeWhenCloaked)
    : e.ignorePirateFleeWhenCloaked !== undefined
      ? Boolean(e.ignorePirateFleeWhenCloaked)
      : true;

  // Coordinate with other explorers (avoid their targets): per-bot > global explorer > default true
  const coordinateExplorers = botOverrides.coordinateExplorers !== undefined
    ? Boolean(botOverrides.coordinateExplorers)
    : e.coordinateExplorers !== undefined
      ? Boolean(e.coordinateExplorers)
      : true;

  // System exploration timeout (minutes): global explorer only, default 60
  const explorerSystemTimeout = Number(e.explorerSystemTimeout) || 60;

  // Frontier exploration settings
  const frontierMaxDepth = (botOverrides.frontierMaxDepth as number) ?? e.frontierMaxDepth ?? 10;
  const frontierFuelThreshold = (botOverrides.frontierFuelThreshold as number) ?? e.frontierFuelThreshold ?? 30;
  const frontierAutoReturn = botOverrides.frontierAutoReturn !== undefined
    ? Boolean(botOverrides.frontierAutoReturn)
    : e.frontierAutoReturn !== undefined
      ? Boolean(e.frontierAutoReturn)
      : true;
  const frontierThoroughScan = botOverrides.frontierThoroughScan !== undefined
    ? Boolean(botOverrides.frontierThoroughScan)
    : e.frontierThoroughScan !== undefined
      ? Boolean(e.frontierThoroughScan)
      : true;

  // Frontier Update mode (pathfinder route through every frontier system)
  const frontierUpdateOrigin = (botOverrides.frontierUpdateOrigin as string) || (e.frontierUpdateOrigin as string) || "tiaki";
  const frontierUpdateEntry = (botOverrides.frontierUpdateEntry as string) || (e.frontierUpdateEntry as string) || "mile_mark";
  const frontierUpdateMaxSystems = Number(botOverrides.frontierUpdateMaxSystems ?? e.frontierUpdateMaxSystems) || 600;
  const frontierUpdateMaxPathfinderJumps = Number(botOverrides.frontierUpdateMaxPathfinderJumps ?? e.frontierUpdateMaxPathfinderJumps) || 300;
  const frontierUpdateStaleMinutes = Number(botOverrides.frontierUpdateStaleMinutes ?? e.frontierUpdateStaleMinutes) || 24 * 60;

  return {
    mode: (mode === "trade_update" ? "trade_update" : mode === "deep_core_scan" ? "deep_core_scan" : mode === "visit_all" ? "visit_all" : mode === "achievement" ? "achievement" : mode === "fixed_route" ? "fixed_route" : mode === "frontier_exploration" ? "frontier_exploration" : mode === "frontier_survey" ? "frontier_survey" : mode === "frontier_update" ? "frontier_update" : "explore") as ExplorerMode,
    acceptMissions,
    focusAreaSystem,
    maxJumps,
    refuelThreshold: Number(refuelThreshold) || DEFAULT_JUMP_FUEL_PCT,
    surveyMode: (surveyMode === "quick" ? "quick" : "thorough") as "quick" | "thorough",
    scanPois,
    directToUnknown,
    groupUnknowns,
    scavengeEnabled,
    loadFuelCellsAtHome,
    returnToHomeOnFuelCellDepletion,
    autoCloak,
    ignoreBlacklistWhenCloaked,
    ignorePirateFleeWhenCloaked,
    coordinateExplorers,
    explorerSystemTimeout,
    frontierMaxDepth: Number(frontierMaxDepth) || 10,
    frontierFuelThreshold: Number(frontierFuelThreshold) || 30,
    frontierAutoReturn: Boolean(frontierAutoReturn),
    frontierThoroughScan: Boolean(frontierThoroughScan),
    frontierUpdateOrigin,
    frontierUpdateEntry,
    frontierUpdateMaxSystems: Number(frontierUpdateMaxSystems) || 600,
    frontierUpdateMaxPathfinderJumps: Number(frontierUpdateMaxPathfinderJumps) || 300,
    frontierUpdateStaleMinutes: Number(frontierUpdateStaleMinutes) || 24 * 60,
  };
}

/** Persist explorer mode setting for a specific bot. */
export function setExplorerMode(username: string, mode: ExplorerMode): void {
  writeSettings({
    [username]: { explorerMode: mode },
  });
}

/** Persist deep core scan mode setting for a specific bot. */
export function setExplorerDeepCoreScan(username: string, enabled: boolean): void {
  writeSettings({
    [username]: { explorerMode: enabled ? "deep_core_scan" : "explore" },
  });
}

/** Persist visit_all mode setting for a specific bot. */
export function setExplorerVisitAll(username: string, enabled: boolean): void {
  writeSettings({
    [username]: { explorerMode: enabled ? "visit_all" : "explore" },
  });
}

/** Persist achievement mode setting for a specific bot. */
export function setExplorerAchievement(username: string, enabled: boolean): void {
  writeSettings({
    [username]: { explorerMode: enabled ? "achievement" : "explore" },
  });
}

/** Persist fixed_route mode setting for a specific bot. */
export function setExplorerFixedRoute(username: string, enabled: boolean): void {
  writeSettings({
    [username]: { explorerMode: enabled ? "fixed_route" : "explore" },
  });
}

/** Persist frontier_exploration mode setting for a specific bot. */
export function setExplorerFrontierExploration(username: string, enabled: boolean): void {
  writeSettings({
    [username]: { explorerMode: enabled ? "frontier_exploration" : "explore" },
  });
}

/** Persist frontier_survey mode setting for a specific bot. */
export function setExplorerFrontierSurvey(username: string, enabled: boolean): void {
  writeSettings({
    [username]: { explorerMode: enabled ? "frontier_survey" : "explore" },
  });
}

/** Persist frontier_update mode setting for a specific bot. */
export function setExplorerFrontierUpdate(username: string, enabled: boolean): void {
  writeSettings({
    [username]: { explorerMode: enabled ? "frontier_update" : "explore" },
  });
}

/** Persist focus area settings for a specific bot. */
export function setExplorerFocusArea(username: string, focusAreaSystem: string | null, maxJumps: number): void {
  writeSettings({
    [username]: { focusAreaSystem, maxJumps },
  });
}

/** Persist jump fuel threshold setting for a specific bot. */
export function setExplorerJumpFuelThreshold(username: string, refuelThreshold: number): void {
  writeSettings({
    [username]: { refuelThreshold },
  });
}

/** Persist direct to unknown setting for a specific bot. */
export function setExplorerDirectToUnknown(username: string, directToUnknown: boolean): void {
  writeSettings({
    [username]: { directToUnknown },
  });
}

/** Persist group unknowns setting for a specific bot. */
export function setExplorerGroupUnknowns(username: string, groupUnknowns: boolean): void {
  writeSettings({
    [username]: { groupUnknowns },
  });
}

/** Persist scavenge enabled setting for a specific bot. */
export function setExplorerScavengeEnabled(username: string, scavengeEnabled: boolean): void {
  writeSettings({
    [username]: { scavengeEnabled },
  });
}

/** Persist load fuel cells at home setting for a specific bot. */
export function setExplorerLoadFuelCellsAtHome(username: string, loadFuelCellsAtHome: boolean): void {
  writeSettings({
    [username]: { loadFuelCellsAtHome },
  });
}

/** Persist return to home on fuel cell depletion setting for a specific bot. */
export function setExplorerReturnToHomeOnFuelCellDepletion(username: string, returnToHomeOnFuelCellDepletion: boolean): void {
  writeSettings({
    [username]: { returnToHomeOnFuelCellDepletion },
  });
}

/** Persist auto cloak setting for a specific bot. */
export function setExplorerAutoCloak(username: string, autoCloak: boolean): void {
  writeSettings({
    [username]: { autoCloak },
  });
}

/** Persist ignore blacklist when cloaked setting for a specific bot. */
export function setExplorerIgnoreBlacklistWhenCloaked(username: string, ignoreBlacklistWhenCloaked: boolean): void {
  writeSettings({
    [username]: { ignoreBlacklistWhenCloaked },
  });
}

/** Persist ignore pirate flee when cloaked setting for a specific bot. */
export function setExplorerIgnorePirateFleeWhenCloaked(username: string, ignorePirateFleeWhenCloaked: boolean): void {
  writeSettings({
    [username]: { ignorePirateFleeWhenCloaked },
  });
}

/** Persist frontier exploration max depth setting for a specific bot. */
export function setExplorerFrontierMaxDepth(username: string, frontierMaxDepth: number): void {
  writeSettings({
    [username]: { frontierMaxDepth },
  });
}

/** Persist frontier exploration fuel threshold setting for a specific bot. */
export function setExplorerFrontierFuelThreshold(username: string, frontierFuelThreshold: number): void {
  writeSettings({
    [username]: { frontierFuelThreshold },
  });
}

/** Persist frontier exploration auto return setting for a specific bot. */
export function setExplorerFrontierAutoReturn(username: string, frontierAutoReturn: boolean): void {
  writeSettings({
    [username]: { frontierAutoReturn },
  });
}

/** Persist frontier exploration thorough scan setting for a specific bot. */
export function setExplorerFrontierThoroughScan(username: string, frontierThoroughScan: boolean): void {
  writeSettings({
    [username]: { frontierThoroughScan },
  });
}

/**
 * Keep an auto-cloak explorer cloaked.
 *
 * Jumps (pathfinder and normal) and battles all drop the cloak. The old
 * one-shot `cloakEnabled` flag meant the ship was never re-cloaked after the
 * first jump or fled battle, leaving it exposed (and, with the monolith/repeater
 * kill-on-sight bug, dead). This re-issues `cloak { enable: true }` whenever
 * autoCloak is on and the ship is currently exposed.
 *
 * It syncs the real cloak/dock/transit state from the server first — the
 * in-memory `isCloaked` flag can be stale right after a jump — and never
 * cloaks while docked (cloaking force-undocks) or mid-transit. Returns true
 * when the bot ends up cloaked.
 */
async function ensureAutoCloak(ctx: RoutineContext, autoCloak: boolean): Promise<boolean> {
  const { bot } = ctx;
  if (!autoCloak) return bot.isCloaked;
  try {
    await bot.refreshStatus();
  } catch {
    // best-effort — fall back to the local flag
  }
  if (bot.docked || bot.inTransit || bot.isCloaked) return bot.isCloaked;
  const resp = await bot.exec("cloak", { enable: true });
  if (!resp.error) {
    bot.isCloaked = true;
    ctx.log("system", `Auto-cloak: cloak (re)activated in ${bot.system}`);
    return true;
  }
  const msg = String(resp.error.message || "").toLowerCase();
  if (msg.includes("already cloaked") || msg.includes("already_cloaked")) {
    bot.isCloaked = true;
    return true;
  }
  ctx.log("warn", `Auto-cloak failed: ${resp.error.message}`);
  return false;
}

/**
 * After a client/process restart the ship may still be mid-jump (pathfinder or
 * normal). The server keeps that transit running, but the freshly-started
 * process has no location, so every navigation call fails with
 * "You are not in a system" and the routine spins trying to route from an
 * unknown position. Poll get_poi until any in-flight transit completes so we can
 * re-establish a concrete location before doing anything else.
 *
 * Returns true once the ship is stationary (or was never in transit) and its
 * location has been refreshed; false if stopped or still in transit after the
 * wait cap.
 */
async function waitForInflightJumpAfterRestart(ctx: RoutineContext, maxWaitMs = 60 * 60 * 1000): Promise<boolean> {
  const { bot } = ctx;

  const probe = await bot.exec("get_poi");
  const pr = probe.result && typeof probe.result === "object"
    ? probe.result as Record<string, unknown>
    : undefined;
  const inTransit = pr ? (pr.in_transit as boolean) === true : false;

  if (!inTransit) {
    // Stationary (or couldn't read transit) — make sure we hold a concrete location.
    await bot.refreshPOI();
    return true;
  }

  const start = Date.now();
  const from = (pr?.from_system as string) || "?";
  const to = (pr?.to_system as string) || "?";
  ctx.log("travel", `Resuming after restart — ship is mid-jump ${from} -> ${to} (${pr?.ticks_remaining ?? "?"} ticks remaining); waiting to land before continuing...`);

  while (bot.state === "running") {
    await ctx.sleep(5000);
    await bot.refreshPOI();
    if (!bot.inTransit) {
      ctx.log("travel", `Landed in ${bot.system ?? "unknown system"} — resuming frontier/exploration routine`);
      return true;
    }
    if (Date.now() - start > maxWaitMs) {
      ctx.log("warn", "Gave up waiting for in-flight jump to finish after restart");
      return false;
    }
  }
  return false;
}

/**
 * Explorer routine — systematically maps the galaxy:
 *
 * Exploration logic per POI:
 *   - Scenic (sun, star, gate): visit once, never revisit
 *   - Resource (belt, gas cloud, etc.): sample mine, revisit every RESOURCE_REFRESH_MINS
 *   - Station: dock, scan market/orders/missions, revisit every STATION_REFRESH_MINS
 *   - Other (planet, anomaly, etc.): check nearby, revisit every RESOURCE_REFRESH_MINS
 *
 * After visiting all POIs in a system, jump to least-explored connected system.
 */
export const explorerRoutine: Routine = async function* (ctx: RoutineContext) {
  const { bot } = ctx;

  // If we restarted mid-jump, wait for the in-flight transit to finish so we
  // know where we are before trying to route anywhere.
  await waitForInflightJumpAfterRestart(ctx);

  // DEBUG: Log system blacklist at startup
  const systemBlacklist = getEffectiveSystemBlacklist(bot);
  ctx.log("info", `Explorer starting - System blacklist contains ${systemBlacklist.length} systems: ${systemBlacklist.length > 0 ? systemBlacklist.join(', ') : 'none'}`);

  // Check per-bot mode
  const initialSettings = getExplorerSettings(bot.username);
  if (initialSettings.mode === "trade_update") {
    yield* tradeUpdateRoutine(ctx);
    return;
  }
  if (initialSettings.mode === "deep_core_scan") {
    yield* deepCoreScanRoutine(ctx);
    return;
  }
  if (initialSettings.mode === "visit_all") {
    yield* visitAllRoutine(ctx);
    return;
  }
  if (initialSettings.mode === "achievement") {
    yield* achievementRoutine(ctx);
    return;
  }
  if (initialSettings.mode === "fixed_route") {
    yield* fixedRouteRoutine(ctx);
    return;
  }
  if (initialSettings.mode === "frontier_exploration") {
    yield* frontierExplorationRoutine(ctx);
    return;
  }
  if (initialSettings.mode === "frontier_survey") {
    yield* frontierSurveyRoutine(ctx);
    return;
  }
  if (initialSettings.mode === "frontier_update") {
    yield* frontierUpdateRoutine(ctx);
    return;
  }

  // ── Setup exploration coordination ──
  let sendBotChat: ((content: string, channel: BotChatChannel, recipients?: string[], metadata?: Record<string, unknown>) => void) | undefined;
  let getAllBotNames: (() => string[]) | undefined;
  
  if (ctx.sendBotChat) {
    sendBotChat = ctx.sendBotChat;
  }
  if (ctx.getAllBotNames) {
    getAllBotNames = ctx.getAllBotNames;
  }
  
  // Register for coordination messages
  if (getAllBotNames || sendBotChat) {
    botChatChannel.onMessage(bot.username, processExplorationTarget);
    ctx.log("exploration", "Exploration coordination enabled");
  }

  const visitedSystems = new Set<string>();
  const visitedSystemTimes = new Map<string, number>(); // Track when each system was last visited (timestamp)
  const fledFromSystems = new Set<string>(); // Track systems we've fled from due to pirates
  const path: string[] = []; // Track the path of systems visited to enable reverse fleeing
  let lastSystem: string | null = null;

  // ── Startup: fetch map with visited status ──
  yield "fetch_map";
  ctx.log("system", "Fetching galaxy map with visited status...");
  const mapResp = await bot.exec("get_map");
  if (mapResp.result && typeof mapResp.result === "object") {
    const mapData = mapResp.result as Record<string, unknown>;
    const systems = (mapData.systems as Array<Record<string, unknown>>) || [];
    for (const sys of systems) {
      const sysId = (sys.system_id as string) || (sys.id as string);
      if (sysId) {
        mapStore.updateSystem(sys);
      }
    }
    const visitedCount = systems.filter((s: Record<string, unknown>) => s.visited === true).length;
    ctx.log("exploration", `Map loaded: ${systems.length} systems, ${visitedCount} visited by this bot`);
  } else {
    ctx.log("warn", "Could not fetch map data — visited status may be incomplete");
  }

  // ── Assign starting system for systematic exploration ──
  // Each explorer picks a system far from other explorers' starting systems for galaxy-wide coverage
  const blacklist = getEffectiveSystemBlacklist(bot);
  const startupSettings = getExplorerSettings(bot.username);
  const existingAssignment = explorerAssignmentStore.getAssignment(bot.username);
  let assignedStartSystem: { id: string; name: string } | null = null;
  
  if (!existingAssignment) {
    // No assignment yet - pick a system far from other explorers using local BFS
    const otherAssignments = explorerAssignmentStore.getAllAssignments()
      .filter(a => a.botName !== bot.username)
      .map(a => a.startingSystem);
    
    // Get all candidate distant systems (top 10 farthest from other explorers)
    const allSystems = mapStore.getSystems();
    const blacklistSet = new Set(blacklist.map(b => b.toLowerCase()));
    const fledSet = new Set(Array.from(fledFromSystems).map(s => s.toLowerCase()));
    const otherStartsSet = new Set(otherAssignments.map(s => s.toLowerCase()));
    
    // Pre-calculate distances from each other explorer's starting system
    const otherStartDistances = new Map<string, Map<string, number>>();
    for (const otherStart of otherAssignments) {
      const distances = calculateLocalDistances(otherStart, blacklist, fledFromSystems, startupSettings.ignoreBlacklistWhenCloaked, bot.isCloaked);
      const distMap = new Map<string, number>();
      for (const [sysId, info] of distances.entries()) {
        distMap.set(sysId, info.distance);
      }
      otherStartDistances.set(otherStart.toLowerCase(), distMap);
    }
    
    const candidates: Array<{ id: string; name: string; minDistToOthers: number }> = [];
    for (const sys of allSystems) {
      const sysLower = sys.id.toLowerCase();
      if (!bot.isCloaked || !startupSettings.ignoreBlacklistWhenCloaked) {
        if (blacklistSet.has(sysLower)) continue;
      }
      if (isTemporarilyBlacklisted(sys.id)) continue;
      if (fledSet.has(sysLower)) continue;
      if (otherStartsSet.has(sysLower)) continue;
      if (sysLower === (bot.system || "").toLowerCase()) continue;
      
      let minDistToOthers = Infinity;
      if (otherAssignments.length > 0) {
        for (const otherStart of otherAssignments) {
          const distMap = otherStartDistances.get(otherStart.toLowerCase());
          if (distMap) {
            const dist = distMap.get(sys.id);
            if (dist !== undefined && dist < minDistToOthers) {
              minDistToOthers = dist;
            }
          }
        }
      } else {
        // No other explorers assigned yet — every system is equally "distant",
        // so treat them as candidates instead of filtering them all out.
        // The first few get reserved in mapStore order, giving later starters
        // something to spread away from.
        minDistToOthers = FAR_FROM_OTHERS_DISTANCE;
      }
      
      if (minDistToOthers !== Infinity) {
        candidates.push({ id: sys.id, name: sys.name || sys.id, minDistToOthers });
      }
    }
    
    if (candidates.length > 0) {
      // Sort by distance from others (farthest first)
      candidates.sort((a, b) => b.minDistToOthers - a.minDistToOthers);
      
      // Pick the first available candidate (don't navigate yet - will do after startup prep)
      for (let i = 0; i < Math.min(5, candidates.length); i++) {
        const candidate = candidates[i];
        const assigned = explorerAssignmentStore.assignStartingSystem(bot.username, candidate.id, candidate.name);
        if (!assigned) continue; // Another bot got it
        
        ctx.log("exploration", `Assigned starting system: ${candidate.name} (${candidate.id}) - distance from others: ${candidate.minDistToOthers}`);
        assignedStartSystem = candidate;
        break;
      }
      
      if (!assignedStartSystem) {
        ctx.log("exploration", "All distant starting systems taken by other bots, using current location");
      }
    } else {
      ctx.log("exploration", "Could not find distant starting system, using current location");
    }
  } else {
    ctx.log("exploration", `Resuming from assigned starting system: ${existingAssignment.startingSystemName} (${existingAssignment.startingSystem})`);
    ctx.log("exploration", `Completed ${existingAssignment.completedSystems.length} systems so far`);
    assignedStartSystem = { id: existingAssignment.startingSystem, name: existingAssignment.startingSystemName };
    // Add previously completed systems to visited set
    for (const sysId of existingAssignment.completedSystems) {
      visitedSystems.add(sysId);
    }
  }

  // ── Startup: dock at local station to clear cargo & refuel ──
  // This MUST happen BEFORE navigating to assigned starting system
  yield "startup_prep";
  await bot.refreshStatus();
  const { pois: startPois } = await getSystemInfo(ctx);
  const startStation = findStation(startPois);
  if (startStation) {
    ctx.log("system", `Startup: docking at ${startStation.name} to clear cargo & refuel...`);

    // Travel to station if not already there
    if (bot.poi !== startStation.id) {
      await ensureUndocked(ctx);
      const tResp = await bot.exec("travel", { target_poi: startStation.id });

      // Check for battle after travel
      if (await checkBattleAfterCommand(ctx, tResp.notifications, "travel")) {
        ctx.log("combat", "Battle detected during startup travel - fleeing!");
        await ctx.sleep(5000);
        // Continue to main loop which will handle battle
      } else if (tResp.error && !tResp.error.message.includes("already")) {
        ctx.log("error", `Could not reach station: ${tResp.error.message}`);
      }
    }

    // Dock
    if (!bot.docked) {
      const dResp = await bot.exec("dock");

      // Check for battle after dock
      if (await checkBattleAfterCommand(ctx, dResp.notifications, "dock")) {
        ctx.log("combat", "Battle detected during startup dock - fleeing!");
        await ctx.sleep(5000);
        // Continue to main loop which will handle battle
      } else if (!dResp.error || dResp.error.message.includes("already")) {
        bot.docked = true;
      }
    }

    if (bot.docked) {
      // Collect gifted credits/items from storage
      await collectFromStorage(ctx);

      // Deposit non-fuel cargo
      yield "startup_deposit";
      const cargoResp = await bot.exec("get_cargo");
      if (cargoResp.result && typeof cargoResp.result === "object") {
        const cResult = cargoResp.result as Record<string, unknown>;
        const cargoItems = (
          Array.isArray(cResult) ? cResult :
          Array.isArray(cResult.items) ? (cResult.items as Array<Record<string, unknown>>) :
          Array.isArray(cResult.cargo) ? (cResult.cargo as Array<Record<string, unknown>>) :
          []
        );
        let deposited = 0;
        for (const item of cargoItems) {
          const itemId = (item.item_id as string) || "";
          const quantity = (item.quantity as number) || 0;
          if (!itemId || quantity <= 0) continue;
          const lower = itemId.toLowerCase();
          if (lower.includes("fuel") || lower.includes("energy_cell")) continue;
          const displayName = (item.name as string) || itemId;
          ctx.log("trade", `Depositing ${quantity}x ${displayName}...`);
          await bot.exec("deposit_items", { item_id: itemId, quantity });
          deposited += quantity;
        }
        if (deposited > 0) ctx.log("trade", `Deposited ${deposited} items to storage`);
      }

      // Load fuel cells to max cargo (explorer long-range mode)
      if (startupSettings.loadFuelCellsAtHome) {
        yield "startup_load_fuel_cells";
        await loadFuelCellsToMax(ctx);
      }

      // Refuel
      yield "startup_refuel";
      await tryRefuel(ctx);
      await bot.refreshShip();
      const startFuel = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
      ctx.log("system", `Startup complete — Fuel: ${startFuel}% | Cargo: ${bot.cargo}/${bot.cargoMax}`);
    }
  } else {
    ctx.log("system", "No station in current system — skipping startup prep");
  }

  // ── Navigate to assigned starting system (AFTER startup prep for full fuel) ──
  if (assignedStartSystem && assignedStartSystem.id.toLowerCase() !== (bot.system || "").toLowerCase()) {
    ctx.log("travel", `Navigating to assigned starting system ${assignedStartSystem.name}...`);
    await ensureUndocked(ctx);
    const arrived = await navigateToSystem(ctx, assignedStartSystem.id, { 
      fuelThresholdPct: startupSettings.refuelThreshold, 
      hullThresholdPct: 30, 
      skipBlacklist: startupSettings.ignoreBlacklistWhenCloaked && bot.isCloaked 
    });
    if (!arrived) {
      ctx.log("warn", `Could not reach assigned starting system ${assignedStartSystem.name}, will explore from current location`);
      explorerAssignmentStore.clearAssignment(bot.username);
    } else {
      ctx.log("travel", `Arrived at assigned starting system ${assignedStartSystem.name}`);
    }
  }

  // Persistent battle state across cycles
  const battleState: BattleState = {
    inBattle: false,
    battleId: null,
    battleStartTick: null,
    lastHitTick: null,
    isFleeing: false,
    lastFleeTime: undefined,
  };

  // Persistent counter for consecutive picks where every candidate was
  // occupied by another explorer (shared with the coordination helper)
  const occupiedWaitState: ExplorerWaitState = { blockedCount: 0 };



  while (bot.state === "running") {
    // ── Death recovery ──
    const alive = await detectAndRecoverFromDeath(ctx);
    if (!alive) { await ctx.sleep(30000); continue; }

    // ── Enable cloak if autoCloak is enabled and not already cloaked ──
    const cloakSettings = getExplorerSettings(bot.username);
    // Re-cloak whenever autoCloak is on and the cloak has been dropped (jumps
    // and battles both decloak). Replaces the old one-shot flag that never
    // re-cloaked, which left explorers exposed after a pathfinder jump.
    await ensureAutoCloak(ctx, cloakSettings.autoCloak);

    // ── Clean up expired temporary blacklists ──
    cleanupTemporaryBlacklist();
    cleanupExplorationTargets();

    // ── Battle check — check global battle state first ──
    if (await checkAndFleeFromBattle(ctx, "explorer")) {
      await ctx.sleep(5000);
      continue;
    }

    // Periodic battle status check (backup detection in case notifications fail)
    // Check every cycle for fast detection
    if (bot.isInBattle()) {
      const now = Date.now();
      const timeSinceLastFlee = battleState.lastFleeTime ? now - battleState.lastFleeTime : Infinity;
      if (timeSinceLastFlee > 10000) { // Only issue if more than 10 seconds since last flee
        ctx.log("combat", `PERIODIC CHECK: IN BATTLE! - initiating IMMEDIATE flee!`);
        battleState.inBattle = true;
        battleState.isFleeing = false;

        await bot.exec("battle", { action: "stance", stance: "flee" });
        battleState.lastFleeTime = now;
        ctx.log("combat", "Flee stance issued - will re-issue every cycle until disengaged!");
      }
    }

    // If we're in battle, re-issue flee command to ensure we stay in flee stance
    if (battleState.inBattle) {
      const now = Date.now();
      const timeSinceLastFlee = battleState.lastFleeTime ? now - battleState.lastFleeTime : Infinity;
      if (timeSinceLastFlee > 10000) { // Only issue if more than 10 seconds since last flee
        ctx.log("combat", "Re-issuing flee stance (ensuring we stay in flee mode)...");
        const fleeResp = await bot.exec("battle", { action: "stance", stance: "flee" });
        if (fleeResp.error) {
          ctx.log("error", `Flee re-issue failed: ${fleeResp.error.message}`);
        } else {
          battleState.lastFleeTime = now;
        }
      }
      // Check if we've successfully disengaged
      const currentBattleStatus = await getBattleStatus(ctx);
      if (!currentBattleStatus || !currentBattleStatus.is_participant) {
        ctx.log("combat", "Battle cleared - no longer in combat!");
        battleState.inBattle = false;
        battleState.battleId = null;
        battleState.isFleeing = false;
        battleState.lastFleeTime = undefined;
        await ctx.sleep(2000); // Brief pause before next check
        continue;
      }
      // Still in battle - continue to next cycle
      await ctx.sleep(2000); // Brief pause before next check
      continue;
    }

    // ── Re-check mode after recovery — user might have changed it, or session was restarted ──
    const modeCheck = getExplorerSettings(bot.username);
    if (modeCheck.mode === "trade_update") {
      ctx.log("system", "Mode changed to trade_update — switching routines...");
      clearExplorerPosition(bot.username);
      yield* tradeUpdateRoutine(ctx);
      return;
    }
    if (modeCheck.mode === "deep_core_scan") {
      ctx.log("system", "Mode changed to deep_core_scan — switching routines...");
      clearExplorerPosition(bot.username);
      yield* deepCoreScanRoutine(ctx);
      return;
    }
    if (modeCheck.mode === "visit_all") {
      ctx.log("system", "Mode changed to visit_all — switching routines...");
      clearExplorerPosition(bot.username);
      yield* visitAllRoutine(ctx);
      return;
    }
    if (modeCheck.mode === "achievement") {
      ctx.log("system", "Mode changed to achievement — switching routines...");
      clearExplorerPosition(bot.username);
      yield* achievementRoutine(ctx);
      return;
    }
    if (modeCheck.mode === "fixed_route") {
      ctx.log("system", "Mode changed to fixed_route — switching routines...");
      clearExplorerPosition(bot.username);
      yield* fixedRouteRoutine(ctx);
      return;
    }
    if (modeCheck.mode === "frontier_exploration") {
      ctx.log("system", "Mode changed to frontier_exploration — switching routines...");
      clearExplorerPosition(bot.username);
      yield* frontierExplorationRoutine(ctx);
      return;
    }
    if (modeCheck.mode === "frontier_survey") {
      ctx.log("system", "Mode changed to frontier_survey — switching routines...");
      clearExplorerPosition(bot.username);
      yield* frontierSurveyRoutine(ctx);
      return;
    }
    if (modeCheck.mode === "frontier_update") {
      ctx.log("system", "Mode changed to frontier_update — switching routines...");
      clearExplorerPosition(bot.username);
      yield* frontierUpdateRoutine(ctx);
      return;
    }

    // ── Get current system data ──
    yield "scan_system";
    await bot.refreshLocation();
    await bot.refreshShip();
    const fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
    ctx.log("info", `Exploring ${bot.system} — ${bot.credits} cr, ${fuelPct}% fuel, ${bot.cargo}/${bot.cargoMax} cargo`);

    let { pois, connections, systemId } = await getSystemInfo(ctx);
    if (!systemId) {
      ctx.log("error", "Could not determine current system — waiting 30s");
      await ctx.sleep(30000);
      continue;
    }
    visitedSystems.add(systemId);
    visitedSystemTimes.set(systemId, Date.now());
    mapStore.markSystemVisited(systemId);
    explorerHistoryStore.recordVisit(bot.username, systemId);
    updateExplorerPosition(bot.username, systemId, bot.poi);
    if (path.length === 0) {
      path.push(systemId); // Initialize path with starting system
    }

    // Try to capture security level
    await fetchSecurityLevel(ctx, systemId);

    // ── Proactive pirate stronghold proximity check ──
    // If within 3-4 jumps of a pirate stronghold, be EXTREMELY vigilant
    const proximityResult = await checkPirateStrongholdProximity(ctx, systemId, 4);
    if (proximityResult.nearStronghold) {
      ctx.log("combat", `[ALERT] Within ${proximityResult.jumpsToStronghold} jumps of pirate stronghold (${proximityResult.nearestStronghold})! Enhanced vigilance mode active.`);
      
      // Check nearby for pirates IMMEDIATELY
      yield "proximity_pirate_check";
      const nearbyResp = await bot.exec("get_nearby");
      
      // Check for battle after get_nearby
      if (await checkBattleAfterCommand(ctx, nearbyResp.notifications, "get_nearby")) {
        ctx.log("combat", "Battle detected during proximity check - fleeing immediately!");
        if (await checkAndFleeFromBattle(ctx, "explorer")) {
          await ctx.sleep(5000);
          continue;
        }
      }
      
      // Check for pirates in the area
      if (nearbyResp.result && typeof nearbyResp.result === "object") {
        // Track wildlife from nearby scan
        bot.trackNearbyPlayers(nearbyResp.result); bot.trackWildlife(nearbyResp.result); bot.trackRepeaters(nearbyResp.result);
        
        // Check for Mirages/Leviathans FIRST (they attack while cloaked!)
        if (await checkAndFleeFromMirages(ctx, nearbyResp.result)) {
          await ctx.sleep(5000);
          continue;
        }
        
        const { parseNearbyForPirates } = await import("./common.js");
        const pirateResult = parseNearbyForPirates(nearbyResp.result);
        
        // Skip pirate flee if cloaked and ignorePirateFleeWhenCloaked is enabled
        if (!bot.isCloaked || !cloakSettings.ignorePirateFleeWhenCloaked) {
          if (pirateResult.hasPirates) {
            ctx.log("combat", `[CRITICAL] Pirates detected near stronghold! ${pirateResult.pirateCount} pirate(s) spotted. Fleeing immediately!`);
            
            // Record pirate sighting with names
            await recordPirateSighting(ctx, systemId, pirateResult.pirates);

            // Add temporary blacklist for this system
            addTemporaryPirateBlacklist(systemId, 10); // 10 minutes

            // CRITICAL: Verify actual current system before fleeing
            // During cascade emergency jumps, lastSystem can get out of sync
            await bot.refreshLocation();
            const actualSystemId = bot.system;
            ctx.log("combat", `Verified actual position before flee: system=${actualSystemId}, lastSystem=${lastSystem}`);

            // Flee back the way we came using the path stack
            if (path.length > 1) {
              const fleeTarget = path[path.length - 2]; // The system before the current one
              const fleeTargetConnected = connections.some(c => c.id === fleeTarget);

              if (fleeTargetConnected) {
                ctx.log("combat", `Fleeing back to ${fleeTarget} (exact reverse path)...`);
                await ensureUndocked(ctx);
                const fleeJump = await bot.exec("jump", { target_system: fleeTarget });

                // Check for battle interrupt on flee jump
                if (fleeJump.error) {
                  const fleeMsg = fleeJump.error.message.toLowerCase();
                  if (fleeJump.error.code === "battle_interrupt" || fleeMsg.includes("interrupted by battle") || fleeMsg.includes("interrupted by combat")) {
                    ctx.log("combat", `Flee jump interrupted by battle! ${fleeJump.error.message} - using emergency flee!`);
                    const { emergencyFleeFromPirates } = await import("./common.js");
                    await emergencyFleeFromPirates(ctx, pirateResult);
                  } else {
                    ctx.log("error", `Failed to flee to ${fleeTarget}: ${fleeJump.error.message}`);
                    // Try emergency flee if jump fails
                    const { emergencyFleeFromPirates } = await import("./common.js");
                    await emergencyFleeFromPirates(ctx, pirateResult);
                  }
                } else {
                  ctx.log("combat", `Successfully fled to ${fleeTarget}`);
                  bot.stats.totalSystems++;
                  // Update path: remove the current system from path since we fled from it
                  path.pop();
                  // Update lastSystem to the system we fled from (for avoidance logic)
                  lastSystem = actualSystemId;
                  // Continue to next iteration to rescan new system
                  await ctx.sleep(5000);
                  continue;
                }
              } else {
                ctx.log("error", `Flee target ${fleeTarget} is not connected to current system (${actualSystemId}) - using emergency flee.`);
                const { emergencyFleeFromPirates } = await import("./common.js");
                await emergencyFleeFromPirates(ctx, pirateResult);
              }
            } else {
              // No previous system in path - use emergency flee
              ctx.log("combat", "No previous system in path to flee to - using emergency flee");
              const { emergencyFleeFromPirates } = await import("./common.js");
              await emergencyFleeFromPirates(ctx, pirateResult);
            }
          
            await ctx.sleep(5000);
            continue;
          }
        } else if (pirateResult.hasPirates && bot.isCloaked && cloakSettings.ignorePirateFleeWhenCloaked) {
          ctx.log("combat", `[INFO] Pirates detected but cloaked - ignoring flee (ignorePirateFleeWhenCloaked enabled)`);
        }
      }
    }

    // ── Survey the system to reveal hidden POIs ──
    // Only survey if scanPois is enabled
    const explorerSettings = getExplorerSettings(bot.username);

    // Faint signatures (creature hints) reported by the most recent survey this cycle.
    let currentFaintSignatures: FaintSignature[] = [];

    if (explorerSettings.scanPois) {
      yield "survey_system";
      const surveyResp = await bot.exec("survey_system");

      // Check for battle after survey
      if (await checkBattleAfterCommand(ctx, surveyResp.notifications, "survey_system")) {
        ctx.log("combat", "Battle detected during survey - fleeing!");
        await ctx.sleep(5000);
        continue;
      }

      if (!surveyResp.error) {
        ctx.log("info", `Surveyed ${bot.system} — checking for newly revealed POIs...`);
        
        // Parse wormhole data from survey response if present
        const surveyResult = surveyResp.result as Record<string, unknown> | undefined;
        if (surveyResult && typeof surveyResult === "object") {
          const wormholeExit = surveyResult.poi as Record<string, unknown> | undefined;
          const wormholeDestination = surveyResult.wormhole_destination as string | undefined;
          const wormholeDestinationId = surveyResult.wormhole_destination_id as string | undefined;
          const wormholeExpiresIn = surveyResult.wormhole_expires_in as string | undefined;

          if (wormholeExit && (wormholeExit.type === "wormhole_exit" || wormholeExit.type === "wormhole_entrance") && wormholeDestinationId) {
            ctx.log("info", `🌌 Wormhole detected: ${wormholeExit.name} -> ${wormholeDestination}`);
            
            // Register wormhole in mapStore
            mapStore.registerWormhole(systemId, {
              id: wormholeExit.id as string,
              name: wormholeExit.name as string,
              exit_system_id: systemId,
              exit_system_name: bot.system || systemId,
              exit_poi_id: wormholeExit.id as string,
              exit_poi_name: wormholeExit.name as string,
              destination_system_id: wormholeDestinationId,
              destination_system_name: wormholeDestination || wormholeDestinationId,
              expires_in_text: wormholeExpiresIn,
            });
            
            ctx.log("info", `🌌 Wormhole registered: ${wormholeExit.name} -> ${wormholeDestination}${wormholeExpiresIn ? ` (expires in ${wormholeExpiresIn})` : ""}`);
          }

          // Capture potential-creature data reported by the survey
          bot.trackSurveyWildlife(surveyResp.result);
          currentFaintSignatures = extractFaintSignatures(surveyResult);
        }
        
        // Re-fetch system info to pick up any hidden POIs that were revealed
        const refreshed = await getSystemInfo(ctx);
        if (refreshed.pois.length > pois.length) {
          ctx.log("info", `Survey revealed ${refreshed.pois.length - pois.length} new POI(s)!`);
        }
        pois = refreshed.pois;
        connections = refreshed.connections;
      } else {
        const msg = surveyResp.error.message.toLowerCase();
        // Don't log for expected errors like "already surveyed" or skill-related
        if (!msg.includes("already") && !msg.includes("cooldown")) {
          ctx.log("info", `Survey: ${surveyResp.error.message}`);
        }
      }
    }

    // ── Classify POIs and determine what needs visiting ──
    const toVisit: Array<{ poi: SystemPOI; reason: string }> = [];
    let skippedCount = 0;

    for (const poi of pois) {
      const isStation = isStationPoi(poi);
      const isMinable = isMinablePoi(poi.type);
      const isScenic = isScenicPoi(poi.type);
      const minutesAgo = mapStore.minutesSinceExplored(systemId, poi.id);

      if (isStation) {
        if (minutesAgo < STATION_REFRESH_MINS) { skippedCount++; continue; }
        toVisit.push({ poi, reason: minutesAgo === Infinity ? "new" : "refresh" });
      } else if (isMinable) {
        // Check if this POI has new-style resource scan data
        const storedPoi = mapStore.getSystem(systemId)?.pois.find(p => p.id === poi.id);
        const hasResourceData = (storedPoi?.resources?.length ?? 0) > 0;

        // In quick survey mode, skip resource POIs that already have scan data
        if (explorerSettings.surveyMode === "quick" && hasResourceData) {
          if (minutesAgo < RESOURCE_REFRESH_MINS) { skippedCount++; continue; }
        }

        // Always re-scan if no resource data (old-style explored, needs new scan)
        if (!hasResourceData) {
          toVisit.push({ poi, reason: "needs-resource-scan" });
        } else if (minutesAgo < RESOURCE_REFRESH_MINS) {
          skippedCount++; continue;
        } else {
          toVisit.push({ poi, reason: "refresh" });
        }
      } else if (isScenic) {
        // In quick survey mode, skip scenic POIs entirely
        if (explorerSettings.surveyMode === "quick") { skippedCount++; continue; }
        if (minutesAgo < Infinity) { skippedCount++; continue; }
        toVisit.push({ poi, reason: "new" });
      } else {
        // In quick survey mode, skip other POIs
        if (explorerSettings.surveyMode === "quick") { skippedCount++; continue; }
        if (minutesAgo < RESOURCE_REFRESH_MINS) { skippedCount++; continue; }
        toVisit.push({ poi, reason: minutesAgo === Infinity ? "new" : "refresh" });
      }
    }

    // ── Chase faint signatures (creature hints) ──
    // visit_all mode already visits every POI, so only do this in other modes.
    if (currentFaintSignatures.length > 0 && explorerSettings.mode !== "visit_all") {
      const sigPois = findPoisFromFaintSignatures(currentFaintSignatures, pois);
      for (const poi of sigPois) {
        if (!toVisit.some((t) => t.poi.id === poi.id)) {
          toVisit.push({ poi, reason: "faint-signature" });
        }
      }
      if (sigPois.length > 0) {
        ctx.log("wildlife", `Following ${sigPois.length} faint signature(s) to potential creature location(s): ${sigPois.map((p) => p.name).join(", ")}`);
      }
    }

    if (toVisit.length === 0) {
      ctx.log("info", `${bot.system}: all ${skippedCount} POIs up to date — moving on`);
    } else {
      ctx.log("info", `${bot.system}: ${toVisit.length} to visit, ${skippedCount} already explored`);
    }

// ── Hull check — repair if <= 40% ──
    await bot.refreshShip();
    const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    if (hullPct <= 40) {
      ctx.log("system", `Hull critical (${hullPct}%) — finding station for repair`);
      const docked = await ensureDocked(ctx);
      if (docked) {
         await repairShip(ctx);
      }
    }

    // ── Check fuel cell depletion — return to home base if enabled and out of fuel cells ──
    // This MUST run before the refuel gate below: once the last fuel cell is burned,
    // ensureFueled() cannot refuel in the field and just loops ("could not refuel"),
    // never reaching the end-of-loop check, so the bot stays stranded instead of
    // returning home to restock.
    const depletionSettings = getExplorerSettings(bot.username);
    if (depletionSettings.returnToHomeOnFuelCellDepletion) {
      const fuelCellCheck = await checkFuelCellInventory(ctx);
      if (fuelCellCheck.totalFuelCells < 3) {
        ctx.log("system", `Fuel cells almost depleted (${fuelCellCheck.totalFuelCells} remaining) — returning to home base to restock`);
        yield "return_to_home_fuel_cells";
        const returned = await returnToHomeBaseForFuelCells(ctx, true);
        if (returned) {
          await bot.refreshLocation();
          ctx.log("info", `Returned to home base — continuing exploration`);
          continue;
        }
      }
    }

    // ── Ensure fueled before exploring ──
    yield "fuel_check";
    const fueled = await ensureFueled(ctx, FUEL_SAFETY_PCT);
    if (!fueled) {
      ctx.log("error", "Could not refuel — waiting 30s before retry...");
      await ctx.sleep(30000);
      continue;
    }

    // If hull repair or refueling moved us to a different system, restart the loop
    await bot.refreshLocation();
    if (bot.system !== systemId) {
      ctx.log("info", `Moved to ${bot.system} during repair/refuel — restarting system scan`);
      continue;
    }

    // ── Undock if docked ──
    await ensureUndocked(ctx);

    // Find station for emergency refueling
    const station = findStation(pois);

// ── Visit each POI ──
    let wormholeJumped = false;
    for (const { poi, reason } of toVisit) {
      if (bot.state !== "running") break;
      // Keep the live-position heartbeat fresh during long POI tours so
      // other explorers keep seeing us as "in this system".
      updateExplorerPosition(bot.username, systemId, poi.id);

      const isMinable = isMinablePoi(poi.type);
      const isStation = isStationPoi(poi);

      // Check fuel before traveling to each POI
      yield "fuel_check";
      const poiFueled = await ensureFueled(ctx, FUEL_SAFETY_PCT);
      if (!poiFueled) {
        ctx.log("error", "Could not refuel — restarting system loop...");
        break;
      }
      // If refueling moved us to a different system, break out to restart
      await bot.refreshLocation();
      if (bot.system !== systemId) {
        ctx.log("info", `Moved to ${bot.system} during refuel — restarting system scan`);
        break;
      }
      await ensureUndocked(ctx);

      yield `visit_${poi.id}`;
      const travelResp = await bot.exec("travel", { target_poi: poi.id });

      // Check for battle after travel
      if (await checkBattleAfterCommand(ctx, travelResp.notifications, "travel")) {
        ctx.log("combat", "Battle detected during travel - fleeing!");
        await ctx.sleep(5000);
        continue;
      }

      if (travelResp.error && !travelResp.error.message.includes("already")) {
        ctx.log("error", `Travel to ${poi.name} failed: ${travelResp.error.message}`);
        continue;
      }
      bot.poi = poi.id;

      // ── Wormhole test: travel to wh POI then jump with same POI id ──
      const isWormholePoi = poi.id.startsWith("wh_") || poi.type?.includes("wormhole");
      if (isWormholePoi) {
        // Check fuel cells before testing wormhole - if we get dropped in a frontier
        // system with no station and no fuel cells, we'll be stuck
        await bot.refreshCargo();
        const cargoCells = getCargoFuelCells(bot);
        if (cargoCells.cells === 0) {
          ctx.log("warn", `🌌 Wormhole ${poi.id} found but NO FUEL CELLS in cargo — skipping to avoid getting stranded in frontier system`);
          mapStore.markExplored(systemId, poi.id);
          continue;
        }
        ctx.log("info", `🌌 Testing wormhole ${poi.id} (${cargoCells.cells} fuel cells available)...`);
        yield `test_wormhole_${poi.id}`;
        const jumpResp = await bot.exec("jump", { target_poi: poi.id });
        if (jumpResp.error) {
          ctx.log("warn", `Wormhole ${poi.id} jump failed: ${jumpResp.error.message} — marking POI explored and moving on`);
          mapStore.markExplored(systemId, poi.id);
          await bot.refreshLocation();
          continue;
        }
        const r = jumpResp.result as Record<string, unknown> | undefined;
        if (r && r.action === "jumped") {
          // from_system/system are display names ("Alzirr"); the map is keyed
          // by ids ("alzirr"), so never feed a name in as a system id.
          const fromSystemName = (r.from_system as string) || systemId;
          const exitPoi = (r.poi as string) || poi.id;
          const destSystemName = (r.system as string) || "";
          // bot.system is already updated to the arrival system by the jump.
          const destSystemId = (r.system_id as string)
            || (bot.system && bot.system !== systemId ? bot.system : "");
          ctx.log("info", `🌌 Wormhole jumped: ${fromSystemName} -> ${destSystemName || destSystemId} (${exitPoi})`);
          if (destSystemId) {
            mapStore.registerWormhole(destSystemId, {
              id: exitPoi,
              name: exitPoi,
              exit_system_id: destSystemId,
              exit_system_name: destSystemName || destSystemId,
              exit_poi_id: exitPoi,
              exit_poi_name: exitPoi,
              // The entrance is the system we just left, not wherever the
              // bot happens to be standing now.
              destination_system_id: systemId,
              destination_system_name: fromSystemName,
            });
          } else {
            ctx.log("warn", `Wormhole ${poi.id} jumped but no destination system id was reported — not recording it`);
          }
          // Mark both entrance and exit POIs explored
          mapStore.markExplored(systemId, poi.id);
          if (destSystemId) mapStore.markExplored(destSystemId, exitPoi);
        }
        // Refresh location after wormhole jump
        await bot.refreshLocation();
        if (bot.system && bot.system !== systemId) {
          // We're in a whole different system now — abandon this system's POI
          // list and rescan from the top of the outer loop.
          
          // Check if this is a NEW frontier system (not in mapStore at all)
          const isNewFrontierSystem = !mapStore.getSystem(bot.system);
          
          // Also check if the destination is in the main network (original 506 systems)
          // If so, don't switch to frontier mode - we just used a regular galaxy wormhole
          const mainNetwork = getMainNetworkSystems();
          const isInMainNetwork = mainNetwork.has(bot.system.toLowerCase());
          
          if (isNewFrontierSystem && !isInMainNetwork && explorerSettings.mode !== "frontier_exploration" && explorerSettings.mode !== "frontier_update") {
            ctx.log("exploration", `🌌 NEW FRONTIER SYSTEM DISCOVERED: ${bot.system} — switching to frontier_exploration mode!`);
            ctx.log("exploration", `This system was not in our map — it's a previously unknown system accessible only via wormhole.`);
            
            // Switch to frontier exploration mode
            setExplorerMode(bot.username, "frontier_exploration");
            
            // The mode check at the top of the loop will pick up the change
            // and switch to frontierExplorationRoutine
            wormholeJumped = true;
            break;
          }
          
          if (isInMainNetwork) {
            ctx.log("travel", `Wormhole jump arrived in main network system ${bot.system} — staying in ${explorerSettings.mode} mode`);
          }
          
          wormholeJumped = true;
          break;
        }
        continue;
      }

      // Scavenge wrecks/containers at each POI (only if enabled — unsafe near pirates)
      if (explorerSettings.scavengeEnabled) {
        yield "scavenge";
        const scavengeResult = await scavengeWrecks(ctx);

        // Check battle status after scavenge (it makes multiple commands)
        if (await checkAndFleeFromBattle(ctx, "scavenge")) {
          await ctx.sleep(5000);
          continue;
        }
      }

      if (isMinable) {
        yield* scanResourcePoi(ctx, systemId, poi);
      } else if (isStation) {
        yield* scanStation(ctx, systemId, poi);
      } else {
        yield* visitOtherPoi(ctx, systemId, poi, fledFromSystems);
      }

      // ── Check cargo — if full with non-fuel-cell items, return to the home base to deposit ──
      await bot.refreshCargoAndStorage();
      if (bot.cargoMax > 0 && bot.cargo >= bot.cargoMax) {
        // Check if cargo is full of only fuel cells (intentional for exploration)
        const cargoResp = await bot.exec("get_cargo");
        let isOnlyFuelCells = true;
        let fuelCellCount = 0;
        if (cargoResp.result && typeof cargoResp.result === "object") {
          const cResult = cargoResp.result as Record<string, unknown>;
          const cargoItems = (
            Array.isArray(cResult) ? cResult :
            Array.isArray(cResult.items) ? (cResult.items as Array<Record<string, unknown>>) :
            Array.isArray(cResult.cargo) ? (cResult.cargo as Array<Record<string, unknown>>) :
            []
          );
          for (const item of cargoItems) {
            const itemId = (item.item_id as string) || "";
            const quantity = (item.quantity as number) || 0;
            if (!itemId.toLowerCase().includes("fuel_cell")) {
              isOnlyFuelCells = false;
              break;
            }
            fuelCellCount += quantity;
          }
        }

        if (!isOnlyFuelCells) {
yield "deposit_cargo";
           await depositCargoAtHome(ctx, { fuelThresholdPct: FUEL_SAFETY_PCT, hullThresholdPct: 30 });
           // After depositing, we're likely in Sol — break to restart system scan
           await bot.refreshLocation();
          if (bot.system !== systemId) {
            ctx.log("info", `Moved to ${bot.system} after deposit — restarting system scan`);
            break;
          }
        } else {
          ctx.log("info", `Cargo full with fuel cells (${fuelCellCount} fuel cells, ${bot.cargo}/${bot.cargoMax} cargo) — continuing exploration`);
        }
      }
    }

    if (bot.state !== "running") break;

    // A wormhole dropped us in a brand new system — rescan it from scratch
    // instead of picking a next system based on the one we just left.
    if (wormholeJumped) {
      ctx.log("info", `Arrived in ${bot.system} via wormhole — restarting system scan`);
      continue;
    }

    // ── Check skills for level-ups ──
    yield "check_skills";
    await bot.checkSkills();

    // ── Re-get settings in case they changed ──
    const currentSettings = getExplorerSettings(bot.username);

    // ── Pick next system to explore ──
    yield "pick_next_system";

    // ── Direct to Unknown mode: jump directly to nearest unknown or stale system ──
    if (currentSettings.directToUnknown) {
      const blacklist = getEffectiveSystemBlacklist(bot);
      const unknowns = findUnknownSystemsWithCoordination(ctx, systemId, blacklist, fledFromSystems, currentSettings.ignoreBlacklistWhenCloaked, bot.isCloaked);

      if (unknowns.length > 0) {
        // Pick the nearest high-priority target (unknown first, then stale)
        const target = unknowns[0];
        const priorityLabel = target.priority === "unknown" ? "unknown" : "stale";
        const staleInfo = target.priority === "stale" && target.oldestPoiUpdate
          ? ` (oldest data: ${timeAgoFromIso(target.oldestPoiUpdate)})`
          : "";
        ctx.log("exploration", `Direct-to-${priorityLabel}: Found ${unknowns.length} system(s) needing exploration, targeting nearest: ${target.name} (${target.distance} jumps)${staleInfo}`);
        
        // Announce our target to other explorers via bot chat
        if (sendBotChat && getAllBotNames) {
          const allBots = getAllBotNames();
          const otherBots = allBots.filter(name => name !== bot.username);
          if (otherBots.length > 0) {
            announceExplorationTarget(ctx, target.id);
          }
        }
        
        // Load fuel cells only if we're actually running low — the bot already
        // stocked up at home. Buying/loading more at every station is wasteful
        // when fuel cells are free at home.
        if (bot.cargoMax > 0 && bot.cargo < bot.cargoMax) {
          await bot.refreshCargo();
          const cargoCells = getCargoFuelCells(bot);
          if (cargoCells.fuel > 0) {
            ctx.log("info", `Already carrying ${cargoCells.cells} fuel cell(s) (${cargoCells.fuel} fuel) — skipping remote loading (free at home)`);
          } else {
            yield "load_fuel_cells";
            const stationForFuel = findStation(pois);
            if (stationForFuel) {
              // Travel to station if not already there
              if (bot.poi !== stationForFuel.id) {
                await ensureUndocked(ctx);
                const tResp = await bot.exec("travel", { target_poi: stationForFuel.id });
                if (!tResp.error || tResp.error.message.includes("already")) {
                  bot.poi = stationForFuel.id;
                }
              }
              await loadFuelCells(ctx);
            }
          }
        }
        
        // Ensure fuel before jumping
        yield "pre_jump_fuel";
        const directFueled = await ensureFueled(ctx, currentSettings.refuelThreshold);
        if (!directFueled) {
          ctx.log("error", "Could not refuel for direct jump — waiting 30s...");
          await ctx.sleep(30000);
          continue;
        }
        
        // If grouping is enabled, find nearby unknowns to visit after the target
        let nearbyUnknowns: string[] = [];
        if (currentSettings.groupUnknowns) {
          nearbyUnknowns = findNearbyUnknowns(ctx, target.id, 2, blacklist, fledFromSystems);
          if (nearbyUnknowns.length > 0) {
            ctx.log("exploration", `Grouping enabled: ${nearbyUnknowns.length} additional unknown(s) near ${target.name}`);
          }
        }

        // Navigate to target system via connected jumps (not a single direct jump)
        await ensureUndocked(ctx);
        ctx.log("travel", `Navigating to ${target.priority === "unknown" ? "unknown" : "stale"} system: ${target.name || target.id} (${target.distance} jumps via route)...`);
        const arrived = await navigateToSystem(ctx, target.id, { fuelThresholdPct: currentSettings.refuelThreshold, hullThresholdPct: 30, skipBlacklist: currentSettings.ignoreBlacklistWhenCloaked && bot.isCloaked });
        if (!arrived) {
          ctx.log("error", `Could not reach ${target.name || target.id} — will retry next loop`);
          await ctx.sleep(10000);
          continue;
        }

        ctx.log("travel", `Arrived at ${target.name || target.id}`);
        bot.stats.totalSystems++;
        path.push(target.id); // Track the arrived system in path
        
        // Update visited status from server after arrival
        yield "update_visited_status";
        const updateMapResp = await bot.exec("get_map");
        if (updateMapResp.result && typeof updateMapResp.result === "object") {
          const mapData = updateMapResp.result as Record<string, unknown>;
          const systems = (mapData.systems as Array<Record<string, unknown>>) || [];
          for (const sys of systems) {
            const sysId = (sys.system_id as string) || (sys.id as string);
            if (sysId) {
              mapStore.updateSystem(sys);
            }
          }
        }
        
        await checkCustomsInspection(ctx, systemId);

        // Check for pirates and battle
        const nearbyResp = await bot.exec("get_nearby");
        if (await checkBattleAfterCommand(ctx, nearbyResp.notifications, "get_nearby")) {
          ctx.log("error", "Battle detected after arrival - fleeing!");
          await ctx.sleep(30000);
          continue;
        }
if (nearbyResp.result && typeof nearbyResp.result === "object") {
           // Track wildlife from nearby scan
           bot.trackNearbyPlayers(nearbyResp.result); bot.trackWildlife(nearbyResp.result); bot.trackRepeaters(nearbyResp.result);
           
           // Skip pirate flee if cloaked and ignorePirateFleeWhenCloaked is enabled
           if (!bot.isCloaked || !currentSettings.ignorePirateFleeWhenCloaked) {
             const fled = await checkAndFleeFromPirates(ctx, nearbyResp.result);
             if (fled) {
               ctx.log("error", "Pirates detected - fled, will retry");
               fledFromSystems.add(systemId);
               await ctx.sleep(30000);
               continue;
             }
           }
         }
         lastSystem = systemId;
         continue;
} else {
          ctx.log("info", "Direct-to-Unknown: No unknown systems found — using systematic exploration");
        }
    }

    // ── Systematic Exploration: find all systems needing exploration via BFS ──
    yield "find_systems_to_explore";
    
    const blacklist = getEffectiveSystemBlacklist(bot);
    const systemsNeedingExploration = await findSystemsNeedingExploration(
      ctx,
      blacklist,
      fledFromSystems,
      visitedSystems,
      currentSettings.ignoreBlacklistWhenCloaked,
      bot.isCloaked,
      lastSystem
    );

    if (systemsNeedingExploration.length === 0) {
      ctx.log("info", "All reachable systems explored! Waiting for new systems to become stale...");
      await ctx.sleep(60000);
      continue;
    }

    // Pick the nearest system needing exploration — but never tailgate another
    // explorer: skip systems they currently occupy, skip systems they have
    // claimed, and re-roll to an isolated region if everything nearby is taken.
    const occupiedSystems = getOccupiedExplorerSystems(bot.username);
    const claimedTargets = currentSettings.coordinateExplorers ? getClaimedTargetMap() : null;
    const pick = pickCoordinatedSystemTarget(systemsNeedingExploration, {
      occupied: occupiedSystems,
      claimed: claimedTargets,
      blacklist,
      excludeBot: bot.username,
      keyOf: s => s.id,
      waitState: occupiedWaitState,
      maxWaitAttempts: 3,
      log: msg => ctx.log("exploration", msg),
    });

    if (pick.shouldWait) {
      await ctx.sleep(30000);
      continue;
    }

    const target = pick.target;
    if (!target) {
      ctx.log("warn", "No exploration target available — waiting before re-evaluating");
      await ctx.sleep(30000);
      continue;
    }
    const priorityLabel = target.priority === "unvisited" ? "unvisited" : "revisit";
    ctx.log("exploration", `Systematic explore: Found ${systemsNeedingExploration.length} system(s) needing exploration, targeting nearest ${priorityLabel}: ${target.name} (${target.distance} jumps away)`);

    // Announce our target to other explorers via bot chat
    if (currentSettings.coordinateExplorers && sendBotChat && getAllBotNames) {
      const allBots = getAllBotNames();
      const otherBots = allBots.filter(name => name !== bot.username);
      if (otherBots.length > 0) {
        announceExplorationTarget(ctx, target.id);
      }
    }

    // Ensure fueled before navigating
    yield "pre_navigation_fuel";
    const navFueled = await ensureFueled(ctx, currentSettings.refuelThreshold);
    if (!navFueled) {
      ctx.log("error", "Could not refuel for navigation — waiting 30s...");
      await ctx.sleep(30000);
      continue;
    }

    await ensureUndocked(ctx);

    // Navigate to target system
    ctx.log("travel", `Navigating to ${target.name} (${target.id}) - ${target.distance} jumps via route: ${target.route.join(" -> ")}`);
    const arrived = await navigateToSystem(ctx, target.id, { 
      fuelThresholdPct: currentSettings.refuelThreshold, 
      hullThresholdPct: 30, 
      skipBlacklist: currentSettings.ignoreBlacklistWhenCloaked && bot.isCloaked 
    });
    
    if (!arrived) {
      ctx.log("error", `Could not reach ${target.name} — will retry next loop`);
      await ctx.sleep(10000);
      continue;
    }

    ctx.log("travel", `Arrived at ${target.name}`);
    bot.stats.totalSystems++;
    
    // Record this system as completed in the assignment store
    explorerAssignmentStore.recordCompletedSystem(bot.username, target.id);
    visitedSystems.add(target.id);
    visitedSystemTimes.set(target.id, Date.now());
    path.push(target.id);
    lastSystem = target.id;

    // Update visited status from server after arrival
    yield "update_visited_status";
    const updateMapResp = await bot.exec("get_map");
    if (updateMapResp.result && typeof updateMapResp.result === "object") {
      const mapData = updateMapResp.result as Record<string, unknown>;
      const systems = (mapData.systems as Array<Record<string, unknown>>) || [];
      for (const sys of systems) {
        const sysId = (sys.system_id as string) || (sys.id as string);
        if (sysId) {
          mapStore.updateSystem(sys);
        }
      }
    }

    // Check for pirates and battle
    const nearbyResp = await bot.exec("get_nearby");
    if (await checkBattleAfterCommand(ctx, nearbyResp.notifications, "get_nearby")) {
      ctx.log("error", "Battle detected after arrival - fleeing!");
      await ctx.sleep(30000);
      continue;
    }
    if (nearbyResp.result && typeof nearbyResp.result === "object") {
      // Track wildlife from nearby scan
      bot.trackNearbyPlayers(nearbyResp.result); bot.trackWildlife(nearbyResp.result); bot.trackRepeaters(nearbyResp.result);
      
      // Skip pirate flee if cloaked and ignorePirateFleeWhenCloaked is enabled
      if (!bot.isCloaked || !currentSettings.ignorePirateFleeWhenCloaked) {
        const fled = await checkAndFleeFromPirates(ctx, nearbyResp.result);
        if (fled) {
          ctx.log("error", "Pirates detected - fled, will retry");
          fledFromSystems.add(target.id);
          await ctx.sleep(30000);
          continue;
        }
      }
}
    
    // Continue to next iteration to explore this system's POIs
    continue;
  }

  clearExplorerPosition(bot.username);
};

// ── POI visit sub-routines ───────────────────────────────────

/**
 * Check if the ship has a ship scanner (i/ii/iii) installed.
 */
async function hasShipScanner(ctx: RoutineContext): Promise<boolean> {
  const { bot } = ctx;
  const shipResp = await bot.exec("get_ship");
  if (shipResp.error || !shipResp.result) return false;

  const { modules } = extractShipModules(shipResp.result);
  for (const mod of modules) {
    const checkStr = moduleHaystack(mod);
    if (checkStr.includes("ship_scanner")) return true;
  }
  return false;
}
async function* scanResourcePoi(
  ctx: RoutineContext,
  systemId: string,
  poi: SystemPOI,
): AsyncGenerator<string, void, void> {
  const { bot } = ctx;
  yield `scan_${poi.id}`;

  // If ship has a ship scanner, run a scan at this POI to detect placed mines
  if (await hasShipScanner(ctx)) {
    try {
      const scResp = await bot.exec("scan", { target_id: poi.id });
      if (!scResp.error && scResp.result && typeof scResp.result === "object") {
        const r = scResp.result as Record<string, unknown>;
        const mines = (Array.isArray(r.mines) ? r.mines : []) as Array<Record<string, unknown>>;
        const md = mines.map((m) => ({
          mine_type: (m.mine_type as string) || "",
          tier: (m.tier as number) || 0,
          count: (m.count as number) || 0,
          yours: (m.yours as number) || undefined,
        })).filter((m) => m.mine_type);
        if (md.length > 0) mapStore.updatePoiMines(systemId, poi.id, md);
      }
    } catch {
      // best-effort
    }
  }

  // Call get_poi to get resource information
  const poiResp = await bot.exec("get_poi", { poi_id: poi.id });

  // Check for battle after get_poi
  if (await checkBattleAfterCommand(ctx, poiResp.notifications, "get_poi")) {
    ctx.log("combat", "Battle detected at POI scan - fleeing!");
    await ctx.sleep(5000);
    return;
  }

  if (poiResp.error) {
    ctx.log("error", `get_poi failed for ${poi.name}: ${poiResp.error.message}`);
    mapStore.markExplored(systemId, poi.id);
    return;
  }

  // Parse resource data from response
  const result = poiResp.result as Record<string, unknown>;
  const poiData = result?.poi as Record<string, unknown> | undefined;
       const resources = (
    Array.isArray(result?.resources) ? result.resources :
    Array.isArray(poiData?.resources) ? poiData.resources :
    []
  ) as Array<Record<string, unknown>>;

  const mines = (
    Array.isArray(result?.mines) ? result.mines :
    Array.isArray(poiData?.mines) ? poiData.mines :
    []
  ) as Array<Record<string, unknown>>;
  const mineData = mines.map((m) => ({
    mine_type: (m.mine_type as string) || "",
    tier: (m.tier as number) || 0,
    count: (m.count as number) || 0,
    yours: (m.yours as number) || undefined,
  })).filter((m) => m.mine_type);

  // Register/update the POI in mapstore with full data from get_poi
  // This captures hidden POIs that aren't in get_system response
  if (poiData) {
    const resourceData = resources.map((r) => ({
      resource_id: (r.resource_id as string) || "",
      name: (r.name as string) || (r.resource_id as string) || "",
      richness: (r.richness as number) || 0,
      remaining: (r.remaining as number) || 0,
      max_remaining: (r.max_remaining as number) || 0,
      depletion_percent: (r.depletion_percent as number) || 100,
      supported_power: (r.supported_power as number) || 0,
    }));

    mapStore.registerPoiFromScan(systemId, {
      id: (poiData.id as string) || poi.id,
      name: (poiData.name as string) || poi.name,
      type: (poiData.type as string) || poi.type,
       hidden: poiData.hidden as boolean | undefined,
       reveal_difficulty: poiData.reveal_difficulty as number | undefined,
       resources: resourceData.length > 0 ? resourceData : undefined,
       mines: mineData.length > 0 ? mineData : undefined,
     });

    // Log discovered resources
    if (resourceData.length > 0) {
      const resourceNames = resourceData.map(r => r.name).join(", ");
      const hiddenTag = poiData.hidden ? " [HIDDEN]" : "";
      ctx.log("exploration", `Scanned${hiddenTag} ${poi.name}: ${resourceNames}`);
    } else {
      const hiddenTag = poiData.hidden ? " [HIDDEN]" : "";
      ctx.log("info", `Scanned${hiddenTag} ${poi.name}: no resources found`);
    }
  } else if (resources.length > 0) {
    // Fallback if poi object not present but resources are
    const resourceData = resources.map((r) => ({
      resource_id: (r.resource_id as string) || "",
      name: (r.name as string) || (r.resource_id as string) || "",
      richness: (r.richness as number) || 0,
      remaining: (r.remaining as number) || 0,
      max_remaining: (r.max_remaining as number) || 0,
      depletion_percent: (r.depletion_percent as number) || 100,
      supported_power: (r.supported_power as number) || 0,
    }));

    // Store resource data in map
    mapStore.updatePoiResources(systemId, poi.id, resourceData);

    // Store mine data in map
    if (mineData.length > 0) mapStore.updatePoiMines(systemId, poi.id, mineData);

    // Log discovered resources
    const resourceNames = resourceData.map(r => r.name).join(", ");
    ctx.log("exploration", `Scanned ${poi.name}: ${resourceNames}`);
  } else {
    ctx.log("info", `Scanned ${poi.name}: no resources found`);
  }

  mapStore.markExplored(systemId, poi.id);
}

/** Capture placed mines at a POI via get_poi when a ship scanner is installed. */
async function captureMinesAtPoi(ctx: RoutineContext, systemId: string, poiId: string): Promise<void> {
  const { bot } = ctx;
  if (!(await hasShipScanner(ctx))) return;
  // Also perform a scan command at the POI (requires ship scanner) to detect placed mines
  try {
    const scanResp = await bot.exec("scan", { target_id: poiId });
    if (!scanResp.error && scanResp.result && typeof scanResp.result === "object") {
      const r = scanResp.result as Record<string, unknown>;
      const mines = (Array.isArray(r.mines) ? r.mines : []) as Array<Record<string, unknown>>;
      const md = mines.map((m) => ({
        mine_type: (m.mine_type as string) || "",
        tier: (m.tier as number) || 0,
        count: (m.count as number) || 0,
        yours: (m.yours as number) || undefined,
      })).filter((m) => m.mine_type);
      if (md.length > 0) mapStore.updatePoiMines(systemId, poiId, md);
    }
  } catch {
    // best-effort
  }
  const poiResp = await bot.exec("get_poi", { poi_id: poiId });
  if (poiResp.error || !poiResp.result || typeof poiResp.result !== "object") return;
  const result = poiResp.result as Record<string, unknown>;
  const poiData = result.poi as Record<string, unknown> | undefined;
  const mines = (
    Array.isArray(result.mines) ? result.mines :
    Array.isArray(poiData?.mines) ? poiData.mines :
    []
  ) as Array<Record<string, unknown>>;
  const md = mines.map((m) => ({
    mine_type: (m.mine_type as string) || "",
    tier: (m.tier as number) || 0,
    count: (m.count as number) || 0,
    yours: (m.yours as number) || undefined,
  })).filter((m) => m.mine_type);
  if (md.length > 0) mapStore.updatePoiMines(systemId, poiId, md);
}
async function hasFactionTradeIntelFacility(ctx: RoutineContext, stationId: string): Promise<boolean> {
  const { bot } = ctx;
  const poiResp = await bot.exec("get_poi", { poi_id: stationId });
  if (poiResp.error || !poiResp.result) return false;
  
  const result = poiResp.result as Record<string, unknown>;
  const base = (result.base as Record<string, unknown>) || {};
  const facilities = (base.facilities as string[]) || [];
  
  return facilities.includes("faction_trade_intel");
}

/** Submit market price observations to the faction's trade ledger. */
async function submitTradeIntel(
  ctx: RoutineContext,
  systemId: string,
  stationPoiId: string,
  stationName: string,
  items: Array<Record<string, unknown>>,
): Promise<void> {
  const { bot } = ctx;
  
  const stationsPayload = [{
    base_id: stationPoiId,
    station_name: stationName,
    items: items.map(item => {
      const buyOrders = ((item.buy_orders as Array<Record<string, unknown>>) || []).map((order: Record<string, unknown>) => ({
        price: (order.price_each as number) || (order.price as number) || 0,
        quantity: (order.quantity as number) || 0,
      })).filter((order: { price: number; quantity: number }) => order.price > 0 && order.quantity > 0);

      const sellOrders = ((item.sell_orders as Array<Record<string, unknown>>) || []).map((order: Record<string, unknown>) => ({
        price: (order.price_each as number) || (order.price as number) || 0,
        quantity: (order.quantity as number) || 0,
      })).filter((order: { price: number; quantity: number }) => order.price > 0 && order.quantity > 0);

      const bestBuy = buyOrders.length > 0 ? Math.max(...buyOrders.map(o => o.price)) : 0;
      const bestSell = sellOrders.length > 0 ? Math.min(...sellOrders.map(o => o.price)) : 0;
      const buyVolume = buyOrders.reduce((sum, o) => sum + o.quantity, 0);
      const sellVolume = sellOrders.reduce((sum, o) => sum + o.quantity, 0);

      return {
        item_id: (item.item_id as string) || (item.id as string) || "",
        item_name: (item.name as string) || (item.item_name as string) || "",
        best_buy: bestBuy,
        best_sell: bestSell,
        buy_volume: buyVolume,
        sell_volume: sellVolume,
      };
    }).filter((item: { item_id: string; best_buy: number; best_sell: number }) => item.item_id && (item.best_buy > 0 || item.best_sell > 0))
  }];

  if (stationsPayload[0].items.length === 0) {
    ctx.log("info", "No valid market items to submit as trade intel");
    return;
  }

  const submitResp = await bot.exec("faction_submit_trade_intel", { stations: stationsPayload });
  
  if (submitResp.error) {
    ctx.log("warn", `Failed to submit trade intel: ${submitResp.error.message}`);
  } else {
    ctx.log("info", `Submitted trade intel for ${stationsPayload[0].items.length} items to faction`);
  }
}

/** Dock at station, scan market/orders/missions, refuel. */
async function* scanStation(
  ctx: RoutineContext,
  systemId: string,
  poi: SystemPOI,
): AsyncGenerator<string, void, void> {
  const { bot } = ctx;

  // Detect placed mines at this station POI when a ship scanner is installed
  yield `scan_mines_${poi.id}`;
  await captureMinesAtPoi(ctx, systemId, poi.id);

  try {
    yield `dock_${poi.id}`;
    const dockResp = await bot.exec("dock");

    // Check for battle after dock (unlikely at station, but possible if interrupted)
    if (await checkBattleAfterCommand(ctx, dockResp.notifications, "dock")) {
      ctx.log("combat", "Battle detected during docking - fleeing!");
      await ctx.sleep(3000);
      return;
    }

    if (dockResp.error && !dockResp.error.message.includes("already")) {
      ctx.log("error", `Dock failed at ${poi.name}: ${dockResp.error.message}`);
      return;
    }
    bot.docked = true;

    await collectFromStorage(ctx);

    // Complete active missions (while cargo still intact from exploration)
    const stationSettings = getExplorerSettings(bot.username);
    if (stationSettings.acceptMissions) {
      yield `complete_missions_${poi.id}`;
      await completeActiveMissions(ctx);
    }

    // Scan market, orders, missions — collect stats for summary
    yield `scan_${poi.id}`;
    let marketCount = 0;
    let missionCount = 0;

    const marketResp = await bot.exec("view_market");

    // Check for battle after view_market
    if (await checkBattleAfterCommand(ctx, marketResp.notifications, "view_market")) {
      ctx.log("combat", "Battle detected during market scan - fleeing!");
      await ctx.sleep(5000);
      return;
    }

    if (marketResp.result && typeof marketResp.result === "object") {
      mapStore.updateMarket(systemId, poi.id, marketResp.result as Record<string, unknown>);
      const result = marketResp.result as Record<string, unknown>;
      const items = (
        Array.isArray(result) ? result :
        Array.isArray(result.items) ? result.items :
        Array.isArray(result.market) ? result.market :
        []
      ) as Array<Record<string, unknown>>;
      marketCount = items.length;

      // Extract detailed order book data from view_market response and save to marketDetails.json
      if (items.length > 0) {
        const observations: MarketItemObservation[] = [];

        ctx.log("info", `Saving detailed market data for ${items.length} items...`);

        for (const item of items) {
          const itemId = (item.item_id as string) || (item.id as string) || "";
          const itemName = (item.name as string) || (item.item_name as string) || itemId;

          if (!itemId) continue;

          let buyOrders = ((item.buy_orders as Array<Record<string, unknown>>) || []).map(order => ({
            price: (order.price_each as number) || (order.price as number) || 0,
            quantity: (order.quantity as number) || 0,
          })).filter(order => order.price > 0 && order.quantity > 0);

          let sellOrders = ((item.sell_orders as Array<Record<string, unknown>>) || []).map(order => ({
            price: (order.price_each as number) || (order.price as number) || 0,
            quantity: (order.quantity as number) || 0,
          })).filter(order => order.price > 0 && order.quantity > 0);

          // Stricter check: if buy orders and sell orders appear swapped (max buy < min sell), correct it
          if (buyOrders.length > 0 && sellOrders.length > 0) {
            const maxBuy = Math.max(...buyOrders.map(o => o.price));
            const minSell = Math.min(...sellOrders.map(o => o.price));
            if (maxBuy < minSell) {
              ctx.log("warn", `Detected potentially swapped buy/sell orders for ${itemName} at ${poi.name} — correcting`);
              [buyOrders, sellOrders] = [sellOrders, buyOrders];
            }
          }

          observations.push({ itemId, itemName, buyOrders, sellOrders });
        }

        // Memory-only upsert; marketDetailsStore persists on its 2-min cadence
        // (and on shutdown) instead of rewriting the whole ~10MB file here.
        const isMobileCapital =
          poi.id === "frontier_station" ||
          poi.id === "mobile_capital" ||
          poi.id === "mobile_capitol";
        const stationKey = isMobileCapital ? "frontier_station" : poi.id;

        if (isMobileCapital) {
          marketDetailsStore.clearStation(systemId, "frontier_station");
          marketDetailsStore.clearStation(systemId, "mobile_capital");
          marketDetailsStore.clearStation(systemId, "mobile_capitol");
        } else {
          marketDetailsStore.clearStation(systemId, stationKey);
        }

        const detailsUpdated = marketDetailsStore.upsertItems(systemId, stationKey, poi.name, observations) > 0;

        if (detailsUpdated) {
          ctx.log("info", `Recorded detailed market data for ${items.length} items`);

          // Submit trade intel to faction if station has the facility
          const hasTradeIntel = await hasFactionTradeIntelFacility(ctx, poi.id);
          if (hasTradeIntel) {
            yield "submit_trade_intel";
            await submitTradeIntel(ctx, systemId, poi.id, poi.name, items);
          }
        }
      }
    }

    const missionsResp = await bot.exec("get_missions");

    // Check for battle after get_missions
    if (await checkBattleAfterCommand(ctx, missionsResp.notifications, "get_missions")) {
      ctx.log("combat", "Battle detected during mission scan - fleeing!");
      await ctx.sleep(5000);
      return;
    }

    if (missionsResp.result && typeof missionsResp.result === "object") {
      const mData = missionsResp.result as Record<string, unknown>;
      const missions = (
        Array.isArray(mData) ? mData :
        Array.isArray(mData.missions) ? mData.missions :
        Array.isArray(mData.available) ? mData.available :
        Array.isArray(mData.available_missions) ? mData.available_missions :
        []
      ) as Array<Record<string, unknown>>;
      if (missions.length > 0) {
        mapStore.updateMissions(systemId, poi.id, missions);
        missionCount = missions.length;

        // Save raw mission data for collection with deduplication
        const rawMissions = loadRawMissions();
        let newMissions = 0;
        let updatedMissions = 0;

        for (const mission of missions) {
          const missionId = (mission.mission_id as string) || (mission.id as string) || "";
          if (!missionId) continue;

          const stationInfo = {
            systemId,
            stationPoiId: poi.id,
            stationName: poi.name,
            lastSeen: now(),
          };

          if (rawMissions.missions[missionId]) {
            // Mission already exists, check if this station is already recorded
            const existing = rawMissions.missions[missionId];
            const stationExists = existing.stations.some(s =>
              s.systemId === systemId && s.stationPoiId === poi.id
            );

            if (!stationExists) {
              existing.stations.push(stationInfo);
              updatedMissions++;
            }

            // Update last seen globally
            existing.lastSeen = now();
          } else {
            // New mission
            rawMissions.missions[missionId] = {
              missionId,
              data: mission,
              stations: [stationInfo],
              firstSeen: now(),
              lastSeen: now(),
            };
            newMissions++;
          }
        }

        if (newMissions > 0 || updatedMissions > 0) {
          saveRawMissions(rawMissions);
          const updateMsg = [];
          if (newMissions > 0) updateMsg.push(`${newMissions} new`);
          if (updatedMissions > 0) updateMsg.push(`${updatedMissions} updated`);
          ctx.log("info", `Collected raw mission data: ${updateMsg.join(", ")} at ${poi.name} (${missions.length} total available)`);
        }
      }
    }

    // Station scan summary
    const scanParts: string[] = [];
    if (marketCount > 0) scanParts.push(`${marketCount} market items`);
    if (missionCount > 0) scanParts.push(`${missionCount} missions`);
    ctx.log("info", `Scanned ${poi.name}: ${scanParts.length > 0 ? scanParts.join(", ") : "empty station"}`);

    // Refuel
    yield `refuel_${poi.id}`;
    await bot.refreshShip();
    const stationFuel = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
    if (stationFuel < 90) {
      await tryRefuel(ctx);
    }

    // Deposit non-fuel cargo to station storage
    yield `deposit_${poi.id}`;
    const depositedItems: string[] = [];
    const cargoResp = await bot.exec("get_cargo");
    if (cargoResp.result && typeof cargoResp.result === "object") {
      const cResult = cargoResp.result as Record<string, unknown>;
      const cargoItems = (
        Array.isArray(cResult) ? cResult :
        Array.isArray(cResult.items) ? cResult.items :
        Array.isArray(cResult.cargo) ? cResult.cargo :
        []
      ) as Array<Record<string, unknown>>;

      for (const item of cargoItems) {
        const itemId = (item.item_id as string) || "";
        const quantity = (item.quantity as number) || 0;
        if (!itemId || quantity <= 0) continue;
        const lower = itemId.toLowerCase();
        if (lower.includes("fuel") || lower.includes("energy_cell")) continue;

        const displayName = (item.name as string) || itemId;
        await bot.exec("deposit_items", { item_id: itemId, quantity });
        depositedItems.push(`${quantity}x ${displayName}`);
        yield "depositing";
      }
    }
    if (depositedItems.length > 0) {
      ctx.log("trade", `Deposited ${depositedItems.join(", ")} to storage`);
    }

    // Accept new exploration missions before leaving
    if (stationSettings.acceptMissions) {
      yield `accept_missions_${poi.id}`;
      await checkAndAcceptMissions(ctx);
    }

    // Browse ships for sale while docked
    yield `browse_ships_${poi.id}`;
    const browseResp = await bot.exec("browse_ships");

    // Check for battle after browse_ships
    if (await checkBattleAfterCommand(ctx, browseResp.notifications, "browse_ships")) {
      ctx.log("combat", "Battle detected during ship browsing - fleeing!");
      await ctx.sleep(5000);
      return;
    }

    if (browseResp.error) {
      ctx.log("error", `browse_ships failed: ${browseResp.error.message}`);
    } else if (browseResp.result && typeof browseResp.result === "object") {
      const result = browseResp.result as Record<string, unknown>;
      const listings = (
        Array.isArray(result.listings) ? result.listings : []
      ) as Array<Record<string, unknown>>;

      if (listings.length > 0) {
        updateShipListings(systemId, poi.id, poi.name, listings, ctx.log);
      }
    }

    // Undock
    yield `undock_${poi.id}`;
    const undockResp = await bot.exec("undock");

    // Check for battle after undock
    if (await checkBattleAfterCommand(ctx, undockResp.notifications, "undock")) {
      ctx.log("combat", "Battle detected during undock - fleeing!");
      await ctx.sleep(5000);
      return;
    }

    bot.docked = false;

  } finally {
    mapStore.markExplored(systemId, poi.id);
  }
}

/** Visit a non-minable, non-station POI — check what's nearby. */
/**
 * Extract faint signatures (creature hints) from a survey_system result.
 * Returns [] when the survey produced none or the result is malformed.
 */
function extractFaintSignatures(surveyResult: Record<string, unknown> | undefined): FaintSignature[] {
  if (!surveyResult || typeof surveyResult !== "object") return [];
  const raw = Array.isArray(surveyResult.faint_signatures) ? surveyResult.faint_signatures : [];
  return (raw as Array<Record<string, unknown>>)
    .filter((s) => s && (s.hint || s.type))
    .map((s) => ({
      type: (s.type as string) || "",
      hint: (s.hint as string) || "",
      difficulty: (s.difficulty as string) || undefined,
    }));
}

/**
 * Map faint signatures from a survey to candidate POIs in the current system.
 * A signature's `type` is matched against POI types first (exact, then
 * substring both ways); failing that, the free-text `hint` is scanned for a
 * POI name or any POI-type keyword. Returns the unique POIs best matched by
 * each signature.
 */
function findPoisFromFaintSignatures(
  signatures: FaintSignature[],
  pois: SystemPOI[],
): SystemPOI[] {
  const result: SystemPOI[] = [];
  const seen = new Set<string>();

  for (const sig of signatures) {
    if (!sig.hint && !sig.type) continue;
    const match = matchFaintSignatureToPoi(sig, pois);
    if (match && !seen.has(match.id)) {
      seen.add(match.id);
      result.push(match);
    }
  }
  return result;
}

function matchFaintSignatureToPoi(sig: FaintSignature, pois: SystemPOI[]): SystemPOI | null {
  const type = (sig.type || "").toLowerCase().trim();
  if (type) {
    const exact = pois.find((p) => p.type.toLowerCase() === type);
    if (exact) return exact;
    const partial = pois.find(
      (p) => p.type.toLowerCase().includes(type) || type.includes(p.type.toLowerCase()),
    );
    if (partial) return partial;
  }

  const hint = (sig.hint || "").toLowerCase();
  if (hint) {
    const byName = pois.find(
      (p) => hint.includes(p.name.toLowerCase()) || p.name.toLowerCase().includes(hint),
    );
    if (byName) return byName;

    for (const p of pois) {
      const words = p.type.toLowerCase().split(/[_\s-]+/).filter((w) => w.length > 2);
      if (words.some((w) => hint.includes(w))) return p;
    }
  }
  return null;
}

async function* visitOtherPoi(
  ctx: RoutineContext,
  systemId: string,
  poi: SystemPOI,
  fledFromSystems: Set<string>,
): AsyncGenerator<string, void, void> {
  const { bot } = ctx;

  yield `scan_${poi.id}`;
  const nearbyResp = await bot.exec("get_nearby");

  // Check for battle notifications first
  if (await checkBattleAfterCommand(ctx, nearbyResp.notifications, "get_nearby")) {
    ctx.log("combat", "Battle detected at POI - fleeing!");
    await ctx.sleep(5000);
    return;
  }

  if (nearbyResp.result && typeof nearbyResp.result === "object") {
    const nr = nearbyResp.result as Record<string, unknown>;
    const objects = (nr.objects || nr.results || nr.ships || nr.players || []) as unknown[];
    if (objects.length > 0) {
      ctx.log("info", `Visited ${poi.name}: ${objects.length} objects nearby`);
    }

    // Track player names from nearby scan
    bot.trackNearbyPlayers(nearbyResp.result);
    bot.trackNearbyPlayers(nearbyResp.result); bot.trackWildlife(nearbyResp.result); bot.trackRepeaters(nearbyResp.result);

    // Check for pirates and flee if detected (skip if cloaked and ignorePirateFleeWhenCloaked is enabled)
    const { checkAndFleeFromPirates } = await import("./common.js");
    const settings = getExplorerSettings(bot.username);
    if (!bot.isCloaked || !settings.ignorePirateFleeWhenCloaked) {
      const fled = await checkAndFleeFromPirates(ctx, nearbyResp.result);
      if (fled) {
        // We've fled - mark this system as hostile and abort this POI scan
        fledFromSystems.add(systemId);
        return;
      }
    }
  }

  // Detect placed mines at this POI when a ship scanner is installed
  await captureMinesAtPoi(ctx, systemId, poi.id);

  mapStore.markExplored(systemId, poi.id);
}

// ── Deep Core Scan routine ───────────────────────────────────

/**
 * Deep core scan mode — visits known hidden POIs to refresh their resource data.
 * Requires deep core survey scanner module to access hidden POIs.
 * Focuses on re-scanning hidden POIs that contain valuable deep core ores.
 */
async function* deepCoreScanRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;
  const visitedHiddenPois = new Set<string>(); // Track visited hidden POIs this cycle
  const path: string[] = []; // Track the path of systems visited
  let lastSystem: string | null = null;

  // ── Check for deep core survey scanner ──
  const scannerCap = await hasDeepCoreSurveyScanner(ctx);
  if (!scannerCap) {
    ctx.log("error", "Deep core scan mode requires a deep core survey scanner module!");
    ctx.log("error", "Please equip a deep core survey scanner and try again.");
    await ctx.sleep(30000);
    return;
  }

  ctx.log("system", "Deep Core Scan mode — refreshing known hidden POIs...");

  // Initialize path with current system
  await bot.refreshLocation();
  if (path.length === 0 && bot.system) {
    path.push(bot.system);
  }

  // ── Startup: dock at local station to clear cargo & refuel ──
  yield "startup_prep";
  await bot.refreshLocation();
  const { pois: startPois } = await getSystemInfo(ctx);
  const startStation = findStation(startPois);
  if (startStation) {
    ctx.log("system", `Startup: docking at ${startStation.name} to clear cargo & refuel...`);

    if (bot.poi !== startStation.id) {
      await ensureUndocked(ctx);
      const tResp = await bot.exec("travel", { target_poi: startStation.id });
      if (tResp.error && !tResp.error.message.includes("already")) {
        ctx.log("error", `Could not reach station: ${tResp.error.message}`);
      }
    }

    if (!bot.docked) {
      const dResp = await bot.exec("dock");
      if (!dResp.error || dResp.error.message.includes("already")) {
        bot.docked = true;
      }
    }

    if (bot.docked) {
      await collectFromStorage(ctx);

      // Load fuel cells to max cargo (deep core scans involve long trips between hidden POIs)
      const startupSettings = getExplorerSettings(bot.username);
      if (startupSettings.loadFuelCellsAtHome) {
        yield "startup_load_fuel_cells";
        await loadFuelCellsToMax(ctx);
      }

      yield "startup_refuel";
      await tryRefuel(ctx);
      await bot.refreshShip();
      const startFuel = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
      ctx.log("system", `Startup complete — Fuel: ${startFuel}% | Cargo: ${bot.cargo}/${bot.cargoMax}`);
    }
  }

  while (bot.state === "running") {
    // ── Death recovery ──
    const alive = await detectAndRecoverFromDeath(ctx);
    if (!alive) { await ctx.sleep(30000); continue; }

    await ensureAutoCloak(ctx, getExplorerSettings(bot.username).autoCloak);

    // ── Battle check ──
    if (bot.isInBattle()) {
      ctx.log("combat", "[WebSocket] Battle detected via WebSocket - fleeing immediately!");
      if (await checkAndFleeFromBattle(ctx, "deep_core_scan")) {
        await ctx.sleep(5000);
        continue;
      }
    }

    if (await checkAndFleeFromBattle(ctx, "deep_core_scan")) {
      await ctx.sleep(5000);
      continue;
    }

    // ── Re-check mode after recovery ──
    const modeCheck = getExplorerSettings(bot.username);
    if (modeCheck.mode !== "deep_core_scan") {
      ctx.log("system", `Mode changed to ${modeCheck.mode} — switching routines...`);
      if (modeCheck.mode === "trade_update") {
        yield* tradeUpdateRoutine(ctx);
      }
      return;
    }

    // ── Find hidden POIs that need scanning ──
    yield "find_hidden_pois";

    // ── Check fuel cell depletion — return to home base if enabled and out of fuel cells ──
    // Runs before the per-POI refuel gate so a stranded bot returns home instead of looping.
    if (modeCheck.returnToHomeOnFuelCellDepletion) {
      const fuelCellCheck = await checkFuelCellInventory(ctx);
      if (fuelCellCheck.totalFuelCells < 3) {
        ctx.log("system", `Fuel cells almost depleted (${fuelCellCheck.totalFuelCells} remaining) — returning to home base to restock`);
        yield "return_to_home_fuel_cells";
        const returned = await returnToHomeBaseForFuelCells(ctx);
        if (returned) {
          await bot.refreshLocation();
          ctx.log("info", `Returned to home base — continuing deep core scan`);
          continue;
        }
      }
    }
    const hiddenPois = findHiddenPoisToScan(ctx);

    if (hiddenPois.length === 0) {
      ctx.log("info", "No hidden POIs found to scan — run explorer mode first to discover them!");
      await ctx.sleep(30000);
      continue;
    }

    ctx.log("info", `Found ${hiddenPois.length} hidden POI(s) to scan`);

    // ── Visit each hidden POI ──
    for (const hiddenPoi of hiddenPois) {
      if (bot.state !== "running") break;

      // ── Navigate to target system if needed ──
      yield "fuel_check";
      const fueled = await ensureFueled(ctx, FUEL_SAFETY_PCT);
      if (!fueled) {
        ctx.log("error", "Cannot refuel — waiting 30s...");
        await ctx.sleep(30000);
        continue;
      }

      if (hiddenPoi.systemId !== bot.system) {
        yield "navigate";
        await ensureUndocked(ctx);
        const blacklist = getEffectiveSystemBlacklist(bot);
        // Skip blacklisted systems (persistent + temporary) unless cloaked
        const settings = getExplorerSettings(bot.username);
        if (!bot.isCloaked && (blacklist.some(b => b.toLowerCase() === hiddenPoi.systemId.toLowerCase()) || isTemporarilyBlacklisted(hiddenPoi.systemId))) {
          ctx.log("info", `Skipping blacklisted system: ${hiddenPoi.systemName}`);
          continue;
        }
        const arrived = await navigateToSystem(ctx, hiddenPoi.systemId, { fuelThresholdPct: FUEL_SAFETY_PCT, hullThresholdPct: 30, skipBlacklist: settings.ignoreBlacklistWhenCloaked && bot.isCloaked });
        if (!arrived) {
          ctx.log("error", `Could not reach ${hiddenPoi.systemName} — skipping POI`);
          continue;
        }
        path.push(hiddenPoi.systemId); // Track the arrived system in path
        lastSystem = bot.system;
      }

      if (bot.state !== "running") break;

      // ── Survey system to reveal hidden POIs ──
      yield "survey_system";
      const surveyResp = await bot.exec("survey_system");

      if (await checkBattleAfterCommand(ctx, surveyResp.notifications, "survey_system")) {
        ctx.log("combat", "Battle detected during survey - fleeing!");
        await ctx.sleep(5000);
        continue;
      }

      if (!surveyResp.error) {
        ctx.log("info", `Surveyed ${bot.system} — hidden POIs should now be accessible`);
        bot.trackSurveyWildlife(surveyResp.result);
      } else {
        const msg = surveyResp.error.message.toLowerCase();
        if (!msg.includes("already") && !msg.includes("cooldown")) {
          ctx.log("info", `Survey: ${surveyResp.error.message}`);
        }
      }

      // ── Travel to hidden POI ──
      yield "travel_to_poi";
      await ensureUndocked(ctx);
      const tResp = await bot.exec("travel", { target_poi: hiddenPoi.poiId });

      if (await checkBattleAfterCommand(ctx, tResp.notifications, "travel")) {
        ctx.log("combat", "Battle detected during travel - fleeing!");
        await ctx.sleep(5000);
        continue;
      }

      if (tResp.error) {
        const errMsg = tResp.error.message.toLowerCase();
        // CRITICAL: Check for battle interrupt error
        if (tResp.error.code === "battle_interrupt" || errMsg.includes("interrupted by battle") || errMsg.includes("interrupted by combat")) {
          ctx.log("combat", `Travel to hidden POI interrupted by battle! ${tResp.error.message} - fleeing!`);
          await fleeFromBattle(ctx);
          await ctx.sleep(5000);
          continue;
        }
        ctx.log("error", `Travel to ${hiddenPoi.poiName} failed: ${tResp.error.message}`);
        continue;
      }
      bot.poi = hiddenPoi.poiId;

      // ── Scan the hidden POI ──
      yield `scan_${hiddenPoi.poiId}`;
      const poiResp = await bot.exec("get_poi", { poi_id: hiddenPoi.poiId });

      if (await checkBattleAfterCommand(ctx, poiResp.notifications, "get_poi")) {
        ctx.log("combat", "Battle detected at POI scan - fleeing!");
        await ctx.sleep(5000);
        continue;
      }

      if (poiResp.error) {
        ctx.log("error", `get_poi failed for ${hiddenPoi.poiName}: ${poiResp.error.message}`);
        continue;
      }

      // Parse and update mapstore with POI data
      const result = poiResp.result as Record<string, unknown>;
      const poiData = result?.poi as Record<string, unknown> | undefined;
      const resources = (
        Array.isArray(result?.resources) ? result.resources :
        Array.isArray(poiData?.resources) ? poiData.resources :
        []
      ) as Array<Record<string, unknown>>;

      const hiddenMines = (
        Array.isArray(result?.mines) ? result.mines :
        Array.isArray(poiData?.mines) ? poiData.mines :
        []
      ) as Array<Record<string, unknown>>;
      const hiddenMineData = hiddenMines.map((m) => ({
        mine_type: (m.mine_type as string) || "",
        tier: (m.tier as number) || 0,
        count: (m.count as number) || 0,
        yours: (m.yours as number) || undefined,
      })).filter((m) => m.mine_type);

      if (poiData) {
        const resourceData = resources.map((r) => ({
          resource_id: (r.resource_id as string) || "",
          name: (r.name as string) || (r.resource_id as string) || "",
          richness: (r.richness as number) || 0,
          remaining: (r.remaining as number) || 0,
          max_remaining: (r.max_remaining as number) || 0,
          depletion_percent: (r.depletion_percent as number) || 100,
        }));

        mapStore.registerPoiFromScan(hiddenPoi.systemId, {
          id: (poiData.id as string) || hiddenPoi.poiId,
          name: (poiData.name as string) || hiddenPoi.poiName,
          type: (poiData.type as string) || hiddenPoi.poiType,
           hidden: true,
           reveal_difficulty: poiData.reveal_difficulty as number | undefined,
           resources: resourceData.length > 0 ? resourceData : undefined,
           mines: hiddenMineData.length > 0 ? hiddenMineData : undefined,
         });

        if (resourceData.length > 0) {
          const resourceNames = resourceData.map(r => r.name).join(", ");
          ctx.log("exploration", `🎯 Scanned hidden POI ${hiddenPoi.poiName}: ${resourceNames}`);
        } else {
          ctx.log("info", `Scanned hidden POI ${hiddenPoi.poiName}: no resources found`);
        }
      }

      visitedHiddenPois.add(`${hiddenPoi.systemId}:${hiddenPoi.poiId}`);
      mapStore.markExplored(hiddenPoi.systemId, hiddenPoi.poiId);

      // ── Check cargo — if full with non-fuel-cell items, return home to deposit ──
      await bot.refreshCargo();
      if (bot.cargoMax > 0 && bot.cargo >= bot.cargoMax) {
        // Check if cargo is full of only fuel cells (intentional for exploration)
        const cargoResp = await bot.exec("get_cargo");
        let isOnlyFuelCells = true;
        let fuelCellCount = 0;
        if (cargoResp.result && typeof cargoResp.result === "object") {
          const cResult = cargoResp.result as Record<string, unknown>;
          const cargoItems = (
            Array.isArray(cResult) ? cResult :
            Array.isArray(cResult.items) ? (cResult.items as Array<Record<string, unknown>>) :
            Array.isArray(cResult.cargo) ? (cResult.cargo as Array<Record<string, unknown>>) :
            []
          );
          for (const item of cargoItems) {
            const itemId = (item.item_id as string) || "";
            const quantity = (item.quantity as number) || 0;
            if (!itemId.toLowerCase().includes("fuel_cell")) {
              isOnlyFuelCells = false;
              break;
            }
            fuelCellCount += quantity;
          }
        }

        if (!isOnlyFuelCells) {
          yield "deposit_cargo";
          await depositCargoAtHome(ctx, { fuelThresholdPct: FUEL_SAFETY_PCT, hullThresholdPct: 30 });
        } else {
          ctx.log("info", `Cargo full with fuel cells (${fuelCellCount} fuel cells, ${bot.cargo}/${bot.cargoMax} cargo) — continuing exploration`);
        }
      }
    }

    // ── Check skills ──
    yield "check_skills";
    await bot.checkSkills();

    // ── Cycle complete — restart ──
    await bot.refreshShip();
    const cycleFuel = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
    ctx.log("info", `Deep core scan cycle done — visited ${visitedHiddenPois.size} POI(s), ${bot.credits} cr, ${cycleFuel}% fuel`);
    visitedHiddenPois.clear(); // Reset for next cycle
    await ctx.sleep(5000);
  }
}

/**
 * Find all hidden POIs that need scanning across all known systems.
 * Returns POIs sorted by staleness (oldest first).
 */
function findHiddenPoisToScan(ctx: RoutineContext): Array<{
  systemId: string;
  systemName: string;
  poiId: string;
  poiName: string;
  poiType: string;
  staleMins: number;
}> {
  const allSystems = mapStore.getAllSystems();
  const hiddenPois: Array<{
    systemId: string;
    systemName: string;
    poiId: string;
    poiName: string;
    poiType: string;
    staleMins: number;
  }> = [];

  const staleThreshold = Date.now() - RESOURCE_REFRESH_MINS * 60 * 1000;

  for (const [sysId, sys] of Object.entries(allSystems)) {
    // Skip pirate systems
    if (isPirateSystem(sysId)) continue;

    for (const poi of sys.pois) {
      // Only include hidden POIs
      if (!poi.hidden) continue;

      // Check how stale the data is
      let oldestMins = Infinity;
      if (poi.last_updated) {
        const mins = (Date.now() - new Date(poi.last_updated).getTime()) / 60000;
        oldestMins = mins;
      }

      // Skip if recently scanned
      if (oldestMins < RESOURCE_REFRESH_MINS) continue;

      hiddenPois.push({
        systemId: sysId,
        systemName: sys.name,
        poiId: poi.id,
        poiName: poi.name,
        poiType: poi.type,
        staleMins: oldestMins,
      });
    }
  }

  // Sort by staleness (oldest first)
  hiddenPois.sort((a, b) => b.staleMins - a.staleMins);

  return hiddenPois;
}

/**
 * Check if the ship has a deep core survey scanner equipped.
 * Reused from miner.ts — checks ship modules for scanner.
 */
async function hasDeepCoreSurveyScanner(ctx: RoutineContext): Promise<boolean> {
  const { bot } = ctx;
  const shipResp = await bot.exec("get_ship");
  if (shipResp.error || !shipResp.result) return false;

  const { modules } = extractShipModules(shipResp.result);

  for (const mod of modules) {
    const checkStr = moduleHaystack(mod);
    if (checkStr.includes("deep_core_survey_scanner") ||
        checkStr.includes("deep core survey scanner") ||
        checkStr.includes("deep_core_detection")) {
      return true;
    }
  }
  return false;
}

// ── Trade Update routine ─────────────────────────────────────

/**
 * Trade update mode — cycles through known systems with stations,
 * refreshing market/orders/missions data. Stays in known space.
 */
async function* tradeUpdateRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;
  const fledFromSystems = new Set<string>();
  const path: string[] = [];

  await bot.refreshStatus();
  const homeSystem = bot.system;
  if (homeSystem) {
    path.push(homeSystem);
  }

  ctx.log("system", "Trade Update mode — cycling known stations to refresh market data...");

  // ── Startup: dock, refuel, deposit cargo ──
  yield "startup_prep";
  const { pois: startPois } = await getSystemInfo(ctx);
  const startStation = findStation(startPois);
  if (startStation) {
    if (bot.poi !== startStation.id) {
      await ensureUndocked(ctx);
      await bot.exec("travel", { target_poi: startStation.id });
    }
    await ensureDocked(ctx);
    await collectFromStorage(ctx);

    // Load fuel cells to max cargo (explorers don't use their inventory for anything)
    const startupSettings = getExplorerSettings(bot.username);
    if (startupSettings.loadFuelCellsAtHome) {
      yield "startup_load_fuel_cells";
      await loadFuelCellsToMax(ctx);
    }

    await tryRefuel(ctx);
    await bot.refreshLocation();
  }

  while (bot.state === "running") {
    // ── Death recovery ──
    const alive2 = await detectAndRecoverFromDeath(ctx);
    if (!alive2) { await ctx.sleep(30000); continue; }

    // ── Battle check — if in battle, flee immediately ──
    if (await checkAndFleeFromBattle(ctx, "trade_update")) {
      await ctx.sleep(5000);
      continue;
    }

    // ── Re-check mode after recovery ──
    const modeCheck = getExplorerSettings(bot.username);
    if (modeCheck.mode !== "trade_update") {
      ctx.log("system", "Mode changed to explore — restarting as explorer...");
      break;
    }

    // ── Enable cloak if autoCloak is enabled and not already cloaked ──
    const cloakSettings = getExplorerSettings(bot.username);
    // Re-cloak whenever autoCloak is on and the cloak has been dropped (jumps
    // and battles both decloak). Replaces the old one-shot flag that never
    // re-cloaked, which left explorers exposed after a pathfinder jump.
    await ensureAutoCloak(ctx, cloakSettings.autoCloak);

    // ── Build list of known systems with stations, sorted by stalest market data ──
    yield "plan_route";

    // ── Check fuel cell depletion — return to home base if enabled and out of fuel cells ──
    // Runs before the per-station ensureFueled() gate: once the cells are gone the
    // refuel attempt fails in the field and the loop would never reach the old
    // end-of-station check, leaving the bot stranded away from home.
    const depletionSettings = getExplorerSettings(bot.username);
    if (depletionSettings.returnToHomeOnFuelCellDepletion) {
      const fuelCellCheck = await checkFuelCellInventory(ctx);
      if (fuelCellCheck.totalFuelCells < 3) {
        ctx.log("system", `Fuel cells almost depleted (${fuelCellCheck.totalFuelCells} remaining) — returning to home base to restock military fuel cells`);
        yield "return_to_home_fuel_cells";
        const returned = await returnToHomeBaseForFuelCells(ctx);
        if (returned) {
          await bot.refreshLocation();
          ctx.log("info", `Returned to home base — continuing exploration`);
          continue;
        }
      }
    }
    const allSystems = mapStore.getAllSystems();
    const stationSystems: Array<{ systemId: string; systemName: string; stationPoi: string; stationName: string; staleMins: number }> = [];

    // Get focus area settings
    const focusSettings = getExplorerSettings(bot.username);
    const focusAreaSystem = focusSettings.focusAreaSystem;
    const maxJumps = focusSettings.maxJumps;
    const blacklist = getEffectiveSystemBlacklist(bot);
    const isCloaked = bot.isCloaked;

    for (const [sysId, sys] of Object.entries(allSystems)) {
      // Skip pirate systems — they are hostile!
      if (isPirateSystem(sysId)) continue;
      // Skip blacklisted systems (persistent + temporary + fled from)
      // Unless cloaked and ignoreBlacklistWhenCloaked is enabled
      if (!isCloaked || !focusSettings.ignoreBlacklistWhenCloaked) {
        if (blacklist.some(b => b.toLowerCase() === sysId.toLowerCase())) continue;
        if (isTemporarilyBlacklisted(sysId)) continue;
        if (fledFromSystems.has(sysId)) continue;
      }

      // If focus area is set, check if this system is within range
      if (focusAreaSystem) {
        const route = mapStore.findRoute(focusAreaSystem, sysId, blacklist);
        if (!route) continue; // No route = not reachable
        const jumpsNeeded = route.length - 1; // Number of jumps = route length - 1
        if (jumpsNeeded > maxJumps) continue; // Too far from focus area
      }

      for (const poi of sys.pois) {
        if (!poi.has_base) continue;
        // Find the stalest market entry, or Infinity if no market data
        let oldestMins = Infinity;
        if (poi.market && poi.market.length > 0) {
          for (const m of poi.market) {
            if (m.last_updated) {
              const mins = (Date.now() - new Date(m.last_updated).getTime()) / 60000;
              if (mins < oldestMins) oldestMins = mins;
            }
          }
        }
        stationSystems.push({
          systemId: sysId,
          systemName: sys.name,
          stationPoi: poi.id,
          stationName: poi.name,
          staleMins: oldestMins,
        });
      }
    }

    // Sort: stalest data first (or no data = Infinity first)
    stationSystems.sort((a, b) => b.staleMins - a.staleMins);

    if (stationSystems.length === 0) {
      const focusMsg = focusAreaSystem ? ` within ${maxJumps} jumps of ${focusAreaSystem}` : '';
      ctx.log("info", `No known stations${focusMsg} — run an explorer in 'explore' mode first. Waiting 60s...`);
      await ctx.sleep(60000);
      continue;
    }

    const focusLog = focusAreaSystem ? ` (focus: ${focusAreaSystem}, max ${maxJumps} jumps)` : '';
    ctx.log("info", `Found ${stationSystems.length} known stations to update${focusLog}`);

    // ── Visit each station ──
    for (const target of stationSystems) {
      if (bot.state !== "running") break;

      // Re-check mode
      const mc = getExplorerSettings(bot.username);
      if (mc.mode !== "trade_update") {
        ctx.log("system", "Mode changed — stopping trade update loop");
        break;
      }

      // Skip if recently updated (< 15 mins)
      const freshCheck = mapStore.minutesSinceExplored(target.systemId, target.stationPoi);
      if (freshCheck < 15) {
        continue;
      }

      // ── Navigate to target system if needed ──
      yield "fuel_check";
      const fueled = await ensureFueled(ctx, FUEL_SAFETY_PCT);
      if (!fueled) {
        ctx.log("error", "Cannot refuel — waiting 30s...");
        await ctx.sleep(30000);
        continue;
      }

      if (target.systemId !== bot.system) {
        yield "navigate";
        await ensureUndocked(ctx);
        const arrived = await navigateToSystem(ctx, target.systemId, { fuelThresholdPct: FUEL_SAFETY_PCT, hullThresholdPct: 30, skipBlacklist: isCloaked && focusSettings.ignoreBlacklistWhenCloaked });
        if (!arrived) {
          ctx.log("error", `Could not reach ${target.systemName} — skipping`);
          continue;
        }
        path.push(target.systemId);
      }

      if (bot.state !== "running") break;

      // ── Travel to station POI ──
      yield "travel_to_station";
      await ensureUndocked(ctx);
      const tResp = await bot.exec("travel", { target_poi: target.stationPoi });

      // Check for battle after travel
      if (await checkBattleAfterCommand(ctx, tResp.notifications, "travel")) {
        ctx.log("combat", "Battle detected during travel - fleeing!");
        await ctx.sleep(5000);
        continue;
      }

      if (tResp.error && !tResp.error.message.includes("already")) {
        ctx.log("error", `Travel failed: ${tResp.error.message}`);
        continue;
      }
      bot.poi = target.stationPoi;

      // Check for pirates before docking
      const nearbyResp = await bot.exec("get_nearby");
      if (nearbyResp.result && typeof nearbyResp.result === "object") {
        // Track wildlife from nearby scan
        bot.trackNearbyPlayers(nearbyResp.result); bot.trackWildlife(nearbyResp.result); bot.trackRepeaters(nearbyResp.result);
        
        const tradeSettings = getExplorerSettings(bot.username);
        if (!bot.isCloaked || !tradeSettings.ignorePirateFleeWhenCloaked) {
          const fled = await checkAndFleeFromPirates(ctx, nearbyResp.result);
          if (fled) {
            ctx.log("error", "Pirates detected - fled, will retry");
            fledFromSystems.add(target.systemId);
            await ctx.sleep(30000);
            continue;
          }
        }
      }

      // ── Scavenge wrecks en route (only if enabled — unsafe near pirates) ──
      const tradeSettings = getExplorerSettings(bot.username);
      if (tradeSettings.scavengeEnabled) {
        yield "scavenge";
        const scavengeResult = await scavengeWrecks(ctx);

        // Check battle status after scavenge
        if (await checkAndFleeFromBattle(ctx, "scavenge")) {
          await ctx.sleep(5000);
          continue;
        }
      }

      // ── Dock and scan ──
      yield "scan_station";
      const sysPois = (await getSystemInfo(ctx)).pois;
      const stPoi = sysPois.find(p => p.id === target.stationPoi);
      if (stPoi) {
        yield* scanStation(ctx, target.systemId, stPoi);
      } else {
        // POI not found in live data — try docking anyway
        const dResp = await bot.exec("dock");

        // Check for battle after dock
        if (await checkBattleAfterCommand(ctx, dResp.notifications, "dock")) {
          ctx.log("combat", "Battle detected during docking - fleeing!");
          await ctx.sleep(5000);
          continue;
        }

        if (!dResp.error || dResp.error.message.includes("already")) {
          bot.docked = true;
          await collectFromStorage(ctx);

          const marketResp = await bot.exec("view_market");

          // Check for battle after view_market
          if (await checkBattleAfterCommand(ctx, marketResp.notifications, "view_market")) {
            ctx.log("combat", "Battle detected during market scan - fleeing!");
            await ctx.sleep(5000);
            continue;
          }

          if (marketResp.result && typeof marketResp.result === "object") {
            mapStore.updateMarket(target.systemId, target.stationPoi, marketResp.result as Record<string, unknown>);

            // Extract detailed order book data from view_market response and save to marketDetails.json
            const result = marketResp.result as Record<string, unknown>;
            const items = (
              Array.isArray(result) ? result :
              Array.isArray(result.items) ? result.items :
              Array.isArray(result.market) ? result.market :
              []
            ) as Array<Record<string, unknown>>;

            if (items.length > 0) {
              ctx.log("info", `Saving detailed market data for ${items.length} items...`);
              const observations: MarketItemObservation[] = [];

              for (const item of items) {
                const itemId = (item.item_id as string) || (item.id as string) || "";
                const itemName = (item.name as string) || (item.item_name as string) || itemId;

                if (!itemId) continue;

                const buyOrders = ((item.buy_orders as Array<Record<string, unknown>>) || []).map(order => ({
                  price: (order.price_each as number) || (order.price as number) || 0,
                  quantity: (order.quantity as number) || 0,
                })).filter(order => order.price > 0 && order.quantity > 0);

                const sellOrders = ((item.sell_orders as Array<Record<string, unknown>>) || []).map(order => ({
                  price: (order.price_each as number) || (order.price as number) || 0,
                  quantity: (order.quantity as number) || 0,
                })).filter(order => order.price > 0 && order.quantity > 0);

                observations.push({ itemId, itemName, buyOrders, sellOrders });
              }

              const isMobileCapital =
                target.stationPoi === "frontier_station" ||
                target.stationPoi === "mobile_capital" ||
                target.stationPoi === "mobile_capitol";
              const stationKey = isMobileCapital ? "frontier_station" : target.stationPoi;

              if (isMobileCapital) {
                marketDetailsStore.clearStation(target.systemId, "frontier_station");
                marketDetailsStore.clearStation(target.systemId, "mobile_capital");
                marketDetailsStore.clearStation(target.systemId, "mobile_capitol");
              } else {
                marketDetailsStore.clearStation(target.systemId, stationKey);
              }

              const detailsUpdated = marketDetailsStore.upsertItems(
                target.systemId, stationKey, target.stationName, observations,
              ) > 0;

              if (detailsUpdated) {
                ctx.log("info", `Recorded detailed market data for ${items.length} items`);

                // Submit trade intel to faction if station has the facility
                const hasTradeIntel = await hasFactionTradeIntelFacility(ctx, target.stationPoi);
                if (hasTradeIntel) {
                  yield "submit_trade_intel";
                  await submitTradeIntel(ctx, target.systemId, target.stationPoi, target.stationName, items);
                }
              }
            }
          }

           const missResp = await bot.exec("get_missions");

           // Check for battle after get_missions
           if (await checkBattleAfterCommand(ctx, missResp.notifications, "get_missions")) {
             ctx.log("combat", "Battle detected during mission scan - fleeing!");
             await ctx.sleep(5000);
             continue;
           }

           if (missResp.result && typeof missResp.result === "object") {
             const mData = missResp.result as Record<string, unknown>;
             const missions = (
               Array.isArray(mData) ? mData :
               Array.isArray(mData.missions) ? mData.missions :
               Array.isArray(mData.available) ? mData.available :
               []
             ) as Array<Record<string, unknown>>;
             if (missions.length > 0) mapStore.updateMissions(target.systemId, target.stationPoi, missions);
           }

          if (missResp.result && typeof missResp.result === "object") {
            const mData = missResp.result as Record<string, unknown>;
            const missions = (
              Array.isArray(mData) ? mData :
              Array.isArray(mData.missions) ? mData.missions :
              Array.isArray(mData.available) ? mData.available :
              []
            ) as Array<Record<string, unknown>>;
            if (missions.length > 0) mapStore.updateMissions(target.systemId, target.stationPoi, missions);
          }

          // Browse ships for sale if in trade_update mode
          const settings = getExplorerSettings(bot.username);
          if (settings.mode === "trade_update") {
            const browseResp = await bot.exec("browse_ships");

            // Check for battle after browse_ships
            if (await checkBattleAfterCommand(ctx, browseResp.notifications, "browse_ships")) {
              ctx.log("combat", "Battle detected during ship browsing - fleeing!");
              await ctx.sleep(5000);
              return;
            }

            if (browseResp.result && typeof browseResp.result === "object") {
              const result = browseResp.result as Record<string, unknown>;
              const listings = (
                Array.isArray(result.listings) ? result.listings : []
              ) as Array<Record<string, unknown>>;

              if (listings.length > 0) {
                updateShipListings(target.systemId, target.stationPoi, target.stationName, listings, ctx.log);
              }
            }
          }

          await tryRefuel(ctx);

          const undockResp = await bot.exec("undock");

          // Check for battle after undock
          if (await checkBattleAfterCommand(ctx, undockResp.notifications, "undock")) {
            ctx.log("combat", "Battle detected during undock - fleeing!");
            await ctx.sleep(5000);
            continue;
          }

          bot.docked = false;
          mapStore.markExplored(target.systemId, target.stationPoi);
          ctx.log("info", `Updated ${target.stationName} in ${target.systemName}`);
        }
      }

      // ── Check cargo — if full with non-fuel-cell items, return home to deposit ──
      await bot.refreshCargo();
      if (bot.cargoMax > 0 && bot.cargo >= bot.cargoMax) {
        // Check if cargo is full of only fuel cells (intentional for exploration)
        const cargoResp = await bot.exec("get_cargo");
        let isOnlyFuelCells = true;
        let fuelCellCount = 0;
        if (cargoResp.result && typeof cargoResp.result === "object") {
          const cResult = cargoResp.result as Record<string, unknown>;
          const cargoItems = (
            Array.isArray(cResult) ? cResult :
            Array.isArray(cResult.items) ? (cResult.items as Array<Record<string, unknown>>) :
            Array.isArray(cResult.cargo) ? (cResult.cargo as Array<Record<string, unknown>>) :
            []
          );
          for (const item of cargoItems) {
            const itemId = (item.item_id as string) || "";
            const quantity = (item.quantity as number) || 0;
            if (!itemId.toLowerCase().includes("fuel_cell")) {
              isOnlyFuelCells = false;
              break;
            }
            fuelCellCount += quantity;
          }
        }

        if (!isOnlyFuelCells) {
          yield "deposit_cargo";
          await depositCargoAtHome(ctx, { fuelThresholdPct: FUEL_SAFETY_PCT, hullThresholdPct: 30 });
        } else {
          ctx.log("info", `Cargo full with fuel cells (${fuelCellCount} fuel cells, ${bot.cargo}/${bot.cargoMax} cargo) — continuing exploration`);
        }
      }

      // ── Check skills ──
      yield "check_skills";
      await bot.checkSkills();

      await bot.refreshShip();
    }

    await bot.refreshShip();
    const cycleFuel = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
    ctx.log("info", `Trade update cycle done — ${stationSystems.length} stations, ${bot.credits} cr, ${cycleFuel}% fuel`);
    await ctx.sleep(5000);
  }
}

// ── Visit All Systems Routine ───────────────────────────────────

/**
 * Visit all systems mode — systematically visits every system in the galaxy
 * to update the server's visited flag and achieve 100% exploration.
 */
async function* visitAllRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;

  ctx.log("system", "Visit All mode — systematically visiting all systems to update visited flags...");

  const visitedSystems = new Set<string>();
  const fledFromSystems = new Set<string>();
  const path: string[] = [];
  let lastSystem: string | null = null;
  // Persistent counter shared with the coordination helper
  const occupiedWaitState: ExplorerWaitState = { blockedCount: 0 };

  // Get initial system info
  yield "startup";
  await bot.refreshLocation();
  let { systemId } = await getSystemInfo(ctx);
  if (!systemId) {
    ctx.log("error", "Could not determine current system — waiting 30s");
    await ctx.sleep(30000);
    return;
  }

  const blacklist = getEffectiveSystemBlacklist(bot);

  // ── Startup: dock at local station to clear cargo, pack fuel cells & refuel ──
  yield "startup_prep";
  await bot.refreshLocation();
  const { pois: startPois } = await getSystemInfo(ctx);
  const startStation = findStation(startPois);
  if (startStation) {
    ctx.log("system", `Startup: docking at ${startStation.name} to clear cargo & refuel...`);

    if (bot.poi !== startStation.id) {
      await ensureUndocked(ctx);
      const tResp = await bot.exec("travel", { target_poi: startStation.id });
      if (!tResp.error || tResp.error.message.includes("already")) {
        bot.poi = startStation.id;
      }
    }

    if (!bot.docked) {
      const dResp = await bot.exec("dock");
      if (!dResp.error || dResp.error.message.includes("already")) {
        bot.docked = true;
      }
    }

    if (bot.docked) {
      // Collect gifted credits/items from storage
      await collectFromStorage(ctx);

      // Deposit non-fuel cargo
      yield "startup_deposit";
      const cargoResp = await bot.exec("get_cargo");
      if (cargoResp.result && typeof cargoResp.result === "object") {
        const cResult = cargoResp.result as Record<string, unknown>;
        const cargoItems = (
          Array.isArray(cResult) ? cResult :
          Array.isArray(cResult.items) ? (cResult.items as Array<Record<string, unknown>>) :
          Array.isArray(cResult.cargo) ? (cResult.cargo as Array<Record<string, unknown>>) :
          []
        );
        let deposited = 0;
        for (const item of cargoItems) {
          const itemId = (item.item_id as string) || "";
          const quantity = (item.quantity as number) || 0;
          if (!itemId || quantity <= 0) continue;
          const lower = itemId.toLowerCase();
          if (lower.includes("fuel") || lower.includes("energy_cell")) continue;
          const displayName = (item.name as string) || itemId;
          ctx.log("trade", `Depositing ${quantity}x ${displayName}...`);
          await bot.exec("deposit_items", { item_id: itemId, quantity });
          deposited += quantity;
        }
        if (deposited > 0) ctx.log("trade", `Deposited ${deposited} items to storage`);
      }

      // Load fuel cells to max cargo (long trips visiting every system)
      const startupSettings = getExplorerSettings(bot.username);
      if (startupSettings.loadFuelCellsAtHome) {
        yield "startup_load_fuel_cells";
        await loadFuelCellsToMax(ctx);
      }

      // Refuel
      yield "startup_refuel";
      await tryRefuel(ctx);
      await bot.refreshShip();
      const startFuel = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
      ctx.log("system", `Startup complete — Fuel: ${startFuel}% | Cargo: ${bot.cargo}/${bot.cargoMax}`);
    }
  } else {
    ctx.log("system", "No station in current system — skipping startup prep");
  }

  // ── Register for exploration coordination messages ──
  botChatChannel.onMessage(bot.username, processExplorationTarget);

  while (bot.state === "running") {
    await ensureAutoCloak(ctx, getExplorerSettings(bot.username).autoCloak);

    // Check for battle
    if (await checkAndFleeFromBattle(ctx, "visit_all")) {
      await ctx.sleep(5000);
      continue;
    }

    // Refresh settings
    const settings = getExplorerSettings(bot.username);

    // ── Check fuel cell depletion — return to home base if enabled and out of fuel cells ──
    // Runs before any refuel gate so a stranded bot returns home instead of looping.
    if (settings.returnToHomeOnFuelCellDepletion) {
      const fuelCellCheck = await checkFuelCellInventory(ctx);
      if (fuelCellCheck.totalFuelCells < 3) {
        ctx.log("system", `Fuel cells almost depleted (${fuelCellCheck.totalFuelCells} remaining) — returning to home base to restock`);
        yield "return_to_home_fuel_cells";
        const returned = await returnToHomeBaseForFuelCells(ctx);
        if (returned) {
          await bot.refreshLocation();
          ctx.log("info", `Returned to home base — continuing visit-all exploration`);
          continue;
        }
      }
    }

    await bot.refreshShip();
    const fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
    ctx.log("info", `Visit All ${bot.system} — ${bot.credits} cr, ${fuelPct}% fuel`);

    let { pois, connections, systemId } = await getSystemInfo(ctx);
    if (!systemId) {
      await ctx.sleep(30000);
      continue;
    }

    // Mark this system as visited (both locally and via mapStore)
    visitedSystems.add(systemId);
    mapStore.markSystemVisited(systemId);
    updateExplorerPosition(bot.username, systemId, bot.poi);

    // Get visit stats
    const stats = mapStore.getVisitStats();
    ctx.log("exploration", `Progress: ${stats.visited}/${stats.total} systems visited (${Math.round(stats.visited/stats.total*100)}%)`);

    // Check if we're done
    if (stats.unvisited === 0) {
      ctx.log("info", "All systems visited! Explore mode complete.");
      return;
    }

    // Find unvisited systems reachable from current position
    const unvisited = findUnvisitedSystemsByServerFlag(ctx, systemId, blacklist, fledFromSystems);

    // Coordination inputs shared by both pick sites below: systems other
    // explorers currently occupy, and systems they've claimed as targets.
    // The pick policy itself lives in pickCoordinatedSystemTarget so every
    // explorer routine behaves identically.
    const occupiedSystems = getOccupiedExplorerSystems(bot.username);
    const claimedTargets = settings.coordinateExplorers ? getClaimedTargetMap() : null;

    if (unvisited.length === 0) {
      ctx.log("info", "No unvisited systems in connected region — picking nearest unvisited from map...");
      
      // Get all unvisited systems and find nearest
      const allUnvisited = mapStore.getUnvisitedSystems();
      if (allUnvisited.length === 0) {
        ctx.log("info", "All systems visited! Explore mode complete.");
        return;
      }

      // Find nearest unvisited system
      const allPos = mapStore.getAllSystemPositionsRecord();
      const currentPos = allPos[systemId];
      if (!currentPos) {
        ctx.log("error", "Could not get current position — waiting 30s");
        await ctx.sleep(30000);
        continue;
      }

      // Sort by distance
      allUnvisited.sort((a, b) => {
        const aPos = allPos[a.systemId];
        const bPos = allPos[b.systemId];
        if (!aPos || !bPos) return 0;
        const aDist = Math.sqrt(Math.pow(aPos.x - currentPos.x, 2) + Math.pow(aPos.y - currentPos.y, 2));
        const bDist = Math.sqrt(Math.pow(bPos.x - currentPos.x, 2) + Math.pow(bPos.y - currentPos.y, 2));
        return aDist - bDist;
      });

      const pick = pickCoordinatedSystemTarget(allUnvisited, {
        occupied: occupiedSystems,
        claimed: claimedTargets,
        blacklist,
        excludeBot: bot.username,
        keyOf: u => u.systemId,
        waitState: occupiedWaitState,
        maxWaitAttempts: 3,
        log: msg => ctx.log("exploration", msg),
      });

      if (pick.shouldWait || !pick.target) {
        await ctx.sleep(30000);
        continue;
      }

      const target = pick.target;

      // Announce our target to other explorers for coordination
      if (settings.coordinateExplorers && ctx.sendBotChat && ctx.getAllBotNames) {
        const otherBots = ctx.getAllBotNames().filter(n => n !== bot.username);
        if (otherBots.length > 0) {
          announceExplorationTarget(ctx, target.systemId);
        }
      }

      ctx.log("travel", `Navigating to ${target.systemName} (${target.systemId})...`);
      const arrived = await navigateToSystem(ctx, target.systemId, { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: 30, skipBlacklist: settings.ignoreBlacklistWhenCloaked && bot.isCloaked });
      if (!arrived) {
        await ctx.sleep(10000);
        continue;
      }
      bot.stats.totalSystems++;
      path.push(target.systemId);
      lastSystem = target.systemId;
      continue;
    }

    // Jump to nearest unvisited system
    const pick = pickCoordinatedSystemTarget(unvisited, {
      occupied: occupiedSystems,
      claimed: claimedTargets,
      blacklist,
      excludeBot: bot.username,
      keyOf: u => u.id,
      waitState: occupiedWaitState,
      maxWaitAttempts: 3,
      log: msg => ctx.log("exploration", msg),
    });

    if (pick.shouldWait) {
      await ctx.sleep(30000);
      continue;
    }

    const target = pick.target;
    if (!target) {
      await ctx.sleep(5000);
      continue;
    }

    // Announce our target to other explorers for coordination
    if (settings.coordinateExplorers && ctx.sendBotChat && ctx.getAllBotNames) {
      const otherBots = ctx.getAllBotNames().filter(n => n !== bot.username);
      if (otherBots.length > 0) {
        announceExplorationTarget(ctx, target.id);
      }
    }

    ctx.log("travel", `Jumping to ${target.name} (${target.id}) - ${target.distance} jumps away`);

    // Ensure fueled
    const fueled = await ensureFueled(ctx, settings.refuelThreshold);
    if (!fueled) {
      await ctx.sleep(30000);
      continue;
    }

    await ensureUndocked(ctx);
    const jumpResp = await bot.exec("jump", { target_system: target.id });

    if (jumpResp.error) {
      const msg = jumpResp.error.message.toLowerCase();
      if (msg.includes("battle") || msg.includes("in battle")) {
        const fled = await fleeFromBattle(ctx);
        if (!fled) await ctx.sleep(5000);
        continue;
      }
      ctx.log("error", `Jump failed: ${jumpResp.error.message}`);
      await ctx.sleep(10000);
      continue;
    }

    ctx.log("travel", `Jumped to ${target.name}`);
    bot.stats.totalSystems++;
    path.push(target.id);
    lastSystem = target.id;
  }
}

// ── Achievement Routine ───────────────────────────────────────────

/**
 * Achievement mode — systematically visits all 505 systems in the galaxy
 * to achieve 100% exploration and update the visited flags from get_map.
 * Uses galactic coordinates to create an optimized path that minimizes
 * fuel consumption and travel time.
 */
async function* achievementRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;

  ctx.log("system", "Achievement mode — systematically visiting all unvisited systems...");

  const visitedSystems = new Set<string>();
  const fledFromSystems = new Set<string>();
  const path: string[] = [];
  let lastSystem: string | null = null;
  // Persistent counter shared with the coordination helper
  const occupiedWaitState: ExplorerWaitState = { blockedCount: 0 };

  // Get initial system info
  yield "startup";
  await bot.refreshLocation();
  let { systemId } = await getSystemInfo(ctx);
  if (!systemId) {
    ctx.log("error", "Could not determine current system — waiting 30s");
    await ctx.sleep(30000);
    return;
  }

  const blacklist = getEffectiveSystemBlacklist(bot);
  const settings = getExplorerSettings(bot.username);

  // ── Startup: dock at local station to clear cargo & refuel ──
  yield "startup_prep";
  await bot.refreshLocation();
  const { pois: startPois } = await getSystemInfo(ctx);
  const startStation = findStation(startPois);
  if (startStation) {
    ctx.log("system", `Startup: docking at ${startStation.name} to clear cargo & refuel...`);

    // Travel to station if not already there
    if (bot.poi !== startStation.id) {
      await ensureUndocked(ctx);
      const tResp = await bot.exec("travel", { target_poi: startStation.id });
      if (!tResp.error || tResp.error.message.includes("already")) {
        bot.poi = startStation.id;
      }
    }

    // Dock
    if (!bot.docked) {
      const dResp = await bot.exec("dock");
      if (!dResp.error || dResp.error.message.includes("already")) {
        bot.docked = true;
      }
    }

    if (bot.docked) {
      // Collect gifted credits/items from storage
      await collectFromStorage(ctx);

      // Deposit non-fuel cargo
      yield "startup_deposit";
      const cargoResp = await bot.exec("get_cargo");
      if (cargoResp.result && typeof cargoResp.result === "object") {
        const cResult = cargoResp.result as Record<string, unknown>;
        const cargoItems = (
          Array.isArray(cResult) ? cResult :
          Array.isArray(cResult.items) ? (cResult.items as Array<Record<string, unknown>>) :
          Array.isArray(cResult.cargo) ? (cResult.cargo as Array<Record<string, unknown>>) :
          []
        );
        let deposited = 0;
        for (const item of cargoItems) {
          const itemId = (item.item_id as string) || "";
          const quantity = (item.quantity as number) || 0;
          if (!itemId || quantity <= 0) continue;
          const lower = itemId.toLowerCase();
          if (lower.includes("fuel") || lower.includes("energy_cell")) continue;
          const displayName = (item.name as string) || itemId;
          ctx.log("trade", `Depositing ${quantity}x ${displayName}...`);
          await bot.exec("deposit_items", { item_id: itemId, quantity });
          deposited += quantity;
        }
        if (deposited > 0) ctx.log("trade", `Deposited ${deposited} items to storage`);
      }

      // Load fuel cells to max cargo (achievement mode needs full fuel cells for long trips)
      if (settings.loadFuelCellsAtHome) {
        yield "startup_load_fuel_cells";
        await loadFuelCellsToMax(ctx);
      }

      // Refuel
      yield "startup_refuel";
      await tryRefuel(ctx);
      await bot.refreshShip();
      const startFuel = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
      ctx.log("system", `Startup complete — Fuel: ${startFuel}% | Cargo: ${bot.cargo}/${bot.cargoMax}`);
    }
  } else {
    ctx.log("system", "No station in current system — skipping startup prep");
  }

  // Fetch initial map data to get visited status for all systems
  yield "fetch_map";
  ctx.log("system", "Fetching galaxy map with visited status...");
  const mapResp = await bot.exec("get_map");
  if (mapResp.result && typeof mapResp.result === "object") {
    const mapData = mapResp.result as Record<string, unknown>;
    const systems = (mapData.systems as Array<Record<string, unknown>>) || [];
    for (const sys of systems) {
      const sysId = (sys.system_id as string) || (sys.id as string);
      if (sysId) {
        mapStore.updateSystem(sys);
      }
    }
    const visitedCount = systems.filter((s: Record<string, unknown>) => s.visited === true).length;
    ctx.log("exploration", `Map loaded: ${systems.length} systems, ${visitedCount} visited by this bot`);
  } else {
    ctx.log("warn", "Could not fetch map data — visited status may be incomplete");
  }

  // Initialize path with current system
  if (path.length === 0 && bot.system) {
    path.push(bot.system);
  }



  while (bot.state === "running") {
    // Check for battle
    if (await checkAndFleeFromBattle(ctx, "achievement")) {
      await ctx.sleep(5000);
      continue;
    }

    // Re-check mode after recovery
    const modeCheck = getExplorerSettings(bot.username);
    if (modeCheck.mode !== "achievement") {
      ctx.log("system", "Mode changed from achievement — switching to new mode");
      return;
    }

    // ── Enable cloak if autoCloak is enabled and not already cloaked ──
    const cloakSettings = getExplorerSettings(bot.username);
    // Re-cloak whenever autoCloak is on and the cloak has been dropped (jumps
    // and battles both decloak). Replaces the old one-shot flag that never
    // re-cloaked, which left explorers exposed after a pathfinder jump.
    await ensureAutoCloak(ctx, cloakSettings.autoCloak);

    // ── Check fuel cell depletion — return to home base if enabled and out of fuel cells ──
    // Runs before any refuel gate so a stranded bot returns home instead of looping.
    if (cloakSettings.returnToHomeOnFuelCellDepletion) {
      const fuelCellCheck = await checkFuelCellInventory(ctx);
      if (fuelCellCheck.totalFuelCells < 3) {
        ctx.log("system", `Fuel cells almost depleted (${fuelCellCheck.totalFuelCells} remaining) — returning to home base to restock`);
        yield "return_to_home_fuel_cells";
        const returned = await returnToHomeBaseForFuelCells(ctx);
        if (returned) {
          await bot.refreshLocation();
          ctx.log("info", `Returned to home base — continuing achievement exploration`);
          continue;
        }
      }
    }

    await bot.refreshShip();
    const fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
    ctx.log("info", `Achievement ${bot.system} — ${bot.credits} cr, ${fuelPct}% fuel`);

    let { pois, connections, systemId } = await getSystemInfo(ctx);
    if (!systemId) {
      await ctx.sleep(30000);
      continue;
    }

    // Check if we're at a pirate system and stuck - return home
    if (isPirateSystem(bot.system)) {
      const stats = mapStore.getVisitStats();
      if (stats.unvisited === 0 || connections.length === 0) {
        ctx.log("warn", `At pirate system ${bot.system} with no viable route - returning home`);
        const home = getGlobalHomeBase();
        const homeSystem = home.system || "sol";
        const homeName = home.name || "home base";
        const homeArrived = await navigateToSystem(ctx, homeSystem, { fuelThresholdPct: 10, hullThresholdPct: 30, skipBlacklist: true, autoCloak: true, homeSystem, homeStation: home.station });
        if (homeArrived) {
          ctx.log("system", `Returned to ${homeName} from pirate system - continuing achievement mode`);
          await ctx.sleep(5000);
        }
        continue;
      }
    }

    // Mark this system as visited locally
    visitedSystems.add(systemId);
    mapStore.markSystemVisited(systemId);
    updateExplorerPosition(bot.username, systemId, bot.poi);

    // Get visit stats from mapStore
    const stats = mapStore.getVisitStats();
    ctx.log("exploration", `Progress: ${stats.visited}/${stats.total} systems visited (${Math.round(stats.visited/stats.total*100)}%)`);

    // Check if we've completed all systems (auto-disable achievement mode)
    if (stats.unvisited === 0) {
      ctx.log("info", "All systems visited! Returning home and auto-disabling achievement mode.");
      // Return home first
      const home = getGlobalHomeBase();
      const homeSystem = home.system || "sol";
      const homeName = home.name || "home base";
      if (bot.system.toLowerCase() !== homeSystem) {
        ctx.log("system", `Returning to ${homeName} to complete achievement mode`);
        await navigateToSystem(ctx, homeSystem, { fuelThresholdPct: 10, hullThresholdPct: 30, skipBlacklist: true, autoCloak: true, homeSystem, homeStation: home.station });
      }
      setExplorerMode(bot.username, "explore");
      return;
    }

    // Refresh map data from server to get latest visited status
    yield "refresh_map_before_planning";
    const refreshMapResp = await bot.exec("get_map");
    if (refreshMapResp.result && typeof refreshMapResp.result === "object") {
      const mapData = refreshMapResp.result as Record<string, unknown>;
      const systems = (mapData.systems as Array<Record<string, unknown>>) || [];
      for (const sys of systems) {
        const sysId = (sys.system_id as string) || (sys.id as string);
        if (sysId) {
          mapStore.updateSystem(sys);
        }
      }
    }

    // Find all unvisited systems and build optimized path
    yield "plan_achievement_route";

    const unvisitedSystems = await findAllUnvisitedSystems(ctx, blacklist, fledFromSystems, visitedSystems);

    if (unvisitedSystems.length === 0) {
      ctx.log("info", "No unvisited systems found in map — refreshing map data...");
      yield "refresh_map";
      const mapResp = await bot.exec("get_map");
      if (mapResp.result && typeof mapResp.result === "object") {
        const mapData = mapResp.result as Record<string, unknown>;
        const systems = (mapData.systems as Array<Record<string, unknown>>) || [];
        for (const sys of systems) {
          const sysId = (sys.system_id as string) || (sys.id as string);
          if (sysId) {
            mapStore.updateSystem(sys);
          }
        }
      }
      // Check again after refresh
      const retryUnvisited = await findAllUnvisitedSystems(ctx, blacklist, fledFromSystems, visitedSystems);
      if (retryUnvisited.length === 0) {
        ctx.log("warn", "Still no unvisited systems after map refresh — may need to return home");
        // Check if we're in a pirate system and need to return
        if (isPirateSystem(bot.system)) {
          ctx.log("warn", "In pirate system with no route to unvisited - returning home");
          const home = getGlobalHomeBase();
          const homeSystem = home.system || "sol";
          const homeName = home.name || "home base";
          await navigateToSystem(ctx, homeSystem, { fuelThresholdPct: 10, hullThresholdPct: 30, skipBlacklist: true, autoCloak: true, homeSystem, homeStation: home.station });
          await ctx.sleep(5000);
        } else {
          await ctx.sleep(30000);
        }
      }
      continue;
    }

    // Sort by distance from current position (nearest first)
    unvisitedSystems.sort((a, b) => a.distance - b.distance);

    // Coordination: never tailgate another explorer — skip systems they
    // currently occupy, skip systems they've claimed, and re-roll to an
    // isolated region if everything nearby is taken.
    const occupiedSystems = getOccupiedExplorerSystems(bot.username);
    const claimedTargets = settings.coordinateExplorers ? getClaimedTargetMap() : null;
    const pick = pickCoordinatedSystemTarget(unvisitedSystems, {
      occupied: occupiedSystems,
      claimed: claimedTargets,
      blacklist,
      excludeBot: bot.username,
      keyOf: s => s.id,
      waitState: occupiedWaitState,
      maxWaitAttempts: 3,
      log: msg => ctx.log("exploration", msg),
    });

    if (pick.shouldWait) {
      await ctx.sleep(30000);
      continue;
    }

    const target = pick.target;
    if (!target) {
      await ctx.sleep(30000);
      continue;
    }
    ctx.log("travel", `Navigating to ${target.name} (${target.id}) - ${target.distance} jumps away, ${unvisitedSystems.length} systems remaining`);

    // Ensure fueled
    const fueled = await ensureFueled(ctx, settings.refuelThreshold);
    if (!fueled) {
      await ctx.sleep(30000);
      continue;
    }

    await ensureUndocked(ctx);

    // Navigate to target system
    // Use skipBlacklist: true for achievement mode - we need to visit ALL systems
    const arrived = await navigateToSystem(ctx, target.id, { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: 30, skipBlacklist: true, autoCloak: true });
    if (!arrived) {
      ctx.log("error", `Could not reach ${target.name} — will retry next loop`);
      await ctx.sleep(10000);
      continue;
    }

    ctx.log("travel", `Arrived at ${target.name}`);
    bot.stats.totalSystems++;
    path.push(target.id);
    lastSystem = target.id;

    // Check for pirates after arrival
    const nearbyResp = await bot.exec("get_nearby");
    if (nearbyResp.result && typeof nearbyResp.result === "object") {
      // Track wildlife from nearby scan
      bot.trackNearbyPlayers(nearbyResp.result); bot.trackWildlife(nearbyResp.result); bot.trackRepeaters(nearbyResp.result);
      
      const { checkAndFleeFromPirates } = await import("./common.js");
      if (!bot.isCloaked || !cloakSettings.ignorePirateFleeWhenCloaked) {
        const fled = await checkAndFleeFromPirates(ctx, nearbyResp.result);
        if (fled) {
          ctx.log("error", "Pirates detected - fled, will retry");
          fledFromSystems.add(target.id);
          await ctx.sleep(30000);
          continue;
        }
      } else if (bot.isCloaked && cloakSettings.ignorePirateFleeWhenCloaked) {
        ctx.log("combat", `[INFO] Pirates detected but cloaked - ignoring flee (ignorePirateFleeWhenCloaked enabled)`);
      }
    }

    // Survey the system to reveal hidden POIs
    yield "survey_system";
    const surveyResp = await bot.exec("survey_system");

    // Check for battle after survey
    if (await checkBattleAfterCommand(ctx, surveyResp.notifications, "survey_system")) {
      ctx.log("combat", "Battle detected during survey - fleeing!");
      await ctx.sleep(5000);
      continue;
    }

    if (!surveyResp.error) {
      ctx.log("info", `Surveyed ${bot.system} — checking for newly revealed POIs...`);
      bot.trackSurveyWildlife(surveyResp.result);
    }

    // Update map with visited status and refresh from server
    mapStore.markSystemVisited(target.id);
    const mapRefreshResp = await bot.exec("get_map");
    if (mapRefreshResp.result && typeof mapRefreshResp.result === "object") {
      const mapData = mapRefreshResp.result as Record<string, unknown>;
      const systems = (mapData.systems as Array<Record<string, unknown>>) || [];
      for (const sys of systems) {
        const sysId = (sys.system_id as string) || (sys.id as string);
        if (sysId) {
          mapStore.updateSystem(sys);
        }
      }
    }
  }
}

/**
 * Find the nearest unvisited system using server's find_route API.
 * This is a simplified version that just finds any unvisited system.
 * For achievement mode, we accept routes through blacklisted systems.
 */
async function findNearestUnvisitedSystem(
  ctx: RoutineContext,
  visitedSystems?: Set<string>,
): Promise<{
  id: string;
  name: string;
  distance: number;
  position: { x: number; y: number } | null;
} | null> {
  const currentSystem = ctx.bot.system;
  if (!currentSystem) return null;

  // Get all unvisited systems from mapStore
  const allSystems = mapStore.getSystems();
  const unvisited: Array<{ id: string; name: string }> = [];

  for (const sys of allSystems) {
    // Achievement mode visits ALL systems including pirate systems
    if (sys.visited === true) continue;
    // Also skip systems we've visited in this session
    if (visitedSystems?.has(sys.id)) continue;
    unvisited.push({ id: sys.id, name: sys.name || sys.id });
  }

  if (unvisited.length === 0) return null;

  // Try find_route for each unvisited system and pick the shortest
  let nearest: { id: string; name: string; distance: number; position: { x: number; y: number } | null } | null = null;

  for (const sys of unvisited.slice(0, 5)) {
    const routeResp = await ctx.bot.exec("find_route", { target_system: sys.id });
    const routeData = routeResp.result as { found?: boolean; route?: Array<{ system_id: string; name: string; jumps?: number }>; total_jumps?: number } | null;

    if (routeData?.found && routeData.route && routeData.route.length > 1) {
      // Use total_jumps if available, otherwise calculate from route length
      const distance = routeData.total_jumps ?? (routeData.route.length - 1);
      if (!nearest || distance < nearest.distance) {
        nearest = {
          id: sys.id,
          name: sys.name || sys.id,
          distance,
          position: null,
        };
      }
    }
  }

  return nearest;
}

/**
 * Find all unvisited systems reachable from current position using BFS.
 * Returns systems sorted by jump distance (nearest first).
 * Falls back to server API if mapStore lacks connection data.
 */
async function findAllUnvisitedSystems(
  ctx: RoutineContext,
  blacklist: string[],
  fledFromSystems: Set<string>,
  visitedSystems: Set<string>
): Promise<Array<{
  id: string;
  name: string;
  distance: number;
  position: { x: number; y: number } | null;
}>
> {
  const currentSystem = ctx.bot.system;
  if (!currentSystem) return [];

  // Refresh map data first
  const mapResp = await ctx.bot.exec("get_map");
  if (mapResp.result && typeof mapResp.result === "object") {
    const mapData = mapResp.result as Record<string, unknown>;
    const systems = (mapData.systems as Array<Record<string, unknown>>) || [];
    for (const sys of systems) {
      const sysId = (sys.system_id as string) || (sys.id as string);
      if (sysId) {
        mapStore.updateSystem(sys);
      }
    }
  }

  // Check if mapStore has connection data for current system
  const currentSys = mapStore.getSystem(currentSystem);
  if (!currentSys || !currentSys.connections || currentSys.connections.length === 0) {
    ctx.log("debug", `MapStore has no connection data for ${currentSystem} — using server fallback`);
    const nearest = await findNearestUnvisitedSystem(ctx, visitedSystems);
    if (nearest && !visitedSystems.has(nearest.id)) {
      return [nearest];
    }
    return [];
  }

  // BFS to find reachable unvisited systems
  const unvisited: Array<{ id: string; name: string; distance: number; position: { x: number; y: number } | null; }> = [];
  const visited = new Set<string>();
  const queue: Array<{ systemId: string; distance: number }> = [
    { systemId: currentSystem, distance: 0 }
  ];
  visited.add(currentSystem);

  while (queue.length > 0) {
    const { systemId, distance } = queue.shift()!;
    const sys = mapStore.getSystem(systemId);
    if (!sys) continue;

    for (const conn of sys.connections) {
      const connId = conn.system_id;
      if (!connId) continue;
      if (visited.has(connId)) continue;
      // Skip systems we've already visited in this session
      if (visitedSystems.has(connId)) continue;

      // Achievement mode visits ALL systems including pirate systems

      visited.add(connId);

      const targetSys = mapStore.getSystem(connId);
      // If system not in mapStore, treat as unvisited (we don't know its status)
      // Also check local visitedSystems set to avoid re-visiting systems we just visited
      if (!targetSys || targetSys.visited === false) {
        unvisited.push({
          id: connId,
          name: targetSys?.name || connId,
          distance: distance + 1,
          position: targetSys?.position ?? null,
        });
        queue.push({ systemId: connId, distance: distance + 1 });
      } else if (targetSys && targetSys.visited === true) {
        queue.push({ systemId: connId, distance: distance + 1 });
      }
    }
  }

  unvisited.sort((a, b) => a.distance - b.distance);

  if (unvisited.length === 0) {
    ctx.log("debug", "BFS found no unvisited systems — using server fallback");
    const nearest = await findNearestUnvisitedSystem(ctx, visitedSystems);
    if (nearest && !visitedSystems.has(nearest.id)) {
      return [nearest];
    }
  }

  return unvisited;
}

/**
 * Local BFS pathfinder using mapStore connections.
 * Calculates shortest path (distance + route) from a start system to all reachable systems.
 * Does NOT use the API - uses local mapStore graph data.
 * 
 * @param startSystem - Starting system ID
 * @param blacklist - Systems to avoid
 * @param fledFromSystems - Systems we've fled from
 * @param ignoreBlacklistWhenCloaked - Whether to ignore blacklist when cloaked
 * @param isCloaked - Whether bot is cloaked
 * @param maxDistance - Maximum hops to search (optional)
 * @returns Map of systemId -> { distance, route }
 */
function calculateLocalDistances(
  startSystem: string,
  blacklist: string[],
  fledFromSystems: Set<string>,
  ignoreBlacklistWhenCloaked: boolean,
  isCloaked: boolean,
  maxDistance?: number
): Map<string, { distance: number; route: string[] }> {
  const distances = new Map<string, { distance: number; route: string[] }>();
  const visited = new Set<string>();
  const queue: Array<{ systemId: string; distance: number; route: string[] }> = [
    { systemId: startSystem, distance: 0, route: [startSystem] }
  ];
  visited.add(startSystem.toLowerCase());

  const blacklistSet = new Set(blacklist.map(b => b.toLowerCase()));
  const fledSet = new Set(Array.from(fledFromSystems).map(s => s.toLowerCase()));

  while (queue.length > 0) {
    const { systemId, distance, route } = queue.shift()!;
    
    if (maxDistance !== undefined && distance > maxDistance) continue;

    const sys = mapStore.getSystem(systemId);
    if (!sys || !sys.connections) continue;

    for (const conn of sys.connections) {
      const connId = conn.system_id;
      if (!connId) continue;
      const connLower = connId.toLowerCase();
      if (visited.has(connLower)) continue;

      // Skip blacklisted/fled systems unless cloaked
      if (!isCloaked || !ignoreBlacklistWhenCloaked) {
        if (blacklistSet.has(connLower)) continue;
        if (isTemporarilyBlacklisted(connId)) continue;
        if (fledSet.has(connLower)) continue;
      }

      visited.add(connLower);
      const newDistance = distance + 1;
      const newRoute = [...route, connId];

      distances.set(connId, { distance: newDistance, route: newRoute });
      queue.push({ systemId: connId, distance: newDistance, route: newRoute });
    }
  }

  return distances;
}

// ── Fixed-route (fixed_route mode) TSP generator ───────────────────

/** Cloak module type ids. Inspected at route build time only — the cloak
 *  command itself is never issued here (that would undock the ship). */
const CLOAK_MODULE_IDS = [
  "cloaking_device_i",
  "cloaking_device_ii",
  "phase_cloaking_device",
  "voidborn_phase_cloak",
  "emergency_cloaking_system",
  "lensing_veil",
];

/** Static wormholes that are always usable as bidirectional routing edges. */
const STATIC_WORMHOLES: Array<[string, string]> = [
  ["alzirr", "praecipua"],
  ["hadar", "gsc_0036"],
];

/** Route-overlap warning thresholds (non-blocking, log only). */
const FIXED_ROUTE_OVERLAY_WARN_PCT = 0.25;
const FIXED_ROUTE_OVERLAY_WARN_COUNT = 5;

/** Inspect equipped modules for a cloak. Returns false if the ship can't be read. */
async function hasCloakModule(ctx: RoutineContext): Promise<boolean> {
  const shipResp = await ctx.bot.exec("get_ship");
  if (shipResp.error || !shipResp.result) return false;
  const { modules } = extractShipModules(shipResp.result);
  return modules.some((mod) =>
    CLOAK_MODULE_IDS.some((id) => moduleHaystack(mod).includes(id)),
  );
}

/** Build a local adjacency list (lower-cased system ids) from mapStore
 *  connections plus the two static wormholes. Dynamic wormholes are
 *  excluded. Does not mutate mapStore.
 *  Only includes systems in the main connected component (original 506 systems),
 *  excluding frontier systems that are only reachable via temporary wormholes. */
function buildFixedRouteGraph(bot: { routineName: string | null }, cloakAvailable: boolean): Map<string, Set<string>> {
  const graph = new Map<string, Set<string>>();
  const addNode = (id: string): void => {
    const key = id.toLowerCase();
    if (!graph.has(key)) graph.set(key, new Set());
  };
  const addEdge = (a: string, b: string): void => {
    addNode(a);
    addNode(b);
    graph.get(a.toLowerCase())!.add(b.toLowerCase());
    graph.get(b.toLowerCase())!.add(a.toLowerCase());
  };

  const blacklistSet = new Set(getEffectiveSystemBlacklist(bot).map((b) => b.toLowerCase()));

  // First pass: build full graph
  for (const sys of mapStore.getSystems()) {
    const sysId = sys.id.toLowerCase();
    if (!cloakAvailable && blacklistSet.has(sysId)) continue;
    addNode(sys.id);
    for (const conn of sys.connections || []) {
      if (!conn.system_id) continue;
      if (!cloakAvailable && blacklistSet.has(conn.system_id.toLowerCase())) continue;
      if (isTemporarilyBlacklisted(conn.system_id)) continue;
      addEdge(sys.id, conn.system_id);
    }
  }

  for (const [a, b] of STATIC_WORMHOLES) {
    addEdge(a, b);
  }

  // Second pass: find the main connected component containing the home system (or "sol")
  // This excludes frontier systems that are only connected via temporary wormholes
  const homeBase = getGlobalHomeBase();
  const homeSystem = (homeBase.system || "sol").toLowerCase();
  
  // Find connected component from home system
  const mainComponent = new Set<string>();
  const queue = [homeSystem];
  mainComponent.add(homeSystem);
  
  while (queue.length > 0) {
    const current = queue.shift()!;
    const neighbors = graph.get(current);
    if (!neighbors) continue;
    for (const nb of neighbors) {
      if (!mainComponent.has(nb)) {
        mainComponent.add(nb);
        queue.push(nb);
      }
    }
  }

  // If home system not in graph (e.g., first run), use largest component
  if (mainComponent.size <= 1) {
    // Find largest connected component
    const visited = new Set<string>();
    let largestComponent = new Set<string>();
    
    for (const node of graph.keys()) {
      if (visited.has(node)) continue;
      const component = new Set<string>();
      const compQueue = [node];
      component.add(node);
      visited.add(node);
      
      while (compQueue.length > 0) {
        const current = compQueue.shift()!;
        const neighbors = graph.get(current);
        if (!neighbors) continue;
        for (const nb of neighbors) {
          if (!visited.has(nb)) {
            visited.add(nb);
            component.add(nb);
            compQueue.push(nb);
          }
        }
      }
      
      if (component.size > largestComponent.size) {
        largestComponent = component;
      }
    }
    
    // Keep only the largest component (main network)
    for (const node of graph.keys()) {
      if (!largestComponent.has(node)) {
        graph.delete(node);
      } else {
        // Remove edges to nodes outside the component
        const neighbors = graph.get(node);
        if (neighbors) {
          for (const nb of [...neighbors]) {
            if (!largestComponent.has(nb)) {
              neighbors.delete(nb);
            }
          }
        }
      }
    }
  } else {
    // Keep only the main component containing home system
    for (const node of graph.keys()) {
      if (!mainComponent.has(node)) {
        graph.delete(node);
      } else {
        // Remove edges to nodes outside the component
        const neighbors = graph.get(node);
        if (neighbors) {
          for (const nb of [...neighbors]) {
            if (!mainComponent.has(nb)) {
              neighbors.delete(nb);
            }
          }
        }
      }
    }
  }

  return graph;
}

/**
 * Get the set of system IDs in the main connected component (the original ~506 systems).
 * Uses the same logic as buildFixedRouteGraph to identify the main network.
 * Returns a Set of lowercase system IDs.
 */
export function getMainNetworkSystems(): Set<string> {
  // Build a temporary graph to find the main component
  const graph = new Map<string, Set<string>>();
  const addNode = (id: string): void => {
    const key = id.toLowerCase();
    if (!graph.has(key)) graph.set(key, new Set());
  };
  const addEdge = (a: string, b: string): void => {
    addNode(a);
    addNode(b);
    graph.get(a.toLowerCase())!.add(b.toLowerCase());
    graph.get(b.toLowerCase())!.add(a.toLowerCase());
  };

  const blacklistSet = new Set(getGlobalHomeBase().system ? [] : []); // No blacklist for network detection

  for (const sys of mapStore.getSystems()) {
    addNode(sys.id);
    for (const conn of sys.connections || []) {
      if (!conn.system_id) continue;
      addEdge(sys.id, conn.system_id);
    }
  }

  for (const [a, b] of STATIC_WORMHOLES) {
    addEdge(a, b);
  }

  // Find connected component from home system
  const homeBase = getGlobalHomeBase();
  const homeSystem = (homeBase.system || "sol").toLowerCase();
  
  const mainComponent = new Set<string>();
  const queue = [homeSystem];
  mainComponent.add(homeSystem);
  
  while (queue.length > 0) {
    const current = queue.shift()!;
    const neighbors = graph.get(current);
    if (!neighbors) continue;
    for (const nb of neighbors) {
      if (!mainComponent.has(nb)) {
        mainComponent.add(nb);
        queue.push(nb);
      }
    }
  }

  // If home system not in graph, use largest component
  if (mainComponent.size <= 1) {
    const visited = new Set<string>();
    let largestComponent = new Set<string>();
    
    for (const node of graph.keys()) {
      if (visited.has(node)) continue;
      const component = new Set<string>();
      const compQueue = [node];
      component.add(node);
      visited.add(node);
      
      while (compQueue.length > 0) {
        const current = compQueue.shift()!;
        const neighbors = graph.get(current);
        if (!neighbors) continue;
        for (const nb of neighbors) {
          if (!visited.has(nb)) {
            visited.add(nb);
            component.add(nb);
            compQueue.push(nb);
          }
        }
      }
      
      if (component.size > largestComponent.size) {
        largestComponent = component;
      }
    }
    
    return largestComponent;
  }

  return mainComponent;
}

/** BFS hop distances from `start` over the local fixed-route graph. */
function graphDistances(graph: Map<string, Set<string>>, start: string): Map<string, number> {
  const dist = new Map<string, number>();
  const startLower = start.toLowerCase();
  if (!graph.has(startLower)) return dist;
  const visited = new Set<string>([startLower]);
  const queue: string[] = [startLower];
  dist.set(startLower, 0);
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    const curDist = dist.get(cur)!;
    for (const nb of graph.get(cur) || []) {
      if (visited.has(nb)) continue;
      visited.add(nb);
      dist.set(nb, curDist + 1);
      queue.push(nb);
    }
  }
  return dist;
}

/** Greedy nearest-neighbor TSP over the local graph.
 *  Random start + random tie-breaking among equidistant unvisited systems
 *  so bots starting at the same system diverge. Open path (no return). */
function generateFixedRoute(graph: Map<string, Set<string>>, homeSystem: string): FixedPathRouteEntry[] {
  const nodes = [...graph.keys()];
  if (nodes.length === 0) return [];

  const pickRandom = <T>(arr: T[]): T => arr[Math.floor(Math.random() * arr.length)];

  const homeLower = homeSystem.toLowerCase();
  if (!graph.has(homeLower)) {
    graph.set(homeLower, new Set());
    nodes.push(homeLower);
  }

  const start = pickRandom(nodes).toLowerCase();
  const unvisited = new Set(nodes.filter((n) => n !== start));
  const route: FixedPathRouteEntry[] = [];
  let current = start;
  let order = 0;

  const addEntry = (sysId: string): void => {
    const sys = mapStore.getSystem(sysId);
    route.push({
      order: order++,
      systemId: sysId,
      systemName: sys ? sys.name : sysId,
      lastExploredAt: null,
      blockedCount: 0,
    });
  };

  addEntry(current);

  while (unvisited.size > 0) {
    const dists = graphDistances(graph, current);
    let bestDist = Infinity;
    const candidates: string[] = [];
    for (const target of unvisited) {
      const d = dists.get(target);
      if (d === undefined) continue;
      if (d < bestDist) {
        bestDist = d;
        candidates.length = 0;
        candidates.push(target);
      } else if (d === bestDist) {
        candidates.push(target);
      }
    }
    if (candidates.length === 0) break;
    const next = pickRandom(candidates);
    unvisited.delete(next);
    current = next;
    addEntry(current);
  }

  return route;
}

/** Log intersection of this bot's route with every other bot's route (non-blocking). */
function logFixedRouteOverlap(botName: string, route: FixedPathRouteEntry[], ctx: RoutineContext): void {
  const thisIds = new Set(route.map((e) => e.systemId.toLowerCase()));
  const others = explorerFixedPathStore.getAllFixedPaths().filter((e) => e.botName !== botName);
  let maxOverlap = 0;
  let maxOther = "";
  for (const other of others) {
    const otherIds = new Set(other.route.map((e) => e.systemId.toLowerCase()));
    let inter = 0;
    for (const id of thisIds) if (otherIds.has(id)) inter++;
    if (inter > maxOverlap) {
      maxOverlap = inter;
      maxOther = other.botName;
    }
  }
  const pct = route.length > 0 ? maxOverlap / route.length : 0;
  if (others.length > 0) {
    ctx.log("system", `Fixed route overlap vs ${others.length} other bot(s): max ${maxOverlap} systems (${(pct * 100).toFixed(0)}%) with ${maxOther || "none"}`);
    if (maxOverlap > FIXED_ROUTE_OVERLAY_WARN_COUNT || pct > FIXED_ROUTE_OVERLAY_WARN_PCT) {
      ctx.log("warn", `Fixed route HIGH OVERLAP with ${maxOther}: ${maxOverlap} systems (${(pct * 100).toFixed(0)}%)`);
    }
  }
}

/** Full system exploration for one fixed-route target, reusing existing POI
 *  scanning logic and staleness thresholds (STATION_REFRESH_MINS / RESOURCE_REFRESH_MINS).
 *  Returns true if the POI tour completed (or there was nothing to do), false
 *  if it aborted early (e.g. battle) so callers can avoid marking the system fresh. */
async function* exploreFixedRouteSystem(
  ctx: RoutineContext,
  systemId: string,
  opts: { avoidWormholes?: boolean } = {},
): AsyncGenerator<string, boolean, void> {
  const { bot } = ctx;
  const explorerSettings = getExplorerSettings(bot.username);

  await bot.refreshLocation();
  await bot.refreshShip();
  mapStore.markSystemVisited(systemId);
  explorerHistoryStore.recordVisit(bot.username, systemId);
  updateExplorerPosition(bot.username, systemId, null);
  await fetchSecurityLevel(ctx, systemId);

  let currentFaintSignatures: FaintSignature[] = [];
  let pois: SystemPOI[] = [];
  // POI ids already known before this survey, so the "revealed N new" log
  // reports genuinely-new POIs rather than the system's total POI count.
  const knownPoiIds = new Set((mapStore.getSystem(systemId)?.pois || []).map((p) => p.id));

  if (explorerSettings.scanPois) {
    yield "survey_system";
    const surveyResp = await bot.exec("survey_system");
    if (await checkBattleAfterCommand(ctx, surveyResp.notifications, "survey_system")) {
      ctx.log("combat", "Battle detected during survey - aborting system scan");
      return false;
    }
    if (!surveyResp.error) {
      const surveyResult = surveyResp.result as Record<string, unknown> | undefined;
      if (surveyResult && typeof surveyResult === "object") {
        bot.trackSurveyWildlife(surveyResult);
        currentFaintSignatures = extractFaintSignatures(surveyResult);
      }
      const refreshed = await getSystemInfo(ctx);
      const newPoiCount = refreshed.pois.filter((p) => !knownPoiIds.has(p.id)).length;
      if (newPoiCount > 0) {
        ctx.log("info", `Survey revealed ${newPoiCount} new POI(s) in ${systemId}`);
      }
      pois = refreshed.pois;
    } else {
      const msg = surveyResp.error.message.toLowerCase();
      if (!msg.includes("already") && !msg.includes("cooldown")) {
        ctx.log("info", `Survey: ${surveyResp.error.message}`);
      }
    }
  } else {
    const info = await getSystemInfo(ctx);
    pois = info.pois;
  }

  // ── Classify POIs and determine what needs visiting ──
  const toVisit: Array<{ poi: SystemPOI; reason: string }> = [];
  for (const poi of pois) {
    const isStation = isStationPoi(poi);
    const isMinable = isMinablePoi(poi.type);
    const isScenic = isScenicPoi(poi.type);
    const minutesAgo = mapStore.minutesSinceExplored(systemId, poi.id);

    if (isStation) {
      if (minutesAgo < STATION_REFRESH_MINS) continue;
      toVisit.push({ poi, reason: minutesAgo === Infinity ? "new" : "refresh" });
    } else if (isMinable) {
      const storedPoi = mapStore.getSystem(systemId)?.pois.find((p) => p.id === poi.id);
      const hasResourceData = (storedPoi?.resources?.length ?? 0) > 0;
      if (explorerSettings.surveyMode === "quick" && hasResourceData) {
        if (minutesAgo < RESOURCE_REFRESH_MINS) continue;
      }
      if (!hasResourceData) {
        toVisit.push({ poi, reason: "needs-resource-scan" });
      } else if (minutesAgo < RESOURCE_REFRESH_MINS) {
        continue;
      } else {
        toVisit.push({ poi, reason: "refresh" });
      }
    } else if (isScenic) {
      if (explorerSettings.surveyMode === "quick") {
        // Intentionally skipped in quick mode — mark explored so it doesn't
        // pin the system as perpetually stale (minutesSinceExplored stays Infinity).
        mapStore.markExplored(systemId, poi.id);
        continue;
      }
      if (minutesAgo < Infinity) continue;
      toVisit.push({ poi, reason: "new" });
    } else {
      if (explorerSettings.surveyMode === "quick") {
        mapStore.markExplored(systemId, poi.id);
        continue;
      }
      if (minutesAgo < RESOURCE_REFRESH_MINS) continue;
      toVisit.push({ poi, reason: minutesAgo === Infinity ? "new" : "refresh" });
    }
  }

  // Chase faint signatures (creature hints)
  if (currentFaintSignatures.length > 0 && explorerSettings.mode !== "visit_all") {
    const sigPois = findPoisFromFaintSignatures(currentFaintSignatures, pois);
    for (const poi of sigPois) {
      if (!toVisit.some((t) => t.poi.id === poi.id)) {
        toVisit.push({ poi, reason: "faint-signature" });
      }
    }
    if (sigPois.length > 0) {
      ctx.log("wildlife", `Following ${sigPois.length} faint signature(s) in ${systemId}: ${sigPois.map((p) => p.name).join(", ")}`);
    }
  }

  if (toVisit.length === 0) {
    ctx.log("info", `${systemId}: all POIs up to date — moving on`);
    return true;
  }
  ctx.log("info", `${systemId}: ${toVisit.length} POI(s) to visit`);

  // ── Visit each POI ──
  for (const { poi } of toVisit) {
    if (bot.state !== "running") break;
    updateExplorerPosition(bot.username, systemId, poi.id);

    const isMinable = isMinablePoi(poi.type);
    const isStation = isStationPoi(poi);

    const poiFueled = await ensureFueled(ctx, FUEL_SAFETY_PCT);
    if (!poiFueled) {
      ctx.log("error", `Could not refuel at ${systemId} — aborting POI tour`);
      break;
    }
    await bot.refreshLocation();
    if (bot.system !== systemId) break;
    await ensureUndocked(ctx);

    yield `visit_${poi.id}`;
    const travelResp = await bot.exec("travel", { target_poi: poi.id });
    if (await checkBattleAfterCommand(ctx, travelResp.notifications, "travel")) continue;
    if (travelResp.error && !travelResp.error.message.includes("already")) continue;
    bot.poi = poi.id;

    // ── Wormhole test ──
    const isWormholePoi = poi.id.startsWith("wh_") || poi.type?.includes("wormhole");
    if (isWormholePoi) {
      // Frontier update routes stay inside the mapped frontier group. Do not
      // let a random wormhole pull the bot off the planned route.
      if (opts.avoidWormholes) {
        mapStore.markExplored(systemId, poi.id);
        continue;
      }
      // Check fuel cells before testing wormhole - if we get dropped in a frontier
      // system with no station and no fuel cells, we'll be stuck
      await bot.refreshCargo();
      const cargoCells = getCargoFuelCells(bot);
      if (cargoCells.cells === 0) {
        ctx.log("warn", `🌌 Wormhole ${poi.id} found but NO FUEL CELLS in cargo — skipping to avoid getting stranded in frontier system`);
        mapStore.markExplored(systemId, poi.id);
        continue;
      }
      ctx.log("info", `🌌 Testing wormhole ${poi.id} (${cargoCells.cells} fuel cells available)...`);
      const jumpResp = await bot.exec("jump", { target_poi: poi.id });
      if (jumpResp.error) {
        mapStore.markExplored(systemId, poi.id);
        await bot.refreshLocation();
        continue;
      }
      const r = jumpResp.result as Record<string, unknown> | undefined;
      if (r && r.action === "jumped") {
        const destSystemId = (r.system_id as string) || "";
        mapStore.markExplored(systemId, poi.id);
        if (destSystemId) mapStore.markExplored(destSystemId, (r.poi as string) || poi.id);
      }
      await bot.refreshLocation();
      if (bot.system && bot.system !== systemId) {
        ctx.log("info", `Wormhole dropped us in ${bot.system} (off route from ${systemId}) — returning to route target on next cycle`);
        return false;
      }
      continue;
    }

    if (isMinable) {
      yield* scanResourcePoi(ctx, systemId, poi);
    } else if (isStation) {
      yield* scanStation(ctx, systemId, poi);
    } else {
      yield* visitOtherPoi(ctx, systemId, poi, new Set<string>());
    }

    mapStore.markExplored(systemId, poi.id);
  }

  return true;
}

/** Fixed-route explorer: walks a pre-determined route through all known
 *  systems, fully surveys each, loops home to restock, then restarts. */
export async function* fixedRouteRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;
  const FUEL_THRESHOLD_PCT = 30;
  const BLOCKED_PAUSE_MS = 60_000;

  let sendBotChat: ((content: string, channel: BotChatChannel, recipients?: string[], metadata?: Record<string, unknown>) => void) | undefined;
  let getAllBotNames: (() => string[]) | undefined;
  if (ctx.sendBotChat) sendBotChat = ctx.sendBotChat;
  if (ctx.getAllBotNames) getAllBotNames = ctx.getAllBotNames;

  let consecutiveFailures = 0;
  let startupPrepped = false;

  while (bot.state === "running") {
    // ── Death recovery ──
    const alive = await detectAndRecoverFromDeath(ctx);
    if (!alive) { await ctx.sleep(30000); continue; }

    await ensureAutoCloak(ctx, getExplorerSettings(bot.username).autoCloak);

    // ── Battle check ──
    if (await checkAndFleeFromBattle(ctx, "fixed_route")) {
      await ctx.sleep(5000);
      continue;
    }

    // ── Re-check mode (user may have changed it, or session restarted) ──
    const modeCheck = getExplorerSettings(bot.username);
    if (modeCheck.mode !== "fixed_route") {
      ctx.log("system", `Mode changed to ${modeCheck.mode} — leaving fixed_route...`);
      explorerFixedPathStore.removeFixedPath(bot.username);
      if (modeCheck.mode === "frontier_exploration") {
        yield* frontierExplorationRoutine(ctx);
      }
      if (modeCheck.mode === "frontier_survey") {
        yield* frontierSurveyRoutine(ctx);
      }
      if (modeCheck.mode === "frontier_update") {
        yield* frontierUpdateRoutine(ctx);
      }
      return;
    }

    // ── Check fuel cell depletion — return to home base if enabled and out of fuel cells ──
    // Runs before any refuel gate so a stranded bot returns home instead of looping.
    if (modeCheck.returnToHomeOnFuelCellDepletion) {
      const fuelCellCheck = await checkFuelCellInventory(ctx);
      if (fuelCellCheck.totalFuelCells < 3) {
        ctx.log("system", `Fuel cells almost depleted (${fuelCellCheck.totalFuelCells} remaining) — returning to home base to restock`);
        yield "return_to_home_fuel_cells";
        const returned = await returnToHomeBaseForFuelCells(ctx);
        if (returned) {
          await bot.refreshLocation();
          ctx.log("info", `Returned to home base — continuing fixed route`);
          continue;
        }
      }
    }

    // ── Load / ensure route ──
    let fixed = explorerFixedPathStore.getFixedPath(bot.username);
    if (!fixed) {
      const cloakAvailable = await hasCloakModule(ctx);
      const homeBase = getGlobalHomeBase();
      const homeSystem = homeBase.system || bot.system || "sol";
      const graph = buildFixedRouteGraph(bot, cloakAvailable);
      const route = generateFixedRoute(graph, homeSystem);
      if (route.length === 0) {
        ctx.log("error", "Fixed route: no reachable systems to route through — retrying in 30s");
        await ctx.sleep(30000);
        continue;
      }
      const entry: ExplorerFixedPath = {
        botName: bot.username,
        routeId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
        createdAt: now(),
        updatedAt: now(),
        status: "active",
        cloakAvailable,
        homeSystem,
        currentIndex: 0,
        route,
        lastRouteRegen: Date.now(),
      };
      explorerFixedPathStore.upsertFixedPath(entry);
      explorerFixedPathStore.flushSync();
      fixed = entry;
      ctx.log("system", `Fixed route built — ${route.length} systems, cloak=${cloakAvailable}, home=${homeSystem}, start=${route[0].systemId}`);
      logFixedRouteOverlap(bot.username, route, ctx);
    }

    // ── Startup prep: dock, load fuel cells to max, refuel tank, repair hull ──
    if (!startupPrepped) {
      startupPrepped = true;
      ctx.log("system", "Fixed route: startup prep — docking to load fuel cells, refuel tank, and repair hull...");
      const { pois: startPois } = await getSystemInfo(ctx);
      const startStation = findStation(startPois);
      if (startStation) {
        if (bot.poi !== startStation.id) {
          await ensureUndocked(ctx);
          const tResp = await bot.exec("travel", { target_poi: startStation.id });
          if (tResp.error && !tResp.error.message.includes("already")) {
            ctx.log("warn", `Could not reach startup station ${startStation.name}: ${tResp.error.message}`);
          }
        }
        if (!bot.docked) {
          const dResp = await bot.exec("dock");
          if (!dResp.error || dResp.error.message.includes("already")) {
            bot.docked = true;
          }
        }
      }
      if (bot.docked) {
        await collectFromStorage(ctx);
        const settings = getExplorerSettings(bot.username);
        if (settings.loadFuelCellsAtHome) {
          await loadFuelCellsToMax(ctx);
        }
        await tryRefuel(ctx);
        await bot.refreshShip();
        const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
        if (hullPct <= 40) {
          ctx.log("system", `Hull critical (${hullPct}%) — repairing at startup station`);
          await repairShip(ctx);
        }
        await bot.refreshShip();
        const fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
        ctx.log("system", `Startup prep complete — Fuel: ${fuelPct}% | Cargo: ${bot.cargo}/${bot.cargoMax} | Hull: ${hullPct}%`);
      } else {
        ctx.log("warn", "Fixed route: no station in current system for startup prep — proceeding with current fuel/cargo");
      }
      await ensureUndocked(ctx);
    }

    // ── Check if we're in a frontier system (many new systems discovered that are unreachable) ──
    // This detects when fixed_route is being used in a frontier pocket and should switch modes
    const currentSettings = getExplorerSettings(bot.username);
    if (currentSettings.mode === "fixed_route") {
      // Check if we're stuck in a frontier by seeing how many systems in our route are unreachable
      const mapResp = await bot.exec("get_map");
      if (mapResp.result && typeof mapResp.result === "object") {
        const mapData = mapResp.result as Record<string, unknown>;
        const systems = (mapData.systems as Array<Record<string, unknown>>) || [];
        const routeIds = new Set(fixed.route.map((e) => e.systemId.toLowerCase()));
        let newSystemCount = 0;
        let unreachableCount = 0;
        
        for (const s of systems) {
          const id = ((s.system_id as string) || (s.id as string) || "").toLowerCase();
          if (id && !routeIds.has(id)) {
            newSystemCount++;
          }
        }
        
        // Check how many route targets are unreachable from current position
        const currentSystem = bot.system;
        if (currentSystem) {
          for (const target of fixed.route.slice(fixed.currentIndex, fixed.currentIndex + 20)) {
            const route = mapStore.findRoute(currentSystem, target.systemId, getEffectiveSystemBlacklist(bot));
            if (!route || route.length <= 1) {
              unreachableCount++;
            }
          }
        }
        
        // If we have many new systems AND many unreachable targets, we're likely in a frontier
        if (newSystemCount > 10 && unreachableCount > 5) {
          ctx.log("exploration", `🌌 FRONTIER DETECTED: ${newSystemCount} new systems discovered, ${unreachableCount}/20 next targets unreachable from ${bot.system}`);
          ctx.log("exploration", `Switching to frontier_exploration mode for thorough pocket exploration...`);
          setExplorerMode(bot.username, "frontier_exploration");
          // The mode check at the top of the loop will handle the switch
          continue;
        }
      }
    }

const homeSystem = fixed.homeSystem || getGlobalHomeBase().system || "sol";

    // ── New-system detection: regenerate if get_map reveals systems not in route ──
    // Only regenerate every 30 seconds to avoid spam
    const nowTs = Date.now();
    if (!fixed.lastRouteRegen || (nowTs - fixed.lastRouteRegen) > 30000) {
      const mapResp = await bot.exec("get_map");
      if (mapResp.result && typeof mapResp.result === "object") {
        const mapData = mapResp.result as Record<string, unknown>;
        const systems = (mapData.systems as Array<Record<string, unknown>>) || [];
        const routeIds = new Set(fixed.route.map((e) => e.systemId.toLowerCase()));
        const newSystems: Array<Record<string, unknown>> = [];
        for (const s of systems) {
          const id = ((s.system_id as string) || (s.id as string) || "").toLowerCase();
          if (id && !routeIds.has(id)) newSystems.push(s);
        }
        if (newSystems.length > 0) {
          const names = newSystems.map((s) => (s.name as string) || (s.system_id as string) || (s.id as string)).join(", ");
          ctx.log("system", `NEW SYSTEM DISCOVERED: ${names} — regenerating fixed route...`);
          if (sendBotChat && getAllBotNames) {
            const others = getAllBotNames().filter((n) => n.toLowerCase() !== bot.username.toLowerCase());
            if (others.length) {
              sendBotChat(`🗺️ ${bot.username} discovered new system(s): ${names} — regenerating fixed route`, "coordination", others);
            }
          }
          const cloakAvailable = fixed.cloakAvailable ?? (await hasCloakModule(ctx));
          const graph = buildFixedRouteGraph(bot, cloakAvailable);
          const route = generateFixedRoute(graph, homeSystem);
          if (route.length > 0) {
            const entry: ExplorerFixedPath = {
              ...fixed,
              route,
              currentIndex: Math.min(fixed.currentIndex, Math.max(0, route.length - 1)),
              updatedAt: now(),
              status: "active",
              cloakAvailable,
              lastRouteRegen: nowTs,
            };
            explorerFixedPathStore.upsertFixedPath(entry);
            explorerFixedPathStore.flushSync();
            fixed = entry;
            ctx.log("system", `Fixed route regenerated — ${route.length} systems`);
            logFixedRouteOverlap(bot.username, route, ctx);
          }
        }
      }
      fixed.lastRouteRegen = nowTs;
    }

    // ── Route complete → navigate home, restock fuel cells, restart ──
    if (fixed.currentIndex >= fixed.route.length) {
      const lastEntry = fixed.route.length > 0 ? fixed.route[fixed.route.length - 1] : null;
      const lastLabel = lastEntry ? `${lastEntry.systemId} (#${fixed.route.length}/${fixed.route.length})` : `end of route`;
      ctx.log("system", `Fixed route complete — reached final system ${lastLabel}; returning home to restock fuel cells and restart the full cycle...`);
      const homeOk = await returnToHomeBaseForFuelCells(ctx);
      if (!homeOk) {
        ctx.log("error", "Fixed route: could not reach home base to restock — waiting 30s");
        await ctx.sleep(30000);
        continue;
      }
      explorerFixedPathStore.setCurrentIndex(bot.username, 0);
      explorerFixedPathStore.flushSync();
      fixed = explorerFixedPathStore.getFixedPath(bot.username)!;
      fixed.currentIndex = 0;
      fixed.lastRouteRegen = Date.now();
      consecutiveFailures = 0;
      ctx.log("system", `Fixed route cycle complete — restarted from system 1/${fixed.route.length}`);
      continue;
    }

    const target = fixed.route[fixed.currentIndex];

    // ── Blocked skip: unreachable system ──
    const blacklistSet = new Set(getEffectiveSystemBlacklist(bot).map((b) => b.toLowerCase()));
    const targetBlocked =
      (!fixed.cloakAvailable && blacklistSet.has(target.systemId.toLowerCase())) ||
      isTemporarilyBlacklisted(target.systemId) ||
      target.blockedCount >= 5;

    if (targetBlocked) {
      explorerFixedPathStore.incrementBlockedCount(bot.username, target.order);
      explorerFixedPathStore.flushSync();
      consecutiveFailures++;
      ctx.log("warn", `Fixed route: skipping blocked system ${target.systemId} (blockedCount=${target.blockedCount + 1})`);
      if (consecutiveFailures >= 5) {
        ctx.log("warn", "Fixed route: 5 consecutive failures — pausing 60s");
        await ctx.sleep(BLOCKED_PAUSE_MS);
        consecutiveFailures = 0;
      }
      fixed.currentIndex++;
      explorerFixedPathStore.setCurrentIndex(bot.username, fixed.currentIndex);
      explorerFixedPathStore.flushSync();
      fixed = explorerFixedPathStore.getFixedPath(bot.username)!;
      continue;
    }
    consecutiveFailures = 0;

    // ── Mid-route fuel check ──
    const fueled = await ensureFueled(ctx, FUEL_THRESHOLD_PCT);
    if (!fueled) {
      ctx.log("system", `Fixed route: low fuel before ${target.systemId} — excursion to home base`);
      explorerFixedPathStore.flushSync();
      await returnToHomeBaseForFuelCells(ctx);
      continue; // resume at same currentIndex
    }

    // ── Travel to target ──
    ctx.log("travel", `Fixed route: jumping to ${target.systemId} (${fixed.currentIndex + 1}/${fixed.route.length})`);
    const arrived = await navigateToSystem(ctx, target.systemId, {
      fuelThresholdPct: FUEL_THRESHOLD_PCT,
      hullThresholdPct: 30,
      skipBlacklist: fixed.cloakAvailable,
      ignoreBlacklistWhenCloaked: true,
      ignorePiratesWhenCloaked: true,
      homeSystem,
    });
    if (!arrived) {
      ctx.log("warn", `Fixed route: could not reach ${target.systemId} — blocking and skipping`);
      explorerFixedPathStore.incrementBlockedCount(bot.username, target.order);
      explorerFixedPathStore.flushSync();
      consecutiveFailures++;
      fixed.currentIndex++;
      explorerFixedPathStore.setCurrentIndex(bot.username, fixed.currentIndex);
      explorerFixedPathStore.flushSync();
      fixed = explorerFixedPathStore.getFixedPath(bot.username)!;
      continue;
    }

    // ── Full system exploration ──
    yield* exploreFixedRouteSystem(ctx, target.systemId);

    // ── Advance index ──
    explorerFixedPathStore.markEntryExplored(bot.username, target.order, now());
    fixed.currentIndex++;
    explorerFixedPathStore.setCurrentIndex(bot.username, fixed.currentIndex);
    explorerFixedPathStore.flushSync();
    fixed = explorerFixedPathStore.getFixedPath(bot.username)!;

    await ctx.sleep(1000);
  }
}

// ── Frontier Update Routine ───────────────────────────────────────

interface FrontierUpdateGroup {
  index: number;
  systems: StoredSystem[];
  ids: Set<string>;
  idByKey: Map<string, string>;
  adj: Map<string, string[]>;
  center: { x: number; y: number };
  staleIds: Set<string>;
}

interface FrontierTransition {
  kind: "direct" | "via-main";
  from: string;
  to: string;
  cost: number;
  viaMain?: string;
  toMain?: string;
}

interface FrontierUpdateState {
  scanned: number;
  pathfinderJumps: number;
  /** Group index we most recently scanned — avoided as the next transition
   *  target so the bot doesn't ping-pong between the same two groups. */
  lastGroupIndex?: number;
}

/** True when a frontier system has never been scanned, was never visited, or
 *  has POIs whose normal refresh interval has elapsed. */
function isFrontierSystemStale(sys: StoredSystem): boolean {
  if (!sys.visited) return true;
  if (!sys.pois || sys.pois.length === 0) return true;

  for (const poi of sys.pois) {
    const minutes = mapStore.minutesSinceExplored(sys.id, poi.id);
    if (!Number.isFinite(minutes)) return true;

    const hasBase = poi.has_base || !!poi.base_id;
    if (hasBase) {
      if (minutes >= STATION_REFRESH_MINS) return true;
    } else if (isMinablePoi(poi.type)) {
      if (minutes >= RESOURCE_REFRESH_MINS) return true;
    } else if (minutes >= RESOURCE_REFRESH_MINS) {
      return true;
    }
  }
  return false;
}

/** Loose system key matching mapstore's normalization. The public map can
 *  contain case/space variants of the same system (e.g. "hr_8832" and
 *  "HR 8832"); collapsing them prevents duplicate frontier nodes. */
function frontierSystemKey(systemId: string): string {
  return systemId.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Build the regular-connection components that make up the frontier. */
function buildFrontierUpdateGroups(): FrontierUpdateGroup[] {
  const frontier = mapStore.getSystems().filter((sys) => mapStore.isFrontierSystem(sys.id));
  const byKey = new Map<string, StoredSystem>();
  for (const sys of frontier) {
    const key = frontierSystemKey(sys.id);
    const existing = byKey.get(key);
    if (!existing ||
        (!existing.position && sys.position) ||
        (existing.pois.length === 0 && sys.pois.length > 0)) {
      byKey.set(key, sys);
    }
  }

  const seen = new Set<string>();
  const groups: FrontierUpdateGroup[] = [];

  for (const start of byKey.values()) {
    const startKey = frontierSystemKey(start.id);
    if (seen.has(startKey)) continue;

    const queue: StoredSystem[] = [start];
    const members: StoredSystem[] = [];
    seen.add(startKey);

    while (queue.length > 0) {
      const cur = queue.shift()!;
      members.push(cur);
      for (const conn of cur.connections || []) {
        const nextKey = frontierSystemKey(conn.system_id || "");
        if (!nextKey || seen.has(nextKey)) continue;
        const next = byKey.get(nextKey);
        if (!next) continue;
        seen.add(nextKey);
        queue.push(next);
      }
    }

    members.sort((a, b) => a.id.localeCompare(b.id));
    const idByKey = new Map<string, string>();
    const ids = new Set<string>();
    const adj = new Map<string, string[]>();
    for (const member of members) {
      const key = frontierSystemKey(member.id);
      idByKey.set(key, member.id);
      ids.add(key);
      adj.set(key, []);
    }

    for (const member of members) {
      const fromKey = frontierSystemKey(member.id);
      for (const conn of member.connections || []) {
        const toKey = frontierSystemKey(conn.system_id || "");
        if (!toKey || !ids.has(toKey)) continue;
        adj.get(fromKey)!.push(toKey);
      }
    }

    let sx = 0;
    let sy = 0;
    let positioned = 0;
    for (const member of members) {
      if (!member.position) continue;
      sx += member.position.x;
      sy += member.position.y;
      positioned++;
    }

    groups.push({
      index: groups.length,
      systems: members,
      ids,
      idByKey,
      adj,
      center: positioned > 0 ? { x: sx / positioned, y: sy / positioned } : { x: 0, y: 0 },
      staleIds: new Set(members.filter((m) => isFrontierSystemStale(m)).map((m) => frontierSystemKey(m.id))),
    });
  }

  return groups;
}

function findFrontierUpdateGroup(groups: FrontierUpdateGroup[], systemId: string): FrontierUpdateGroup | null {
  const key = frontierSystemKey(systemId);
  return groups.find((g) => g.ids.has(key)) || null;
}

/** Shortest path between two systems inside one regular frontier component. */
function regularPathInFrontierGroup(group: FrontierUpdateGroup, fromSystemId: string, toSystemId: string): string[] | null {
  const from = frontierSystemKey(fromSystemId);
  const to = frontierSystemKey(toSystemId);
  if (from === to) return [from];
  if (!group.ids.has(from) || !group.ids.has(to)) return null;

  const prev = new Map<string, string | null>([[from, null]]);
  const queue: string[] = [from];
  let head = 0;

  while (head < queue.length) {
    const cur = queue[head++];
    for (const next of group.adj.get(cur) || []) {
      if (prev.has(next)) continue;
      prev.set(next, cur);
      if (next === to) {
        const path: string[] = [to];
        let cursor: string | null = cur;
        while (cursor) {
          path.push(cursor);
          cursor = prev.get(cursor) ?? null;
        }
        return path.reverse();
      }
      queue.push(next);
    }
  }
  return null;
}

/** Visit timestamps for systems other bots looked at recently. */
function getRecentFrontierVisitTimes(botName: string, windowMs: number): Map<string, number> {
  const result = new Map<string, number>();
  const cutoff = Date.now() - windowMs;
  const data = explorerHistoryStore.getData();

  for (const [name, records] of Object.entries(data.bots)) {
    if (name.toLowerCase() === botName.toLowerCase()) continue;
    for (const record of records) {
      const ts = new Date(record.visitedAt).getTime();
      if (!Number.isFinite(ts) || ts < cutoff) continue;
      const key = frontierSystemKey(record.systemId);
      if (ts > (result.get(key) ?? 0)) result.set(key, ts);
    }
  }
  return result;
}

function frontierOverlapPenalty(systemId: string, recentVisits: Map<string, number>): number {
  const ts = recentVisits.get(frontierSystemKey(systemId));
  if (!ts) return 0;
  const minutes = (Date.now() - ts) / 60000;
  if (minutes < 20) return 12;
  if (minutes < 60) return 6;
  return 2;
}

/** Greedy nearest-neighbour ordering with optional fixed end node. */
function nearestFrontierOrder<T>(
  start: T,
  nodes: T[],
  distance: (a: T, b: T) => number,
  end?: T,
): T[] {
  const remaining = new Set<T>();
  for (const node of nodes) {
    if (node === start) continue;
    if (end !== undefined && node === end) continue;
    remaining.add(node);
  }

  const order: T[] = [];
  let current = start;
  while (remaining.size > 0) {
    let best: T | null = null;
    let bestDistance = Infinity;
    for (const candidate of remaining) {
      const d = distance(current, candidate);
      if (d < bestDistance) {
        bestDistance = d;
        best = candidate;
      }
    }
    if (best === null) break;
    order.push(best);
    remaining.delete(best);
    current = best;
  }

  if (end !== undefined && end !== start) order.push(end);
  return order;
}

/** 2-opt improvement for an open path with a fixed start node. */
function improveFrontierOpenOrder<T>(start: T, order: T[], distance: (a: T, b: T) => number): T[] {
  if (order.length < 2) return [...order];
  const result = [...order];
  let improved = true;
  let guard = 0;

  while (improved && guard++ < 20) {
    improved = false;
    for (let i = 0; i < result.length - 1; i++) {
      for (let j = i + 1; j < result.length; j++) {
        const prev = i === 0 ? start : result[i - 1];
        const next = j === result.length - 1 ? null : result[j + 1];
        const oldCost = distance(prev, result[i]) + (next ? distance(result[j], next) : 0);
        const newCost = distance(prev, result[j]) + (next ? distance(result[i], next) : 0);
        if (newCost + 1e-9 < oldCost) {
          let left = i;
          let right = j;
          while (left < right) {
            const tmp = result[left];
            result[left] = result[right];
            result[right] = tmp;
            left++;
            right--;
          }
          improved = true;
        }
      }
    }
  }
  return result;
}

function orderFrontierUpdateGroups(
  startGroup: FrontierUpdateGroup,
  groups: FrontierUpdateGroup[],
  recentVisits: Map<string, number>,
): FrontierUpdateGroup[] {
  const remaining = groups.filter((g) => g.index !== startGroup.index && g.staleIds.size > 0);
  if (remaining.length === 0) return [startGroup];

  const distance = (a: FrontierUpdateGroup, b: FrontierUpdateGroup): number => {
    const dx = a.center.x - b.center.x;
    const dy = a.center.y - b.center.y;
    let overlap = 0;
    for (const id of b.staleIds) overlap += frontierOverlapPenalty(id, recentVisits);
    overlap = overlap / Math.max(1, b.staleIds.size);
    return Math.sqrt(dx * dx + dy * dy) + overlap * 100;
  };

  const order = nearestFrontierOrder(startGroup, remaining, distance);
  const improved = improveFrontierOpenOrder(startGroup, order, distance);
  return [startGroup, ...improved];
}

interface MainGateway {
  systemId: string;
  frontierId: string;
  distance: number;
}

/** Find a main-network system with a safe direct pathfinder jump to/from a
 *  frontier system. Searches nearest candidates first. */
function findFrontierMainGateway(
  frontierId: string,
  direction: "from" | "to",
  blacklist: string[],
  cache: Map<string, MainGateway | null>,
): MainGateway | null {
  const key = `${frontierId.toLowerCase()}:${direction}`;
  if (cache.has(key)) return cache.get(key)!;

  const frontier = mapStore.getSystem(frontierId);
  if (!frontier?.position) {
    cache.set(key, null);
    return null;
  }

  const blacklistSet = new Set(blacklist.map((s) => s.toLowerCase()));
  const candidates = mapStore.getSystems()
    .filter((sys) => !!sys.position && !mapStore.isFrontierSystem(sys.id) && !isPirateSystem(sys.id))
    .filter((sys) => !blacklistSet.has(sys.id.toLowerCase()))
    .map((sys) => {
      const dx = sys.position!.x - frontier.position!.x;
      const dy = sys.position!.y - frontier.position!.y;
      return { sys, distance: Math.sqrt(dx * dx + dy * dy) };
    })
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 80);

  for (const candidate of candidates) {
    const safe = direction === "from"
      ? mapStore.computeSafePathfinderBearing(frontierId, candidate.sys.id)
      : mapStore.computeSafePathfinderBearing(candidate.sys.id, frontierId);
    if (safe?.safe && safe.landing) {
      const gateway: MainGateway = {
        systemId: candidate.sys.id,
        frontierId,
        distance: candidate.distance,
      };
      cache.set(key, gateway);
      return gateway;
    }
  }

  cache.set(key, null);
  return null;
}

/**
 * Estimated real-time cost (in seconds) of one normal in-group jump used when
 * staging toward a frontier-to-frontier pathfinder jump.
 *
 * Frontier transition costs are compared on a single axis: the pathfinder leg
 * contributes its euclidean position distance, which is ≈ flight seconds
 * (PATHFINDER_SPEED = 10 GU/tick, 1 tick = 10s → proj ≈ seconds). A normal
 * jump (bot.calculateJumpTimeout) only takes ~30-90s depending on ship speed,
 * plus a little overhead to undock/arrive. Using a realistic per-hop estimate
 * keeps both legs in the same units, so the planner will happily hop a few safe
 * systems within the current group to reach a much shorter jump-off point
 * instead of over-penalising staging and firing one enormous pathfinder jump
 * from whatever system it happens to be in.
 */
const FRONTIER_STAGING_HOP_SECONDS = 90;

/** Pick the cheapest safe way to move from one frontier component to another.
 *  Prefers a direct pathfinder jump; otherwise routes through the main network. */
function findFrontierTransition(
  fromSystemId: string,
  fromGroup: FrontierUpdateGroup,
  toGroup: FrontierUpdateGroup,
  blacklist: string[],
  gatewayCache: Map<string, MainGateway | null>,
): FrontierTransition | null {
  const fromLower = fromSystemId.toLowerCase();
  if (!fromGroup.ids.has(frontierSystemKey(fromLower))) return null;

  const staging = fromGroup.systems
    .filter((sys) => !!sys.position)
    .map((sys) => {
      const path = regularPathInFrontierGroup(fromGroup, fromLower, sys.id.toLowerCase());
      return { sys, hops: path ? path.length - 1 : Infinity };
    })
    .filter((entry) => Number.isFinite(entry.hops))
    .sort((a, b) => a.hops - b.hops);

  let best: FrontierTransition | null = null;

  for (const from of staging) {
    const fromPos = from.sys.position!;
    const currentToStaging = from.hops * FRONTIER_STAGING_HOP_SECONDS;

    for (const to of toGroup.systems) {
      if (!to.position) continue;
      const safe = mapStore.computeSafePathfinderBearing(from.sys.id, to.id);
      if (!safe?.safe || !safe.landing) continue;
      const dx = to.position.x - fromPos.x;
      const dy = to.position.y - fromPos.y;
      const cost = currentToStaging + Math.sqrt(dx * dx + dy * dy);
      if (!best || cost < best.cost) {
        best = {
          kind: "direct",
          from: from.sys.id,
          to: to.id,
          cost,
        };
      }
    }
  }

  if (best) return best;

  for (const from of staging) {
    const gatewayFrom = findFrontierMainGateway(from.sys.id, "from", blacklist, gatewayCache);
    if (!gatewayFrom) continue;
    const fromPos = from.sys.position!;
    const stagingCost = from.hops * FRONTIER_STAGING_HOP_SECONDS;
    const frontierToMain = Math.sqrt(
      Math.pow(fromPos.x - (mapStore.getSystem(gatewayFrom.systemId)?.position?.x ?? fromPos.x), 2) +
      Math.pow(fromPos.y - (mapStore.getSystem(gatewayFrom.systemId)?.position?.y ?? fromPos.y), 2),
    );

    for (const to of toGroup.systems) {
      if (!to.position) continue;
      const gatewayTo = findFrontierMainGateway(to.id, "to", blacklist, gatewayCache);
      if (!gatewayTo) continue;

      const route = mapStore.findRoute(gatewayFrom.systemId, gatewayTo.systemId, blacklist);
      if (!route) continue;
      const mainJumps = Math.max(0, route.length - 1);

      const toPos = to.position;
      const gatewayToPos = mapStore.getSystem(gatewayTo.systemId)?.position;
      const mainToFrontier = gatewayToPos
        ? Math.sqrt(Math.pow(toPos.x - gatewayToPos.x, 2) + Math.pow(toPos.y - gatewayToPos.y, 2))
        : 0;

      const cost = stagingCost + frontierToMain + mainJumps * FRONTIER_STAGING_HOP_SECONDS + mainToFrontier;
      if (!best || cost < best.cost) {
        best = {
          kind: "via-main",
          from: from.sys.id,
          to: to.id,
          viaMain: gatewayFrom.systemId,
          toMain: gatewayTo.systemId,
          cost,
        };
      }
    }
  }

  return best;
}

async function performFrontierPathfinderJump(ctx: RoutineContext, targetSystemId: string): Promise<boolean> {
  const { bot } = ctx;
  if (bot.state !== "running") return false;
  await bot.refreshShipMods();
  if (!bot.hasPathfinderDrive) {
    ctx.log("error", "Frontier update pathfinder jump attempted without a Pathfinder Drive.");
    return false;
  }

  // If a previous jump is still in transit, don't issue a new one — wait for it
  // to land (or abort if stopped) so we never stack pending jump actions.
  if (bot.inTransit) {
    ctx.log("travel", "Frontier pathfinder jump deferred — ship already in transit, waiting to land...");
    for (let i = 0; i < 120 && bot.state === "running" && bot.inTransit; i++) {
      await bot.refreshPOI();
      if (!bot.inTransit) break;
      await ctx.sleep(5000);
    }
    if (bot.state !== "running") return false;
    await bot.refreshLocation();
    if (bot.inTransit) {
      ctx.log("warn", "Frontier pathfinder jump aborted — still in transit");
      return false;
    }
  }

  await ensureUndocked(ctx);
  // Pathfinder jumps require the cloak to be down. Always issue the decloak
  // (harmless if already down) so a stale isCloaked flag can't leave us cloaked
  // mid-jump, and remember whether we should re-cloak on the far side.
  const autoCloak = getExplorerSettings(bot.username).autoCloak;
  if (bot.state !== "running") return false;
  if (bot.isCloaked) {
    ctx.log("travel", "Disabling cloak for frontier pathfinder jump...");
  }
  await bot.exec("cloak", { enable: false });
  bot.isCloaked = false;

  try {
    if (bot.state !== "running") return false;
    ctx.log("travel", `Frontier pathfinder jump: ${bot.system} -> ${targetSystemId}`);
    await bot.performPathfinderJump(targetSystemId);

    if (bot.state !== "running") return false;

    // performPathfinderJump can return on its "all ticks elapsed" path a poll
    // before get_poi clears in_transit, in which case it never refreshes
    // this.system. For library (account) bots refreshLocation() is a no-op for
    // position, so bot.system would stay at the ORIGIN — making this falsely
    // report failure and, worse, causing every subsequent jump to be issued from
    // the wrong system ("<old system> is not connected to <target>"). Re-sync the
    // position from authoritative sources (get_poi / get_ship), waiting out any
    // last in-transit ticks, and judge success by the real position.
    for (let i = 0; i < 12 && bot.state === "running"; i++) {
      await bot.refreshPOI();
      if (!bot.inTransit) break;
      await ctx.sleep(5000);
    }
    if (bot.state !== "running") return false;
    await bot.refreshShip();
    await bot.refreshLocation();

    if (frontierSystemKey(bot.system) === frontierSystemKey(targetSystemId)) {
      ctx.log("travel", `Frontier pathfinder jump complete: arrived at ${bot.system}`);
      return true;
    }
    ctx.log("error", `Frontier pathfinder jump to ${targetSystemId} failed (now at ${bot.system})`);
    return false;
  } finally {
    // Re-cloak on the far side if autoCloak is on. This is the fix for the lost
    // explorer: the cloak was dropped for the jump and never restored.
    if (autoCloak && bot.state === "running") {
      await ensureAutoCloak(ctx, true);
    }
  }
}

async function travelWithinFrontierUpdateGroup(
  ctx: RoutineContext,
  group: FrontierUpdateGroup,
  fromSystemId: string,
  toSystemId: string,
  fuelThresholdPct: number,
): Promise<boolean> {
  const { bot } = ctx;
  if (bot.state !== "running") return false;
  const path = regularPathInFrontierGroup(group, fromSystemId, toSystemId);
  if (!path) {
    ctx.log("error", `No regular path in frontier group from ${fromSystemId} to ${toSystemId}`);
    return false;
  }
  if (path.length <= 1) return true;

  for (let i = 1; i < path.length; i++) {
    if (ctx.bot.state !== "running") return false;
    const nextKey = path[i];
    const nextSystemId = group.idByKey.get(nextKey);
    if (!nextSystemId) {
      ctx.log("error", `Could not resolve frontier system key ${nextKey}`);
      return false;
    }
    const arrived = await navigateToSystem(ctx, nextSystemId, {
      fuelThresholdPct,
      hullThresholdPct: 30,
      skipBlacklist: true,
    });
    if (!arrived) {
      ctx.log("error", `Could not move within frontier group to ${nextSystemId}`);
      return false;
    }
    ctx.bot.stats.totalSystems++;
  }
  return true;
}

async function travelFrontierTransition(
  ctx: RoutineContext,
  transition: FrontierTransition,
  fuelThresholdPct: number,
  state: FrontierUpdateState,
): Promise<boolean> {
  const { bot } = ctx;
  if (bot.state !== "running") return false;
  if (transition.kind === "direct") {
    const fueled = await ensureFueled(ctx, Math.max(fuelThresholdPct, 50));
    if (bot.state !== "running") return false;
    if (!fueled) {
      ctx.log("error", "Not enough fuel for frontier pathfinder transition");
      return false;
    }
    const ok = await performFrontierPathfinderJump(ctx, transition.to);
    if (bot.state !== "running") return false;
    if (ok) state.pathfinderJumps++;
    return ok;
  }

  if (!transition.viaMain || !transition.toMain) return false;

  const fueled = await ensureFueled(ctx, Math.max(fuelThresholdPct, 50));
  if (bot.state !== "running") return false;
  if (!fueled) {
    ctx.log("error", "Not enough fuel for frontier main-network transition");
    return false;
  }

  if (!await performFrontierPathfinderJump(ctx, transition.viaMain)) {
    if (bot.state !== "running") return false;
    return false;
  }
  if (bot.state !== "running") return false;
  state.pathfinderJumps++;

  if (frontierSystemKey(transition.viaMain) !== frontierSystemKey(transition.toMain)) {
    const arrived = await navigateToSystem(ctx, transition.toMain, {
      fuelThresholdPct,
      hullThresholdPct: 30,
      skipBlacklist: false,
    });
    if (bot.state !== "running") return false;
    if (!arrived) {
      ctx.log("error", `Could not cross main network to ${transition.toMain}`);
      return false;
    }
  }

  const fueledAgain = await ensureFueled(ctx, Math.max(fuelThresholdPct, 50));
  if (bot.state !== "running") return false;
  if (!fueledAgain) {
    ctx.log("error", "Not enough fuel for final frontier pathfinder jump");
    return false;
  }

  const ok = await performFrontierPathfinderJump(ctx, transition.to);
  if (bot.state !== "running") return false;
  if (ok) state.pathfinderJumps++;
  return ok;
}

async function* scanFrontierUpdateSystem(ctx: RoutineContext, systemId: string): AsyncGenerator<string, void, void> {
  const { bot } = ctx;
  await bot.refreshLocation();
  if (frontierSystemKey(bot.system) !== frontierSystemKey(systemId)) {
    ctx.log("warn", `Expected to be at ${systemId}, but location is ${bot.system} — skipping scan`);
    return;
  }

  ctx.log("exploration", `Frontier Update: scanning ${systemId}`);
  const completed = yield* exploreFixedRouteSystem(ctx, systemId, { avoidWormholes: true });
  mapStore.markSystemVisited(systemId);
  explorerAssignmentStore.recordCompletedSystem(bot.username, systemId);

  // Reconcile phantom POIs: hidden POIs preserved by mapStore.updateSystem that
  // the server no longer returns keep last_explored = null (minutesSinceExplored
  // === Infinity), which pins the system as perpetually stale and makes the group
  // planner route back to it forever. If the scan completed, mark every known POI
  // fresh so the system actually clears its stale flag and the run progresses.
  if (completed && mapStore.isFrontierSystem(systemId)) {
    mapStore.markAllPoisExplored(systemId);
  }
}

async function* scanFrontierUpdateGroup(
  ctx: RoutineContext,
  group: FrontierUpdateGroup,
  fuelThresholdPct: number,
  staleMinutes: number,
  state: FrontierUpdateState,
  maxSystems: number,
): AsyncGenerator<string, boolean, void> {
  const { bot } = ctx;
  const pending = new Set(group.staleIds);
  const recentVisits = getRecentFrontierVisitTimes(bot.username, staleMinutes * 60000);
  let guard = 0;

  while (pending.size > 0 && bot.state === "running" && state.scanned < maxSystems && guard++ < maxSystems * 4 + 100) {
    await bot.refreshLocation();
    const currentKey = frontierSystemKey(bot.system);

    if (!group.ids.has(currentKey)) {
      ctx.log("warn", `Left frontier group while scanning (${bot.system}) — aborting group scan`);
      return false;
    }

    if (pending.has(currentKey)) {
      const currentId = group.idByKey.get(currentKey)!;
      yield* scanFrontierUpdateSystem(ctx, currentId);
      pending.delete(currentKey);
      state.scanned++;
      if (state.scanned >= maxSystems) return true;
      continue;
    }

    let bestTarget: string | null = null;
    let bestPath: string[] | null = null;
    let bestScore = Infinity;

    for (const candidate of pending) {
      const path = regularPathInFrontierGroup(group, currentKey, candidate);
      if (!path) continue;
      const hops = path.length - 1;
      const score = hops + frontierOverlapPenalty(candidate, recentVisits);
      if (score < bestScore) {
        bestScore = score;
        bestTarget = candidate;
        bestPath = path;
      }
    }

    if (!bestTarget || !bestPath) {
      ctx.log("warn", `No reachable pending systems left in frontier group ${group.systems[0]?.name || group.index}`);
      return pending.size === 0;
    }

    for (let i = 1; i < bestPath.length; i++) {
      if (bot.state !== "running") return false;
      const nextKey = bestPath[i];
      const nextSystemId = group.idByKey.get(nextKey);
      if (!nextSystemId) {
        ctx.log("error", `Could not resolve frontier system key ${nextKey}`);
        return false;
      }

      if (nextKey !== currentKey) {
        const arrived = await navigateToSystem(ctx, nextSystemId, {
          fuelThresholdPct,
          hullThresholdPct: 30,
          skipBlacklist: true,
        });
        if (!arrived) {
          ctx.log("error", `Could not jump to ${nextSystemId} while scanning frontier group`);
          return false;
        }
        bot.stats.totalSystems++;
      }

      await bot.refreshLocation();
      if (frontierSystemKey(bot.system) !== nextKey) {
        ctx.log("warn", `Arrived at ${bot.system}, expected ${nextSystemId} — aborting group scan`);
        return false;
      }

      if (pending.has(nextKey)) {
        yield* scanFrontierUpdateSystem(ctx, nextSystemId);
        pending.delete(nextKey);
        state.scanned++;
        if (state.scanned >= maxSystems) return true;
      }
    }
  }

  return pending.size === 0;
}

async function frontierUpdateStartupPrep(ctx: RoutineContext): Promise<void> {
  const { bot } = ctx;
  const settings = getExplorerSettings(bot.username);
  const { pois } = await getSystemInfo(ctx);
  const station = findStation(pois);

  if (!station) {
    ctx.log("warn", "Frontier Update: no station in current system — starting with current fuel/cargo");
    return;
  }

  ctx.log("system", `Frontier Update: startup prep at ${station.name}...`);
  if (bot.poi !== station.id) {
    await ensureUndocked(ctx);
    const travelResp = await bot.exec("travel", { target_poi: station.id });
    if (travelResp.error && !travelResp.error.message.includes("already")) {
      ctx.log("warn", `Could not reach startup station ${station.name}: ${travelResp.error.message}`);
      return;
    }
  }

  if (!bot.docked) {
    const dockResp = await bot.exec("dock");
    if (!dockResp.error || dockResp.error.message.includes("already")) {
      bot.docked = true;
    }
  }

  if (!bot.docked) return;

  await collectFromStorage(ctx);
  if (settings.loadFuelCellsAtHome) {
    await loadFuelCellsToMax(ctx);
  }
  await tryRefuel(ctx);
  await bot.refreshShip();

  const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
  if (hullPct <= 40) {
    ctx.log("system", `Frontier Update: hull at ${hullPct}% — repairing`);
    await repairShip(ctx);
  }
}

async function enterFrontierUpdateFromMain(
  ctx: RoutineContext,
  originSystem: string,
  entrySystem: string,
  fuelThresholdPct: number,
): Promise<boolean> {
  const { bot } = ctx;
  if (bot.state !== "running") return false;

  if (mapStore.isFrontierSystem(bot.system)) return true;

  if (frontierSystemKey(bot.system) !== frontierSystemKey(originSystem)) {
    ctx.log("travel", `Frontier Update: travelling to origin ${originSystem}`);
    const arrived = await navigateToSystem(ctx, originSystem, {
      fuelThresholdPct,
      hullThresholdPct: 30,
      skipBlacklist: false,
    });
    if (bot.state !== "running") return false;
    if (!arrived) {
      ctx.log("error", `Could not reach frontier origin ${originSystem}`);
      return false;
    }
  }
  if (bot.state !== "running") return false;

  const routeResp = await bot.exec("find_route", { target_system: entrySystem });
  if (bot.state !== "running") return false;
  const routeData = routeResp.result as {
    found?: boolean;
    total_jumps?: number;
    route?: Array<{ system_id?: string; via_wormhole?: boolean }>;
    message?: string;
  } | undefined;

  const jumps = routeData?.total_jumps
    ?? (routeData?.route ? routeData.route.length - 1 : NaN);
  const hasWormhole = routeData?.route?.some((segment) => segment.via_wormhole === true) ?? false;

  if (jumps === 1 && !hasWormhole) {
    ctx.log("travel", `Faction jump gate active: ${originSystem} -> ${entrySystem} is 1 jump`);
    const gateArrived = await navigateToSystem(ctx, entrySystem, {
      fuelThresholdPct,
      hullThresholdPct: 30,
      skipBlacklist: false,
    });
    if (gateArrived) return true;
    ctx.log("warn", "Faction jump gate jump failed — falling back to pathfinder");
  } else {
    ctx.log("travel", `Faction jump gate not active (find_route reports ${Number.isFinite(jumps) ? jumps : "no route"} jumps) — using pathfinder`);
  }

  const fueled = await ensureFueled(ctx, Math.max(fuelThresholdPct, 50));
  if (bot.state !== "running") return false;
  if (!fueled) {
    ctx.log("error", "Not enough fuel for initial frontier pathfinder jump");
    return false;
  }
  if (bot.state !== "running") return false;

  return performFrontierPathfinderJump(ctx, entrySystem);
}

async function finishFrontierUpdate(ctx: RoutineContext, originSystem: string, fuelThresholdPct: number): Promise<void> {
  const { bot } = ctx;
  if (bot.state !== "running") return;
  ctx.log("system", "Frontier Update: returning to the main network...");

  const returned = await navigateFrontierToMainNetwork(ctx, {
    maxJumps: 15,
    fuelThresholdPct,
    hullThresholdPct: 30,
    scanWaitMinutes: 5,
    scanDelayTicks: 0,
    frontierMemory: new Map(),
  });

  if (!returned) {
    ctx.log("warn", "Frontier Update: could not return to the main network");
    return;
  }

  await bot.refreshLocation();
  if (mapStore.isFrontierSystem(bot.system)) {
    ctx.log("warn", `Frontier Update: still in frontier at ${bot.system} after return attempt`);
    return;
  }

  if (frontierSystemKey(bot.system) !== frontierSystemKey(originSystem)) {
    const arrived = await navigateToSystem(ctx, originSystem, {
      fuelThresholdPct,
      hullThresholdPct: 30,
      skipBlacklist: false,
    });
    if (!arrived) {
      ctx.log("warn", `Frontier Update: returned to main network but could not reach origin ${originSystem}`);
      return;
    }
  }

  ctx.log("system", `Frontier Update: complete — back at ${bot.system}`);
}

async function* frontierUpdateRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;
  const settings = getExplorerSettings(bot.username);
  const originSystem = settings.frontierUpdateOrigin.toLowerCase();
  const entrySystem = settings.frontierUpdateEntry.toLowerCase();
  const maxSystems = settings.frontierUpdateMaxSystems;
  const maxPathfinderJumps = settings.frontierUpdateMaxPathfinderJumps;
  const staleMinutes = settings.frontierUpdateStaleMinutes;
  const state: FrontierUpdateState = { scanned: 0, pathfinderJumps: 0 };
  const gatewayCache = new Map<string, MainGateway | null>();

  ctx.log("system", `Frontier Update mode — origin=${originSystem}, entry=${entrySystem}, maxSystems=${maxSystems}, maxPathfinderJumps=${maxPathfinderJumps}`);

  yield "startup_prep";
  await frontierUpdateStartupPrep(ctx);

  let entryAttempted = false;

  while (bot.state === "running") {
    if (bot.state !== "running") return;

    const alive = await detectAndRecoverFromDeath(ctx);
    if (bot.state !== "running") return;
    if (!alive) {
      await ctx.sleep(30000);
      if (bot.state !== "running") return;
      continue;
    }

    await ensureAutoCloak(ctx, getExplorerSettings(bot.username).autoCloak);

    if (await checkAndFleeFromBattle(ctx, "frontier_update")) {
      await ctx.sleep(5000);
      continue;
    }

    const modeCheck = getExplorerSettings(bot.username);
    if (modeCheck.mode !== "frontier_update") {
      if (modeCheck.mode === "fixed_route") {
        ctx.log("system", "Mode changed to fixed_route — switching routines...");
        yield* fixedRouteRoutine(ctx);
      } else if (modeCheck.mode === "frontier_exploration") {
        ctx.log("system", "Mode changed to frontier_exploration — switching routines...");
        yield* frontierExplorationRoutine(ctx);
      } else if (modeCheck.mode === "frontier_survey") {
        ctx.log("system", "Mode changed to frontier_survey — switching routines...");
        yield* frontierSurveyRoutine(ctx);
      } else {
        ctx.log("system", `Mode changed to ${modeCheck.mode} — leaving frontier_update...`);
      }
      return;
    }

    await bot.refreshLocation();
    const groups = buildFrontierUpdateGroups();
    const staleGroups = groups.filter((group) => group.staleIds.size > 0);

    if (staleGroups.length === 0) {
      ctx.log("system", "Frontier Update: every frontier system is up to date");
      break;
    }

    if (!mapStore.isFrontierSystem(bot.system)) {
      if (!entryAttempted) {
        const entered = await enterFrontierUpdateFromMain(
          ctx,
          originSystem,
          entrySystem,
          settings.frontierFuelThreshold,
        );
        if (!entered) {
          ctx.log("warn", "Frontier Update: could not enter the frontier — retrying in 60s");
          await ctx.sleep(60000);
          continue;
        }
        entryAttempted = true;
      } else {
        ctx.log("warn", "Frontier Update: still outside the frontier — retrying entry");
        const entered = await enterFrontierUpdateFromMain(
          ctx,
          originSystem,
          entrySystem,
          settings.frontierFuelThreshold,
        );
        if (!entered) {
          await ctx.sleep(60000);
          continue;
        }
      }

      await bot.refreshLocation();
      if (!mapStore.isFrontierSystem(bot.system)) {
        ctx.log("warn", "Frontier Update: entry did not place us in a frontier system");
        await ctx.sleep(30000);
        continue;
      }
    }

    const currentGroup = findFrontierUpdateGroup(groups, bot.system);
    if (!currentGroup) {
      ctx.log("error", `Frontier Update: current system ${bot.system} is not in a mapped frontier group`);
      await ctx.sleep(30000);
      continue;
    }

    const recentVisits = getRecentFrontierVisitTimes(bot.username, staleMinutes * 60000);
    const groupOrder = orderFrontierUpdateGroups(currentGroup, staleGroups, recentVisits);
    ctx.log("exploration", `Frontier Update: planned group order — ${groupOrder.map((g) => `${g.index + 1} (${g.staleIds.size})`).join(" -> ")}`);

    if (currentGroup.staleIds.size > 0) {
      ctx.log("exploration", `Frontier Update: scanning group ${currentGroup.index + 1} (${currentGroup.staleIds.size} stale system(s))`);
      const completed = yield* scanFrontierUpdateGroup(
        ctx,
        currentGroup,
        settings.frontierFuelThreshold,
        staleMinutes,
        state,
        maxSystems,
      );

      if (!completed && state.scanned >= maxSystems) {
        ctx.log("system", `Frontier Update: reached max systems (${maxSystems})`);
        break;
      }

      if (bot.state !== "running") return;

      // Remember the group we just scanned so the transition pass below avoids
      // routing straight back to it (prevents the two-group ping-pong loop).
      state.lastGroupIndex = currentGroup.index;
    }

    if (state.scanned >= maxSystems || state.pathfinderJumps >= maxPathfinderJumps) {
      ctx.log("system", `Frontier Update: reached run limit (systems=${state.scanned}, pathfinderJumps=${state.pathfinderJumps})`);
      break;
    }

    await bot.refreshLocation();
    let moved = false;

    // Stop immediately if requested; do not issue further jumps.
    if (bot.state !== "running") return;

    // Two-pass transition selection: first prefer any group other than the one
    // we just scanned; only fall back to the just-scanned group if nothing else
    // is reachable, so forward progress is favoured over oscillation.
    let abortTransitions = false;
    for (let pass = 0; pass < 2 && !moved && !abortTransitions && bot.state === "running"; pass++) {
      const skipIndex = pass === 0 ? state.lastGroupIndex : undefined;

      for (const candidate of groupOrder) {
        if (bot.state !== "running") break;
        if (candidate.index === currentGroup.index || candidate.staleIds.size === 0) continue;
        if (skipIndex !== undefined && candidate.index === skipIndex) continue;

        const transition = findFrontierTransition(
          bot.system,
          currentGroup,
          candidate,
          getEffectiveSystemBlacklist(bot),
          gatewayCache,
        );
        if (!transition) {
          ctx.log("debug", `No safe frontier transition from group ${currentGroup.index + 1} to group ${candidate.index + 1}`);
          continue;
        }

        ctx.log("travel", `Frontier Update: group ${currentGroup.index + 1} -> group ${candidate.index + 1} (${transition.kind}, cost ${Math.round(transition.cost)})`);

        if (frontierSystemKey(transition.from) !== frontierSystemKey(bot.system)) {
          const staged = await travelWithinFrontierUpdateGroup(
            ctx,
            currentGroup,
            bot.system,
            transition.from,
            settings.frontierFuelThreshold,
          );
          if (bot.state !== "running") break;
          if (!staged) {
            ctx.log("warn", `Could not reach staging system ${transition.from} for next frontier group`);
            continue;
          }
        }

        if (bot.state !== "running") break;
        const travelled = await travelFrontierTransition(
          ctx,
          transition,
          settings.frontierFuelThreshold,
          state,
        );
        if (bot.state !== "running") break;
        if (!travelled) {
          ctx.log("warn", `Frontier transition to group ${candidate.index + 1} failed`);
          // A failed pathfinder transition (including an in-transit/stop abort)
          // must not cascade into trying every other candidate with more jumps.
          abortTransitions = true;
          break;
        }

        moved = true;
        break;
      }
    }

    if (bot.state !== "running") return;

    if (!moved) {
      ctx.log("warn", "Frontier Update: no reachable unsurveyed frontier group from current position");
      break;
    }

    if (state.scanned >= maxSystems || state.pathfinderJumps >= maxPathfinderJumps) {
      ctx.log("system", `Frontier Update: reached run limit (systems=${state.scanned}, pathfinderJumps=${state.pathfinderJumps})`);
      break;
    }

    await ctx.sleep(1000);
  }

  if (bot.state !== "running") return;

  if (settings.frontierAutoReturn && mapStore.isFrontierSystem(bot.system)) {
    await finishFrontierUpdate(ctx, originSystem, settings.frontierFuelThreshold);
  } else {
    ctx.log("system", `Frontier Update: stopped in ${bot.system} (systems scanned=${state.scanned}, pathfinder jumps=${state.pathfinderJumps})`);
  }
}

// ── Frontier Exploration Routine ──────────────────────────────────

/**
 * Frontier Exploration mode — triggered when an explorer enters a previously
 * unknown system via a wormhole. These "frontier systems" are one-way systems
 * accessible only through random wormholes that pop up in regular systems.
 * 
 * The explorer is stuck in the frontier until it can find a way back (or until
 * the wormhole connection is fixed in a later update). While stuck, this mode
 * performs thorough exploration of all reachable frontier systems, building a
 * memory map of the frontier network.
 * 
 * Features:
 * - Thorough scanning of all POIs in each frontier system
 * - Memory of discovered frontier systems and their connections
 * - Linked system scanning (BFS through wormhole connections)
 * - Fuel-aware exploration with configurable return threshold
 * - Automatic return to known space when fuel is low or frontier is exhausted
 */

/**
 * Find a path through the frontier graph from start to target using BFS.
 * Returns array of system IDs representing the path, or null if no path found.
 */
function findFrontierPath(
  frontierMemory: Map<string, { connections: Set<string> }>,
  startSystemId: string,
  targetSystemId: string
): string[] | null {
  if (startSystemId === targetSystemId) return [startSystemId];
  
  const visited = new Set<string>();
  const queue: Array<{ systemId: string; path: string[] }> = [
    { systemId: startSystemId, path: [startSystemId] }
  ];
  visited.add(startSystemId);
  
  while (queue.length > 0) {
    const { systemId, path } = queue.shift()!;
    const sys = frontierMemory.get(systemId);
    if (!sys) continue;
    
    for (const connId of sys.connections) {
      if (visited.has(connId)) continue;
      visited.add(connId);
      
      const newPath = [...path, connId];
      if (connId === targetSystemId) {
        return newPath;
      }
      queue.push({ systemId: connId, path: newPath });
    }
  }
  
  return null;
}

/**
 * Mark a frontier target as unreachable and drop every recorded graph edge that
 * points at it.
 *
 * Frontier systems are only reachable through temporary wormholes. When the
 * wormhole that led to a system expires, the system stays in the exploration
 * queue but can no longer be reached. Without this, findFrontierPath keeps
 * returning no path (or a path through a dead wormhole), the target picker
 * re-selects the same dead target every cycle, and the ship sits motionless —
 * often inside a hazard POI — until the environment kills it. Pruning the edges
 * lets the picker move on to a reachable system; once none remain, the normal
 * "frontier complete" escape (pathfinder jump / return home) carries the ship
 * out of the hazard.
 */
function markFrontierTargetUnreachable<T extends { connections: Set<string>; wormholeMap: Map<string, string> }>(
  frontierMemory: Map<string, T>,
  unreachable: Set<string>,
  targetSystemId: string,
): void {
  unreachable.add(targetSystemId);
  for (const sys of frontierMemory.values()) {
    sys.connections.delete(targetSystemId);
    for (const [poiId, destId] of sys.wormholeMap.entries()) {
      if (destId === targetSystemId) sys.wormholeMap.set(poiId, "failed");
    }
  }
}

async function* frontierExplorationRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;
  const settings = getExplorerSettings(bot.username);

  ctx.log("system", "Frontier Exploration mode — thorough scanning of unknown wormhole systems...");

  // Frontier memory: track discovered frontier systems and their connections
  interface FrontierSystem {
    id: string;
    name: string;
    visited: boolean;
    poisScanned: number;
    totalPois: number;
    connections: Set<string>; // Connected frontier system IDs
    wormholeMap: Map<string, string>; // POI ID -> destination system ID
    lastVisit: number;
    distanceFromEntry: number; // Hops from the initial entry system
  }

  const frontierMemory = new Map<string, FrontierSystem>();
  const visitedFrontierSystems = new Set<string>();
  const explorationQueue: Array<{ systemId: string; distance: number }> = [];
  // Targets we've failed to reach (expired/absent wormhole) — excluded from
  // selection so the loop moves on instead of idling in place (see
  // markFrontierTargetUnreachable). targetFailures counts consecutive failures.
  const unreachableTargets = new Set<string>();
  const targetFailures = new Map<string, number>();
  // Consecutive navigation failures across targets — a run of these means the
  // local wormhole pocket is cut off, at which point a pathfinder drive is used
  // to jump home instead of idling in a hazard.
  let consecutiveNavFailures = 0;
  const fledFromSystems = new Set<string>();
  const systemPath: string[] = [];
  let entrySystemId: string | null = null;
  let startupPrepped = false;

  // Initialize with current system as the entry point
  await bot.refreshLocation();
  if (bot.system) {
    entrySystemId = bot.system;
    systemPath.push(bot.system);
    frontierMemory.set(bot.system, {
      id: bot.system,
      name: bot.system,
      visited: false,
      poisScanned: 0,
      totalPois: 0,
      connections: new Set(),
      wormholeMap: new Map(),
      lastVisit: Date.now(),
      distanceFromEntry: 0,
    });
    explorationQueue.push({ systemId: bot.system, distance: 0 });
  }

  // ── Startup: dock at local station to clear cargo, pack fuel cells & refuel ──
  while (bot.state === "running") {
    // Only re-cloak once startup docking is done — cloaking force-undocks, so
    // doing it before the startup station dock would break refuel/repair.
    if (startupPrepped) {
      await ensureAutoCloak(ctx, getExplorerSettings(bot.username).autoCloak);
    }
    if (!startupPrepped) {
      startupPrepped = true;
      yield "startup_prep";
      ctx.log("system", "Frontier: startup prep — docking to load fuel cells, refuel tank, and repair hull...");
      const { pois: startPois } = await getSystemInfo(ctx);
      const startStation = findStation(startPois);
      if (startStation) {
        if (bot.poi !== startStation.id) {
          await ensureUndocked(ctx);
          const tResp = await bot.exec("travel", { target_poi: startStation.id });
          if (tResp.error && !tResp.error.message.includes("already")) {
            ctx.log("warn", `Could not reach startup station ${startStation.name}: ${tResp.error.message}`);
          }
        }
        if (!bot.docked) {
          const dResp = await bot.exec("dock");
          if (!dResp.error || dResp.error.message.includes("already")) {
            bot.docked = true;
          }
        }
      }
      if (bot.docked) {
        await collectFromStorage(ctx);
        if (settings.loadFuelCellsAtHome) {
          await loadFuelCellsToMax(ctx);
        }
        await tryRefuel(ctx);
        await bot.refreshShip();
        const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
        if (hullPct <= 40) {
          ctx.log("system", `Hull critical (${hullPct}%) — repairing at startup station`);
          await repairShip(ctx);
        }
        await bot.refreshShip();
        const fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
        ctx.log("system", `Frontier startup prep complete — Fuel: ${fuelPct}% | Cargo: ${bot.cargo}/${bot.cargoMax} | Hull: ${hullPct}%`);
      } else {
        ctx.log("warn", "Frontier: no station in current system for startup prep — proceeding with current fuel/cargo");
      }
      await ensureUndocked(ctx);
    }

    // ── Death recovery ──
    const alive = await detectAndRecoverFromDeath(ctx);
    if (!alive) { await ctx.sleep(30000); continue; }

    // ── Battle check ──
    if (await checkAndFleeFromBattle(ctx, "frontier_exploration")) {
      await ctx.sleep(5000);
      continue;
    }

    // ── Re-check mode (user may have changed it, or session restarted) ──
    const modeCheck = getExplorerSettings(bot.username);
    if (modeCheck.mode !== "frontier_exploration" && modeCheck.mode !== "frontier_survey" && modeCheck.mode !== "frontier_update") {
      if (modeCheck.mode === "fixed_route") {
        ctx.log("system", "Mode changed to fixed_route — switching routines...");
        yield* fixedRouteRoutine(ctx);
        return;
      }
      ctx.log("system", `Mode changed to ${modeCheck.mode} — leaving frontier_exploration...`);
      return;
    }
    if (modeCheck.mode === "frontier_survey") {
      ctx.log("system", "Mode changed to frontier_survey — switching routines...");
      yield* frontierSurveyRoutine(ctx);
      return;
    }
    if (modeCheck.mode === "frontier_update") {
      ctx.log("system", "Mode changed to frontier_update — switching routines...");
      yield* frontierUpdateRoutine(ctx);
      return;
    }

    // ── Check if we're back in the main network (original 506 systems) ──
    // If so, switch to fixed_route mode since we've exited the frontier pocket
    const mainNetwork = getMainNetworkSystems();
    if (mainNetwork.has(bot.system?.toLowerCase() || "")) {
      ctx.log("system", `Back in main network (${bot.system}) — switching to fixed_route mode`);
      setExplorerMode(bot.username, "fixed_route");
      yield* fixedRouteRoutine(ctx);
      return;
    }

    // ── Get current system data ──
    yield "scan_system";
    await bot.refreshLocation();
    await bot.refreshShip();
    const fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
    ctx.log("info", `Frontier ${bot.system} — ${bot.credits} cr, ${fuelPct}% fuel, ${bot.cargo}/${bot.cargoMax} cargo`);

    let { pois, connections, systemId } = await getSystemInfo(ctx);
    if (!systemId) {
      ctx.log("error", "Could not determine current system — waiting 30s");
      await ctx.sleep(30000);
      continue;
    }

    // Track this system in frontier memory
    visitedFrontierSystems.add(systemId);
    systemPath.push(systemId);
    
    let frontierSys = frontierMemory.get(systemId);
    if (!frontierSys) {
      frontierSys = {
        id: systemId,
        name: systemId,
        visited: true,
        poisScanned: 0,
        totalPois: 0,
        connections: new Set(),
        wormholeMap: new Map(),
        lastVisit: Date.now(),
        distanceFromEntry: explorationQueue.find(q => q.systemId === systemId)?.distance ?? 0,
      };
      frontierMemory.set(systemId, frontierSys);
    } else {
      frontierSys.visited = true;
      frontierSys.lastVisit = Date.now();
    }

    // Scan for wormholes in this system to discover connections to other frontier systems
    let currentFaintSignatures: FaintSignature[] = [];
    
    if (settings.scanPois) {
      yield "survey_system";
      const surveyResp = await bot.exec("survey_system");
      if (await checkBattleAfterCommand(ctx, surveyResp.notifications, "survey_system")) {
        ctx.log("combat", "Battle detected during survey - fleeing!");
        await ctx.sleep(5000);
        continue;
      }
      if (!surveyResp.error) {
        const surveyResult = surveyResp.result as Record<string, unknown> | undefined;
        if (surveyResult && typeof surveyResult === "object") {
          bot.trackSurveyWildlife(surveyResult);
          currentFaintSignatures = extractFaintSignatures(surveyResult);
          
          // Check for wormhole exits in survey result
          const wormholeExit = surveyResult.poi as Record<string, unknown> | undefined;
          const wormholeDestinationId = surveyResult.wormhole_destination_id as string | undefined;
          if (wormholeExit && (wormholeExit.type === "wormhole_exit" || wormholeExit.type === "wormhole_entrance") && wormholeDestinationId) {
            ctx.log("info", `🌌 Frontier wormhole detected: ${wormholeExit.name} -> ${wormholeDestinationId}`);
            if (frontierSys) {
              frontierSys.wormholeMap.set(wormholeExit.id as string, wormholeDestinationId);
              frontierSys.connections.add(wormholeDestinationId);
              
              // Register the connected system in memory if not already known
              if (!frontierMemory.has(wormholeDestinationId)) {
                frontierMemory.set(wormholeDestinationId, {
                  id: wormholeDestinationId,
                  name: wormholeDestinationId,
                  visited: false,
                  poisScanned: 0,
                  totalPois: 0,
                  connections: new Set([systemId]),
                  wormholeMap: new Map(),
                  lastVisit: 0,
                  distanceFromEntry: (frontierSys.distanceFromEntry ?? 0) + 1,
                });
                explorationQueue.push({ systemId: wormholeDestinationId, distance: (frontierSys.distanceFromEntry ?? 0) + 1 });
                ctx.log("exploration", `🗺️ Discovered new frontier system: ${wormholeDestinationId} (${frontierSys.distanceFromEntry + 1} hops from entry)`);
              } else {
                const connectedSys = frontierMemory.get(wormholeDestinationId)!;
                connectedSys.connections.add(systemId);
              }
              
              // Register wormhole in mapStore
              mapStore.registerWormhole(systemId, {
                id: wormholeExit.id as string,
                name: wormholeExit.name as string,
                exit_system_id: systemId,
                exit_system_name: bot.system || systemId,
                exit_poi_id: wormholeExit.id as string,
                exit_poi_name: wormholeExit.name as string,
                destination_system_id: wormholeDestinationId,
                destination_system_name: wormholeDestinationId,
                expires_in_text: surveyResult.wormhole_expires_in as string | undefined,
              });
            }
          }
        }
        const refreshed = await getSystemInfo(ctx);
        if (refreshed.pois.length > pois.length) {
          ctx.log("info", `Survey revealed ${refreshed.pois.length - pois.length} new POI(s) in ${systemId}!`);
        }
        pois = refreshed.pois;
        connections = refreshed.connections;
      } else {
        const msg = surveyResp.error.message.toLowerCase();
        if (!msg.includes("already") && !msg.includes("cooldown")) {
          ctx.log("info", `Survey: ${surveyResp.error.message}`);
        }
      }
    } else {
      const info = await getSystemInfo(ctx);
      pois = info.pois;
      connections = info.connections;
    }

    //     // Also check connections for wormhole-type links to other frontier systems
    for (const conn of connections) {
      if (!conn.id) continue;
      const connIdLower = conn.id.toLowerCase();
      const isFrontierSystem = !mainNetwork.has(connIdLower);
      
      // Add to frontier memory if it's a frontier system (not in main network)
      // regardless of whether it's in mapStore already
      if (isFrontierSystem) {
        if (!frontierMemory.has(conn.id)) {
          frontierMemory.set(conn.id, {
            id: conn.id,
            name: conn.name || conn.id,
            visited: false,
            poisScanned: 0,
            totalPois: 0,
            connections: new Set([systemId]),
            wormholeMap: new Map(),
            lastVisit: 0,
            distanceFromEntry: (frontierSys?.distanceFromEntry ?? 0) + 1,
          });          explorationQueue.push({ systemId: conn.id, distance: (frontierSys?.distanceFromEntry ?? 0) + 1 });          ctx.log("exploration", `🗺️ Discovered connected frontier system: ${conn.id} (${frontierSys?.distanceFromEntry + 1} hops from entry)`);        }        if (frontierSys) {          frontierSys.connections.add(conn.id);        }      }    }
    // Also scan all POIs in this system for wormhole types and register them
    // This discovers wormholes that the survey might have missed
    for (const poi of pois) {
      const isWormholePoi = poi.id.startsWith("wh_") || poi.type?.includes("wormhole");
      if (isWormholePoi && frontierSys) {
        // We found a wormhole POI - categorize by type
        // wh_exit_* are one-way exits back to known space (don't traverse for exploration)
        // wh_entrance_* or other wormholes may lead deeper into frontier
        if (!frontierSys.wormholeMap.has(poi.id)) {
          const destType = poi.id.startsWith("wh_exit_") ? "exit" : "unknown";
          frontierSys.wormholeMap.set(poi.id, destType);
          ctx.log("info", `🌌 Found wormhole POI in ${systemId}: ${poi.name} (${poi.id}) - ${destType === "exit" ? "exit to known space" : "destination unknown until traversed"}`);
        }
      }
    }

    // Update system info with newly discovered POIs
    frontierSys!.totalPois = pois.length;
    frontierSys!.poisScanned = 0;

    // Try to capture security level
    await fetchSecurityLevel(ctx, systemId);

    // ── Proactive pirate stronghold proximity check (even in frontier) ──
    const proximityResult = await checkPirateStrongholdProximity(ctx, systemId, 4);
    if (proximityResult.nearStronghold) {
      ctx.log("combat", `[ALERT] Within ${proximityResult.jumpsToStronghold} jumps of pirate stronghold (${proximityResult.nearestStronghold})! Enhanced vigilance mode active.`);
      yield "proximity_pirate_check";
      const nearbyResp = await bot.exec("get_nearby");
      if (await checkBattleAfterCommand(ctx, nearbyResp.notifications, "get_nearby")) {
        ctx.log("combat", "Battle detected during proximity check - fleeing immediately!");
        if (await checkAndFleeFromBattle(ctx, "frontier_exploration")) {
          await ctx.sleep(5000);
          continue;
        }
      }
      if (nearbyResp.result && typeof nearbyResp.result === "object") {
        bot.trackNearbyPlayers(nearbyResp.result); bot.trackWildlife(nearbyResp.result); bot.trackRepeaters(nearbyResp.result);
        
        // Check for Mirages/Leviathans FIRST (they attack while cloaked!)
        if (await checkAndFleeFromMirages(ctx, nearbyResp.result)) {
          await ctx.sleep(5000);
          continue;
        }
        
        const { parseNearbyForPirates } = await import("./common.js");
        const pirateResult = parseNearbyForPirates(nearbyResp.result);
        if (!bot.isCloaked || !settings.ignorePirateFleeWhenCloaked) {
          if (pirateResult.hasPirates) {
            ctx.log("combat", `[CRITICAL] Pirates detected near stronghold! ${pirateResult.pirateCount} pirate(s) spotted. Fleeing immediately!`);
            await recordPirateSighting(ctx, systemId, pirateResult.pirates);
            addTemporaryPirateBlacklist(systemId, 10);
            await bot.refreshLocation();
            const actualSystemId = bot.system;
            ctx.log("combat", `Verified actual position before flee: system=${actualSystemId}`);
            if (systemPath.length > 1) {
              const fleeTarget = systemPath[systemPath.length - 2];
              const fleeTargetConnected = connections.some(c => c.id === fleeTarget);
              if (fleeTargetConnected) {
                ctx.log("combat", `Fleeing back to ${fleeTarget} (reverse path)...`);
                await ensureUndocked(ctx);
                const fleeJump = await bot.exec("jump", { target_system: fleeTarget });
                if (fleeJump.error) {
                  const fleeMsg = fleeJump.error.message.toLowerCase();
                  if (fleeJump.error.code === "battle_interrupt" || fleeMsg.includes("interrupted by battle") || fleeMsg.includes("interrupted by combat")) {
                    ctx.log("combat", `Flee jump interrupted by battle! ${fleeJump.error.message} - using emergency flee!`);
                    const { emergencyFleeFromPirates } = await import("./common.js");
                    await emergencyFleeFromPirates(ctx, pirateResult);
                  } else {
                    ctx.log("error", `Failed to flee to ${fleeTarget}: ${fleeJump.error.message}`);
                    const { emergencyFleeFromPirates } = await import("./common.js");
                    await emergencyFleeFromPirates(ctx, pirateResult);
                  }
                } else {
                  ctx.log("combat", `Successfully fled to ${fleeTarget}`);
                  bot.stats.totalSystems++;
                  systemPath.pop();
                  await ctx.sleep(5000);
                  continue;
                }
              } else {
                const { emergencyFleeFromPirates } = await import("./common.js");
                await emergencyFleeFromPirates(ctx, pirateResult);
              }
            } else {
              const { emergencyFleeFromPirates } = await import("./common.js");
              await emergencyFleeFromPirates(ctx, pirateResult);
            }
            await ctx.sleep(5000);
            continue;
          }
        } else if (pirateResult.hasPirates && bot.isCloaked && settings.ignorePirateFleeWhenCloaked) {
          ctx.log("combat", `[INFO] Pirates detected but cloaked - ignoring flee (ignorePirateFleeWhenCloaked enabled)`);
        }
      }
    }

    // ── Classify POIs and determine what needs visiting (thorough mode) ──
    const toVisit: Array<{ poi: SystemPOI; reason: string }> = [];
    let skippedCount = 0;

    for (const poi of pois) {
      const isStation = isStationPoi(poi);
      const isMinable = isMinablePoi(poi.type);
      const isScenic = isScenicPoi(poi.type);
      const minutesAgo = mapStore.minutesSinceExplored(systemId, poi.id);

      // In frontier mode, we scan EVERYTHING thoroughly unless explicitly quick mode
      const isQuickMode = settings.surveyMode === "quick" && !settings.frontierThoroughScan;
      
      if (isStation) {
        if (isQuickMode && minutesAgo < STATION_REFRESH_MINS) { skippedCount++; continue; }
        toVisit.push({ poi, reason: minutesAgo === Infinity ? "new" : "refresh" });
      } else if (isMinable) {
        const storedPoi = mapStore.getSystem(systemId)?.pois.find(p => p.id === poi.id);
        const hasResourceData = (storedPoi?.resources?.length ?? 0) > 0;
        if (isQuickMode && hasResourceData) {
          if (minutesAgo < RESOURCE_REFRESH_MINS) { skippedCount++; continue; }
        }
        if (!hasResourceData) {
          toVisit.push({ poi, reason: "needs-resource-scan" });
        } else if (isQuickMode && minutesAgo < RESOURCE_REFRESH_MINS) {
          skippedCount++; continue;
        } else {
          toVisit.push({ poi, reason: "refresh" });
        }
      } else if (isScenic) {
        if (isQuickMode) { skippedCount++; continue; }
        if (minutesAgo < Infinity) { skippedCount++; continue; }
        toVisit.push({ poi, reason: "new" });
      } else {
        if (isQuickMode) { skippedCount++; continue; }
        if (minutesAgo < RESOURCE_REFRESH_MINS) { skippedCount++; continue; }
        toVisit.push({ poi, reason: minutesAgo === Infinity ? "new" : "refresh" });
      }
    }

    // Chase faint signatures (creature hints) - always in frontier mode
    if (currentFaintSignatures.length > 0) {
      const sigPois = findPoisFromFaintSignatures(currentFaintSignatures, pois);
      for (const poi of sigPois) {
        if (!toVisit.some((t) => t.poi.id === poi.id)) {
          toVisit.push({ poi, reason: "faint-signature" });
        }
      }
      if (sigPois.length > 0) {
        ctx.log("wildlife", `Following ${sigPois.length} faint signature(s) to potential creature location(s): ${sigPois.map((p) => p.name).join(", ")}`);
      }
    }

    if (toVisit.length === 0) {
      ctx.log("info", `${systemId}: all ${skippedCount} POIs up to date — moving on`);
    } else {
      ctx.log("info", `${systemId}: ${toVisit.length} to visit, ${skippedCount} already explored`);
    }

    // ── Hull check — repair if <= 40% ──
    await bot.refreshShip();
    const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    if (hullPct <= 40) {
      ctx.log("system", `Hull critical (${hullPct}%) — finding station for repair`);
      const docked = await ensureDocked(ctx);
      if (docked) {
         await repairShip(ctx);
      }
    }

    // ── Check fuel cell depletion — return to home base if enabled and out of fuel cells ──
    // Runs before the refuel gate: once cells are gone ensureFueled() cannot refuel in
    // the field and the loop would spin instead of returning home to restock.
    if (settings.returnToHomeOnFuelCellDepletion) {
      const fuelCellCheck = await checkFuelCellInventory(ctx);
      if (fuelCellCheck.totalFuelCells < 3) {
        ctx.log("system", `Fuel cells almost depleted (${fuelCellCheck.totalFuelCells} remaining) — returning to home base to restock`);
        yield "return_to_home_fuel_cells";
        const returned = await returnToHomeBaseForFuelCells(ctx, true);
        if (returned) {
          await bot.refreshLocation();
          ctx.log("info", `Returned to home base — continuing frontier exploration`);
          continue;
        }
      }
    }

    // ── Ensure fueled before exploring ──
    yield "fuel_check";
    const fueled = await ensureFueled(ctx, FUEL_SAFETY_PCT);
    if (!fueled) {
      ctx.log("error", "Could not refuel — waiting 30s before retry...");
      await ctx.sleep(30000);
      continue;
    }

    // If hull repair or refueling moved us to a different system, restart the loop
    await bot.refreshLocation();
    if (bot.system !== systemId) {
      ctx.log("info", `Moved to ${bot.system} during repair/refuel — restarting system scan`);
      continue;
    }

    // ── Undock if docked ──
    await ensureUndocked(ctx);

    // Find station for emergency refueling
    const station = findStation(pois);

    // ── Visit each POI ──
    let wormholeJumped = false;
    for (const { poi, reason } of toVisit) {
      if (bot.state !== "running") break;
      updateExplorerPosition(bot.username, systemId, poi.id);

      const isMinable = isMinablePoi(poi.type);
      const isStation = isStationPoi(poi);

      // Check fuel before traveling to each POI
      yield "fuel_check";
      const poiFueled = await ensureFueled(ctx, FUEL_SAFETY_PCT);
      if (!poiFueled) {
        ctx.log("error", "Could not refuel — restarting system loop...");
        break;
      }
      await bot.refreshLocation();
      if (bot.system !== systemId) {
        ctx.log("info", `Moved to ${bot.system} during refuel — restarting system scan`);
        break;
      }
      await ensureUndocked(ctx);

      yield `visit_${poi.id}`;
      const travelResp = await bot.exec("travel", { target_poi: poi.id });

      if (await checkBattleAfterCommand(ctx, travelResp.notifications, "travel")) {
        ctx.log("combat", "Battle detected during travel - fleeing!");
        await ctx.sleep(5000);
        continue;
      }

      if (travelResp.error && !travelResp.error.message.includes("already")) {
        ctx.log("error", `Travel to ${poi.name} failed: ${travelResp.error.message}`);
        continue;
      }
      bot.poi = poi.id;

      // ── Wormhole test: travel to wh POI then jump with same POI id ──
      const isWormholePoi = poi.id.startsWith("wh_") || poi.type?.includes("wormhole");
      if (isWormholePoi) {
        // Check fuel cells before testing wormhole - if we get dropped in a frontier
        // system with no station and no fuel cells, we'll be stuck
        await bot.refreshCargo();
        const cargoCells = getCargoFuelCells(bot);
        if (cargoCells.cells === 0) {
          ctx.log("warn", `🌌 Frontier wormhole ${poi.id} found but NO FUEL CELLS in cargo — skipping to avoid getting stranded`);
          mapStore.markExplored(systemId, poi.id);
          continue;
        }
        ctx.log("info", `🌌 Testing frontier wormhole ${poi.id}...`);
        yield `test_wormhole_${poi.id}`;
        const jumpResp = await bot.exec("jump", { target_poi: poi.id });
        if (jumpResp.error) {
          ctx.log("warn", `Wormhole ${poi.id} jump failed: ${jumpResp.error.message} — marking POI explored and moving on`);
          mapStore.markExplored(systemId, poi.id);
          await bot.refreshLocation();
          continue;
        }
        const r = jumpResp.result as Record<string, unknown> | undefined;
        if (r && r.action === "jumped") {
          const fromSystemName = (r.from_system as string) || systemId;
          const exitPoi = (r.poi as string) || poi.id;
          const destSystemName = (r.system as string) || "";
          const destSystemId = (r.system_id as string)
            || (bot.system && bot.system !== systemId ? bot.system : "");
          ctx.log("info", `🌌 Frontier wormhole jumped: ${fromSystemName} -> ${destSystemName || destSystemId} (${exitPoi})`);
          if (destSystemId) {
            // Determine if this is a one-way wormhole jump
            // If we jumped from an entrance (wh_entrance_*) and arrived at an exit (wh_exit_*),
            // the wormhole is one-way and we cannot return
            const jumpedFromEntrance = poi.id.startsWith("wh_entrance_");
            const arrivedAtExit = exitPoi.startsWith("wh_exit_");
            const isOneWayWormhole = jumpedFromEntrance && arrivedAtExit;

            if (isOneWayWormhole) {
              ctx.log("info", `🌌 One-way wormhole detected: ${poi.id} (entrance) -> ${exitPoi} (exit). Cannot return to ${systemId}.`);
            }

            // Update frontier memory with the new connection (forward only for one-way)
            if (frontierSys) {
              frontierSys.connections.add(destSystemId);
              frontierSys.wormholeMap.set(poi.id, destSystemId);
            }

            // Register the destination system in frontier memory
            if (!frontierMemory.has(destSystemId)) {
              frontierMemory.set(destSystemId, {
                id: destSystemId,
                name: destSystemId,
                visited: false,
                poisScanned: 0,
                totalPois: 0,
                // Only add reverse connection if NOT a one-way wormhole
                connections: isOneWayWormhole ? new Set() : new Set([systemId]),
                wormholeMap: new Map(),
                lastVisit: 0,
                distanceFromEntry: (frontierSys?.distanceFromEntry ?? 0) + 1,
              });
              explorationQueue.push({ systemId: destSystemId, distance: (frontierSys?.distanceFromEntry ?? 0) + 1 });
              ctx.log("exploration", `🗺️ Discovered new frontier system via wormhole: ${destSystemId} (${frontierSys?.distanceFromEntry + 1} hops from entry)`);
            } else {
              // Only add reverse connection if NOT a one-way wormhole
              if (!isOneWayWormhole) {
                const connectedSys = frontierMemory.get(destSystemId)!;
                connectedSys.connections.add(systemId);
              }
            }

            // If this was a one-way wormhole, clear exploration queue of systems
            // that are no longer reachable (i.e., systems behind the wormhole)
            if (isOneWayWormhole) {
              ctx.log("exploration", `One-way wormhole jump — clearing exploration queue of unreachable systems`);
              // Keep only the newly discovered system and any systems discovered from it
              // Clear the queue and repopulate from current frontier memory reachable from destSystemId
              explorationQueue.length = 0;
              // Rebuild queue from systems reachable from the new system
              const reachable = new Set<string>();
              const queue: string[] = [destSystemId];
              while (queue.length > 0) {
                const sysId = queue.shift()!;
                if (reachable.has(sysId)) continue;
                reachable.add(sysId);
                const sysMem = frontierMemory.get(sysId);
                if (sysMem && !sysMem.visited) {
                  explorationQueue.push({ systemId: sysId, distance: sysMem.distanceFromEntry ?? 0 });
                }
                if (sysMem) {
                  for (const connId of sysMem.connections) {
                    if (!reachable.has(connId)) queue.push(connId);
                  }
                }
              }
              // Sort by distance (BFS order)
              explorationQueue.sort((a, b) => a.distance - b.distance);
            }

            mapStore.registerWormhole(destSystemId, {
              id: exitPoi,
              name: exitPoi,
              exit_system_id: destSystemId,
              exit_system_name: destSystemName || destSystemId,
              exit_poi_id: exitPoi,
              exit_poi_name: exitPoi,
              destination_system_id: systemId,
              destination_system_name: fromSystemName,
            });
          } else {
            ctx.log("warn", `Wormhole ${poi.id} jumped but no destination system id was reported — not recording it`);
          }
          mapStore.markExplored(systemId, poi.id);
          if (destSystemId) mapStore.markExplored(destSystemId, exitPoi);
        }
        await bot.refreshLocation();
        if (bot.system && bot.system !== systemId) {
          wormholeJumped = true;
          break;
        }
        continue;
      }

      // Scavenge wrecks/containers at each POI (only if enabled)
      if (settings.scavengeEnabled) {
        yield "scavenge";
        const scavengeResult = await scavengeWrecks(ctx);
        if (await checkAndFleeFromBattle(ctx, "scavenge")) {
          await ctx.sleep(5000);
          continue;
        }
      }

      if (isMinable) {
        yield* scanResourcePoi(ctx, systemId, poi);
      } else if (isStation) {
        yield* scanStation(ctx, systemId, poi);
      } else {
        yield* visitOtherPoi(ctx, systemId, poi, fledFromSystems);
      }

      frontierSys!.poisScanned++;

      // Check cargo — if full with non-fuel-cell items, return to the home base to deposit
      await bot.refreshCargoAndStorage();
      if (bot.cargoMax > 0 && bot.cargo >= bot.cargoMax) {
        const cargoResp = await bot.exec("get_cargo");
        let isOnlyFuelCells = true;
        let fuelCellCount = 0;
        if (cargoResp.result && typeof cargoResp.result === "object") {
          const cResult = cargoResp.result as Record<string, unknown>;
          const cargoItems = (
            Array.isArray(cResult) ? cResult :
            Array.isArray(cResult.items) ? (cResult.items as Array<Record<string, unknown>>) :
            Array.isArray(cResult.cargo) ? (cResult.cargo as Array<Record<string, unknown>>) :
            []
          );
          for (const item of cargoItems) {
            const itemId = (item.item_id as string) || "";
            const quantity = (item.quantity as number) || 0;
            if (!itemId.toLowerCase().includes("fuel_cell")) {
              isOnlyFuelCells = false;
              break;
            }
            fuelCellCount += quantity;
          }
        }
        if (!isOnlyFuelCells) {
          yield "deposit_cargo";
          await depositCargoAtHome(ctx, { fuelThresholdPct: FUEL_SAFETY_PCT, hullThresholdPct: 30 });
          await bot.refreshLocation();
          if (bot.system !== systemId) {
            ctx.log("info", `Moved to ${bot.system} after deposit — restarting system scan`);
            break;
          }
        } else {
          ctx.log("info", `Cargo full with fuel cells (${fuelCellCount} fuel cells, ${bot.cargo}/${bot.cargoMax} cargo) — continuing exploration`);
        }
      }
    }

    if (bot.state !== "running") break;

    // A wormhole dropped us in a brand new system — rescan it from scratch
    if (wormholeJumped) {
      ctx.log("info", `Arrived in ${bot.system} via frontier wormhole — restarting system scan`);
      continue;
    }

    // ── Check skills for level-ups ──
    yield "check_skills";
    await bot.checkSkills();

    // ── Check if we should auto-return due to low fuel ──
    if (settings.frontierAutoReturn && fuelPct <= settings.frontierFuelThreshold) {
      ctx.log("system", `Fuel low (${fuelPct}% <= ${settings.frontierFuelThreshold}%) — attempting to return to known space...`);
      if (entrySystemId && systemId !== entrySystemId) {
        // Try to navigate back towards entry system
        ctx.log("travel", `Attempting return to entry system ${entrySystemId}...`);
        const blacklist = getEffectiveSystemBlacklist(bot);
        const arrived = await navigateToSystem(ctx, entrySystemId, { 
          fuelThresholdPct: settings.frontierFuelThreshold, 
          hullThresholdPct: 30, 
          skipBlacklist: settings.ignoreBlacklistWhenCloaked && bot.isCloaked,
          allowWormholes: true
        });
        if (arrived) {
          ctx.log("system", `Returned to entry system ${entrySystemId} — continuing frontier exploration`);
          continue;
        }
      }
      // If we can't get back to entry, try home base
      const homeOk = await returnToHomeBaseForFuelCells(ctx, true);
      if (homeOk) {
        ctx.log("system", "Returned to home base from frontier — will re-enter when ready");
        // Don't break - continue in case we're back in known space
      }
    }

    // ── Check for unexplored wormhole POIs in current system FIRST ──
    // Before picking from queue, try to traverse any unknown wormholes in this system
    // Skip wh_exit_* wormholes as they are one-way exits back to known space
    const unexploredWormholes: string[] = [];
    if (frontierSys) {
      for (const [poiId, destId] of frontierSys.wormholeMap.entries()) {
        if (destId === "unknown" && !poiId.startsWith("wh_exit_")) {
          unexploredWormholes.push(poiId);
        }
      }
    }
    
    if (unexploredWormholes.length > 0) {
      // Prioritize exploring unknown wormholes in current system
      const wormholePoi = unexploredWormholes[0];
      ctx.log("exploration", `Found unexplored wormhole ${wormholePoi} in ${systemId} — attempting to traverse to discover new system`);
      
      // Travel to wormhole POI and jump
      await ensureUndocked(ctx);
      const travelToWh = await bot.exec("travel", { target_poi: wormholePoi });
      if (!travelToWh.error || travelToWh.error.message.includes("already")) {
        const jumpResp = await bot.exec("jump", { target_poi: wormholePoi });
        if (!jumpResp.error) {
          const r = jumpResp.result as Record<string, unknown> | undefined;
          if (r && r.action === "jumped") {
            ctx.log("info", `🌌 Traversed unknown wormhole ${wormholePoi} — discovering new system`);
            await bot.refreshLocation();
            continue; // Restart loop to scan new system
          }
        }
      }
      // If jump failed, mark as explored and continue
      if (frontierSys) {
        frontierSys.wormholeMap.set(wormholePoi, "failed");
      }
    }

    // ── Pick next frontier system to explore ──
    yield "pick_next_frontier_system";

    // Filter exploration queue: only unvisited systems within max depth
    const validTargets = explorationQueue
      .filter(q => {
        const sys = frontierMemory.get(q.systemId);
        return sys && !sys.visited && !unreachableTargets.has(q.systemId) && q.distance <= settings.frontierMaxDepth;
      })
      .sort((a, b) => a.distance - b.distance); // Nearest first (BFS order)

    ctx.log("debug", `Frontier queue: ${explorationQueue.length} total, ${validTargets.length} valid targets (maxDepth=${settings.frontierMaxDepth})`);

    // Check if current system is a dead-end (no forward wormholes, only exits back to known space)
    const isDeadEnd = frontierSys && frontierSys.wormholeMap.size > 0 && 
      Array.from(frontierSys.wormholeMap.values()).every(v => v === "exit" || v === "failed");

    if (validTargets.length === 0) {
      ctx.log("info", "No more unvisited frontier systems within max depth — frontier exploration complete!");
      
      // If we're at a dead-end or frontier is exhausted, use pathfinder jumps to return to main network
      if ((isDeadEnd || settings.frontierAutoReturn) && bot.hasPathfinderDrive) {
        ctx.log("system", `Frontier exhausted${isDeadEnd ? " (dead-end system)" : ""} — using pathfinder jumps to return to main network...`);
        
        // Pass full frontier memory (with wormhole connections) to pathfinder
        const pathfinderFrontierMemory = new Map(frontierMemory);
        
        const returned = await navigateFrontierToMainNetwork(ctx, {
          maxJumps: 15,
          fuelThresholdPct: settings.frontierFuelThreshold,
          hullThresholdPct: 30,
          scanWaitMinutes: 5,
          scanDelayTicks: 0,
          frontierMemory: pathfinderFrontierMemory,
        });
        if (returned) {
          ctx.log("system", "Successfully returned to main network via pathfinder jumps!");
          // Switch back to fixed_route mode since we're back in known space
          setExplorerMode(bot.username, "fixed_route");
          yield* fixedRouteRoutine(ctx);
          return;
        } else {
          ctx.log("warn", "Pathfinder return to main network failed — falling back to home base return");
        }
      }
      
      if (settings.frontierAutoReturn) {
        ctx.log("system", "Returning to home base...");
        await returnToHomeBaseForFuelCells(ctx, true);
      }
      await ctx.sleep(60000);
      continue;
    }

    const target = validTargets[0];
    ctx.log("exploration", `Frontier: targeting ${target.systemId} (${target.distance} hops from entry, ${validTargets.length} systems remaining in queue)`);

    // Ensure fueled before navigating
    yield "pre_navigation_fuel";
    const navFueled = await ensureFueled(ctx, settings.refuelThreshold);
    if (!navFueled) {
      ctx.log("error", "Could not refuel for navigation — waiting 30s...");
      await ctx.sleep(30000);
      continue;
    }

await ensureUndocked(ctx);

    // Navigate to target system using frontier graph pathfinding
    // Find path through frontier systems using wormholes
    const path = findFrontierPath(frontierMemory, systemId, target.systemId);
    
    let arrived = false;
    if (path && path.length > 1) {
      // Path found: current -> ... -> target
      // Traverse step by step
      for (let i = 1; i < path.length; i++) {
        const nextSystemId = path[i];
        const currentSystemMemory = frontierMemory.get(path[i - 1]);
        
        if (!currentSystemMemory) {
          ctx.log("error", `No memory for system ${path[i - 1]} in path`);
          break;
        }
        
        // Find wormhole POI that leads to next system
        let wormholePoi: string | null = null;
        for (const [poiId, destId] of currentSystemMemory.wormholeMap.entries()) {
          if (destId === nextSystemId) {
            wormholePoi = poiId;
            break;
          }
        }
        
        if (wormholePoi) {
          ctx.log("travel", `Using wormhole ${wormholePoi} to reach ${nextSystemId}`);
          // Travel to wormhole POI and jump
          const travelToWh = await bot.exec("travel", { target_poi: wormholePoi });
          if (travelToWh.error && !travelToWh.error.message.includes("already")) {
            ctx.log("error", `Failed to reach wormhole ${wormholePoi}: ${travelToWh.error.message}`);
            break;
          }
          const jumpResp = await bot.exec("jump", { target_poi: wormholePoi });
          if (jumpResp.error) {
            ctx.log("error", `Wormhole jump failed: ${jumpResp.error.message}`);
            // The wormhole is gone or expired — drop this edge so we never route
            // through it again (otherwise the dead edge keeps luring us back).
            currentSystemMemory.wormholeMap.set(wormholePoi, "failed");
            currentSystemMemory.connections.delete(nextSystemId);
            break;
          }
          const r = jumpResp.result as Record<string, unknown> | undefined;
          if (r && r.action === "jumped") {
            // Successfully jumped, continue to next step
            await bot.refreshLocation();
            if (bot.system === nextSystemId) {
              ctx.log("travel", `Arrived at ${nextSystemId} via wormhole`);
              if (i === path.length - 1) {
                arrived = true;
              }
              continue;
            } else {
              ctx.log("warn", `Jumped but not at expected system ${nextSystemId}, at ${bot.system}`);
              // We might have jumped to an unexpected system, continue from there
              continue;
            }
          }
        } else {
          ctx.log("warn", `No wormhole found from ${path[i - 1]} to ${nextSystemId}, trying direct navigation`);
          // Try direct navigation as fallback
          const directArrived = await navigateToSystem(ctx, nextSystemId, { 
            fuelThresholdPct: settings.refuelThreshold, 
            hullThresholdPct: 30, 
            skipBlacklist: settings.ignoreBlacklistWhenCloaked && bot.isCloaked 
          });
          if (!directArrived) {
            ctx.log("error", `Could not reach ${nextSystemId} via direct navigation`);
            break;
          }
          if (i === path.length - 1) {
            arrived = true;
          }
        }
      }
    } else if (path && path.length === 1) {
      // Already at target
      ctx.log("travel", `Already at target system ${target.systemId}`);
      arrived = true;
    }
    
    if (!arrived) {
      // Fall back to navigateToSystem which uses find_route
      ctx.log("travel", `No frontier path found, trying server route to ${target.systemId}...`);
      arrived = await navigateToSystem(ctx, target.systemId, { 
        fuelThresholdPct: settings.refuelThreshold, 
        hullThresholdPct: 30, 
        skipBlacklist: settings.ignoreBlacklistWhenCloaked && bot.isCloaked 
      });
    }
    
    if (!arrived) {
      // Navigation failed (no frontier path AND no server route). The target is
      // almost always reachable only via a wormhole that has since expired.
      // Track consecutive failures and, once it's clearly dead, prune it so the
      // picker moves on — otherwise we idle here (often in a hazard POI) until
      // the ship dies.
      const failures = (targetFailures.get(target.systemId) ?? 0) + 1;
      targetFailures.set(target.systemId, failures);
      if (failures >= 2) {
        ctx.log("warn", `Could not reach ${target.systemId} after ${failures} attempts (wormhole likely expired) — marking unreachable and moving on`);
        markFrontierTargetUnreachable(frontierMemory, unreachableTargets, target.systemId);
      } else {
        ctx.log("error", `Could not reach ${target.systemId} — will retry next loop`);
      }

      // A run of navigation failures means the local wormhole pocket is cut off.
      // A ship with a pathfinder drive can jump home under its own power — use it
      // as a way out instead of sitting in the hazard probing dead targets.
      consecutiveNavFailures++;
      if (bot.hasPathfinderDrive && consecutiveNavFailures >= 3) {
        ctx.log("system", `${consecutiveNavFailures} consecutive navigation failures — using pathfinder drive to return to the main network`);
        const pathfinderFrontierMemory = new Map(frontierMemory);
        const returned = await navigateFrontierToMainNetwork(ctx, {
          maxJumps: 15,
          fuelThresholdPct: settings.frontierFuelThreshold,
          hullThresholdPct: 30,
          scanWaitMinutes: 5,
          scanDelayTicks: 0,
          frontierMemory: pathfinderFrontierMemory,
        });
        if (returned) {
          ctx.log("system", "Successfully returned to main network via pathfinder jumps!");
          setExplorerMode(bot.username, "fixed_route");
          yield* fixedRouteRoutine(ctx);
          return;
        }
        // Couldn't get out this time — reset and keep trying other targets.
        consecutiveNavFailures = 0;
      }

      await ctx.sleep(5000);
      continue;
    }
    
    ctx.log("travel", `Arrived at frontier system ${target.systemId}`);
    consecutiveNavFailures = 0;
    bot.stats.totalSystems++;
    systemPath.push(target.systemId);

    // Update visited status from server after arrival
    yield "update_visited_status";
    const updateMapResp = await bot.exec("get_map");
    if (updateMapResp.result && typeof updateMapResp.result === "object") {
      const mapData = updateMapResp.result as Record<string, unknown>;
      const systems = (mapData.systems as Array<Record<string, unknown>>) || [];
      for (const sys of systems) {
        const sysId = (sys.system_id as string) || (sys.id as string);
        if (sysId) {
          mapStore.updateSystem(sys);
        }
      }
    }
    
    await checkCustomsInspection(ctx, systemId);

    // Check for pirates and battle
    const nearbyResp = await bot.exec("get_nearby");
    if (await checkBattleAfterCommand(ctx, nearbyResp.notifications, "get_nearby")) {
      ctx.log("error", "Battle detected after arrival - fleeing!");
      await ctx.sleep(30000);
      continue;
    }
    if (nearbyResp.result && typeof nearbyResp.result === "object") {
      bot.trackNearbyPlayers(nearbyResp.result); bot.trackWildlife(nearbyResp.result); bot.trackRepeaters(nearbyResp.result);
      if (!bot.isCloaked || !settings.ignorePirateFleeWhenCloaked) {
        const fled = await checkAndFleeFromPirates(ctx, nearbyResp.result);
        if (fled) {
          ctx.log("error", "Pirates detected - fled, will retry");
          fledFromSystems.add(systemId);
          await ctx.sleep(30000);
          continue;
        }
      }
    }
    
// Continue to next iteration to explore this system's POIs
    continue;
  }
}

/**
 * Frontier Survey Routine — manual exploration of a frontier pocket.
 * 
 * Use this when you manually encounter a frontier system (accessible via wormhole)
 * and want to thoroughly explore the entire connected pocket. This routine:
 * - Starts from the current system
 * - Surveys all POIs in each system
 * - Traverses all wormholes to discover connected systems
 * - Builds a complete map of the frontier pocket
 * - Returns to the entry system when complete (or when fuel is low)
 * 
 * Can be invoked by setting mode to "frontier_survey" or calling directly.
 */
export async function* frontierSurveyRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;
  const settings = getExplorerSettings(bot.username);

  ctx.log("system", "Frontier Survey mode — manual exploration of unknown wormhole pocket...");

  // Frontier memory: track discovered frontier systems and their connections
  interface FrontierSystem {
    id: string;
    name: string;
    visited: boolean;
    poisScanned: number;
    totalPois: number;
    connections: Set<string>; // Connected frontier system IDs
    wormholeMap: Map<string, string>; // POI ID -> destination system ID ("unknown" | "failed" | systemId)
    lastVisit: number;
    distanceFromEntry: number; // Hops from the initial entry system
  }

  const frontierMemory = new Map<string, FrontierSystem>();
  const explorationQueue: Array<{ systemId: string; distance: number }> = [];
  // Targets we've failed to reach (expired/absent wormhole) — excluded from
  // selection so the loop moves on instead of idling in place (see
  // markFrontierTargetUnreachable). targetFailures counts consecutive failures.
  const unreachableTargets = new Set<string>();
  const targetFailures = new Map<string, number>();
  // Consecutive navigation failures across targets — a run of these means the
  // local wormhole pocket is cut off, at which point a pathfinder drive is used
  // to jump home instead of idling in a hazard.
  let consecutiveNavFailures = 0;
  const fledFromSystems = new Set<string>();
  const systemPath: string[] = [];
  let entrySystemId: string | null = null;
  let startupPrepped = false;

  // Initialize with current system as the entry point
  await bot.refreshLocation();
  if (bot.system) {
    entrySystemId = bot.system;
    systemPath.push(bot.system);
    frontierMemory.set(bot.system, {
      id: bot.system,
      name: bot.system,
      visited: false,
      poisScanned: 0,
      totalPois: 0,
      connections: new Set(),
      wormholeMap: new Map(),
      lastVisit: Date.now(),
      distanceFromEntry: 0,
    });
    explorationQueue.push({ systemId: bot.system, distance: 0 });
    ctx.log("exploration", `🗺️ Starting frontier survey from entry system: ${bot.system}`);
  }

  // ── Startup: dock at local station to clear cargo, pack fuel cells & refuel ──
  while (bot.state === "running") {
    // Only re-cloak once startup docking is done — cloaking force-undocks, so
    // doing it before the startup station dock would break refuel/repair.
    if (startupPrepped) {
      await ensureAutoCloak(ctx, getExplorerSettings(bot.username).autoCloak);
    }
    if (!startupPrepped) {
      startupPrepped = true;
      yield "startup_prep";
      ctx.log("system", "Frontier Survey: startup prep — docking to load fuel cells, refuel tank, and repair hull...");
      const { pois: startPois } = await getSystemInfo(ctx);
      const startStation = findStation(startPois);
      if (startStation) {
        if (bot.poi !== startStation.id) {
          await ensureUndocked(ctx);
          const tResp = await bot.exec("travel", { target_poi: startStation.id });
          if (tResp.error && !tResp.error.message.includes("already")) {
            ctx.log("warn", `Could not reach startup station ${startStation.name}: ${tResp.error.message}`);
          }
        }
        if (!bot.docked) {
          const dResp = await bot.exec("dock");
          if (!dResp.error || dResp.error.message.includes("already")) {
            bot.docked = true;
          }
        }
      }
      if (bot.docked) {
        await collectFromStorage(ctx);
        if (settings.loadFuelCellsAtHome) {
          await loadFuelCellsToMax(ctx);
        }
        await tryRefuel(ctx);
        await bot.refreshShip();
        const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
        if (hullPct <= 40) {
          ctx.log("system", `Hull critical (${hullPct}%) — repairing at startup station`);
          await repairShip(ctx);
        }
        await bot.refreshShip();
        const fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
        ctx.log("system", `Frontier Survey startup prep complete — Fuel: ${fuelPct}% | Cargo: ${bot.cargo}/${bot.cargoMax} | Hull: ${hullPct}%`);
      } else {
        ctx.log("warn", "Frontier Survey: no station in current system for startup prep — proceeding with current fuel/cargo");
      }
      await ensureUndocked(ctx);
    }

    // ── Death recovery ──
    const alive = await detectAndRecoverFromDeath(ctx);
    if (!alive) { await ctx.sleep(30000); continue; }

    // ── Battle check ──
    if (await checkAndFleeFromBattle(ctx, "frontier_survey")) {
      await ctx.sleep(5000);
      continue;
    }

    // ── Re-check mode (user may have changed it, or session restarted) ──
    const modeCheck = getExplorerSettings(bot.username);
    if (modeCheck.mode !== "frontier_survey") {
      if (modeCheck.mode === "frontier_update") {
        ctx.log("system", "Mode changed to frontier_update — switching routines...");
        yield* frontierUpdateRoutine(ctx);
      } else if (modeCheck.mode === "frontier_exploration") {
        ctx.log("system", "Mode changed to frontier_exploration — switching routines...");
        yield* frontierExplorationRoutine(ctx);
      } else if (modeCheck.mode === "fixed_route") {
        ctx.log("system", "Mode changed to fixed_route — switching routines...");
        yield* fixedRouteRoutine(ctx);
      } else {
        ctx.log("system", `Mode changed to ${modeCheck.mode} — leaving frontier_survey...`);
      }
      return;
    }

    // ── Check if we're back in the main network (original 506 systems) ──
    // If so, switch to fixed_route mode since we've exited the frontier pocket
    const mainNetwork = getMainNetworkSystems();
    if (mainNetwork.has(bot.system?.toLowerCase() || "")) {
      ctx.log("system", `Back in main network (${bot.system}) — switching to fixed_route mode`);
      setExplorerMode(bot.username, "fixed_route");
      yield* fixedRouteRoutine(ctx);
      return;
    }

    // ── Get current system data ──
    yield "scan_system";
    await bot.refreshLocation();
    await bot.refreshShip();
    const fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
    ctx.log("info", `Frontier Survey ${bot.system} — ${bot.credits} cr, ${fuelPct}% fuel, ${bot.cargo}/${bot.cargoMax} cargo`);

    let { pois, connections, systemId } = await getSystemInfo(ctx);
    if (!systemId) {
      ctx.log("error", "Could not determine current system — waiting 30s");
      await ctx.sleep(30000);
      continue;
    }

    // Track this system in frontier memory
    systemPath.push(systemId);
    
    let frontierSys = frontierMemory.get(systemId);
    if (!frontierSys) {
      frontierSys = {
        id: systemId,
        name: systemId,
        visited: true,
        poisScanned: 0,
        totalPois: 0,
        connections: new Set(),
        wormholeMap: new Map(),
        lastVisit: Date.now(),
        distanceFromEntry: explorationQueue.find(q => q.systemId === systemId)?.distance ?? 0,
      };
      frontierMemory.set(systemId, frontierSys);
    } else {
      frontierSys.visited = true;
      frontierSys.lastVisit = Date.now();
    }

    // Scan for wormholes in this system to discover connections to other frontier systems
    let currentFaintSignatures: FaintSignature[] = [];
    
    if (settings.scanPois) {
      yield "survey_system";
      const surveyResp = await bot.exec("survey_system");
      if (await checkBattleAfterCommand(ctx, surveyResp.notifications, "survey_system")) {
        ctx.log("combat", "Battle detected during survey - fleeing!");
        await ctx.sleep(5000);
        continue;
      }
      if (!surveyResp.error) {
        const surveyResult = surveyResp.result as Record<string, unknown> | undefined;
        if (surveyResult && typeof surveyResult === "object") {
          bot.trackSurveyWildlife(surveyResult);
          currentFaintSignatures = extractFaintSignatures(surveyResult);
          
          // Check for wormhole exits in survey result
          const wormholeExit = surveyResult.poi as Record<string, unknown> | undefined;
          const wormholeDestinationId = surveyResult.wormhole_destination_id as string | undefined;
          if (wormholeExit && (wormholeExit.type === "wormhole_exit" || wormholeExit.type === "wormhole_entrance") && wormholeDestinationId) {
            ctx.log("info", `🌌 Frontier wormhole detected: ${wormholeExit.name} -> ${wormholeDestinationId}`);
            if (frontierSys) {
              frontierSys.wormholeMap.set(wormholeExit.id as string, wormholeDestinationId);
              frontierSys.connections.add(wormholeDestinationId);
              
              // Register the connected system in memory if not already known
              if (!frontierMemory.has(wormholeDestinationId)) {
                frontierMemory.set(wormholeDestinationId, {
                  id: wormholeDestinationId,
                  name: wormholeDestinationId,
                  visited: false,
                  poisScanned: 0,
                  totalPois: 0,
                  connections: new Set([systemId]),
                  wormholeMap: new Map(),
                  lastVisit: 0,
                  distanceFromEntry: (frontierSys.distanceFromEntry ?? 0) + 1,
                });
                explorationQueue.push({ systemId: wormholeDestinationId, distance: (frontierSys.distanceFromEntry ?? 0) + 1 });
                ctx.log("exploration", `🗺️ Discovered new frontier system: ${wormholeDestinationId} (${frontierSys.distanceFromEntry + 1} hops from entry)`);
              } else {
                const connectedSys = frontierMemory.get(wormholeDestinationId)!;
                connectedSys.connections.add(systemId);
              }
              
              // Register wormhole in mapStore
              mapStore.registerWormhole(systemId, {
                id: wormholeExit.id as string,
                name: wormholeExit.name as string,
                exit_system_id: systemId,
                exit_system_name: bot.system || systemId,
                exit_poi_id: wormholeExit.id as string,
                exit_poi_name: wormholeExit.name as string,
                destination_system_id: wormholeDestinationId,
                destination_system_name: wormholeDestinationId,
                expires_in_text: surveyResult.wormhole_expires_in as string | undefined,
              });
            }
          }
        }
        const refreshed = await getSystemInfo(ctx);
        if (refreshed.pois.length > pois.length) {
          ctx.log("info", `Survey revealed ${refreshed.pois.length - pois.length} new POI(s) in ${systemId}!`);
        }
        pois = refreshed.pois;
        connections = refreshed.connections;
      } else {
        const msg = surveyResp.error.message.toLowerCase();
        if (!msg.includes("already") && !msg.includes("cooldown")) {
          ctx.log("info", `Survey: ${surveyResp.error.message}`);
        }
      }
    } else {
      const info = await getSystemInfo(ctx);
      pois = info.pois;
      connections = info.connections;
    }

    //     // Also check connections for wormhole-type links to other frontier systems
    for (const conn of connections) {
      if (!conn.id) continue;
      const connIdLower = conn.id.toLowerCase();
      const isFrontierSystem = !mainNetwork.has(connIdLower);
      
      // Add to frontier memory if it's a frontier system (not in main network)
      // regardless of whether it's in mapStore already
      if (isFrontierSystem) {
        if (!frontierMemory.has(conn.id)) {
          frontierMemory.set(conn.id, {
            id: conn.id,
            name: conn.name || conn.id,
            visited: false,
            poisScanned: 0,
            totalPois: 0,
            connections: new Set([systemId]),
            wormholeMap: new Map(),
            lastVisit: 0,
            distanceFromEntry: (frontierSys?.distanceFromEntry ?? 0) + 1,
          });          explorationQueue.push({ systemId: conn.id, distance: (frontierSys?.distanceFromEntry ?? 0) + 1 });          ctx.log("exploration", `🗺️ Discovered connected frontier system: ${conn.id} (${frontierSys?.distanceFromEntry + 1} hops from entry)`);        }        if (frontierSys) {          frontierSys.connections.add(conn.id);        }      }    }
    // Also scan all POIs in this system for wormhole types and register them
    for (const poi of pois) {
      const isWormholePoi = poi.id.startsWith("wh_") || poi.type?.includes("wormhole");
      if (isWormholePoi && frontierSys) {
        // We found a wormhole POI - categorize by type
        // wh_exit_* are one-way exits back to known space (don't traverse for exploration)
        // wh_entrance_* or other wormholes may lead deeper into frontier
        if (!frontierSys.wormholeMap.has(poi.id)) {
          const destType = poi.id.startsWith("wh_exit_") ? "exit" : "unknown";
          frontierSys.wormholeMap.set(poi.id, destType);
          ctx.log("info", `🌌 Found wormhole POI in ${systemId}: ${poi.name} (${poi.id}) - ${destType === "exit" ? "exit to known space" : "destination unknown until traversed"}`);
        }
      }
    }

    // Update system info with newly discovered POIs
    frontierSys!.totalPois = pois.length;
    frontierSys!.poisScanned = 0;

    // Try to capture security level
    await fetchSecurityLevel(ctx, systemId);

    // ── Proactive pirate stronghold proximity check (even in frontier) ──
    const proximityResult = await checkPirateStrongholdProximity(ctx, systemId, 4);
    if (proximityResult.nearStronghold) {
      ctx.log("combat", `[ALERT] Within ${proximityResult.jumpsToStronghold} jumps of pirate stronghold (${proximityResult.nearestStronghold})! Enhanced vigilance mode active.`);
      yield "proximity_pirate_check";
      const nearbyResp = await bot.exec("get_nearby");
      if (await checkBattleAfterCommand(ctx, nearbyResp.notifications, "get_nearby")) {
        ctx.log("combat", "Battle detected during proximity check - fleeing immediately!");
        if (await checkAndFleeFromBattle(ctx, "frontier_survey")) {
          await ctx.sleep(5000);
          continue;
        }
      }
      if (nearbyResp.result && typeof nearbyResp.result === "object") {
        bot.trackNearbyPlayers(nearbyResp.result); bot.trackWildlife(nearbyResp.result); bot.trackRepeaters(nearbyResp.result);
        
        // Check for Mirages/Leviathans FIRST (they attack while cloaked!)
        if (await checkAndFleeFromMirages(ctx, nearbyResp.result)) {
          await ctx.sleep(5000);
          continue;
        }
        
        const { parseNearbyForPirates } = await import("./common.js");
        const pirateResult = parseNearbyForPirates(nearbyResp.result);
        if (!bot.isCloaked || !settings.ignorePirateFleeWhenCloaked) {
          if (pirateResult.hasPirates) {
            ctx.log("combat", `[CRITICAL] Pirates detected near stronghold! ${pirateResult.pirateCount} pirate(s) spotted. Fleeing immediately!`);
            await recordPirateSighting(ctx, systemId, pirateResult.pirates);
            addTemporaryPirateBlacklist(systemId, 10);
            await bot.refreshLocation();
            const actualSystemId = bot.system;
            ctx.log("combat", `Verified actual position before flee: system=${actualSystemId}`);
            if (systemPath.length > 1) {
              const fleeTarget = systemPath[systemPath.length - 2];
              const fleeTargetConnected = connections.some(c => c.id === fleeTarget);
              if (fleeTargetConnected) {
                ctx.log("combat", `Fleeing back to ${fleeTarget} (reverse path)...`);
                await ensureUndocked(ctx);
                const fleeJump = await bot.exec("jump", { target_system: fleeTarget });
                if (fleeJump.error) {
                  const fleeMsg = fleeJump.error.message.toLowerCase();
                  if (fleeJump.error.code === "battle_interrupt" || fleeMsg.includes("interrupted by battle") || fleeMsg.includes("interrupted by combat")) {
                    ctx.log("combat", `Flee jump interrupted by battle! ${fleeJump.error.message} - using emergency flee!`);
                    const { emergencyFleeFromPirates } = await import("./common.js");
                    await emergencyFleeFromPirates(ctx, pirateResult);
                  } else {
                    ctx.log("error", `Failed to flee to ${fleeTarget}: ${fleeJump.error.message}`);
                    const { emergencyFleeFromPirates } = await import("./common.js");
                    await emergencyFleeFromPirates(ctx, pirateResult);
                  }
                } else {
                  ctx.log("combat", `Successfully fled to ${fleeTarget}`);
                  bot.stats.totalSystems++;
                  systemPath.pop();
                  await ctx.sleep(5000);
                  continue;
                }
              } else {
                const { emergencyFleeFromPirates } = await import("./common.js");
                await emergencyFleeFromPirates(ctx, pirateResult);
              }
            } else {
              const { emergencyFleeFromPirates } = await import("./common.js");
              await emergencyFleeFromPirates(ctx, pirateResult);
            }
            await ctx.sleep(5000);
            continue;
          }
        } else if (pirateResult.hasPirates && bot.isCloaked && settings.ignorePirateFleeWhenCloaked) {
          ctx.log("combat", `[INFO] Pirates detected but cloaked - ignoring flee (ignorePirateFleeWhenCloaked enabled)`);
        }
      }
    }

    // ── Classify POIs and determine what needs visiting (thorough mode) ──
    const toVisit: Array<{ poi: SystemPOI; reason: string }> = [];
    let skippedCount = 0;

    for (const poi of pois) {
      const isStation = isStationPoi(poi);
      const isMinable = isMinablePoi(poi.type);
      const isScenic = isScenicPoi(poi.type);
      const minutesAgo = mapStore.minutesSinceExplored(systemId, poi.id);

      // In frontier mode, we scan EVERYTHING thoroughly unless explicitly quick mode
      const isQuickMode = settings.surveyMode === "quick" && !settings.frontierThoroughScan;
      
      if (isStation) {
        if (isQuickMode && minutesAgo < STATION_REFRESH_MINS) { skippedCount++; continue; }
        toVisit.push({ poi, reason: minutesAgo === Infinity ? "new" : "refresh" });
      } else if (isMinable) {
        const storedPoi = mapStore.getSystem(systemId)?.pois.find(p => p.id === poi.id);
        const hasResourceData = (storedPoi?.resources?.length ?? 0) > 0;
        if (isQuickMode && hasResourceData) {
          if (minutesAgo < RESOURCE_REFRESH_MINS) { skippedCount++; continue; }
        }
        if (!hasResourceData) {
          toVisit.push({ poi, reason: "needs-resource-scan" });
        } else if (isQuickMode && minutesAgo < RESOURCE_REFRESH_MINS) {
          skippedCount++; continue;
        } else {
          toVisit.push({ poi, reason: "refresh" });
        }
      } else if (isScenic) {
        if (isQuickMode) { skippedCount++; continue; }
        if (minutesAgo < Infinity) { skippedCount++; continue; }
        toVisit.push({ poi, reason: "new" });
      } else {
        if (isQuickMode) { skippedCount++; continue; }
        if (minutesAgo < RESOURCE_REFRESH_MINS) { skippedCount++; continue; }
        toVisit.push({ poi, reason: minutesAgo === Infinity ? "new" : "refresh" });
      }
    }

    // Chase faint signatures (creature hints) - always in frontier mode
    if (currentFaintSignatures.length > 0) {
      const sigPois = findPoisFromFaintSignatures(currentFaintSignatures, pois);
      for (const poi of sigPois) {
        if (!toVisit.some((t) => t.poi.id === poi.id)) {
          toVisit.push({ poi, reason: "faint-signature" });
        }
      }
      if (sigPois.length > 0) {
        ctx.log("wildlife", `Following ${sigPois.length} faint signature(s) to potential creature location(s): ${sigPois.map((p) => p.name).join(", ")}`);
      }
    }

    if (toVisit.length === 0) {
      ctx.log("info", `${systemId}: all ${skippedCount} POIs up to date — moving on`);
    } else {
      ctx.log("info", `${systemId}: ${toVisit.length} to visit, ${skippedCount} already explored`);
    }

    // ── Hull check — repair if <= 40% ──
    await bot.refreshShip();
    const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    if (hullPct <= 40) {
      ctx.log("system", `Hull critical (${hullPct}%) — finding station for repair`);
      const docked = await ensureDocked(ctx);
      if (docked) {
         await repairShip(ctx);
      }
    }

    // ── Check fuel cell depletion — return to home base if enabled and out of fuel cells ──
    // Runs before the refuel gate: once cells are gone ensureFueled() cannot refuel in
    // the field and the loop would spin instead of returning home to restock.
    if (settings.returnToHomeOnFuelCellDepletion) {
      const fuelCellCheck = await checkFuelCellInventory(ctx);
      if (fuelCellCheck.totalFuelCells < 3) {
        ctx.log("system", `Fuel cells almost depleted (${fuelCellCheck.totalFuelCells} remaining) — returning to home base to restock`);
        yield "return_to_home_fuel_cells";
        const returned = await returnToHomeBaseForFuelCells(ctx, true);
        if (returned) {
          await bot.refreshLocation();
          ctx.log("info", `Returned to home base — continuing frontier exploration`);
          continue;
        }
      }
    }

    // ── Ensure fueled before exploring ──
    yield "fuel_check";
    const fueled = await ensureFueled(ctx, FUEL_SAFETY_PCT);
    if (!fueled) {
      ctx.log("error", "Could not refuel — waiting 30s before retry...");
      await ctx.sleep(30000);
      continue;
    }

    // If hull repair or refueling moved us to a different system, restart the loop
    await bot.refreshLocation();
    if (bot.system !== systemId) {
      ctx.log("info", `Moved to ${bot.system} during repair/refuel — restarting system scan`);
      continue;
    }

    // ── Undock if docked ──
    await ensureUndocked(ctx);

    // Find station for emergency refueling
    const station = findStation(pois);

    // ── Visit each POI ──
    let wormholeJumped = false;
    for (const { poi, reason } of toVisit) {
      if (bot.state !== "running") break;
      updateExplorerPosition(bot.username, systemId, poi.id);

      const isMinable = isMinablePoi(poi.type);
      const isStation = isStationPoi(poi);

      // Check fuel before traveling to each POI
      yield "fuel_check";
      const poiFueled = await ensureFueled(ctx, FUEL_SAFETY_PCT);
      if (!poiFueled) {
        ctx.log("error", "Could not refuel — restarting system loop...");
        break;
      }
      await bot.refreshLocation();
      if (bot.system !== systemId) {
        ctx.log("info", `Moved to ${bot.system} during refuel — restarting system scan`);
        break;
      }
      await ensureUndocked(ctx);

      yield `visit_${poi.id}`;
      const travelResp = await bot.exec("travel", { target_poi: poi.id });

      if (await checkBattleAfterCommand(ctx, travelResp.notifications, "travel")) {
        ctx.log("combat", "Battle detected during travel - fleeing!");
        await ctx.sleep(5000);
        continue;
      }

      if (travelResp.error && !travelResp.error.message.includes("already")) {
        ctx.log("error", `Travel to ${poi.name} failed: ${travelResp.error.message}`);
        continue;
      }
      bot.poi = poi.id;

      // ── Wormhole test: travel to wh POI then jump with same POI id ──
      const isWormholePoi = poi.id.startsWith("wh_") || poi.type?.includes("wormhole");
      if (isWormholePoi) {
        // Check fuel cells before testing wormhole - if we get dropped in a frontier
        // system with no station and no fuel cells, we'll be stuck
        await bot.refreshCargo();
        const cargoCells = getCargoFuelCells(bot);
        if (cargoCells.cells === 0) {
          ctx.log("warn", `🌌 Frontier wormhole ${poi.id} found but NO FUEL CELLS in cargo — skipping to avoid getting stranded`);
          mapStore.markExplored(systemId, poi.id);
          continue;
        }
        ctx.log("info", `🌌 Testing frontier wormhole ${poi.id}...`);
        yield `test_wormhole_${poi.id}`;
        const jumpResp = await bot.exec("jump", { target_poi: poi.id });
        if (jumpResp.error) {
          ctx.log("warn", `Wormhole ${poi.id} jump failed: ${jumpResp.error.message} — marking POI explored and moving on`);
          mapStore.markExplored(systemId, poi.id);
          await bot.refreshLocation();
          continue;
        }
        const r = jumpResp.result as Record<string, unknown> | undefined;
        if (r && r.action === "jumped") {
          const fromSystemName = (r.from_system as string) || systemId;
          const exitPoi = (r.poi as string) || poi.id;
          const destSystemName = (r.system as string) || "";
          const destSystemId = (r.system_id as string)
            || (bot.system && bot.system !== systemId ? bot.system : "");
          ctx.log("info", `🌌 Frontier wormhole jumped: ${fromSystemName} -> ${destSystemName || destSystemId} (${exitPoi})`);
          if (destSystemId) {
            // Determine if this is a one-way wormhole jump
            // If we jumped from an entrance (wh_entrance_*) and arrived at an exit (wh_exit_*),
            // the wormhole is one-way and we cannot return
            const jumpedFromEntrance = poi.id.startsWith("wh_entrance_");
            const arrivedAtExit = exitPoi.startsWith("wh_exit_");
            const isOneWayWormhole = jumpedFromEntrance && arrivedAtExit;

            if (isOneWayWormhole) {
              ctx.log("info", `🌌 One-way wormhole detected: ${poi.id} (entrance) -> ${exitPoi} (exit). Cannot return to ${systemId}.`);
            }

            // Update frontier memory with the new connection (forward only for one-way)
            if (frontierSys) {
              frontierSys.connections.add(destSystemId);
              frontierSys.wormholeMap.set(poi.id, destSystemId);
            }

            // Register the destination system in frontier memory
            if (!frontierMemory.has(destSystemId)) {
              frontierMemory.set(destSystemId, {
                id: destSystemId,
                name: destSystemId,
                visited: false,
                poisScanned: 0,
                totalPois: 0,
                // Only add reverse connection if NOT a one-way wormhole
                connections: isOneWayWormhole ? new Set() : new Set([systemId]),
                wormholeMap: new Map(),
                lastVisit: 0,
                distanceFromEntry: (frontierSys?.distanceFromEntry ?? 0) + 1,
              });
              explorationQueue.push({ systemId: destSystemId, distance: (frontierSys?.distanceFromEntry ?? 0) + 1 });
              ctx.log("exploration", `🗺️ Discovered new frontier system via wormhole: ${destSystemId} (${frontierSys?.distanceFromEntry + 1} hops from entry)`);
            } else {
              // Only add reverse connection if NOT a one-way wormhole
              if (!isOneWayWormhole) {
                const connectedSys = frontierMemory.get(destSystemId)!;
                connectedSys.connections.add(systemId);
              }
            }

            // If this was a one-way wormhole, clear exploration queue of systems
            // that are no longer reachable (i.e., systems behind the wormhole)
            if (isOneWayWormhole) {
              ctx.log("exploration", `One-way wormhole jump — clearing exploration queue of unreachable systems`);
              // Keep only the newly discovered system and any systems discovered from it
              // Clear the queue and repopulate from current frontier memory reachable from destSystemId
              explorationQueue.length = 0;
              // Rebuild queue from systems reachable from the new system
              const reachable = new Set<string>();
              const queue: string[] = [destSystemId];
              while (queue.length > 0) {
                const sysId = queue.shift()!;
                if (reachable.has(sysId)) continue;
                reachable.add(sysId);
                const sysMem = frontierMemory.get(sysId);
                if (sysMem && !sysMem.visited) {
                  explorationQueue.push({ systemId: sysId, distance: sysMem.distanceFromEntry ?? 0 });
                }
                if (sysMem) {
                  for (const connId of sysMem.connections) {
                    if (!reachable.has(connId)) queue.push(connId);
                  }
                }
              }
              // Sort by distance (BFS order)
              explorationQueue.sort((a, b) => a.distance - b.distance);
            }

            mapStore.registerWormhole(destSystemId, {
              id: exitPoi,
              name: exitPoi,
              exit_system_id: destSystemId,
              exit_system_name: destSystemName || destSystemId,
              exit_poi_id: exitPoi,
              exit_poi_name: exitPoi,
              destination_system_id: systemId,
              destination_system_name: fromSystemName,
            });
          } else {
            ctx.log("warn", `Wormhole ${poi.id} jumped but no destination system id was reported — not recording it`);
          }
          mapStore.markExplored(systemId, poi.id);
          if (destSystemId) mapStore.markExplored(destSystemId, exitPoi);
        }
        await bot.refreshLocation();
        if (bot.system && bot.system !== systemId) {
          wormholeJumped = true;
          break;
        }
        continue;
      }

      // Scavenge wrecks/containers at each POI (only if enabled)
      if (settings.scavengeEnabled) {
        yield "scavenge";
        const scavengeResult = await scavengeWrecks(ctx);
        if (await checkAndFleeFromBattle(ctx, "scavenge")) {
          await ctx.sleep(5000);
          continue;
        }
      }

      if (isMinable) {
        yield* scanResourcePoi(ctx, systemId, poi);
      } else if (isStation) {
        yield* scanStation(ctx, systemId, poi);
      } else {
        yield* visitOtherPoi(ctx, systemId, poi, fledFromSystems);
      }

      frontierSys!.poisScanned++;

      // Check cargo — if full with non-fuel-cell items, return to the home base to deposit
      await bot.refreshCargoAndStorage();
      if (bot.cargoMax > 0 && bot.cargo >= bot.cargoMax) {
        const cargoResp = await bot.exec("get_cargo");
        let isOnlyFuelCells = true;
        let fuelCellCount = 0;
        if (cargoResp.result && typeof cargoResp.result === "object") {
          const cResult = cargoResp.result as Record<string, unknown>;
          const cargoItems = (
            Array.isArray(cResult) ? cResult :
            Array.isArray(cResult.items) ? (cResult.items as Array<Record<string, unknown>>) :
            Array.isArray(cResult.cargo) ? (cResult.cargo as Array<Record<string, unknown>>) :
            []
          );
          for (const item of cargoItems) {
            const itemId = (item.item_id as string) || "";
            const quantity = (item.quantity as number) || 0;
            if (!itemId.toLowerCase().includes("fuel_cell")) {
              isOnlyFuelCells = false;
              break;
            }
            fuelCellCount += quantity;
          }
        }
        if (!isOnlyFuelCells) {
          yield "deposit_cargo";
          // In frontier survey, try to return to entry system instead of global home base
          if (entrySystemId && systemId !== entrySystemId) {
            ctx.log("travel", `Cargo full — attempting return to entry system ${entrySystemId} to deposit...`);
            const blacklist = getEffectiveSystemBlacklist(bot);
            const arrived = await navigateToSystem(ctx, entrySystemId, { 
              fuelThresholdPct: FUEL_SAFETY_PCT, 
              hullThresholdPct: 30, 
              skipBlacklist: settings.ignoreBlacklistWhenCloaked && bot.isCloaked,
              allowWormholes: true
            });
            if (arrived) {
              await depositCargoAtHome(ctx, { fuelThresholdPct: FUEL_SAFETY_PCT, hullThresholdPct: 30 });
              await bot.refreshLocation();
              if (bot.system !== systemId) {
                ctx.log("info", `Moved to ${bot.system} after deposit — restarting system scan`);
                break;
              }
            } else {
              ctx.log("warn", `Could not reach entry system ${entrySystemId} — keeping cargo aboard (${bot.cargo}/${bot.cargoMax}), continuing survey`);
            }
          } else if (systemId === entrySystemId) {
            // We're already at entry system, try normal deposit
            await depositCargoAtHome(ctx, { fuelThresholdPct: FUEL_SAFETY_PCT, hullThresholdPct: 30 });
            await bot.refreshLocation();
            if (bot.system !== systemId) {
              ctx.log("info", `Moved to ${bot.system} after deposit — restarting system scan`);
              break;
            }
          } else {
            ctx.log("warn", `Cargo full but no entry system tracked — keeping cargo aboard (${bot.cargo}/${bot.cargoMax}), continuing survey`);
          }
        } else {
          ctx.log("info", `Cargo full with fuel cells (${fuelCellCount} fuel cells, ${bot.cargo}/${bot.cargoMax} cargo) — continuing exploration`);
        }
      }
    }

    if (bot.state !== "running") break;

    // A wormhole dropped us in a brand new system — rescan it from scratch
    if (wormholeJumped) {
      ctx.log("info", `Arrived in ${bot.system} via frontier wormhole — restarting system scan`);
      continue;
    }

    // ── Check skills for level-ups ──
    yield "check_skills";
    await bot.checkSkills();

    // ── Check if we should auto-return due to low fuel ──
    if (settings.frontierAutoReturn && fuelPct <= settings.frontierFuelThreshold) {
      ctx.log("system", `Fuel low (${fuelPct}% <= ${settings.frontierFuelThreshold}%) — attempting to return to known space...`);
      if (entrySystemId && systemId !== entrySystemId) {
        // Try to navigate back towards entry system
        ctx.log("travel", `Attempting return to entry system ${entrySystemId}...`);
        const blacklist = getEffectiveSystemBlacklist(bot);
        const arrived = await navigateToSystem(ctx, entrySystemId, { 
          fuelThresholdPct: settings.frontierFuelThreshold, 
          hullThresholdPct: 30, 
          skipBlacklist: settings.ignoreBlacklistWhenCloaked && bot.isCloaked,
          allowWormholes: true
        });
        if (arrived) {
          ctx.log("system", `Returned to entry system ${entrySystemId} — continuing frontier survey`);
          continue;
        }
      }
      // If we can't get back to entry, try home base
      const homeOk = await returnToHomeBaseForFuelCells(ctx, true);
      if (homeOk) {
        ctx.log("system", "Returned to home base from frontier — survey complete");
        return; // Exit the routine
      }
    }

    // ── Check for unexplored wormhole POIs in current system FIRST ──
    // Skip wh_exit_* wormholes as they are one-way exits back to known space
    const unexploredWormholes: string[] = [];
    if (frontierSys) {
      for (const [poiId, destId] of frontierSys.wormholeMap.entries()) {
        if (destId === "unknown" && !poiId.startsWith("wh_exit_")) {
          unexploredWormholes.push(poiId);
        }
      }
    }
    
    if (unexploredWormholes.length > 0) {
      // Prioritize exploring unknown wormholes in current system
      const wormholePoi = unexploredWormholes[0];
      ctx.log("exploration", `Found unexplored wormhole ${wormholePoi} in ${systemId} — attempting to traverse to discover new system`);
      
      // Travel to wormhole POI and jump
      await ensureUndocked(ctx);
      const travelToWh = await bot.exec("travel", { target_poi: wormholePoi });
      if (!travelToWh.error || travelToWh.error.message.includes("already")) {
        const jumpResp = await bot.exec("jump", { target_poi: wormholePoi });
        if (!jumpResp.error) {
          const r = jumpResp.result as Record<string, unknown> | undefined;
          if (r && r.action === "jumped") {
            ctx.log("info", `🌌 Traversed unknown wormhole ${wormholePoi} — discovering new system`);
            await bot.refreshLocation();
            continue; // Restart loop to scan new system
          }
        }
      }
      // If jump failed, mark as explored and continue
      if (frontierSys) {
        frontierSys.wormholeMap.set(wormholePoi, "failed");
      }
    }

    // ── Pick next frontier system to explore ──
    yield "pick_next_frontier_system";

    // Filter exploration queue: only unvisited systems within max depth
    const validTargets = explorationQueue
      .filter(q => {
        const sys = frontierMemory.get(q.systemId);
        return sys && !sys.visited && !unreachableTargets.has(q.systemId) && q.distance <= settings.frontierMaxDepth;
      })
      .sort((a, b) => a.distance - b.distance); // Nearest first (BFS order)

    ctx.log("debug", `Frontier survey queue: ${explorationQueue.length} total, ${validTargets.length} valid targets (maxDepth=${settings.frontierMaxDepth})`);

    // Check if current system is a dead-end (no forward wormholes, only exits back to known space)
    const isDeadEnd = frontierSys && frontierSys.wormholeMap.size > 0 && 
      Array.from(frontierSys.wormholeMap.values()).every(v => v === "exit" || v === "failed");

    if (validTargets.length === 0) {
      ctx.log("info", "No more unvisited frontier systems within max depth — frontier survey complete!");
      
      // If we're at a dead-end or survey is exhausted, use pathfinder jumps to return to main network
      if ((isDeadEnd || settings.frontierAutoReturn) && bot.hasPathfinderDrive) {
        ctx.log("system", `Frontier survey exhausted${isDeadEnd ? " (dead-end system)" : ""} — using pathfinder jumps to return to main network...`);
        
        // Build known frontier systems array with positions from mapStore
        // Pass full frontier memory (with wormhole connections) to pathfinder
        const pathfinderFrontierMemory = new Map(frontierMemory);
        
        const returned = await navigateFrontierToMainNetwork(ctx, {
          maxJumps: 15,
          fuelThresholdPct: settings.frontierFuelThreshold,
          hullThresholdPct: 30,
          scanWaitMinutes: 5,
          scanDelayTicks: 0,
          frontierMemory: pathfinderFrontierMemory,
        });
        if (returned) {
          ctx.log("system", "Successfully returned to main network via pathfinder jumps!");
          // Switch back to fixed_route mode since we're back in known space
          setExplorerMode(bot.username, "fixed_route");
          yield* fixedRouteRoutine(ctx);
          return;
        } else {
          ctx.log("warn", "Pathfinder return to main network failed — falling back to entry system return");
        }
      }
      
      if (entrySystemId && systemId !== entrySystemId) {
        ctx.log("travel", `Returning to entry system ${entrySystemId}...`);
        const blacklist = getEffectiveSystemBlacklist(bot);
        const arrived = await navigateToSystem(ctx, entrySystemId, { 
          fuelThresholdPct: settings.frontierFuelThreshold, 
          hullThresholdPct: 30, 
          skipBlacklist: settings.ignoreBlacklistWhenCloaked && bot.isCloaked 
        });
        if (arrived) {
          ctx.log("system", `Returned to entry system ${entrySystemId} — survey complete`);
        }
      }
      if (settings.frontierAutoReturn) {
        await returnToHomeBaseForFuelCells(ctx, true);
      }
      return; // Exit the routine when complete
    }

    const target = validTargets[0];
    ctx.log("exploration", `Frontier Survey: targeting ${target.systemId} (${target.distance} hops from entry, ${validTargets.length} systems remaining in queue)`);

    // Ensure fueled before navigating
    yield "pre_navigation_fuel";
    const navFueled = await ensureFueled(ctx, settings.refuelThreshold);
    if (!navFueled) {
      ctx.log("error", "Could not refuel for navigation — waiting 30s...");
      await ctx.sleep(30000);
      continue;
    }

    await ensureUndocked(ctx);

    // Navigate to target system using frontier graph pathfinding
    // Find path through frontier systems using wormholes
    const path = findFrontierPath(frontierMemory, systemId, target.systemId);
    
    let arrived = false;
    if (path && path.length > 1) {
      // Path found: current -> ... -> target
      // Traverse step by step
      for (let i = 1; i < path.length; i++) {
        const nextSystemId = path[i];
        const currentSystemMemory = frontierMemory.get(path[i - 1]);
        
        if (!currentSystemMemory) {
          ctx.log("error", `No memory for system ${path[i - 1]} in path`);
          break;
        }
        
        // Find wormhole POI that leads to next system
        let wormholePoi: string | null = null;
        for (const [poiId, destId] of currentSystemMemory.wormholeMap.entries()) {
          if (destId === nextSystemId) {
            wormholePoi = poiId;
            break;
          }
        }
        
        if (wormholePoi) {
          ctx.log("travel", `Using wormhole ${wormholePoi} to reach ${nextSystemId}`);
          // Travel to wormhole POI and jump
          const travelToWh = await bot.exec("travel", { target_poi: wormholePoi });
          if (travelToWh.error && !travelToWh.error.message.includes("already")) {
            ctx.log("error", `Failed to reach wormhole ${wormholePoi}: ${travelToWh.error.message}`);
            break;
          }
          const jumpResp = await bot.exec("jump", { target_poi: wormholePoi });
          if (jumpResp.error) {
            ctx.log("error", `Wormhole jump failed: ${jumpResp.error.message}`);
            // The wormhole is gone or expired — drop this edge so we never route
            // through it again (otherwise the dead edge keeps luring us back).
            currentSystemMemory.wormholeMap.set(wormholePoi, "failed");
            currentSystemMemory.connections.delete(nextSystemId);
            break;
          }
          const r = jumpResp.result as Record<string, unknown> | undefined;
          if (r && r.action === "jumped") {
            // Successfully jumped, continue to next step
            await bot.refreshLocation();
            if (bot.system === nextSystemId) {
              ctx.log("travel", `Arrived at ${nextSystemId} via wormhole`);
              if (i === path.length - 1) {
                arrived = true;
              }
              continue;
            } else {
              ctx.log("warn", `Jumped but not at expected system ${nextSystemId}, at ${bot.system}`);
              // We might have jumped to an unexpected system, continue from there
              continue;
            }
          }
        } else {
          ctx.log("warn", `No wormhole found from ${path[i - 1]} to ${nextSystemId}, trying direct navigation`);
          // Try direct navigation as fallback
          const directArrived = await navigateToSystem(ctx, nextSystemId, { 
            fuelThresholdPct: settings.refuelThreshold, 
            hullThresholdPct: 30, 
            skipBlacklist: settings.ignoreBlacklistWhenCloaked && bot.isCloaked 
          });
          if (!directArrived) {
            ctx.log("error", `Could not reach ${nextSystemId} via direct navigation`);
            break;
          }
          if (i === path.length - 1) {
            arrived = true;
          }
        }
      }
    } else if (path && path.length === 1) {
      // Already at target
      ctx.log("travel", `Already at target system ${target.systemId}`);
      arrived = true;
    }
    
    if (!arrived) {
      // Fall back to navigateToSystem which uses find_route
      ctx.log("travel", `No frontier path found, trying server route to ${target.systemId}...`);
      arrived = await navigateToSystem(ctx, target.systemId, { 
        fuelThresholdPct: settings.refuelThreshold, 
        hullThresholdPct: 30, 
        skipBlacklist: settings.ignoreBlacklistWhenCloaked && bot.isCloaked 
      });
    }
    
    if (!arrived) {
      // Navigation failed (no frontier path AND no server route). The target is
      // almost always reachable only via a wormhole that has since expired.
      // Track consecutive failures and, once it's clearly dead, prune it so the
      // picker moves on — otherwise we idle here (often in a hazard POI) until
      // the ship dies.
      const failures = (targetFailures.get(target.systemId) ?? 0) + 1;
      targetFailures.set(target.systemId, failures);
      if (failures >= 2) {
        ctx.log("warn", `Could not reach ${target.systemId} after ${failures} attempts (wormhole likely expired) — marking unreachable and moving on`);
        markFrontierTargetUnreachable(frontierMemory, unreachableTargets, target.systemId);
      } else {
        ctx.log("error", `Could not reach ${target.systemId} — will retry next loop`);
      }

      // A run of navigation failures means the local wormhole pocket is cut off.
      // A ship with a pathfinder drive can jump home under its own power — use it
      // as a way out instead of sitting in the hazard probing dead targets.
      consecutiveNavFailures++;
      if (bot.hasPathfinderDrive && consecutiveNavFailures >= 3) {
        ctx.log("system", `${consecutiveNavFailures} consecutive navigation failures — using pathfinder drive to return to the main network`);
        const pathfinderFrontierMemory = new Map(frontierMemory);
        const returned = await navigateFrontierToMainNetwork(ctx, {
          maxJumps: 15,
          fuelThresholdPct: settings.frontierFuelThreshold,
          hullThresholdPct: 30,
          scanWaitMinutes: 5,
          scanDelayTicks: 0,
          frontierMemory: pathfinderFrontierMemory,
        });
        if (returned) {
          ctx.log("system", "Successfully returned to main network via pathfinder jumps!");
          setExplorerMode(bot.username, "fixed_route");
          yield* fixedRouteRoutine(ctx);
          return;
        }
        // Couldn't get out this time — reset and keep trying other targets.
        consecutiveNavFailures = 0;
      }

      await ctx.sleep(5000);
      continue;
    }
    
ctx.log("travel", `Arrived at frontier system ${target.systemId}`);
    consecutiveNavFailures = 0;
    bot.stats.totalSystems++;
    systemPath.push(target.systemId);

    // Update visited status from server after arrival
    yield "update_visited_status";
    const updateMapResp = await bot.exec("get_map");
    if (updateMapResp.result && typeof updateMapResp.result === "object") {
      const mapData = updateMapResp.result as Record<string, unknown>;
      const systems = (mapData.systems as Array<Record<string, unknown>>) || [];
      for (const sys of systems) {
        const sysId = (sys.system_id as string) || (sys.id as string);
        if (sysId) {
          mapStore.updateSystem(sys);
        }
      }
    }
    
    await checkCustomsInspection(ctx, systemId);

    // Check for pirates and battle
    const nearbyResp = await bot.exec("get_nearby");
    if (await checkBattleAfterCommand(ctx, nearbyResp.notifications, "get_nearby")) {
      ctx.log("error", "Battle detected after arrival - fleeing!");
      await ctx.sleep(30000);
      continue;
    }
    if (nearbyResp.result && typeof nearbyResp.result === "object") {
      bot.trackNearbyPlayers(nearbyResp.result); bot.trackWildlife(nearbyResp.result); bot.trackRepeaters(nearbyResp.result);
      if (!bot.isCloaked || !settings.ignorePirateFleeWhenCloaked) {
        const fled = await checkAndFleeFromPirates(ctx, nearbyResp.result);
        if (fled) {
          ctx.log("error", "Pirates detected - fled, will retry");
          fledFromSystems.add(systemId);
          await ctx.sleep(30000);
          continue;
        }
      }
    }
    
    // Continue to next iteration to explore this system's POIs
    continue;
  }
}

/**
 * Find systems needing exploration using LOCAL BFS - no API calls.
 * Returns systems sorted by jump distance (nearest first).
 * 
 * Priority:
 *   1. Unvisited systems (never visited by this bot)
 *   2. All other systems (for continuous re-exploration like achievement mode)
 */
async function findSystemsNeedingExploration(
  ctx: RoutineContext,
  blacklist: string[],
  fledFromSystems: Set<string>,
  visitedSystems: Set<string>,
  ignoreBlacklistWhenCloaked: boolean,
  isCloaked: boolean,
  lastSystem: string | null
): Promise<Array<{
  id: string;
  name: string;
  distance: number;
  priority: "unvisited" | "revisit";
  route: string[];
  oldestPoiMins: number;
}>> {
  const currentSystem = ctx.bot.system;
  if (!currentSystem) return [];

  // Refresh map data from server (only get_map, no find_route)
  const mapResp = await ctx.bot.exec("get_map");
  if (mapResp.result && typeof mapResp.result === "object") {
    const mapData = mapResp.result as Record<string, unknown>;
    const systems = (mapData.systems as Array<Record<string, unknown>>) || [];
    for (const sys of systems) {
      const sysId = (sys.system_id as string) || (sys.id as string);
      if (sysId) {
        mapStore.updateSystem(sys);
      }
    }
  }

  // Calculate distances from current system to ALL reachable systems using local BFS
  const localDistances = calculateLocalDistances(
    currentSystem, 
    blacklist, 
    fledFromSystems, 
    ignoreBlacklistWhenCloaked, 
    isCloaked
  );

  if (localDistances.size === 0) {
    ctx.log("warn", "Local BFS found no reachable systems — map may be incomplete");
    return [];
  }

  // Get systems recently explored by other bots (5 min cooldown)
  const recentSystems = explorerHistoryStore.getRecentSystemIds(5 * 60 * 1000);
  const recentSet = new Set(recentSystems.map(s => s.toLowerCase()));

  // Short cooldown so we don't instantly re-visit the system we just left
  const RE_VISIT_COOLDOWN_MINS = 5;

  // Get all systems from mapStore
  const allSystems = mapStore.getSystems();

  // Find candidate systems needing exploration
  const candidates: Array<{ 
    id: string; 
    name: string; 
    priority: "unvisited" | "revisit"; 
    distance: number; 
    route: string[];
    oldestPoiMins: number;
  }> = [];

  for (const sys of allSystems) {
    const sysLower = sys.id.toLowerCase();
    
    // Skip current system
    if (sysLower === currentSystem.toLowerCase()) continue;
    // Skip the system we just came from (prevents ping-pong between two systems)
    if (lastSystem && sysLower === lastSystem.toLowerCase()) continue;
    // Skip systems recently explored by other bots (5 min cooldown)
    if (!(isCloaked && ignoreBlacklistWhenCloaked)) {
      if (recentSet.has(sysLower)) continue;
    }

    // Check if reachable via local BFS
    const distInfo = localDistances.get(sys.id);
    if (!distInfo) continue; // Not reachable from current position

    const distance = distInfo.distance;
    const route = distInfo.route;

    // Check if any POI in this system needs exploring or refreshing
    const targetSys = mapStore.getSystem(sys.id);
    const sysPois = targetSys?.pois ?? [];
    let needsExploration = false;
    let maxPoiMins = 0; // Track the STALEST POI (max minutes ago)

    if (sysPois.length === 0) {
      // System has no known POIs — needs exploration
      needsExploration = true;
      maxPoiMins = Infinity;
    } else {
      for (const poi of sysPois) {
        const minsAgo = mapStore.minutesSinceExplored(sys.id, poi.id);
        if (minsAgo === Infinity) {
          needsExploration = true; // Never explored
          maxPoiMins = Infinity;
          break;
        }
        if (minsAgo > maxPoiMins) maxPoiMins = minsAgo;
        const isStation = !!(poi.has_base || poi.base_id || (poi.type || "").toLowerCase() === "station");
        const threshold = isStation ? STATION_REFRESH_MINS : RESOURCE_REFRESH_MINS;
        if (minsAgo >= threshold) {
          needsExploration = true;
        }
      }
    }

    // Skip systems that are fully explored and fresh (and not server-unvisited)
    if (!needsExploration && sys.visited !== false) continue;

    // Skip systems we visited very recently (cooldown to prevent ping-pong)
    if (maxPoiMins > 0 && maxPoiMins < RE_VISIT_COOLDOWN_MINS && sys.visited !== false) continue;

    // Determine priority: unvisited first, then all others for revisit
    let priority: "unvisited" | "revisit";
    if (sys.visited === false) {
      priority = "unvisited";
    } else {
      priority = "revisit";
    }

    candidates.push({ 
      id: sys.id, 
      name: sys.name || sys.id, 
      priority, 
      distance, 
      route,
      oldestPoiMins: maxPoiMins
    });
  }

  if (candidates.length === 0) {
    ctx.log("debug", "No candidate systems needing exploration found in mapStore");
    return [];
  }

  // Sort: unvisited priority first, then revisit; 
  // within each tier, most stale POI first (highest oldestPoiMins), then nearest
  candidates.sort((a, b) => {
    if (a.priority !== b.priority) {
      return a.priority === "unvisited" ? -1 : 1;
    }
    // Most stale first (Infinity sorts to top)
    if (b.oldestPoiMins !== a.oldestPoiMins) {
      return b.oldestPoiMins - a.oldestPoiMins;
    }
    return a.distance - b.distance;
  });

  ctx.log("exploration", `Found ${candidates.length} candidate systems needing exploration (${candidates.filter(c => c.priority === "unvisited").length} unvisited, ${candidates.filter(c => c.priority === "revisit").length} revisit) via local BFS`);

  // Return top candidates (we'll use find_route only when actually navigating)
  return candidates.slice(0, 100);
}

// ── Helpers ──────────────────────────────────────────────────

/** Threshold in days for considering POI data stale. */
const STALE_POI_DAYS = 7;

/**
 * Stand-in "distance to other explorers" used when no other explorer has an
 * assignment yet. Large enough to beat any real BFS distance so the candidate
 * sort keeps working, finite so the candidates list isn't empty on a cold
 * start (which used to leave the first explorer with no assignment at all).
 */
const FAR_FROM_OTHERS_DISTANCE = 10_000;

/**
 * Find systems that need exploration, sorted by priority then distance (nearest first).
 *
 * Priority tiers:
 *   1. Systems with visited=false from get_map (never visited by this bot)
 *   2. Systems where all POIs are stale (last_updated > 7 days ago)
 *
 * Within each tier, systems are sorted by jump distance ascending (nearest first).
 */
function findUnknownSystems(ctx: RoutineContext, currentSystem: string, blacklist: string[], fledFromSystems: Set<string>, ignoreBlacklistWhenCloaked: boolean = false, isCloaked: boolean = false): Array<{
  id: string;
  name: string;
  distance: number;
  route: string[];
  priority: "unknown" | "stale";
  oldestPoiUpdate: string | null;
}> {
  const unknowns: Array<{
    id: string;
    name: string;
    distance: number;
    route: string[];
    priority: "unknown" | "stale";
    oldestPoiUpdate: string | null;
  }> = [];

  const staleThreshold = Date.now() - STALE_POI_DAYS * 24 * 60 * 60 * 1000;

  // BFS to find all reachable systems and their distances
  const visited = new Set<string>();
  const queue: Array<{ systemId: string; distance: number; route: string[] }> = [
    { systemId: currentSystem, distance: 0, route: [currentSystem] }
  ];
  visited.add(currentSystem);

  while (queue.length > 0) {
    const { systemId, distance, route } = queue.shift()!;
    const sys = mapStore.getSystem(systemId);
    if (!sys) continue;

    for (const conn of sys.connections) {
      const connId = conn.system_id;
      if (!connId) continue;
      if (visited.has(connId)) continue;
      // Skip blacklisted systems, temporarily blacklisted systems, and systems we've fled from
      // Unless cloaked and ignoreBlacklistWhenCloaked is enabled
      if (!isCloaked || !ignoreBlacklistWhenCloaked) {
        if (blacklist.some(b => b.toLowerCase() === connId.toLowerCase())) continue;
        if (isTemporarilyBlacklisted(connId)) continue;
        if (fledFromSystems.has(connId)) continue;
      }

      visited.add(connId);
      const newRoute = [...route, connId];
      const newDistance = distance + 1;

      const targetSys = mapStore.getSystem(connId);
      if (targetSys) {
        // System is in map.json — check visited status from get_map
        // visited=false means the bot has never visited this system
        if (targetSys.visited === false) {
          unknowns.push({
            id: connId,
            name: conn.system_name || connId,
            distance: newDistance,
            route: newRoute,
            priority: "unknown",
            oldestPoiUpdate: targetSys.visited_at ?? null,
          });
          // Continue BFS through this system (we want to explore it)
          queue.push({ systemId: connId, distance: newDistance, route: newRoute });
          continue;
        }
        
        // System is visited by this bot — check if POIs need refreshing
        const poiCount = targetSys.pois?.length ?? 0;

        if (poiCount === 0) {
          // No POIs yet — unknown
          unknowns.push({
            id: connId,
            name: conn.system_name || connId,
            distance: newDistance,
            route: newRoute,
            priority: "unknown",
            oldestPoiUpdate: null,
          });
        } else {
          // Has POIs — check if all are stale
          const now = Date.now();
          let allStale = true;
          let oldestUpdate: string | null = null;
          let oldestTime = Infinity;

          for (const poi of targetSys.pois) {
            const updateTime = poi.last_updated ? new Date(poi.last_updated).getTime() : 0;
            if (updateTime > staleThreshold) {
              allStale = false; // At least one POI is fresh
            }
            if (updateTime < oldestTime) {
              oldestTime = updateTime;
              oldestUpdate = poi.last_updated || null;
            }
          }

          if (allStale && oldestUpdate) {
            // All POIs are stale — needs re-exploration
            unknowns.push({
              id: connId,
              name: conn.system_name || connId,
              distance: newDistance,
              route: newRoute,
              priority: "stale",
              oldestPoiUpdate: oldestUpdate,
            });
          }
        }

        // Continue BFS through known systems (whether explored or not)
        queue.push({ systemId: connId, distance: newDistance, route: newRoute });
      } else {
        // System not in map.json at all — also consider it unknown
        unknowns.push({
          id: connId,
          name: conn.system_name || connId,
          distance: newDistance,
          route: newRoute,
          priority: "unknown",
          oldestPoiUpdate: null,
        });
      }
    }
  }

  // Sort: unknown priority first, then stale; within each tier, nearest first
  unknowns.sort((a, b) => {
    if (a.priority !== b.priority) {
      return a.priority === "unknown" ? -1 : 1;
    }
    return a.distance - b.distance; // nearest first
  });

  return unknowns;
}

/**
 * Find unknown or stale systems near a target system (for grouping).
 * Returns systems within maxJumps that have 0 POIs or all-stale POIs.
 */
function findNearbyUnknowns(ctx: RoutineContext, targetSystem: string, maxJumps: number, blacklist: string[], fledFromSystems: Set<string>): string[] {
  const nearby: string[] = [];
  const staleThreshold = Date.now() - STALE_POI_DAYS * 24 * 60 * 60 * 1000;

  // BFS from target system
  const visited = new Set<string>();
  const queue: Array<{ systemId: string; distance: number }> = [
    { systemId: targetSystem, distance: 0 }
  ];
  visited.add(targetSystem);

  while (queue.length > 0) {
    const { systemId, distance } = queue.shift()!;
    if (distance >= maxJumps) continue;

    const sys = mapStore.getSystem(systemId);
    if (!sys) continue;

    for (const conn of sys.connections) {
      const connId = conn.system_id;
      if (!connId) continue;
      if (visited.has(connId)) continue;
      if (blacklist.some(b => b.toLowerCase() === connId.toLowerCase())) continue;
      if (isTemporarilyBlacklisted(connId)) continue;
      if (fledFromSystems.has(connId)) continue;

      visited.add(connId);

      const targetSys = mapStore.getSystem(connId);
      if (targetSys) {
        // Check visited flag first - if not visited by this bot, include it
        if (targetSys.visited === false) {
          nearby.push(connId);
          queue.push({ systemId: connId, distance: distance + 1 });
          continue;
        }
        
        const poiCount = targetSys.pois?.length ?? 0;
        if (poiCount === 0) {
          nearby.push(connId);
        } else {
          // Check if all POIs are stale
          let allStale = true;
          for (const poi of targetSys.pois) {
            const updateTime = poi.last_updated ? new Date(poi.last_updated).getTime() : 0;
            if (updateTime > staleThreshold) { allStale = false; break; }
          }
          if (allStale) nearby.push(connId);
        }
        // Continue BFS through known systems
        queue.push({ systemId: connId, distance: distance + 1 });
      } else {
        // System not in map.json at all - also consider it unknown
        nearby.push(connId);
      }
    }
  }

  return nearby;
}

/**
 * Find all systems that have not been visited according to the server's visited flag.
 * Returns systems sorted by distance from current system.
 */
function findUnvisitedSystemsByServerFlag(ctx: RoutineContext, currentSystem: string, blacklist: string[], fledFromSystems: Set<string>): Array<{
  id: string;
  name: string;
  distance: number;
  route: string[];
}> {
  const unvisited: Array<{
    id: string;
    name: string;
    distance: number;
    route: string[];
  }> = [];

  // BFS to find all reachable systems and their distances
  const visited = new Set<string>();
  const queue: Array<{ systemId: string; distance: number; route: string[] }> = [
    { systemId: currentSystem, distance: 0, route: [currentSystem] }
  ];
  visited.add(currentSystem);

  while (queue.length > 0) {
    const { systemId, distance, route } = queue.shift()!;
    const sys = mapStore.getSystem(systemId);
    if (!sys) continue;

    for (const conn of sys.connections) {
      const connId = conn.system_id;
      if (!connId) continue;
      if (visited.has(connId)) continue;
      // Skip blacklisted systems, temporarily blacklisted systems, and systems we've fled from
      if (blacklist.some(b => b.toLowerCase() === connId.toLowerCase())) continue;
      if (isTemporarilyBlacklisted(connId)) continue;
      if (fledFromSystems.has(connId)) continue;

      visited.add(connId);
      const newRoute = [...route, connId];
      const newDistance = distance + 1;

      const targetSys = mapStore.getSystem(connId);
      if (targetSys) {
        // Check server's visited flag - false means never visited by this bot
        if (targetSys.visited === false) {
          unvisited.push({
            id: connId,
            name: conn.system_name || connId,
            distance: newDistance,
            route: newRoute,
          });
        }
        // Continue BFS to find more unvisited systems
        queue.push({ systemId: connId, distance: newDistance, route: newRoute });
      }
    }
  }

  // Sort by distance (nearest first)
  unvisited.sort((a, b) => a.distance - b.distance);
  return unvisited;
}

/**
  * Load fuel cells to max cargo capacity at faction home (Sol Central).
  * Uses storage withdraw, prioritizes military_fuel_cell then premium then regular.
  * Falls back to buying if faction withdraw fails.
  */
async function loadFuelCellsToMax(ctx: RoutineContext): Promise<boolean> {
  const { bot } = ctx;

  // Check current cargo space and existing fuel cells
  const cargoResp = await bot.exec("get_cargo");

  // Check for battle after get_cargo
  if (await checkBattleAfterCommand(ctx, cargoResp.notifications, "get_cargo")) {
    ctx.log("combat", "Battle detected during cargo check - fleeing!");
    await ctx.sleep(5000);
    return false;
  }

  if (!cargoResp.result || typeof cargoResp.result !== "object") {
    ctx.log("error", "Could not get cargo status");
    return false;
  }

  const cResult = cargoResp.result as Record<string, unknown>;
  const cargoItems = (
    Array.isArray(cResult) ? cResult :
    Array.isArray(cResult.items) ? cResult.items :
    Array.isArray(cResult.cargo) ? cResult.cargo :
    []
  ) as Array<Record<string, unknown>>;

  let currentCargo = 0;
  let militaryFuelCells = 0;
  let premiumFuelCells = 0;
  let regularFuelCells = 0;
  for (const item of cargoItems) {
    const itemId = (item.item_id as string) || "";
    const quantity = (item.quantity as number) || 0;
    const spacePerItem = getItemSize(itemId);
    currentCargo += quantity * spacePerItem;
    if (itemId === "military_fuel_cell") {
      militaryFuelCells = quantity;
    } else if (itemId === "premium_fuel_cell") {
      premiumFuelCells = quantity;
    } else if (itemId === "fuel_cell") {
      regularFuelCells = quantity;
    }
  }

  const availableSpace = bot.cargoMax - currentCargo;
  if (availableSpace <= 0) {
    ctx.log("info", `Cargo hold full — already loaded with ${militaryFuelCells} military + ${premiumFuelCells} premium + ${regularFuelCells} regular fuel cells (${bot.cargo}/${bot.cargoMax} cargo)`);
    return true;
  }

  const milSize = getItemSize("military_fuel_cell");
  const premSize = getItemSize("premium_fuel_cell");
  const regSize = getItemSize("fuel_cell");

  // Calculate max we can withdraw: use floor division per size (military=3, premium=2, regular=1)
  const maxMilWithdraw = Math.floor(availableSpace / milSize);
  const maxPremWithdraw = Math.floor(availableSpace / premSize);
  const maxRegWithdraw = availableSpace;

  // Try to withdraw military_fuel_cell first (highest priority / density, 3 space each)
  const milToWithdraw = Math.min(maxMilWithdraw, 300); // Cap at reasonable amount
  ctx.log("trade", `Loading ${milToWithdraw} military fuel cells from faction storage for long-range exploration...`);
  let withdrawResp = await bot.exec("storage", { action: 'withdraw', item_id: "military_fuel_cell", quantity: milToWithdraw, target: "faction"});

  // Check for battle after faction_withdraw_items
  if (await checkBattleAfterCommand(ctx, withdrawResp.notifications, "faction_withdraw_items")) {
    ctx.log("combat", "Battle detected during fuel cell withdraw - fleeing!");
    await ctx.sleep(5000);
    return false;
  }

  let loadedCount = 0;
  if (!withdrawResp.error) {
    loadedCount = milToWithdraw;
    const newMil = militaryFuelCells + loadedCount;
    const actualCargoUsed = loadedCount * milSize;
    ctx.log("trade", `Loaded ${loadedCount} military fuel cells from faction storage (${actualCargoUsed} cargo space, ${newMil} military + ${premiumFuelCells} premium + ${regularFuelCells} regular, ${bot.cargo}/${bot.cargoMax} cargo)`);
    return true;
  }

  // If military withdraw failed, try premium_fuel_cell
  ctx.log("warn", `Could not withdraw military fuel cells: ${withdrawResp.error.message} — trying premium fuel cells...`);
  const premToWithdraw = Math.min(maxPremWithdraw, 400);
  withdrawResp = await bot.exec("storage", { action: 'withdraw', item_id: "premium_fuel_cell", quantity: premToWithdraw, target: "faction"});

  // Check for battle after faction_withdraw_items
  if (await checkBattleAfterCommand(ctx, withdrawResp.notifications, "faction_withdraw_items")) {
    ctx.log("combat", "Battle detected during fuel cell withdraw - fleeing!");
    await ctx.sleep(5000);
    return false;
  }

  if (!withdrawResp.error) {
    loadedCount = premToWithdraw;
    const newPrem = premiumFuelCells + loadedCount;
    const actualCargoUsed = loadedCount * premSize;
    ctx.log("trade", `Loaded ${loadedCount} premium fuel cells from faction storage (${actualCargoUsed} cargo space, ${militaryFuelCells} military + ${newPrem} premium + ${regularFuelCells} regular, ${bot.cargo}/${bot.cargoMax} cargo)`);
    return true;
  }

  // If premium withdraw failed, try regular fuel_cell
  ctx.log("warn", `Could not withdraw premium fuel cells: ${withdrawResp.error.message} — trying regular fuel cells...`);
  withdrawResp = await bot.exec("storage", { action: 'withdraw', target: 'faction', item_id: "fuel_cell", quantity: maxRegWithdraw });

  // Check for battle after faction_withdraw_items
  if (await checkBattleAfterCommand(ctx, withdrawResp.notifications, "faction_withdraw_items")) {
    ctx.log("combat", "Battle detected during fuel cell withdraw - fleeing!");
    await ctx.sleep(5000);
    return false;
  }

  if (!withdrawResp.error) {
    loadedCount = maxRegWithdraw;
    const newRegular = regularFuelCells + loadedCount;
    ctx.log("trade", `Loaded ${loadedCount} regular fuel cells from faction storage (${militaryFuelCells} military + ${premiumFuelCells} premium + ${newRegular} regular, ${bot.cargo}/${bot.cargoMax} cargo)`);
    return true;
  }

  // Fuel cells are free at home — do NOT buy from market. If faction storage is
  // empty, the bot should return home to restock rather than spending 10 000+ cr/cell.
  ctx.log("system", `Could not withdraw fuel cells from faction storage (${withdrawResp.error.message}) — not buying from market (free at home)`);
  return false;
}

/**
 * Check fuel cell inventory - returns count of fuel cells in cargo and whether we've ever had fuel cells.
 */
async function checkFuelCellInventory(ctx: RoutineContext): Promise<{
  totalFuelCells: number;
  hasFuelCellsInInventory: boolean;
}> {
  const { bot } = ctx;
  const cargoResp = await bot.exec("get_cargo");

  if (!cargoResp.result || typeof cargoResp.result !== "object") {
    return { totalFuelCells: 0, hasFuelCellsInInventory: false };
  }

  const cResult = cargoResp.result as Record<string, unknown>;
  const cargoItems = (
    Array.isArray(cResult) ? cResult :
    Array.isArray(cResult.items) ? (cResult.items as Array<Record<string, unknown>>) :
    Array.isArray(cResult.cargo) ? (cResult.cargo as Array<Record<string, unknown>>) :
    []
  );

  let totalFuelCells = 0;
  let hasFuelCellsInInventory = false;

  for (const item of cargoItems) {
    const itemId = (item.item_id as string) || "";
    const quantity = (item.quantity as number) || 0;
    if (itemId.toLowerCase().includes("fuel_cell")) {
      totalFuelCells += quantity;
      hasFuelCellsInInventory = true;
    }
  }

  return { totalFuelCells, hasFuelCellsInInventory };
}

/**
 * Return to the configured global home base (Settings → General) to reload fuel
 * cells. Navigates to the home system, docks at the home station, and loads fuel
 * cells to max cargo. No longer hardcodes Sol Central / sol_station.
 */
async function returnToHomeBaseForFuelCells(ctx: RoutineContext, allowWormholes: boolean = false): Promise<boolean> {
  const { bot } = ctx;

  const home = getGlobalHomeBase();
  const homeSystem = home.system || "sol";
  const homeName = home.name || "home base";

  ctx.log("system", `Returning to home base (${homeName}) to reload fuel cells...`);

  // Navigate to the configured home system
  if (bot.system !== homeSystem) {
    await ensureUndocked(ctx);
    const arrived = await navigateToSystem(ctx, homeSystem, { fuelThresholdPct: 10, hullThresholdPct: 30, skipBlacklist: true, homeSystem, homeStation: home.station, allowWormholes });
    if (!arrived) {
      ctx.log("error", `Could not reach ${homeSystem} — aborting fuel cell reload`);
      return false;
    }
  }

  // Dock at the configured home station (or any station in the system as fallback)
  const docked = await ensureDocked(ctx, true, 0, home.station ? { targetStationId: home.station } : undefined);
  if (!docked) {
    ctx.log("error", `Could not dock at home base (${homeName}) — aborting fuel cell reload`);
    return false;
  }

  // Load fuel cells to max cargo
  const settings = getExplorerSettings(bot.username);
  if (settings.loadFuelCellsAtHome) {
    await loadFuelCellsToMax(ctx);
  }

  // Refuel while we're here
  await tryRefuel(ctx);

  // Undock to continue exploration
  await ensureUndocked(ctx);

  ctx.log("system", "Fuel cell reload complete — returning to exploration");
  return true;
}

/**
 * Load cargo hold with fuel cells for long journeys.
 * Withdraws fuel cells from faction storage (FREE) — never buys from market.
 * Prioritizes military_fuel_cell (3 space, 100 fuel) over premium_fuel_cell over regular fuel_cell.
 * Fuel cells are free at home; buying them at 10 000+ cr/cell is wasteful.
 */
async function loadFuelCells(ctx: RoutineContext): Promise<boolean> {
  const { bot, log } = ctx;

  // Find a station with fuel cells
  const { pois } = await getSystemInfo(ctx);
  const station = findStation(pois);

  if (!station) {
    log("error", "No station in current system to load fuel cells");
    return false;
  }

  // Dock at station
  if (!bot.docked) {
    const travelResp = await bot.exec("travel", { target_poi: station.id });

    // Check for battle after travel
    if (await checkBattleAfterCommand(ctx, travelResp.notifications, "travel")) {
      log("combat", "Battle detected during travel - fleeing!");
      await ctx.sleep(5000);
      return false;
    }

    if (travelResp.error) {
      const errMsg = travelResp.error.message.toLowerCase();
      // CRITICAL: Check for battle interrupt error
      if (travelResp.error.code === "battle_interrupt" || errMsg.includes("interrupted by battle") || errMsg.includes("interrupted by combat")) {
        log("combat", `Travel to station interrupted by battle! ${travelResp.error.message} - fleeing!`);
        await fleeFromBattle(ctx);
        return false;
      }
      if (!errMsg.includes("already")) {
        log("error", `Could not reach station: ${travelResp.error.message}`);
        return false;
      }
    }

    const dockResp = await bot.exec("dock");

    // Check for battle after dock
    if (await checkBattleAfterCommand(ctx, dockResp.notifications, "dock")) {
      log("combat", "Battle detected during dock - fleeing!");
      await ctx.sleep(5000);
      return false;
    }

    if (dockResp.error && !dockResp.error.message.includes("already")) {
      log("error", `Could not dock: ${dockResp.error.message}`);
      return false;
    }
    bot.docked = true;
  }

  // Check current cargo and existing fuel cells
  const cargoResp = await bot.exec("get_cargo");

  // Check for battle after get_cargo
  if (await checkBattleAfterCommand(ctx, cargoResp.notifications, "get_cargo")) {
    log("combat", "Battle detected during cargo check - fleeing!");
    await ctx.sleep(5000);
    return false;
  }

  if (!cargoResp.result || typeof cargoResp.result !== "object") {
    log("error", "Could not get cargo status");
    return false;
  }

  const cResult = cargoResp.result as Record<string, unknown>;
  const cargoItems = (
    Array.isArray(cResult) ? cResult :
    Array.isArray(cResult.items) ? cResult.items :
    Array.isArray(cResult.cargo) ? cResult.cargo :
    []
  ) as Array<Record<string, unknown>>;

  let currentCargo = 0;
  let militaryFuelCells = 0;
  let premiumFuelCells = 0;
  let regularFuelCells = 0;
  for (const item of cargoItems) {
    const itemId = (item.item_id as string) || "";
    const quantity = (item.quantity as number) || 0;
    const spacePerItem = getItemSize(itemId);
    currentCargo += quantity * spacePerItem;
    if (itemId === "military_fuel_cell") {
      militaryFuelCells = quantity;
    } else if (itemId === "premium_fuel_cell") {
      premiumFuelCells = quantity;
    } else if (itemId === "fuel_cell") {
      regularFuelCells = quantity;
    }
  }

  const availableSpace = bot.cargoMax - currentCargo;
  if (availableSpace <= 0) {
    log("info", `Cargo hold full — already loaded with ${militaryFuelCells} military + ${premiumFuelCells} premium + ${regularFuelCells} regular fuel cells (${bot.cargo}/${bot.cargoMax} cargo)`);
    return true;
  }

  const milSize = getItemSize("military_fuel_cell");
  const premSize = getItemSize("premium_fuel_cell");

  const maxMilWithdraw = Math.floor(availableSpace / milSize);
  const maxPremWithdraw = Math.floor(availableSpace / premSize);
  const maxRegularWithdraw = availableSpace;

  // Withdraw fuel cells from faction storage (FREE) — never buy from market.
  // Fuel cells cost 10 000+ cr each on the open market; military MFCs are stocked
  // at home for free. Buying the cheapest cells at extreme prices is wasteful
  // when the bot can simply return home to restock.
  for (const cellId of ["military_fuel_cell", "premium_fuel_cell", "fuel_cell"] as const) {
    const maxW = cellId === "military_fuel_cell" ? maxMilWithdraw : cellId === "premium_fuel_cell" ? maxPremWithdraw : maxRegularWithdraw;
    if (maxW <= 0) continue;

    log("trade", `Withdrawing ${maxW} ${cellId} from faction storage for long journey...`);
    const wResp = await bot.exec("storage", {
      action: "withdraw",
      target: "faction",
      item_id: cellId,
      quantity: maxW,
    });

    // Check for battle after storage withdraw
    if (await checkBattleAfterCommand(ctx, wResp.notifications, "storage")) {
      log("combat", "Battle detected during fuel cell withdraw - fleeing!");
      await ctx.sleep(5000);
      return false;
    }

    if (!wResp.error) {
      log("trade", `Withdrew ${maxW} ${cellId} from faction storage — continuing exploration`);
      return true;
    }
  }

  // Could not withdraw any fuel cells from faction storage — do NOT buy from market.
  log("system", "Could not withdraw fuel cells from faction storage — not buying from market (free at home)");
  return false;
}

/**
 * Pick the best next system: prioritize unexplored systems not in map.json.
 * Priority:
 * 1. Systems not in map.json at all (completely unexplored)
 * 2. Systems in map.json but not yet visited this session
 * 3. Among unvisited, prefer systems with fewer POIs (less explored)
 * Skips pirate systems, blacklisted systems, and systems we've fled from.
 * When cloaked and ignoreBlacklistWhenCloaked is enabled, skips blacklist/flee filtering.
 */
function pickNextSystem(ctx: RoutineContext, connections: Connection[], visited: Set<string>, visitedTimes: Map<string, number>, lastSystem: string | null, fledFromSystems: Set<string>, path: string[] = [], isCloaked: boolean = false, ignoreBlacklistWhenCloaked: boolean = false, claimedTargets: Set<string> | null = null, explorerSystemTimeoutMins: number = 60): Connection | null {
  const { bot } = ctx;
  const blacklist = getEffectiveSystemBlacklist(bot);
  const ONE_HOUR_MS = 60 * 60 * 1000;
  const now = Date.now();
  const timeoutMs = explorerSystemTimeoutMins * 60 * 1000;

  // DEBUG: Log blacklist contents and filtering
  if (blacklist.length > 0) {
    ctx.log("debug", `System blacklist contains ${blacklist.length} systems: ${blacklist.join(', ')}`);
  } else {
    ctx.log("debug", "System blacklist is empty");
  }

  // Filter out blacklisted systems, systems we've fled from, and temporarily blacklisted systems
  const nonBlacklistedConns = connections.filter(c => {
    const isBlacklisted = blacklist.some(b => b.toLowerCase() === c.id.toLowerCase());
    const hasFledFrom = fledFromSystems.has(c.id);
    const isTempBlacklisted = isTemporarilyBlacklisted(c.id);

    if (isBlacklisted) {
      ctx.log("debug", `Filtering out blacklisted system: ${c.id}`);
    }
    if (hasFledFrom) {
      ctx.log("debug", `Filtering out fled-from system: ${c.id}`);
    }
    if (isTempBlacklisted) {
      ctx.log("debug", `Filtering out temporarily blacklisted system: ${c.id}`);
    }

    // Skip blacklist/flee filtering if cloaked and ignoreBlacklistWhenCloaked is enabled
    if (isCloaked && ignoreBlacklistWhenCloaked) {
      return true;
    }

    return !isBlacklisted && !hasFledFrom && !isTempBlacklisted;
  });
  
  // Separate connections into pirate and non-pirate
  const nonPirateConns = nonBlacklistedConns.filter(c => !isPirateSystem(c.id));
  const pirateConns = nonBlacklistedConns.filter(c => isPirateSystem(c.id));

  // Work with non-pirate connections first
  let candidates = nonPirateConns.length > 0 ? nonPirateConns : pirateConns;

  // Coordination: avoid systems other active explorers are currently targeting.
  // Falls back to the full candidate set if every candidate is claimed (so we
  // never get stuck), matching findUnknownSystemsWithCoordination behaviour.
  if (claimedTargets && claimedTargets.size > 0) {
    const unclaimed = candidates.filter(c => !claimedTargets.has(c.id.toLowerCase()));
    if (unclaimed.length > 0) {
      ctx.log("exploration", `Coordination: skipping ${candidates.length - unclaimed.length} system(s) targeted by other explorers`);
      candidates = unclaimed;
    } else {
      ctx.log("exploration", `Coordination: all candidate systems are targeted by other explorers — proceeding anyway`);
    }
  }

  // If we're seeing the same 3-system loop, penalize connections that are part of the current path
  if (path && path.length >= 3) {
    // Check last 3 systems for repeating pattern (A->B->C where next choices include A)
    const last = path.slice(-3);
    const loopSet = new Set(last);
    const filtered = candidates.filter(c => !loopSet.has(c.id));
    if (filtered.length > 0) {
      candidates = filtered;
    } else {
      ctx.log("warning", "Loop avoidance: all immediate candidates were part of recent path — allowing them but deprioritizing");
      // keep original candidates but they'll be deprioritized later
    }
  }

  // Avoid systems recently visited by any bot (coordination via persistent history)
  if (timeoutMs > 0) {
    const recentSystems = explorerHistoryStore.getRecentSystemIds(timeoutMs);
    if (recentSystems.length > 0) {
      const notRecent = candidates.filter(c => !recentSystems.includes(c.id.toLowerCase()));
      if (notRecent.length > 0) {
        ctx.log("exploration", `History: skipping ${candidates.length - notRecent.length} system(s) visited within last ${explorerSystemTimeoutMins}m`);
        candidates = notRecent;
      } else {
        ctx.log("exploration", `History: all candidate systems were recently visited — proceeding anyway`);
      }
    }
  }

  // Priority 1: Systems not in map.json at all (completely unexplored)
  const unmapped = candidates.filter(c => !mapStore.getSystem(c.id));

  if (unmapped.length > 0) {
    // If multiple unmapped, prefer non-pirate
    const unmappedNonPirate = unmapped.filter(c => !isPirateSystem(c.id));
    if (unmappedNonPirate.length > 0) {
      return unmappedNonPirate[Math.floor(Math.random() * unmappedNonPirate.length)];
    }
    return unmapped[Math.floor(Math.random() * unmapped.length)];
  }

  // Priority 2: Systems in map.json but not visited (per server flag or session)
  // Apply penalty to systems visited in the last hour to avoid loops
  const unvisited = candidates.filter(c => {
    if (visited.has(c.id)) {
      const lastVisit = visitedTimes.get(c.id);
      if (lastVisit && (now - lastVisit) < ONE_HOUR_MS) {
        return false; // Skip systems visited in the last hour
      }
    }
    // Also check server's visited flag
    const sys = mapStore.getSystem(c.id);
    if (sys?.visited === true) {
      return false;
    }
    return true;
  });
  if (unvisited.length > 0) {
    // Sort by POI count (prefer less explored systems)
    unvisited.sort((a, b) => {
      const aPois = mapStore.getSystem(a.id)?.pois?.length ?? 0;
      const bPois = mapStore.getSystem(b.id)?.pois?.length ?? 0;
      return aPois - bPois;
    });
    return unvisited[0];
  }

  // All connected systems have been visited this session or recently
  // If no valid candidates, fall back to least-recently-visited non-blacklisted connection
  if (nonBlacklistedConns.length > 0) {
    nonBlacklistedConns.sort((a, b) => {
      const aLast = a.id ? explorerHistoryStore.getLastVisitTime(a.id) : null;
      const bLast = b.id ? explorerHistoryStore.getLastVisitTime(b.id) : null;
      if (aLast === null && bLast === null) return 0;
      if (aLast === null) return -1;
      if (bLast === null) return 1;
      return aLast - bLast;
    });
    return nonBlacklistedConns[0];
  }
  
  return null;
}

/**
 * Smart connection picker that avoids dead-ends, pirate traps, blacklisted systems, and systems we've fled from.
 * Used when all connected systems have been visited.
 * Priority:
 * 1. Not the system we just came from
 * 2. Not a blacklisted system
 * 3. Not a system we've fled from
 * 4. Not a pirate system
 * 5. Systems with more connections (not a dead-end)
 * 6. Unexplored systems (not in map.json) over explored ones
 */
function pickSmartConnection(ctx: RoutineContext, connections: Connection[], lastSystem: string | null, visited: Set<string>, visitedTimes: Map<string, number>, fledFromSystems: Set<string>, path: string[] = [], isCloaked: boolean = false, ignoreBlacklistWhenCloaked: boolean = false, explorerSystemTimeoutMins: number = 60): Connection | null {
  const { bot } = ctx;
  const blacklist = getEffectiveSystemBlacklist(bot);
  const ONE_HOUR_MS = 60 * 60 * 1000;
  const now = Date.now();
  const timeoutMs = explorerSystemTimeoutMins * 60 * 1000;

  // DEBUG: Log blacklist contents and filtering
  if (blacklist.length > 0) {
    ctx.log("debug", `Smart connection picker - System blacklist contains ${blacklist.length} systems: ${blacklist.join(', ')}`);
  } else {
    ctx.log("debug", "Smart connection picker - System blacklist is empty");
  }

  // First, filter out the system we came from (if possible)
  let candidates = lastSystem ? connections.filter(c => c.id !== lastSystem) : connections;
  if (candidates.length === 0) candidates = connections;

  // Filter out blacklisted systems, systems we've fled from, and temporarily blacklisted systems
  const nonBlacklisted = candidates.filter(c => {
    const isBlacklisted = blacklist.some(b => b.toLowerCase() === c.id.toLowerCase());
    const hasFledFrom = fledFromSystems.has(c.id);
    const isTempBlacklisted = isTemporarilyBlacklisted(c.id);

    if (isBlacklisted) {
      ctx.log("debug", `Smart connection picker - Filtering out blacklisted system: ${c.id}`);
    }
    if (hasFledFrom) {
      ctx.log("debug", `Smart connection picker - Filtering out fled-from system: ${c.id}`);
    }
    if (isTempBlacklisted) {
      ctx.log("debug", `Smart connection picker - Filtering out temporarily blacklisted system: ${c.id}`);
    }

    // Skip blacklist/flee filtering if cloaked and ignoreBlacklistWhenCloaked is enabled
    if (isCloaked && ignoreBlacklistWhenCloaked) {
      return true;
    }

    return !isBlacklisted && !hasFledFrom && !isTempBlacklisted;
  });

  // CRITICAL: Never use blacklisted systems, even in trapped situations
  if (nonBlacklisted.length === 0) {
    ctx.log("error", `Smart connection picker - ALL connected systems are blacklisted/fled-from/temp-blacklisted! Cannot proceed with exploration.`);
    return null; // Return null to indicate no valid connections
  }

  candidates = nonBlacklisted;

  // Separate into pirate and non-pirate
  const nonPirate = candidates.filter(c => !isPirateSystem(c.id));
  const pirate = candidates.filter(c => isPirateSystem(c.id));

  // Prefer non-pirate systems
  const pool = nonPirate.length > 0 ? nonPirate : pirate;

  // Score each connection by multiple factors
  const scored = pool.map(conn => {
    const sys = mapStore.getSystem(conn.id);
    const connectionCount = sys?.connections?.length ?? 1;
    const isInMap = conn.id ? mapStore.getSystem(conn.id) != null : false;
    const isExploredThisSession = conn.id ? visited.has(conn.id) : false;
    const lastVisit = conn.id ? visitedTimes.get(conn.id) : null;
    const visitedRecently = lastVisit && (now - lastVisit) < ONE_HOUR_MS;
    const isVisitedServer = sys?.visited === true;

    // Higher score = better
    let score = 0;

    // Big bonus for systems not in map.json (completely unexplored)
    if (!isInMap) {
      score += 1000;
    }

    // Bonus for unvisited systems according to server flag
    if (isInMap && !isVisitedServer) {
      score += 500;
    }

    // Reduce selection of systems that are directly in the recent path to avoid 3-system loops
    if (path && path.length >= 3 && path.slice(-3).includes(conn.id)) {
      score -= 900; // large penalty to avoid selecting looped systems
    }

    // Bonus for systems with more connections (hubs, not dead-ends)
    score += connectionCount * 10;

    // Small penalty for already explored this session
    if (isExploredThisSession) {
      score -= 50;
    }

    // Significant penalty for systems visited in the last hour (avoid loops)
    if (visitedRecently) {
      score -= 500;
    }

    // Penalty for systems recently visited by any bot (coordination via persistent history)
    if (timeoutMs > 0) {
      const lastAnyVisit = conn.id ? explorerHistoryStore.getLastVisitTime(conn.id) : null;
      if (lastAnyVisit && (now - lastAnyVisit) < timeoutMs) {
        score -= 500;
      }
    }

    return { conn, score };
  });

  // Sort by score (highest first)
  scored.sort((a, b) => b.score - a.score);

  // Pick from top scored — break ties by least-recently-visited first
  // so we cycle through the full cluster instead of looping on the same system.
  const topScore = scored[0].score;
  const topCandidates = scored.filter(s => s.score === topScore);
  if (topCandidates.length > 1) {
    topCandidates.sort((a, b) => {
      const aLast = a.conn.id ? explorerHistoryStore.getLastVisitTime(a.conn.id) : null;
      const bLast = b.conn.id ? explorerHistoryStore.getLastVisitTime(b.conn.id) : null;
      if (aLast === null && bLast === null) return 0;
      if (aLast === null) return -1;
      if (bLast === null) return 1;
      return aLast - bLast;
    });
  }
  const chosen = topCandidates[0];

  const connInfo = scored.map(s => `${s.conn.name || s.conn.id}: ${s.score}`).join(", ");
  ctx.log("info", `Connection scores: ${connInfo} — picking ${chosen.conn.name || chosen.conn.id}`);

  return chosen.conn;
}

// ── Pirate Stronghold Proximity Detection ────────────────────

/**
 * Check if the current system is within N jumps of a pirate stronghold.
 * Returns information about the nearest stronghold and distance.
 */
async function checkPirateStrongholdProximity(
  ctx: RoutineContext,
  currentSystem: string,
  maxJumps: number,
): Promise<{
  nearStronghold: boolean;
  jumpsToStronghold: number;
  nearestStronghold: string;
}> {
  const { PIRATE_SYSTEMS } = await import("./common.js");
  
  // BFS from current system to find nearest pirate stronghold
  const visited = new Set<string>();
  const queue: Array<{ systemId: string; distance: number }> = [
    { systemId: currentSystem, distance: 0 }
  ];
  visited.add(currentSystem);

  while (queue.length > 0) {
    const { systemId, distance } = queue.shift()!;
    
    // Check if this is a pirate system
    if (PIRATE_SYSTEMS.some(ps => systemId.toLowerCase() === ps || systemId.toLowerCase().includes(ps))) {
      return {
        nearStronghold: true,
        jumpsToStronghold: distance,
        nearestStronghold: systemId,
      };
    }
    
    // Stop if we've gone too far
    if (distance >= maxJumps) continue;

    // Get system from map store
    const sys = mapStore.getSystem(systemId);
    if (!sys) continue;

    // Add connections to queue
    for (const conn of sys.connections) {
      const connId = conn.system_id;
      if (!connId) continue;
      if (visited.has(connId)) continue;
      
      visited.add(connId);
      queue.push({ systemId: connId, distance: distance + 1 });
    }
  }

  return {
    nearStronghold: false,
    jumpsToStronghold: maxJumps + 1,
    nearestStronghold: "",
  };
}

/**
 * Record pirate sighting in map data with pirate names.
 */
async function recordPirateSighting(
  ctx: RoutineContext,
  systemId: string,
  pirates: Array<{ name?: string; tier?: string; isBoss?: boolean }>,
): Promise<void> {
  const { mapStore } = await import("../mapstore.js");
  
  for (const pirate of pirates) {
    const pirateName = pirate.name || "Unknown Pirate";
    ctx.log("combat", `📍 Recording pirate sighting: ${pirateName} in ${systemId}`);
    
    // Update map store with pirate sighting
    mapStore.recordPirate(systemId, {
      name: pirateName,
    });
  }
}

/** Temporary pirate blacklist with expiration (in-memory) */
const temporaryPirateBlacklist = new Map<string, number>(); // systemId -> expiresAt timestamp

/**
 * Add a system to the temporary pirate blacklist.
 * @param systemId System to blacklist
 * @param durationMinutes How long to blacklist (default: 30 minutes)
 */
function addTemporaryPirateBlacklist(systemId: string, durationMinutes: number = 30): void {
  const expiresAt = Date.now() + durationMinutes * 60 * 1000;
  temporaryPirateBlacklist.set(systemId, expiresAt);
  console.log(`[BLACKLIST] Added ${systemId} to temporary pirate blacklist for ${durationMinutes} minutes`);
}

/**
 * Check if a system is temporarily blacklisted due to recent pirate activity.
 */
function isTemporarilyBlacklisted(systemId: string): boolean {
  const expiresAt = temporaryPirateBlacklist.get(systemId);
  if (!expiresAt) return false;
  
  // Remove expired entries
  if (Date.now() > expiresAt) {
    temporaryPirateBlacklist.delete(systemId);
    return false;
  }
  
  return true;
}

/**
 * Clean up expired temporary blacklists (call periodically).
 */
function cleanupTemporaryBlacklist(): void {
  const now = Date.now();
  for (const [systemId, expiresAt] of temporaryPirateBlacklist.entries()) {
    if (now > expiresAt) {
      temporaryPirateBlacklist.delete(systemId);
    }
  }
}

// ── Explorer Coordination ────────────────────────────────────────

/** Exploration target announced by other explorers via bot chat. */
interface ExplorationTarget {
  botName: string;
  targetSystemId: string;
  timestamp: number;
  expiresAt: number;
}

/** In-memory store of other explorers' current targets. */
const explorationTargets = new Map<string, ExplorationTarget>();
/** How long an announced target stays claimed. Long enough to cover a
 *  multi-jump route; once the bot arrives, its live position takes over. */
const EXPLORATION_TARGET_TTL_MS = 15 * 60 * 1000;

/** Live position of an explorer, refreshed every loop iteration and POI visit. */
interface ExplorerLivePosition {
  botName: string;
  systemId: string;
  poiId: string | null;
  timestamp: number;
}

/** In-memory registry of where every explorer currently is (same process). */
const explorerLivePositions = new Map<string, ExplorerLivePosition>();

/** How long a position heartbeat stays valid. Covers long system dwells
 *  (POI tours, dock/refuel/repair) since heartbeats refresh continuously. */
const EXPLORER_POSITION_TTL_MS = 20 * 60 * 1000;

/** Record this explorer's live position (heartbeat). */
export function updateExplorerPosition(botName: string, systemId: string, poiId?: string | null): void {
  if (!botName || !systemId) return;
  explorerLivePositions.set(botName.toLowerCase(), {
    botName,
    systemId,
    poiId: poiId ?? null,
    timestamp: Date.now(),
  });
}

/** Forget this explorer's live position (routine ended). */
export function clearExplorerPosition(botName: string): void {
  explorerLivePositions.delete(botName.toLowerCase());
}

/** Live positions of OTHER explorers, dropping stale heartbeats. */
export function getLiveExplorerPositions(excludeBot: string): Array<ExplorerLivePosition> {
  const now = Date.now();
  const self = excludeBot.toLowerCase();
  const live: Array<ExplorerLivePosition> = [];
  for (const [key, pos] of explorerLivePositions.entries()) {
    if (key === self) continue;
    if (now - pos.timestamp > EXPLORER_POSITION_TTL_MS) {
      explorerLivePositions.delete(key);
      continue;
    }
    live.push(pos);
  }
  return live;
}

/**
 * Systems currently occupied by OTHER explorers — a hard block on targeting.
 * If another explorer is sitting in a system, we go somewhere else.
 */
export function getOccupiedExplorerSystems(excludeBot: string): Set<string> {
  const occupied = new Set<string>();
  for (const pos of getLiveExplorerPositions(excludeBot)) {
    occupied.add(pos.systemId.toLowerCase());
  }
  return occupied;
}

/**
 * Announce our current target system to other explorers via bot chat.
 */
function announceExplorationTarget(ctx: RoutineContext, targetSystemId: string): void {
  const { sendBotChat, getAllBotNames } = ctx;
  if (!sendBotChat || !getAllBotNames) return;

  const allBots = getAllBotNames();
  const otherBots = allBots.filter(name => name !== ctx.bot.username);
  
  if (otherBots.length === 0) return;

  sendBotChat(
    JSON.stringify({
      type: "exploration_target",
      targetSystemId,
      botName: ctx.bot.username,
    }),
    "coordination",
    otherBots,
    { timestamp: Date.now() }
  );
}

/**
 * Process an incoming exploration target announcement from another bot.
 */
export function processExplorationTarget(message: BotChatMessage): void {
  try {
    const data = JSON.parse(message.content);
    if (data.type !== "exploration_target") return;
    
    const target: ExplorationTarget = {
      botName: data.botName,
      targetSystemId: data.targetSystemId,
      timestamp: message.timestamp,
      expiresAt: message.timestamp + EXPLORATION_TARGET_TTL_MS,
    };
    
    explorationTargets.set(data.botName, target);
  } catch {
    // Invalid JSON, ignore
  }
}

/** Claimed targets as systemId(lowercase) -> expiry timestamp (fresh only). */
export function getClaimedTargetMap(): Map<string, number> {
  const now = Date.now();
  const claimed = new Map<string, number>();

  for (const [botName, target] of explorationTargets.entries()) {
    if (now < target.expiresAt) {
      claimed.set(target.targetSystemId.toLowerCase(), target.expiresAt);
    } else {
      explorationTargets.delete(botName);
    }
  }

  return claimed;
}

/**
 * Clean up expired exploration targets.
 */
function cleanupExplorationTargets(): void {
  const now = Date.now();
  for (const [botName, target] of explorationTargets.entries()) {
    if (now >= target.expiresAt) {
      explorationTargets.delete(botName);
    }
  }
}

/**
 * Find unknown systems to explore, avoiding systems occupied by other
 * explorers and targets they have claimed. Returns systems sorted by
 * priority then distance (nearest first).
 */
function findUnknownSystemsWithCoordination(
  ctx: RoutineContext,
  currentSystem: string,
  blacklist: string[],
  fledFromSystems: Set<string>,
  ignoreBlacklistWhenCloaked: boolean = false,
  isCloaked: boolean = false,
): Array<{
  id: string;
  name: string;
  distance: number;
  route: string[];
  priority: "unknown" | "stale";
  oldestPoiUpdate: string | null;
}> {
  cleanupExplorationTargets();

  const unknowns = findUnknownSystems(ctx, currentSystem, blacklist, fledFromSystems, ignoreBlacklistWhenCloaked, isCloaked);

  const pick = pickCoordinatedSystemTarget(unknowns, {
    occupied: getOccupiedExplorerSystems(ctx.bot.username),
    claimed: getClaimedTargetMap(),
    blacklist,
    excludeBot: ctx.bot.username,
    keyOf: u => u.id,
    log: msg => ctx.log("exploration", msg),
  });

  return pick.target ? [pick.target] : [];
}

/**
 * Pick the candidate farthest (in jumps) from every other live explorer.
 * Used to re-roll away when every candidate is claimed: instead of
 * tailgating the nearest claim, go start a new region somewhere else.
 */
export function pickMostIsolatedCandidate<T>(
  candidates: T[],
  excludeBot: string,
  blacklist: string[],
  keyOf: (c: T) => string,
): T {
  const others = getLiveExplorerPositions(excludeBot);
  if (others.length === 0 || candidates.length === 0) return candidates[0];

  // One BFS per other explorer gives jump-distance from their position.
  const distMaps = others.map(o =>
    calculateLocalDistances(o.systemId, blacklist, new Set<string>(), false, false)
  );

  let best = candidates[0];
  let bestScore = -1;
  for (const candidate of candidates) {
    const id = keyOf(candidate);
    let minDist = Infinity;
    for (const distMap of distMaps) {
      const info = distMap.get(id) ?? distMap.get(id.toLowerCase());
      if (!info) continue; // unreachable from that explorer
      if (info.distance < minDist) minDist = info.distance;
    }
    // Unreachable from every other explorer = perfectly isolated.
    const score = minDist === Infinity ? Number.MAX_SAFE_INTEGER : minDist;
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best;
}

/** Mutable counter shared across loop iterations to track consecutive
 *  fully-blocked picks (every candidate occupied by another explorer). */
export interface ExplorerWaitState {
  blockedCount: number;
}

/** Result of a coordinated target pick. */
interface CoordinatedTargetPick<T> {
  /** Picked target, or null when there is nothing to pick right now. */
  target: T | null;
  /** True when the caller should sleep and retry on the next loop iteration. */
  shouldWait: boolean;
}

/**
 * The single anti-lockstep target-selection policy, shared by every explorer
 * routine so they can never drift apart:
 *
 *  1. Skip systems other explorers currently occupy (hard block).
 *  2. Skip systems other explorers have claimed as targets (soft block).
 *  3. When everything nearby is claimed, re-roll to the most isolated
 *     candidate instead of tailgating the nearest claim.
 *  4. When everything nearby is occupied, wait up to `maxWaitAttempts`
 *     loop iterations, then re-roll anyway so we never deadlock.
 *
 * All decisions are logged through `log` in one consistent format.
 */
export function pickCoordinatedSystemTarget<T>(
  candidates: T[],
  opts: {
    /** Lowercased system ids other explorers currently sit in. */
    occupied: Set<string>;
    /** Claimed targets as systemId(lowercase) -> expiry, or null when
     *  coordination is disabled. */
    claimed: Map<string, number> | null;
    blacklist: string[];
    excludeBot: string;
    keyOf: (c: T) => string;
    /** Persistent wait counter; omit for routines that never wait. */
    waitState?: ExplorerWaitState;
    /** How many fully-blocked picks to tolerate before forcing a re-roll. */
    maxWaitAttempts?: number;
    log?: (msg: string) => void;
  },
): CoordinatedTargetPick<T> {
  const { occupied, claimed, blacklist, excludeBot, keyOf, waitState, log } = opts;
  const maxWaitAttempts = opts.maxWaitAttempts ?? 3;

  if (candidates.length === 0) return { target: null, shouldWait: false };

  const free = candidates.filter(c => !occupied.has(keyOf(c).toLowerCase()));
  const skippedOccupied = candidates.length - free.length;
  const unclaimed = free.filter(c => !claimed || !claimed.has(keyOf(c).toLowerCase()));
  const skippedClaimed = free.length - unclaimed.length;

  if (skippedOccupied > 0 || skippedClaimed > 0) {
    log?.(`Coordination: avoiding ${skippedOccupied} occupied and ${skippedClaimed} claimed system(s) — ${unclaimed.length} free candidate(s) remain`);
  }

  if (unclaimed.length > 0) {
    if (waitState) waitState.blockedCount = 0;
    return { target: unclaimed[0], shouldWait: false };
  }

  if (free.length > 0) {
    // Everything nearby is claimed — pick a NEW target far from the other
    // explorers instead of following them around.
    if (waitState) waitState.blockedCount = 0;
    log?.(`All ${free.length} candidate system(s) are claimed by other explorers — re-rolling to an isolated region`);
    return { target: pickMostIsolatedCandidate(free, excludeBot, blacklist, keyOf), shouldWait: false };
  }

  // Every reachable candidate is currently occupied by another explorer.
  if (waitState) {
    waitState.blockedCount++;
    if (waitState.blockedCount <= maxWaitAttempts) {
      log?.(`All ${candidates.length} candidate system(s) are occupied by other explorers — waiting before re-evaluating`);
      return { target: null, shouldWait: true };
    }
    log?.(`Still fully blocked after ${waitState.blockedCount} attempts — re-rolling to the most isolated system anyway`);
  } else {
    log?.(`All ${candidates.length} candidate system(s) are occupied by other explorers — re-rolling to an isolated region`);
  }
  return { target: pickMostIsolatedCandidate(candidates, excludeBot, blacklist, keyOf), shouldWait: false };
}
