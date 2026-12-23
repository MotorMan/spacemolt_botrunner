import type { Routine, RoutineContext, Bot } from "../bot.js";
import type { BotChatMessage } from "../bot_chat_channel.js";
import { extractLibResult } from "../commandBridge.js";
import { mapStore, isDepletionExpired } from "../mapstore.js";
import { getBotChatChannel } from "../botmanager.js";
import { getEffectiveSystemBlacklist } from "../web/server.js";
import { isTempBlacklisted } from "../tempBlacklist.js";
import { isCombatFleetBlacklisted, getCombatFleetBlacklist } from "../combatFleetBlacklist.js";
import { fleetStatus, hasCombatDroneMember } from "./fleet.js";
import { onCoordinationUpdate } from "../client_sync_hooks.js";
import { safeWriteFileSync } from "../diskSpaceGuard.js";
import {
  registerMinerTarget as registerCoordinationTarget,
  unregisterMinerTarget as unregisterCoordinationTarget,
  getMinerCountForSystem,
  isSystemOvercrowded,
} from "./minerCoordination.js";
import {
  isOreBeltPoi,
  isGasCloudPoi,
  isIceFieldPoi,
  isStationPoi,
  findStation,
  parseOreFromMineResult,
  parseOreFromCargoDelta,
  collectFromStorage,
  ensureDocked,
  ensureUndocked,
  tryRefuel,
  repairShip,
  ensureFueled,
  navigateToSystem,
  refuelAtStation,
  factionDonateProfit,
  readSettings,
  scavengeWrecks,
  detectAndRecoverFromDeath,
  getSystemInfo,
  getFuelCellFuelValue,
  isFuelCellItem,
  getCargoFuelCells,
  estimateRouteFuel,
  waitForTransitCompletion,
} from "./common.js";
import {
  getRadioactiveCapability,
  getRadioactiveCapabilityCached,
  hasRadioactiveEquipmentCached,
  hasFullRadioactiveCapabilityCached,
  logRadioactiveCapability,
  isRadioactiveOre,
  RADIOACTIVE_ORES,
} from "./miner_radioactive.js";
import {
  ensureAmmoLoaded,
  getWeaponModules,
} from "./battle.js";
import { catalogStore } from "../catalogstore.js";
import { getItemSize } from "./common.js";
import {
  getActiveMiningSession,
  startMiningSession,
  updateMiningSession,
  completeMiningSession,
  failMiningSession,
  createMiningSession,
  type MiningSession,
} from "./minerActivity.js";
import {
  type BattleState,
  handleBattleNotifications,
  getBattleStatus,
  fleeFromBattle,
  shouldEngagePlayersInCombat,
  engageInBattle,
} from "./common.js";
import {
  readFlockSettings,
  readFlockState,
  registerFlockMember,
  unregisterFlockMember,
  broadcastFlockHeartbeat,
  announceFlockTarget,
  updateFlockPhase,
  clearFlockState,
  type FlockState,
} from "./flock.js";
import {
  buildFrontierTravelConfig,
  travelToSystemSmart,
  type FrontierNavOpts,
  type FrontierTravelConfig,
} from "./frontierTravel.js";
import { topUpShields, useRepairKits } from "./common.js";

// ── Cloaking module detection and enablement ────────────────────────────────

/**
 * Check if the ship has a cloaking module installed.
 * Cloaking modules have "cloak" in their name, id, or special fields.
 * Returns true if a cloaking module is detected.
 */
async function hasCloakingModule(ctx: RoutineContext, cachedModules?: unknown[]): Promise<boolean> {
  const { bot } = ctx;
  let modules: unknown[];

  if (cachedModules && cachedModules.length > 0) {
    modules = cachedModules;
  } else {
    const shipResp = await bot.commands.spacemolt.get_ship();
    const shipData = shipResp.structuredContent as Record<string, unknown> | undefined;
    if (!shipData) return false;
    modules = Array.isArray(shipData.modules) ? shipData.modules : [];
  }

  for (const mod of modules) {
    const modObj = typeof mod === "object" && mod !== null ? mod as Record<string, unknown> : null;
    const modId = ((modObj?.id as string) || (modObj?.type_id as string) || "").toLowerCase();
    const modName = ((modObj?.name as string) || "").toLowerCase();
    const modSpecial = ((modObj?.special as string) || "").toLowerCase();

    const checkStr = `${modId} ${modName} ${modSpecial}`;
    if (checkStr.includes("cloak") || checkStr.includes("lensing_veil")) {
      return true;
    }
  }
  return false;
}

/**
 * Enable cloaking on the bot if not already cloaked.
 * This is a one-time command - once enabled, it stays on until fuel runs out.
 * Returns true if cloaking was enabled (or already was), false if no cloak module.
 */
async function enableCloakingIfPossible(ctx: RoutineContext, cachedModules?: unknown[]): Promise<boolean> {
  const { bot } = ctx;

  if (bot.isCloaked) {
    const hasCloak = await hasCloakingModule(ctx, cachedModules);
    if (!hasCloak) {
      ctx.log("warn", "Bot reports as cloaked but has no cloaking module — clearing stale cloak state");
      bot.isCloaked = false;
      return false;
    }
    ctx.log("mining", "Bot is already cloaked - no action needed");
    return true;
  }

  const hasCloak = await hasCloakingModule(ctx, cachedModules);
  if (!hasCloak) {
    ctx.log("mining", "No cloaking module detected - cannot enable cloak");
    return false;
  }

  // Enable cloaking
  ctx.log("mining", "Enabling cloaking module...");
  try {
    await bot.commands.spacemolt.cloak({ enable: true });
  } catch (e) {
    ctx.log("error", `Failed to enable cloak: ${e}`);
    return false;
  }

  ctx.log("mining", "Cloaking enabled successfully");
  return true;
}

/**
 * Get the system blacklist to use for mining navigation.
 * When the bot is cloaked and cloakIgnoreBlacklist is enabled, returns an empty array
 * to allow mining in pirate/hot zones that would otherwise be blacklisted.
 * For non-explorers, also includes the frontier system blacklist.
 *
 * A Pathfinder Drive is a deliberate, user-installed module that lets the miner
 * cross into the Frontier, so when it is fitted the frontier systems are removed
 * from the blacklist — mirroring how a cloaking module bypasses the pirate
 * blacklist. Without a drive the frontier stays blacklisted (the ship could not
 * get back out if a wormhole closed behind it).
 */
function getMiningBlacklist(bot: { routineName: string | null; username?: string }, settings: Awaited<ReturnType<typeof getMinerSettings>>, isCloaked: boolean, hasPathfinderDrive: boolean = false, hasCombatEscort: boolean = false): string[] {
  let baseBlacklist = getEffectiveSystemBlacklist(bot);
  // A Combat Drone escort unlocks the permanent combat-fleet-only systems.
  // Without an escort those systems stay blacklisted (perm-ban).
  if (hasCombatEscort && baseBlacklist.length > 0) {
    const combatFleet = new Set(getCombatFleetBlacklist().map((s) => s.toLowerCase()));
    if (combatFleet.size > 0) {
      baseBlacklist = baseBlacklist.filter((id) => !combatFleet.has(id.toLowerCase()));
    }
  }
  if (isCloaked && settings.cloakIgnoreBlacklist) {
    // Logging is done by the caller since ctx is not available here
    return [];
  }
  if (hasPathfinderDrive) {
    // Pathfinder Drive unlocks the Frontier (the module exists to go there).
    return baseBlacklist.filter((id) => !mapStore.isFrontierSystem(id));
  }
  if (settings.enableFactionGateFrontier) {
    // Faction jump gates are permanent two-way routes, so Frontier systems
    // reachable by one are safe without a Pathfinder Drive. Keep wormhole-only
    // Frontier systems blacklisted (those can still strand the ship).
    return baseBlacklist.filter((id) => !mapStore.isFrontierSystemJumpGateReachable(id));
  }
  return baseBlacklist;
}

/**
 * Route from `botSystem` to `systemId` for mining target selection.
 *
 * Normal targets use the real jump-gate route. When a Pathfinder Drive is
 * fitted, Frontier systems are reachable by a pathfinder crossing even though
 * `findRoute` returns null (there is no wormhole/gate path), so a synthetic
 * `[botSystem, systemId]` route is returned. Callers that only need
 * reachability / a jump count then treat the Frontier as one hop away.
 */
function findMiningRoute(
  botSystem: string,
  systemId: string,
  blacklist: string[],
  allowFrontier: boolean,
): string[] | null {
  const route = mapStore.findRoute(botSystem, systemId, blacklist);
  if (route) return route;
  if (allowFrontier && mapStore.isFrontierSystem(systemId)) {
    return [botSystem, systemId];
  }
  return null;
}

/**
 * Continuous shield/hull safety for hazardous POIs (very common in the
 * Frontier, where hazard POIs damage the ship while it is stationed inside).
 *
 * Every harvest iteration this keeps shields topped up with shield charges and
 * patches the hull with repair kits in the field. It returns the current
 * hull/shield percentages and whether the hull has fallen to the critical
 * threshold (the miner's configured hull-flee / repair percent) at which the
 * caller must leave the hazard and head home.
 */
async function monitorHazardSafety(
  ctx: RoutineContext,
  criticalHullPct: number,
): Promise<{ hullPct: number; shieldsPct: number; critical: boolean }> {
  const { bot } = ctx;
  await bot.refreshShip();
  const shieldsPct = bot.maxShield > 0 ? Math.round((bot.shield / bot.maxShield) * 100) : 100;
  const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;

  // Keep shields topped up before they collapse. Skip ships whose entire shield
  // pool is smaller than a single charge (100): a charge would be burned to fill
  // a pool the hazard strips again immediately, and these weak ships must rely on
  // the hull threshold and leave the hazard instead of wasting charges.
  if (shieldsPct < 80 && bot.maxShield >= 100) {
    const ok = await topUpShields(ctx, 0.8);
    if (ok) {
      ctx.log("combat", `Hazard damage: shields at ${shieldsPct}% — used a shield charge to top up`);
    }
  }

  // Patch the hull with repair kits while in the field (never while docked —
  // the station repairs for free). useRepairKits no-ops for small deficits.
  if (hullPct < 95 && !bot.docked) {
    const patched = await useRepairKits(ctx);
    if (patched) {
      ctx.log("combat", `Hazard damage: hull at ${hullPct}% — used a repair kit`);
    }
  }

  return { hullPct, shieldsPct, critical: hullPct <= criticalHullPct };
}

/**
 * Estimate whether the cargo fuel-cell reserve is adequate for a round trip
 * to `targetSystemId` and back home. Returns a human-readable reason.
 */
async function checkFuelCellAdequacy(
  ctx: RoutineContext,
  targetSystemId: string,
  homeSystem: string,
  bot: Bot,
): Promise<{ adequate: boolean; reason: string }> {
  const { fuel: currentFuel, cells, summary } = getCargoFuelCells(bot);
  const settings = await getMinerSettings(bot.username);
  const returnHomeThreshold = settings.returnHomeOnFuelCellsRemaining ?? 2;
  const minimumFuelCells = settings.minimumFuelCells ?? 20;

  // Both thresholds at 0 disables the cargo fuel-cell reserve entirely: the
  // ship runs on tank fuel (refuelling at stations via ensureFueled/travel)
  // and carries no cells. This is for efficient ships that make many jumps
  // per tank and have no faction storage to draw cells from. Without this
  // opt-out the checks below would fail forever on `cells <= 0` and the
  // miner would loop home without ever departing.
  if (minimumFuelCells <= 0 && returnHomeThreshold <= 0) {
    return { adequate: true, reason: "fuel-cell reserve disabled (Minimum Fuel Cells = 0, Return Home threshold = 0) — relying on tank fuel" };
  }

  if (cells <= 0) {
    return { adequate: false, reason: `no fuel cells in cargo (${summary})` };
  }

  if (returnHomeThreshold > 0 && cells <= returnHomeThreshold) {
    return { adequate: false, reason: `only ${cells} fuel cell(s) in cargo (return-home threshold: ${returnHomeThreshold})` };
  }

  // Try to get route fuel estimates for both legs.
  let estimatedTripFuel = 0;
  const toTarget = await estimateRouteFuel(ctx, targetSystemId);
  const toHome = await estimateRouteFuel(ctx, homeSystem);
  if (toTarget) estimatedTripFuel += toTarget.estimatedFuel;
  if (toHome) estimatedTripFuel += toHome.estimatedFuel;

  if (estimatedTripFuel <= 0) {
    return { adequate: true, reason: `cannot estimate route fuel, but ${cells} fuel cell(s) in cargo` };
  }

  const bufferedNeed = estimatedTripFuel * 1.2;
  if (currentFuel < bufferedNeed) {
    return {
      adequate: false,
      reason: `round-trip fuel estimate ~${Math.round(bufferedNeed)}, cargo cells provide ${currentFuel} fuel`,
    };
  }

  return { adequate: true, reason: `${currentFuel} fuel in ${cells} cells covers ~${Math.round(bufferedNeed)} needed` };
}

/**
 * List of ores that require deep core equipment (survey scanner + extractor) to mine.
 * These are typically found in hidden POIs with extreme high density.
 */
const DEEP_CORE_ORES = new Set([
  "void_essence",
  "fury_crystal",
  "legacy_ore",
  "prismatic_nebulite",
  "exotic_matter",
  "dark_matter_residue",
  "adamantite_ore",
  "nebulium",
]);

/**
 * Hidden POIs that partial deep core miners (extractor only) can access.
 * These POIs are reachable via specific routes without needing survey scanner discovery.
 */
export const ALLOWED_HIDDEN_POIS_FOR_PARTIAL_MINERS = new Set([
  "adamantite_core", // In Embervale - reachable via standard route
]);

/**
 * Check if a resource ID requires deep core equipment to mine.
 */
export function isDeepCoreOre(resourceId: string): boolean {
  return DEEP_CORE_ORES.has(resourceId);
}

/**
 * Radioactive ores that require deep core equipment (currently polonium).
 * Basic radioactive miners may mine uranium, thorium and radium in ordinary
 * or hidden POIs; only polonium needs a deep core extractor.
 */
function isDeepCoreRadioactiveOre(resourceId: string): boolean {
  const lower = resourceId.toLowerCase();
  return lower === "polonium_ore" || lower === "polonium";
}

/**
 * Frontier systems (appended after the original 506) are only reachable via
 * temporary wormholes that can expire and strand a ship. Radioactive miners
 * must not target them. This check is intentionally limited to radioactive
 * mining so regular miners keep their existing behavior.
 */
function isForbiddenRadioactiveSystem(systemId: string, allowFrontier: boolean = false, allowFactionGateFrontier: boolean = false): boolean {
  // A Pathfinder Drive lets a radioactive miner reach the Frontier and jump
  // back out, so the wormhole-stranding ban is lifted when it is fitted.
  if (allowFrontier) return false;
  // A faction jump gate is a permanent two-way route: the miner can always jump
  // back out, so jump-gate-connected Frontier systems are safe when enabled.
  if (allowFactionGateFrontier && mapStore.isFrontierSystemJumpGateReachable(systemId)) return false;
  return mapStore.isFrontierSystem(systemId);
}

/**
 * Deep core deposits no longer obey standard power limits.
 * Returns true when the standard mining power / supported_power checks
 * should be skipped for the given ore.
 */
function shouldEnforceStandardMiningLimits(oreId: string, hasModulatedLaser: boolean | undefined): boolean {
  return !hasModulatedLaser && !isDeepCoreOre(oreId);
}

/**
 * Check if the ship has a deep core survey scanner equipped.
 * This is required to detect hidden POIs and deep core ores.
 */
/** Broadcast a help request on the local bot chat channel when the miner is attacked. */
function broadcastMinerHelpRequest(ctx: RoutineContext): void {
  const { bot } = ctx;
  if (!bot.system || !bot.poi) return;
  try {
    const channel = getBotChatChannel();
    channel.send({
      sender: bot.username,
      recipients: [],
      channel: "coordination",
      content: `[HELP REQUEST] ${bot.username} under attack | ${bot.system}/${bot.poi}`,
      metadata: {
        type: "help_request",
        system: bot.system,
        poi: bot.poi,
        timestamp: Date.now(),
      },
    });
    ctx.log("combat", `Broadcast help request for ${bot.system}/${bot.poi}`);
  } catch (e) {
    // non-fatal
  }
}

export async function hasDeepCoreSurveyScanner(ctx: RoutineContext): Promise<boolean> {
  const { bot } = ctx;
  const shipResp = await bot.commands.spacemolt.get_ship();
  const shipData = shipResp.structuredContent as Record<string, unknown> | undefined;
  if (!shipData) return false;

  const modules = Array.isArray(shipData.modules) ? shipData.modules : [];

  for (const mod of modules) {
    const modObj = typeof mod === "object" && mod !== null ? mod as Record<string, unknown> : null;
    const modId = (modObj?.id as string) || (modObj?.type_id as string) || "";
    const modName = (modObj?.name as string) || "";
    const modSpecial = (modObj?.special as string) || "";

    const checkStr = `${modId} ${modName} ${modSpecial}`.toLowerCase();
    if (checkStr.includes("deep_core_survey_scanner") ||
        checkStr.includes("deep core survey scanner") ||
        modSpecial.includes("deep_core_detection")) {
      return true;
    }
  }
  return false;
}

/**
 * Check if the ship has a deep core extractor equipped.
 * This is required to mine deep core ores from hidden POIs.
 */
export async function hasDeepCoreExtractor(ctx: RoutineContext): Promise<boolean> {
  const { bot } = ctx;
  const shipResp = await bot.commands.spacemolt.get_ship();
  const shipData = shipResp.structuredContent as Record<string, unknown> | undefined;
  if (!shipData) return false;

  const modules = Array.isArray(shipData.modules) ? shipData.modules : [];

  for (const mod of modules) {
    const modObj = typeof mod === "object" && mod !== null ? mod as Record<string, unknown> : null;
    const modId = (modObj?.id as string) || (modObj?.type_id as string) || "";
    const modName = (modObj?.name as string) || "";
    const modSpecial = (modObj?.special as string) || "";

    const checkStr = `${modId} ${modName} ${modSpecial}`.toLowerCase();
    if (checkStr.includes("deep_core_extractor_mki") ||
        checkStr.includes("deep_core_extractor_mkii") ||
        checkStr.includes("deep_core_extractor_ii") ||
        checkStr.includes("deep_core_extractor") ||
        checkStr.includes("deep core extractor") ||
        modSpecial.includes("rare_ore_access") || modSpecial.includes("deep_core_access")) {
      return true;
    }
  }
  return false;
}

export async function hasModulatedMiningLaser(ctx: RoutineContext, cachedModules?: unknown[]): Promise<boolean> {
  const { bot } = ctx;
  let modules: unknown[];

  if (cachedModules && cachedModules.length > 0) {
    modules = cachedModules;
  } else {
    const shipResp = await bot.commands.spacemolt.get_ship();
    const shipData = shipResp.structuredContent as Record<string, unknown> | undefined;
    if (!shipData) return false;
    modules = Array.isArray(shipData.modules) ? shipData.modules : [];
  }

  for (const mod of modules) {
    const modObj = typeof mod === "object" && mod !== null ? mod as Record<string, unknown> : null;
    const modId = (modObj?.id as string) || (modObj?.type_id as string) || "";
    const modName = (modObj?.name as string) || "";

    const checkStr = `${modId} ${modName}`.toLowerCase();
    if (checkStr.includes("modulated_mining_laser") || checkStr.includes("modulated mining laser")) {
      return true;
    }
  }
  return false;
}

/**
 * Check if the ship has full deep core mining capability (both scanner and extractor).
 * Returns an object with detailed capability info.
 * During field_test mission, only extractor is required.
 * Miners with only extractor can mine deep core ores in visible POIs.
 */
export async function getDeepCoreCapability(ctx: RoutineContext, fieldTestActive: boolean = false): Promise<{
  hasScanner: boolean;
  hasExtractor: boolean;
  canMineHidden: boolean;
  canMineVisibleDeepCore: boolean;
}> {
  const hasScanner = await hasDeepCoreSurveyScanner(ctx);
  const hasExtractor = await hasDeepCoreExtractor(ctx);

  // Can mine hidden POIs: requires scanner + extractor (or extractor only during field_test)
  const canMineHidden = fieldTestActive ? hasExtractor : (hasScanner && hasExtractor);

  // Can mine deep core ores in visible POIs: requires extractor (even without scanner)
  const canMineVisibleDeepCore = hasExtractor;

  return {
    hasScanner,
    hasExtractor,
    canMineHidden,
    canMineVisibleDeepCore,
  };
}

/**
 * Check if the 'field_test' mission is currently active.
 * This is the early game mission that gives you the deep core extractor
 * and tasks you with mining 10 exotic matter, but you don't have the
 * survey scanner yet.
 */
async function hasFieldTestMission(ctx: RoutineContext): Promise<boolean> {
  const { bot } = ctx;
  const activeResp = await bot.commands.spacemolt.get_active_missions();
  const result = activeResp.structuredContent as Record<string, unknown> | undefined;
  if (!result) return false;

  const missions = Array.isArray(activeResp.structuredContent)
    ? activeResp.structuredContent
    : Array.isArray(result.missions)
    ? result.missions
    : [];

  for (const mission of missions) {
    const missionObj = typeof mission === "object" && mission !== null ? mission as Record<string, unknown> : null;
    const missionId = (missionObj?.id as string) || (missionObj?.mission_id as string) || "";
    const missionName = (missionObj?.name as string) || "";
    const missionDesc = (missionObj?.description as string) || "";
    const missionType = (missionObj?.type as string) || "";

    const checkStr = `${missionId} ${missionName} ${missionDesc} ${missionType}`.toLowerCase();
    if (checkStr.includes("field_test") || checkStr.includes("field test")) {
      return true;
    }
  }

  return false;
}

// ── Mission helpers ───────────────────────────────────────────

/** Mission types and keywords that are suitable for miners. */
const MINER_MISSION_KEYWORDS = [
  "mine_resource", "mine", "mining", "extract", "harvest",
  "copper_requisition", "iron_supply_run", "prove_your_steel",
];

/** Accept available mining missions at current station. Respects 5-mission cap. */
async function checkAndAcceptMinerMissions(ctx: RoutineContext): Promise<void> {
  const { bot } = ctx;
  if (!bot.docked) return;

  // Stations that are too small (e.g. Whisperbound Station) do not offer
  // mission services. The library throws "does not offer mission services" —
  // treat that as "no missions here" rather than letting it crash the routine.
  let activeResp: Awaited<ReturnType<typeof bot.commands.spacemolt.get_active_missions>>;
  try {
    activeResp = await bot.commands.spacemolt.get_active_missions();
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
    if (msg.includes("does not offer mission") || msg.includes("no mission")) {
      ctx.log("mining", "Station offers no mission services — skipping mission accept");
      return;
    }
    throw err;
  }

  let activeCount = 0;
  const activeContent = activeResp.structuredContent;
  if (activeContent && typeof activeContent === "object") {
    const r = activeContent as Record<string, unknown>;
    const list = Array.isArray(r) ? r : Array.isArray(r.missions) ? r.missions : [];
    activeCount = (list as unknown[]).length;
  }
  if (activeCount >= 5) return;

  let availResp: Awaited<ReturnType<typeof bot.commands.spacemolt.get_missions>>;
  try {
    availResp = await bot.commands.spacemolt.get_missions();
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
    if (msg.includes("does not offer mission") || msg.includes("no mission")) {
      ctx.log("mining", "Station offers no mission services — skipping mission accept");
      return;
    }
    throw err;
  }
  const availContent = availResp.structuredContent;
  if (!availContent || typeof availContent !== "object") return;
  const r = availContent as Record<string, unknown>;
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
    const isMinerMission = MINER_MISSION_KEYWORDS.some(kw =>
      name.includes(kw) || desc.includes(kw) || type.includes(kw)
    );
    if (!isMinerMission) continue;
    try {
      await bot.commands.spacemolt.accept_mission({ id: missionId });
      activeCount++;
      ctx.log("trade", `Mission accepted: ${(mission.name as string) || missionId} (${activeCount}/5 active)`);
    } catch { /* mission not accepted */ }
  }
}

/** Complete any active missions while docked. */
async function completeActiveMissions(ctx: RoutineContext): Promise<void> {
  const { bot } = ctx;
  if (!bot.docked) return;

  // Stations that are too small do not offer mission services. Treat that as
  // "no active missions here" rather than crashing the routine.
  let activeResp: Awaited<ReturnType<typeof bot.commands.spacemolt.get_active_missions>>;
  try {
    activeResp = await bot.commands.spacemolt.get_active_missions();
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
    if (msg.includes("does not offer mission") || msg.includes("no mission")) {
      ctx.log("mining", "Station offers no mission services — skipping mission completion");
      return;
    }
    throw err;
  }
  const activeContent = activeResp.structuredContent;
  if (!activeContent || typeof activeContent !== "object") return;
  const r = activeContent as Record<string, unknown>;
  const missions = (
    Array.isArray(r) ? r :
    Array.isArray(r.missions) ? r.missions : []
  ) as Array<Record<string, unknown>>;

  for (const mission of missions) {
    const missionId = (mission.id as string) || (mission.mission_id as string) || "";
    if (!missionId) continue;
    try {
      await bot.commands.spacemolt.complete_mission({ id: missionId });
      const reward = (mission.reward as number) || (mission.reward_credits as number) || 0;
      ctx.log("trade", `Mission complete: ${(mission.name as string) || missionId}${reward > 0 ? ` (+${reward} credits)` : ""}`);
      await bot.refreshLocation();
    } catch { /* mission not completed */ }
  }
}

// ── Settings ─────────────────────────────────────────────────

type DepositMode = "storage" | "faction" | "sell";
type MiningType = "auto" | "ore" | "gas" | "ice" | "radioactive";
type FlockRole = "leader" | "follower";

interface FlockGroupConfig {
  name: string;
  targetOre: string;
  targetGas: string;
  targetIce: string;
  miningType: MiningType;
  rallySystem?: string;
  systemOre?: string; // Ore mining target system for this flock group
  systemGas?: string; // Gas mining target system for this flock group
  systemIce?: string; // Ice mining target system for this flock group
  maxMembers?: number;
  [key: string]: unknown; // Add index signature for compatibility
}

async function getMinerSettings(username?: string): Promise<{
  miningType: MiningType;
  depositMode: DepositMode;
  depositFallback: DepositMode;
  cargoThreshold: number;
  refuelThreshold: number;
  repairThreshold: number;
  homeStation: string;
  systemOre: string; // Ore mining target system
  systemGas: string; // Gas mining target system
  systemIce: string; // Ice mining target system
  systemRadioactive: string; // Radioactive mining target system
  systemDeepCore: string; // Deep core mining target system
  depositBot: string;
  targetOre: string;
  targetGas: string;
  targetIce: string;
  targetRadioactive: string;
  targetDeepCore: string; // Deep core ore global target override
  oreQuotas: Record<string, number>;
  gasQuotas: Record<string, number>;
  iceQuotas: Record<string, number>;
  radioactiveQuotas: Record<string, number>;
  deepCoreQuotas: Record<string, number>;
  jettisonOres: string[]; // Ore IDs to jettison when found in cargo during mining
  deepCoreJettisonOres: string[]; // Ore IDs to jettison when mining deep core (hidden POIs)
  radioactiveJettisonOres: string[]; // Ore IDs to jettison when mining radioactive ores
  jettisonGas: string[]; // Gas IDs to jettison when gas harvesting
  jettisonIce: string[]; // Ice IDs to jettison when ice mining
  depletionTimeoutHours: number;
  ignoreDepletion: boolean;
stayOutUntilFull: boolean;
   maxJumps: number;
   /** If a wormhole route to a frontier target is at most this many jumps, use it
   *  instead of a Pathfinder Drive crossing. Higher = prefer wormholes more. */
   pathfinderFrontierJumpThreshold: number;
   /** Max jumps for a Pathfinder frontier trip (main jumps + 1 pathfinder jump +
    *  frontier jumps). Targets beyond this are skipped. Default 10. */
   pathfinderFrontierMaxJumps: number;
   /** Reject a pathfinder jump whose flight would take longer than this many
    *  minutes (most are 5-10 min). Default 15. */
   pathfinderJumpTimeLimitMin: number;
   minimumFuelCells: number;
   returnHomeOnFuelCellsRemaining: number;
   noMidMiningRetarget: boolean;
   /** When true, miners without a Pathfinder Drive may mine Frontier systems that
    *  are reachable by a normal jump-gate (e.g. a faction jump gate). The gate is a
    *  permanent two-way route, so the ship can always jump back out. Frontier
    *  systems reachable only via temporary wormholes stay blocked. */
   enableFactionGateFrontier: boolean;
   /** When true, pick the closest system with the target ore instead of the
    *  fullest. Quotas are untouched — this only changes which system is chosen
    *  for the selected ore (nearest first, regardless of remaining). Useful for
    *  depleting newly-accessible local systems before expanding outward. */
   preferClosestDeposit: boolean;
  enableCloak: boolean;
  cloakIgnoreBlacklist: boolean;
  desiredEmergencyWarpDevices: number;
  desiredShieldCharges: number;
  desiredRepairKits: number;
  desiredAmmoBoxes: number;
  disableResupply: boolean;
  enableFighting: boolean;
  enableMissions: boolean;

   // Deep sleep interval (minutes) used when NO viable mining target exists anywhere in the map.
   // Prevents the miner from hammering the server with repeated failed target searches.
   deepSleepIntervalMin: number;

    // Miner coordination settings - prevent all miners from going to the same location
   enableCoordination: boolean;
   maxBotsPerSystem: number;

   // Flock mining settings
   flockEnabled: boolean;
   flockName: string;
   flockRole: FlockRole;
   flockGroups: FlockGroupConfig[];
}> {
  const all = readSettings();
  const m = all.miner || {};
  const flockCfg = (await readFlockSettings()) || { assignments: {}, flockGroups: [] };
  let botOverrides = username ? (all[username] || {}) : {};

  if (username && flockCfg.assignments && flockCfg.assignments[username]) {
    botOverrides = { ...botOverrides, ...flockCfg.assignments[username] };
  }

  function parseDepositMode(val: unknown): DepositMode | null {
    if (val === "faction" || val === "sell" || val === "storage") return val;
    return null;
  }

  function parseMiningType(val: unknown): MiningType | null {
    if (val === "auto" || val === "ore" || val === "gas" || val === "ice" || val === "radioactive") return val;
    return null;
  }

  function parseSignalChannel(val: unknown): "faction" | "local" | "file" | null {
    if (val === "faction" || val === "local" || val === "file") return val;
    return null;
  }

  function parseFlockRole(val: unknown): FlockRole | null {
    if (val === "leader" || val === "follower") return val;
    return null;
  }

  // Parse flock groups from flock settings
  const rawFlockGroups = flockCfg.flockGroups || [];
  const flockGroups: FlockGroupConfig[] = rawFlockGroups.map((g: Record<string, unknown>) => ({
    name: (g.name as string) || "unnamed_flock",
    targetOre: (g.targetOre as string) || (g.target_ore as string) || "",
    targetGas: (g.targetGas as string) || (g.target_gas as string) || "",
    targetIce: (g.targetIce as string) || (g.target_ice as string) || "",
    miningType: parseMiningType(g.miningType) ?? parseMiningType(g.mining_type) ?? "auto",
    rallySystem: (g.rallySystem as string) ?? (g.rally_system as string) ?? undefined,
    systemOre: (g.systemOre as string) ?? (g.system_ore as string) ?? undefined,
    systemGas: (g.systemGas as string) ?? (g.system_gas as string) ?? undefined,
    systemIce: (g.systemIce as string) ?? (g.system_ice as string) ?? undefined,
    maxMembers: (g.maxMembers as number) ?? (g.max_members as number) ?? undefined,
  }));

  return {
    miningType:
      parseMiningType(botOverrides.miningType) ??
      parseMiningType(m.miningType) ?? "auto",
    depositMode:
      parseDepositMode(botOverrides.depositMode) ??
      parseDepositMode(m.depositMode) ?? "storage",
    depositFallback:
      parseDepositMode(botOverrides.depositFallback) ??
      parseDepositMode(m.depositFallback) ?? "storage",
    cargoThreshold: (m.cargoThreshold as number) || 80,
    refuelThreshold: (m.refuelThreshold as number) || 50,
    repairThreshold: (m.repairThreshold as number) || 40,
    homeStation: (botOverrides.homeStation as string) || (m.homeStation as string) || "",
    systemOre: (botOverrides.systemOre as string) || (m.systemOre as string) || (m.system as string) || "",
    systemGas: (botOverrides.systemGas as string) || (m.systemGas as string) || (m.system as string) || "",
    systemIce: (botOverrides.systemIce as string) || (m.systemIce as string) || (m.system as string) || "",
    systemRadioactive: (botOverrides.systemRadioactive as string) || (m.systemRadioactive as string) || (m.system as string) || "",
    systemDeepCore: (botOverrides.systemDeepCore as string) || (m.systemDeepCore as string) || (m.system as string) || "",
    depositBot: (botOverrides.depositBot as string) || (m.depositBot as string) || "",
    targetOre: (botOverrides.targetOre as string) || (m.targetOre as string) || "",
    targetGas: (botOverrides.targetGas as string) || (m.targetGas as string) || "",
    targetIce: (botOverrides.targetIce as string) || (m.targetIce as string) || "",
    targetRadioactive: (botOverrides.targetRadioactive as string) || (m.targetRadioactive as string) || "",
    targetDeepCore: (botOverrides.targetDeepCore as string) || (m.targetDeepCore as string) || "",
    oreQuotas: (m.oreQuotas as Record<string, number>) || {},
    gasQuotas: (m.gasQuotas as Record<string, number>) || {},
iceQuotas: (m.iceQuotas as Record<string, number>) || {},
    radioactiveQuotas: (m.radioactiveQuotas as Record<string, number>) || {},
    deepCoreQuotas: (m.deepCoreQuotas as Record<string, number>) || {},
    jettisonOres: (m.jettisonOres as string[]) || [],
    deepCoreJettisonOres: (m.deepCoreJettisonOres as string[]) || [],
    radioactiveJettisonOres: (m.radioactiveJettisonOres as string[]) || [],
    jettisonGas: (m.jettisonGas as string[]) || [],
    jettisonIce: (m.jettisonIce as string[]) || [],
    depletionTimeoutHours: (m.depletionTimeoutHours as number) || 3,
    ignoreDepletion: (m.ignoreDepletion as boolean) ?? false,
    stayOutUntilFull: (m.stayOutUntilFull as boolean) ?? false,
    maxJumps: (m.maxJumps as number) ?? 10,
    pathfinderFrontierJumpThreshold: (m.pathfinderFrontierJumpThreshold as number) ?? 15,
    pathfinderFrontierMaxJumps: (m.pathfinderFrontierMaxJumps as number) ?? 10,
    pathfinderJumpTimeLimitMin: (m.pathfinderJumpTimeLimitMin as number) ?? 15,
    minimumFuelCells: (m.minimumFuelCells as number) ?? 20,
    returnHomeOnFuelCellsRemaining: (m.returnHomeOnFuelCellsRemaining as number) ?? 2,
    noMidMiningRetarget: (m.noMidMiningRetarget as boolean) ?? false,
    enableFactionGateFrontier: (m.enableFactionGateFrontier as boolean) ?? false,
    preferClosestDeposit: (m.preferClosestDeposit as boolean) ?? false,
    enableCloak: (m.enableCloak as boolean) ?? false,
    cloakIgnoreBlacklist: (m.cloakIgnoreBlacklist as boolean) ?? false,
    enableMissions: (m.enableMissions as boolean) ?? true,

    // Flock mining settings
    flockEnabled: (botOverrides.flockEnabled === true || botOverrides.flockEnabled === "true"),
    flockName: (botOverrides.flockName as string) || "",
    flockRole: parseFlockRole(botOverrides.flockRole) ?? "follower",
    flockGroups,
    desiredEmergencyWarpDevices: (m.desiredEmergencyWarpDevices as number) ?? 3,
    desiredShieldCharges: (m.desiredShieldCharges as number) ?? 20,
    desiredRepairKits: (m.desiredRepairKits as number) ?? 12,
    desiredAmmoBoxes: (m.desiredAmmoBoxes as number) ?? -1,
    disableResupply: (m.disableResupply as boolean) ?? false,
    enableFighting: (m.enableFighting as boolean) ?? false,

    // Deep sleep interval when no target is available anywhere in the map
    deepSleepIntervalMin: (m.deepSleepIntervalMin as number) ?? 30,

    // Miner coordination settings
    enableCoordination: (m.enableCoordination as boolean) ?? true,
    maxBotsPerSystem: (m.maxBotsPerSystem as number) ?? 3,
  };
}

// ── Bot chat handler for escort queries ───────────────────────

/**
 * Return the appropriate jettison list for the given mining type.
 * Ice mining uses jettisonIce, gas uses jettisonGas, radioactive uses
 * radioactiveJettisonOres, otherwise the standard jettisonOres list.
 * (Deep core mining is handled separately via deepCoreJettisonOres at runtime.)
 */
export function getJettisonListForMiningType(
  settings: Awaited<ReturnType<typeof getMinerSettings>>,
  miningType: "ore" | "gas" | "ice" | "radioactive",
): string[] {
  if (miningType === "gas") return settings.jettisonGas || [];
  if (miningType === "ice") return settings.jettisonIce || [];
  if (miningType === "radioactive") return settings.radioactiveJettisonOres || [];
  return settings.jettisonOres || [];
}

/** Detect mining type from ship modules. Uses cached modules if provided for resilience. */
async function detectMiningType(ctx: RoutineContext, cachedModules?: unknown[]): Promise<"ore" | "gas" | "ice" | "radioactive" | null> {
  const { bot } = ctx;
  let shipData: Record<string, unknown>;
  let usingCachedModules = false;

  if (cachedModules && cachedModules.length > 0) {
    shipData = { modules: cachedModules };
    usingCachedModules = true;
  } else {
    const shipResp = await bot.commands.spacemolt.get_ship();
    const shipDataResult = shipResp.structuredContent as Record<string, unknown> | undefined;
    if (!shipDataResult) {
      ctx.log("error", `Failed to get ship info`);
      return null;
    }
    shipData = shipDataResult;
  }

  const modules = Array.isArray(shipData.modules) ? shipData.modules : [];

  let hasMiningLaser = false;
  let hasStripMiner = false;
  let hasGasHarvester = false;
  let hasIceHarvester = false;
  let hasLeadLinedCargo = false;
  let hasRadHarvester = false;

  for (const mod of modules) {
    const modObj = typeof mod === "object" && mod !== null ? mod as Record<string, unknown> : null;
    const modId = (modObj?.id as string) || (modObj?.type_id as string) || "";
    const modName = (modObj?.name as string) || "";
    const modType = (modObj?.type as string) || "";
    const modSpecial = (modObj?.special as string) || "";

    const checkStr = `${modId} ${modName} ${modType} ${modSpecial}`.toLowerCase();

    if (checkStr.includes("mining_laser") || checkStr.includes("mining laser")) {
      hasMiningLaser = true;
    }
    if (checkStr.includes("strip_miner") || checkStr.includes("strip miner")) {
      hasStripMiner = true;
    }
    if (checkStr.includes("gas_harvester") || checkStr.includes("gas harvester")) {
      hasGasHarvester = true;
    }
    if (checkStr.includes("ice_harvester") || checkStr.includes("ice harvester")) {
      hasIceHarvester = true;
    }
    if (checkStr.includes("lead_lined_cargo") || checkStr.includes("lead lined cargo") || checkStr.includes("hazmat_cargo")) {
      hasLeadLinedCargo = true;
    }
    if (checkStr.includes("rad_harvester") || checkStr.includes("rad harvester") || checkStr.includes("rad_harvesting")) {
      hasRadHarvester = true;
    }
  }

  const hasRadioactiveEquipment = hasLeadLinedCargo && hasRadHarvester;

  // Priority: radioactive > ice > gas > ore (if multiple types present, use settings preference)
  const detectedTypes: string[] = [];
  if (hasMiningLaser || hasStripMiner) detectedTypes.push("ore");
  if (hasGasHarvester) detectedTypes.push("gas");
  if (hasIceHarvester) detectedTypes.push("ice");
  if (hasRadioactiveEquipment) detectedTypes.push("radioactive");

  // Radioactive equipment takes priority over other mining types
  if (hasRadioactiveEquipment) {
    ctx.log("info", "Radioactive mining equipment detected — radioactive mining mode");
    return "radioactive";
  }

  if (detectedTypes.length > 1) {
    ctx.log("info", `Multiple mining modules detected (${detectedTypes.join(", ")}) — using settings preference`);
    return "ore"; // Default to ore if multiple present (but not radioactive)
  }
  if (hasIceHarvester) {
    ctx.log("info", "Ice harvester detected — ice mining mode");
    return "ice";
  }
  if (hasGasHarvester) {
    ctx.log("info", "Gas harvester detected — gas harvesting mode");
    return "gas";
  }
  if (hasStripMiner) {
    ctx.log("info", "Strip miner detected — ore mining mode (limited to common ores: carbon, copper, iron, lead, silicon, aluminum)");
    ctx.log("warn", "Strip miners can only mine common rarity ores — will only target carbon/copper/iron/lead/silicon/aluminum");
    return "ore";
  }
  if (hasMiningLaser) {
    ctx.log("info", "Mining laser detected — ore mining mode");
    return "ore";
  }

  // Check for deep core equipment (survey scanner + extractor) — counts as ore mining
  // Even with only extractor (no scanner), it's still ore mining capability
  const fieldTestActive = await hasFieldTestMission(ctx);
  const deepCoreCap = await getDeepCoreCapability(ctx, fieldTestActive);
  if (deepCoreCap.canMineVisibleDeepCore) {
    if (deepCoreCap.canMineHidden) {
      if (fieldTestActive) {
        ctx.log("info", "Deep core mining equipment detected — ore mining mode (extractor only, field_test mission)");
      } else {
        ctx.log("info", "Deep core mining equipment detected — ore mining mode (full capability - can access hidden POIs)");
      }
    } else {
      ctx.log("info", "Deep core mining equipment detected — ore mining mode (limited capability - visible POIs only)");
    }
    return "ore";
  }

  // CRITICAL FIX: If using cached modules and no equipment detected, try fresh get_ship call
  // This prevents failures when cached modules are incomplete after client restart/timeout
  if (usingCachedModules && !hasMiningLaser && !hasStripMiner && !hasGasHarvester && !hasIceHarvester && !hasRadioactiveEquipment && !deepCoreCap.canMineHidden) {
    ctx.log("warn", "Cached modules incomplete — retrying with fresh ship data");
    const freshResp = await bot.commands.spacemolt.get_ship();
    const freshShipData = freshResp.structuredContent as Record<string, unknown> | undefined;
    if (freshShipData) {
      const freshModules = Array.isArray(freshShipData.modules) ? freshShipData.modules : [];

      // Reset detection flags
      hasMiningLaser = false;
      hasStripMiner = false;
      hasGasHarvester = false;
      hasIceHarvester = false;
      hasLeadLinedCargo = false;
      hasRadHarvester = false;

      for (const mod of freshModules) {
        const modObj = typeof mod === "object" && mod !== null ? mod as Record<string, unknown> : null;
        const modId = (modObj?.id as string) || (modObj?.type_id as string) || "";
        const modName = (modObj?.name as string) || "";
        const modType = (modObj?.type as string) || "";
        const modSpecial = (modObj?.special as string) || "";

        const checkStr = `${modId} ${modName} ${modType} ${modSpecial}`.toLowerCase();

        if (checkStr.includes("mining_laser") || checkStr.includes("mining laser")) {
          hasMiningLaser = true;
        }
        if (checkStr.includes("strip_miner") || checkStr.includes("strip miner")) {
          hasStripMiner = true;
        }
        if (checkStr.includes("gas_harvester") || checkStr.includes("gas harvester")) {
          hasGasHarvester = true;
        }
        if (checkStr.includes("ice_harvester") || checkStr.includes("ice harvester")) {
          hasIceHarvester = true;
        }
if (checkStr.includes("lead_lined_cargo") || checkStr.includes("lead lined cargo") || checkStr.includes("hazmat_cargo")) {
        hasLeadLinedCargo = true;
      }
      if (checkStr.includes("rad_harvester") || checkStr.includes("rad harvester") || checkStr.includes("rad_harvesting")) {
        hasRadHarvester = true;
      }
      }

      const freshHasRadioactiveEquipment = hasLeadLinedCargo && hasRadHarvester;

      // Re-check deep core with fresh data
      const freshDeepCoreCap = await getDeepCoreCapability(ctx, fieldTestActive);

      // Re-evaluate with fresh data
      if (freshHasRadioactiveEquipment) {
        ctx.log("info", "Radioactive mining equipment detected (fresh data) — radioactive mining mode");
        return "radioactive";
      }
      if (hasIceHarvester) {
        ctx.log("info", "Ice harvester detected (fresh data) — ice mining mode");
        return "ice";
      }
      if (hasGasHarvester) {
        ctx.log("info", "Gas harvester detected (fresh data) — gas harvesting mode");
        return "gas";
      }
      if (hasStripMiner) {
        ctx.log("info", "Strip miner detected (fresh data) — ore mining mode (limited to common ores: carbon, copper, iron, lead, silicon, aluminum)");
        ctx.log("warn", "Strip miners can only mine common rarity ores — will only target carbon/copper/iron/lead/silicon/aluminum");
        return "ore";
      }
      if (hasMiningLaser) {
        ctx.log("info", "Mining laser detected (fresh data) — ore mining mode");
        return "ore";
      }
      if (freshDeepCoreCap.canMineVisibleDeepCore) {
        if (freshDeepCoreCap.canMineHidden) {
          if (fieldTestActive) {
            ctx.log("info", "Deep core mining equipment detected (fresh data) — ore mining mode (extractor only, field_test mission)");
          } else {
            ctx.log("info", "Deep core mining equipment detected (fresh data) — ore mining mode (full capability - can access hidden POIs)");
          }
        } else {
          ctx.log("info", "Deep core mining equipment detected (fresh data) — ore mining mode (limited capability - visible POIs only)");
        }
        return "ore";
      }
    }
  }

  ctx.log("error", "No mining equipment detected on ship");
  return null;
}

/** Quick check: does the ship have equipment for a specific mining type? */
export async function hasEquipmentForMiningType(ctx: RoutineContext, miningType: "ore" | "gas" | "ice" | "radioactive", cachedModules?: unknown[]): Promise<boolean> {
  const { bot } = ctx;
  let modules: unknown[];

  if (cachedModules && cachedModules.length > 0) {
    modules = cachedModules;
  } else {
    const shipResp = await bot.commands.spacemolt.get_ship();
    const shipData = shipResp.structuredContent as Record<string, unknown> | undefined;
    if (!shipData) return false;
    modules = Array.isArray(shipData.modules) ? shipData.modules : [];
  }

  for (const mod of modules) {
    const modObj = typeof mod === "object" && mod !== null ? mod as Record<string, unknown> : null;
    const modId = (modObj?.id as string) || (modObj?.type_id as string) || "";
    const modName = (modObj?.name as string) || "";
    const modType = (modObj?.type as string) || "";
    const modSpecial = (modObj?.special as string) || "";

    const checkStr = `${modId} ${modName} ${modType} ${modSpecial}`.toLowerCase();

    switch (miningType) {
      case "ore":
        if (checkStr.includes("mining_laser") || checkStr.includes("mining laser") ||
            checkStr.includes("strip_miner") || checkStr.includes("strip miner") ||
            checkStr.includes("deep_core_survey_scanner") || checkStr.includes("deep core survey scanner") ||
            checkStr.includes("deep_core_extractor_mki") ||
            checkStr.includes("deep_core_extractor_mkii") ||
            checkStr.includes("deep_core_extractor_ii") ||
            checkStr.includes("deep_core_extractor") ||
            checkStr.includes("deep core extractor") ||
            modSpecial.includes("rare_ore_access") || modSpecial.includes("deep_core_access")) {
          return true;
        }
        break;
      case "gas":
        if (checkStr.includes("gas_harvester") || checkStr.includes("gas harvester")) {
          return true;
        }
        break;
      case "ice":
        if (checkStr.includes("ice_harvester") || checkStr.includes("ice harvester")) {
          return true;
        }
        break;
      case "radioactive":
        return hasRadioactiveEquipmentCached(modules);
    }
  }
  return false;
}

/**
 * Check if the ship has strip miner equipped (limited to basic ores only).
 * Strip miners can ONLY mine iron_ore and copper_ore - they cannot mine rarer ores.
 */
async function hasStripMiner(ctx: RoutineContext, cachedModules?: unknown[]): Promise<boolean> {
  const { bot } = ctx;
  let modules: unknown[];

  if (cachedModules) {
    modules = cachedModules;
  } else {
    const shipResp = await bot.commands.spacemolt.get_ship();
    const shipData = shipResp.structuredContent as Record<string, unknown> | undefined;
    if (!shipData) return false;
    modules = Array.isArray(shipData.modules) ? shipData.modules : [];
  }

  const moduleStr = modules.map(m => {
    const obj = typeof m === "object" && m !== null ? m as Record<string, unknown> : {};
    return `${obj.id || ""} ${obj.name || ""} ${obj.type || ""}`.toLowerCase();
  }).join(" ");

  return moduleStr.includes("strip_miner") || moduleStr.includes("strip miner");
}

/**
 * List of ores that strip miners can mine (common rarity only).
 * Strip miners are limited to common ores - cannot mine rare/exotic ores.
 * Common ores: carbon, copper, iron, lead, silicon, aluminum
 */
const STRIP_MINER_ORES = new Set([
  "carbon_ore",
  "copper_ore", 
  "iron_ore",
  "lead_ore",
  "silicon_ore",
  "aluminum_ore"
]);

/**
 * Check if an ore is minable by strip miner.
 */
function isStripMinerOre(oreId: string): boolean {
  return STRIP_MINER_ORES.has(oreId.toLowerCase());
}

/**
 * Calculate total mining power from ship modules.
 * Sums mining_power from all mining-related modules.
 * @param modules - Array of module objects from get_ship
 * @returns Total mining power
 */
function getTotalMiningPower(modules: unknown[]): number {
  let totalPower = 0;

  const MINING_PREFIXES = [
    "mining_laser",
    "strip_miner",
    "rad_harvester",
    "ice_harvester",
    "gas_harvester",
    "deep_core_extractor",
  ];

  function toSnakeCase(str: string): string {
    return str.toLowerCase().replace(/\s+/g, "_").replace(/[^a-z0-9_]/g, "");
  }

  for (const mod of modules) {
    const modObj = typeof mod === "object" && mod !== null ? mod as Record<string, unknown> : null;
    if (!modObj) continue;

    const modId = ((modObj.id as string) || (modObj.type_id as string) || "").toLowerCase();
    const modName = ((modObj.name as string) || "").toLowerCase();
    const modType = ((modObj.type as string) || "").toLowerCase();
    const modSpecial = ((modObj.special as string) || "").toLowerCase();

    const checkStr = `${modId} ${modName} ${modType} ${modSpecial}`;
    const isMiningModule = MINING_PREFIXES.some(prefix => checkStr.includes(prefix));
    if (!isMiningModule) continue;

    let catalogEntry = (modName ? catalogStore.getItemByName(modName) : undefined) ||
      catalogStore.getItem(modId) ||
      (modObj.type_id ? catalogStore.getItem(modObj.type_id as string) : undefined);

    if (!catalogEntry && modName) {
      const snake = toSnakeCase(modName);
      catalogEntry = catalogStore.getItem(snake);
    }

    if (!catalogEntry) {
      for (const item of Object.values(catalogStore.getAll().items)) {
        const itemName = (item.name || "").toLowerCase();
        if (itemName && modName && itemName.includes(modName)) {
          catalogEntry = item;
          break;
        }
      }
    }

    const power =
      (catalogEntry?.mining_power as number) ??
      (modObj.mining_power as number) ??
      (modObj.power as number) ??
      0;
    totalPower += power;
  }

  return totalPower;
}

/**
 * Check if the deposit's supported_power is sufficient for our mining equipment.
 * Returns an object with:
 *   - canMine: true if we can mine at this POI
 *   - reason: explanation if canMine is false
 *   - effectivePower: the capped power we'll actually use
 *   - requiredPower: the supported_power threshold
 */
function checkDepositPowerCompatibility(
  totalMiningPower: number,
  supportedPower: number | undefined,
  oreId: string,
  hasModulatedMiningLaser?: boolean,
): { canMine: boolean; reason: string; effectivePower: number; requiredPower: number } {
  // Deep core deposits and modulated mining lasers bypass standard power checks
  if (!shouldEnforceStandardMiningLimits(oreId, hasModulatedMiningLaser)) {
    return { canMine: true, reason: isDeepCoreOre(oreId) ? "deep core bypass" : "modulated mining laser bypass", effectivePower: totalMiningPower, requiredPower: supportedPower ?? 0 };
  }

  // If supported_power is not available, assume we can mine
  if (supportedPower === undefined || supportedPower === null || supportedPower <= 0) {
    return { canMine: true, reason: "no supported_power data", effectivePower: totalMiningPower, requiredPower: 0 };
  }
  
  // If our power is at or below supported_power, we can mine at full rate
  if (totalMiningPower <= supportedPower) {
    return { canMine: true, reason: "power within limit", effectivePower: totalMiningPower, requiredPower: supportedPower };
  }
  
  // If our power is more than 4x the supported_power, deposit is too sparse
  if (totalMiningPower > supportedPower * 4) {
    return { 
      canMine: false, 
      reason: `equipment power (${totalMiningPower}) exceeds 4x deposit density (${supportedPower})`, 
      effectivePower: 0, 
      requiredPower: supportedPower 
    };
  }
  
  // Power is above supported_power but not 4x - we can mine but power is capped
  return { 
    canMine: true, 
    reason: `power capped at ${supportedPower} (equipment: ${totalMiningPower})`, 
    effectivePower: supportedPower, 
    requiredPower: supportedPower 
  };
}

/**
 * Check whether the current system has any mineable POI of the given type,
 * respecting hidden-POI access capability. Used to decide if "mine locally"
 * is actually possible before giving up and deep sleeping.
 */
function hasLocalMiningPoiOfType(
  botSystem: string,
  miningType: "ore" | "gas" | "ice" | "radioactive",
  canMineHiddenRadioactive: boolean,
  canMineHiddenIce: boolean,
  canMineHiddenDeepCore: boolean = false,
  canMineVisibleDeepCore: boolean = false,
): boolean {
  const sys = mapStore.getSystem(botSystem);
  if (!sys) return false;
  for (const poi of sys.pois) {
    // Deep-core-only POIs: hidden ones need scanner+extractor, visible ones need extractor.
    if (poi.deep_core_only) {
      if (poi.hidden === true && !canMineHiddenDeepCore) continue;
      if (poi.hidden !== true && !canMineVisibleDeepCore) continue;
    }
    const hidden = poi.hidden === true;
    if (hidden) {
      if (miningType === "radioactive" && !canMineHiddenRadioactive) continue;
      if (miningType === "ice" && !canMineHiddenIce) continue;
    }
    if (miningType === "ore") {
      if (isOreBeltPoi(poi.type) || !hidden || ALLOWED_HIDDEN_POIS_FOR_PARTIAL_MINERS.has(poi.id)) return true;
    } else if (miningType === "gas") {
      if (isGasCloudPoi(poi.type)) return true;
    } else if (miningType === "ice") {
      if (isIceFieldPoi(poi.type)) return true;
    } else if (miningType === "radioactive") {
      if (isOreBeltPoi(poi.type)) return true;
    }
  }
  return false;
}

/**
 * Build and log a COMPLETE diagnostic of every system the miner evaluated while
 * searching for a viable target, including the power requirement (supported_power)
 * of each POI it found and exactly why each was rejected (too sparse for our power,
 * depleted, blacklisted, coordination full, etc). This produces an auditable, real
 * picture of what was actually tried so the "not available anywhere in the map"
 * problem can be diagnosed and fixed with actual data.
 *
 * After reporting, the miner enters a deep sleep for the user-configured interval so
 * it stops hammering the server with repeated failed target searches.
 */
async function reportNoViableTargetsAndDeepSleep(
  ctx: RoutineContext,
  settings: Awaited<ReturnType<typeof getMinerSettings>>,
  miningType: "ore" | "gas" | "ice" | "radioactive",
  totalMiningPower: number,
  blacklist: string[],
  canMineHiddenRadioactive: boolean,
  canMineHiddenIce: boolean,
  botUsername: string | undefined,
  candidateOres: string[],
  hasModulatedMiningLaser?: boolean,
  botSystem?: string,
  maxJumps?: number,
  allowFrontier: boolean = false,
  canMineHiddenPois?: boolean,
  canMineHiddenDeepCore: boolean = false,
  canMineVisibleDeepCore: boolean = false,
): Promise<void> {
  const depletionTimeoutMs = settings.depletionTimeoutHours * 60 * 60 * 1000;
  const oreList = [...new Set(candidateOres.filter(Boolean))].sort();

  ctx.log("mining", "══════════════════════════════════════════════════════════════════");
  ctx.log("mining", "DEEP SLEEP — NO VIABLE MINING TARGET FOUND ANYWHERE IN MAP");
  ctx.log("mining", `miningType=${miningType} totalMiningPower=${totalMiningPower} deepSleepIntervalMin=${settings.deepSleepIntervalMin}`);
  ctx.log("mining", `systems tried + power requirement for each (candidate ores: ${oreList.join(", ") || "(none)"})`);

   const reportLines: string[] = [];
  let systemsTried = 0;
  let viableCount = 0;

  for (const ore of oreList) {
    // Note: findOreLocations uses includeDeepCoreOnly which we set to true so we can filter properly here
    const locs = mapStore.findOreLocations(ore, blacklist, blacklist.length > 0, true);
    if (locs.length === 0) {
      reportLines.push(`  • ore "${ore}": NOT PRESENT ANYWHERE IN MAP`);
      continue;
    }
    const bySystem = new Map<string, any[]>();
    for (const loc of locs) {
      if (!bySystem.has(loc.systemId)) bySystem.set(loc.systemId, []);
      bySystem.get(loc.systemId)!.push(loc);
    }
    for (const [sysId, sysLocs] of bySystem) {
      systemsTried++;
      const parts: string[] = [];
      for (const loc of sysLocs) {
        const sys = mapStore.getSystem(loc.systemId);
        const poi = sys?.pois.find((p: any) => p.id === loc.poiId);
        const powerReq = loc.supportedPower ?? 0;
        let viable = true;
        let reason = "";

        if (blacklist.includes(loc.systemId)) {
          viable = false; reason = "blacklisted system";
        } else if (poi?.deep_core_only) {
          if (poi.hidden === true && !canMineHiddenDeepCore) {
            viable = false; reason = "deep-core-only POI (no hidden access - needs scanner+extractor)";
          } else if (poi.hidden !== true && !canMineVisibleDeepCore) {
            viable = false; reason = "deep-core-only POI (no visible access - needs extractor)";
          }
        } else if (poi?.hidden === true) {
          if (miningType === "radioactive" && !canMineHiddenRadioactive) {
            viable = false; reason = "hidden POI (no radioactive hidden access)";
          } else if (miningType === "ice" && !canMineHiddenIce) {
            viable = false; reason = "hidden POI (no ice hidden access)";
          } else if (miningType === "ore" && canMineHiddenPois === false) {
            viable = false; reason = "hidden POI (no hidden-ore access)";
          }
        }
        if (viable && !settings.ignoreDepletion) {
          const oreEntry = poi?.ores_found?.find((e: any) => e.item_id === ore);
          if (oreEntry?.depleted && !isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs)) {
            viable = false; reason = "depleted (lockout)";
          }
        }
        if (viable) {
          const hasScanData = loc.minutesSinceScan !== Infinity;
          if (shouldEnforceStandardMiningLimits(ore, hasModulatedMiningLaser) && hasScanData && loc.remaining <= 300 && (!loc.supportedPower || loc.supportedPower <= 0)) {
            viable = false; reason = `low remaining (${loc.remaining}) + unknown power`;
          } else if (shouldEnforceStandardMiningLimits(ore, hasModulatedMiningLaser) && totalMiningPower > 0 && loc.supportedPower && loc.supportedPower > 0 && totalMiningPower > loc.supportedPower * 4) {
            viable = false;
            reason = `too sparse: our power ${totalMiningPower} > 4x deposit power req ${loc.supportedPower}`;
          } else if (totalMiningPower > 0 && loc.supportedPower && loc.supportedPower > 0) {
            reason = `power OK (our ${totalMiningPower} <= req ${loc.supportedPower})`;
          } else if (totalMiningPower > 0) {
            reason = `no power data (our power ${totalMiningPower})`;
          } else {
            reason = "no power data";
          }
        }
        if (viable && settings.enableCoordination && settings.maxBotsPerSystem > 0 && botUsername) {
          if (isSystemOvercrowded(loc.systemId, settings.maxBotsPerSystem, botUsername)) {
            viable = false; reason = "coordination: system full";
          }
        }
        // Reachability: the actual selection requires a route within maxJumps.
        // The old diagnostic ignored this, so it reported POIs as VIABLE that the
        // selector then rejected as unreachable — making deep-sleeps look bogus.
        if (viable && botSystem && maxJumps !== undefined) {
          const route = findMiningRoute(botSystem, loc.systemId, blacklist, allowFrontier);
          const jumps = route ? route.length - 1 : Infinity;
          if (!route) {
            viable = false; reason = "no route (all paths cross a blacklisted system)";
          } else if (jumps > maxJumps) {
            viable = false; reason = `out of range (${jumps}j > maxJumps ${maxJumps})`;
          } else {
            reason = `${jumps}j (within maxJumps ${maxJumps})`;
          }
        }
        if (viable) viableCount++;
        parts.push(`${loc.poiName}(${loc.poiId}) powerReq=${powerReq} → ${viable ? "VIABLE" : "SKIP (" + reason + ")"}`);
      }
      reportLines.push(`  • system ${sysId}: ${parts.join(" | ")}`);
    }
  }

  for (const line of reportLines) ctx.log("mining", line);
  ctx.log("mining", `DIAGNOSTIC SUMMARY: systems evaluated=${systemsTried}, viable POIs=${viableCount}, candidate ores=${oreList.length}`);
  if (viableCount === 0) {
    ctx.log("mining", "CONFIRMED: zero viable mining locations for this ship anywhere in the map.");
  }
  ctx.log("mining", "══════════════════════════════════════════════════════════════════");

  const intervalMin = Math.max(1, settings.deepSleepIntervalMin || 30);
  const sleepMs = intervalMin * 60 * 1000;
  ctx.log("mining", `Deep sleeping ${intervalMin} min (user-configured interval) to stop server hammering — will re-evaluate after.`);
  await ctx.sleep(sleepMs);
}

interface LibCallResult {
  result?: unknown;
  error?: { code: string; message: string };
  notifications: unknown[];
}

async function runLibCommand<T>(call: Promise<T>): Promise<LibCallResult> {
  try {
    const res = (await call) as unknown;
    const result = extractLibResult(res);
    return { result, error: undefined, notifications: [] };
  } catch (err) {
    const e = err as Error & { code?: string };
    const message = e?.message ?? String(err);
    const msg = message.toLowerCase();
    let code = e?.code ?? "lib_error";
    if (msg.includes("battle_interrupt") || msg.includes("interrupted by battle") || msg.includes("interrupted by combat")) {
      code = "battle_interrupt";
    }
    return { error: { code, message }, result: undefined, notifications: [] };
  }
}

/**
 * Survey the current system to reveal hidden POIs.
 * This is required before a bot can travel to a hidden POI it hasn't discovered yet.
 * Returns true if the survey was successful (or already surveyed), false on error.
 */
async function surveySystemForHiddenPois(ctx: RoutineContext): Promise<boolean> {
  const { bot } = ctx;
  
  ctx.log("mining", "Surveying system to reveal hidden POIs...");
  const surveyResp = await runLibCommand(bot.commands.spacemolt.survey_system());
  
  // Check for battle notifications after survey
  if (surveyResp.notifications && Array.isArray(surveyResp.notifications)) {
    const battleState: BattleState = {
      inBattle: false,
      battleId: null,
      battleStartTick: null,
      lastHitTick: null,
      isFleeing: false,
    };
    const battleDetected = await handleBattleNotifications(ctx, surveyResp.notifications, battleState);
    if (battleDetected) {
      ctx.log("error", "Battle detected during survey - will retry later");
      return false;
    }
  }
  
  if (surveyResp.error) {
    const errorMsg = surveyResp.error.message.toLowerCase();
    // "already surveyed" is not an error - just means we've already done it
    if (errorMsg.includes("already surveyed")) {
      ctx.log("mining", "System already surveyed - hidden POIs should be visible");
      return true;
    }
    // "no_scanner" means we don't have the equipment
    if (errorMsg.includes("no_scanner") || errorMsg.includes("no scanner")) {
      ctx.log("error", "Survey failed: no survey scanner equipped");
      return false;
    }
    // Other errors
    ctx.log("error", `Survey failed: ${surveyResp.error.message}`);
    return false;
  }
  
  // Survey was successful - update map with newly revealed POIs
  ctx.log("mining", "System surveyed successfully - hidden POIs now accessible");
  bot.trackSurveyWildlife(surveyResp.result);
  
  // Refresh system info to get the newly revealed POIs
  const { pois: newPois, systemId } = await getSystemInfo(ctx);
  if (systemId && newPois.length > 0) {
    mapStore.updateSystem({
      id: systemId,
      pois: newPois.map(p => ({
        id: p.id,
        name: p.name,
        type: p.type,
      })),
      last_visited: new Date().toISOString(),
    });
    ctx.log("map", `Updated map for ${systemId}: ${newPois.length} POIs recorded (including hidden POIs)`);
  }
  
  return true;
}

/**
 * Check if a travel error is due to an unknown destination (hidden POI not yet discovered).
 */
function isUnknownDestinationError(error: { message: string } | null | undefined): boolean {
  if (!error) return false;
  const msg = error.message.toLowerCase();
  return msg.includes("unknown destination") || msg.includes("unknown poi");
}

/**
 * Check whether a mine error is the server's deep-core access gate.
 * The server gates the POI itself (not ore rarity), so the whole POI must be
 * remembered as deep-core-only instead of retrying it with ordinary miners.
 */
function isDeepCoreAccessError(error: { message: string } | null | undefined): boolean {
  if (!error) return false;
  const msg = error.message.toLowerCase();
  return msg.includes("deep core deposit") ||
    (msg.includes("deep_core_access") && (msg.includes("capability") || msg.includes("extractor")));
}

/**
 * Attempt to travel to a POI, and if it fails due to unknown destination
 * (hidden POI not yet discovered), survey the system and retry.
 */
async function travelToPoiWithSurvey(
  ctx: RoutineContext,
  poiId: string,
  poiName: string,
  isHidden: boolean,
  targetSystemId?: string,
  navOpts?: { fuelThresholdPct: number; hullThresholdPct: number },
): Promise<{ success: boolean; error?: string }> {
  const { bot } = ctx;
  
  // Determine which system the target POI actually lives in. A hidden POI is
  // only discoverable (and only travelable) from within its OWN system, so we
  // must survey that system — not wherever the bot happens to be right now.
  async function resolveTargetSystem(): Promise<string | undefined> {
    if (targetSystemId) return targetSystemId;
    try {
      const poiInfo = await bot.exec("get_poi", { poi_id: poiId });
      const sys = (poiInfo?.result as any)?.system_id || (poiInfo?.result as any)?.poi?.system_id;
      if (sys) return sys;
    } catch { /* fall through to current system */ }
    return undefined;
  }

  // First attempt to travel
  const travelResp = await runLibCommand(bot.commands.spacemolt.travel({ id: poiId }));

  // Check for battle notifications
  if (travelResp.notifications && Array.isArray(travelResp.notifications)) {
    const battleState: BattleState = {
      inBattle: false,
      battleId: null,
      battleStartTick: null,
      lastHitTick: null,
      isFleeing: false,
    };
    const battleDetected = await handleBattleNotifications(ctx, travelResp.notifications, battleState);
    if (battleDetected) {
      ctx.log("error", "Battle detected during travel - fleeing!");
      return { success: false, error: "battle detected" };
    }
  }

  // Check if travel was successful
  if (!travelResp.error || travelResp.error.message.includes("already")) {
    bot.poi = poiId;
    return { success: true };
  }

  // CRITICAL: Check for battle interrupt error
  if (travelResp.error.code === "battle_interrupt" ||
      travelResp.error.message.toLowerCase().includes("interrupted by battle") ||
      travelResp.error.message.toLowerCase().includes("interrupted by combat")) {
    ctx.log("combat", `Travel interrupted by battle! ${travelResp.error.message} - fleeing!`);
    await fleeFromBattle(ctx);
    return { success: false, error: "battle detected" };
  }

  // Travel failed - check if it's because the POI is unknown (hidden, not yet discovered)
  if (isUnknownDestinationError(travelResp.error)) {
    ctx.log("error", `Travel failed: Unknown destination ${poiId} — hidden POI not yet discovered`);
    
    // Only attempt survey if this is actually a hidden POI
    if (!isHidden) {
      ctx.log("error", `Travel failed: ${travelResp.error.message}`);
      return { success: false, error: travelResp.error.message };
    }

    // A hidden POI only exists in ITS OWN system. If the bot is currently in a
    // different system (e.g. it got pulled away chasing another target), surveying
    // the wrong system would never reveal the POI. Resolve the real system and
    // jump there first so the survey actually finds it.
    const poiSystem = await resolveTargetSystem();
    if (poiSystem && bot.system !== poiSystem) {
      ctx.log("mining", `Hidden POI ${poiName} lives in ${poiSystem} but we are in ${bot.system} — jumping there to scan`);
      const arrived = await navigateToSystem(ctx, poiSystem, navOpts ?? { fuelThresholdPct: 40, hullThresholdPct: 30 });
      if (!arrived) {
        ctx.log("error", `Failed to reach ${poiSystem} to scan for hidden POI ${poiName}`);
        return { success: false, error: "failed to reach target system" };
      }
      await bot.refreshLocation();
    }

    // Survey the (correct) system to reveal the hidden POI
    const surveySuccess = await surveySystemForHiddenPois(ctx);
    if (!surveySuccess) {
      return { success: false, error: "survey failed" };
    }

    // Retry travel after survey
    ctx.log("mining", `Retrying travel to hidden POI ${poiName} after survey...`);
    const retryResp = await runLibCommand(bot.commands.spacemolt.travel({ id: poiId }));

    // Check for battle notifications on retry
    if (retryResp.notifications && Array.isArray(retryResp.notifications)) {
      const battleState: BattleState = {
        inBattle: false,
        battleId: null,
        battleStartTick: null,
        lastHitTick: null,
        isFleeing: false,
      };
      const battleDetected = await handleBattleNotifications(ctx, retryResp.notifications, battleState);
      if (battleDetected) {
        ctx.log("error", "Battle detected during retry travel - fleeing!");
        return { success: false, error: "battle detected" };
      }
    }

    // CRITICAL: Check for battle interrupt error on retry
    if (retryResp.error && (retryResp.error.code === "battle_interrupt" ||
        retryResp.error.message.toLowerCase().includes("interrupted by battle") ||
        retryResp.error.message.toLowerCase().includes("interrupted by combat"))) {
      ctx.log("combat", `Travel retry interrupted by battle! ${retryResp.error.message} - fleeing!`);
      await fleeFromBattle(ctx);
      return { success: false, error: "battle detected" };
    }

    if (!retryResp.error || retryResp.error.message.includes("already")) {
      bot.poi = poiId;
      ctx.log("mining", `Successfully traveled to hidden POI ${poiName} after survey`);
      return { success: true };
    } else {
      ctx.log("error", `Failed to travel to hidden POI even after survey: ${retryResp.error.message}`);
      return { success: false, error: retryResp.error.message };
    }
  }
  
  // Some other travel error
  ctx.log("error", `Travel failed: ${travelResp.error.message}`);
  return { success: false, error: travelResp.error.message };
}

/** Detect deep core mining capability and log it. */
async function logDeepCoreCapability(ctx: RoutineContext, fieldTestActive: boolean = false): Promise<void> {
  const deepCoreCap = await getDeepCoreCapability(ctx, fieldTestActive);
  if (deepCoreCap.hasScanner || deepCoreCap.hasExtractor) {
    const parts: string[] = [];
    if (deepCoreCap.hasScanner) parts.push("survey scanner");
    if (deepCoreCap.hasExtractor) parts.push("deep core extractor");
    ctx.log("mining", `Deep core equipment detected: ${parts.join(" + ")}`);
    if (fieldTestActive) {
      if (deepCoreCap.canMineHidden) {
        ctx.log("mining", "Deep core mining capability: EXTRACTOR ONLY (field_test mission active - using directional jump method)");
      } else {
        ctx.log("warn", "Deep core mining INCOMPLETE: missing extractor");
      }
    } else {
      if (deepCoreCap.canMineHidden) {
        ctx.log("mining", "Deep core mining capability: FULL (can mine hidden POIs)");
      } else if (deepCoreCap.canMineVisibleDeepCore) {
        ctx.log("mining", "Deep core mining capability: LIMITED (extractor only - visible deep core POIs only)");
      } else {
        if (!deepCoreCap.hasScanner) ctx.log("warn", "Deep core mining INCOMPLETE: missing survey scanner");
        if (!deepCoreCap.hasExtractor) ctx.log("warn", "Deep core mining INCOMPLETE: missing extractor");
      }
    }
  }
}

/** Get expected mining type for a resource ID. */
function getMiningTypeForResource(resourceId: string): "ore" | "gas" | "ice" | "radioactive" {
  const lower = resourceId.toLowerCase();

  // Radioactive resources
  if (lower.includes("polonium") || 
      lower.includes("radium") || 
      lower.includes("uranium") || 
      lower.includes("thorium")) {
    return "radioactive";
  }

  // Gas resources (including legacy names like compressed_hydrogen)
  if (lower.includes("gas") ||
      lower.includes("hydrogen") ||
      lower.includes("helium") ||
      lower.includes("argon") ||
      lower.includes("neon") ||
      lower.includes("chlorine") ||
      lower.includes("nitrogen") ||
      lower.includes("oxygen") ||
      lower.includes("compressed_")) {
    return "gas";
  }

  // Ice resources
  if (lower.includes("ice") || lower.includes("frost") || lower.includes("cryo") || lower.includes("water_ice")) {
    return "ice";
  }

  // Default to ore
  return "ore";
}

/** Pick target resource based on quota deficits, considering power constraints. Returns the resource ID with biggest deficit that has viable locations. */
export function pickTargetFromQuotas(
  quotas: Record<string, number>,
  factionStorage: Array<{ itemId: string; quantity: number }>,
  miningType: "ore" | "gas" | "ice" | "radioactive",
  mapStore: any,
  totalMiningPower: number = 0,
  jettisonOres: string[] = [],
  hasModulatedMiningLaser?: boolean,
  allowFrontier: boolean = false,
  allowFactionGateFrontier: boolean = false,
  canMineDeepCoreOnly: boolean = false,
): string {
  const jettisonSet = new Set(jettisonOres.map(o => o.toLowerCase()));
  const entries: Array<{ resourceId: string; deficit: number; current: number; target: number; hasViableLocations: boolean }> = [];

  for (const [resourceId, target] of Object.entries(quotas)) {
    if (target <= 0) continue;
    const current = factionStorage.find(i => i.itemId === resourceId)?.quantity || 0;
    const deficit = target - current;
    if (deficit > 0) {
      if (jettisonSet.has(resourceId.toLowerCase())) continue;
      const rawLocations = mapStore.findOreLocations(resourceId, undefined, false, canMineDeepCoreOnly);
      const hasViableLocations = rawLocations.some((loc: any) => {
        if (loc.isDeepCoreOnly && !canMineDeepCoreOnly) return false;
        // Radioactive miners must not target Frontier systems (wormhole stranding risk).
        if (miningType === "radioactive" && isForbiddenRadioactiveSystem(loc.systemId, allowFrontier, allowFactionGateFrontier)) return false;
        if (shouldEnforceStandardMiningLimits(resourceId, hasModulatedMiningLaser) && totalMiningPower > 0 && loc.supportedPower && loc.supportedPower > 0 && totalMiningPower > loc.supportedPower * 4) {
          return false;
        }
        return true;
      });
      entries.push({ resourceId, deficit, current, target, hasViableLocations });
    }
  }

  // CRITICAL FIX: Only include over-quota ores for cycling if they are NOT over the quota limit
  // and NOT on the jettison list. Mining an ore that's already over quota is pure waste.
  for (const [resourceId, target] of Object.entries(quotas)) {
    if (target <= 0) continue;
    const current = factionStorage.find(i => i.itemId === resourceId)?.quantity || 0;
    const deficit = target - current;
    if (deficit <= 0 && !entries.some(e => e.resourceId === resourceId)) {
      if (current > target) continue;
      if (jettisonSet.has(resourceId.toLowerCase())) continue;
      const rawLocations = mapStore.findOreLocations(resourceId, undefined, false, canMineDeepCoreOnly);
      const hasViableLocations = rawLocations.some((loc: any) => {
        if (loc.isDeepCoreOnly && !canMineDeepCoreOnly) return false;
        if (miningType === "radioactive" && isForbiddenRadioactiveSystem(loc.systemId, allowFrontier, allowFactionGateFrontier)) return false;
        if (shouldEnforceStandardMiningLimits(resourceId, hasModulatedMiningLaser) && totalMiningPower > 0 && loc.supportedPower && loc.supportedPower > 0 && totalMiningPower > loc.supportedPower * 4) {
          return false;
        }
        return true;
      });
      entries.push({ resourceId, deficit, current, target, hasViableLocations });
    }
  }

  if (entries.length === 0) return "";

  const withViable = entries.filter(e => e.hasViableLocations);
  if (withViable.length > 0) {
    // Sort: biggest deficit first among viable locations
    withViable.sort((a, b) => b.deficit - a.deficit);
    return withViable[0].resourceId;
  }

  // No viable locations - return empty
  return "";
}

/**
 * Find the first quota target that has available locations in the map.
 * Returns the resource ID of the first quota ore that can actually be mined.
 * @param excludeTarget - Optional ore ID to exclude from the search (for cycling)
 */
export function findFirstAvailableQuotaTarget(
  quotas: Record<string, number>,
  factionStorage: Array<{ itemId: string; quantity: number }>,
  miningType: "ore" | "gas" | "ice" | "radioactive",
  settings: Awaited<ReturnType<typeof getMinerSettings>>,
  mapStore: any,
  depletionTimeoutMs: number,
  canMineHiddenRadioactive: boolean,
  canMineHiddenIce: boolean,
  canMineHiddenPois: boolean,
  excludeTargets?: string | string[],
  skipPirateSystems?: boolean,
  totalMiningPower?: number,
  botUsername?: string,
  blacklist?: string[],
  botSystem?: string,
  maxJumps?: number,
  hasModulatedMiningLaser?: boolean,
  allowFrontier: boolean = false,
  allowFactionGateFrontier: boolean = false,
  canMineHiddenDeepCore: boolean = false,
  canMineVisibleDeepCore: boolean = false,
): string {
  const excludeSet = new Set<string>();
  if (excludeTargets) {
    const targets = Array.isArray(excludeTargets) ? excludeTargets : [excludeTargets];
    targets.forEach(t => excludeSet.add(t));
  }
  const jettisonSet = new Set(getJettisonListForMiningType(settings, miningType).map(o => o.toLowerCase()));
  const entries: Array<{ resourceId: string; deficit: number; current: number; target: number }> = [];

  for (const [resourceId, target] of Object.entries(quotas)) {
    if (target <= 0) continue;
    if (excludeSet.has(resourceId)) continue;
    const current = factionStorage.find(i => i.itemId === resourceId)?.quantity || 0;
    const deficit = target - current;
    if (deficit > 0) {
      if (jettisonSet.has(resourceId.toLowerCase())) continue;
      entries.push({ resourceId, deficit, current, target });
    }
  }

  // Also include ores with no deficit but still in quotas (for cycling when all quotas are met)
  // But ONLY if they are NOT over quota and NOT on the jettison list
  for (const [resourceId, target] of Object.entries(quotas)) {
    if (target <= 0) continue;
    if (excludeSet.has(resourceId)) continue;
    const current = factionStorage.find(i => i.itemId === resourceId)?.quantity || 0;
    const deficit = target - current;
    if (deficit <= 0 && !entries.some(e => e.resourceId === resourceId)) {
      if (current > target) continue;
      if (jettisonSet.has(resourceId.toLowerCase())) continue;
      entries.push({ resourceId, deficit, current, target });
    }
  }

  if (entries.length === 0) return "";

  // Sort: biggest deficit first, then smallest surplus (closest to deficit)
  entries.sort((a, b) => b.deficit - a.deficit);

  // Check each ore in priority order (biggest deficit first). For every ore we
  // only accept it if it has at least one location that is REACHABLE from our
  // current system WITHOUT routing through a blacklisted system. This makes the
  // picker honour the routing rule: an ore whose only systems are reachable only
  // via a blacklisted system is skipped, and we fall through to the next ore in
  // the quota priority list.
  const effBlacklist = blacklist ?? [];
  const effBotSystem = botSystem ?? "";
  const effMaxJumps = maxJumps ?? 9999;

  for (const entry of entries) {
    const reachable = getReachableOreLocations(
      entry.resourceId,
      miningType,
      effBotSystem,
      effBlacklist,
      effMaxJumps,
      settings,
      depletionTimeoutMs,
      canMineHiddenRadioactive,
      canMineHiddenIce,
      canMineHiddenPois,
      totalMiningPower ?? 0,
      botUsername,
      skipPirateSystems ?? true,
      undefined,
      hasModulatedMiningLaser,
      allowFrontier,
      allowFactionGateFrontier,
      canMineHiddenDeepCore,
      canMineVisibleDeepCore,
    );
    if (reachable.length > 0) {
      return entry.resourceId;
    }
  }

  // No ores have available locations - return empty string
  // This signals to the caller that no targets are available
  // The caller will then try the next ore in the quota list on the next cycle
  return "";
}

/**
 * Route-aware location filter: returns the locations for `oreId` that are
 * actually REACHABLE from `botSystem` WITHOUT passing through a blacklisted
 * system.
 *
 * This is the heart of the targeting rule:
 *   "look up where the ore is → get the route → if it goes through a
 *    blacklisted system, pick the next best system for that ore."
 * A POI sitting in a system that is only reachable via a blacklisted system is
 * treated as unreachable and skipped in favour of another system that holds the
 * same ore (or, if none, the next ore in the quota priority list).
 */
function getReachableOreLocations(
  oreId: string,
  miningType: "ore" | "gas" | "ice" | "radioactive",
  botSystem: string,
  blacklist: string[],
  maxJumps: number,
  settings: Awaited<ReturnType<typeof getMinerSettings>>,
  depletionTimeoutMs: number,
  canMineHiddenRadioactive: boolean,
  canMineHiddenIce: boolean,
  canMineHiddenPois: boolean,
  totalMiningPower: number,
  botUsername: string | undefined,
  skipPirateSystems: boolean,
  excludeSystems?: Set<string>,
  hasModulatedMiningLaser?: boolean,
  allowFrontier: boolean = false,
  allowFactionGateFrontier: boolean = false,
  canMineHiddenDeepCore: boolean = false,
  canMineVisibleDeepCore: boolean = false,
): Array<{
  systemId: string; systemName: string; poiId: string; poiName: string;
  remaining: number; maxRemaining: number; richness: number;
  supportedPower: number; isHidden: boolean; jumps: number; resourceId: string;
}> {
  const jettisonSet = new Set(getJettisonListForMiningType(settings, miningType).map(o => o.toLowerCase()));
  if (jettisonSet.has(oreId.toLowerCase())) return [];

  // Note: findOreLocations uses includeDeepCoreOnly which we set to true so we can filter properly here
  const raw = mapStore.findOreLocations(oreId, blacklist, skipPirateSystems, true);
  const out: any[] = [];

  for (const loc of raw) {
    if (excludeSystems && excludeSystems.has(loc.systemId)) continue;
    const sys = mapStore.getSystem(loc.systemId);
    const poi = sys?.pois.find((p: any) => p.id === loc.poiId);
    if (!poi) continue;
    // Deep-core-only POIs: hidden ones need scanner+extractor, visible ones need extractor.
    if (poi.deep_core_only) {
      if (poi.hidden === true && !canMineHiddenDeepCore) continue;
      if (poi.hidden !== true && !canMineVisibleDeepCore) continue;
    }

    // POI type / hidden-access checks
    if (miningType === "radioactive") {
      // Frontier systems are wormhole-only and can strand the miner.
      if (isForbiddenRadioactiveSystem(loc.systemId, allowFrontier, allowFactionGateFrontier)) continue;
      if (poi.hidden === true && !canMineHiddenRadioactive) continue;
    } else if (miningType === "ice") {
      if (poi.hidden === true && !canMineHiddenIce) continue;
    } else if (miningType === "ore") {
      if (poi.hidden === true && !canMineHiddenPois) continue;
      // Ores only spawn in mineable POI types (asteroid belts/fields/rings).
      // Stars, planets and stations never contain mineable ore — never route there.
      if (poi.hidden !== true && !isOreBeltPoi(poi.type || "")) continue;
    }

    // Depletion (skip if still under lockout)
    if (!settings.ignoreDepletion) {
      const oreEntry = poi?.ores_found?.find((o: any) => o.item_id === oreId);
      const resourceEntry = poi?.resources?.find((r: any) => r.resource_id === oreId);
      if (resourceEntry?.depleted) {
        if (!isDepletionExpired(resourceEntry.depleted_at, depletionTimeoutMs)) continue;
      } else if (oreEntry?.depleted) {
        if (!isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs)) continue;
      }
    }

    // Power compatibility (skip deposits too sparse for our mining power)
    // Modulated mining lasers can adjust to power 1, so they bypass the low-remaining + unknown-power filter
    const hasScanData = loc.minutesSinceScan !== Infinity;
    const lowRemUnknown = shouldEnforceStandardMiningLimits(oreId, hasModulatedMiningLaser) && hasScanData && loc.remaining <= 300 && (!loc.supportedPower || loc.supportedPower <= 0);
    if (lowRemUnknown) continue;
    if (shouldEnforceStandardMiningLimits(oreId, hasModulatedMiningLaser) && settings.preferClosestDeposit !== true && totalMiningPower > 0 && loc.supportedPower > 0 && totalMiningPower > loc.supportedPower * 4) continue;

    // Coordination: skip over capacity systems
    if (settings.enableCoordination && settings.maxBotsPerSystem > 0 && botUsername) {
      if (isSystemOvercrowded(loc.systemId, settings.maxBotsPerSystem, botUsername)) continue;
    }

    // ROUTE REACHABILITY — the key gate. If every path from our current system
    // to this POI's system runs through a blacklisted system, findRoute returns
    // null and the location is unreachable for our purposes.
    if (!botSystem) continue;
    const route = findMiningRoute(botSystem, loc.systemId, blacklist, allowFrontier);
    if (!route) continue;
    const jumps = route.length - 1;
    if (jumps > maxJumps) continue;

    out.push({ ...loc, jumps, resourceId: oreId });
  }
  return out;
}

/** True when every configured quota ore (target>0, not jettisoned) is already at/above its quota. */
function allQuotaOresFull(
  quotas: Record<string, number>,
  factionStorage: Array<{ itemId: string; quantity: number }>,
  jettisonSet: Set<string>,
): boolean {
  const active = Object.entries(quotas).filter(([o, t]) => t > 0 && !jettisonSet.has(o.toLowerCase()));
  if (active.length === 0) return true; // nothing to mine → local mining is acceptable
  return active.every(([o, t]) => (factionStorage.find(i => i.itemId === o)?.quantity || 0) >= t);
}

/**
 * Decide what to do when no reachable target was found for the current mining type.
 * Per the targeting rule, local mining is ONLY acceptable when EVERY quota ore is
 * already at/above its quota. If any quota ore still has a deficit but is simply
 * unreachable (blacklisted / depleted / out of jump range), we deep-sleep and
 * retry on the next cycle instead of mining locally.
 *
 * Returns "local" when the bot should mine locally, "retry" when it should
 * deep-sleep and retry.
 */
async function handleNoReachableTarget(
  ctx: RoutineContext,
  settings: Awaited<ReturnType<typeof getMinerSettings>>,
  miningType: "ore" | "gas" | "ice" | "radioactive",
  totalMiningPower: number,
  blacklist: string[],
  canMineHiddenRadioactive: boolean,
  canMineHiddenIce: boolean,
  botUsername: string | undefined,
  candidateOres: string[],
  quotas: Record<string, number>,
  factionStorage: Array<{ itemId: string; quantity: number }>,
  hasModulatedMiningLaser?: boolean,
  canMineHiddenDeepCore?: boolean,
  canMineVisibleDeepCore?: boolean,
): Promise<"local" | "retry"> {
  const jettisonSet = new Set(getJettisonListForMiningType(settings, miningType).map(o => o.toLowerCase()));
  if (allQuotaOresFull(quotas, factionStorage, jettisonSet)) {
    ctx.log("mining", "All quota ores are at/above their quota — falling back to local mining (rare case)");
    return "local";
  }
  ctx.log("mining", "No reachable target for any deficit quota ore (blacklisted / depleted / out of jump range) — will retry after deep sleep instead of mining locally");
  await reportNoViableTargetsAndDeepSleep(
    ctx, settings, miningType, totalMiningPower, blacklist,
    canMineHiddenRadioactive, canMineHiddenIce, botUsername, candidateOres,
    hasModulatedMiningLaser,
    undefined, undefined, undefined, false, // canMineHiddenPois not needed here
    canMineHiddenDeepCore, canMineVisibleDeepCore
  );
  return "retry";
}

/**
 * Enhanced quota picker that always returns a target, even when all quotas are met.
 * When all quotas are met, picks the resource closest to deficit (smallest surplus).
 * This ensures the miner keeps cycling through ores based on quota priorities.
 * Also verifies the target has viable locations for the miner's power level.
 */
function pickTargetFromQuotasOrClosest(
  quotas: Record<string, number>,
  factionStorage: Array<{ itemId: string; quantity: number }>,
  miningType: "ore" | "gas" | "ice" | "radioactive",
  mapStore: any,
  totalMiningPower: number = 0,
  settings?: Awaited<ReturnType<typeof getMinerSettings>>,
  botUsername?: string,
  jettisonOres: string[] = [],
  hasModulatedMiningLaser?: boolean,
  allowFrontier: boolean = false,
  allowFactionGateFrontier: boolean = false,
  canMineDeepCoreOnly: boolean = false,
): { target: string; hasDeficit: boolean } {
  const jettisonSet = new Set(jettisonOres.map(o => o.toLowerCase()));
  const entries: Array<{ resourceId: string; deficit: number; current: number; target: number; hasViableLocations: boolean }> = [];

  for (const [resourceId, target] of Object.entries(quotas)) {
    if (target <= 0) continue;
    const current = factionStorage.find(i => i.itemId === resourceId)?.quantity || 0;
    const deficit = target - current;

    if (jettisonSet.has(resourceId.toLowerCase())) continue;
    if (current > target) continue;

    const rawLocations = mapStore.findOreLocations(resourceId, undefined, false, canMineDeepCoreOnly);
      const hasViableLocations = rawLocations.some((loc: any) => {
        if (loc.isDeepCoreOnly && !canMineDeepCoreOnly) return false;
        if (miningType === "radioactive" && isForbiddenRadioactiveSystem(loc.systemId, allowFrontier, allowFactionGateFrontier)) return false;
        const hasScanData = loc.minutesSinceScan !== Infinity;
        const isLowRemainingWithUnknownPower = shouldEnforceStandardMiningLimits(resourceId, hasModulatedMiningLaser) && hasScanData && loc.remaining <= 300 && (!loc.supportedPower || loc.supportedPower <= 0);
        if (isLowRemainingWithUnknownPower) {
          return false;
        }

      if (shouldEnforceStandardMiningLimits(resourceId, hasModulatedMiningLaser) && settings?.preferClosestDeposit !== true && totalMiningPower && totalMiningPower > 0 && loc.supportedPower && loc.supportedPower > 0 && totalMiningPower > loc.supportedPower * 4) {
        return false;
      }

      if (settings && settings.enableCoordination && settings.maxBotsPerSystem > 0 && botUsername) {
        if (isSystemOvercrowded(loc.systemId, settings.maxBotsPerSystem, botUsername)) {
          return false;
        }
      }

      return true;
    });

    entries.push({ resourceId, deficit, current, target, hasViableLocations });
  }

  // First, try ores with deficit that have viable locations
  const withDeficitAndViable = entries.filter(e => e.deficit > 0 && e.hasViableLocations);
  if (withDeficitAndViable.length > 0) {
    withDeficitAndViable.sort((a, b) => b.deficit - a.deficit);
    return { target: withDeficitAndViable[0].resourceId, hasDeficit: true };
  }
  
  // If no deficit ores have viable locations, check surplus ores for viable locations
  const withSurplusAndViable = entries.filter(e => e.deficit <= 0 && e.hasViableLocations);
  if (withSurplusAndViable.length > 0) {
    withSurplusAndViable.sort((a, b) => a.deficit - b.deficit); // smallest surplus first
    return { target: withSurplusAndViable[0].resourceId, hasDeficit: false };
  }

  // No viable locations - return empty to signal pause
  return { target: "", hasDeficit: false };
}

/** Find appropriate POI based on mining type. */
function findMiningPoi(
  pois: Array<{ id: string; name: string; type: string; hidden?: boolean }>,
  miningType: "ore" | "gas" | "ice" | "radioactive",
  targetResource?: string,
  allowHiddenPois?: boolean,
  depletionTimeoutMs?: number,
  canMineHiddenDeepCore: boolean = false,
  canMineVisibleDeepCore: boolean = false,
  botSystem?: string,
): { id: string; name: string } | null {
  // Filter out deep-core-only POIs that we can't mine
  // Deep-core-only POIs: hidden ones need scanner+extractor, visible ones need extractor.
  pois = pois.filter((poi) => {
    const sysData = mapStore.getSystem(botSystem || poi.id.split("-")[0] || "");
    const storedPoi = sysData?.pois.find((p: any) => p.id === poi.id);
    if (!storedPoi?.deep_core_only) return true;
    if (storedPoi.hidden === true && !canMineHiddenDeepCore) return false;
    if (storedPoi.hidden !== true && !canMineVisibleDeepCore) return false;
    return true;
  });

  const checkOreAvailable = (storedPoi: any, target: string) => {
    if (!target) return true;
    const oreEntry = storedPoi?.ores_found?.find((o: any) => o.item_id === target);
    const resourceEntry = storedPoi?.resources?.find((r: any) => r.resource_id === target);
    
    // CRITICAL FIX: If resources data exists (from get_poi scans), check resources first.
    // Only fall back to ores_found if there's no resources data for this POI.
    // This prevents death loops when the ore is no longer at a POI but mining history exists.
    const hasResourcesData = storedPoi?.resources !== undefined && storedPoi?.resources.length > 0;
    if (hasResourcesData) {
      // We have scan data - ore must be in resources to be available
      if (!resourceEntry) return false;
      // Check resources depletion
      if (!resourceEntry.depleted) return true;
      return isDepletionExpired(resourceEntry.depleted_at, depletionTimeoutMs);
    }
    
    // Fall back to ores_found (from mining history)
    if (!oreEntry) return false;
    if (!oreEntry.depleted) return true;
    return isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs);
  };

if (miningType === "ice") {
    // Ice mining
    if (targetResource) {
      for (const poi of pois) {
        if (isIceFieldPoi(poi.type)) {
          const sysData = mapStore.getSystem(poi.id.split("-")[0] || "");
          const storedPoi = sysData?.pois.find((p: any) => p.id === poi.id);
          if (checkOreAvailable(storedPoi, targetResource)) {
            return { id: poi.id, name: poi.name };
          }
        }
      }
      return null; // No POI with target ore available
    }
    // Fallback: any ice field
    const iceField = pois.find(p => isIceFieldPoi(p.type));
    return iceField ? { id: iceField.id, name: iceField.name } : null;
  } else if (miningType === "radioactive") {
    // Radioactive mining - uses ore belts (and hidden POIs if has deep core extractor)
    if (targetResource) {
      for (const poi of pois) {
        const isOreBelt = isOreBeltPoi(poi.type) || 
                          (poi.name && (poi.name.toLowerCase().includes('belt') || 
                                        poi.name.toLowerCase().includes('mineral field') ||
                                        poi.name.toLowerCase().includes('asteroid')));
        const isMatchingPoi = isOreBelt || (allowHiddenPois && poi.hidden === true);
        if (isMatchingPoi) {
          const sysData = mapStore.getSystem(poi.id.split("-")[0] || "");
          const storedPoi = sysData?.pois.find((p: any) => p.id === poi.id);
          if (checkOreAvailable(storedPoi, targetResource)) {
            return { id: poi.id, name: poi.name };
          }
        }
      }
      return null; // No POI with target ore available
    }
    // Fallback: any ore belt (or hidden POI if available)
    const oreBelt = pois.find(p => {
      const isOreBelt = isOreBeltPoi(p.type) || 
                        (p.name && (p.name.toLowerCase().includes('belt') || 
                                    p.name.toLowerCase().includes('mineral field') ||
                                    p.name.toLowerCase().includes('asteroid')));
      return isOreBelt || (allowHiddenPois && p.hidden === true);
    });
    return oreBelt ? { id: oreBelt.id, name: oreBelt.name } : null;
  } else if (miningType === "ore") {
    // Ore mining - trust map data, only filter by hidden status
    if (targetResource) {
      for (const poi of pois) {
        const isAllowedPoi = !poi.hidden ||
                              (allowHiddenPois && poi.hidden === true) ||
                              (poi.hidden === true && ALLOWED_HIDDEN_POIS_FOR_PARTIAL_MINERS.has(poi.id));
        if (isAllowedPoi) {
          const sysData = mapStore.getSystem(poi.id.split("-")[0] || "");
          const storedPoi = sysData?.pois.find((p: any) => p.id === poi.id);
          if (checkOreAvailable(storedPoi, targetResource)) {
            return { id: poi.id, name: poi.name };
          }
        }
      }
      return null; // No POI with target ore available
    }
    // Fallback: any non-hidden POI (or hidden POI if allowed)
    const orePoi = pois.find(p => {
      return !p.hidden || (allowHiddenPois && p.hidden === true) ||
             (p.hidden === true && ALLOWED_HIDDEN_POIS_FOR_PARTIAL_MINERS.has(p.id));
    });
    return orePoi ? { id: orePoi.id, name: orePoi.name } : null;
  } else {
    // Gas harvesting
    if (targetResource) {
      for (const poi of pois) {
        if (isGasCloudPoi(poi.type)) {
          const sysData = mapStore.getSystem(poi.id.split("-")[0] || "");
          const storedPoi = sysData?.pois.find((p: any) => p.id === poi.id);
          if (checkOreAvailable(storedPoi, targetResource)) {
            return { id: poi.id, name: poi.name };
          }
        }
      }
      return null; // No POI with target gas available
    }
    // Fallback: any gas cloud
    const gasCloud = pois.find(p => isGasCloudPoi(p.type));
    return gasCloud ? { id: gasCloud.id, name: gasCloud.name } : null;
  }
}



// ── Escort signaling ─────────────────────────────────────────

/**
 * Send a coordination signal to escort bots.
 * Uses faction chat by default, can also use local log or file.
 */
async function signalEscort(
  ctx: RoutineContext,
  action: "jump" | "travel" | "dock" | "undock",
  systemId?: string,
  channel: "faction" | "local" | "file" | "chat" = "faction",
): Promise<void> {
  const { bot } = ctx;
  const message = `[ESCORT] ${action}${systemId ? ` ${systemId}` : ""}`;

  if (channel === "faction") {
    await bot.commands.spacemolt_social.chat({ target: "faction", content: message });
  } else if (channel === "local") {
    ctx.log("escort", `Signal: ${message}`);
  } else if (channel === "chat") {
    // Use non-API chat channel for instant coordination
    ctx.sendBotChat?.(message, "escort");
  } else {
    // File-based signaling for cross-bot coordination on same machine
    const { writeFileSync, existsSync, mkdirSync } = await import("fs");
    const { join } = await import("path");
    const escortDir = join(process.cwd(), "data", "escort_signals");
    if (!existsSync(escortDir)) mkdirSync(escortDir, { recursive: true });
    const signalFile = join(escortDir, `${bot.username}.signal`);
    const payload = JSON.stringify({ action, systemId, timestamp: Date.now() });
    safeWriteFileSync(signalFile, payload, Buffer.byteLength(payload, "utf-8"));
    void onCoordinationUpdate("escort", { action, systemId, timestamp: Date.now() });
  }
}

/**
 * Dump all non-fuel cargo at the current station. Used when returning home early due to depletion.
 */
async function dumpCargo(ctx: RoutineContext, settings: Awaited<ReturnType<typeof getMinerSettings>>): Promise<void> {
  const { bot } = ctx;
  await bot.refreshCargo();
  const cargoItems = bot.inventory.filter(i => {
    if (i.quantity <= 0) return false;
    const lower = i.itemId.toLowerCase();
    return !lower.includes("fuel") && !lower.includes("energy_cell");
  });
  if (cargoItems.length === 0) {
    ctx.log("harvesting", "No cargo to deposit");
    return;
  }
  let hadFallback = false;
  for (const item of cargoItems) {
    if (settings.depositMode === "faction") {
      try {
        await bot.commands.spacemolt_storage.deposit({ item_id: item.itemId, quantity: item.quantity, target: "faction" });
      } catch (err) {
        ctx.log("warn", `Faction deposit failed for ${item.name}: ${err instanceof Error ? err.message : String(err)} — falling back to personal storage`);
        try {
          await bot.commands.spacemolt_storage.deposit({ item_id: item.itemId, quantity: item.quantity });
          hadFallback = true;
        } catch (fallbackErr) {
          // The bot is not actually docked (e.g. a stop landed mid-dock). Do not
          // throw — a deposit failure during shutdown must never flip the bot to
          // a red error state. The cargo stays aboard and is retried next cycle.
          ctx.log("warn", `Personal storage fallback also failed for ${item.name}: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)} — keeping cargo aboard`);
        }
      }
    } else {
      try {
        await bot.commands.spacemolt_storage.deposit({ item_id: item.itemId, quantity: item.quantity });
      } catch (err) {
        ctx.log("warn", `Deposit failed for ${item.name}: ${err instanceof Error ? err.message : String(err)} — keeping cargo aboard`);
      }
    }
  }
  const names = cargoItems.map(i => `${i.quantity}x ${i.name}`).join(", ");
  const locationTag = hadFallback ? " to personal storage (fallback)" : "";
  ctx.log("harvesting", `Deposited ${names}${locationTag} — cargo cleared`);
}

/**
 * Cache ship modules at routine start or after death recovery.
 * This avoids repeated get_ship calls that may return incomplete data
 * when the server is still processing (e.g. after a jump timeout).
 * Returns the modules array, or null if detection failed.
 */
async function cacheShipModules(ctx: RoutineContext): Promise<unknown[] | null> {
  const { bot } = ctx;
  const shipResp = await bot.commands.spacemolt.get_ship();
  const shipData = (shipResp.structuredContent as Record<string, unknown> | undefined) ?? {};
  const modules = Array.isArray(shipData.modules) ? shipData.modules : [];
  if (modules.length === 0) {
    ctx.log("warn", "Ship modules not returned from get_ship — server may still be processing");
    return null;
  }
  ctx.log("system", `Cached ${modules.length} ship modules for routine use`);
  return modules;
}

/**
 * Miner resupply: ammo from faction storage, fuel cells, and repair kits.
 * Called when docked at home base to ensure weapons are loaded and supplies are stocked.
 */
async function ensureMinerResupply(ctx: RoutineContext): Promise<void> {
  const { bot } = ctx;

  if (!bot.docked) {
    ctx.log("trade", "Not docked - cannot resupply");
    return;
  }

  const settings = await getMinerSettings();

  if (settings.disableResupply) {
    ctx.log("trade", "Resupply disabled — skipping repair kits, shield charges, and warp devices");
  }

  await bot.refreshLocation();
  await bot.refreshCargo();

  const weapons = await getWeaponModules(ctx);
  ctx.log("debug", `Miner resupply: detected ${weapons.length} weapons`);

  for (const w of weapons) {
    ctx.log("debug", `  Weapon: ${w.name} | ammoType: ${w.ammoType || 'none'} | maxAmmo: ${w.maxAmmo}`);
  }

  const weaponAmmoTypes = new Set<string>();
  for (const w of weapons) {
    if (w.ammoType && w.ammoType !== "none") {
      weaponAmmoTypes.add(w.ammoType);
    }
  }

  let freeSpace = Math.max(0, bot.cargoMax - (bot.cargo || 0));
  if (freeSpace < 5) {
    ctx.log("trade", "Cargo almost full — skipping resupply");
    return;
  }

  const currentRepair = bot.inventory
    .filter(i => i.itemId.toLowerCase().includes("repair_kit"))
    .reduce((sum, i) => sum + (i.quantity || 0), 0);

  const currentFuel = bot.inventory
    .filter(i => i.itemId.toLowerCase().includes("fuel_cell"))
    .reduce((sum, i) => sum + (i.quantity || 0), 0);

  const currentShield = bot.inventory
    .filter(i => i.itemId.toLowerCase().includes("shield_charge"))
    .reduce((sum, i) => sum + (i.quantity || 0), 0);

  const desiredAmmoBoxes = settings.desiredAmmoBoxes ?? -1;
  for (const ammoType of weaponAmmoTypes) {
    let typeAmmoGotten = 0;
    const ammoIndex = catalogStore.getAmmoTypeIndex();
    const possibleAmmo = ammoIndex[ammoType] || [];
    ctx.log("debug", `Catalog ammo options for ${ammoType}: ${possibleAmmo.join(", ") || "none"}`);

    if (possibleAmmo.length === 0) {
      ctx.log("trade", `No catalog options for ${ammoType} — skipping`);
      continue;
    }

    if (desiredAmmoBoxes === 0) {
      ctx.log("trade", `Ammo withdrawal disabled (desiredAmmoBoxes=0) — skipping ${ammoType}`);
      continue;
    }

    const currentAmmoForType = bot.inventory
      .filter(i => possibleAmmo.includes(i.itemId))
      .reduce((sum, i) => sum + (i.quantity || 0), 0);

    const weaponsUsingThisAmmo = weapons.filter(w => w.ammoType === ammoType);
    const maxAmmoForType = weaponsUsingThisAmmo.length > 0
      ? Math.max(...weaponsUsingThisAmmo.map(w => w.maxAmmo || 0))
      : 0;
    let ammoToGet: number;
    if (maxAmmoForType > 50) {
      ammoToGet = Math.max(0, 20 - currentAmmoForType);
    } else if (maxAmmoForType > 0) {
      ammoToGet = Math.max(0, 40 - currentAmmoForType);
    } else {
      ammoToGet = Math.max(0, 30 - currentAmmoForType);
    }

    if (desiredAmmoBoxes > 0) {
      ammoToGet = Math.min(ammoToGet, desiredAmmoBoxes);
    }

    let chosenAmmoId: string | null = null;
    const loadedAmmo = weaponsUsingThisAmmo.find(w => w.loadedAmmoId && possibleAmmo.includes(w.loadedAmmoId));
    if (loadedAmmo && loadedAmmo.loadedAmmoId) {
      chosenAmmoId = loadedAmmo.loadedAmmoId;
      ctx.log("debug", `Preferring currently loaded ammo: ${chosenAmmoId}`);
    } else {
      chosenAmmoId = possibleAmmo[0];
    }

    if (!chosenAmmoId) {
      ctx.log("trade", `No suitable ammo found for ${ammoType} — skipping`);
      continue;
    }

    const ammoOrder = chosenAmmoId && possibleAmmo.includes(chosenAmmoId)
      ? [chosenAmmoId, ...possibleAmmo.filter(a => a !== chosenAmmoId)]
      : possibleAmmo;
    for (const ammoId of ammoOrder) {
      const ammoSize = getItemSize(ammoId);
      let actualQty = Math.min(ammoToGet, Math.floor(freeSpace / ammoSize));
      if (desiredAmmoBoxes > 0) {
        actualQty = Math.min(actualQty, desiredAmmoBoxes - typeAmmoGotten);
      }
      if (actualQty <= 0) {
        continue;
      }

      try {
        await bot.commands.spacemolt_storage.withdraw({ target: "faction", item_id: ammoId, quantity: actualQty });
        ctx.log("trade", `Withdrew ${actualQty} ${ammoId} from faction storage`);
        freeSpace -= actualQty * ammoSize;
        typeAmmoGotten += actualQty;
        break;
      } catch (e) {
        ctx.log("trade", `Failed to withdraw ${ammoId} for ${ammoType}: ${e}`);
      }
    }
  }

  const desiredRepair = settings.desiredRepairKits ?? 12;

  if (!settings.disableResupply) {
    const repairToGet = Math.max(0, desiredRepair - currentRepair);
    if (repairToGet > 0) {
      const kitQty = Math.min(repairToGet, Math.floor(freeSpace / getItemSize("repair_kit")));
      if (kitQty > 0) {
        try {
          await bot.commands.spacemolt_storage.withdraw({ target: "faction", item_id: "advanced_repair_kit", quantity: kitQty });
          ctx.log("trade", `Withdrew ${kitQty} advanced_repair_kit from faction storage`);
          freeSpace -= kitQty * getItemSize("advanced_repair_kit");
        } catch (e) {
          ctx.log("trade", `Failed to withdraw advanced_repair_kit: ${e}`);
        }
      }
    }
  }

  const desiredShield = settings.desiredShieldCharges ?? 20;

  if (!settings.disableResupply) {
    const shieldToGet = Math.max(0, desiredShield - currentShield);
    if (shieldToGet > 0 && freeSpace >= getItemSize("shield_charge")) {
      const shQty = Math.min(shieldToGet, Math.floor(freeSpace / getItemSize("shield_charge")));
      if (shQty > 0) {
        try {
          await bot.commands.spacemolt_storage.withdraw({ target: "faction", item_id: "shield_charge", quantity: shQty });
          ctx.log("trade", `Withdrew ${shQty} shield_charge from faction storage`);
        } catch (e) {
          ctx.log("trade", `Failed to withdraw shield_charge: ${e}`);
        }
      }
    }
  }

  const desiredWarp = settings.desiredEmergencyWarpDevices ?? 3;
  const currentWarp = bot.inventory
    .filter(i => i.itemId.toLowerCase().includes("emergency_warp_device"))
    .reduce((sum, i) => sum + (i.quantity || 0), 0);
  const warpToGet = Math.max(0, desiredWarp - currentWarp);

  if (!settings.disableResupply) {
    if (warpToGet > 0 && freeSpace >= getItemSize("emergency_warp_device")) {
      try {
        await bot.commands.spacemolt_storage.withdraw({ target: "faction", item_id: "emergency_warp_device", quantity: warpToGet });
        ctx.log("trade", `Withdrew ${warpToGet} emergency_warp_device from faction storage`);
      } catch (e) {
        ctx.log("trade", `Failed to withdraw emergency_warp_device: ${e}`);
      }
    }
  }
}

/**
 * Top up fuel cells from faction storage whenever the bot is docked.
 *
 * Faction storage is universal (accessible from ANY station the bot docks at),
 * so this intentionally does NOT require being at the configured home system.
 * Requiring home previously caused bots whose `bot.system` didn't match
 * `homeSystem` while docked to silently undock without their fuel cell reserve
 * even when thousands were available in storage.
 *
 * Preference order: military_fuel_cell (100 fuel / 3 space) → premium_fuel_cell
 * (2 space) → basic fuel_cell (1 space, withdraw extra to compensate).
 * No-op if already at/above the minimum or not docked.
 */
async function ensureFuelCellsStocked(ctx: RoutineContext): Promise<boolean> {
  const { bot } = ctx;
  if (!bot.docked) return false;

  const settings = await getMinerSettings();
  const minFuel = settings.minimumFuelCells;
  if (!minFuel || minFuel <= 0) return true;

  await bot.refreshCargo();
  // Count only REAL fuel cells. Do NOT sniff with itemId.includes("fuel") —
  // that also matches fusion_fuel_rod / reactor_fuel_assembly / fuel_tank etc.,
  // which inflates the reserve count and makes the bot skip topping up even
  // though it is carrying zero actual fuel cells (then it runs out mid-route).
  let fuelInCargo = 0;
  for (const item of bot.inventory) {
    if (isFuelCellItem(item.itemId) && item.quantity > 0) fuelInCargo += item.quantity;
  }
  if (fuelInCargo >= minFuel) return true;

  const cellsNeeded = minFuel - fuelInCargo;
  const cargoMax = bot.cargoMax || 850;
  const cargoUsed = bot.cargo || 0;

  const tryWithdraw = async (itemId: string, mult: number): Promise<boolean> => {
    const spacePer = getItemSize(itemId);
    const qty = Math.min(cellsNeeded * mult, Math.floor((cargoMax - cargoUsed) / spacePer));
    if (qty <= 0) return false;
    try {
      await bot.commands.spacemolt_storage.withdraw({ target: "faction", item_id: itemId, quantity: qty });
      ctx.log("mining", `Withdrew ${qty} ${itemId} from faction storage`);
      return true;
    } catch {
      return false;
    }
  };

  if (await tryWithdraw("military_fuel_cell", 1)) return true;
  if (await tryWithdraw("premium_fuel_cell", 1)) return true;
  if (await tryWithdraw("fuel_cell", 2)) return true;
  ctx.log("warn", `Could not withdraw any fuel cells from faction storage (need ${cellsNeeded} more to reach ${minFuel})`);
  return false;
}

// ── Deep core mining efficiency helpers ───────────────────────────────────

/**
 * Find the best hidden POI for a given ore.
 * Prioritizes hidden POIs with high richness.
 * Radioactive ores ignore the richness floor and always exclude Frontier systems.
 * Returns null if no suitable hidden POI found.
 */
function findBestHiddenPoiForOre(
  oreId: string,
  currentSystem: string,
  currentPoiId: string,
  maxJumps: number,
  ignoreDepletion: boolean,
  depletionTimeoutMs: number,
  minRichness: number = 50, // Only consider POIs with richness >= this
  blacklist: string[] = [], // Systems to exclude (can be empty for cloaked miners)
  excludeFrontier: boolean = false, // Radioactive miners must skip Frontier systems
  allowFrontier: boolean = false, // Pathfinder Drive fitted: Frontier is reachable
  allowFactionGateFrontier: boolean = false, // Faction jump gate: jump-gate Frontier is reachable
  includeDeepCoreOnly: boolean = false,
): { poiId: string; poiName: string; systemId: string; systemName: string; richness: number; remaining: number; jumps: number; isHidden: boolean; supportedPower: number } | null {
  // Radioactive ores are different from deep-core ores: any richness is viable
  // and Frontier systems are off-limits unless a Pathfinder Drive is fitted.
  const radioactiveOre = isRadioactiveOre(oreId);
  const effectiveExcludeFrontier = (excludeFrontier || radioactiveOre) && !allowFrontier;
  const effectiveMinRichness = radioactiveOre ? 0 : minRichness;

  const locations = mapStore.findOreLocations(oreId, blacklist, blacklist.length === 0, includeDeepCoreOnly).filter(loc => {
    // Skip current POI
    if (loc.poiId === currentPoiId && loc.systemId === currentSystem) return false;

    // Frontier systems are wormhole-only and can strand the miner.
    if (effectiveExcludeFrontier && isForbiddenRadioactiveSystem(loc.systemId, allowFrontier, allowFactionGateFrontier)) return false;
    
    // Must be a hidden POI
    const sys = mapStore.getSystem(loc.systemId);
    const poi = sys?.pois.find(p => p.id === loc.poiId);
    if (!poi?.hidden) return false;
    if (poi.deep_core_only && !includeDeepCoreOnly) return false;
    
    return true;
  }).filter(loc => {
    // Skip completely exhausted POIs
    if (loc.remaining !== undefined && loc.remaining <= 0 && loc.maxRemaining !== undefined && loc.maxRemaining > 0) {
      return false;
    }
    if (ignoreDepletion) return true;
    const sys = mapStore.getSystem(loc.systemId);
    const poi = sys?.pois.find(p => p.id === loc.poiId);
    const oreEntry = poi?.ores_found.find(o => o.item_id === oreId);
    if (!oreEntry?.depleted) return true;
    return isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs);
  }).filter(loc => {
    // Only consider high richness POIs (radioactive ores: any richness)
    return loc.richness >= effectiveMinRichness;
  });

  if (locations.length === 0) return null;

  // Score and sort by distance and richness
  const scored = locations
.map(loc => {
       const route = findMiningRoute(currentSystem, loc.systemId, blacklist, allowFrontier);
       return { ...loc, jumps: route ? route.length - 1 : 999 };
     })
     .filter(loc => loc.jumps <= maxJumps)
     .sort((a, b) => {
      // Prefer current system
      if (a.systemId === currentSystem && b.systemId !== currentSystem) return -1;
      if (b.systemId === currentSystem && a.systemId !== currentSystem) return 1;
      // Then by richness (higher is better)
      if (b.richness !== a.richness) return b.richness - a.richness;
      // Then by distance
      return a.jumps - b.jumps;
    });

  if (scored.length === 0) return null;

  const chosen = scored[0];
  const sysData = mapStore.getSystem(chosen.systemId);
  return {
    poiId: chosen.poiId,
    poiName: chosen.poiName,
    systemId: chosen.systemId,
    systemName: sysData?.name || chosen.systemId,
    richness: chosen.richness,
    remaining: chosen.remaining,
    jumps: chosen.jumps,
    isHidden: true,
    supportedPower: chosen.supportedPower,
  };
}

/**
 * Check if all hidden POIs for a given ore are currently depleted (on timer).
 * Returns true if there are hidden POIs but all are on depletion cooldown.
 */
function areAllHiddenPoisDepleted(
  oreId: string,
  currentSystem: string,
  currentPoiId: string,
  ignoreDepletion: boolean,
  depletionTimeoutMs: number,
  allowFrontier: boolean = false,
  allowFactionGateFrontier: boolean = false,
  includeDeepCoreOnly: boolean = false,
): boolean {
  const allHiddenLocations = mapStore.findOreLocations(oreId, undefined, true, includeDeepCoreOnly).filter(loc => {
    // Skip current POI
    if (loc.poiId === currentPoiId && loc.systemId === currentSystem) return false;

    // Radioactive miners must not count Frontier systems as available.
    if (isRadioactiveOre(oreId) && isForbiddenRadioactiveSystem(loc.systemId, allowFrontier, allowFactionGateFrontier)) return false;
    
    // Must be a hidden POI
    const sys = mapStore.getSystem(loc.systemId);
    const poi = sys?.pois.find(p => p.id === loc.poiId);
    if (!poi?.hidden) return false;
    if (poi.deep_core_only && !includeDeepCoreOnly) return false;
    
    return true;
  });

  if (allHiddenLocations.length === 0) return false; // No hidden POIs exist

  // Check if ALL of them are depleted and not expired
  const allDepleted = allHiddenLocations.every(loc => {
    // Skip completely exhausted POIs (0 remaining)
    if (loc.remaining !== undefined && loc.remaining <= 0 && loc.maxRemaining !== undefined && loc.maxRemaining > 0) {
      return true; // Consider as "depleted"
    }
    if (ignoreDepletion) return false;
    const sys = mapStore.getSystem(loc.systemId);
    const poi = sys?.pois.find(p => p.id === loc.poiId);
    const oreEntry = poi?.ores_found.find(o => o.item_id === oreId);
    if (!oreEntry?.depleted) return false;
    return !isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs);
  });

  return allDepleted;
}

// ── Home-station return helper ─────────────────────────────────
/**
 * Find which system a given POI belongs to by scanning the map store.
 * Returns the system ID, or null if the POI is not in any known system.
 */
function findSystemContainingPoi(poiId: string): string | null {
  if (!poiId) return null;
  for (const sys of mapStore.getSystems()) {
    if (sys.pois && sys.pois.some((p: { id?: string }) => p.id === poiId)) {
      return sys.id;
    }
  }
  return null;
}

/**
 * Travel to the configured home station and dock there.
 *
 * Unlike the old behavior, this does NOT use homeSystem as a loose system
 * specification and then fall back to "the first station in that system".
 * Instead it relies entirely on the exact homeStation POI selected in the
 * miner settings. It navigates to the system containing homeStation (derived
 * from the map store, not a user-set system spec), then travels to the exact
 * homeStation POI and docks — mirroring the GOTO routine's exact-destination
 * approach. There is zero fallback to any other station.
 *
 * Returns true when docked at the configured home station.
 */
async function returnHomeAndDock(
  ctx: RoutineContext,
  settings: Awaited<ReturnType<typeof getMinerSettings>>,
  homeStation: string,
  homeSystem: string | null,
  navOpts: FrontierNavOpts & { blacklist: string[] },
  frontierCfg: FrontierTravelConfig,
): Promise<boolean> {
  const { bot } = ctx;

  if (!homeStation) {
    ctx.log("error", "No home station configured — cannot return home");
    return false;
  }

  // Resolve the system containing the home station from the map store.
  // homeSystem is a derived navigation hint (from homeStation), not a user spec.
  const resolvedHomeSystem = homeSystem || findSystemContainingPoi(homeStation);
  if (!resolvedHomeSystem) {
    ctx.log("error", `Home station "${homeStation}" not found in any known system — cannot return home`);
    return false;
  }

  const homeArrived = await travelToSystemSmart(ctx, resolvedHomeSystem, navOpts, frontierCfg);
  if (!homeArrived) {
    ctx.log("error", `Failed to return to home system ${resolvedHomeSystem} — will retry next cycle`);
    return false;
  }
  await bot.refreshLocation();

  // Travel to the exact home station POI (GOTO pattern — exact station, not first available)
  const { pois } = await getSystemInfo(ctx);
  const targetStation = pois.find((p) => isStationPoi(p) && p.id === homeStation);
  if (!targetStation) {
    ctx.log("error", `Configured home station "${homeStation}" not found in ${resolvedHomeSystem} — cannot return home`);
    return false;
  }

  ctx.log("mining", `Returning home to configured station ${targetStation.name} (${targetStation.id}) in ${resolvedHomeSystem}`);

  // If already docked at a station that is NOT the configured home station,
  // undock first so ensureDocked actually travels to the correct station.
  if (bot.docked) {
    const { pois: curPois } = await getSystemInfo(ctx);
    const curPoi = curPois.find((p) => p.id === bot.poi);
    if (curPoi && curPoi.id !== homeStation) {
      ctx.log("mining", `Already docked at ${curPoi.name} (${curPoi.id}) — undocking to travel to configured home station`);
      await bot.commands.spacemolt.undock();
      await bot.refreshLocation();
    }
  }

  // Travel to the exact home station
  if (bot.poi !== homeStation) {
    ctx.log("travel", `Traveling to ${targetStation.name}...`);
    const travelResp = await bot.exec("travel", { target_poi: homeStation });
    if (travelResp.error && !travelResp.error.message.includes("already")) {
      ctx.log("error", `Travel to home station failed: ${travelResp.error.message}`);
      return false;
    }
    // Verify travel succeeded by checking position
    await bot.refreshLocation();
    if (bot.poi !== homeStation) {
      ctx.log("error", `Travel to home station failed: not at target ${homeStation} (currently at ${bot.poi})`);
      return false;
    }
  }

  // Dock at home station (strict target — must be the exact configured station)
  const docked = await ensureDocked(ctx, true, 0, { targetStationId: homeStation, strictTarget: true });
  if (!docked) {
    ctx.log("error", "Failed to dock at home station — routine cancelled");
    return false;
  }

  return true;
}

// ── Miner routine ────────────────────────────────────────────

export const minerRoutine: Routine = async function* (ctx: RoutineContext) {
  const { bot } = ctx;

  await bot.refreshStatus();

  // ── CRITICAL FIX: Check if bot is mid-transit after client restart ──
  // If the client restarted while jumping/traveling, bot.system may be "unknown"
  // and ore routing will fail. Wait for the in-flight transit to complete first.
  await bot.refreshPOI();
  if (bot.inTransit) {
    ctx.log("travel", `Bot is already in transit (${bot.transitType}) after restart — waiting for completion before mining`);
    const transitCompleted = await waitForTransitCompletion(ctx, 180);
    if (!transitCompleted) {
      ctx.log("error", "Transit did not complete within timeout — cannot start mining safely");
      yield "error";
      return;
    }
    await bot.refreshLocation();
  }

  const settings0 = await getMinerSettings(bot.username);
  const homeStation = settings0.homeStation;
  const homeSystem = homeStation ? (findSystemContainingPoi(homeStation) || bot.system) : "";
  const cargoThresholdRatio = settings0.cargoThreshold / 100;

  // ── Combat-fleet escort check (once at startup) ──
  // Systems on the combat-fleet blacklist (permanent big-bad-repeater ambushes)
  // are off limits to a solo miner. They unlock only when this miner is in a
  // fleet that contains a `Combat Drone NNN` member (001-999).
  let hasCombatEscort = false;
  try {
    const fleet = await fleetStatus(ctx);
    hasCombatEscort = hasCombatDroneMember(fleet);
    if (hasCombatEscort) {
      const drones = (fleet?.members || []).map((m) => m.username).filter((n) => /^Combat Drone \d{3}$/i.test((n || "").trim()));
      ctx.log("mining", `Combat Drone escort detected in fleet (${drones.join(", ")}) — combat-fleet-only systems unlocked`);
    } else if (getCombatFleetBlacklist().length > 0) {
      ctx.log("mining", `No Combat Drone escort in fleet — ${getCombatFleetBlacklist().length} combat-fleet-only system(s) stay blacklisted`);
    }
  } catch (e) {
    ctx.log("warn", `Failed to check fleet for a Combat Drone escort: ${e}`);
  }

  // Register chat handler for escort queries
  const chatChannel = getBotChatChannel();
  const chatHandler = (message: BotChatMessage) => {
    if (message.channel === "escort" && message.recipients.includes(bot.username) && message.content === "QUERY_LOCATION") {
      chatChannel.send({ sender: bot.username, recipients: [message.sender], channel: "escort", content: `LOCATION: ${bot.system}` });
      ctx.log("escort", `Responded to location query: ${bot.system}`);
    }
  };
  chatChannel.onMessage(bot.username, chatHandler);

  // ── CRITICAL FIX: Check cargo after client restart/timeout before anything else ──
  // If cargo is full at routine start, return home to deposit immediately
  const startCargoFill = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
  if (startCargoFill >= cargoThresholdRatio) {
    ctx.log("mining", `Cargo full (${Math.round(startCargoFill * 100)}%) at routine start — returning home to deposit before mining`);
    yield "return_home";
    yield "pre_return_fuel";
    const startupFueled = await ensureFueled(ctx, settings0.refuelThreshold);
    if (!startupFueled) {
      const { pois: startupPois } = await getSystemInfo(ctx);
      const startupStation = findStation(startupPois);
      if (startupStation) {
        await refuelAtStation(ctx, startupStation, settings0.refuelThreshold);
      }
    }
    const startupBlacklist = getMiningBlacklist({ routineName: bot.routineName, username: bot.username }, settings0, bot.isCloaked === true, bot.hasPathfinderDrive === true, hasCombatEscort);
    const startupFrontierCfg = buildFrontierTravelConfig(settings0, bot.hasPathfinderDrive);
    const homeArrived = await travelToSystemSmart(ctx, homeSystem, {
      fuelThresholdPct: settings0.refuelThreshold,
      hullThresholdPct: settings0.repairThreshold,
      blacklist: startupBlacklist,
    }, startupFrontierCfg);
    if (homeArrived) {
      const docked = await returnHomeAndDock(ctx, settings0, homeStation, homeSystem, {
        fuelThresholdPct: settings0.refuelThreshold,
        hullThresholdPct: settings0.repairThreshold,
        blacklist: startupBlacklist,
      }, startupFrontierCfg);
      if (docked) {
        await dumpCargo(ctx, settings0);
      await bot.refreshCargo();
      const remainingCargo = bot.inventory.filter(
        i => i.quantity > 0 && !i.itemId.toLowerCase().includes("fuel") && !i.itemId.toLowerCase().includes("energy_cell")
      );
      if (remainingCargo.length > 0) {
        const itemsLeft = remainingCargo.map(i => `${i.quantity}x ${i.name}`).join(", ");
        ctx.log("error", `Cargo deposit FAILED — items still in cargo: ${itemsLeft}`);
        await ctx.sleep(5000);
      } else {
        ctx.log("mining", "Cargo deposited at startup — ready to begin mining");
      }
      await tryRefuel(ctx, { skipApprovedCheck: true });
      }
    } else {
      ctx.log("error", "Failed to return home at startup — will continue and attempt to deposit later");
    }
  }

   // ── Cache ship modules at routine start ──
   // This avoids repeated get_ship calls that may return incomplete data
   // when the server is still processing (e.g. after a jump timeout).
    let cachedModules: unknown[] | null = await cacheShipModules(ctx);

    // CRITICAL FIX: If modules are empty at startup, wait and retry a few times
   // This handles the case where get_ship returns empty data due to server lag
   if (!cachedModules || cachedModules.length === 0) {
     ctx.log("warn", "Ship modules empty at startup — waiting for server to process...");
     let retryCount = 0;
     const maxRetries = 5;
     while ((!cachedModules || cachedModules.length === 0) && retryCount < maxRetries) {
       await ctx.sleep(2000);
       cachedModules = await cacheShipModules(ctx);
       retryCount++;
     }
     if (!cachedModules || cachedModules.length === 0) {
       ctx.log("error", `Failed to get ship modules after ${maxRetries} retries — cannot determine mining type`);
       yield "error";
       return;
     }
   }

// ── Flock heartbeat tracking (persists across cycles) ──
    let lastFlockHeartbeat = 0;
    let lastFlockStateUpdate = 0;

    // ── Pathfinder Drive detection ──
    // A fitted Pathfinder Drive is a deliberate signal that this miner is meant
    // to work in the Frontier. Refresh the capability flag once at startup so
    // frontier systems unlock (blacklist bypass) and pathfinder crossings are
    // enabled for the whole run.
    try {
      await bot.refreshShipMods();
    } catch (e) {
      ctx.log("warn", `Failed to refresh ship modules for Pathfinder detection: ${e}`);
    }
    if (bot.hasPathfinderDrive) {
      ctx.log("mining", "Pathfinder Drive detected — Frontier systems unlocked for this miner");
    }

    // ── Escort location broadcast tracking ──
    let lastEscortLocationBroadcast = 0;

   // ── CRITICAL FIX: Refresh faction storage at startup for accurate quota checks ──
    ctx.log("miner", "Refreshing faction storage at startup...");
    await bot.refreshFactionStorage();

    // ── Wait for map to be seeded if needed ──
   // The galaxy map is seeded asynchronously from the public API.
   // If the map is empty, we need to wait for it to be populated.
   if (!mapStore.isMapSeeded()) {
     ctx.log("mining", "Map not yet seeded - waiting for galaxy map data...");
     let waitCount = 0;
     while (!mapStore.isMapSeeded() && waitCount < 10) {
       await ctx.sleep(2000);
       waitCount++;
     }
     if (!mapStore.isMapSeeded()) {
       ctx.log("warn", "Map still not seeded after waiting - will rely on exploration data");
     } else {
       ctx.log("mining", "Map seeded successfully - continuing with mining");
     }
   }

   // ── Mining session recovery ──
   const activeSession = getActiveMiningSession(bot.username);
    let recoveredSession: MiningSession | null = null;
  let sessionWasReturningHome = false;
  // Last time we refreshed our coordination registration (heartbeat) while resuming a session
  let lastCoordinationHeartbeat = 0;
  if (activeSession) {
    ctx.log("mining", `Found incomplete mining session: ${activeSession.targetResourceName} (${activeSession.state})`);
    
    // CRITICAL FIX: Track if the session was in returning_home state
    // This is needed to properly resume after client restart/timeouts
    sessionWasReturningHome = activeSession.state === "returning_home";
    
    // Validate session - check if target resource is still valid
    if (activeSession.targetResourceId) {
      const sessionDeepCoreCap = await getDeepCoreCapability(ctx, await hasFieldTestMission(ctx));
      const locations = mapStore.findOreLocations(activeSession.targetResourceId, [], true, sessionDeepCoreCap.canMineVisibleDeepCore);
      if (locations.length > 0) {
        // Also check if we have equipment for this resource type
        const sessionMiningType = getMiningTypeForResource(activeSession.targetResourceId);
        const hasEquipment = await hasEquipmentForMiningType(ctx, sessionMiningType, cachedModules || undefined);
        if (!hasEquipment) {
          ctx.log("error", `Session invalid: no equipment for ${sessionMiningType} mining (${activeSession.targetResourceName}) — abandoning`);
          await failMiningSession(bot.username, "No equipment for resource type");
          recoveredSession = null;
        } else {
          // Check if bot is at the expected location for the session
          if (bot.system !== activeSession.targetSystemId || bot.poi !== activeSession.targetPoiId) {
            ctx.log("warn", `Session location mismatch: bot at ${bot.system}-${bot.poi}, session expects ${activeSession.targetSystemId}-${activeSession.targetPoiId} — abandoning`);
            await failMiningSession(bot.username, "Location mismatch after restart");
          } else {
            ctx.log("mining", `Session validated: ${activeSession.targetResourceName} still available in map`);
            recoveredSession = activeSession;
          }
        }
      } else {
        ctx.log("error", `Session invalid: ${activeSession.targetResourceName} no longer in map - abandoning`);
        await failMiningSession(bot.username, "Target resource no longer in map");
      }
    } else {
      ctx.log("error", "Session invalid: no target resource - abandoning");
      await failMiningSession(bot.username, "No target resource");
    }
}

    // ── Startup: if we spawned in the field with inadequate fuel cells, go home first ──
    // It's far better to spend the fuel to return home and restock than to strand
    // ourselves and wait for a rescue bot that would only send us home anyway.
    if (!bot.docked) {
      await bot.refreshCargo();
      const startupFuelCells = getCargoFuelCells(bot);
      const returnHomeThreshold = settings0.returnHomeOnFuelCellsRemaining ?? 2;
      // Threshold 0 disables this check (same `> 0` guard as the main-loop
      // low-fuel-cells check): with 0 cells aboard and threshold 0,
      // `cells <= threshold` would otherwise always be true (0 <= 0) and the
      // miner would fly home on every startup.
      const needsRestock = returnHomeThreshold > 0 && startupFuelCells.cells <= returnHomeThreshold;
      if (needsRestock) {
        const adequacy = await checkFuelCellAdequacy(ctx, homeSystem, homeSystem, bot);
        ctx.log("mining", `Started in the field with low fuel cells (${startupFuelCells.summary}) — ${adequacy.reason} — returning to home system ${homeSystem} to stock up before mining`);
        try {
          const startupFrontierCfg = buildFrontierTravelConfig(settings0, bot.hasPathfinderDrive);
          const startupBlacklist = getMiningBlacklist({ routineName: bot.routineName, username: bot.username }, settings0, bot.isCloaked === true, bot.hasPathfinderDrive === true, hasCombatEscort);
          const wentHome = await travelToSystemSmart(ctx, homeSystem, {
            fuelThresholdPct: settings0.refuelThreshold,
            hullThresholdPct: settings0.repairThreshold,
            blacklist: startupBlacklist,
          }, startupFrontierCfg);
          if (wentHome) {
            const docked = await returnHomeAndDock(ctx, settings0, homeStation, homeSystem, {
              fuelThresholdPct: settings0.refuelThreshold,
              hullThresholdPct: settings0.repairThreshold,
              blacklist: startupBlacklist,
            }, startupFrontierCfg);
            if (docked) {
              ctx.log("mining", "Returned home and docked — running normal home-station startup routine");
              const stocked = await ensureFuelCellsStocked(ctx);
              if (!stocked) {
                ctx.log("warn", "Could not restock fuel cells at home station during startup — check faction storage / resupply settings");
              }
            } else {
              ctx.log("error", "Failed to dock at home station for fuel cells — will continue and hope a rescue reaches us");
            }
          } else {
            ctx.log("error", `Failed to navigate home for fuel cells — will continue and hope a rescue reaches us`);
          }
        } catch (e) {
          ctx.log("error", `Error returning home for fuel cells: ${e} — continuing`);
        }
      }
    }

    // ── Startup: accept missions ──
    if (settings0.enableMissions) {
      await completeActiveMissions(ctx);
      await checkAndAcceptMinerMissions(ctx);
    }

    // ── Startup: unload cargo if docked at home with existing cargo ──
    if (bot.docked && bot.system === homeSystem) {
      await bot.refreshCargo();
      const nonFuelCargo = bot.inventory.filter(
        i => i.quantity > 0 && !i.itemId.toLowerCase().includes("fuel") && !i.itemId.toLowerCase().includes("energy_cell")
      );
      if (nonFuelCargo.length > 0) {
        ctx.log("mining", `Startup: found ${nonFuelCargo.length} cargo items docked at home — unloading`);
        await dumpCargo(ctx, settings0);
      }
    }

// ── Startup: Enable cloaking if configured and module available ──
    // Best practice: manually undock before cloaking to have full control over state
    // This avoids race conditions with auto-undock and ensures we can re-dock for resupply
    let wasCloakingAttempted = false;
    if (settings0.enableCloak && bot.docked && !bot.isCloaked) {
      ctx.log("mining", "Manually undocking before cloaking to control state...");
      await bot.commands.spacemolt.undock();
      bot.docked = false;
      await ctx.sleep(500);
      await bot.refreshShip();
    }
    
    if (settings0.enableCloak) {
      const cloaked = await enableCloakingIfPossible(ctx, cachedModules);
      if (cloaked) {
        ctx.log("mining", "Cloaking enabled - bot is now invulnerable to attacks");
        wasCloakingAttempted = true;
      }
    }

    // ── Startup: Refuel if actually docked ──
    // Cloaking does NOT mean the bot is docked — a cloaked miner can be in the field.
    // Only run startup refuel when bot.docked is actually true.
    if (bot.docked) {
      ctx.log("mining", "Bot is docked - checking fuel at startup");
      await tryRefuel(ctx, { skipApprovedCheck: true });
    }

    // ── Startup: Ensure ammo loaded for miners with weapons (if docked) ──
    // Miner ships often have weapons that need ammo loaded before combat
    // When docked at home system, also withdraw ammo from faction storage
    if (wasCloakingAttempted && homeSystem && bot.system === homeSystem && !bot.docked) {
      ctx.log("mining", "Re-docking at home station for resupply after cloaking");
      try {
        await bot.commands.spacemolt.dock();
        bot.docked = true;
        ctx.log("mining", "Re-docked at home station");
      } catch { /* dock failed */ }
    }

    // CRITICAL FIX: Refuel after re-docking (the earlier tryRefuel at line 2351 ran while
    // the bot was undocked/cloaked and could not actually refuel). Now that we're back
    // docked, attempt refuel again so the miner doesn't leave home base with empty tanks.
    if (bot.docked) {
      await tryRefuel(ctx, { skipApprovedCheck: true });
    }

    if (bot.docked) {
      const weapons = await getWeaponModules(ctx);
      if (weapons.length > 0) {
        ctx.log("mining", `Startup: checking ammo for ${weapons.length} weapon(s) at dock`);
        
        if (bot.system === homeSystem) {
          await ensureMinerResupply(ctx);
        }
        
        const hasAmmo = await ensureAmmoLoaded(ctx, 5, 3, 1, 25);
        if (!hasAmmo) {
          ctx.log("warn", "Startup: low on weapon ammo — will resupply at station");
        }
      }
    }

    // Systems we've tried to navigate to this run but couldn't reach (blacklisted
    // route / unreachable). When navigation to a target fails we add it here and
    // re-run target selection so the miner picks the next best system/ore instead
    // of falling back to local mining. Cleared whenever a navigation succeeds.
    const excludedNavSystems = new Set<string>();
    const triedAndRejectedTargets = new Set<string>();
    const minerAssistCooldown = new Map<string, number>();

    while (bot.state === "running") {
      // ── Death recovery ──
      const alive = await detectAndRecoverFromDeath(ctx);
      if (!alive) { yield "death_recovery_wait"; await ctx.sleep(30000); continue; }

      // ── Refresh cached ship modules after death recovery ──
      // (modules could change if ship was destroyed and replaced)
      cachedModules = await cacheShipModules(ctx);

      // CRITICAL FIX: If modules are empty after death recovery, wait and retry
      if (!cachedModules || cachedModules.length === 0) {
        ctx.log("warn", "Ship modules empty after death recovery — waiting for server...");
        let retryCount = 0;
        while ((!cachedModules || cachedModules.length === 0) && retryCount < 3) {
          await ctx.sleep(2000);
          cachedModules = await cacheShipModules(ctx);
          retryCount++;
        }
        if (!cachedModules || cachedModules.length === 0) {
          ctx.log("error", "Failed to get ship modules after death recovery — skipping cycle");
          await ctx.sleep(30000);
          continue;
        }
      }

      // ── Compute total mining power for quota target selection ──
        let totalMiningPower = getTotalMiningPower(cachedModules || []);
        const hasModulatedLaser = await hasModulatedMiningLaser(ctx, cachedModules);
        
        if (hasModulatedLaser) {
          totalMiningPower = 1;
          ctx.log("mining", `Modulated Mining Laser detected — overriding equipment total mining power to 1 (was ${getTotalMiningPower(cachedModules || [])})`);
        }
       
       // ── CRITICAL FIX: Early fuel check at start of cycle ──
      // This prevents the miner from starting routine operations with low fuel
      await bot.refreshShip();
      const earlyFuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
      if (earlyFuelPct < settings0.refuelThreshold) {
        ctx.log("system", `Early fuel check: ${earlyFuelPct}% fuel — ensuring fueled before starting cycle`);
        const earlyFueled = await ensureFueled(ctx, settings0.refuelThreshold);
        if (!earlyFueled) {
          ctx.log("error", "Cannot refuel at routine start — waiting 30s before retry");
          await ctx.sleep(30000);
          continue;
        }
      }

      // ── Battle state tracking (per-cycle initialization) ──
      const battleState: BattleState = {
        inBattle: false,
        battleId: null,
        battleStartTick: null,
        lastHitTick: null,
        isFleeing: false,
      };

      const settings = await getMinerSettings(bot.username);
      // Radioactive miners may enter the Frontier when a Pathfinder Drive is fitted.
      const allowFrontier = bot.hasPathfinderDrive === true;
      // Miners without a Pathfinder Drive may still reach Frontier systems that
      // have a permanent faction jump gate (two-way, shows up in find_route).
      const allowFactionGateFrontier = !allowFrontier && settings.enableFactionGateFrontier === true;
      if (await hasModulatedMiningLaser(ctx, cachedModules)) {
        settings.ignoreDepletion = true;
        ctx.log("mining", "Modulated Mining Laser detected — ignoring depletion lockout for this cycle");
      }
      const hasCloak = await hasCloakingModule(ctx, cachedModules);
      const cargoThresholdRatio = settings.cargoThreshold / 100;
      // Get blacklist - use empty only if bot actually has a cloaking module and is cloaked.
      // A fitted Pathfinder Drive unlocks the Frontier (see getMiningBlacklist).
      const blacklist = getMiningBlacklist({ routineName: bot.routineName, username: bot.username }, settings, hasCloak && bot.isCloaked, bot.hasPathfinderDrive === true, hasCombatEscort);
      const safetyOpts: FrontierNavOpts & { blacklist: string[] } = {
        fuelThresholdPct: settings.refuelThreshold,
        hullThresholdPct: settings.repairThreshold,
        skipBlacklist: hasCloak && bot.isCloaked && settings.cloakIgnoreBlacklist,
        ignoreBlacklistWhenCloaked: false,
        blacklist,
      };
      // Frontier travel config for this cycle (auto-enabled when a Pathfinder Drive is fitted).
      const frontierCfg = buildFrontierTravelConfig(settings, bot.hasPathfinderDrive);
      const depletionTimeoutMs = settings.depletionTimeoutHours * 60 * 60 * 1000;

      // ── Early hull/hazard safety check ──
      // The harvest-loop hazard monitor (monitorHazardSafety) only runs once we
      // are actively mining. A miner stuck in the pre-harvest cycle — e.g. the
      // target ore is depleted and we keep `continue`-ing back to the top, or we
      // are repeatedly scavenging — never reaches that monitor. In a radioactive
      // or otherwise hazardous POI that means the hull drains to zero and the
      // ship dies without ever leaving. Check hull here EVERY cycle and bail for
      // home to repair before doing any scavenge/travel work.
      await bot.refreshShip();
      const earlyHullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
      if (earlyHullPct <= settings.repairThreshold && homeSystem && bot.system !== homeSystem) {
        ctx.log("system", `Early hull check: ${earlyHullPct}% hull at/below repair threshold (${settings.repairThreshold}%) — leaving hazard for home to repair`);
        yield "return_home";
        yield "pre_return_fuel";
        const earlyReturnFueled = await ensureFueled(ctx, safetyOpts.fuelThresholdPct);
        if (!earlyReturnFueled) {
          const { pois: earlyPois } = await getSystemInfo(ctx);
          const earlyStation = findStation(earlyPois);
          if (earlyStation) await refuelAtStation(ctx, earlyStation, safetyOpts.fuelThresholdPct);
        }
        const earlyHomeArrived = await travelToSystemSmart(ctx, homeSystem, safetyOpts, frontierCfg);
        if (!earlyHomeArrived) {
          ctx.log("error", "Failed to return home for hull repair — will retry next cycle");
          await ctx.sleep(30000);
          continue;
        }
        const docked = await returnHomeAndDock(ctx, settings, settings.homeStation, homeSystem, safetyOpts, frontierCfg);
        if (!docked) {
          ctx.log("error", "Failed to dock at home station for hull repair — will retry next cycle");
          await ctx.sleep(30000);
          continue;
        }
        await repairShip(ctx);
        ctx.log("mining", "Repaired at home — restarting mining cycle");
        continue;
      }

      // ── Low fuel cells check ──
      // Return home to deposit loot and resupply when fuel cells drop to or below
      // the configured threshold. This is separate from minimumFuelCells, which
      // controls how many cells the miner must carry when leaving the station.
      await bot.refreshCargo();
      const fuelCellCount = getCargoFuelCells(bot).cells;
      if (settings.returnHomeOnFuelCellsRemaining > 0 && fuelCellCount <= settings.returnHomeOnFuelCellsRemaining) {
        ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining — returning home to deposit and resupply`);
        yield "return_home";
        yield "pre_return_fuel";
        const returnFueled = await ensureFueled(ctx, safetyOpts.fuelThresholdPct);
        if (!returnFueled) {
          const { pois: currentPois } = await getSystemInfo(ctx);
          const currentStation = findStation(currentPois);
          if (currentStation) {
            await refuelAtStation(ctx, currentStation, safetyOpts.fuelThresholdPct);
          }
        }
        const homeArrived = await travelToSystemSmart(ctx, homeSystem, safetyOpts, frontierCfg);
        if (!homeArrived) {
          ctx.log("error", "Failed to return to home system — will retry next cycle");
          await ctx.sleep(30000);
          continue;
        }
        const docked = await returnHomeAndDock(ctx, settings, settings.homeStation, homeSystem, safetyOpts, frontierCfg);
        if (!docked) {
          ctx.log("error", "Failed to dock at home station to restock fuel cells — will retry next cycle");
          await ctx.sleep(30000);
          continue;
        }
        const stocked = await ensureFuelCellsStocked(ctx);
        if (!stocked) {
          ctx.log("error", "Could not restock fuel cells at home station — waiting before retry (check faction storage / resupply settings)");
          await ctx.sleep(30000);
          continue;
        }
        ctx.log("mining", "Restocked fuel cells at home — restarting mining cycle");
        continue;
      }

    // ── Flock state heartbeat for leader ──
    // Update flock state file immediately at cycle start if we're the leader
    // This ensures followers always see fresh data, even if the leader is stuck
    if (settings.flockEnabled && settings.flockName && settings.flockRole === "leader") {
      const flockGroup = settings.flockGroups.find(g => g.name === settings.flockName);
      if (flockGroup) {
        const { writeFileSync, existsSync } = await import("fs");
        const { join } = await import("path");
        const flockDir = join(process.cwd(), "data", "flock_signals");
        const flockPath = join(flockDir, `${settings.flockName}.json`);
        
        if (existsSync(flockPath)) {
          try {
            const { readFileSync } = await import("fs");
            const raw = readFileSync(flockPath, "utf-8");
            const existingState = JSON.parse(raw) as FlockState;
            existingState.lastUpdate = Date.now();
            const payload = JSON.stringify(existingState, null, 2);
            safeWriteFileSync(flockPath, payload, Buffer.byteLength(payload, "utf-8"));
          } catch {
            // Ignore errors - the regular flock logic will handle updates
          }
        }
      }
    }

    // ── CRITICAL FIX: Always refresh faction storage at cycle start ──
    // This ensures quota decisions are based on fresh data, not stale cached state
    // Works from anywhere (doesn't require being docked)
    // BUT: Skip if we're in the middle of navigation (not docked, traveling to ore)
    const isTravelingToOre = recoveredSession?.state === "traveling_to_ore";
    if (bot.docked) {
      await bot.refreshFactionStorage();
    } else if (isTravelingToOre) {
      ctx.log("mining", "Skipping faction storage refresh - in travel phase, will refresh after reaching target");
    } else if (bot.system === homeSystem) {
      // At home system but not docked - might be refueling or just passed through
      await bot.refreshFactionStorage();
    }
    // If not docked and not at home and not traveling - use cached data (safe for quota decisions)

    // Top up fuel cells from faction storage before departing.
    // Faction storage is universal, so this runs whenever we're docked (not just at home).
    await ensureFuelCellsStocked(ctx);

    // ── Check for field_test mission (early game mining mission) ──
    const fieldTestActive = await hasFieldTestMission(ctx);
    if (fieldTestActive) {
      ctx.log("mining", "Field test mission detected - mining with extractor only (directional jump method)");
    }

    // ── Deep core equipment detection (log once per cycle) ──
    await logDeepCoreCapability(ctx, fieldTestActive);

    // ── Flock mining integration ──
    let isFlockLeader = false;
    let flockTargetResource = "";
    let flockTargetSystemId = "";
    let flockTargetPoiId = "";
    let flockTargetPoiName = "";
    let flockMiningType: FlockState["miningType"] = "ore";
    let flockPhase: FlockState["phase"] = "gathering";
    let flockGroup: FlockGroupConfig | undefined;

    if (settings.flockEnabled && settings.flockName) {
      flockGroup = settings.flockGroups.find(g => g.name === settings.flockName);

      if (!flockGroup) {
        ctx.log("warn", `Flock group "${settings.flockName}" not found — running solo`);

      } else if (settings.flockRole === "leader") {
        isFlockLeader = true;
        ctx.log("flock", `Flock mode: LEADER of "${settings.flockName}"`);
        
        // Register as leader
        await registerFlockMember(settings.flockName, bot.username, true);
        
        // Determine target from flock group config or personal settings
        const groupMiningType = flockGroup?.miningType ?? settings.miningType;
        let actualMiningType: "ore" | "gas" | "ice" | "radioactive" = "ore";

        if (groupMiningType === "auto") {
          const detected = await detectMiningType(ctx, cachedModules || undefined);
          if (!detected) {
            ctx.log("error", "Cannot determine mining type for flock leader — waiting 30s");
            await ctx.sleep(30000);
            continue;
          }
          actualMiningType = detected;
        } else {
          actualMiningType = groupMiningType as "ore" | "gas" | "ice" | "radioactive";
        }
        
        const groupTarget: string = (() => {
          if (actualMiningType === "ice") return (flockGroup?.targetIce || settings.targetIce || "") as string;
          if (actualMiningType === "ore") return (flockGroup?.targetOre || settings.targetOre || "") as string;
          if (actualMiningType === "radioactive") return (flockGroup?.targetRadioactive || settings.targetRadioactive || "") as string;
          return (flockGroup?.targetGas || settings.targetGas || "") as string;
        })();

        // CRITICAL FIX: Use type-specific system from flock group config if available
        const groupSystem: string = (() => {
          if (actualMiningType === "ice") return (flockGroup?.systemIce || settings.systemIce || "") as string;
          if (actualMiningType === "ore") return (flockGroup?.systemOre || settings.systemOre || "") as string;
          if (actualMiningType === "radioactive") return (flockGroup?.systemRadioactive || settings.systemRadioactive || "") as string;
          return (flockGroup?.systemGas || settings.systemGas || "") as string;
        })();

        flockTargetResource = groupTarget || "";
        flockMiningType = actualMiningType;
        flockPhase = "gathering";

        // Deep core miner restriction for flock leaders: if this miner has deep core equipment,
        // only accept deep core ore targets. Ignore regular ore targets from settings.
        const deepCoreCap = await getDeepCoreCapability(ctx, fieldTestActive);
        if (deepCoreCap.canMineVisibleDeepCore && flockTargetResource && !isDeepCoreOre(flockTargetResource)) {
          ctx.log("flock", `Deep core miner — ignoring regular ore target "${flockTargetResource}", will search for deep core ores`);
          flockTargetResource = "";
        }

        // RADIOACTIVE MINER RESTRICTION: Radioactive miners must mine radioactive ores only
        // They should NEVER fall back to regular ores or gas
        if (actualMiningType === "radioactive" && flockTargetResource && !isRadioactiveOre(flockTargetResource)) {
          ctx.log("flock", `Radioactive miner — ignoring non-radioactive target "${flockTargetResource}", will search for radioactive ores`);
          flockTargetResource = "";
        }

        ctx.log("flock", `Leader target: ${flockTargetResource || "any deep core ore"} (${flockMiningType}) @ ${groupSystem || "any system"}`);
      } else {
        // Follower: read flock state and follow leader's decisions
        const flockState = await readFlockState(settings.flockName);
        
        if (!flockState) {
          ctx.log("flock", `Flock mode: FOLLOWER of "${settings.flockName}" — waiting for leader...`);
          // Check if leader has been inactive for too long (60 seconds stale)
          // If so, return home and wait for fresh leader data
          const statePath = await (await import("path")).join(process.cwd(), "data", "flock_signals", `${settings.flockName}.json`);
          const { existsSync } = await import("fs");
          if (existsSync(statePath)) {
            const { statSync } = await import("fs");
            const fileStat = statSync(statePath);
            const ageMs = Date.now() - fileStat.mtimeMs;
            if (ageMs > 120_000) {
              ctx.log("flock", `Leader state stale (${Math.round(ageMs/1000)}s old) — returning home to wait for fresh coordination`);
              yield "return_home";
              await ensureDocked(ctx);
              await ctx.sleep(10000);
              continue;
            }
          }
          await ctx.sleep(5000);
          continue;
        }
        
        // Check if leader state is too stale (older than 120 seconds - must match readFlockState threshold)
        if (Date.now() - flockState.lastUpdate > 120_000) {
          ctx.log("flock", `Leader state stale (${Math.round((Date.now() - flockState.lastUpdate)/1000)}s) — returning home to wait for fresh coordination`);
          yield "return_home";
          await ensureDocked(ctx);
          await ctx.sleep(10000);
          continue;
        }
        
        // Register as follower
        const registered = await registerFlockMember(settings.flockName, bot.username, false);
        if (!registered) {
          ctx.log("error", "Failed to join flock — state may be stale");
          await ctx.sleep(5000);
          continue;
        }
        
        ctx.log("flock", `Flock mode: FOLLOWER of "${settings.flockName}" (leader: ${flockState.leader})`);
        
        flockTargetResource = flockState.targetResourceId;
        flockTargetSystemId = flockState.targetSystemId;
        flockTargetPoiId = flockState.targetPoiId;
        flockTargetPoiName = flockState.targetPoiName;
        flockMiningType = flockState.miningType;
        flockPhase = flockState.phase;
        
        // Check max members if configured
        if (flockGroup?.maxMembers && flockState.members.length > flockGroup.maxMembers) {
          ctx.log("warn", `Flock "${settings.flockName}" is full (${flockState.members.length}/${flockGroup.maxMembers}) — mining solo`);
          // Continue with solo mining
        } else {
          ctx.log("flock", `Following leader to: ${flockTargetPoiName || flockTargetSystemId || "TBD"} (${flockTargetResource || "any"}, ${flockMiningType})`);
        }

        // RADIOACTIVE MINER RESTRICTION: Radioactive miners must mine radioactive ores only
        // They should NEVER fall back to regular ores or gas
        if (flockMiningType === "radioactive" && flockTargetResource && !isRadioactiveOre(flockTargetResource)) {
          ctx.log("flock", `Radioactive miner — ignoring non-radioactive target "${flockTargetResource}", will mine radioactive ores instead`);
          // Don't clear the target - let the solo mining logic handle finding a radioactive target
        }
      }
    }

    // ── Leader: broadcast heartbeat AND target updates every 30 seconds ──
    // Always broadcast current state to keep followers updated
    // NOTE: This must be AFTER the target variables are declared (below)
    
    // ── Re-evaluate mining type and target from settings each cycle ──
    let miningType: "ore" | "gas" | "ice" | "radioactive" = "ore";
    if (settings.miningType === "auto") {
      const detected = await detectMiningType(ctx, cachedModules || undefined);
      if (!detected) {
        // CRITICAL FIX: Refresh cached modules and try again
        ctx.log("warn", "Mining type detection failed — refreshing cached modules and retrying");
        cachedModules = await cacheShipModules(ctx);
        const retryDetected = await detectMiningType(ctx, cachedModules || undefined);
        if (!retryDetected) {
          ctx.log("error", "Cannot determine mining type even after refreshing modules — please check ship equipment");
          await ctx.sleep(30000);
          continue;
        }
        miningType = retryDetected;
      } else {
        miningType = detected;
      }
   } else {
      miningType = settings.miningType;
    }

    // CRITICAL FIX: Validate miningType against actual ship equipment after resolution.
    // Prevents the miner from looping forever in an impossible mode (e.g. forced "gas" with no gas harvester).
    const detectedFromModules = await detectMiningType(ctx, cachedModules || undefined);
    if (detectedFromModules && detectedFromModules !== miningType) {
      ctx.log("warn", `Resolved miningType="${miningType}" does not match ship equipment (detected: ${detectedFromModules}) — overriding miningType for this cycle`);
      miningType = detectedFromModules;
    }

    // Deep core capability check - needed for target selection
    const deepCoreCap = await getDeepCoreCapability(ctx, fieldTestActive);
    const useDeepCore = deepCoreCap.canMineVisibleDeepCore;
    // Hidden POIs distributed via the faction intel facility are enterable by any
    // ship (verified: a basic Mining Laser II can dock and mine a hidden belt).
    // Only deep-core ORES are equipment-gated, and those are excluded from the ore
    // quota set / filtered by isDeepCoreOre separately — so do not block hidden
    // ore POIs here. Deep-core-designated POIs simply error on mine and are skipped.
    const canMineHiddenPois = true;

    // Check for strip miner (limited to basic ores only)
    const usingStripMiner = await hasStripMiner(ctx, cachedModules || undefined);

    // Radioactive mining: check capability levels
    // Basic: can mine basic rad ores in public areas
    // Enhanced: can mine deep core rad ores in visible POIs
    // Full: can mine rad ores in hidden POIs
    const radioactiveCap = getRadioactiveCapabilityCached(cachedModules || []);
    const canMineBasicRadioactive = miningType === "radioactive" && radioactiveCap.canMineBasicRadioactive;
    const canMineDeepCoreRadioactive = miningType === "radioactive" && radioactiveCap.canMineDeepCoreRadioactive;

    // A radioactive miner with basic gear (rad harvester + lead-lined cargo) can
    // travel to any hidden POI that is already revealed. Only the deep-core
    // radioactive ore (polonium) requires a deep core extractor, which is
    // enforced separately below. This is intentionally NOT gated on deep core
    // equipment: the old "hidden == deep core" assumption predates Frontier
    // systems, where ordinary radioactive ores now spawn in hidden POIs.
    let canMineHiddenRadioactive = canMineBasicRadioactive;

    const moduleStr = cachedModules ? cachedModules.map(m => {
      const obj = typeof m === "object" && m !== null ? m as Record<string, unknown> : {};
      return `${obj.id || ""} ${obj.name || ""} ${obj.type || ""} ${obj.special || ""}`.toLowerCase();
    }).join(" ") : "";
    const hasAnySurveyScanner = moduleStr.includes("survey_scanner") ||
      moduleStr.includes("survey scanner") ||
      moduleStr.includes("deep_core_survey_scanner") ||
      moduleStr.includes("deep core survey scanner") ||
      moduleStr.includes("deep_core_detection");
    // Surveying discovers NEW hidden POIs; only attempt it when a scanner is fitted.
    const canSurveyHiddenRadioactive = miningType === "radioactive" && canMineBasicRadioactive && hasAnySurveyScanner;

    // Debug: log the capability check for troubleshooting
    if (miningType === "radioactive") {
      ctx.log("debug", `Radioactive capability: basic=${radioactiveCap.canMineBasicRadioactive}, deepCore=${radioactiveCap.canMineDeepCoreRadioactive}, hiddenPOI=${canMineHiddenRadioactive}, survey=${canSurveyHiddenRadioactive}`);
    }

    // Debug: log the capability check for troubleshooting
    if (miningType === "radioactive") {
      ctx.log("debug", `Radioactive capability: basic=${radioactiveCap.canMineBasicRadioactive}, deepCore=${radioactiveCap.canMineDeepCoreRadioactive}, hiddenPOI=${canMineHiddenRadioactive}`);
    }

    // Ice mining: check if we can access hidden POIs (requires deep core extractor)
    const hasDeepCoreExtractorForIce = await hasDeepCoreExtractor(ctx);
    const canMineHiddenIce = miningType === "ice" && hasDeepCoreExtractorForIce;

    // Smart target selection: when mining type is auto-detected, only use the
    // matching target field (no cross-type fallback). A gas harvester should
    // never be forced to mine ore just because targetGas is empty.
// When mining type is manually forced, fall back to other targets as backup.
    // CRITICAL: Radioactive miners should NEVER mine regular ores - they must stay in radioactive mode
    // Gas/Ice miners can fall back to other types if their primary target is unavailable
    let targetResource = "";
    let resourceLabel = "";
    const isAutoDetected = settings.miningType === "auto";

    if (miningType === "ice") {
      targetResource = isAutoDetected ? settings.targetIce : (settings.targetIce || settings.targetOre || settings.targetGas);
      resourceLabel = (targetResource === settings.targetGas && targetResource !== "") ? "gas" : (targetResource === settings.targetOre && targetResource !== "" ? "ore" : "ice");
    } else if (miningType === "ore") {
      // If user explicitly set targetOre (even on deep core miner), respect it as global override.
      // This allows mining regular ores in deep-core POIs when targetOre is set.
      // Only fall back to targetDeepCore/quota if targetOre is not set.
      const explicitTargetOre = settings.targetOre && settings.targetOre !== "";
      targetResource = isAutoDetected
        ? (explicitTargetOre ? settings.targetOre : (useDeepCore ? settings.targetDeepCore : settings.targetOre))
        : (explicitTargetOre ? settings.targetOre : ((useDeepCore ? settings.targetDeepCore : settings.targetOre) || settings.targetGas || settings.targetIce));
      resourceLabel = (targetResource === settings.targetGas && targetResource !== "") ? "gas" : (targetResource === settings.targetIce && targetResource !== "" ? "ice" : (targetResource === settings.targetDeepCore && targetResource !== "" ? "deep core" : "ore"));
    } else if (miningType === "radioactive") {
      // Radioactive miners MUST mine radioactive ores only - no fallback to regular ores!
      targetResource = isAutoDetected ? settings.targetRadioactive : settings.targetRadioactive;
      resourceLabel = "radioactive";
    } else {
      // gas
      targetResource = isAutoDetected ? settings.targetGas : (settings.targetGas || settings.targetOre || settings.targetIce);
      resourceLabel = (targetResource === settings.targetOre && targetResource !== "") ? "ore" : (targetResource === settings.targetIce && targetResource !== "" ? "ice" : "gas");
    }

    // Polonium is the deep-core radioactive ore. A radioactive miner without a
    // deep core extractor must not target it; clear it so quota rotation picks
    // uranium, thorium or radium instead.
    if (miningType === "radioactive" && targetResource && isDeepCoreRadioactiveOre(targetResource) && !canMineDeepCoreRadioactive) {
      ctx.log("mining", `Radioactive target ${targetResource} requires a deep core extractor — clearing target`);
      targetResource = "";
    }

    // CRITICAL FIX: If this global target was already rejected this cycle,
    // clear it so we fall back to quota rotation instead of retrying the same ore.
    if (targetResource && triedAndRejectedTargets.has(targetResource)) {
      ctx.log("mining", `Global target "${targetResource}" previously rejected — clearing to try quota rotation`);
      targetResource = "";
    }

    // ── STRIP MINER RESTRICTION ──
    // Strip miners can ONLY mine basic ores (iron/copper) - cannot mine rarer ores
    // If strip miner is equipped and target is not a common ore, override to iron_ore
    if (usingStripMiner && targetResource && !isStripMinerOre(targetResource)) {
      ctx.log("warn", `Strip miner limitation: cannot mine ${targetResource} — overriding to iron_ore`);
      targetResource = "iron_ore";
      resourceLabel = "ore";
    }

    // Log mining configuration (re-checked each cycle)
    if (targetResource) {
      ctx.log("mining", `Target ${resourceLabel}: ${targetResource} (mode: ${settings.miningType})`);
    } else {
      const label = useDeepCore ? "deep core ore" : resourceLabel;
      ctx.log("mining", `Mining any ${label} (no specific target configured)`);
      // Debug: Log what settings were loaded to help diagnose targeting issues
      ctx.log("debug", `Settings loaded: targetOre="${settings.targetOre}", targetGas="${settings.targetGas}", targetIce="${settings.targetIce}", targetRadioactive="${settings.targetRadioactive}"`);
      ctx.log("debug", `System targets: systemOre="${settings.systemOre}", systemGas="${settings.systemGas}", systemIce="${settings.systemIce}", systemRadioactive="${settings.systemRadioactive}"`);
    }

    // ── Select quotas based on mining type ──
    // CRITICAL FIX: Deep core miners should use deepCoreQuotas, not oreQuotas
    // STRIP MINER: Use iron/copper specific quotas (basic ores only)
    let quotas = useDeepCore
      ? settings.deepCoreQuotas
      : (miningType === "ice" ? settings.iceQuotas : (miningType === "ore" ? settings.oreQuotas : (miningType === "radioactive" ? settings.radioactiveQuotas : settings.gasQuotas)));

    // Strip miner restriction: filter quotas to only iron/copper ores
    if (usingStripMiner) {
      const filteredQuotas: Record<string, number> = {};
      for (const [ore, quota] of Object.entries(quotas)) {
        if (isStripMinerOre(ore)) {
          filteredQuotas[ore] = quota;
        }
      }
      if (Object.keys(filteredQuotas).length > 0) {
        quotas = filteredQuotas;
        ctx.log("debug", `Strip miner - using filtered quotas: ${JSON.stringify(quotas)}`);
      }
    }

    // Radioactive miner restriction: only polonium is a deep-core radioactive
    // ore. Basic rad miners can mine uranium, thorium and radium in both visible
    // and hidden POIs, so only polonium is withheld when no deep core extractor
    // is fitted.
    if (miningType === "radioactive" && !canMineDeepCoreRadioactive) {
      const filteredQuotas: Record<string, number> = {};
      for (const [ore, quota] of Object.entries(quotas)) {
        if (!isDeepCoreRadioactiveOre(ore)) {
          filteredQuotas[ore] = quota;
        }
      }
      quotas = filteredQuotas;
      ctx.log("debug", `Radioactive miner without deep core extractor - excluding polonium: ${JSON.stringify(quotas)}`);
    }

    if (useDeepCore) {
      ctx.log("debug", `Deep core mining detected - using deepCoreQuotas: ${JSON.stringify(quotas)}`);
    }

    // DEBUG: Log mining type being used for quota evaluation so we can catch equipment-vs-mode mismatches
    ctx.log("debug", `Quota/mining mode: miningType="${miningType}", useDeepCore=${useDeepCore}, lead_deficit_ore will be filtered by ${miningType} POI check in findOreLocations → findFirstAvailableQuotaTarget`);

    // ── Determine priority target (global target or quota pick) ──
    let hasGlobalTarget = !!targetResource;
    if (hasGlobalTarget) {
      ctx.log("mining", `Global ${resourceLabel} target configured: ${targetResource} — overriding quotas`);
    } else {
      ctx.log("debug", `No global target configured for ${miningType} mining — targetResource is empty (global targetGas="${settings.targetGas}", targetOre="${settings.targetOre}", targetIce="${settings.targetIce}", targetRadioactive="${settings.targetRadioactive}", targetDeepCore="${settings.targetDeepCore}")`);
    }

    // CRITICAL FIX: Always refresh faction storage before quota evaluation
    // (also refreshed above when docked at home, but ensure it's fresh here too)
    let quotaTargetResource = "";
    let quotaHasDeficit = false;
    if (!hasGlobalTarget && Object.keys(quotas).length > 0) {
      await bot.refreshFactionStorage();
      
      // CRITICAL FIX: Always refresh faction storage before quota evaluation
      // (also refreshed above when docked at home, but ensure it's fresh here too)
      await bot.refreshFactionStorage();

      // DEBUG: Show the quota evaluation in lowest-filled (biggest-deficit) order
      // so we can see the miner is genuinely considering each ore before picking.
      {
        const jettisonLower = new Set(getJettisonListForMiningType(settings, miningType).map(j => j.toLowerCase()));
        const quotaEval = Object.entries(quotas)
          .filter(([o, t]) => t > 0 && !jettisonLower.has(o.toLowerCase()))
          .map(([o, t]) => {
            const cur = bot.factionStorage.find(i => i.itemId === o)?.quantity || 0;
            return { o, t, cur, def: t - cur };
          })
          .sort((a, b) => b.def - a.def)
          .map(e => `${e.o}=${e.cur}/${e.t}${e.def > 0 ? ` (deficit ${e.def})` : " (full)"}`);
        ctx.log("debug", `Quota evaluation (lowest-filled first): ${quotaEval.join(", ") || "(no active quotas)"}`);
      }

// When docked at home, use enhanced selection that always picks a target
       // This ensures the miner keeps cycling through ores even when all quotas are met
       if (bot.docked && bot.system === homeSystem) {
             const quotaResult = pickTargetFromQuotasOrClosest(quotas, bot.factionStorage, miningType, mapStore, totalMiningPower, settings, bot.username, getJettisonListForMiningType(settings, miningType), hasModulatedLaser, allowFrontier, allowFactionGateFrontier, useDeepCore);
         quotaTargetResource = quotaResult.target;
         quotaHasDeficit = quotaResult.hasDeficit;
         if (quotaResult.target) {
           if (quotaHasDeficit) {
             ctx.log("mining", `Quota pick: ${quotaResult.target} (has deficit)`);
           } else {
             ctx.log("mining", `Quota cycling: ${quotaResult.target} (all met, smallest surplus)`);
           }
           // pickTargetFromQuotasOrClosest already verified locations are viable
         } else if (Object.keys(quotas).length > 0) {
           ctx.log("mining", `No quota target has viable locations for current mining power (${totalMiningPower}) — will skip quota mining this cycle`);
           quotaTargetResource = "";
         }
} else {
          // Original behavior when not at home
          quotaTargetResource = pickTargetFromQuotas(quotas, bot.factionStorage, miningType, mapStore, totalMiningPower, getJettisonListForMiningType(settings, miningType), hasModulatedLaser, allowFrontier, allowFactionGateFrontier, useDeepCore);
          if (quotaTargetResource) {
            ctx.log("mining", `Quota pick: ${quotaTargetResource} (biggest deficit)`);
          } else {
            ctx.log("mining", "No quota target with viable locations — no quota target selected");
          }
        }
      }

      // CRITICAL FIX: If this quota target was already rejected this cycle,
      // clear it so we pick a different quota target instead of retrying.
      if (quotaTargetResource && triedAndRejectedTargets.has(quotaTargetResource)) {
        ctx.log("mining", `Quota target "${quotaTargetResource}" previously rejected — clearing to pick different quota target`);
        quotaTargetResource = "";
      }

    let priorityTarget = hasGlobalTarget ? targetResource : quotaTargetResource;

    // ── Recovered session handling ──
    // CRITICAL FIX: Always validate recovered session against current quotas
    // This prevents the miner from continuing to mine an ore whose quota is now met
    if (recoveredSession) {
      // Validate that the recovered session's target is compatible with currently detected mining type
      const sessionMiningType = getMiningTypeForResource(recoveredSession.targetResourceId);
      if (sessionMiningType !== miningType) {
        ctx.log("warn", `Recovered session target (${recoveredSession.targetResourceName}) incompatible with detected equipment (${miningType}) — discarding session`);
        await failMiningSession(bot.username, "Equipment mismatch");
        recoveredSession = null;
      } else {
        // Check if recovered session target matches current priorities
        const sessionTarget = recoveredSession.targetResourceId;
        let shouldAbandon = false;
        let reason = "";

        // (1) Register our current system with coordination on resume so the per-system
        //     bot count reflects reality. Without this, recovered sessions never re-register
        //     (the registration only happens on fresh target selection), so the cap is never
        //     enforced against the already-deployed fleet. Throttled to a 60s heartbeat so we
        //     don't rewrite the coordination file on every loop.
        if (settings.enableCoordination && settings.maxBotsPerSystem > 0 && bot.username && recoveredSession.targetSystemId) {
          const now = Date.now();
          if (now - lastCoordinationHeartbeat > 60000) {
            registerCoordinationTarget(bot.username, recoveredSession.targetSystemId, recoveredSession.targetPoiId);
            lastCoordinationHeartbeat = now;
          }
        }

        // If there's a priority target (global or quota) that differs from session target, abandon session
        if (priorityTarget && sessionTarget !== priorityTarget) {
          shouldAbandon = true;
          reason = hasGlobalTarget ? `global target override (${targetResource})` : `quota priority changed (${quotaTargetResource})`;
        }

        // CRITICAL FIX: If the current POI doesn't have the target resource, abandon the recovered session.
        // This handles the case where broader search found a new target in a different location.
        if (!shouldAbandon && recoveredSession && bot.poi && bot.system !== recoveredSession.targetSystemId) {
          const sysData = mapStore.getSystem(bot.system);
          const currentPoi = sysData?.pois.find(p => p.id === bot.poi);
          const hasTargetResource = currentPoi?.resources?.some(r => r.resource_id === sessionTarget) ||
                                   currentPoi?.ores_found?.some(o => o.item_id === sessionTarget);
          if (!hasTargetResource) {
            shouldAbandon = true;
            reason = `no longer in target system (${recoveredSession.targetSystemId}), found alternative target`;
          }
        }

        // CRITICAL FIX: If quotas are now all met (no quota target), but session target's quota is now met,
        // abandon the session so the miner can switch to the next ore with a deficit
        if (!shouldAbandon && !hasGlobalTarget && Object.keys(quotas).length > 0) {
          const sessionQuota = quotas[sessionTarget];
          if (sessionQuota !== undefined) {
            const sessionCurrent = bot.factionStorage.find(i => i.itemId === sessionTarget)?.quantity || 0;
            if (sessionCurrent >= sessionQuota) {
              shouldAbandon = true;
              reason = `quota met for ${sessionTarget} (${sessionCurrent}/${sessionQuota}) — switching to next deficit`;
            }
          }
        }

        // (2) Coordination: if the recovered session's system is already at/over the per-system
        //     bot cap, abandon the session so this bot relocates to a non-overcrowded system.
        //     Self is excluded from the count, so only the 4th+ bot occupying a system relocates.
        if (!shouldAbandon && settings.enableCoordination && settings.maxBotsPerSystem > 0 && bot.username) {
          if (isSystemOvercrowded(recoveredSession.targetSystemId, settings.maxBotsPerSystem, bot.username)) {
            shouldAbandon = true;
            reason = `coordination: system ${recoveredSession.targetSystemId} over capacity (max ${settings.maxBotsPerSystem} bots per system)`;
          }
        }

if (shouldAbandon) {
           ctx.log("mining", `Abandoning recovered session: ${reason}`);
           // Unregister from coordination before failing session
           if (settings.enableCoordination) {
             unregisterCoordinationTarget(bot.username, recoveredSession.targetSystemId, recoveredSession.targetPoiId);
           }
           await failMiningSession(bot.username, reason);
           recoveredSession = null;
         } else {
          ctx.log("mining", `Resuming recovered session: ${recoveredSession.targetResourceName} @ ${recoveredSession.targetPoiName}`);
          
          // CRITICAL FIX: Check cargo BEFORE deciding to continue mining
          // If cargo is full (or session was returning_home), return home first
          const currentFill = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
          const isCargoFull = currentFill >= cargoThresholdRatio;
          
          if (isCargoFull) {
            ctx.log("mining", `Cargo full (${Math.round(currentFill * 100)}%) — session must return home first`);
            // Keep the returning_home state from the session
            recoveredSession.state = "returning_home";
            await updateMiningSession(bot.username, { state: "returning_home" });
          } else if (sessionWasReturningHome) {
            // Session was returning_home but cargo isn't full - might have been a restart during return
            // Keep it as returning_home to complete the return journey
            ctx.log("mining", "Session was returning_home — completing return journey");
            recoveredSession.state = "returning_home";
            await updateMiningSession(bot.username, { state: "returning_home" });
          } else {
            // Update session state based on current position
            if (bot.system === recoveredSession.homeSystem && bot.docked) {
              recoveredSession.state = "depositing";
            } else if (bot.system === recoveredSession.targetSystemId) {
              recoveredSession.state = "mining";
            } else {
              // traveling_to_ore or returning_home
              recoveredSession.state = recoveredSession.state as any;
            }
            await updateMiningSession(bot.username, { state: recoveredSession.state });
          }
        }
      }
    }

    // ── Determine effective target ──
    let effectiveTarget = recoveredSession ? recoveredSession.targetResourceId : priorityTarget;
    if (effectiveTarget && triedAndRejectedTargets.has(effectiveTarget)) {
      ctx.log("mining", `Skipping previously rejected target "${effectiveTarget}" — will select fresh target`);
      effectiveTarget = "";
    }
    const isQuotaDriven = recoveredSession ? recoveredSession.isQuotaDriven : !!quotaTargetResource;
    const maxJumps = settings.maxJumps || 10;
    if (!effectiveTarget && !hasGlobalTarget && Object.keys(quotas).length > 0) {
      const freshTarget = findFirstAvailableQuotaTarget(
        quotas, bot.factionStorage, miningType, settings, mapStore, depletionTimeoutMs,
        canMineHiddenRadioactive, canMineHiddenIce, canMineHiddenPois,
        Array.from(triedAndRejectedTargets), !(hasCloak && bot.isCloaked), totalMiningPower, bot.username,
        blacklist, bot.system, maxJumps, hasModulatedLaser, allowFrontier, allowFactionGateFrontier, deepCoreCap.canMineHidden, deepCoreCap.canMineVisibleDeepCore
      );
      if (freshTarget) {
        effectiveTarget = freshTarget;
        quotaTargetResource = freshTarget;
        priorityTarget = freshTarget;
        ctx.log("mining", `Fresh quota target selected after rejection: "${effectiveTarget}"`);
      }
    }

    // Polonium is a deep-core radioactive ore. A radioactive miner without a
    // deep core extractor must never keep it (e.g. from a recovered session or
    // an old saved target). Drop it so quota rotation picks a mineable ore.
    if (miningType === "radioactive" && effectiveTarget && isDeepCoreRadioactiveOre(effectiveTarget) && !canMineDeepCoreRadioactive) {
      ctx.log("mining", `Target ${effectiveTarget} requires a deep core extractor — clearing target`);
      if (recoveredSession) {
        await failMiningSession(bot.username, "Deep core radioactive ore — missing extractor");
        recoveredSession = null;
      }
      effectiveTarget = "";
      targetResource = "";
      quotaTargetResource = "";
    }

    // CRITICAL FIX: If session is in returning_home state, return home instead of mining
    // This catches both full cargo and session Was returning_home
    if (recoveredSession && recoveredSession.state === "returning_home") {
      ctx.log("mining", "Session state is returning_home — returning to deposit cargo first");
      yield "return_home";
      yield "pre_return_fuel";
      const returnFueled = await ensureFueled(ctx, safetyOpts.fuelThresholdPct);
      if (!returnFueled) {
        const { pois: currentPois } = await getSystemInfo(ctx);
        const currentStation = findStation(currentPois);
        if (currentStation) {
          const refueled = await refuelAtStation(ctx, currentStation, safetyOpts.fuelThresholdPct);
          if (!refueled) {
            ctx.log("error", "Could not refuel before return — waiting for fuel to restock, will retry next cycle");
            await ctx.sleep(30000);
            continue;
          }
        }
      }
      const homeArrived = await travelToSystemSmart(ctx, homeSystem, safetyOpts, frontierCfg);
      if (!homeArrived) {
        ctx.log("error", "Failed to return to home system — will retry next cycle");
        await ctx.sleep(30000);
        continue;
      }
      const docked = await returnHomeAndDock(ctx, settings, settings.homeStation, homeSystem, safetyOpts, frontierCfg);
      if (!docked) {
        ctx.log("error", "Failed to dock at home station to deposit cargo — will retry next cycle");
        await ctx.sleep(30000);
        continue;
      }
      yield "deposit_cargo";
      await dumpCargo(ctx, settings);
      await bot.refreshCargo();
      const remainingCargo = bot.inventory.filter(
        i => i.quantity > 0 && !i.itemId.toLowerCase().includes("fuel") && !i.itemId.toLowerCase().includes("energy_cell")
      );
      if (remainingCargo.length > 0) {
        const itemsLeft = remainingCargo.map(i => `${i.quantity}x ${i.name}`).join(", ");
        ctx.log("error", `Cargo deposit FAILED — items still in cargo: ${itemsLeft}`);
        await ctx.sleep(5000);
        continue;
      }
      ctx.log("mining", "Cargo deposited — refueling before next cycle");
      await tryRefuel(ctx, { skipApprovedCheck: true });
      ctx.log("mining", "Cargo deposited — session complete");
      await completeMiningSession(bot.username);
      recoveredSession = null;
      continue;
    }

    // Initialize target location variables (may be set by deep core search below)
    // CRITICAL FIX: Restore target location from recovered session to prevent
    // deep core miners from losing track of hidden POIs between cycles
    let targetSystemId = recoveredSession ? recoveredSession.targetSystemId : "";
    let targetPoiId = recoveredSession ? recoveredSession.targetPoiId : "";
    let targetPoiName = recoveredSession ? recoveredSession.targetPoiName : "";

    // ── Deep core miner restriction ──
    // If the miner has deep core capability, restrict mining to deep core ores only
    // This prevents deep core miners from being assigned to mundane regular ores
    // During field_test mission, only extractor is required
    // EXCEPTION: If user explicitly specified a target ore (targetOre or targetDeepCore in settings),
    // respect that choice and search for it in deep-core-accessible POIs (hidden POIs).
    // This allows mining regular ores that only exist in hidden POIs.
    if (deepCoreCap.canMineVisibleDeepCore) {
      const isExplicitUserTarget = hasGlobalTarget && (settings.targetOre === effectiveTarget || settings.targetDeepCore === effectiveTarget);
      // If current target is not a deep core ore, search for one (unless explicitly set by user)
      if (effectiveTarget && !isDeepCoreOre(effectiveTarget) && !isExplicitUserTarget) {
        ctx.log("mining", `Deep core miner detected — restricting to deep core ores only`);
        ctx.log("mining", `Target ${effectiveTarget} is NOT a deep core ore — searching for deep core target`);
        effectiveTarget = "";
        if (recoveredSession) {
          ctx.log("mining", "Abandoning recovered session: not a deep core ore");
          await failMiningSession(bot.username, "Not a deep core ore");
          recoveredSession = null;
        }
      } else if (effectiveTarget && !isDeepCoreOre(effectiveTarget) && isExplicitUserTarget) {
        ctx.log("mining", `Deep core miner: respecting explicit user target "${effectiveTarget}" — will search in deep-core POIs`);
      } else if (effectiveTarget && isDeepCoreOre(effectiveTarget)) {
        // Check if deep core quota is met
        const settings = await getMinerSettings(bot.username);
        const quotas = settings.deepCoreQuotas;
        const targetQuota = quotas[effectiveTarget];
        if (targetQuota !== undefined) {
          const current = bot.factionStorage.find(i => i.itemId === effectiveTarget)?.quantity || 0;
          const deficit = targetQuota - current;
          if (deficit <= 0) {
            ctx.log("mining", `Deep core quota met for ${effectiveTarget} (${current}/${targetQuota}) — abandoning session and searching for new target`);
            if (recoveredSession) {
              await failMiningSession(bot.username, "Deep core quota met");
              recoveredSession = null;
            }
            effectiveTarget = "";
          }
        }
      }

      // If no effective target, search for available deep core ores
      if (!effectiveTarget) {
        // During field_test mission, force exotic_matter as the target
        if (fieldTestActive) {
          ctx.log("mining", "Field test mission active - targeting exotic_matter for mission completion");
          effectiveTarget = "exotic_matter";
        } else if (settings.targetDeepCore) {
          // Global deep core target override - use this instead of quota cycling
          ctx.log("mining", `Deep core global target override: ${settings.targetDeepCore} — bypassing quota search`);
          effectiveTarget = settings.targetDeepCore;
        } else {
          ctx.log("mining", "Searching for available deep core ore targets...");
          let foundDeepCoreTarget = false;

          // CRITICAL FIX: When quotas are configured for deep core ores, use quota priority
          // instead of just picking the first available ore
          const deepCoreQuotas: Record<string, number> = {};
          for (const [oreId, quota] of Object.entries(quotas)) {
            if (isDeepCoreOre(oreId) && quota > 0) {
              deepCoreQuotas[oreId] = quota;
            }
          }

          let oresToCheck: string[];
          if (Object.keys(deepCoreQuotas).length > 0) {
            // Quotas exist - prioritize by deficit (biggest first)
            const quotaEntries: Array<{ oreId: string; deficit: number }> = [];
            for (const [oreId, quotaTarget] of Object.entries(deepCoreQuotas)) {
              const current = bot.factionStorage.find(i => i.itemId === oreId)?.quantity || 0;
              const deficit = quotaTarget - current;
              if (deficit > 0) {
                quotaEntries.push({ oreId, deficit });
              }
            }

            if (quotaEntries.length > 0) {
              // Sort: biggest deficit first
              quotaEntries.sort((a, b) => b.deficit - a.deficit);
              oresToCheck = quotaEntries.map(e => e.oreId);
              ctx.log("mining", `Deep core quota priority: ${oresToCheck.map((oreId, i) => `${oreId} (deficit: ${quotaEntries[i].deficit.toLocaleString()})`).join(", ")}`);
            } else {
              // All deep core quotas met - pick the one with smallest surplus (closest to deficit)
              // This ensures the miner keeps cycling through ores based on quota priorities,
              // never fully stopping mining
              const allEntries: Array<{ oreId: string; deficit: number }> = [];
              for (const [oreId, quotaTarget] of Object.entries(deepCoreQuotas)) {
                const current = bot.factionStorage.find(i => i.itemId === oreId)?.quantity || 0;
                const deficit = quotaTarget - current;
                allEntries.push({ oreId, deficit });
              }
              
              if (allEntries.length > 0) {
                // Sort by deficit descending (largest = closest to zero = smallest surplus)
                // deficit = target - current, so -211 (small surplus) > -64567 (big surplus)
                allEntries.sort((a, b) => b.deficit - a.deficit);
                const smallestSurplus = allEntries[0];
                ctx.log("mining", `All deep core quotas met - cycling to ${smallestSurplus.oreId} (smallest surplus: ${smallestSurplus.deficit.toLocaleString()})`);
                ctx.log("mining", `Current storage: ${Object.entries(deepCoreQuotas).map(([oreId, quotaTarget]) => {
                  const current = bot.factionStorage.find(i => i.itemId === oreId)?.quantity || 0;
                  return `${oreId}: ${current.toLocaleString()}/${quotaTarget.toLocaleString()}`;
                }).join(", ")}`);
                oresToCheck = [smallestSurplus.oreId];
              } else {
                // No quotas at all - wait
                ctx.log("mining", "No deep core ore quotas configured - waiting for quota setup");
                ctx.log("mining", "Configure deepCoreQuotas for deep core ores (void_essence, fury_crystal, legacy_ore, prismatic_nebulite, exotic_matter, dark_matter_residue, adamantite_ore, nebulium)");
                await ctx.sleep(60000);
                continue;
              }
            }
          } else {
            // No deep core quotas configured - don't mine anything
            ctx.log("mining", "No deep core ore quotas configured - waiting for quota setup");
            ctx.log("mining", "Configure deepCoreQuotas for deep core ores (void_essence, fury_crystal, legacy_ore, prismatic_nebulite, exotic_matter, dark_matter_residue, adamantite_ore)");
            await ctx.sleep(60000);
            continue;
          }

          // Try each deep core ore to find an available target
          for (const deepCoreOre of oresToCheck) {
            const locations = mapStore.findOreLocations(deepCoreOre, blacklist, blacklist.length > 0, true).filter(loc => {
              const sys = mapStore.getSystem(loc.systemId);
              const poi = sys?.pois.find(p => p.id === loc.poiId);
              // Deep core ores are in hidden POIs, so check for ore belts (they might be hidden)
              return isOreBeltPoi(poi?.type || "") || poi?.hidden === true;
            }).filter(loc => {
              // Skip completely exhausted POIs
              if (loc.remaining !== undefined && loc.remaining <= 0 && loc.maxRemaining !== undefined && loc.maxRemaining > 0) {
                return false;
              }
              if (settings.ignoreDepletion) return true;
              const sys = mapStore.getSystem(loc.systemId);
              const poi = sys?.pois.find(p => p.id === loc.poiId);
              const oreEntry = poi?.ores_found.find(o => o.item_id === deepCoreOre);
              if (!oreEntry?.depleted) return true;
              return isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs);
            });

            if (locations.length > 0) {
              // Score locations and pick best one
const scoredLocations = mapStore.findBestMiningLocation(deepCoreOre, bot.system, blacklist, undefined, undefined, undefined, true)
                 .filter(loc => locations.some(l => l.poiId === loc.poiId && l.systemId === loc.systemId))
                 .map(loc => {
                   const route = findMiningRoute(bot.system, loc.systemId, blacklist, allowFrontier);
                   return { ...loc, jumps: route ? route.length - 1 : 999 };
                 })
             .filter(loc => loc.jumps <= maxJumps || isDeepCoreOre(effectiveTarget));

              if (scoredLocations.length > 0) {
                const chosen = scoredLocations[0];
                effectiveTarget = deepCoreOre;
                targetPoiId = chosen.poiId;
                targetPoiName = chosen.poiName;
                targetSystemId = chosen.systemId;
                const hiddenTag = chosen.isHidden ? " [HIDDEN POI]" : "";
                const scanInfo = chosen.minutesSinceScan === Infinity ? "(never scanned)" : `(${chosen.remaining.toLocaleString()}/${chosen.maxRemaining.toLocaleString()}, richness: ${chosen.richness})`;
                const quotaTag = Object.keys(deepCoreQuotas).length > 0 ? " [quota priority]" : "";
                ctx.log("mining", `Found deep core target: ${deepCoreOre} @ ${chosen.poiName} in ${chosen.systemName} (${chosen.jumps} jumps)${hiddenTag} ${scanInfo}${quotaTag}`);
                foundDeepCoreTarget = true;
                break;
              }
            }
          }

          if (!foundDeepCoreTarget) {
            ctx.log("error", "No deep core ore targets found anywhere in map");
            const candidateOres = oresToCheck && oresToCheck.length > 0 ? oresToCheck : Object.keys(quotas);
                await reportNoViableTargetsAndDeepSleep(
                  ctx, settings, miningType, totalMiningPower, blacklist,
                  canMineHiddenRadioactive, canMineHiddenIce, bot.username, candidateOres,
                  hasModulatedLaser,
                  undefined, undefined, undefined, false,
                  deepCoreCap.canMineHidden, deepCoreCap.canMineVisibleDeepCore
                );
            continue;
          }
        }
      }
    }

    // ── Deep core ore equipment validation ──
    // If the target is a deep core ore, verify we have the proper equipment
    if (effectiveTarget && isDeepCoreOre(effectiveTarget)) {
      const deepCoreCap = await getDeepCoreCapability(ctx, fieldTestActive);
      if (!deepCoreCap.canMineVisibleDeepCore) {
        ctx.log("error", `Target ${effectiveTarget} is a deep core ore — requires deep core extractor`);
        ctx.log("error", "  Skipping deep core target — selecting alternative target");
        // Clear the target so we fall back to non-deep-core mining
        effectiveTarget = "";
        if (recoveredSession) {
          ctx.log("mining", "Abandoning recovered session due to equipment mismatch");
          await failMiningSession(bot.username, "Deep core ore — missing equipment");
          recoveredSession = null;
        }
      } else {
        if (deepCoreCap.canMineHidden) {
          ctx.log("mining", `Deep core target validated: ${effectiveTarget} (full capability - can access hidden POIs)`);
        } else {
          ctx.log("mining", `Deep core target validated: ${effectiveTarget} (limited capability - visible POIs only)`);
        }
      }
    }

    // ── Flock target override ──
    // If flock mode is enabled and we have a flock target, use it instead
    if (settings.flockEnabled && settings.flockName && flockTargetResource) {
      // For followers, also override mining type and system/POI from flock state
      if (!isFlockLeader) {
        miningType = flockMiningType === "salvage" ? miningType : flockMiningType;
        ctx.log("flock", `Using flock target: ${flockTargetResource} (${miningType})`);
      }

      // Deep core validation for flock target
      if (isDeepCoreOre(flockTargetResource)) {
        const deepCoreCap = await getDeepCoreCapability(ctx, fieldTestActive);
        if (!deepCoreCap.canMineVisibleDeepCore) {
          ctx.log("error", `Flock target ${flockTargetResource} is a deep core ore — skipping (missing equipment)`);
          if (!deepCoreCap.hasExtractor) ctx.log("error", "  Missing: Deep Core Extractor");
          // Don't override effectiveTarget — continue with solo mining instead
        } else {
          effectiveTarget = flockTargetResource;
          ctx.log("mining", `Flock deep core target validated: ${flockTargetResource}`);
        }
      } else if (isRadioactiveOre(flockTargetResource)) {
        // Radioactive validation for flock target
        if (miningType !== "radioactive") {
          ctx.log("error", `Flock target ${flockTargetResource} is a radioactive ore — skipping (not in radioactive mode)`);
          // Don't override effectiveTarget — continue with solo mining instead
        } else if (isDeepCoreRadioactiveOre(flockTargetResource) && !canMineDeepCoreRadioactive) {
          ctx.log("error", `Flock target ${flockTargetResource} requires a deep core extractor — skipping`);
        } else {
          effectiveTarget = flockTargetResource;
          ctx.log("mining", `Flock radioactive target validated: ${flockTargetResource}`);
        }
      } else {
        // Regular ore target - validate for radioactive miners
        if (miningType === "radioactive") {
          ctx.log("error", `Flock target ${flockTargetResource} is NOT a radioactive ore — skipping (radioactive miner must mine radioactive ores)`);
          // Don't override effectiveTarget — continue with solo mining instead
        } else {
          effectiveTarget = flockTargetResource;
        }
      }
    }

    // ── Status + fuel/hull checks ──
    yield "get_status";
    await bot.refreshShip();

    // ── Cloak status check ──
    // Verify bot is still cloaked (cloak can expire or be lost).
    // If not cloaked and cloaking is enabled with fuel available, re-enable cloak.
    // Skip check if bot has 0 fuel to avoid getting stuck.
    if (settings0.enableCloak && bot.fuel > 0 && !bot.isCloaked) {
      ctx.log("mining", "Cloak check: not cloaked, attempting to re-enable...");
      const cloaked = await enableCloakingIfPossible(ctx, cachedModules || undefined);
      if (cloaked) {
        ctx.log("mining", "Cloaking re-enabled successfully");
      } else {
        ctx.log("warn", "Cloaking re-enable failed or not possible");
      }
    }

    yield "fuel_check";
    const fueled = await ensureFueled(ctx, safetyOpts.fuelThresholdPct);
    if (!fueled) {
      ctx.log("error", "Cannot refuel — waiting 30s...");
      await ctx.sleep(30000);
      continue;
    }

    await bot.refreshShip();
    const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    if (hullPct <= 40) {
      ctx.log("system", `Hull critical (${hullPct}%) — returning to station for repair`);
      await ensureDocked(ctx);
      await repairShip(ctx);
    }

    // Signal escorts that we're undocking (they should prepare to follow)
    ctx.log("escort", "Signaling escorts: miner undocking...");
      await signalEscort(ctx, "undock", undefined, "chat");

    // Guarantee a fuel cell reserve is stocked before departing the station.
    // Faction storage is universal, so we top up whenever docked (any station).
    await ensureFuelCellsStocked(ctx);

    await ensureUndocked(ctx);

// ── Determine mining destination ──
     yield "find_destination";
     ctx.log("mining", `Equipment total mining power: ${totalMiningPower}`);
    // targetSystemId, targetPoiId, targetPoiName already declared above

    // Smart system selection: check the matching mining type first, but fall back
    // to other fields for non-ice mining. Ice mining uses `system` as fallback for local mining.
    let configuredSystem = "";
    if (miningType === "ice") {
      configuredSystem = settings.systemIce || settings.systemOre || settings.systemGas || "";
    } else if (miningType === "ore") {
      // Check if mining deep core ore - use systemDeepCore if set
      if (effectiveTarget && isDeepCoreOre(effectiveTarget)) {
        configuredSystem = settings.systemDeepCore || settings.systemOre || settings.systemGas || "";
      } else {
        configuredSystem = settings.systemOre || settings.systemGas || settings.systemIce || "";
      }
    } else if (miningType === "radioactive") {
      configuredSystem = settings.systemRadioactive || settings.systemOre || settings.systemGas || "";
    } else {
      // gas
      configuredSystem = settings.systemGas || settings.systemOre || settings.systemIce || "";
    }

    // Radioactive miners must never be sent into a Frontier system, even when
    // one is configured, because the wormhole can expire and strand the ship.
    if (miningType === "radioactive" && configuredSystem && isForbiddenRadioactiveSystem(configuredSystem, allowFrontier, allowFactionGateFrontier)) {
      ctx.log("warn", `Configured radioactive system ${configuredSystem} is a Frontier system — ignoring (wormhole stranding risk)`);
      configuredSystem = "";
    }

if (configuredSystem) {
      ctx.log("mining", `Configured harvesting system for ${miningType}: ${configuredSystem}`);
    }

    if (effectiveTarget) {
      const { pois: currentPois } = await getSystemInfo(ctx);
      // Survey system for hidden POIs if radioactive mining with a survey scanner
      if (miningType === "radioactive" && canSurveyHiddenRadioactive) {
        await surveySystemForHiddenPois(ctx);
      }
const allLocations = mapStore.findOreLocations(effectiveTarget, blacklist, blacklist.length > 0, useDeepCore);
      
      // Filter to matching POI type only (skip depleted)
      const locations = allLocations.filter(loc => {
        const sys = mapStore.getSystem(loc.systemId);
                 const poi = sys?.pois.find(p => p.id === loc.poiId);
                  if (!poi) {
                    // POI not in local system POI list (hidden POI not yet discovered).
                    // If map data marks it as deep_core_only, block miners without deep core access.
                    if (loc.isDeepCoreOnly && !deepCoreCap.canMineHidden) return false;
                    return true;
                  }
        // Deep-core-only POIs require deep core equipment: hidden ones need scanner+extractor, visible ones need extractor.
        // Hidden POIs from faction intel are accessible by any ship (you can dock/mine there).
        if (poi.deep_core_only) {
          if (miningType === "ore") {
            if (poi.hidden === true && !deepCoreCap.canMineHidden) return false;
            if (poi.hidden !== true && !deepCoreCap.canMineVisibleDeepCore) return false;
          } else if (miningType === "radioactive") {
            if (poi.hidden === true && !canMineHiddenRadioactive) return false;
            // Visible deep core radioactive ores need deep core extractor
            if (poi.hidden !== true && isDeepCoreRadioactiveOre(effectiveTarget) && !deepCoreCap.canMineVisibleDeepCore) return false;
          } else if (miningType === "ice") {
            if (poi.hidden === true && !canMineHiddenIce) return false;
          }
        }
        if (miningType === "ore") {
          // Frontier POIs are frequently hidden. A forced/global target with a
          // Pathfinder Drive is explicitly meant to reach the Frontier, so keep
          // hidden Frontier deposits instead of silently dropping them.
          const forcedFrontierHidden =
            poi.hidden === true && allowFrontier && hasGlobalTarget && mapStore.isFrontierSystem(loc.systemId);
          if (poi.hidden === true && !canMineHiddenPois && !forcedFrontierHidden) return false;
          return true;
        }
        if (miningType === "radioactive") {
          // Frontier systems are wormhole-only and can strand the miner.
          if (isForbiddenRadioactiveSystem(loc.systemId, allowFrontier, allowFactionGateFrontier)) return false;
          if (poi.hidden === true && !canMineHiddenRadioactive) return false;
          return true;
        }
        if (miningType === "gas") {
          return true;
        }
        if (miningType === "ice") {
          if (poi.hidden === true && !canMineHiddenIce) return false;
          return true;
        }
        return true;
      }).filter(loc => {
        // Skip depleted ores (unless depletion has expired or ignoreDepletion is enabled)
        if (settings.ignoreDepletion) {
          // Even with ignoreDepletion, skip completely exhausted POIs (0 remaining)
          if (loc.remaining !== undefined && loc.remaining <= 0 && loc.maxRemaining !== undefined && loc.maxRemaining > 0) {
            return false;
          }
          return true;
        }
        const sys = mapStore.getSystem(loc.systemId);
        const poi = sys?.pois.find(p => p.id === loc.poiId);
        const oreEntry = poi?.ores_found.find(o => o.item_id === effectiveTarget);
        if (!oreEntry?.depleted) return true;
// Depleted but expired - can re-check
         return isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs);
       }).filter(loc => {
         // Skip POIs where we have scan data showing remaining <= 300 and no supported_power
         // Modulated mining lasers bypass this since they can adjust to power 1
         const hasScanData = loc.minutesSinceScan !== Infinity;
         const isLowRemainingWithUnknownPower = !hasModulatedLaser && hasScanData && loc.remaining <= 300 && (!loc.supportedPower || loc.supportedPower <= 0);
         if (isLowRemainingWithUnknownPower) {
           return false;
         }
          // Skip POIs where our mining power exceeds 4x the supported_power (too sparse)
           if (shouldEnforceStandardMiningLimits(effectiveTarget, hasModulatedLaser) && totalMiningPower > 0 && loc.supportedPower && loc.supportedPower > 0 && totalMiningPower > loc.supportedPower * 4) {
            return false;
          }
         // Coordination: reject systems that are already at max bot capacity
         if (settings.enableCoordination && settings.maxBotsPerSystem > 0) {
           if (isSystemOvercrowded(loc.systemId, settings.maxBotsPerSystem, bot.username)) {
             return false;
           }
         }
         return true;
       });

        const afterPoiFilter = allLocations.filter(loc => {
          const sys = mapStore.getSystem(loc.systemId);
          const poi = sys?.pois.find(p => p.id === loc.poiId);
          if (!poi) {
            // POI not in local system POI list (hidden POI not yet discovered).
            // If map data marks it as deep_core_only, block miners without deep core access.
            if (loc.isDeepCoreOnly && !deepCoreCap.canMineHidden) return false;
            return true;
          }
          // Deep-core-only POIs require deep core equipment: hidden ones need scanner+extractor, visible ones need extractor.
          if (poi.deep_core_only) {
            if (miningType === "ore") {
              if (poi.hidden === true && !deepCoreCap.canMineHidden) return false;
              if (poi.hidden !== true && !deepCoreCap.canMineVisibleDeepCore) return false;
            } else if (miningType === "radioactive") {
              if (poi.hidden === true && !canMineHiddenRadioactive) return false;
              if (poi.hidden !== true && isDeepCoreRadioactiveOre(effectiveTarget) && !deepCoreCap.canMineVisibleDeepCore) return false;
            } else if (miningType === "ice") {
              if (poi.hidden === true && !canMineHiddenIce) return false;
            }
          }
          if (miningType === "ore") {
            if (poi.hidden === true && !canMineHiddenPois) return false;
            return true;
          }
           if (miningType === "radioactive") {
             if (isForbiddenRadioactiveSystem(loc.systemId, allowFrontier, allowFactionGateFrontier)) return false;
             if (poi.hidden === true && !canMineHiddenRadioactive) return false;
             return true;
           }
           if (miningType === "gas") {
             return true;
           }
          if (miningType === "ice") {
            if (poi.hidden === true && !canMineHiddenIce) return false;
            return true;
          }
          return true;
        });
      const afterDepletionFilter = afterPoiFilter.filter(loc => {
        if (settings.ignoreDepletion) {
          if (loc.remaining !== undefined && loc.remaining <= 0 && loc.maxRemaining !== undefined && loc.maxRemaining > 0) {
            return false;
          }
          return true;
        }
        const sys = mapStore.getSystem(loc.systemId);
        const poi = sys?.pois.find(p => p.id === loc.poiId);
        const oreEntry = poi?.ores_found.find(o => o.item_id === effectiveTarget);
        if (!oreEntry?.depleted) return true;
        return isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs);
      });
      const afterPowerFilter = afterDepletionFilter.filter(loc => {
        // Skip POIs where we have scan data showing remaining <= 300 and no supported_power
        // Modulated mining lasers bypass this since they can adjust to power 1
        const hasScanData = loc.minutesSinceScan !== Infinity;
        const isLowRemainingWithUnknownPower = !hasModulatedLaser && hasScanData && loc.remaining <= 300 && (!loc.supportedPower || loc.supportedPower <= 0);
        if (isLowRemainingWithUnknownPower) {
          return false;
        }
// Skip POIs where our mining power exceeds 4x the supported_power (too sparse)
          if (shouldEnforceStandardMiningLimits(effectiveTarget, hasModulatedLaser) && totalMiningPower > 0 && loc.supportedPower && loc.supportedPower > 0 && totalMiningPower > loc.supportedPower * 4) {
            return false;
          }
          // Coordination: reject systems that are already at max bot capacity
          if (settings.enableCoordination && settings.maxBotsPerSystem > 0) {
            if (isSystemOvercrowded(loc.systemId, settings.maxBotsPerSystem, bot.username)) {
              return false;
            }
          }
          return true;
        });

      if (locations.length === 0) {
        const debugLocations = mapStore.findOreLocations(effectiveTarget, blacklist, blacklist.length > 0, useDeepCore);
        const allOres = mapStore.getAllKnownOres();
        const oreExists = allOres.some(o => o.item_id === effectiveTarget);
        
        if (!oreExists) {
          ctx.log("error", `Target ${resourceLabel} "${effectiveTarget}" not found in map`);
        } else if (debugLocations.length === 0) {
          ctx.log("error", `Target ${resourceLabel} "${effectiveTarget}" not found in map - no locations match mining type "${miningType}"`);
        } else if (afterPoiFilter.length > 0 && afterDepletionFilter.length === 0) {
          ctx.log("error", `All ${resourceLabel} "${effectiveTarget}" POIs are fully depleted and under lockout - no accessible locations`);
        } else {
          ctx.log("error", `Target ${resourceLabel} "${effectiveTarget}" not found in accessible locations`);
        }
        
        // Clear session if target not found
        if (recoveredSession) {
          await failMiningSession(bot.username, "Target resource not found in map");
          recoveredSession = null;
        }
        // If we have quotas configured, try to find an alternative quota target
        if (Object.keys(quotas).length > 0) {
          const originalTarget = effectiveTarget;
          ctx.log("mining", `Target "${originalTarget}" not available — searching for first available quota target`);
          triedAndRejectedTargets.add(originalTarget);

          // For deep core miners, when global target fails, restrict to deep core quotas only
          // This prevents deep core miners from falling back to basic ores
          let quotaTargetsToUse = quotas;
          const fieldTestActive = await hasFieldTestMission(ctx);
          const deepCoreCap = await getDeepCoreCapability(ctx, fieldTestActive);
          if (deepCoreCap.canMineVisibleDeepCore && isDeepCoreOre(originalTarget)) {
            const deepCoreQuotas: Record<string, number> = {};
            for (const [oreId, quota] of Object.entries(quotas)) {
              if (isDeepCoreOre(oreId) && quota > 0) {
                deepCoreQuotas[oreId] = quota;
              }
            }
            quotaTargetsToUse = deepCoreQuotas;
            ctx.log("mining", `Deep core miner: restricting alternative targets to deep core ores only (${Object.keys(deepCoreQuotas).length} available)`);
          }

          // Survey for hidden POIs if dealing with deep core ores
          if (Object.keys(quotaTargetsToUse).some(ore => isDeepCoreOre(ore))) {
            await surveySystemForHiddenPois(ctx);
          }

// Ignore depletion for alternative targets to allow selection of POIs that may have respawned
            const availableQuotaTarget = findFirstAvailableQuotaTarget(
              quotaTargetsToUse, bot.factionStorage, miningType, settings, mapStore, depletionTimeoutMs,
              canMineHiddenRadioactive, canMineHiddenIce, canMineHiddenPois, originalTarget, true, totalMiningPower, bot.username,
              blacklist, bot.system, maxJumps, hasModulatedLaser, allowFrontier, allowFactionGateFrontier, deepCoreCap.canMineHidden, deepCoreCap.canMineVisibleDeepCore
            );
          if (availableQuotaTarget && availableQuotaTarget !== originalTarget) {
            effectiveTarget = availableQuotaTarget;
            ctx.log("mining", `Switching to available quota target: "${effectiveTarget}"`);
             // Re-check locations with new target
              const newLocations = mapStore.findOreLocations(effectiveTarget, blacklist, blacklist.length > 0, useDeepCore).filter(loc => {
                 const sys = mapStore.getSystem(loc.systemId);
               const poi = sys?.pois.find(p => p.id === loc.poiId);
                if (!poi) {
                  // POI not in local system POI list (hidden POI not yet discovered).
                  // If map data marks it as deep_core_only, block miners without deep core access.
                  if (loc.isDeepCoreOnly && !deepCoreCap.canMineHidden) return false;
                  return true;
                }
                 // Deep-core-only POIs require deep core equipment: hidden ones need scanner+extractor, visible ones need extractor.
                 if (poi.deep_core_only) {
                   if (miningType === "ore") {
                     if (poi.hidden === true && !deepCoreCap.canMineHidden) return false;
                     if (poi.hidden !== true && !deepCoreCap.canMineVisibleDeepCore) return false;
                   } else if (miningType === "radioactive") {
                     if (poi.hidden === true && !canMineHiddenRadioactive) return false;
                     if (poi.hidden !== true && isDeepCoreRadioactiveOre(effectiveTarget) && !deepCoreCap.canMineVisibleDeepCore) return false;
                   } else if (miningType === "ice") {
                     if (poi.hidden === true && !canMineHiddenIce) return false;
                   }
                 }
                 if (miningType === "ore") {
                   if (poi.hidden === true && !canMineHiddenPois) return false;
                   return true;
                 }
                 if (miningType === "radioactive") {
                   if (isForbiddenRadioactiveSystem(loc.systemId, allowFrontier, allowFactionGateFrontier)) return false;
                   if (poi.hidden === true && !canMineHiddenRadioactive) return false;
                   return true;
                 }
                 if (miningType === "gas") {
                   return true;
                 }
                if (miningType === "ice") {
                  if (poi.hidden === true && !canMineHiddenIce) return false;
                  return true;
                }
                return true;
              }).filter(loc => {
               if (settings.ignoreDepletion) {
                 if (loc.remaining !== undefined && loc.remaining <= 0 && loc.maxRemaining !== undefined && loc.maxRemaining > 0) {
                   return false;
                 }
                 return true;
               }
               const sys = mapStore.getSystem(loc.systemId);
               const poi = sys?.pois.find(p => p.id === loc.poiId);
               // Check both ores_found (mining history) AND resources (scan data) for depletion status
               const oreEntry = poi?.ores_found.find(o => o.item_id === effectiveTarget);
               const resourceEntry = poi?.resources?.find(r => r.resource_id === effectiveTarget);
               // If resourceEntry exists and shows depleted, check expiry
               if (resourceEntry?.depleted) {
                 return isDepletionExpired(resourceEntry.depleted_at, depletionTimeoutMs);
               }
                // Otherwise check ores_found depletion
                if (!oreEntry?.depleted) return true;
                return isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs);
              }).filter(loc => {
                // Skip POIs where we have scan data showing remaining <= 300 and no supported_power
                // Modulated mining lasers bypass this since they can adjust to power 1
                const hasScanData = loc.minutesSinceScan !== Infinity;
                const isLowRemainingWithUnknownPower = shouldEnforceStandardMiningLimits(effectiveTarget, hasModulatedLaser) && hasScanData && loc.remaining <= 300 && (!loc.supportedPower || loc.supportedPower <= 0);
                if (isLowRemainingWithUnknownPower) {
                  return false;
                }
                // Skip POIs where our mining power exceeds 4x the supported_power (too sparse)
                if (shouldEnforceStandardMiningLimits(effectiveTarget, hasModulatedLaser) && totalMiningPower > 0 && loc.supportedPower && loc.supportedPower > 0 && totalMiningPower > loc.supportedPower * 4) {
                  return false;
                }
                // Coordination: reject systems that are already at max bot capacity
                if (settings.enableCoordination && settings.maxBotsPerSystem > 0) {
                  if (isSystemOvercrowded(loc.systemId, settings.maxBotsPerSystem, bot.username)) {
                    return false;
                  }
                }
                return true;
              });
              if (newLocations.length > 0) {
               locations.push(...newLocations);
               ctx.log("mining", `Found ${newLocations.length} locations for quota target "${effectiveTarget}"`);
             }
           } else if (availableQuotaTarget === originalTarget) {
             ctx.log("mining", `Quota target "${originalTarget}" is the only available option — proceeding`);
           } else {
             ctx.log("warn", `No quota targets have available locations for "${originalTarget}"`);
           }
             // If we still have no concrete location, decide local vs retry.
             // Local mining is ONLY acceptable when every quota ore is full; otherwise
             // we deep-sleep and retry (we keep searching rather than mine locally).
             if (locations.length === 0) {
               const candidateOres = [originalTarget, ...Object.keys(quotas)];
                if (!hasLocalMiningPoiOfType(bot.system, miningType, canMineHiddenRadioactive, canMineHiddenIce, deepCoreCap.canMineHidden, deepCoreCap.canMineVisibleDeepCore)) {
               const decision = await handleNoReachableTarget(
                ctx, settings, miningType, totalMiningPower, blacklist,
                canMineHiddenRadioactive, canMineHiddenIce, bot.username,
                candidateOres, quotas, bot.factionStorage, hasModulatedLaser,
                deepCoreCap.canMineHidden, deepCoreCap.canMineVisibleDeepCore
              );
               if (decision === "retry") {
                 excludedNavSystems.clear();
                 continue;
               }
                await reportNoViableTargetsAndDeepSleep(
                  ctx, settings, miningType, totalMiningPower, blacklist,
                  canMineHiddenRadioactive, canMineHiddenIce, bot.username, candidateOres,
                  hasModulatedLaser, bot.system, maxJumps, allowFrontier, canMineHiddenPois, useDeepCore,
                );
                continue;
             }
              const decision = await handleNoReachableTarget(
                ctx, settings, miningType, totalMiningPower, blacklist,
                canMineHiddenRadioactive, canMineHiddenIce, bot.username,
                candidateOres, quotas, bot.factionStorage,
                undefined, deepCoreCap.canMineHidden, deepCoreCap.canMineVisibleDeepCore
              );
             if (decision === "retry") {
               excludedNavSystems.clear();
               continue;
             }
             targetSystemId = bot.system;
           }
         }
       } else {
         let scoredLocations: Array<{
          systemId: string;
          systemName: string;
          poiId: string;
          poiName: string;
          resourceId: string;
          totalMined: number;
          hasStation: boolean;
          remaining: number;
          maxRemaining: number;
          depletionPercent: number;
          minutesSinceScan: number;
          jumpsAway: number;
          isHidden: boolean;
          richness: number;
          score: number;
          jumps: number;
        }> = [];

        if (configuredSystem) {
          const isCommonOre = STRIP_MINER_ORES.has(effectiveTarget.toLowerCase());
          const allSystemLocations = isCommonOre
            ? mapStore.findClosestMiningLocations(effectiveTarget, bot.system, blacklist, useDeepCore)
            : mapStore.findOreLocations(effectiveTarget, blacklist, blacklist.length > 0, useDeepCore);
          const systemLocations = allSystemLocations
            .filter(loc => {
              const matches = loc.systemId === configuredSystem;
              return matches;
            })
            .filter(loc => locations.some(l => l.poiId === loc.poiId && l.systemId === loc.systemId))
            .map(loc => {
              const route = findMiningRoute(bot.system, loc.systemId, blacklist, allowFrontier);
              const jumps = route ? route.length - 1 : Infinity;
              return { ...loc, resourceId: effectiveTarget, jumpsAway: jumps, score: 0, jumps };
            })
            .filter(loc => loc.jumps !== Infinity && loc.jumps <= maxJumps && !excludedNavSystems.has(loc.systemId));

          if (systemLocations.length > 0) {
            scoredLocations = systemLocations;
          } else {
            // Configured system has no REACHABLE valid POI for this ore. Fall back
            // to the same local-vs-retry rule: only mine locally when every quota
            // ore is full, otherwise retry (keep searching other systems/ores).
            const decision = await handleNoReachableTarget(
              ctx, settings, miningType, totalMiningPower, blacklist,
              canMineHiddenRadioactive, canMineHiddenIce, bot.username,
              [effectiveTarget, ...Object.keys(quotas)], quotas, bot.factionStorage, hasModulatedLaser,
              deepCoreCap.canMineHidden, deepCoreCap.canMineVisibleDeepCore
            );
            if (decision === "retry") {
              excludedNavSystems.clear();
              continue;
            }
            ctx.log("warn", `Configured system ${configuredSystem} has no valid ${effectiveTarget} POIs — mining locally (all quotas full)`);
            scoredLocations = [];
            targetSystemId = bot.system;
          }
        } else {
          const allOreLocations = mapStore.findOreLocations(effectiveTarget, blacklist, blacklist.length > 0, useDeepCore);
          const scoredLocationsLocal = allOreLocations
            .filter(loc => {
              const matches = locations.some(l => l.poiId === loc.poiId && l.systemId === loc.systemId);
              return matches;
            })
            .map(loc => {
              const route = findMiningRoute(bot.system, loc.systemId, blacklist, allowFrontier);
              // A null route means every path to this system runs through a
              // blacklisted system — treat it as unreachable so we pick the next
              // best system for this ore instead of "mining locally".
              const jumps = route ? route.length - 1 : Infinity;
              return { ...loc, resourceId: effectiveTarget, jumpsAway: jumps, score: 0, jumps };
            })
.filter(loc => loc.jumps !== Infinity && loc.jumps <= maxJumps && !excludedNavSystems.has(loc.systemId))
             .filter(loc => {
               // Coordination: reject systems that are already at max bot capacity
               if (settings.enableCoordination && settings.maxBotsPerSystem > 0) {
                 if (isSystemOvercrowded(loc.systemId, settings.maxBotsPerSystem, bot.username)) {
                   ctx.log("coordination", `Skipping ${loc.poiName} in ${loc.systemId} — already at max ${settings.maxBotsPerSystem} miners`);
                   return false;
                 }
               }
               return true;
             })
              .sort((a, b) => {
                if (a.systemId === bot.system && b.systemId !== bot.system) return -1;
                if (b.systemId === bot.system && a.systemId !== bot.system) return 1;
                const isCommon = STRIP_MINER_ORES.has(effectiveTarget.toLowerCase());
                // Prefer-closest mode: pick the nearest system holding this ore,
                // ignoring how full it is. Quotas are unaffected — this only
                // reorders candidate systems. Nearest first, then fuller as a
                // tie-breaker within the same jump count.
                if (settings.preferClosestDeposit) {
                  if (a.jumps !== b.jumps) return a.jumps - b.jumps;
                  const aRem = a.remaining ?? 0;
                  const bRem = b.remaining ?? 0;
                  if (aRem !== bRem) return bRem - aRem;
                  return (b.richness ?? 0) - (a.richness ?? 0);
                }
                if (isCommon) {
                 if (a.jumps !== b.jumps) return a.jumps - b.jumps;
                 const aRem = a.remaining ?? 0;
                 const bRem = b.remaining ?? 0;
                 if (aRem !== bRem) return bRem - aRem;
                 return (b.richness ?? 0) - (a.richness ?? 0);
               }
               const aRem = a.remaining ?? 0;
               const bRem = b.remaining ?? 0;
               if (aRem !== bRem) return bRem - aRem;
               if (a.jumps !== b.jumps) return a.jumps - b.jumps;
               // Coordination: prefer systems with fewer miners assigned
               if (settings.enableCoordination) {
                 const aMinerCount = getMinerCountForSystem(a.systemId, bot.username);
                 const bMinerCount = getMinerCountForSystem(b.systemId, bot.username);
                 if (aMinerCount !== bMinerCount) return aMinerCount - bMinerCount;
               }
               return 0;
              });
            // DEBUG: show exactly which systems hold this ore and how reachable
            // each is, so we can see the bot is genuinely trying alternatives
            // rather than blindly mining locally.
            const reachableSummary = [...new Set(scoredLocationsLocal.map(l => `${l.systemId}(${l.jumps}j)`))].join(", ");
            ctx.log("debug", `Ore ${effectiveTarget}: reachable systems from ${bot.system} = [${reachableSummary || "NONE — all routes blacklisted/depleted/out of range"}]${excludedNavSystems.size ? ` (excluded: ${[...excludedNavSystems].join(", ")})` : ""}`);
            scoredLocations = scoredLocationsLocal;
         }

        const chosenLoc = scoredLocations.length > 0 ? scoredLocations[0] : undefined;

        if (!chosenLoc) {
          ctx.log("warn", `No ${effectiveTarget} locations within ${maxJumps} jumps`);
          
          // CRITICAL FIX: For forced targets (global override), NEVER switch to a different ore.
          // Deep sleep and retry on the next cycle instead.
          if (hasGlobalTarget) {
            ctx.log("error", `Forced target ${effectiveTarget} has no accessible locations within ${maxJumps} jumps — deep sleeping instead of switching targets`);
            const candidateOres = [effectiveTarget, ...Object.keys(quotas).filter(ore => quotas[ore] > 0 && !isDeepCoreOre(ore))];
            const decision = await handleNoReachableTarget(
              ctx, settings, miningType, totalMiningPower, blacklist,
              canMineHiddenRadioactive, canMineHiddenIce, bot.username,
              candidateOres, quotas, bot.factionStorage, hasModulatedLaser,
              deepCoreCap.canMineHidden, deepCoreCap.canMineVisibleDeepCore
            );
            if (decision === "retry") {
              excludedNavSystems.clear();
              continue;
            }
            await reportNoViableTargetsAndDeepSleep(
              ctx, settings, miningType, totalMiningPower, blacklist,
              canMineHiddenRadioactive, canMineHiddenIce, bot.username, candidateOres,
              hasModulatedLaser, bot.system, maxJumps, allowFrontier, canMineHiddenPois,
              deepCoreCap.canMineHidden, deepCoreCap.canMineVisibleDeepCore
            );
            continue;
          }
          
           // Loop through ALL quota ores to find one with locations within range
           // This ensures we try every available ore before giving up.
           // CRITICAL: Exclude jettison-listed ores (e.g. iron/copper when station
           // storage is full). Selecting them here makes the miner fly out, mine,
           // and immediately jettison the ore — a pointless loop that wastes fuel
           // and time. findFirstAvailableQuotaTarget already filters these; this
           // manual loop must do the same.
           let foundAlternative = false;
           const altJettisonSet = new Set(getJettisonListForMiningType(settings, miningType).map(o => o.toLowerCase()));
           const allQuotaOres = Object.keys(quotas).filter(ore => quotas[ore] > 0 && !isDeepCoreOre(ore) && !altJettisonSet.has(ore.toLowerCase()));
           
           for (const oreId of allQuotaOres) {
             if (oreId === effectiveTarget) continue;
             
             ctx.log("mining", `Trying alternative quota target: ${oreId}`);
             
             // Find locations for this target
             const altLocations = mapStore.findOreLocations(oreId, blacklist, blacklist.length > 0, useDeepCore).filter(loc => {
               const sys = mapStore.getSystem(loc.systemId);
                const poi = sys?.pois.find(p => p.id === loc.poiId);
                if (!poi) {
                  // POI not in local system POI list (hidden POI not yet discovered).
                  // If map data marks it as deep_core_only, block miners without deep core access.
                  if (loc.isDeepCoreOnly && !deepCoreCap.canMineHidden) return false;
                  return true;
                }
               // Deep-core-only POIs require deep core equipment: hidden ones need scanner+extractor, visible ones need extractor.
               if (poi.deep_core_only) {
                 if (miningType === "ore") {
                   if (poi.hidden === true && !deepCoreCap.canMineHidden) return false;
                   if (poi.hidden !== true && !deepCoreCap.canMineVisibleDeepCore) return false;
                 } else if (miningType === "radioactive") {
                   if (poi.hidden === true && !canMineHiddenRadioactive) return false;
                   if (poi.hidden !== true && isDeepCoreRadioactiveOre(oreId) && !deepCoreCap.canMineVisibleDeepCore) return false;
                 } else if (miningType === "ice") {
                   if (poi.hidden === true && !canMineHiddenIce) return false;
                 }
               }
               if (miningType === "ore") {
                 if (poi.hidden === true && !canMineHiddenPois) return false;
                 return true;
               }
               if (miningType === "radioactive") {
                 if (isForbiddenRadioactiveSystem(loc.systemId, allowFrontier, allowFactionGateFrontier)) return false;
                 if (poi.hidden === true && !canMineHiddenRadioactive) return false;
                 return true;
               }
               if (miningType === "gas") {
                 return true;
               }
               if (miningType === "ice") {
                 if (poi.hidden === true && !canMineHiddenIce) return false;
                 return true;
               }
               return true;
             }).filter(loc => {
              if (settings.ignoreDepletion) return true;
              const sys = mapStore.getSystem(loc.systemId);
              const poi = sys?.pois.find(p => p.id === loc.poiId);
              const oreEntry = poi?.ores_found.find(o => o.item_id === oreId);
              if (!oreEntry?.depleted) return true;
              return isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs);
             }).filter(loc => {
               // Skip POIs where we have scan data showing remaining <= 300 and no supported_power
               // Modulated mining lasers bypass this since they can adjust to power 1
               const hasScanData = loc.minutesSinceScan !== Infinity;
               const isLowRemainingWithUnknownPower = shouldEnforceStandardMiningLimits(effectiveTarget, hasModulatedLaser) && hasScanData && loc.remaining <= 300 && (!loc.supportedPower || loc.supportedPower <= 0);
               if (isLowRemainingWithUnknownPower) {
                 return false;
               }
               // Skip POIs where our mining power exceeds 4x the supported_power (too sparse)
               if (shouldEnforceStandardMiningLimits(effectiveTarget, hasModulatedLaser) && totalMiningPower > 0 && loc.supportedPower && loc.supportedPower > 0 && totalMiningPower > loc.supportedPower * 4) {
                 return false;
               }
               return true;
             });
             
             if (altLocations.length === 0) {
              ctx.log("mining", `No locations found for ${oreId} — trying next ore`);
              continue;
            }
            
// Check if any locations are within range
             const allAltLocations = mapStore.findOreLocations(oreId, blacklist, blacklist.length > 0, useDeepCore);
             const altScoredLocations = allAltLocations
               .filter(loc => altLocations.some(l => l.poiId === loc.poiId && l.systemId === loc.systemId))
               .filter(loc => {
                 // Coordination: reject systems that are already at max bot capacity
                 if (settings.enableCoordination && settings.maxBotsPerSystem > 0) {
                   if (isSystemOvercrowded(loc.systemId, settings.maxBotsPerSystem, bot.username)) {
                     return false;
                   }
                 }
                 return true;
               })
                .map(loc => {
                 const route = findMiningRoute(bot.system, loc.systemId, blacklist, allowFrontier);
                 const jumps = route ? route.length - 1 : Infinity;
                 return { ...loc, resourceId: oreId, jumpsAway: jumps, score: 0, jumps };
               })
               .filter(loc => loc.jumps !== Infinity && loc.jumps <= maxJumps && !excludedNavSystems.has(loc.systemId))
              .sort((a, b) => {
                if (a.systemId === bot.system && b.systemId !== bot.system) return -1;
                if (b.systemId === bot.system && a.systemId !== bot.system) return 1;
                const isCommonA = STRIP_MINER_ORES.has(a.resourceId.toLowerCase());
                const isCommonB = STRIP_MINER_ORES.has(b.resourceId.toLowerCase());
                if (isCommonA || isCommonB) {
                  if (a.jumps !== b.jumps) return a.jumps - b.jumps;
                  const aRem = a.remaining ?? 0;
                  const bRem = b.remaining ?? 0;
                  if (aRem !== bRem) return bRem - aRem;
                  return (b.richness ?? 0) - (a.richness ?? 0);
                }
                const aRem = a.remaining ?? 0;
                const bRem = b.remaining ?? 0;
                if (aRem !== bRem) return bRem - aRem;
                if (a.jumps !== b.jumps) return a.jumps - b.jumps;
                return 0;
              });
            
            if (altScoredLocations.length > 0) {
              // Found a valid alternative within range
              ctx.log("mining", `Switching to alternative target ${oreId} with accessible locations`);
              effectiveTarget = oreId;
              scoredLocations = altScoredLocations;
              targetSystemId = altScoredLocations[0].systemId;
              targetPoiId = altScoredLocations[0].poiId;
              targetPoiName = altScoredLocations[0].poiName;
              foundAlternative = true;
              ctx.log("mining", `Found ${altScoredLocations.length} locations for ${effectiveTarget} within ${maxJumps} jumps`);
              break;
            }
          }
          
          if (!foundAlternative) {
            const candidateOres = [effectiveTarget, ...allQuotaOres];
            const decision = await handleNoReachableTarget(
              ctx, settings, miningType, totalMiningPower, blacklist,
              canMineHiddenRadioactive, canMineHiddenIce, bot.username,
              candidateOres, quotas, bot.factionStorage,
              undefined, deepCoreCap.canMineHidden, deepCoreCap.canMineVisibleDeepCore
            );
            if (decision === "retry") {
              excludedNavSystems.clear();
              continue;
            }
            // Local mining is acceptable only when every quota ore is at/above quota.
            ctx.log("warn", `No quota targets have available locations within ${maxJumps} jumps — mining locally (all quotas full)`);
            targetSystemId = bot.system;
            const localPoi = findMiningPoi(
              currentPois,
              miningType,
              effectiveTarget,
              miningType === "radioactive" ? canMineHiddenRadioactive : canMineHiddenPois,
              depletionTimeoutMs,
              deepCoreCap.canMineHidden, deepCoreCap.canMineVisibleDeepCore,
              bot.system,
            );
            if (localPoi) {
              targetPoiId = localPoi.id;
              targetPoiName = localPoi.name;
              ctx.log("mining", `No ${effectiveTarget} locations within ${maxJumps} jumps — mining locally at ${localPoi.name}`);
            } else {
              ctx.log("warn", `No ${effectiveTarget} locations within ${maxJumps} jumps and no local POI available`);
              await ctx.sleep(30000);
              continue;
            }
          }
        }

        // ── Recovered session upgrade check ──
        // If we have a recovered session, check if the best scored location is
        // significantly better than the session's current POI. If so, abandon
        // the old session and start fresh at the better location.
        if (scoredLocations.length > 0 && scoredLocations[0].poiId) {
          if (recoveredSession) {
            const bestLoc = scoredLocations[0];
            const sessionPoiId = recoveredSession.targetPoiId;
            const sessionPoiName = recoveredSession.targetPoiName;

            if (bestLoc.poiId !== sessionPoiId) {
              const bestIsHidden = bestLoc.isHidden;
              const sessionIsHidden = sessionPoiId ? (() => {
                const sys = mapStore.getSystem(recoveredSession.targetSystemId);
                const poi = sys?.pois.find(p => p.id === sessionPoiId);
                return poi?.hidden ?? false;
              })() : false;

              let shouldUpgrade = false;
              let upgradeReason = "";

              if (bestIsHidden && !sessionIsHidden) {
                shouldUpgrade = true;
                upgradeReason = `hidden POI upgrade (${bestLoc.poiName} vs ${sessionPoiName})`;
              } else if (!bestIsHidden && !sessionIsHidden) {
                const sessionSys = mapStore.getSystem(recoveredSession.targetSystemId);
                const sessionPoi = sessionSys?.pois.find(p => p.id === sessionPoiId);
                const sessionResource = sessionPoi?.resources?.find(r => r.resource_id === effectiveTarget);
                const sessionRemaining = sessionResource?.remaining ?? 0;
                const sessionRichness = sessionResource?.richness ?? 0;

                if (bestLoc.remaining >= sessionRemaining * 2 && bestLoc.remaining > 1000) {
                  shouldUpgrade = true;
                  upgradeReason = `much larger pool (${bestLoc.remaining.toLocaleString()} vs ${sessionRemaining.toLocaleString()})`;
                } else if (bestLoc.richness >= sessionRichness * 2 && bestLoc.richness > 10) {
                  shouldUpgrade = true;
                  upgradeReason = `much higher richness (${bestLoc.richness} vs ${sessionRichness})`;
                } else if (bestLoc.score - (recoveredSession as any).lastKnownScore > 50) {
                  shouldUpgrade = true;
                  upgradeReason = `significantly better score (${bestLoc.score} vs session)`;
                }
              }

              if (shouldUpgrade) {
                ctx.log("mining", `Upgrading mining location: ${upgradeReason} — abandoning old session`);
                await failMiningSession(bot.username, `Location upgrade: ${upgradeReason}`);
                recoveredSession = null;
              } else {
                ctx.log("mining", `Keeping recovered session at ${sessionPoiName} (no significant upgrade available)`);
              }
            }
          }
        }

        if (chosenLoc) {
          targetSystemId = chosenLoc.systemId;
          targetPoiId = chosenLoc.poiId;
          targetPoiName = chosenLoc.poiName;
        }

        // Respect the persistent temp-blacklist: if the chosen target system was
        // banned (dangerous repeater ambush) within the last 6h, exclude it and
        // reselect instead of flying back into the death-trap.
        if (targetSystemId && targetSystemId !== bot.system && isTempBlacklisted(targetSystemId)) {
          ctx.log("mining", `Target ${targetSystemId} is temp-blacklisted (dangerous repeaters) — excluding and reselecting`);
          excludedNavSystems.add(targetSystemId);
          if (recoveredSession) {
            await failMiningSession(bot.username, `Target ${targetSystemId} temp-blacklisted (dangerous repeaters)`);
            recoveredSession = null;
          }
          continue;
        }

        // Respect the permanent combat-fleet blacklist: a system with big-bad
        // repeaters is off limits unless this miner has a Combat Drone escort.
        if (targetSystemId && targetSystemId !== bot.system && !hasCombatEscort && isCombatFleetBlacklisted(targetSystemId)) {
          ctx.log("mining", `Target ${targetSystemId} requires a Combat Drone escort (perm-blacklisted) — excluding and reselecting`);
          excludedNavSystems.add(targetSystemId);
          if (recoveredSession) {
            await failMiningSession(bot.username, `Target ${targetSystemId} requires a Combat Drone escort`);
            recoveredSession = null;
          }
          continue;
        }

        // Create mining session if we don't have one and we're targeting a specific POI
        if (!recoveredSession && targetPoiId) {
          const sysData = mapStore.getSystem(targetSystemId);
          const session = createMiningSession({
            botUsername: bot.username,
            miningType: miningType,
            targetResourceId: effectiveTarget,
            targetResourceName: effectiveTarget,
            targetSystemId,
            targetSystemName: sysData?.name || targetSystemId,
            targetPoiId,
            targetPoiName,
            homeSystem,
            isQuotaDriven,
            quotaTarget: isQuotaDriven ? (quotas[effectiveTarget] || 0) : undefined,
          });
          await startMiningSession(session);
          recoveredSession = session;
          ctx.log("mining", `Started mining session: ${session.targetResourceName} @ ${session.targetPoiName}`);

          // Register with coordination system
          if (settings.enableCoordination) {
            registerCoordinationTarget(bot.username, targetSystemId, targetPoiId);
          }
        }

        // ── Flock leader announces target ──
        if (isFlockLeader && settings.flockEnabled && settings.flockName) {
          const rallySystem = flockGroup?.rallySystem;
          await announceFlockTarget(
            settings.flockName,
            bot.username,
            targetSystemId,
            targetPoiId,
            targetPoiName,
            effectiveTarget,
            miningType,
            rallySystem,
          );
          ctx.log("flock", `Announced target to flock: ${targetPoiName} @ ${targetSystemId} (${miningType})`);
          flockPhase = "traveling";
          await updateFlockPhase(settings.flockName, "traveling", isFlockLeader);
        }
      }
    } else {
      // No specific target - mine in configured harvesting system or locally
      if (configuredSystem && configuredSystem !== bot.system) {
        ctx.log("mining", `No specific target - traveling to configured harvesting system ${configuredSystem}`);
        targetSystemId = configuredSystem;
      } else {
        // For deep core miners, try to find a local deep core target before falling back to general local mining
        const fieldTestActive = await hasFieldTestMission(ctx);
        const deepCoreCap = await getDeepCoreCapability(ctx, fieldTestActive);
        if (deepCoreCap.canMineVisibleDeepCore && Object.keys(quotas).some(q => isDeepCoreOre(q))) {
          // Check if any deep core ores are available in the local system
          const localSystem = mapStore.getSystem(bot.system);
          if (localSystem) {
            const deepCorePois = localSystem.pois.filter(p =>
              isOreBeltPoi(p.type) || (p.hidden === true && deepCoreCap.canMineHidden)
            );
            for (const poi of deepCorePois) {
              const deepCoreOres = poi.ores_found?.filter(o =>
                isDeepCoreOre(o.item_id) &&
                !o.depleted &&
                quotas[o.item_id] > 0
              );
              if (deepCoreOres && deepCoreOres.length > 0) {
                // Found local deep core ore - set as target
                const targetOre = deepCoreOres[0];
                effectiveTarget = targetOre.item_id;
                targetSystemId = bot.system;
                ctx.log("mining", `Deep core miner: found local deep core target ${effectiveTarget} in ${bot.system} - using instead of general local mining`);
                break;
              }
            }
          }
        }

        if (!effectiveTarget) {
          ctx.log("mining", `No specific ${resourceLabel} target - mining locally in ${bot.system}`);
          targetSystemId = bot.system;
        }
      }
      // Clear any active session since we're mining without a specific target
      if (recoveredSession) {
        await completeMiningSession(bot.username);
        recoveredSession = null;
      }
    }

    // ── Field test mission: force navigation to markeb, then jump to ironpeak ──
    // During field_test mission, we may not have the survey scanner yet,
    // so we use the directional jump method to reach ironpeak hidden pockets
    if (fieldTestActive && effectiveTarget === "exotic_matter") {
      ctx.log("mining", "Field test mission: forcing navigation to markeb system");
      targetSystemId = "markeb";
      
      // Check if we're already in markeb
      if (bot.system !== "markeb") {
        ctx.log("mining", "Navigating to markeb system as waypoint before ironpeak...");
        // We'll handle this in the navigation section below
      } else {
        ctx.log("mining", "Already in markeb system - will jump to ironpeak for mining");
        // Set the target POI to ironpeak (hidden pocket)
        targetPoiId = "ironpeak";
        targetPoiName = "Ironpeak";
      }
    }

    // ── Navigate to target system if needed ──
    if (targetSystemId && targetSystemId !== bot.system) {
      yield "navigate_to_target";
      if (recoveredSession) {
        await updateMiningSession(bot.username, { state: "traveling_to_ore" });
      }
      
      // Update flock phase to traveling for leader
      if (isFlockLeader && settings.flockEnabled && settings.flockName) {
        flockPhase = "traveling";
        await updateFlockPhase(settings.flockName, "traveling", isFlockLeader);
      }

      // Flock followers wait for leader to arrive first (optional synchronization)
      if (!isFlockLeader && settings.flockEnabled && settings.flockName) {
        ctx.log("flock", "Waiting 5s for leader to jump first...");
        await ctx.sleep(5000);
      }

      // CRITICAL FIX: If rally system is configured, navigate to it first as a waypoint
      const rallySystem = flockGroup?.rallySystem;
      
      // FIELD TEST MISSION: Navigate to markeb first, then jump to ironpeak
      if (fieldTestActive && targetSystemId === "markeb") {
        ctx.log("mining", "Field test mission: navigating to markeb system...");
        const markebArrived = await navigateToSystem(ctx, "markeb", safetyOpts);
        if (markebArrived) {
          ctx.log("mining", "Arrived at markeb system - now jumping to ironpeak hidden pocket...");
          // After arriving at markeb, set target to ironpeak
          targetSystemId = "ironpeak";
          targetPoiId = "ironpeak";
          targetPoiName = "Ironpeak";
          
          // Now navigate to ironpeak
          const ironpeakArrived = await navigateToSystem(ctx, "ironpeak", safetyOpts);
          if (!ironpeakArrived) {
            ctx.log("error", "Failed to reach ironpeak from markeb — will retry next cycle");
            await ctx.sleep(30000);
            continue;
          }
          ctx.log("mining", "Successfully arrived at ironpeak - ready to mine exotic_matter");
        } else {
          ctx.log("error", "Failed to reach markeb system — will retry next cycle");
          await ctx.sleep(30000);
          continue;
        }
      } else if (rallySystem && settings.flockEnabled && settings.flockName && rallySystem !== bot.system && rallySystem !== targetSystemId) {
        ctx.log("flock", `Navigating to rally system ${rallySystem} as waypoint before mining target...`);
        const rallyArrived = await navigateToSystem(ctx, rallySystem, safetyOpts);
        if (rallyArrived) {
          ctx.log("flock", `Arrived at rally system ${rallySystem} — proceeding to mining target ${targetSystemId}`);
          // Brief pause to sync with flock members
          await ctx.sleep(2000);
        } else {
          ctx.log("error", `Failed to reach rally system ${rallySystem} — proceeding directly to mining target`);
        }
      }

      // Announce destination and signal escorts before jumping
      const minerSettings = await getMinerSettings(bot.username);
      // Send chat message to escort channel
      const chatChannel = getBotChatChannel();
      chatChannel.send({ sender: bot.username, recipients: [], channel: "escort", content: `Going to ${targetSystemId}` });
      ctx.log("escort", `Sent going to ${targetSystemId}`);

      ctx.log("escort", `Signaling escorts to jump to ${targetSystemId}...`);
      await signalEscort(ctx, "jump", targetSystemId, "chat"); // Default to faction for signals
      await ctx.sleep(2000); // Brief pause to let escorts read the signal

      const travelOpts = {
        ...safetyOpts,
        skipBlacklist: hasCloak && bot.isCloaked && settings.cloakIgnoreBlacklist,
        onBeforeJump: async (nextSystem: string, jumpNumber: number) => {
          const chatChannel = getBotChatChannel();
          chatChannel.send({ sender: bot.username, recipients: [], channel: "escort", content: `Jumping to ${nextSystem}` });
          ctx.log("escort", `Sent jumping to ${nextSystem}`);
        }
      };

      const preNavFuelCells = getCargoFuelCells(bot);
      const fuelAdequacy = await checkFuelCellAdequacy(ctx, targetSystemId, homeSystem, bot);
      if (!fuelAdequacy.adequate) {
        ctx.log("mining", `Inadequate fuel cells before navigating to ${targetSystemId}: ${fuelAdequacy.reason} — returning home to restock first`);
        yield "return_home";
        yield "pre_return_fuel";
        if (recoveredSession) {
          await updateMiningSession(bot.username, { state: "returning_home" });
        }
        const returnFueled = await ensureFueled(ctx, safetyOpts.fuelThresholdPct);
        if (!returnFueled) {
          const { pois: currentPois } = await getSystemInfo(ctx);
          const currentStation = findStation(currentPois);
          if (currentStation) {
            await refuelAtStation(ctx, currentStation, safetyOpts.fuelThresholdPct);
          }
        }
        const homeArrived = await travelToSystemSmart(ctx, homeSystem, safetyOpts, frontierCfg);
        if (!homeArrived) {
          ctx.log("error", "Failed to return home for fuel cells — will retry next cycle");
          await ctx.sleep(30000);
          continue;
        }
        const docked = await returnHomeAndDock(ctx, settings, settings.homeStation, homeSystem, safetyOpts, frontierCfg);
        if (!docked) {
          ctx.log("error", "Failed to dock at home station to restock fuel cells — will retry next cycle");
          await ctx.sleep(30000);
          continue;
        }
        const stocked = await ensureFuelCellsStocked(ctx);
        if (!stocked) {
          ctx.log("error", "Could not restock fuel cells at home station — waiting before retry (check faction storage / resupply settings)");
          await ctx.sleep(30000);
          continue;
        }
        ctx.log("mining", "Restocked fuel cells at home — restarting mining cycle");
        continue;
      }

      ctx.log("mining", `Navigating to ${targetSystemId} for ${effectiveTarget || resourceLabel || miningType} mining (fuel cells: ${preNavFuelCells.cells}, ${preNavFuelCells.fuel} fuel — ${fuelAdequacy.reason})`);

      const arrived = await travelToSystemSmart(ctx, targetSystemId, travelOpts, frontierCfg);
      if (!arrived) {
        // CRITICAL: do NOT fall back to local mining here. The whole point of the
        // quota-driven targeting is to keep searching for a reachable ore/system.
        // Exclude this system and re-run target selection next cycle so we pick the
        // next best system for this ore, or the next ore if every system for this
        // one is blacklisted/depleted. We only ever "mine locally" when EVERY quota
        // ore is at/above its quota (handled in handleNoReachableTarget).
        ctx.log("error", `Failed to reach target system ${targetSystemId} — excluding it and retrying with the next best ore/system instead of mining locally`);
        excludedNavSystems.add(targetSystemId);
        if (recoveredSession) {
          await failMiningSession(bot.username, `Navigation failed to ${targetSystemId} (blacklisted/unreachable)`);
          recoveredSession = null;
        }
        await ctx.sleep(5000);
        continue;
      }
      // Navigation succeeded — clear past exclusions so future cycles re-evaluate
      // all systems freely (a system may become reachable again later).
      excludedNavSystems.clear();
      
      // CRITICAL FIX: Check cargo after traveling to target system (both success and failure cases)
      // If cargo is full, return home to deposit before traveling to POI
      await bot.refreshCargoAndStorage();
      const postTravelFillRatio = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
      if (postTravelFillRatio >= cargoThresholdRatio) {
        ctx.log("mining", `Cargo full (${Math.round(postTravelFillRatio * 100)}%) after arriving at ${targetSystemId} — returning home to deposit before continuing`);
        
        // Find current station for refueling if needed (before we return home)
        const { pois: currentPois } = await getSystemInfo(ctx);
        const currentStation = findStation(currentPois);
        const currentStationPoi = currentStation ? { id: currentStation.id, name: currentStation.name } : null;
        
        yield "return_home";
        yield "pre_return_fuel";
        if (recoveredSession) {
          await updateMiningSession(bot.username, { state: "returning_home" });
        }
        const returnFueled = await ensureFueled(ctx, safetyOpts.fuelThresholdPct);
        if (!returnFueled && currentStationPoi) {
          const refueled = await refuelAtStation(ctx, currentStationPoi, safetyOpts.fuelThresholdPct);
          if (!refueled) {
            ctx.log("error", "Could not refuel before return — waiting for fuel to restock, will retry next cycle");
            await ctx.sleep(30000);
            continue;
          }
        }
        
        const homeArrived = await travelToSystemSmart(ctx, homeSystem, safetyOpts, frontierCfg);
        if (!homeArrived) {
          ctx.log("error", "Failed to return to home system — will retry next cycle");
        }
        const docked = await returnHomeAndDock(ctx, settings, settings.homeStation, homeSystem, safetyOpts, frontierCfg);
        if (!docked) {
          ctx.log("error", "Failed to dock at home station to deposit cargo — will retry next cycle");
          await ctx.sleep(30000);
          continue;
        }
        yield "deposit_cargo";
        await dumpCargo(ctx, settings);
        await bot.refreshCargo();
        const remainingCargo = bot.inventory.filter(i => i.quantity > 0 && !i.itemId.toLowerCase().includes("fuel") && !i.itemId.toLowerCase().includes("energy_cell"));
        if (remainingCargo.length > 0) {
          const itemsLeft = remainingCargo.map(i => `${i.quantity}x ${i.name}`).join(", ");
          ctx.log("error", `Cargo deposit FAILED — items still in cargo: ${itemsLeft}`);
          await ctx.sleep(5000);
          continue;
        }
        ctx.log("mining", "Cargo deposited — refueling before next cycle");
        await tryRefuel(ctx, { skipApprovedCheck: true });
        ctx.log("mining", "Cargo deposited — restarting mining cycle");
        continue;
      }

      // Only do post-arrival processing if we successfully arrived
      if (arrived) {
        // CRITICAL FIX: Re-validate deep core equipment after jump timeout failure.
        // Jump timeouts can leave the bot in an inconsistent state where equipment
        // detection may have failed. Re-check and re-apply deep core restrictions.
        if (effectiveTarget && isDeepCoreOre(effectiveTarget)) {
          ctx.log("mining", "Re-validating deep core equipment after jump failure...");
          const deepCoreCapRecheck = await getDeepCoreCapability(ctx, fieldTestActive);
          if (!deepCoreCapRecheck.canMineVisibleDeepCore) {
            ctx.log("error", "Deep core equipment not detected after jump failure — cannot mine deep core ore");
            ctx.log("error", "  Clearing deep core target to prevent mining wrong ore type");
            effectiveTarget = "";
            if (recoveredSession) {
              ctx.log("mining", "Abandoning recovered session: equipment lost after jump timeout");
              await failMiningSession(bot.username, "Deep core equipment lost after jump timeout");
              recoveredSession = null;
            }
          } else {
            ctx.log("mining", "Deep core equipment re-validated after jump failure");
          }
        }
        
        if (recoveredSession) {
          await updateMiningSession(bot.username, { state: "mining" });
        }

        // MAP UPDATE: Record successful system arrival and update connections
        // Get the fresh system info to update the map with current POI data
        const { pois: newPois, systemId: newSystemId, connections: newConnections } = await getSystemInfo(ctx);
        if (newSystemId && newPois.length > 0) {
          mapStore.updateSystem({
            id: newSystemId,
            pois: newPois.map(p => ({
              id: p.id,
              name: p.name,
              type: p.type,
            })),
            connections: newConnections,
            last_visited: new Date().toISOString(),
          });
          ctx.log("map", `Updated map for ${newSystemId}: ${newPois.length} POIs, ${newConnections?.length || 0} connections`);
        }
        
        if (settings.flockEnabled && settings.flockName) {
          // Update flock phase after successful arrival
          await updateFlockPhase(settings.flockName, "traveling", isFlockLeader);
        }
      }
    }

    if (bot.state !== "running") break;

    // ── Determine active jettison list (gas, ice, deep core, or regular) ──
    const isDeepCoreMining = effectiveTarget && isDeepCoreOre(effectiveTarget);
    const isGasMining = miningType === "gas";
    const isIceMining = miningType === "ice";
    const activeJettisonList = isGasMining && settings.jettisonGas.length > 0
      ? settings.jettisonGas
      : isIceMining && settings.jettisonIce.length > 0
        ? settings.jettisonIce
        : isDeepCoreMining && settings.deepCoreJettisonOres.length > 0
          ? settings.deepCoreJettisonOres
          : settings.jettisonOres;

    // ── Find mining POI and station in current system ──
    // Survey for hidden POIs if radioactive mining with a survey scanner
    if (miningType === "radioactive" && canSurveyHiddenRadioactive) {
      await surveySystemForHiddenPois(ctx);
    }
    yield (miningType === "ice" ? "find_ice_field" : (miningType === "ore" || miningType === "radioactive" ? "find_ore_belt" : "find_gas_cloud"));
    const { pois: initialPois, systemId } = await getSystemInfo(ctx);
    ctx.log("debug", `[ARRIVAL] Arrived at systemId=${systemId}, bot.system=${bot.system}, pois=${initialPois.length}, bot.poi="${bot.poi || ''}"`);
    if (initialPois.length > 0) {
      const poiTypeList = initialPois.map(p => `${p.id}=${p.type}`).join(", ");
      ctx.log("debug", `[ARRIVAL] Server POIs in ${systemId}: ${poiTypeList}`);
    }
    if (systemId) bot.system = systemId;
    let scanResources: Array<any> = [];
    let hasScanResources = false;

    // CRITICAL MAP UPDATE: Record system visit and update POI data
    // Miners are excellent map data sources since they visit systems frequently
    if (systemId && initialPois.length > 0) {
      mapStore.updateSystem({
        id: systemId,
        pois: initialPois.map(p => ({
          id: p.id,
          name: p.name,
          type: p.type,
        })),
        last_visited: new Date().toISOString(),
      });
      ctx.log("map", `Updated map data for system ${systemId}: ${initialPois.length} POIs recorded`);
    }

    let pois = initialPois;
    let miningPoi: { id: string; name: string } | null = null;
    let stationPoi: { id: string; name: string } | null = null;

    const station = findStation(pois);
    if (station) stationPoi = { id: station.id, name: station.name };

// ── Check if already at a suitable POI ──
    // Only apply for hidden POIs or deep core ores (to allow extractor-only mining in hidden POIs)
    if (bot.poi && bot.poi !== "") {
      const currentPoiData = pois.find(p => p.id === bot.poi);
      let currentPoi: any = currentPoiData;
      if (!currentPoi) {
        // Check map store for hidden POIs
        const sysData = mapStore.getSystem(bot.system);
        currentPoi = sysData?.pois.find(p => p.id === bot.poi);
      }
      if (currentPoi && effectiveTarget) {
        const isHidden = currentPoi.hidden;
        const currentOres = currentPoi.ores_found || [];
        const canMineHere = (() => {
          if (miningType === "ore") {
            if (isDeepCoreOre(effectiveTarget)) return deepCoreCap.canMineVisibleDeepCore;
            // Ores only exist in mineable POI types (or hidden deep-core POIs).
            return isOreBeltPoi(currentPoi.type || "") || isHidden === true;
          }
          if (miningType === "gas") return isGasCloudPoi(currentPoi.type);
          if (miningType === "ice") return isIceFieldPoi(currentPoi.type) || (isHidden && canMineHiddenIce);
          if (miningType === "radioactive") {
            const isOreBelt = isOreBeltPoi(currentPoi.type) || 
                              (currentPoi.name && (currentPoi.name.toLowerCase().includes('belt') || 
                                                    currentPoi.name.toLowerCase().includes('mineral field') ||
                                                    currentPoi.name.toLowerCase().includes('asteroid')));
            return isOreBelt || (isHidden && canMineHiddenRadioactive);
          }
          return true;
        })();

        // ── CRITICAL FIX: Fetch actual POI resources before deciding if target is available ──
        // This prevents incorrectly marking POIs as depleted when we haven't actually scanned them
        const poiScanResp = await bot.exec("get_poi", { poi_id: bot.poi });
        if (!poiScanResp.error && poiScanResp.result) {
          const scanData = poiScanResp.result as Record<string, unknown>;
           hasScanResources = Array.isArray(scanData.resources);
           scanResources = hasScanResources ? (scanData.resources as Array<any>) : [];
           // Always refresh map resources from an actual POI scan, even when the
           // target ore is absent, so stale ores_found history can't keep pointing
           // at POIs that no longer contain the ore (e.g. radioactive ores that
           // were depleted/removed from a belt).
           if (hasScanResources) {
            const resourceData = scanResources.map((raw: any) => ({
              resource_id: String(raw.resource_id ?? raw.resourceId ?? raw.id ?? ""),
              name: String(raw.name ?? raw.resourceName ?? raw.resource_id ?? ""),
              richness: Number(raw.richness ?? 0),
              remaining: Number(raw.remaining ?? raw.amount ?? raw.count ?? 0),
              max_remaining: Number(raw.max_remaining ?? raw.maxRemaining ?? raw.max ?? 0),
              depletion_percent: Number(raw.depletion_percent ?? raw.depletionPercent ?? 100),
              supported_power: Number(raw.supported_power ?? 0),
            }));
            mapStore.updatePoiResources(bot.system, bot.poi, resourceData);
          }
        }

         const knownTarget = hasScanResources
           ? scanResources.some((r: any) => r.resource_id === effectiveTarget)
           : currentOres.some((o: any) => o.item_id === effectiveTarget);
         const hasTargetInScan = scanResources.some((r: any) => r.resource_id === effectiveTarget);
        if ((knownTarget && canMineHere) || hasTargetInScan) {
          miningPoi = { id: bot.poi, name: currentPoi.name };
        }

        const targetResource = scanResources.find((r: any) => (r.resource_id as string) === effectiveTarget);
        const remaining = (targetResource?.remaining as number) ?? 0;
        const maxRemaining = (targetResource?.max_remaining as number) ?? 0;
        ctx.log("mining", `Pre-scan: ${effectiveTarget} — scanResources=${scanResources.length}, remaining=${remaining}/${maxRemaining}, knownTarget=${knownTarget}, canMineHere=${canMineHere}, miningPoi=${miningPoi?.id}`);
        if (miningPoi) {
          if (targetResource && remaining <= 0) {
            const sysData = mapStore.getSystem(bot.system);
            const existingPoi = sysData?.pois.find(p => p.id === bot.poi);
            const existingOreEntry = existingPoi?.ores_found.find(o => o.item_id === effectiveTarget);
            if (existingOreEntry) {
              ctx.log("mining", `Pre-scan: ${effectiveTarget} depleted at ${currentPoi.name || bot.poi} (${remaining}/${maxRemaining}) — marking depleted`);
              mapStore.markOreDepleted(bot.system, bot.poi, effectiveTarget);
              miningPoi = null;
            } else {
              ctx.log("warn", `Pre-scan: ${effectiveTarget} 0 remaining at ${currentPoi.name || bot.poi} but no prior history — not marking depleted`);
            }
          }
        }
      }
    }

    if (!miningPoi) {
      // Deep core miners may be chasing a hidden POI that only exists as 2nd-hand
      // intel (e.g. faction intel). Such a POI is NOT returned by get_system until
      // the system is actually surveyed, so it looks "missing/depleted" and the bot
      // would wrongly wander off to chase another target. Survey the current system
      // FIRST to discover the hidden POI before giving up on our real target.
      if (effectiveTarget && isDeepCoreOre(effectiveTarget) && targetPoiId && targetSystemId &&
          bot.system === targetSystemId && deepCoreCap.canMineHidden) {
        ctx.log("mining", `Deep core target ${targetPoiName || targetPoiId} is a hidden POI not yet visible in ${bot.system} — surveying to discover it before searching elsewhere`);
        const discovered = await surveySystemForHiddenPois(ctx);
        if (discovered) {
          const checkResp = await bot.exec("get_poi", { poi_id: targetPoiId });
          const scan = checkResp?.result as any;
          const resources = Array.isArray(scan?.resources) ? scan.resources : [];
          const hasTarget = resources.some((r: any) => r.resource_id === effectiveTarget);
          if (hasTarget) {
            miningPoi = { id: targetPoiId, name: targetPoiName || targetPoiId };
            ctx.log("mining", `Discovered hidden deep core target ${miningPoi.name} via survey — proceeding to mine`);
          } else {
            ctx.log("mining", `Surveyed ${bot.system} but ${targetPoiId} does not contain ${effectiveTarget} — falling back to alternative search`);
          }
        } else {
          ctx.log("warn", `Survey to discover ${targetPoiName || targetPoiId} failed — falling back to alternative search`);
        }
      }

      // POI was depleted — search for alternative in current system first
      ctx.log("mining", "Target POI depleted — searching for alternative in current system...");
      const altPoi = pois.find(p => {
        if (p.id === bot.poi) return false;
        // Skip hidden POIs for ore miners who can't mine them
        if (miningType === "ore" && p.hidden === true && !canMineHiddenPois) return false;
        // Match POI type - ores only spawn in mineable POI types
        const isMatchingPoi = (miningType === "ore" && (isOreBeltPoi(p.type) || p.hidden === true)) ||
          (miningType === "radioactive" && (isOreBeltPoi(p.type) || p.hidden === true)) ||
          (miningType === "gas" && isGasCloudPoi(p.type)) ||
          (miningType === "ice" && isIceFieldPoi(p.type));
        if (!isMatchingPoi) return false;
        // Check if the POI has the effectiveTarget and not depleted
        const sysData = mapStore.getSystem(bot.system);
        const storedPoi = sysData?.pois.find(sp => sp.id === p.id);
        if (!storedPoi) return false;
// CRITICAL FIX: Check both resources (scan data) and ores_found (mining history)
        // Prefer resources data since it's the current state
        const resourceEntry = storedPoi.resources?.find(r => r.resource_id === effectiveTarget);
        const oreEntry = storedPoi.ores_found?.find(o => o.item_id === effectiveTarget);
        // If we have resources data (even if empty array), require the ore to be in resources
        // An empty resources array [] means the ore was scanned and is NOT present
        const hasResourcesData = storedPoi.resources !== undefined;
        if (hasResourcesData) {
          if (!resourceEntry) return false;
        } else {
          // No resources data - fall back to mining history
          if (!oreEntry) return false;
        }
        if (oreEntry?.depleted && !isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs)) return false;
        return true;
      });
      if (altPoi) {
        miningPoi = { id: altPoi.id, name: altPoi.name };
        ctx.log("mining", `Found alternative: ${altPoi.name}`);
      } else {
        // No alternative in current system — search broader map for non-depleted locations
        ctx.log("mining", "No alternative in current system — searching map for non-depleted locations...");
        
        // CRITICAL FIX: Find a new quota target that actually has viable locations
        // (not just the current target which may have all locations filtered out as "too sparse")
        let searchTarget = effectiveTarget;
        if (!hasGlobalTarget && Object.keys(quotas).length > 0) {
          // Exclude current target since we know it has no viable locations
          const excludeTarget = effectiveTarget ? [effectiveTarget] : undefined;
          const newTarget = findFirstAvailableQuotaTarget(
            quotas, bot.factionStorage, miningType, settings, mapStore, depletionTimeoutMs,
            canMineHiddenRadioactive, canMineHiddenIce, canMineHiddenPois, excludeTarget, !(hasCloak && bot.isCloaked), totalMiningPower, bot.username,
              blacklist, bot.system, maxJumps, hasModulatedLaser, allowFrontier, allowFactionGateFrontier, deepCoreCap.canMineHidden, deepCoreCap.canMineVisibleDeepCore
          );
          if (newTarget && newTarget !== effectiveTarget) {
            searchTarget = newTarget;
            effectiveTarget = newTarget;
            ctx.log("mining", `Switching to new quota target for alternative search: "${searchTarget}"`);
          } else if (newTarget) {
            searchTarget = newTarget;
            ctx.log("mining", `Quota target confirmed: "${searchTarget}"`);
          }
        }

        const broaderLocationsRaw = mapStore.findOreLocations(searchTarget, blacklist, blacklist.length > 0, useDeepCore);
        const broaderLocations = broaderLocationsRaw.filter(loc => {
          const sys = mapStore.getSystem(loc.systemId);
          const poi = sys?.pois.find(p => p.id === loc.poiId);
          if (!poi) {
            // POI not in local system POI list (hidden POI not yet discovered).
            // If map data marks it as deep_core_only, block miners without deep core access.
            if (loc.isDeepCoreOnly && !deepCoreCap.canMineHidden) return false;
            return true;
          }
           // Ores only spawn in mineable POI types (or hidden deep-core POIs).
           // Deep-core-only POIs require deep core equipment: hidden ones need scanner+extractor, visible ones need extractor.
           if (miningType === "ore") {
             if (poi.deep_core_only) {
               if (poi.hidden === true && !deepCoreCap.canMineHidden) return false;
               if (poi.hidden !== true && !deepCoreCap.canMineVisibleDeepCore) return false;
             }
             if (poi.hidden === true && !canMineHiddenPois) return false;
             if (poi.hidden !== true && !isOreBeltPoi(poi.type || "")) return false;
             return true;
           }
          if (miningType === "radioactive") {
            // Frontier systems are wormhole-only and can strand the miner.
            if (isForbiddenRadioactiveSystem(loc.systemId, allowFrontier, allowFactionGateFrontier)) return false;
            const isOreBelt = isOreBeltPoi(poi?.type || "") ||
                              (loc.poiName && (loc.poiName.toLowerCase().includes('belt') || 
                                               loc.poiName.toLowerCase().includes('mineral field') ||
                                               loc.poiName.toLowerCase().includes('asteroid')));
            return canMineBasicRadioactive && (
              isOreBelt ||
              (!poi?.hidden && canMineDeepCoreRadioactive) ||
              (poi?.hidden && canMineHiddenRadioactive)
            );
          }
if (miningType === "gas") return isGasCloudPoi(poi?.type || "");
           if (miningType === "ice") return isIceFieldPoi(poi?.type || "");
           return true;
 }).filter(loc => {
            // Coordination: reject systems that are already at max bot capacity
            if (settings.enableCoordination && settings.maxBotsPerSystem > 0) {
              if (isSystemOvercrowded(loc.systemId, settings.maxBotsPerSystem, bot.username)) {
                return false;
              }
            }
            // Skip POIs where we have scan data showing remaining <= 300 and no supported_power
            // Modulated mining lasers bypass this since they can adjust to power 1
            const hasScanData = loc.minutesSinceScan !== Infinity;
            const isLowRemainingWithUnknownPower = shouldEnforceStandardMiningLimits(effectiveTarget, hasModulatedLaser) && hasScanData && loc.remaining <= 300 && (!loc.supportedPower || loc.supportedPower <= 0);
            if (isLowRemainingWithUnknownPower) {
              return false;
            }
            // Skip POIs that have been scanned and show 0 remaining — they are empty
            if (hasScanData && loc.remaining <= 0) {
              return false;
            }
            // Skip POIs where our mining power exceeds 4x the supported_power (too sparse)
            // (skipped in preferClosestDeposit mode so nearby low-power deposits are still mined first)
            if (settings.preferClosestDeposit !== true && shouldEnforceStandardMiningLimits(effectiveTarget, hasModulatedLaser) && totalMiningPower > 0 && loc.supportedPower && loc.supportedPower > 0 && totalMiningPower > loc.supportedPower * 4) {
              return false;
            }
            // No depletion filtering - trust the map data
            // Skip POIs that are completely empty and have never produced anything
            if (loc.remaining === 0 && loc.maxRemaining === 0 && loc.totalMined === 0) {
              return false;
            }
            return true;
          });

        ctx.log("debug", `[BROADER_SEARCH] raw=${broaderLocationsRaw.length} afterPOIType+depletion=${broaderLocations.length} searchTarget=${searchTarget} miningType=${miningType}`);

        if (broaderLocations.length === 0 && broaderLocationsRaw.length > 0) {
          const sampleRaw = broaderLocationsRaw.slice(0,3).map(l => `${l.systemName}/${l.poiName} type(map)=${mapStore.getSystem(l.systemId)?.pois.find(p=>p.id===l.poiId)?.type}`).join("; ");
          ctx.log("debug", `[BROADER_SEARCH] All raw locations filtered out. Sample: ${sampleRaw}`);
        } else if (broaderLocations.length < broaderLocationsRaw.length) {
          // Show which candidates the POI-type / depletion / power / hidden filters
          // dropped, so we can see why a closer or fuller deposit was skipped.
          const keptIds = new Set(broaderLocations.map(l => `${l.systemId}|${l.poiId}`));
          const dropped = broaderLocationsRaw.filter(l => !keptIds.has(`${l.systemId}|${l.poiId}`));
          const sampleDropped = dropped.slice(0, 5).map(l => {
            const poi = mapStore.getSystem(l.systemId)?.pois.find(p => p.id === l.poiId);
            return `${l.systemName}/${l.poiName} hidden=${poi?.hidden === true} rem=${l.remaining} max=${l.maxRemaining} supPwr=${l.supportedPower} scanMin=${l.minutesSinceScan === Infinity ? "never" : Math.round(l.minutesSinceScan)}`;
          }).join("; ");
          ctx.log("debug", `[BROADER_SEARCH] ${dropped.length} candidate(s) dropped by filters: ${sampleDropped}`);
        }

        if (broaderLocations.length > 0) {
          // Prefer configured system, then closest by jumps
          const scored = broaderLocations
            .map(loc => {
              const route = findMiningRoute(bot.system, loc.systemId, blacklist, allowFrontier);
              return { ...loc, jumps: route ? route.length - 1 : 999 };
            })
.filter(loc => loc.jumps <= maxJumps)
             .filter(loc => {
               // Coordination: reject systems that are already at max bot capacity
               if (settings.enableCoordination && settings.maxBotsPerSystem > 0) {
                 if (isSystemOvercrowded(loc.systemId, settings.maxBotsPerSystem, bot.username)) {
                   return false;
                 }
               }
               return true;
             })
             .sort((a, b) => {
              if (configuredSystem && a.systemId === configuredSystem && b.systemId !== configuredSystem) return -1;
              if (configuredSystem && b.systemId === configuredSystem && a.systemId !== configuredSystem) return -1;
              if (a.systemId === bot.system && b.systemId !== bot.system) return -1;
              if (b.systemId === bot.system && a.systemId !== bot.system) return 1;
              if (a.jumps !== b.jumps) return a.jumps - b.jumps;
              const aRem = a.remaining ?? 0;
              const bRem = b.remaining ?? 0;
              if (aRem !== bRem) return bRem - aRem;
              const isCommonA = searchTarget && STRIP_MINER_ORES.has(searchTarget.toLowerCase());
              const isCommonB = searchTarget && STRIP_MINER_ORES.has(searchTarget.toLowerCase());
              if (isCommonA || isCommonB) {
                return (a.richness ?? 0) - (b.richness ?? 0);
              }
              return 0;
            });

          ctx.log("debug", `[BROADER_SEARCH] scored.length=${scored.length} bot.system=${bot.system}`);
          if (scored.length === 0 && broaderLocations.length > 0) {
            const noRouteLocs = broaderLocations.filter(l => {
              const route = findMiningRoute(bot.system, l.systemId, blacklist, allowFrontier);
              const jumps = route ? route.length - 1 : 999;
              return jumps > maxJumps;
            });
            ctx.log("debug", `[BROADER_SEARCH] scored=0 because ${noRouteLocs.length} locs exceed maxJumps=${maxJumps}: ${noRouteLocs.map(l => `${l.systemName}(${l.systemId})`).join(", ")}`);
          }

          if (scored.length > 0) {
            const chosen = scored[0];
            ctx.log("debug", `[sort] Top 3 candidates for ${searchTarget}: ${
              scored.slice(0, 3).map((c, i) =>
                `#${i+1} ${c.systemName}/${c.poiName} jumps=${c.jumps} rem=${c.remaining ?? '?'} max=${c.maxRemaining ?? '?'} rich=${c.richness ?? '?'} depleted=${c.depletionPercent ?? '?'}`
              ).join(" | ")
            }`);
            ctx.log("debug", `[sort] Chosen for ${searchTarget}: ${chosen.poiName} in ${chosen.systemName} — remaining=${chosen.remaining} max=${chosen.maxRemaining} rich=${chosen.richness} depPct=${chosen.depletionPercent} jumps=${chosen.jumps}`);
            ctx.log("mining", `Found ${searchTarget} at ${chosen.poiName} in ${chosen.systemName} (${chosen.jumps} jumps) — navigating there`);
            
             // CRITICAL FIX: Check cargo before traveling to alternative POI after depletion
             await bot.refreshCargoAndStorage();
             const altFillRatio = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
            if (altFillRatio >= cargoThresholdRatio) {
              ctx.log("mining", `Cargo full (${Math.round(altFillRatio * 100)}%) — returning home to deposit before traveling to alternative POI`);
              yield "return_home";
              yield "pre_return_fuel";
              if (recoveredSession) {
                await updateMiningSession(bot.username, { state: "returning_home" });
              }
              const returnFueled = await ensureFueled(ctx, safetyOpts.fuelThresholdPct);
              if (!returnFueled && stationPoi) {
                const refueled = await refuelAtStation(ctx, stationPoi, safetyOpts.fuelThresholdPct);
                if (!refueled) {
                  ctx.log("error", "Could not refuel before return — waiting for fuel to restock, will retry next cycle");
                  await ctx.sleep(30000);
                  continue;
                }
              }
              const homeArrived = await travelToSystemSmart(ctx, homeSystem, safetyOpts, frontierCfg);
              if (!homeArrived) {
                ctx.log("error", "Failed to return to home system — will retry next cycle");
              }
              const docked = await returnHomeAndDock(ctx, settings, settings.homeStation, homeSystem, safetyOpts, frontierCfg);
              if (!docked) {
                ctx.log("error", "Failed to dock at home station to deposit cargo — will retry next cycle");
                await ctx.sleep(30000);
                continue;
              }
              yield "deposit_cargo";
              await dumpCargo(ctx, settings);
              await bot.refreshCargo();
              const remainingCargo = bot.inventory.filter(i => i.quantity > 0 && !i.itemId.toLowerCase().includes("fuel") && !i.itemId.toLowerCase().includes("energy_cell"));
              if (remainingCargo.length > 0) {
                const itemsLeft = remainingCargo.map(i => `${i.quantity}x ${i.name}`).join(", ");
                ctx.log("error", `Cargo deposit FAILED — items still in cargo: ${itemsLeft}`);
                await ctx.sleep(5000);
                continue;
              }
              ctx.log("mining", "Cargo deposited — refueling before next cycle");
              await tryRefuel(ctx, { skipApprovedCheck: true });
              ctx.log("mining", "Cargo deposited — restarting mining cycle");
              continue;
            }
            
            const arrived = await travelToSystemSmart(ctx, chosen.systemId, safetyOpts, frontierCfg);
            if (arrived) {
              // Refresh pois list for new system and retry travel
              const { pois: newPois } = await getSystemInfo(ctx);
              pois = newPois;
              bot.system = chosen.systemId;
            const chosenPoi = pois.find(p => p.id === chosen.poiId);
            if (!chosenPoi) {
              if (hasGlobalTarget) {
                ctx.log("error", `Chosen POI ${chosen.poiName} (${chosen.poiId}) not found in current system for forced target ${effectiveTarget} — deep sleeping instead of switching targets`);
                const candidateOres = [effectiveTarget, ...Object.keys(quotas).filter(ore => quotas[ore] > 0 && !isDeepCoreOre(ore))];
                const decision = await handleNoReachableTarget(
                  ctx, settings, miningType, totalMiningPower, blacklist,
                  canMineHiddenRadioactive, canMineHiddenIce, bot.username,
                  candidateOres, quotas, bot.factionStorage, hasModulatedLaser,
                  deepCoreCap.canMineHidden, deepCoreCap.canMineVisibleDeepCore
                );
                if (decision === "retry") {
                  excludedNavSystems.clear();
                  continue;
                }
                await reportNoViableTargetsAndDeepSleep(
                  ctx, settings, miningType, totalMiningPower, blacklist,
                  canMineHiddenRadioactive, canMineHiddenIce, bot.username, candidateOres,
                  hasModulatedLaser,
                  undefined, undefined, undefined, undefined, useDeepCore,
                );
                continue;
              }
              ctx.log("error", `Chosen POI ${chosen.poiName} (${chosen.poiId}) not found in current system — clearing target and returning home`);
              effectiveTarget = "";
              targetResource = "";
              await ensureUndocked(ctx);
              const docked = await returnHomeAndDock(ctx, settings, settings.homeStation, homeSystem, safetyOpts, frontierCfg);
              if (!docked) {
                ctx.log("error", "Failed to dock at home station — will retry next cycle");
                await ctx.sleep(30000);
                continue;
              }
              await dumpCargo(ctx, settings);
              await tryRefuel(ctx, { skipApprovedCheck: true });
              continue;
            }
            let isValid = false;
            if (miningType === "ore") {
              isValid = !chosenPoi.hidden || canMineHiddenPois;
            } else if (miningType === "radioactive") {
              isValid = canMineBasicRadioactive &&
                !isForbiddenRadioactiveSystem(chosen.systemId, allowFrontier, allowFactionGateFrontier) &&
                (!chosenPoi.hidden || canMineHiddenRadioactive);
            } else if (miningType === "gas") {
              isValid = true;
            } else if (miningType === "ice") {
              isValid = true;
            }
            
            if (isValid) {
              miningPoi = { id: chosenPoi.id, name: chosenPoi.name };
              ctx.log("mining", `Will travel to ${chosenPoi.name} @ ${chosen.systemName}`);
            } else {
              if (hasGlobalTarget) {
                ctx.log("error", `Chosen POI ${chosen.poiName} (${chosen.poiId}) in ${chosen.systemName} is not accessible for forced target ${effectiveTarget} — deep sleeping instead of switching targets`);
                const candidateOres = [effectiveTarget, ...Object.keys(quotas).filter(ore => quotas[ore] > 0 && !isDeepCoreOre(ore))];
                const decision = await handleNoReachableTarget(
                  ctx, settings, miningType, totalMiningPower, blacklist,
                  canMineHiddenRadioactive, canMineHiddenIce, bot.username,
                  candidateOres, quotas, bot.factionStorage, hasModulatedLaser,
                  deepCoreCap.canMineHidden, deepCoreCap.canMineVisibleDeepCore
                );
                if (decision === "retry") {
                  excludedNavSystems.clear();
                  continue;
                }
                await reportNoViableTargetsAndDeepSleep(
                  ctx, settings, miningType, totalMiningPower, blacklist,
                  canMineHiddenRadioactive, canMineHiddenIce, bot.username, candidateOres,
                  hasModulatedLaser,
                  undefined, undefined, undefined, undefined, useDeepCore,
                );
                continue;
              }
              ctx.log("error", `Chosen POI ${chosen.poiName} (${chosen.poiId}) in ${chosen.systemName} is not a valid ${resourceLabel} POI — clearing target and returning home to retry next cycle`);
                 effectiveTarget = "";
                 targetResource = "";
                 await ensureUndocked(ctx);
                const docked = await returnHomeAndDock(ctx, settings, settings.homeStation, homeSystem, safetyOpts, frontierCfg);
                if (!docked) {
                  ctx.log("error", "Failed to dock at home station — will retry next cycle");
                  await ctx.sleep(30000);
                  continue;
                }
                await dumpCargo(ctx, settings);
                await tryRefuel(ctx, { skipApprovedCheck: true });
                continue;
              }
            } else {
              ctx.log("error", "Failed to reach alternative system — returning home to retry next cycle");
              await ensureUndocked(ctx);
              const docked = await returnHomeAndDock(ctx, settings, settings.homeStation, homeSystem, safetyOpts, frontierCfg);
              if (!docked) {
                ctx.log("error", "Failed to dock at home station — will retry next cycle");
                await ctx.sleep(30000);
                continue;
              }
              await dumpCargo(ctx, settings);
              await tryRefuel(ctx, { skipApprovedCheck: true });
              continue;
            }
          } else {
            // CRITICAL FIX: No alternative within range - but don't clear target and reset!
            // Instead, try the next ore in the quota list on the next cycle.
            // The findFirstAvailableQuotaTarget function now always returns a target,
            // so on the next cycle it will pick the next ore (lead_ore) instead of the same one.
            ctx.log("warn", `No alternative ${resourceLabel} within ${maxJumps} jumps — will try next ore on next cycle`);
            // Clear target so the next cycle picks a different ore
            effectiveTarget = "";
            targetResource = "";
            // Still need to return home to deposit cargo
            await ensureUndocked(ctx);
             const docked = await returnHomeAndDock(ctx, settings, settings.homeStation, homeSystem, safetyOpts, frontierCfg);
             if (!docked) {
               ctx.log("error", "Failed to dock at home station — will retry next cycle");
               await ctx.sleep(30000);
               continue;
             }
            await dumpCargo(ctx, settings);
            await tryRefuel(ctx, { skipApprovedCheck: true });
            continue;
          }
        } else {
          // CRITICAL FIX: No alternative found anywhere - but don't clear target and reset!
          // Instead, try the next ore in the quota list on the next cycle.
          // The findFirstAvailableQuotaTarget function now always returns a target,
          // so on the next cycle it will pick the next ore in the priority list.
          ctx.log("warn", `No alternative ${resourceLabel} found anywhere — will try next ore on next cycle`);
          // Clear target so the next cycle picks a different ore
          effectiveTarget = "";
          targetResource = "";
          // Still need to return home to deposit cargo
          await ensureUndocked(ctx);
           const docked = await returnHomeAndDock(ctx, settings, settings.homeStation, homeSystem, safetyOpts, frontierCfg);
           if (!docked) {
             ctx.log("error", "Failed to dock at home station — will retry next cycle");
             await ctx.sleep(30000);
             continue;
           }
          await dumpCargo(ctx, settings);
          await tryRefuel(ctx, { skipApprovedCheck: true });
          continue;
        }
      }
    }

    if (!miningPoi) {
      ctx.log("mining", "No mining POI available after destination search — will retry next cycle");
      yield "no_mining_poi";
      await ctx.sleep(5000);
      continue;
    }

    // ── Travel to mining location ──
    yield (miningType === "ice" ? "travel_to_ice_field" : (miningType === "ore" || miningType === "radioactive" ? "travel_to_belt" : "travel_to_cloud"));
    
    // CRITICAL FIX: Check cargo capacity BEFORE traveling to POI
    // If cargo is full, return home to deposit first
    await bot.refreshCargoAndStorage();
    const travelFillRatio = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
    if (travelFillRatio >= cargoThresholdRatio) {
      ctx.log("mining", `Cargo full (${Math.round(travelFillRatio * 100)}%) — returning home to deposit before traveling to POI`);
      yield "return_home";
      yield "pre_return_fuel";
      if (recoveredSession) {
        await updateMiningSession(bot.username, { state: "returning_home" });
      }
      const returnFueled = await ensureFueled(ctx, safetyOpts.fuelThresholdPct);
      if (!returnFueled && stationPoi) {
        const refueled = await refuelAtStation(ctx, stationPoi, safetyOpts.fuelThresholdPct);
        if (!refueled) {
          ctx.log("error", "Could not refuel before travel to POI — waiting for fuel to restock, will retry next cycle");
          await ctx.sleep(30000);
          continue;
        }
      }
      const homeArrived = await travelToSystemSmart(ctx, homeSystem, safetyOpts, frontierCfg);
      if (!homeArrived) {
        ctx.log("error", "Failed to return to home system — will retry next cycle");
      }
      // Get station at home and deposit
      const docked = await returnHomeAndDock(ctx, settings, settings.homeStation, homeSystem, safetyOpts, frontierCfg);
      if (!docked) {
        ctx.log("error", "Failed to dock at home station to deposit cargo — will retry next cycle");
        await ctx.sleep(30000);
        continue;
      }
      yield "deposit_cargo";
      await dumpCargo(ctx, settings);
      await bot.refreshCargo();
      const remainingCargo = bot.inventory.filter(i => i.quantity > 0 && !i.itemId.toLowerCase().includes("fuel") && !i.itemId.toLowerCase().includes("energy_cell"));
      if (remainingCargo.length > 0) {
        const itemsLeft = remainingCargo.map(i => `${i.quantity}x ${i.name}`).join(", ");
        ctx.log("error", `Cargo deposit FAILED — items still in cargo: ${itemsLeft}`);
        await ctx.sleep(5000);
        continue;
      }
      ctx.log("mining", "Cargo deposited — refueling before next cycle");
      await tryRefuel(ctx, { skipApprovedCheck: true });
      ctx.log("mining", "Cargo deposited — restarting mining cycle");
      continue;
    }

    // Check if this is a hidden POI (need to survey before traveling if not yet discovered)
    const sysData = mapStore.getSystem(bot.system);
    const poiData = sysData?.pois.find(p => p.id === miningPoi!.id);
    const isHiddenPoi = poiData?.hidden ?? false;

    // CRITICAL: For DEEP CORE hidden POIs, we MUST use travel command to get there
    // get_poi alone is NOT sufficient - it may return data from wherever we actually are
    // Always try travel first for hidden POIs to ensure we're actually at the right location
    if (isHiddenPoi) {
      ctx.log("mining", `Hidden POI ${miningPoi.name} detected — MUST travel to verify actual location`);
    }

    // CRITICAL: For DEEP CORE hidden POIs, we MUST use travel command to get there
    // get_poi alone is NOT sufficient - it may return data from wherever we actually are
    // Always try travel first for hidden POIs to ensure we're actually at the right location
    if (isHiddenPoi) {
      ctx.log("mining", `Hidden POI ${miningPoi.name} detected — MUST travel to verify actual location`);
    }

    // For hidden POIs: ALWAYS use travel command (not just get_poi) to confirm we're actually at the location
    // CRITICAL: Refresh location FIRST to get actual current location - don't trust cached bot.poi
    await bot.refreshLocation();
    const actualPoi = bot.poi || "";
    ctx.log("mining", `Current actual location before travel: ${actualPoi || "(none)"}`);
    if (!bot.poi || bot.poi !== miningPoi.id) {
      // Use the new travel function that handles hidden POI discovery
      const travelResult = await travelToPoiWithSurvey(ctx, miningPoi.id, miningPoi.name, isHiddenPoi, targetSystemId || undefined, safetyOpts);

      if (!travelResult.success) {
        ctx.log("error", `Travel to mining location failed: ${travelResult.error}`);

        // Additional verification for hidden POIs: run a system survey to confirm POI exists
        if (isHiddenPoi) {
          ctx.log("mining", `Running system survey to verify hidden POI ${miningPoi.name} exists...`);
          const surveySuccess = await surveySystemForHiddenPois(ctx);
          if (surveySuccess) {
            // After survey, verify we can now travel to the POI
            ctx.log("mining", `Retrying travel to ${miningPoi.name} after survey...`);
            const retryResp = await runLibCommand(bot.commands.spacemolt.travel({ id: miningPoi.id }));
            if (!retryResp.error || retryResp.error.message.includes("already")) {
              bot.poi = miningPoi.id;
              ctx.log("mining", `Successfully traveled to hidden POI ${miningPoi.name} after verification survey`);
            } else {
              ctx.log("error", `Still cannot access hidden POI after survey: ${retryResp.error.message}`);
            }
          }
        }

        // For hidden POIs: if we're in the system where the POI should be but can't travel to it,
        // it may require a directional jump. Try leaving and coming back.
        if (isHiddenPoi) {
          ctx.log("mining", `Hidden POI may require directional access — trying to leave and re-enter system`);
          const homeSys = bot.system;
          const currentSysData = mapStore.getSystem(homeSys);
          const connections = currentSysData?.connections || [];
          if (connections.length > 0) {
            const firstConn = connections[0];
            const targetSysName = firstConn.system_name || firstConn.system_id || "unknown";
            ctx.log("mining", `Jumping to connected system ${targetSysName} then back...`);
            try {
              await bot.commands.spacemolt.jump({ id: firstConn.system_id });
              ctx.log("mining", `Jumped to ${targetSysName} — returning to ${homeSys}`);
              await ctx.sleep(3000);
              try {
                await bot.commands.spacemolt.jump({ id: homeSys });
                await bot.refreshLocation();
                ctx.log("mining", `Returned to ${homeSys} — retrying POI discovery`);
                await ctx.sleep(3000);
                // Try get_poi again after re-entering
                const retryDiscover = await bot.exec("get_poi", { poi_id: miningPoi.id });
                if (!retryDiscover.error && retryDiscover.result) {
                  ctx.log("mining", `Discovered hidden POI ${miningPoi.name} after directional approach`);
                  bot.poi = miningPoi.id;
                } else {
                  ctx.log("error", `Still cannot access hidden POI after directional approach: ${retryDiscover.error?.message || "unknown"}`);
                }
              } catch (e) {
                ctx.log("error", `Failed to return to ${homeSys}: ${e}`);
                // Navigate back using normal navigation
                await travelToSystemSmart(ctx, homeSys, safetyOpts, frontierCfg);
              }
            } catch (e) {
              ctx.log("error", `Failed to travel to ${targetSysName}: ${e}`);
            }
          } else {
            ctx.log("warn", `No connected systems known for ${homeSys} — cannot attempt directional approach`);
          }
        }

        if (!bot.poi || bot.poi !== miningPoi.id) {
          await ctx.sleep(5000);
          continue;
        }
      }
    }

    // Same-system assistance: respond to help requests from other bots (hunters/miners)
    // in the same system that were pulled into a battle, so non-faction miners and
    // miners at a different POI can join with `battle engage`.
    if (settings.enableFighting) {
      const assistMsgs = getBotChatChannel().getHistory(undefined, 100);
      const nowMs = Date.now();
      let assistPoi: string | null = null;
      for (const msg of [...assistMsgs].reverse()) {
        const content = (msg.content as string) || "";
        if (!content.includes("[HELP REQUEST]")) continue;
        const ts = (msg.timestamp as number) || 0;
        if (ts > 0 && nowMs - ts > 5 * 60 * 1000) continue;
        // Prefer metadata (structured, reliable) over content parsing
        const meta = (msg.metadata as Record<string, unknown> | undefined) || {};
        const sys = (meta.system as string) || "";
        const poi = (meta.poi as string) || "";
        // Fallback: parse from content if metadata missing
        let parsedSys = sys;
        let parsedPoi = poi;
        if (!parsedSys || !parsedPoi) {
          const m = content.match(/\|\s*(sys_[a-z0-9_]+)\/(\S+)/i);
          if (m) {
            parsedSys = parsedSys || m[1];
            parsedPoi = parsedPoi || m[2];
          }
        }
        if (!parsedSys || !parsedPoi) continue;
        if (parsedSys.toLowerCase() !== (bot.system || "").toLowerCase()) continue;
        if (!parsedPoi || parsedPoi.toLowerCase() === (bot.poi || "").toLowerCase()) continue;
        const key = `${parsedSys}/${parsedPoi}`;
        const lastMs = minerAssistCooldown.get(key) ?? 0;
        if (nowMs - lastMs < 5 * 60 * 1000) continue;
        assistPoi = parsedPoi;
        minerAssistCooldown.set(key, nowMs);
        break;
      }
      if (assistPoi) {
        ctx.log("combat", `Assistance request at ${assistPoi} — moving to assist`);
        const travelResp = await bot.exec("travel", { target_poi: assistPoi });
        if (travelResp.error && !travelResp.error.message.includes("already")) {
          ctx.log("error", `Travel to assist POI ${assistPoi} failed: ${travelResp.error.message}`);
        } else {
          bot.poi = assistPoi;
          if (typeof bot.clearObservationState === "function") bot.clearObservationState();
        }
        // Try to join the active battle at the destination POI
        try {
          await bot.exec("battle", { action: "engage" });
        } catch { /* ignore */ }
        await ctx.sleep(2000);
        if (bot.isInBattle()) {
          ctx.log("combat", "Joined battle at assist POI - engaging!");
          battleState.inBattle = true;
          battleState.isFleeing = false;
          await engageInBattle(ctx);
          await ctx.sleep(30000);
          continue;
        }
      }
    }

    // Check for pirates at mining location
    const nearbyResp = await bot.commands.spacemolt.get_nearby();

    // Battle detection is now event-driven via bot.isInBattle() (set by subscribeEvents);
    // the inline notification check here is redundant and QueryResult carries no .notifications.

    // Check for pirates in nearby response (skip if cloaked with cloakIgnoreBlacklist)
    const isCloakedIgnoringBlacklist = hasCloak && bot.isCloaked && settings.cloakIgnoreBlacklist;
    if (!isCloakedIgnoringBlacklist && nearbyResp.structuredContent && typeof nearbyResp.structuredContent === "object") {
      bot.trackWildlife(nearbyResp.structuredContent);
      bot.trackRepeaters(nearbyResp.structuredContent);
      const { checkAndFleeFromPirates } = await import("./common.js");
      const fled = settings.enableFighting
        ? false
        : await checkAndFleeFromPirates(ctx, nearbyResp.structuredContent);
      if (fled) {
        ctx.log("error", "Pirates detected - fled mining location, will retry");
        await ctx.sleep(30000);
        continue;
      }
    }

    // Also check battle status directly (in case we missed notifications)
    // CRITICAL: Check WebSocket state FIRST for fastest detection
    if (bot.isInBattle()) {
      ctx.log("combat", `Direct battle check [WebSocket]: IN BATTLE! - checking engagement...`);
      broadcastMinerHelpRequest(ctx);

      // Check for nearby players to decide if we should engage
      const nearbyResp = await bot.commands.spacemolt.get_nearby();
      if (nearbyResp.structuredContent && typeof nearbyResp.structuredContent === "object") {
        bot.trackWildlife(nearbyResp.structuredContent);
        bot.trackRepeaters(nearbyResp.structuredContent);
        const { parseNearbyEntities } = await import("./common.js");
        const nearbyResult = parseNearbyEntities(nearbyResp.structuredContent);

        if (nearbyResult.hasPlayers) {
          if (settings.enableFighting) {
            ctx.log("combat", "Enable fighting ENABLED - engaging attackers!");
            battleState.inBattle = true;
            battleState.isFleeing = false;
            await engageInBattle(ctx);
            await ctx.sleep(30000);
            continue;
          }

          const shouldFight = await shouldEngagePlayersInCombat(ctx, nearbyResult.players);
          if (shouldFight) {
            ctx.log("combat", "Decided to ENGAGE attacking players in combat!");
            battleState.inBattle = true;
            battleState.isFleeing = false;
            await engageInBattle(ctx);
            await ctx.sleep(30000);
            continue;
          }
        } else if (settings.enableFighting) {
          ctx.log("combat", "No players detected but fighting is enabled - engaging!");
          battleState.inBattle = true;
          battleState.isFleeing = false;
          await engageInBattle(ctx);
          await ctx.sleep(30000);
          continue;
        }
      }

      // Default: flee if we can't determine attackers
      ctx.log("combat", "Not engaging - fleeing from battle!");
      await fleeFromBattle(ctx, true, 35000);
      ctx.log("error", "Battle detected via WebSocket - fled, will retry mining");
      await ctx.sleep(30000);
      continue;
    }

    const directBattleStatus = await getBattleStatus(ctx);
    if (directBattleStatus && directBattleStatus.is_participant) {
      ctx.log("combat", `Direct battle status check: IN BATTLE (ID: ${directBattleStatus.battle_id}) - checking engagement...`);

      // Check for nearby players to decide if we should engage
      const nearbyResp2 = await bot.commands.spacemolt.get_nearby();
      if (nearbyResp2.structuredContent && typeof nearbyResp2.structuredContent === "object") {
        bot.trackWildlife(nearbyResp2.structuredContent);
        bot.trackRepeaters(nearbyResp2.structuredContent);
        const { parseNearbyEntities } = await import("./common.js");
        const nearbyResult2 = parseNearbyEntities(nearbyResp2.structuredContent);

        if (nearbyResult2.hasPlayers) {
          if (settings.enableFighting) {
            ctx.log("combat", "Enable fighting ENABLED - engaging attackers!");
            battleState.inBattle = true;
            battleState.battleId = directBattleStatus.battle_id;
            battleState.isFleeing = false;
            await engageInBattle(ctx);
            await ctx.sleep(30000);
            continue;
          }

          const shouldFight2 = await shouldEngagePlayersInCombat(ctx, nearbyResult2.players);
          if (shouldFight2) {
            ctx.log("combat", "Decided to ENGAGE attacking players in combat!");
            battleState.inBattle = true;
            battleState.battleId = directBattleStatus.battle_id;
            battleState.isFleeing = false;
            await engageInBattle(ctx);
            await ctx.sleep(30000);
            continue;
          }
        } else if (settings.enableFighting) {
          ctx.log("combat", "No players detected but fighting is enabled - engaging!");
          battleState.inBattle = true;
          battleState.battleId = directBattleStatus.battle_id;
          battleState.isFleeing = false;
          await engageInBattle(ctx);
          await ctx.sleep(30000);
          continue;
        }
      }

      // Default: flee if we can't determine attackers
      ctx.log("combat", "Not engaging - fleeing from battle!");
      await fleeFromBattle(ctx, true, 35000);
      ctx.log("error", "Battle detected via status check - fled, will retry mining");
      await ctx.sleep(30000);
      continue;
    }

    // CRITICAL FIX: Verify we're at the intended hidden POI before mining
    // This prevents deep core miners from mining at the wrong location (e.g., Ross 128 Belt instead of Rainbow Nebulite Vein)
    if (effectiveTarget && isDeepCoreOre(effectiveTarget) && targetPoiId) {
      const currentPoi = bot.poi || "";
      const intendedPoi = targetPoiId;
      
      // CRITICAL: This check runs BEFORE mining - verify actual location, not trust cached bot.poi
      // We MUST refresh location to get the ACTUAL current POI from the server
      await bot.refreshLocation();
      const realCurrentPoi = bot.poi || "";
      
      if (realCurrentPoi !== intendedPoi) {
        ctx.log("mining", `DEEP CORE VERIFICATION FAILURE: actually at ${realCurrentPoi || "none"}, intended: ${intendedPoi} — fixing...`);
        
        // MUST travel to the correct hidden POI
        const verifyTravel = await travelToPoiWithSurvey(ctx, intendedPoi, targetPoiName || intendedPoi, true, targetSystemId || undefined, safetyOpts);
        
        // Verify AGAIN after travel - refresh location to get actual location
        await bot.refreshLocation();
        const afterTravelPoi = bot.poi || "";
        
        if (afterTravelPoi !== intendedPoi) {
          ctx.log("error", `Travel claimed success but location wrong: at ${afterTravelPoi}, expected ${intendedPoi}`);
          
          // Try one more travel as last resort
          const lastTravel = await runLibCommand(bot.commands.spacemolt.travel({ id: intendedPoi }));
          await bot.refreshLocation();
          const finalPoi = bot.poi || "";
          
          if (finalPoi === intendedPoi) {
            ctx.log("mining", `Deep core verification: CORRECTED via forced travel to ${targetPoiName}`);
          } else {
            ctx.log("error", `CRITICAL: Cannot reach hidden POI ${targetPoiName}. At ${finalPoi}, expected ${intendedPoi}`);
            // Abort mining - we're at the wrong place
            ctx.log("error", "Aborting deep core mining - cannot reach correct hidden POI");
            await ctx.sleep(30000);
            continue;
          }
        } else {
          ctx.log("mining", `Deep core verification: FIXED, now at ${targetPoiName}`);
        }
      } else {
        ctx.log("mining", `Deep core verification: confirmed at intended POI ${targetPoiName}`);
      }
      
      // CRITICAL: Verify the POI actually contains the target resource before mining
      // This prevents mining wrong ores at a mis-identified hidden POI
      const poiScanResp = await bot.exec("get_poi", { poi_id: targetPoiId });
      if (!poiScanResp.error && poiScanResp.result) {
        const scanData = poiScanResp.result as Record<string, unknown>;
        const poiData = (scanData.poi as Record<string, unknown>) || {};
        const poiResources = Array.isArray(scanData.resources) ? scanData.resources : [];
        const hasTargetResource = poiResources.some((r: any) => r.resource_id === effectiveTarget);

// CRITICAL FIX: Update mapstore with the scan data from get_poi
              const resourceData = (poiResources as Array<Record<string, unknown>>).map((r) => ({
                resource_id: (r.resource_id as string) || "",
                name: (r.name as string) || (r.resource_id as string) || "",
                richness: (r.richness as number) || 0,
                remaining: (r.remaining as number) ?? (r.quantity as number) ?? 0,
                max_remaining: (r.max_remaining as number) ?? 0,
                depletion_percent: (r.depletion_percent as number) ?? 100,
                supported_power: (r.supported_power as number) ?? 0,
              }));

        if (resourceData.length > 0) {
          mapStore.updatePoiResources(bot.system, targetPoiId, resourceData);
          ctx.log("map", `Updated mapstore with deep core get_poi scan for ${targetPoiId}: ${resourceData.length} resources`);
        }

        if (!hasTargetResource) {
          ctx.log("error", `Deep core resource mismatch: POI ${targetPoiName} does not contain ${effectiveTarget}! Found: ${poiResources.map((r: any) => r.resource_id).join(", ")}`);
          ctx.log("error", "Target POI mismatch - re-scanning to find correct hidden POI...");
          
          // Re-scan the system to find the correct hidden POI with the target resource
          const sysData = mapStore.getSystem(bot.system);
          for (const storedPoi of (sysData?.pois || [])) {
            if (!storedPoi.hidden) continue;
            const oreEntry = storedPoi.ores_found?.find(o => o.item_id === effectiveTarget);
            if (!oreEntry) continue;
            
            // Found a POI with the target resource - try to travel there
            ctx.log("mining", `Found correct POI: ${storedPoi.name} contains ${effectiveTarget} - traveling...`);
            const correctTrav = await travelToPoiWithSurvey(ctx, storedPoi.id, storedPoi.name, true, targetSystemId || undefined, safetyOpts);
            if (correctTrav.success) {
              targetPoiId = storedPoi.id;
              targetPoiName = storedPoi.name;
              miningPoi = { id: storedPoi.id, name: storedPoi.name };
              ctx.log("mining", `Corrected: now at ${targetPoiName} for ${effectiveTarget}`);
              break;
            }
          }
        } else {
          ctx.log("mining", `Resource verified: ${targetPoiName} contains ${effectiveTarget} ✓`);
        }
      }
    }

    // Update session state to mining
    if (recoveredSession) {
      await updateMiningSession(bot.username, {
        state: "mining",
        targetPoiId: miningPoi.id,
        targetPoiName: miningPoi.name,
      });
    }

    // Update flock phase to mining
    if (settings.flockEnabled && settings.flockName && miningPoi) {
      flockPhase = "mining";
      await updateFlockPhase(settings.flockName, "mining", isFlockLeader);
      ctx.log("flock", "Flock phase updated: mining");
    }

    // ── Scavenge wrecks before harvesting ──
    yield "scavenge";
    // skipJettison: never re-loot our own jettisoned (unwanted) ore — that is a
    // pointless loot→jettison loop that also keeps us parked in hazard POIs.
    await scavengeWrecks(ctx, { skipJettison: true });

    // ── CRITICAL FIX: Verify target resource is available at current POI before mining ──
    // This prevents mining at depleted POIs that cause endless equipment errors
    if (effectiveTarget && bot.poi) {
      const poiCheckResp = await bot.exec("get_poi", { poi_id: bot.poi });
      if (!poiCheckResp.error && poiCheckResp.result) {
        const poiData = poiCheckResp.result as Record<string, unknown>;
        const resources = Array.isArray(poiData.resources)
          ? (poiData.resources as Array<Record<string, unknown>>)
          : Array.isArray((poiData as any).resources)
          ? (poiData as any).resources
          : [];

        let targetAvailable = false;
        let targetRemaining = 0;
        let targetMaxRemaining = 0;

        for (const res of resources) {
          const resId = (res.resource_id as string) || (res.id as string) || "";
          const remaining = (res.remaining as number) ?? (res.quantity as number) ?? 0;
          const maxRemaining = (res.max_remaining as number) ?? 0;

          if (resId === effectiveTarget) {
            targetRemaining = remaining;
            targetMaxRemaining = maxRemaining;
            // Resource is available if it has remaining > 0
            targetAvailable = remaining > 0 && maxRemaining > 0;
            break;
          }
        }

        // CRITICAL FIX: Update mapstore with the scan data from get_poi
        // This ensures depletion info is persisted for other bots to see
        const poiObj = (poiData.poi as Record<string, unknown>) || {};
        const resourceData = (resources as Array<Record<string, unknown>>).map((r) => ({
          resource_id: (r.resource_id as string) || "",
          name: (r.name as string) || (r.resource_id as string) || "",
          richness: (r.richness as number) || 0,
          remaining: (r.remaining as number) ?? (r.quantity as number) ?? 0,
          max_remaining: (r.max_remaining as number) ?? 0,
          depletion_percent: (r.depletion_percent as number) ?? 100,
          supported_power: (r.supported_power as number) ?? 0,
        }));

        if (resourceData.length > 0) {
          mapStore.updatePoiResources(bot.system, bot.poi, resourceData);
          ctx.log("map", `Updated mapstore with get_poi scan data for ${bot.poi}: ${resourceData.length} resources`);
        }

        if (!targetAvailable) {
          ctx.log("mining", `Target resource ${effectiveTarget} not available at ${miningPoi?.name || bot.poi} (remaining: ${targetRemaining})`);

          // Mark as depleted only if we have CONFIRMED evidence (targetMaxRemaining > 0 means it was scanned)
          // and remaining is 0. Don't mark if targetMaxRemaining is 0 (ore wasn't in the scan results at all).
          if (targetRemaining <= 0 && targetMaxRemaining > 0) {
            mapStore.markOreDepleted(bot.system, bot.poi, effectiveTarget);
            ctx.log("mining", `Marked ${effectiveTarget} as depleted at ${bot.poi}`);
          }

          // For strip miners, try to switch to another available common ore
          let switchedTarget = false;
          if (usingStripMiner && targetRemaining <= 0) {
            const availableCommonOres = (resources as Array<Record<string, unknown>>).map((res) => ({
              id: (res.resource_id as string) || (res.id as string) || "",
              remaining: (res.remaining as number) ?? (res.quantity as number) ?? 0
            })).filter((ore) => ore.remaining > 0 && isStripMinerOre(ore.id));

            if (availableCommonOres.length > 0) {
              const newTarget = availableCommonOres[0].id;
              ctx.log("mining", `Strip miner: switching from depleted ${effectiveTarget} to available ${newTarget}`);
              effectiveTarget = newTarget;
              switchedTarget = true;
            }
          }

          if (!switchedTarget) {
            // No alternative available - this POI is depleted for our target
            ctx.log("mining", `POI ${miningPoi?.name || bot.poi} depleted for ${effectiveTarget} — will search for new target next cycle`);
            await ctx.sleep(5000);
            continue; // Skip mining, go back to target selection
          }
        } else {
          ctx.log("mining", `Resource check passed: ${effectiveTarget} available (remaining: ${targetRemaining})`);
        }
      } else {
        ctx.log("warn", `Failed to check POI resources: ${poiCheckResp.error?.message || "unknown error"}`);
        // Continue anyway - don't block mining on verification failure
      }
    }

    // ── Harvest loop: mine until cargo threshold ──
    yield "harvest_loop";
    let harvestCycles = 0;
    let stopReason = "";
    const resourcesMinedMap = new Map<string, number>();
    let lastPoiCheck = 0;
    let lastBattleCheck = 0;
    let miningErrorCount = 0; // Track consecutive mining errors for retry logic
    const POI_CHECK_INTERVAL_MS = 600_000; // Check POI remaining every 10 minutes
    const BATTLE_CHECK_INTERVAL_MS = 8_000; // Check battle status every 8 seconds (< 1 game tick)

    while (bot.state === "running") {
      const harvestNow = Date.now();

      // ── Update follower state from flock ──
      if (!isFlockLeader && settings.flockEnabled && settings.flockName) {
        const updatedState = await readFlockState(settings.flockName);
        if (updatedState) {
          // Check if leader state is too stale (older than 120 seconds - must match readFlockState threshold)
          if (Date.now() - updatedState.lastUpdate > 120_000) {
            ctx.log("flock", `Leader state stale (${Math.round((Date.now() - updatedState.lastUpdate)/1000)}s) — returning home to wait for fresh coordination`);
            yield "return_home";
            await ensureDocked(ctx);
            await ctx.sleep(10000);
            continue;
          }
          flockTargetSystemId = updatedState.targetSystemId;
          flockTargetResource = updatedState.targetResourceId;
          flockMiningType = updatedState.miningType;
          flockPhase = updatedState.phase;
          ctx.log("flock", `Follower updating: target=${flockTargetResource || flockTargetSystemId}, phase=${flockPhase}`);
        } else {
          // No state - check if file is stale
          const { existsSync, statSync } = await import("fs");
          const { join } = await import("path");
          const statePath = join(process.cwd(), "data", "flock_signals", `${settings.flockName}.json`);
          if (existsSync(statePath)) {
            const fileStat = statSync(statePath);
            const ageMs = Date.now() - fileStat.mtimeMs;
            if (ageMs > 120_000) {
              ctx.log("flock", `Leader state stale (${Math.round(ageMs/1000)}s) — returning home to wait for fresh coordination`);
              yield "return_home";
              await ensureDocked(ctx);
              await ctx.sleep(10000);
              continue;
            }
          }
        }
      }
      
      if (isFlockLeader && settings.flockEnabled && settings.flockName && (harvestNow - lastFlockHeartbeat) > 10_000) {
        await broadcastFlockHeartbeat(settings.flockName, bot.username, {
          targetSystemId: targetSystemId || "",
          targetResourceId: effectiveTarget || "",
          miningType: miningType,
          phase: flockPhase,
        });
        lastFlockHeartbeat = harvestNow;
        lastFlockStateUpdate = harvestNow;
        ctx.log("flock", `Leader heartbeat: target=${effectiveTarget || "none"}, phase=${flockPhase}`);
      }

      // ── Continuous shield/hull safety (hazard POIs, especially in the Frontier) ──
      // Use the miner's configured hull-flee percent (settings/miner "Repair
      // Threshold") so the ship leaves the hazard at the level the user set,
      // not a hardcoded value. Hazards like the Telescope Flicker Field only
      // damage the ship while it is actively mining, so bailing at this hull
      // level is what keeps the miner alive.
      const { hullPct: midHull, shieldsPct: midShields, critical: hullCritical } = await monitorHazardSafety(ctx, settings.repairThreshold);
      if (hullCritical) { stopReason = `hull critical (${midHull}%, shields ${midShields}%)`; break; }

      const midFuel = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
      if (midFuel < safetyOpts.fuelThresholdPct) { stopReason = `fuel low (${midFuel}%)`; break; }

      // Periodic battle status check (backup detection in case notifications fail)
      // CRITICAL: Check WebSocket state FIRST for fastest detection (no API call needed)
      // FIX: Check EVERY cycle, not just every 8 seconds!
      if (bot.isInBattle()) {
        const now = Date.now();
        const timeSinceLastFlee = battleState.lastFleeTime ? now - battleState.lastFleeTime : Infinity;
        if (timeSinceLastFlee > 10000) { // Only issue if more than 10 seconds since last flee
          ctx.log("combat", `PERIODIC CHECK: IN BATTLE! - initiating IMMEDIATE flee!`);
          battleState.inBattle = true;
          battleState.isFleeing = false;

          // Issue flee stance and return immediately - DON'T wait for disengage!
          // The harvest loop below will re-issue flee every cycle
          await bot.commands.spacemolt_battle.stance({ id: "flee" });
          battleState.lastFleeTime = now;
          ctx.log("combat", "Flee stance issued - will re-issue every cycle until disengaged!");
          // Continue to the battle handling code below (lines 3290-3309)
        }
      }

      // Also check via API periodically (fallback)
      const now = Date.now();
      if (!battleState.inBattle && (now - lastBattleCheck) > BATTLE_CHECK_INTERVAL_MS) {
        lastBattleCheck = now;

        const battleStatusCheck = await getBattleStatus(ctx);
        if (battleStatusCheck && battleStatusCheck.is_participant) {
          const now = Date.now();
          const timeSinceLastFlee = battleState.lastFleeTime ? now - battleState.lastFleeTime : Infinity;
          if (timeSinceLastFlee > 10000) { // Only issue if more than 10 seconds since last flee
            ctx.log("combat", `PERIODIC CHECK: IN BATTLE! Battle ID: ${battleStatusCheck.battle_id} - initiating IMMEDIATE flee!`);
            battleState.inBattle = true;
            battleState.battleId = battleStatusCheck.battle_id;
            battleState.isFleeing = false;

            // Issue flee stance and return immediately - DON'T wait for disengage!
            await bot.commands.spacemolt_battle.stance({ id: "flee" });
            battleState.lastFleeTime = now;
            ctx.log("combat", "Flee stance issued via API check - will re-issue every cycle until disengaged!");
          }
        }
      }

      // If we're in battle, re-issue flee command to ensure we stay in flee stance
      if (battleState.inBattle) {
        const now = Date.now();
        const timeSinceLastFlee = battleState.lastFleeTime ? now - battleState.lastFleeTime : Infinity;
        if (timeSinceLastFlee > 10000) { // Only issue if more than 10 seconds since last flee
          ctx.log("combat", "Re-issuing flee stance (ensuring we stay in flee mode)...");
           try {
             await bot.commands.spacemolt_battle.stance({ id: "flee" });
             battleState.lastFleeTime = now;
           } catch (e) {
             ctx.log("error", `Flee re-issue failed: ${e}`);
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
          stopReason = "battle escaped successfully";
          break;
        }
        // Still in battle - continue to next cycle
        await ctx.sleep(2000); // Brief pause before next check
        continue;
      }

      // Periodically check POI to see if resource is depleted (remaining: 0)
      // DEEP CORE FIX: This check also ensures deep core miners stay on deep core tasks
      // RICHNESS CHECK: Also check for significantly better POIs periodically
      if (effectiveTarget && bot.poi && !settings.ignoreDepletion &&
          (now - lastPoiCheck) > POI_CHECK_INTERVAL_MS) {
        lastPoiCheck = now;

        // DEEP CORE GUARD: Verify we're still mining a deep core ore if we have deep core equipment
        // EXCEPTION: Allow explicit user targets (targetOre/targetDeepCore) even if not deep core ores
        const deepCoreCapGuard = await getDeepCoreCapability(ctx, fieldTestActive);
        const isExplicitUserTargetGuard = hasGlobalTarget && (settings.targetOre === effectiveTarget || settings.targetDeepCore === effectiveTarget);
        if (deepCoreCapGuard.canMineVisibleDeepCore && isDeepCoreOre(effectiveTarget)) {
          ctx.log("mining", `Deep core guard check: confirming still on deep core task (${effectiveTarget})`);
        } else if (deepCoreCapGuard.canMineVisibleDeepCore && !isDeepCoreOre(effectiveTarget) && !isExplicitUserTargetGuard) {
          ctx.log("warn", `Deep core miner is NOT on a deep core target! Current target: ${effectiveTarget} — this should not happen, will re-select target`);
          // Force re-selection of target on next cycle
          targetResource = "";
          continue;
        } else if (deepCoreCapGuard.canMineVisibleDeepCore && !isDeepCoreOre(effectiveTarget) && isExplicitUserTargetGuard) {
          ctx.log("mining", `Deep core guard check: respecting explicit user target "${effectiveTarget}" in deep-core POI`);
        }

        // ── RICHNESS UPGRADE CHECK ──
        // Check if there's a significantly better POI available (not just depleted check)
        // This prevents miners from staying at very low richness POIs indefinitely
        const currentSys = mapStore.getSystem(bot.system);
        const currentPoi = currentSys?.pois.find(p => p.id === bot.poi);
        
        // Get current POI resource data from stored resources (has richness/remaining)
        const currentPoiObj = currentPoi as unknown as Record<string, unknown> | undefined;
        const currentPoiResources = currentPoiObj?.resources as Array<Record<string, unknown>> | undefined;
        const currentResourceData = currentPoiResources?.find(r => (r.resource_id as string) === effectiveTarget);
        const currentRichness = (currentResourceData?.richness as number) ?? 0;
        const currentRemaining = (currentResourceData?.remaining as number) ?? 0;

        // Only search for upgrades if current POI is 100% depleted
        const maxRemaining = (currentResourceData?.max_remaining as number) ?? 0;
        const depletionPercent = maxRemaining > 0 ? currentRemaining / maxRemaining : 1;

        const shouldSearchForUpgrade = depletionPercent <= 0; // 100% depleted

        if (shouldSearchForUpgrade) {
          ctx.log("mining", `Richness check: current POI has richness ${currentRichness}, ${((1 - depletionPercent) * 100).toFixed(1)}% depleted — searching for better options...`);

          // Find best available POI for this resource
          const allLocations = mapStore.findOreLocations(effectiveTarget, blacklist, blacklist.length > 0, useDeepCore).filter(loc => {
            if (loc.poiId === bot.poi && loc.systemId === bot.system) return false; // Skip current POI
            const sys = mapStore.getSystem(loc.systemId);
            const poi = sys?.pois.find(p => p.id === loc.poiId);
            if (miningType === "ore") return isOreBeltPoi(poi?.type || "");
              if (miningType === "radioactive") return canMineBasicRadioactive &&
                !isForbiddenRadioactiveSystem(loc.systemId, allowFrontier, allowFactionGateFrontier) && (
                isOreBeltPoi(poi?.type || "") ||
                (!poi?.hidden && canMineDeepCoreRadioactive) ||
                (poi?.hidden && canMineHiddenRadioactive)
              );
            if (miningType === "gas") return isGasCloudPoi(poi?.type || "");
            if (miningType === "ice") return isIceFieldPoi(poi?.type || "");
            return true;
          }).filter(loc => {
            const sys = mapStore.getSystem(loc.systemId);
            const poi = sys?.pois.find(p => p.id === loc.poiId);
            // Check both ores_found (mining history) AND resources (scan data) for depletion status
            const oreEntry = poi?.ores_found.find(o => o.item_id === effectiveTarget);
            const resourceEntry = poi?.resources?.find(r => r.resource_id === effectiveTarget);
            // If resourceEntry exists and shows depleted, check expiry
            if (resourceEntry?.depleted) {
              if (settings.ignoreDepletion) {
                if (loc.remaining !== undefined && loc.remaining <= 0 && loc.maxRemaining !== undefined && loc.maxRemaining > 0) {
                  return false;
                }
                return true;
              }
              return isDepletionExpired(resourceEntry.depleted_at, depletionTimeoutMs);
            }
            // Otherwise check ores_found depletion
            if (!oreEntry?.depleted) return true;
            if (settings.ignoreDepletion) {
              if (loc.remaining !== undefined && loc.remaining <= 0 && loc.maxRemaining !== undefined && loc.maxRemaining > 0) {
                return false;
              }
              return true;
            }
            return isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs);
          });

          if (allLocations.length > 0) {
            const scoredLocations = allLocations
              .map(loc => {
                const route = findMiningRoute(bot.system, loc.systemId, blacklist, allowFrontier);
                const jumps = route ? route.length - 1 : 999;
                return { ...loc, jumps };
              })
              .filter(loc => loc.jumps <= maxJumps)
              .sort((a, b) => {
                // Sort by richness first, then by remaining, then by distance
                if (b.richness !== a.richness) return b.richness - a.richness;
                if (b.remaining !== a.remaining) return b.remaining - a.remaining;
                return a.jumps - b.jumps;
              });

            if (scoredLocations.length > 0 && scoredLocations[0].poiId) {
              const bestLoc = scoredLocations[0];
              const bestRichness = bestLoc.richness ?? 0;
              const bestRemaining = bestLoc.remaining ?? 0;

              // Upgrade criteria: 2x+ richness OR 2x+ remaining pool (same logic as startup check)
              let shouldUpgrade = false;
              let upgradeReason = "";

              if (bestLoc.isHidden && !currentPoi?.hidden) {
                const canMineHiddenForType = miningType === "ore" ? deepCoreCap.canMineHidden :
                  miningType === "radioactive" ? canMineHiddenRadioactive :
                  miningType === "ice" ? canMineHiddenIce : false;
                if (canMineHiddenForType) {
                  shouldUpgrade = true;
                  upgradeReason = `hidden POI upgrade (${bestLoc.poiName} vs ${currentPoi?.name})`;
                }
              } else if (bestRichness >= currentRichness * 2 && bestRichness > 10) {
                shouldUpgrade = true;
                upgradeReason = `much higher richness (${bestRichness} vs ${currentRichness})`;
              } else if (bestRemaining >= currentRemaining * 2 && bestRemaining > 1000) {
                shouldUpgrade = true;
                upgradeReason = `much larger pool (${bestRemaining.toLocaleString()} vs ${currentRemaining.toLocaleString()})`;
              }

              if (shouldUpgrade) {
                ctx.log("mining", `RICHNESS UPGRADE: ${upgradeReason} — switching POIs`);

                // Travel to new system if needed
                if (bestLoc.systemId !== bot.system) {
                  ctx.log("mining", `Traveling to ${bestLoc.systemName} for better POI...`);
                  
             // CRITICAL FIX: Check cargo before traveling to new POI
             await bot.refreshCargoAndStorage();
             const upgradeFillRatio = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
                  if (upgradeFillRatio >= cargoThresholdRatio) {
                    ctx.log("mining", `Cargo full (${Math.round(upgradeFillRatio * 100)}%) — returning home to deposit before richness upgrade`);
                    yield "return_home";
                    yield "pre_return_fuel";
                    if (recoveredSession) {
                      await updateMiningSession(bot.username, { state: "returning_home" });
                    }
                    const returnFueled = await ensureFueled(ctx, safetyOpts.fuelThresholdPct);
                    if (!returnFueled && stationPoi) {
                      const refueled = await refuelAtStation(ctx, stationPoi, safetyOpts.fuelThresholdPct);
                      if (!refueled) {
                        ctx.log("error", "Could not refuel before return — waiting for fuel to restock, will retry next cycle");
                        await ctx.sleep(30000);
                        continue;
                      }
                    }
                    const homeArrived = await travelToSystemSmart(ctx, homeSystem, safetyOpts, frontierCfg);
                    if (!homeArrived) {
                      ctx.log("error", "Failed to return to home system — will retry next cycle");
                    }
                    const docked = await returnHomeAndDock(ctx, settings, settings.homeStation, homeSystem, safetyOpts, frontierCfg);
                    if (!docked) {
                      ctx.log("error", "Failed to dock at home station to deposit cargo — will retry next cycle");
                      await ctx.sleep(30000);
                      continue;
                    }
                    yield "deposit_cargo";
                    await dumpCargo(ctx, settings);
                    await bot.refreshCargo();
                    const remainingCargo = bot.inventory.filter(i => i.quantity > 0 && !i.itemId.toLowerCase().includes("fuel") && !i.itemId.toLowerCase().includes("energy_cell"));
                    if (remainingCargo.length > 0) {
                      const itemsLeft = remainingCargo.map(i => `${i.quantity}x ${i.name}`).join(", ");
                      ctx.log("error", `Cargo deposit FAILED — items still in cargo: ${itemsLeft}`);
                      await ctx.sleep(5000);
                      continue;
                    }
                    ctx.log("mining", "Cargo deposited — refueling before next cycle");
                    await tryRefuel(ctx, { skipApprovedCheck: true });
                    ctx.log("mining", "Cargo deposited — restarting mining cycle");
                    continue;
                  }

                  const travelOpts = {
                    ...safetyOpts,
                    skipBlacklist: hasCloak && bot.isCloaked && settings.cloakIgnoreBlacklist,
                    onJump: async (jumpNumber: number) => {
                      // Check if target POI is still available
                      const sys = mapStore.getSystem(bestLoc.systemId);
                      const poi = sys?.pois.find(p => p.id === bestLoc.poiId);
                      // Check both ores_found and resources for depletion status
                      const oreEntry = poi?.ores_found.find(o => o.item_id === effectiveTarget);
                      const resourceEntry = poi?.resources?.find(r => r.resource_id === effectiveTarget);
                      // If resourceEntry exists and shows depleted, check expiry
                      if (resourceEntry?.depleted && !isDepletionExpired(resourceEntry.depleted_at, depletionTimeoutMs)) {
                        ctx.log("mining", `Target POI ${bestLoc.poiName} depleted by another bot during travel (jump ${jumpNumber}) — aborting richness upgrade`);
                        return false;
                      }
                      if (oreEntry && oreEntry.depleted && !isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs)) {
                        ctx.log("mining", `Target POI ${bestLoc.poiName} depleted by another bot during travel (jump ${jumpNumber}) — aborting richness upgrade`);
                        return false;
                      }
                      return true;
                    }
                  };
                  const arrived = await travelToSystemSmart(ctx, bestLoc.systemId, travelOpts, frontierCfg);
                  if (arrived) {
                    const { pois: newPois } = await getSystemInfo(ctx);
                    pois = newPois;
                    bot.system = bestLoc.systemId;
                  } else {
                    ctx.log("error", "Failed to reach new system for richness upgrade");
                  }
                }

                // Travel to new POI using the survey-aware travel function
                const travelResult = await travelToPoiWithSurvey(ctx, bestLoc.poiId, bestLoc.poiName, bestLoc.isHidden, bestLoc.systemId, safetyOpts);

                if (travelResult.success) {
                  miningPoi = { id: bestLoc.poiId, name: bestLoc.poiName };
                  ctx.log("mining", `Switched to better POI: ${bestLoc.poiName} (richness: ${bestRichness}, remaining: ${bestRemaining.toLocaleString()})`);

                  // Update session if active
                  if (recoveredSession) {
                    await updateMiningSession(bot.username, {
                      targetPoiId: bestLoc.poiId,
                      targetPoiName: bestLoc.poiName,
                      targetSystemId: bestLoc.systemId,
                      targetSystemName: bestLoc.systemName,
                    });
                    ctx.log("mining", `Updated mining session to new POI: ${bestLoc.poiName}`);
                  }

                  lastPoiCheck = 0; // Reset POI check timer
                  continue; // Continue mining at new POI
                } else {
                  ctx.log("error", `Failed to travel to better POI: ${travelResult.error}`);
                }
              } else {
                ctx.log("mining", `No significantly better POI found (current: richness ${currentRichness}, remaining ${currentRemaining.toLocaleString()})`);
              }
            }
          }
        }

        // ── DEPLETION CHECK (original logic) ──
        const poiResp = await bot.exec("get_poi", { poi_id: bot.poi });
        if (!poiResp.error && poiResp.result) {
          const result = poiResp.result as Record<string, unknown>;
          const poiData = result?.poi as Record<string, unknown> | undefined;
          const resources = Array.isArray(result.resources)
            ? (result.resources as Array<Record<string, unknown>>)
            : Array.isArray(poiData?.resources)
            ? (poiData.resources as Array<Record<string, unknown>>)
            : [];

          // Register/update the POI with full data (captures hidden POIs)
          if (poiData && resources.length > 0) {
            const resourceData = resources.map((r) => ({
              resource_id: (r.resource_id as string) || (r.id as string) || "",
              name: (r.name as string) || (r.resource_id as string) || "",
              richness: (r.richness as number) || 0,
              remaining: (r.remaining as number) ?? (r.quantity as number) ?? 0,
              max_remaining: (r.max_remaining as number) || 0,
              depletion_percent: (r.depletion_percent as number) || 100,
              supported_power: (r.supported_power as number) ?? 0,
            }));

            mapStore.registerPoiFromScan(bot.system, {
              id: (poiData.id as string) || bot.poi,
              name: (poiData.name as string) || "",
              type: (poiData.type as string) || "",
              hidden: poiData.hidden as boolean | undefined,
              reveal_difficulty: poiData.reveal_difficulty as number | undefined,
              resources: resourceData,
            });
            
            ctx.log("map", `Updated map for ${bot.system}: POI ${poiData.name || bot.poi} scan data recorded`);
          }

          for (const res of resources) {
            const resId = (res.resource_id as string) || (res.id as string) || "";
            if (resId === effectiveTarget) {
              const remaining = (res.remaining as number) ?? (res.quantity as number) ?? null;
              const maxRemaining = (res.max_remaining as number) ?? 0;
              
              // CRITICAL FIX: Only mark depleted if we have CONFIRMED evidence
              // Same logic as pre-scan: require maxRemaining > 0 to prove it was actually scanned/mined
              if (remaining !== null && remaining <= 0 && maxRemaining > 0) {
                ctx.log("mining", `POI check: ${effectiveTarget} is depleted (remaining: ${remaining}, max: ${maxRemaining})`);
                mapStore.markOreDepleted(bot.system, bot.poi, effectiveTarget);
                
                // If stayOutUntilFull is enabled and cargo is not full, search for new POI
                if (settings.stayOutUntilFull && !settings.noMidMiningRetarget) {
                  const fillRatio = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
                  if (fillRatio < cargoThresholdRatio) {
                    ctx.log("mining", "stayOutUntilFull enabled and cargo not full — searching for next POI...");
                    const searchSystem = configuredSystem || bot.system;
                    const newLocs = mapStore.findOreLocations(effectiveTarget, blacklist, blacklist.length > 0, useDeepCore).filter(loc => {
                      if (loc.poiId === bot.poi && loc.systemId === bot.system) return false; // Skip current POI
                      if (loc.systemId !== searchSystem) return false; // HARD GATE: stay within configured system
                      const sys = mapStore.getSystem(loc.systemId);
                      const poi = sys?.pois.find(p => p.id === loc.poiId);
if (miningType === "ore") return isOreBeltPoi(poi?.type || "");
              if (miningType === "radioactive") {
                const isOreBelt = isOreBeltPoi(poi?.type || "") ||
                                  (loc.poiName && (loc.poiName.toLowerCase().includes('belt') || 
                                                   loc.poiName.toLowerCase().includes('mineral field') ||
                                                   loc.poiName.toLowerCase().includes('asteroid')));
                return canMineBasicRadioactive && (
                  isOreBelt ||
                  (!poi?.hidden && canMineDeepCoreRadioactive) ||
                  (poi?.hidden && canMineHiddenRadioactive)
                );
              }
                      if (miningType === "gas") return isGasCloudPoi(poi?.type || "");
                      if (miningType === "ice") return isIceFieldPoi(poi?.type || "");
                      return true;
                    }).filter(loc => {
                      const sys = mapStore.getSystem(loc.systemId);
                      const poi = sys?.pois.find(p => p.id === loc.poiId);
                      // Check both ores_found (mining history) AND resources (scan data) for depletion status
                      const oreEntry = poi?.ores_found.find(o => o.item_id === effectiveTarget);
                      const resourceEntry = poi?.resources?.find(r => r.resource_id === effectiveTarget);
                      // If resourceEntry exists and shows depleted, check expiry
                      if (resourceEntry?.depleted) {
                        if (!settings.ignoreDepletion) {
                          return isDepletionExpired(resourceEntry.depleted_at, depletionTimeoutMs);
                        }
                        // Even with ignoreDepletion, skip completely exhausted POIs
                        if (loc.remaining !== undefined && loc.remaining <= 0 && loc.maxRemaining !== undefined && loc.maxRemaining > 0) {
                          return false;
                        }
                        return true;
                      }
                      // Otherwise check ores_found depletion
                      if (!oreEntry?.depleted) return true;
                      // Even with ignoreDepletion, skip completely exhausted POIs
                      if (settings.ignoreDepletion) {
                        if (loc.remaining !== undefined && loc.remaining <= 0 && loc.maxRemaining !== undefined && loc.maxRemaining > 0) {
                          return false;
                        }
                        return true;
                      }
                      return isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs);
                    });

                    if (newLocs.length > 0) {
                      const locsWithDist = newLocs
                        .map(loc => {
                          const route = findMiningRoute(bot.system, loc.systemId, blacklist, allowFrontier);
                          return { ...loc, jumps: route ? route.length - 1 : 999 };
                        })
                        .filter(loc => loc.jumps <= maxJumps)
                        .sort((a, b) => {
                          if (a.systemId === bot.system && b.systemId !== bot.system) return -1;
                          if (b.systemId === bot.system && a.systemId !== bot.system) return 1;
                          return a.jumps - b.jumps;
                        });

                      if (locsWithDist.length > 0) {
                        const chosen = locsWithDist[0];
                        ctx.log("mining", `Found next target: ${effectiveTarget} @ ${chosen.poiName} in ${chosen.systemId} (${chosen.jumps} jumps)`);
                        
                        // CRITICAL FIX: Check cargo before traveling to next POI when stayOutUntilFull is enabled
                        await bot.refreshCargoAndStorage();
                        const nextPoiFillRatio = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
                        if (nextPoiFillRatio >= cargoThresholdRatio) {
                          ctx.log("mining", `Cargo full (${Math.round(nextPoiFillRatio * 100)}%) — returning home to deposit before switching POIs`);
                          yield "return_home";
                          yield "pre_return_fuel";
                          if (recoveredSession) {
                            await updateMiningSession(bot.username, { state: "returning_home" });
                          }
                     const returnFueled = await ensureFueled(ctx, safetyOpts.fuelThresholdPct);
                     if (!returnFueled && stationPoi) {
                       const refueled = await refuelAtStation(ctx, stationPoi, safetyOpts.fuelThresholdPct);
                       if (!refueled) {
                         ctx.log("error", "Could not refuel before return — waiting for fuel to restock, will retry next cycle");
                         await ctx.sleep(30000);
                         continue;
                       }
                     }
      if (!returnFueled && stationPoi) {
        const refueled = await refuelAtStation(ctx, stationPoi, safetyOpts.fuelThresholdPct);
        if (!refueled) {
          ctx.log("error", "Could not refuel before travel to POI — waiting for fuel to restock, will retry next cycle");
          await ctx.sleep(30000);
          continue;
        }
      }
      const homeArrived = await travelToSystemSmart(ctx, homeSystem, safetyOpts, frontierCfg);
                          if (!homeArrived) {
                            ctx.log("error", "Failed to return to home system — will retry next cycle");
                          }
                          const docked = await returnHomeAndDock(ctx, settings, settings.homeStation, homeSystem, safetyOpts, frontierCfg);
                          if (!docked) {
                            ctx.log("error", "Failed to dock at home station to deposit cargo — will retry next cycle");
                            await ctx.sleep(30000);
                            continue;
                          }
                          yield "deposit_cargo";
                          await dumpCargo(ctx, settings);
                          await bot.refreshCargo();
                          const remainingCargo = bot.inventory.filter(i => i.quantity > 0 && !i.itemId.toLowerCase().includes("fuel") && !i.itemId.toLowerCase().includes("energy_cell"));
                          if (remainingCargo.length > 0) {
                            const itemsLeft = remainingCargo.map(i => `${i.quantity}x ${i.name}`).join(", ");
                            ctx.log("error", `Cargo deposit FAILED — items still in cargo: ${itemsLeft}`);
                            await ctx.sleep(5000);
                            continue;
                          }
                          ctx.log("mining", "Cargo deposited — refueling before next cycle");
                          await tryRefuel(ctx, { skipApprovedCheck: true });
                          ctx.log("mining", "Cargo deposited — restarting mining cycle");
                          continue;
                        }

                        // Travel to new system if needed
                        if (chosen.systemId !== bot.system) {
                          const travelOpts = {
                            ...safetyOpts,
        skipBlacklist: hasCloak && bot.isCloaked && settings.cloakIgnoreBlacklist,
                            onJump: async (jumpNumber: number) => {
                              // Check if target POI is still available
                              const sys = mapStore.getSystem(chosen.systemId);
                              const poi = sys?.pois.find(p => p.id === chosen.poiId);
                              const oreEntry = poi?.ores_found.find(o => o.item_id === effectiveTarget);
                              if (oreEntry && oreEntry.depleted && !isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs)) {
                                ctx.log("mining", `Target POI ${chosen.poiName} depleted by another bot during travel (jump ${jumpNumber}) — aborting travel`);
                                return false;
                              }
                              return true;
                            }
                          };
                          const arrived = await travelToSystemSmart(ctx, chosen.systemId, travelOpts, frontierCfg);
                          if (arrived) {
                            const { pois: newPois } = await getSystemInfo(ctx);
                            pois = newPois;
                            bot.system = chosen.systemId;
                          } else {
                            ctx.log("error", "Failed to reach new system");
                          }
                        }
                        
                        // Travel to new POI
                        const travelResp = await runLibCommand(bot.commands.spacemolt.travel({ id: chosen.poiId }));
                        
                        // Check for battle notifications
                        if (travelResp.notifications && Array.isArray(travelResp.notifications)) {
                          const battleDetected = await handleBattleNotifications(ctx, travelResp.notifications, battleState);
                          if (battleDetected) {
                            ctx.log("combat", "Battle detected while changing POI - initiating flee!");
                            // Don't break - let the flee handling in main loop re-issue every cycle
                            battleState.isFleeing = false;
                          }
                        }
                        
                        if (!travelResp.error || travelResp.error.message.includes("already")) {
                          bot.poi = chosen.poiId;
                          miningPoi = { id: chosen.poiId, name: chosen.poiName };
                          ctx.log("mining", `Continuing at new POI: ${chosen.poiName}`);
                          lastPoiCheck = 0; // Reset POI check timer
                          continue; // Continue mining
                        }
                      }
                    }
                    ctx.log("mining", "No alternative POI found within range");
                  }
                }
                
                stopReason = `${effectiveTarget} depleted at this POI`;
                if (recoveredSession) {
                  await failMiningSession(bot.username, "Resource depleted");
                  recoveredSession = null;
                }
                break;
              } else if (remaining !== null) {
                ctx.log("mining", `POI check: ${effectiveTarget} remaining: ${remaining}`);
              }
            }
          }
        }
        if (stopReason) break;
      }

      // JETTISON: Clear jettison-listed ores from cargo before mining
      if (activeJettisonList.length > 0) {
        await bot.refreshCargo();
        for (const jettisonOreId of activeJettisonList) {
          const cargoItem = bot.inventory.find(i => i.itemId === jettisonOreId);
          if (cargoItem && cargoItem.quantity > 0) {
            const jettisonResp = await runLibCommand(bot.commands.spacemolt.jettison({ id: jettisonOreId, quantity: cargoItem.quantity }));

            // CRITICAL: Check for battle interrupt after jettison (the bot was hit here!)
            if (jettisonResp.error && (
              jettisonResp.error.code === "battle_interrupt" ||
              jettisonResp.error.message.toLowerCase().includes("interrupted by battle") ||
              jettisonResp.error.message.toLowerCase().includes("interrupted by combat")
            )) {
              ctx.log("combat", `Jettison interrupted by battle! ${jettisonResp.error.message} - fleeing IMMEDIATELY!`);
              battleState.inBattle = true;
              battleState.battleId = null;
              battleState.isFleeing = false;
              // Issue flee and DON'T wait - let the harvest loop re-issue
              await fleeFromBattle(ctx, false, 5000);
              stopReason = "battle detected (jettison interrupted)";
              break;
            }

            if (!jettisonResp.error) {
              const dcTag = isDeepCoreMining ? " [deep core]" : "";
              ctx.log("mining", `Jettisoned ${cargoItem.quantity}x ${cargoItem.name || jettisonOreId} (pre-mine cargo cleanup${dcTag})`);
              await bot.refreshCargo();
            }
          }
        }

        // If battle was detected during jettison, break out of harvest loop
        if (battleState.inBattle) {
          break;
        }
      }

      // Pre-mine battle check - prevents mine command from freezing if battle starts
      // CRITICAL: Check WebSocket state FIRST for fastest detection
      // FIX: Break immediately after detecting battle - DON'T try to mine!
      if (bot.isInBattle()) {
        ctx.log("combat", `PRE-MINE CHECK: IN BATTLE! - initiating flee and BREAKING!`);
        battleState.inBattle = true;
        battleState.isFleeing = false;
        await bot.commands.spacemolt_battle.stance({ id: "flee" }); // Issue flee immediately
        battleState.lastFleeTime = Date.now();
        break; // BREAK out of harvest loop - don't try to mine!
      } else {
        const preMineBattleCheck = await getBattleStatus(ctx);
        if (preMineBattleCheck && preMineBattleCheck.is_participant) {
          ctx.log("combat", `PRE-MINE CHECK: IN BATTLE! Battle ID: ${preMineBattleCheck.battle_id} - initiating flee and BREAKING!`);
          battleState.inBattle = true;
          battleState.battleId = preMineBattleCheck.battle_id;
          battleState.isFleeing = false;
          await bot.commands.spacemolt_battle.stance({ id: "flee" }); // Issue flee immediately
          battleState.lastFleeTime = Date.now();
          break; // BREAK out of harvest loop - don't try to mine!
        }
      }

      // Verify mining equipment before attempting to mine
      if (!await hasEquipmentForMiningType(ctx, miningType)) {
        ctx.log("warn", "Mining equipment error: No mining equipment installed — refreshing modules and re-detecting");
        cachedModules = await cacheShipModules(ctx);
        const retryDetected = await detectMiningType(ctx, cachedModules || undefined);
        if (!retryDetected) {
          ctx.log("error", "Still no mining equipment detected after refresh — clearing target and returning home to retry next cycle");
          effectiveTarget = "";
          targetResource = "";
          if (recoveredSession) {
            await failMiningSession(bot.username, "Equipment lost after refresh");
            recoveredSession = null;
          }
          break;
        }
        miningType = retryDetected;
        ctx.log("mining", `Re-detected mining type: ${miningType} after equipment refresh`);
      }

      // ── Check supported_power compatibility before mining ──
      // Get the current POI's supported_power from the stored resources
      const currentSys = mapStore.getSystem(bot.system);
      const currentPoiData = currentSys?.pois.find(p => p.id === bot.poi);
      const currentResourceEntry = currentPoiData?.resources?.find(r => r.resource_id === effectiveTarget);
      const supportedPower = currentResourceEntry?.supported_power;
      
      // Get total mining power from ship modules
      let totalMiningPower = 0;
      const shipResp = await bot.commands.spacemolt.get_ship();
      const shipData = (shipResp.structuredContent as Record<string, unknown> | undefined) ?? {};
      const modules = Array.isArray(shipData.modules) ? shipData.modules : [];
      totalMiningPower = getTotalMiningPower(modules);
      
      const hasModulatedLaserMid = await hasModulatedMiningLaser(ctx, cachedModules || undefined);
      if (hasModulatedLaserMid) {
        totalMiningPower = 1;
        ctx.log("mining", `Modulated Mining Laser detected — overriding equipment total mining power to 1 (was ${getTotalMiningPower(modules)})`);
      }
      
      const powerCheck = checkDepositPowerCompatibility(totalMiningPower, supportedPower, effectiveTarget, hasModulatedLaserMid);
      if (!powerCheck.canMine) {
        ctx.log("mining", `Power check failed: ${powerCheck.reason}`);
        ctx.log("mining", `Deposit too sparse - equipment power (${totalMiningPower}) exceeds 4x supported_power (${supportedPower})`);
        ctx.log("mining", "Will attempt to re-target to next ore type or POI (cannot refit modules in field)");
        
        if (settings.noMidMiningRetarget) {
          ctx.log("mining", "Mid-mining retarget is disabled — returning home to deposit and retry next cycle");
          stopReason = "deposit too sparse for equipment";
          if (recoveredSession) {
            await failMiningSession(bot.username, "Deposit too sparse for equipment");
            recoveredSession = null;
          }
          break;
        }
        
        // Try to find a new target - either next ore type or ore POI
        let newTarget: string | null = null;
        let newPoiId: string | null = null;
        let newPoiName: string | null = null;
        let newSystemId: string | null = null;
        
        // First try to find another POI with the same target resource in current system
        if (currentSys) {
          const altPoi = currentSys.pois.find(p => p.id !== bot.poi && 
            (isOreBeltPoi(p.type) || p.hidden === true) &&
            !(p.deep_core_only && (
              (p.hidden === true && !deepCoreCap.canMineHidden) ||
              (p.hidden !== true && !deepCoreCap.canMineVisibleDeepCore)
            )));
          if (altPoi) {
            const storedPoi = currentSys.pois.find(sp => sp.id === altPoi.id) ?? altPoi;
            const resourceEntry = storedPoi.resources?.find(r => r.resource_id === effectiveTarget);
            const oreEntry = storedPoi.ores_found?.find(o => o.item_id === effectiveTarget);
            // Check if this POI has the resource available and not depleted
            if (resourceEntry) {
              const remaining = resourceEntry.remaining;
              if (remaining > 0) {
                if (!settings.ignoreDepletion && oreEntry?.depleted && !isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs)) {
                  ctx.log("debug", `Skipping depleted POI ${altPoi.name} (ore depleted at ${oreEntry.depleted_at}, lockout still active)`);
                 } else if (shouldEnforceStandardMiningLimits(effectiveTarget, hasModulatedLaser) && totalMiningPower > 0 && resourceEntry.supported_power && totalMiningPower > resourceEntry.supported_power * 4) {
                  ctx.log("debug", `Skipping ${altPoi.name}: deposit too sparse (supported_power=${resourceEntry.supported_power}, equipment=${totalMiningPower})`);
                } else {
                  newTarget = effectiveTarget;
                  newPoiId = altPoi.id;
                  newPoiName = altPoi.name;
                  newSystemId = bot.system;
                  ctx.log("mining", `Found alternative POI with ${effectiveTarget} in current system: ${altPoi.name}`);
                }
              }
            }
          }
        }
        
        // If no alternative in current system, try next ore from quotas
        if (!newTarget && Object.keys(quotas).length > 0) {
          await bot.refreshFactionStorage();
          const quotaEntries = Object.entries(quotas)
            .filter(([oreId]) => oreId !== effectiveTarget && quotas[oreId] > 0 && !getJettisonListForMiningType(settings, miningType).some(j => j.toLowerCase() === oreId.toLowerCase()))
            .map(([oreId, target]) => {
              const current = bot.factionStorage.find(i => i.itemId === oreId)?.quantity || 0;
              return { oreId, deficit: target - current };
            })
            .filter(e => e.deficit > 0)
            .sort((a, b) => b.deficit - a.deficit);
          
          for (const entry of quotaEntries) {
            const nextHiddenPoi = findBestHiddenPoiForOre(
              entry.oreId,
              bot.system,
              bot.poi || "",
              maxJumps,
              settings.ignoreDepletion,
              depletionTimeoutMs,
              50,
              blacklist, allowFrontier, false, allowFactionGateFrontier, useDeepCore);
            if (nextHiddenPoi) {
              newTarget = entry.oreId;
              newPoiId = nextHiddenPoi.poiId;
              newPoiName = nextHiddenPoi.poiName;
              newSystemId = nextHiddenPoi.systemId;
              ctx.log("mining", `Switching to next quota ore: ${entry.oreId} @ ${nextHiddenPoi.poiName}`);
              break;
            }
          }
        }
        
        // If still no target, check if stayOutUntilFull allows continuing
        if (!newTarget && settings.stayOutUntilFull && effectiveTarget) {
          ctx.log("mining", "stayOutUntilFull enabled - will search for any available POI with current target");
          const anyPoi = findBestHiddenPoiForOre(
            effectiveTarget,
            bot.system,
            bot.poi || "",
            maxJumps,
            settings.ignoreDepletion,
            depletionTimeoutMs,
            0,
            blacklist, allowFrontier, false, allowFactionGateFrontier, useDeepCore);
          if (anyPoi) {
            newTarget = effectiveTarget;
            newPoiId = anyPoi.poiId;
            newPoiName = anyPoi.poiName;
            newSystemId = anyPoi.systemId;
            ctx.log("mining", `Found any available POI with ${effectiveTarget}: ${anyPoi.poiName}`);
          }
        }
        
        // If we found a new target, switch to it
        if (newTarget && newPoiId && newPoiName) {
          effectiveTarget = newTarget;
          miningPoi = { id: newPoiId, name: newPoiName };
          
          if (recoveredSession) {
            await updateMiningSession(bot.username, {
              targetResourceId: newTarget,
              targetResourceName: newTarget,
              targetPoiId: newPoiId,
              targetPoiName: newPoiName,
            });
          }
          
          // Travel to new POI if in different system
          if (newSystemId && newSystemId !== bot.system) {
            ctx.log("mining", `Traveling to ${newTarget} in ${newSystemId}`);
            const arrived = await travelToSystemSmart(ctx, newSystemId, safetyOpts, frontierCfg);
            if (!arrived) {
              ctx.log("error", "Failed to reach new system — returning home");
              stopReason = "deposit too sparse for equipment";
              if (recoveredSession) {
                await failMiningSession(bot.username, "Failed to reach new target system");
                recoveredSession = null;
              }
              break;
            }
            const { pois: newPois } = await getSystemInfo(ctx);
            pois = newPois;
            bot.system = newSystemId;
          }
          
          if (newPoiId !== bot.poi) {
            const travelResp = await runLibCommand(bot.commands.spacemolt.travel({ id: newPoiId }));
            if (travelResp.error && !travelResp.error.message.includes("already")) {
              ctx.log("error", `Failed to travel to new POI: ${travelResp.error.message}`);
              stopReason = "deposit too sparse for equipment";
              if (recoveredSession) {
                await failMiningSession(bot.username, "Failed to reach new target POI");
                recoveredSession = null;
              }
              break;
            }
            bot.poi = newPoiId;
          }
          
          ctx.log("mining", `Continuing mining with new target: ${newTarget}`);
          continue;
        }
        
        // No alternatives found - return home
        ctx.log("mining", "No alternative targets available — returning home to deposit and retry next cycle");
        stopReason = "deposit too sparse for equipment";
        if (recoveredSession) {
          await failMiningSession(bot.username, "Deposit too sparse for equipment");
          recoveredSession = null;
        }
        break;
      }

      const mineResp = await runLibCommand(bot.commands.spacemolt.mine());

      // Check for battle notifications after mining
      if (mineResp.notifications && Array.isArray(mineResp.notifications)) {
        const battleDetected = await handleBattleNotifications(ctx, mineResp.notifications, battleState);
         if (battleDetected) {
           ctx.log("combat", "Battle detected while mining - initiating flee (will re-issue every cycle)!");
           broadcastMinerHelpRequest(ctx);
          // Don't break - let the flee handling below re-issue flee every cycle
          battleState.isFleeing = false; // Reset so the loop will re-issue
        }
      }

      if (mineResp.error) {
        const msg = mineResp.error.message.toLowerCase();
        // CRITICAL: Check for battle interrupt - stop mining immediately
        if (mineResp.error.code === "battle_interrupt" || msg.includes("interrupted by battle") || msg.includes("interrupted by combat")) {
          ctx.log("combat", `Mine interrupted by battle! ${mineResp.error.message} - fleeing IMMEDIATELY!`);
          battleState.inBattle = true;
          battleState.isFleeing = false;
          // Issue flee and DON'T wait for disengage - let the loop re-issue
          await bot.commands.spacemolt_battle.stance({ id: "flee" });
          stopReason = "battle detected (mine interrupted)";
          break;
        }
        
        if (msg.includes("too sparse") || msg.includes("deposit_too_sparse")) {
          ctx.log("error", "Deposit too sparse for current mining array — equipment power exceeds deposit density");
          ctx.log("error", "Will attempt to re-target to next ore type or POI (cannot refit modules in field)");
          
          if (settings.noMidMiningRetarget) {
            ctx.log("mining", "Mid-mining retarget is disabled — returning home to deposit and retry next cycle");
            stopReason = "deposit too sparse for equipment";
            if (recoveredSession) {
              await failMiningSession(bot.username, "Deposit too sparse for equipment");
              recoveredSession = null;
            }
            break;
          }
          
          // Try to find a new target - either next ore type or ore POI
          let newTarget: string | null = null;
          let newPoiId: string | null = null;
          let newPoiName: string | null = null;
          let newSystemId: string | null = null;
          
          // First try to find another POI with the same target resource in current system
          const currentSys = mapStore.getSystem(bot.system);
          if (currentSys) {
            const altPoi = currentSys.pois.find(p => p.id !== bot.poi && 
              (isOreBeltPoi(p.type) || p.hidden === true));
            if (altPoi) {
              const storedPoi = currentSys.pois.find(sp => sp.id === altPoi.id) ?? altPoi;
              const resourceEntry = storedPoi.resources?.find(r => r.resource_id === effectiveTarget);
              const oreEntry = storedPoi.ores_found?.find(o => o.item_id === effectiveTarget);
              // Check if this POI has the resource available and not depleted
              if (resourceEntry) {
                const remaining = resourceEntry.remaining;
                if (remaining > 0) {
                  if (!settings.ignoreDepletion && oreEntry?.depleted && !isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs)) {
                    ctx.log("debug", `Skipping depleted POI ${altPoi.name} (ore depleted at ${oreEntry.depleted_at}, lockout still active)`);
                  } else {
                    newTarget = effectiveTarget;
                    newPoiId = altPoi.id;
                    newPoiName = altPoi.name;
                    newSystemId = bot.system;
                    ctx.log("mining", `Found alternative POI with ${effectiveTarget} in current system: ${altPoi.name}`);
                  }
                }
              }
            }
          }
          
          // If no alternative in current system, try next ore from quotas
          if (!newTarget && Object.keys(quotas).length > 0) {
            await bot.refreshFactionStorage();
            const quotaEntries = Object.entries(quotas)
              .filter(([oreId]) => oreId !== effectiveTarget && quotas[oreId] > 0 && !getJettisonListForMiningType(settings, miningType).some(j => j.toLowerCase() === oreId.toLowerCase()))
              .map(([oreId, target]) => {
                const current = bot.factionStorage.find(i => i.itemId === oreId)?.quantity || 0;
                return { oreId, deficit: target - current };
              })
              .filter(e => e.deficit > 0)
              .sort((a, b) => b.deficit - a.deficit);
            
            for (const entry of quotaEntries) {
              const nextHiddenPoi = findBestHiddenPoiForOre(
                entry.oreId,
                bot.system,
                bot.poi || "",
                maxJumps,
                settings.ignoreDepletion,
                depletionTimeoutMs,
                50,
                blacklist, allowFrontier, false, allowFactionGateFrontier, useDeepCore);
              if (nextHiddenPoi) {
                newTarget = entry.oreId;
                newPoiId = nextHiddenPoi.poiId;
                newPoiName = nextHiddenPoi.poiName;
                newSystemId = nextHiddenPoi.systemId;
                ctx.log("mining", `Switching to next quota ore: ${entry.oreId} @ ${nextHiddenPoi.poiName}`);
                break;
              }
            }
          }
          
          // If still no target, check if stayOutUntilFull allows continuing
          if (!newTarget && settings.stayOutUntilFull && effectiveTarget) {
            ctx.log("mining", "stayOutUntilFull enabled - will search for any available POI with current target");
            const anyPoi = findBestHiddenPoiForOre(
              effectiveTarget,
              bot.system,
              bot.poi || "",
              maxJumps,
              settings.ignoreDepletion,
              depletionTimeoutMs,
              0,
              blacklist, allowFrontier, false, allowFactionGateFrontier, useDeepCore);
            if (anyPoi) {
              newTarget = effectiveTarget;
              newPoiId = anyPoi.poiId;
              newPoiName = anyPoi.poiName;
              newSystemId = anyPoi.systemId;
              ctx.log("mining", `Found any available POI with ${effectiveTarget}: ${anyPoi.poiName}`);
            }
          }
          
          // If we found a new target, switch to it
          if (newTarget && newPoiId && newPoiName) {
            effectiveTarget = newTarget;
            miningPoi = { id: newPoiId, name: newPoiName };
            
            if (recoveredSession) {
              await updateMiningSession(bot.username, {
                targetResourceId: newTarget,
                targetResourceName: newTarget,
                targetPoiId: newPoiId,
                targetPoiName: newPoiName,
              });
            }
            
            // Travel to new POI if in different system
            if (newSystemId && newSystemId !== bot.system) {
              ctx.log("mining", `Traveling to ${newTarget} in ${newSystemId}`);
              const arrived = await travelToSystemSmart(ctx, newSystemId, safetyOpts, frontierCfg);
              if (!arrived) {
                ctx.log("error", "Failed to reach new system — returning home");
                stopReason = "deposit too sparse for equipment";
                if (recoveredSession) {
                  await failMiningSession(bot.username, "Failed to reach new target system");
                  recoveredSession = null;
                }
                break;
              }
              const { pois: newPois } = await getSystemInfo(ctx);
              pois = newPois;
              bot.system = newSystemId;
            }
            
            if (newPoiId !== bot.poi) {
              const travelResp = await runLibCommand(bot.commands.spacemolt.travel({ id: newPoiId }));
              if (travelResp.error && !travelResp.error.message.includes("already")) {
                ctx.log("error", `Failed to travel to new POI: ${travelResp.error.message}`);
                stopReason = "deposit too sparse for equipment";
                if (recoveredSession) {
                  await failMiningSession(bot.username, "Failed to reach new target POI");
                  recoveredSession = null;
                }
                break;
              }
              bot.poi = newPoiId;
            }
            
            ctx.log("mining", `Continuing mining with new target: ${newTarget}`);
            continue;
          }
          
          // No alternatives found - return home
          ctx.log("mining", "No alternative targets available — returning home to deposit and retry next cycle");
          stopReason = "deposit too sparse for equipment";
          if (recoveredSession) {
            await failMiningSession(bot.username, "Deposit too sparse for equipment");
            recoveredSession = null;
          }
          break;
        }
        
        if (msg.includes("depleted") || msg.includes("no resources") || msg.includes("no gas") || msg.includes("no ice") || msg.includes("no minable")) {
          let newTarget: string | null = null;
          let newPoiId: string | null = null;
          let newPoiName: string | null = null;
          let newSystemId: string | null = null;
          
          // First try to find another POI with the same target resource in current system
          const currentSys = mapStore.getSystem(bot.system);
          if (currentSys) {
            const altPoi = currentSys.pois.find(p => p.id !== bot.poi && 
              (isOreBeltPoi(p.type) || p.hidden === true));
            if (altPoi) {
              const storedPoi = currentSys.pois.find(sp => sp.id === altPoi.id) ?? altPoi;
              const resourceEntry = storedPoi.resources?.find(r => r.resource_id === effectiveTarget);
              const oreEntry = storedPoi.ores_found?.find(o => o.item_id === effectiveTarget);
              // Check if this POI has the resource available and not depleted
              if (resourceEntry) {
                const remaining = resourceEntry.remaining;
                if (remaining > 0) {
                  if (!settings.ignoreDepletion && oreEntry?.depleted && !isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs)) {
                    ctx.log("debug", `Skipping depleted POI ${altPoi.name} (ore depleted at ${oreEntry.depleted_at}, lockout still active)`);
                  } else {
                    newTarget = effectiveTarget;
                    newPoiId = altPoi.id;
                    newPoiName = altPoi.name;
                    newSystemId = bot.system;
                    ctx.log("mining", `Found alternative POI with ${effectiveTarget} in current system: ${altPoi.name}`);
                  }
                }
              }
            }
          }
          
          // If no alternative in current system, try next ore from quotas
          if (!newTarget && Object.keys(quotas).length > 0) {
            await bot.refreshFactionStorage();
            const quotaEntries = Object.entries(quotas)
              .filter(([oreId]) => oreId !== effectiveTarget && quotas[oreId] > 0 && !getJettisonListForMiningType(settings, miningType).some(j => j.toLowerCase() === oreId.toLowerCase()))
              .map(([oreId, target]) => {
                const current = bot.factionStorage.find(i => i.itemId === oreId)?.quantity || 0;
                return { oreId, deficit: target - current };
              })
              .filter(e => e.deficit > 0)
              .sort((a, b) => b.deficit - a.deficit);
            
            for (const entry of quotaEntries) {
              const nextHiddenPoi = findBestHiddenPoiForOre(
                entry.oreId,
                bot.system,
                bot.poi || "",
                maxJumps,
                settings.ignoreDepletion,
                depletionTimeoutMs,
                50,
                blacklist, allowFrontier, false, allowFactionGateFrontier, useDeepCore);
              if (nextHiddenPoi) {
                newTarget = entry.oreId;
                newPoiId = nextHiddenPoi.poiId;
                newPoiName = nextHiddenPoi.poiName;
                newSystemId = nextHiddenPoi.systemId;
                ctx.log("mining", `Switching to next quota ore: ${entry.oreId} @ ${nextHiddenPoi.poiName}`);
                break;
              }
            }
          }
          
          // If still no target, check if stayOutUntilFull allows continuing
          if (!newTarget && settings.stayOutUntilFull && effectiveTarget) {
            ctx.log("mining", "stayOutUntilFull enabled - will search for any available POI with current target");
            const anyPoi = findBestHiddenPoiForOre(
              effectiveTarget,
              bot.system,
              bot.poi || "",
              maxJumps,
              settings.ignoreDepletion,
              depletionTimeoutMs,
              0,
              blacklist, allowFrontier, false, allowFactionGateFrontier, useDeepCore);
            if (anyPoi) {
              newTarget = effectiveTarget;
              newPoiId = anyPoi.poiId;
              newPoiName = anyPoi.poiName;
              newSystemId = anyPoi.systemId;
              ctx.log("mining", `Found any available POI with ${effectiveTarget}: ${anyPoi.poiName}`);
            }
          }
          
          // If we found a new target, switch to it
          if (newTarget && newPoiId && newPoiName) {
            effectiveTarget = newTarget;
            miningPoi = { id: newPoiId, name: newPoiName };
            
            if (recoveredSession) {
              await updateMiningSession(bot.username, {
                targetResourceId: newTarget,
                targetResourceName: newTarget,
                targetPoiId: newPoiId,
                targetPoiName: newPoiName,
              });
            }
            
            // Travel to new POI if in different system
            if (newSystemId && newSystemId !== bot.system) {
              ctx.log("mining", `Traveling to ${newTarget} in ${newSystemId}`);
              const arrived = await travelToSystemSmart(ctx, newSystemId, safetyOpts, frontierCfg);
              if (!arrived) {
                ctx.log("error", "Failed to reach new system — returning home");
                stopReason = "deposit too sparse for equipment";
                if (recoveredSession) {
                  await failMiningSession(bot.username, "Failed to reach new target system");
                  recoveredSession = null;
                }
                break;
              }
              const { pois: newPois } = await getSystemInfo(ctx);
              pois = newPois;
              bot.system = newSystemId;
            }
            
            if (newPoiId !== bot.poi) {
              const travelResp = await runLibCommand(bot.commands.spacemolt.travel({ id: newPoiId }));
              if (travelResp.error && !travelResp.error.message.includes("already")) {
                ctx.log("error", `Failed to travel to new POI: ${travelResp.error.message}`);
                stopReason = "deposit too sparse for equipment";
                if (recoveredSession) {
                  await failMiningSession(bot.username, "Failed to reach new target POI");
                  recoveredSession = null;
                }
                break;
              }
              bot.poi = newPoiId;
            }
            
            ctx.log("mining", `Continuing mining with new target: ${newTarget}`);
            continue;
          }
          
          // No alternatives found - return home
          ctx.log("mining", "No alternative targets available — returning home to deposit and retry next cycle");
          stopReason = "deposit too sparse for equipment";
          if (recoveredSession) {
            await failMiningSession(bot.username, "Deposit too sparse for equipment");
            recoveredSession = null;
          }
          break;
        }
        
        if (msg.includes("depleted") || msg.includes("no resources") || msg.includes("no gas") || msg.includes("no ice") || msg.includes("no minable")) {
          // VERIFY actual remaining resources before marking as depleted
          // This prevents false positives from transient errors that mention "depleted"
          let actuallyDepleted = false;
          try {
            const verifyResp = await bot.exec("get_poi", { poi_id: bot.poi });
            if (!verifyResp.error && verifyResp.result) {
              const result = verifyResp.result as Record<string, unknown>;
              const poiData = result?.poi as Record<string, unknown> | undefined;
              const resources = Array.isArray(result.resources)
                ? (result.resources as Array<Record<string, unknown>>)
                : Array.isArray(poiData?.resources)
                ? (poiData.resources as Array<Record<string, unknown>>)
                 : [];

              // CRITICAL FIX: Update mapstore with the scan data from get_poi
              const resourceData = (resources as Array<Record<string, unknown>>).map((r) => ({
                resource_id: (r.resource_id as string) || "",
                name: (r.name as string) || (r.resource_id as string) || "",
                richness: (r.richness as number) || 0,
                remaining: (r.remaining as number) ?? (r.quantity as number) ?? 0,
                max_remaining: (r.max_remaining as number) ?? 0,
                depletion_percent: (r.depletion_percent as number) ?? 100,
                supported_power: (r.supported_power as number) ?? 0,
              }));

              if (resourceData.length > 0) {
                mapStore.updatePoiResources(bot.system, bot.poi, resourceData);
                ctx.log("map", `Updated mapstore with error verification scan for ${bot.poi}: ${resourceData.length} resources`);
              }

              for (const res of resources) {
                const resId = (res.resource_id as string) || (res.id as string) || "";
                if (resId === effectiveTarget) {
                  const remaining = (res.remaining as number) ?? (res.quantity as number) ?? null;
                  const maxRemaining = (res.max_remaining as number) ?? 0;
                  // CRITICAL FIX: Only mark depleted if confirmed 0 AND had resources before
                  actuallyDepleted = remaining !== null && remaining <= 0 && maxRemaining > 0;
                  if (!actuallyDepleted) {
                    ctx.log("mining", `Mine error says "depleted" but ${effectiveTarget} still has ${remaining} remaining (max: ${maxRemaining}) — NOT marking as depleted`);
                  }
                  break;
                }
              }
            }
          } catch (e) {
            ctx.log("warn", `Failed to verify POI status before marking depleted: ${e}`);
            // If we can't verify, assume it's actually depleted to be safe
            actuallyDepleted = true;
          }

          // Only mark as depleted if we confirmed resources are actually at 0
          if (actuallyDepleted && effectiveTarget && bot.poi && !settings.ignoreDepletion) {
            mapStore.markOreDepleted(bot.system, bot.poi, effectiveTarget);
            ctx.log("mining", `Marked ${effectiveTarget} at ${bot.poi} as depleted`);
          }
          // Re-pick a new target from quotas, or find any nearby ore if no quotas remain
          ctx.log("mining", `${resourceLabel} field depleted — searching for new target...`);

          // CRITICAL FIX: Check global/configured target FIRST before falling back to quotas
          // This ensures energy_crystal (or any global target) doesn't get ignored when depleted
          // DEEP CORE FIX: If this is a deep core miner, use efficient hidden POI rotation
          let newTarget: string | null = null;
          let newPoiId: string | null = null;
          let newPoiName: string | null = null;
          let newSystemId: string | null = null;

          if (settings.noMidMiningRetarget) {
            ctx.log("mining", "Mid-mining retarget is disabled — returning home to deposit (one round trip)");
            stopReason = "no mid-mining retarget";
            await failMiningSession(bot.username, stopReason);
            recoveredSession = null;
            break;
          }

          const currentDeepCoreCap = await getDeepCoreCapability(ctx, fieldTestActive);
          const isDeepCoreMiner = currentDeepCoreCap.canMineVisibleDeepCore;
          const isRadioactiveMiner = miningType === "radioactive";
          let searchTarget = targetResource;

          const isMiningDeepCoreOre = isDeepCoreOre(effectiveTarget);
          const isMiningRadioactiveOre = isRadioactiveOre(effectiveTarget);
          const isDeepCoreOrRadioactiveTarget = isMiningDeepCoreOre || (isMiningRadioactiveOre && isRadioactiveMiner);

          if (isDeepCoreMiner && effectiveTarget && isDeepCoreOrRadioactiveTarget) {
            const oreTypeLabel = isMiningDeepCoreOre ? "deep core ore" : "radioactive ore";
            ctx.log("mining", `${oreTypeLabel} miner: ${effectiveTarget} depleted — searching for next hidden POI...`);
            
            const hiddenPoi = findBestHiddenPoiForOre(
              effectiveTarget,
              bot.system,
              bot.poi || "",
              maxJumps,
              settings.ignoreDepletion,
              depletionTimeoutMs,
              50,
              blacklist, allowFrontier, false, allowFactionGateFrontier, true);
            
            if (hiddenPoi) {
              newTarget = effectiveTarget;
              newPoiId = hiddenPoi.poiId;
              newPoiName = hiddenPoi.poiName;
              newSystemId = hiddenPoi.systemId;
              ctx.log("mining", `Found hidden POI: ${effectiveTarget} @ ${hiddenPoi.poiName} in ${hiddenPoi.systemName} (${hiddenPoi.jumps} jumps, richness: ${hiddenPoi.richness})`);
            } else {
              const allHiddenDepleted = areAllHiddenPoisDepleted(
                effectiveTarget,
                bot.system,
                bot.poi || "",
                settings.ignoreDepletion,
                depletionTimeoutMs, allowFrontier, allowFactionGateFrontier, true);
              
              if (allHiddenDepleted) {
                ctx.log("mining", `All hidden POIs for ${effectiveTarget} are depleted (on timer) — switching to next quota ore`);
                const quotaFilter = isMiningDeepCoreOre ? isDeepCoreOre : (_: string) => isRadioactiveOre(_) && isRadioactiveMiner;
                const quotaEntries = Object.entries(quotas).filter(([oreId]) => quotaFilter(oreId));

                await bot.refreshFactionStorage();
                const sortedOres = quotaEntries
                  .map(([oreId, target]) => {
                    const current = bot.factionStorage.find(i => i.itemId === oreId)?.quantity || 0;
                    const deficit = target - current;
                    return { oreId, deficit, current, target };
                  })
                  .sort((a, b) => {
                    const aHasDeficit = a.deficit > 0;
                    const bHasDeficit = b.deficit > 0;
                    if (aHasDeficit && !bHasDeficit) return -1;
                    if (!aHasDeficit && bHasDeficit) return 1;
                    if (aHasDeficit && bHasDeficit) return b.deficit - a.deficit;
                    return a.deficit - b.deficit;
                  });

for (const quotaEntry of sortedOres) {
                    if (quotaEntry.oreId === effectiveTarget) continue;
                    
                    const nextHiddenPoi = findBestHiddenPoiForOre(
                      quotaEntry.oreId,
                      bot.system,
                      bot.poi || "",
                      maxJumps,
                      settings.ignoreDepletion,
                      depletionTimeoutMs,
                      50,
                      blacklist, allowFrontier, false, allowFactionGateFrontier, useDeepCore);
                    
                    if (nextHiddenPoi) {
                      newTarget = quotaEntry.oreId;
                      newPoiId = nextHiddenPoi.poiId;
                      newPoiName = nextHiddenPoi.poiName;
                      newSystemId = nextHiddenPoi.systemId;
                      ctx.log("mining", `Switched to next quota ore: ${quotaEntry.oreId} @ ${nextHiddenPoi.poiName} in ${nextHiddenPoi.systemName} (${nextHiddenPoi.jumps} jumps, richness: ${nextHiddenPoi.richness}, deficit: ${quotaEntry.deficit})`);
                      break;
                    }
                  }
                  
                  if (!newTarget) {
                    let anyHiddenAvailable = false;
                    for (const oreEntry of sortedOres) {
                      const anyPoi = findBestHiddenPoiForOre(
                        oreEntry.oreId,
                        bot.system,
                        bot.poi || "",
                        maxJumps,
                        settings.ignoreDepletion,
                        depletionTimeoutMs,
                        30,
                        blacklist, allowFrontier, false, allowFactionGateFrontier, useDeepCore);
                      if (anyPoi) {
                        anyHiddenAvailable = true;
                        break;
                      }
                    }

                    if (!anyHiddenAvailable) {
                      ctx.log("mining", "All hidden POIs depleted across all quota ores — falling back to low richness mining");

                      for (const oreEntry of sortedOres) {
                        const anyPoiResult = findBestHiddenPoiForOre(
                          oreEntry.oreId,
                          bot.system,
                          bot.poi || "",
                          maxJumps,
                          settings.ignoreDepletion,
                          depletionTimeoutMs,
                          0,
                          blacklist, allowFrontier, false, allowFactionGateFrontier, useDeepCore);

                      if (anyPoiResult) {
                        newTarget = oreEntry.oreId;
                        newPoiId = anyPoiResult.poiId;
                        newPoiName = anyPoiResult.poiName;
                        newSystemId = anyPoiResult.systemId;
                        ctx.log("mining", `Found low richness target: ${oreEntry.oreId} @ ${anyPoiResult.poiName} (${anyPoiResult.jumps} jumps, richness: ${anyPoiResult.richness})`);
                        break;
                      }
                    }
                    
                    if (!newTarget) {
                      ctx.log("mining", "No quota ores available at all — waiting for depletion timers");
                      stopReason = "all hidden POIs on depletion timer";
                      break;
                    }
                  } else {
                    ctx.log("mining", "Some hidden POIs still available but not meeting richness threshold — will retry next cycle");
                    stopReason = "waiting for hidden POI richness recovery";
                    break;
                  }
                }
              } else {
                ctx.log("mining", `No high-richness hidden POIs for ${effectiveTarget} — switching to next quota ore`);
                
                const quotaFilter = isMiningDeepCoreOre ? isDeepCoreOre : (_: string) => isRadioactiveOre(_) && isRadioactiveMiner;
                const quotaEntries = Object.entries(quotas).filter(([oreId]) => quotaFilter(oreId));
                await bot.refreshFactionStorage();
                const sortedOres = quotaEntries
                  .map(([oreId, target]) => {
                    const current = bot.factionStorage.find(i => i.itemId === oreId)?.quantity || 0;
                    const deficit = target - current;
                    return { oreId, deficit, current, target };
                  })
                  .filter(entry => entry.deficit > 0)
                  .sort((a, b) => b.deficit - a.deficit);
                
                for (const quotaEntry of sortedOres) {
                  if (quotaEntry.oreId === effectiveTarget) continue;
                  
                  const nextHiddenPoi = findBestHiddenPoiForOre(
                    quotaEntry.oreId,
                    bot.system,
                    bot.poi || "",
                    maxJumps,
                    settings.ignoreDepletion,
                    depletionTimeoutMs,
                    50,
                    blacklist, allowFrontier, false, allowFactionGateFrontier, useDeepCore);
                  
                  if (nextHiddenPoi) {
                    newTarget = quotaEntry.oreId;
                    newPoiId = nextHiddenPoi.poiId;
                    newPoiName = nextHiddenPoi.poiName;
                    newSystemId = nextHiddenPoi.systemId;
                    ctx.log("mining", `Switched to next quota ore: ${quotaEntry.oreId} @ ${nextHiddenPoi.poiName} in ${nextHiddenPoi.systemName} (${nextHiddenPoi.jumps} jumps, richness: ${nextHiddenPoi.richness})`);
                    break;
                  }
                }
                
                if (!newTarget) {
                  ctx.log("mining", "No alternative quota ores with high richness — waiting for next cycle");
                  stopReason = "no high-richness hidden POIs available";
                  break;
                }
              }
            }
          } else if (isDeepCoreMiner && (!targetResource || !isDeepCoreOrRadioactiveTarget)) {
            // Deep core miner without a specific target - search for any deep core ore
            // CRITICAL FIX: Use quota priority when searching for targets
            ctx.log("mining", "Deep core miner — searching for deep core ore target after depletion...");

            // Get deep core quotas and sort by priority
            const deepCoreQuotaEntries = Object.entries(quotas).filter(([oreId]) => isDeepCoreOre(oreId));
            let oresToSearch: string[];

            if (deepCoreQuotaEntries.length > 0) {
              await bot.refreshFactionStorage();
              const sortedEntries = deepCoreQuotaEntries
                .map(([oreId, target]) => {
                  const current = bot.factionStorage.find(i => i.itemId === oreId)?.quantity || 0;
                  return { oreId, deficit: target - current };
                })
                .sort((a, b) => {
                  const aHasDeficit = a.deficit > 0;
                  const bHasDeficit = b.deficit > 0;
                  if (aHasDeficit && !bHasDeficit) return -1;
                  if (!aHasDeficit && bHasDeficit) return 1;
                  if (aHasDeficit && bHasDeficit) return b.deficit - a.deficit;
                  return a.deficit - b.deficit;
                });
              oresToSearch = sortedEntries.map(e => e.oreId);
              ctx.log("mining", `Deep core search in quota priority order: ${oresToSearch.join(", ")}`);
            } else {
              oresToSearch = Array.from(DEEP_CORE_ORES);
            }

            // Search for any available deep core ore with hidden POIs
            for (const deepCoreOre of oresToSearch) {
const hiddenPoiResult = findBestHiddenPoiForOre(
                  deepCoreOre,
                  bot.system,
                  bot.poi || "",
                  maxJumps,
                  settings.ignoreDepletion,
                  depletionTimeoutMs,
                  50,
                  blacklist, allowFrontier, false, allowFactionGateFrontier, useDeepCore);

              if (hiddenPoiResult) {
                newTarget = deepCoreOre;
                newPoiId = hiddenPoiResult.poiId;
                newPoiName = hiddenPoiResult.poiName;
                newSystemId = hiddenPoiResult.systemId;
                ctx.log("mining", `Found deep core target: ${deepCoreOre} @ ${hiddenPoiResult.poiName} in ${hiddenPoiResult.systemName} (${hiddenPoiResult.jumps} jumps, richness: ${hiddenPoiResult.richness})`);
                break;
              }
            }

            if (!newTarget) {
              ctx.log("mining", "No high-richness hidden POIs available — checking for any hidden POI...");
              // Fallback to any hidden POI regardless of richness
              for (const deepCoreOre of oresToSearch) {
                const anyPoiResult = findBestHiddenPoiForOre(
                  deepCoreOre,
                  bot.system,
                  bot.poi || "",
                  maxJumps,
                  settings.ignoreDepletion,
                  depletionTimeoutMs,
                  0,
                  blacklist, allowFrontier, false, allowFactionGateFrontier, useDeepCore);

                if (anyPoiResult) {
                  newTarget = deepCoreOre;
                  newPoiId = anyPoiResult.poiId;
                  newPoiName = anyPoiResult.poiName;
                  newSystemId = anyPoiResult.systemId;
                  ctx.log("mining", `Found low richness deep core target: ${deepCoreOre} @ ${anyPoiResult.poiName} (${anyPoiResult.jumps} jumps, richness: ${anyPoiResult.richness})`);
                  break;
                }
              }
              
              if (!newTarget) {
                ctx.log("mining", "No deep core ores available — waiting for next cycle to retry");
                stopReason = "no deep core ores available";
                break;
              }
            }
          } else if (isRadioactiveMiner && (!targetResource || !isRadioactiveOre(targetResource))) {
            ctx.log("mining", "Radioactive miner — searching for radioactive ore target after depletion...");
            
            const radioactiveQuotaEntries = Object.entries(quotas).filter(([oreId]) => isRadioactiveOre(oreId));
            let oresToSearch: string[];

            if (radioactiveQuotaEntries.length > 0) {
              await bot.refreshFactionStorage();
              const sortedEntries = radioactiveQuotaEntries
                .map(([oreId, target]) => {
                  const current = bot.factionStorage.find(i => i.itemId === oreId)?.quantity || 0;
                  return { oreId, deficit: target - current };
                })
                .sort((a, b) => {
                  const aHasDeficit = a.deficit > 0;
                  const bHasDeficit = b.deficit > 0;
                  if (aHasDeficit && !bHasDeficit) return -1;
                  if (!aHasDeficit && bHasDeficit) return 1;
                  if (aHasDeficit && bHasDeficit) return b.deficit - a.deficit;
                  return a.deficit - b.deficit;
                });
              oresToSearch = sortedEntries.map(e => e.oreId);
              ctx.log("mining", `Radioactive search in quota priority order: ${oresToSearch.join(", ")}`);
            } else {
              oresToSearch = Array.from(RADIOACTIVE_ORES);
            }

            // Only deep-core-capable miners may search for polonium.
            if (!canMineDeepCoreRadioactive) {
              oresToSearch = oresToSearch.filter(ore => !isDeepCoreRadioactiveOre(ore));
            }

            for (const radioactiveOre of oresToSearch) {
              const hiddenPoiResult = findBestHiddenPoiForOre(
                radioactiveOre,
                bot.system,
                bot.poi || "",
                maxJumps,
                settings.ignoreDepletion,
                depletionTimeoutMs,
                0, // radioactive ores are viable at any richness
                blacklist,
                true, // never target Frontier systems
                allowFrontier,
                useDeepCore
              );

              if (hiddenPoiResult) {
                newTarget = radioactiveOre;
                newPoiId = hiddenPoiResult.poiId;
                newPoiName = hiddenPoiResult.poiName;
                newSystemId = hiddenPoiResult.systemId;
                ctx.log("mining", `Found radioactive target: ${radioactiveOre} @ ${hiddenPoiResult.poiName} in ${hiddenPoiResult.systemName} (${hiddenPoiResult.jumps} jumps, richness: ${hiddenPoiResult.richness})`);
                break;
              }
            }

            if (!newTarget) {
              ctx.log("mining", "No radioactive ores available anywhere in map");
              stopReason = "no radioactive ores available";
                await reportNoViableTargetsAndDeepSleep(
                  ctx, settings, miningType, totalMiningPower, blacklist,
                  canMineHiddenRadioactive, canMineHiddenIce, bot.username, oresToSearch,
                  hasModulatedLaser,
                  undefined, undefined, undefined, false,
                  deepCoreCap.canMineHidden, deepCoreCap.canMineVisibleDeepCore
                );
            }
          } else if (searchTarget) {
            ctx.log("mining", `Checking for configured global target ${resourceLabel}: ${searchTarget}...`);
            const globalTargetLocs = mapStore.findOreLocations(searchTarget, blacklist, blacklist.length > 0, useDeepCore).filter(loc => {
              const sys = mapStore.getSystem(loc.systemId);
              const poi = sys?.pois.find(p => p.id === loc.poiId);
              if (miningType === "ore") return isOreBeltPoi(poi?.type || "");
              if (miningType === "radioactive") {
                if (isForbiddenRadioactiveSystem(loc.systemId, allowFrontier, allowFactionGateFrontier)) return false;
                const isOreBelt = isOreBeltPoi(poi?.type || "") ||
                                  (loc.poiName && (loc.poiName.toLowerCase().includes('belt') || 
                                                   loc.poiName.toLowerCase().includes('mineral field') ||
                                                   loc.poiName.toLowerCase().includes('asteroid')));
                return canMineBasicRadioactive && (
                  isOreBelt ||
                  (!poi?.hidden && canMineDeepCoreRadioactive) ||
                  (poi?.hidden && canMineHiddenRadioactive)
                );
              }
              if (miningType === "gas") return isGasCloudPoi(poi?.type || "");
              if (miningType === "ice") return isIceFieldPoi(poi?.type || "");
              return true;
            }).filter(loc => {
              if (settings.ignoreDepletion) {
                if (loc.remaining !== undefined && loc.remaining <= 0 && loc.maxRemaining !== undefined && loc.maxRemaining > 0) {
                  return false;
                }
                return true;
              }
              const sys = mapStore.getSystem(loc.systemId);
              const poi = sys?.pois.find(p => p.id === loc.poiId);
              const oreEntry = poi?.ores_found.find(o => o.item_id === targetResource);
              if (!oreEntry?.depleted) return true;
              return isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs);
            });

            if (globalTargetLocs.length > 0) {
              const locsWithDist = globalTargetLocs
                .map(loc => {
                  const route = findMiningRoute(bot.system, loc.systemId, blacklist, allowFrontier);
                  return { ...loc, jumps: route ? route.length - 1 : 999 };
                })
                .filter(loc => loc.jumps <= maxJumps)
                .sort((a, b) => {
                  if (a.systemId === bot.system && b.systemId !== bot.system) return -1;
                  if (b.systemId === bot.system && a.systemId !== bot.system) return 1;
                  return a.jumps - b.jumps;
                });

              if (locsWithDist.length > 0) {
                const chosen = locsWithDist[0];
                newTarget = targetResource;
                newPoiId = chosen.poiId;
                newPoiName = chosen.poiName;
                newSystemId = chosen.systemId;
                ctx.log("mining", `Found global target ${resourceLabel}: ${targetResource} @ ${chosen.poiName} (${chosen.jumps} jumps${chosen.systemId !== bot.system ? ` in ${chosen.systemId}` : ''})`);
              }
            }
          }

// If no global target available, try quotas
           if (!newTarget) {
             ctx.log("mining", `Global target not available — checking quotas...`);
             await bot.refreshFactionStorage();
              const newQuotaTarget = pickTargetFromQuotas(quotas, bot.factionStorage, miningType, mapStore, totalMiningPower, getJettisonListForMiningType(settings, miningType), hasModulatedLaser, allowFrontier, allowFactionGateFrontier, useDeepCore);

            if (newQuotaTarget) {
              // Find locations for the new quota target
              const newLocs = mapStore.findOreLocations(newQuotaTarget, blacklist, blacklist.length > 0, useDeepCore).filter(loc => {
                const sys = mapStore.getSystem(loc.systemId);
                const poi = sys?.pois.find(p => p.id === loc.poiId);
                if (miningType === "ore") return isOreBeltPoi(poi?.type || "");
              if (miningType === "radioactive") {
                if (isForbiddenRadioactiveSystem(loc.systemId, allowFrontier, allowFactionGateFrontier)) return false;
                const isOreBelt = isOreBeltPoi(poi?.type || "") ||
                                  (loc.poiName && (loc.poiName.toLowerCase().includes('belt') || 
                                                   loc.poiName.toLowerCase().includes('mineral field') ||
                                                   loc.poiName.toLowerCase().includes('asteroid')));
                return canMineBasicRadioactive && (
                  isOreBelt ||
                  (!poi?.hidden && canMineDeepCoreRadioactive) ||
                  (poi?.hidden && canMineHiddenRadioactive)
                );
              }
                if (miningType === "gas") return isGasCloudPoi(poi?.type || "");
                if (miningType === "ice") return isIceFieldPoi(poi?.type || "");
                return true;
              }).filter(loc => {
                if (settings.ignoreDepletion) {
                  // Even with ignoreDepletion, skip completely exhausted POIs
                  if (loc.remaining !== undefined && loc.remaining <= 0 && loc.maxRemaining !== undefined && loc.maxRemaining > 0) {
                    return false;
                  }
                  return true;
                }
                const sys = mapStore.getSystem(loc.systemId);
                const poi = sys?.pois.find(p => p.id === loc.poiId);
                const oreEntry = poi?.ores_found.find(o => o.item_id === newQuotaTarget);
                if (!oreEntry?.depleted) return true;
                return isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs);
              });

              if (newLocs.length > 0) {
                newTarget = newQuotaTarget;
                // Prefer current system, then closest by jumps (use blacklist)
                const locsWithDist = newLocs
                .map(loc => {
                  const route = findMiningRoute(bot.system, loc.systemId, blacklist, allowFrontier);
                  return { ...loc, jumps: route ? route.length - 1 : 999 };
                })
                .filter(loc => loc.jumps <= maxJumps)
                .sort((a, b) => {
                  if (a.systemId === bot.system && b.systemId !== bot.system) return -1;
                  if (b.systemId === bot.system && a.systemId !== bot.system) return 1;
                  return a.jumps - b.jumps;
                });

              if (locsWithDist.length > 0) {
                const chosen = locsWithDist[0];
                newPoiId = chosen.poiId;
                newPoiName = chosen.poiName;
                newSystemId = chosen.systemId;
                ctx.log("mining", `Quota pick: ${newQuotaTarget} @ ${chosen.poiName} (${chosen.jumps} jumps${chosen.systemId !== bot.system ? ` in ${chosen.systemId}` : ''})`);
              }
              }
            }
          }

              // If still no target found and we're set for "any", find any nearby ore
              // DEEP CORE FIX: Don't fall back to regular ores for deep core miners
              if (!newTarget && !targetResource) {
                // For deep core miners, don't fall back to regular ores
                if (isDeepCoreMiner) {
                  ctx.log("mining", "Deep core miner — no target found anywhere in map");
                  stopReason = "no deep core target available";
                  const candidateOres = Object.keys(quotas).filter((o) => isDeepCoreOre(o));
                  await reportNoViableTargetsAndDeepSleep(
                    ctx, settings, "ore", totalMiningPower, blacklist,
                    canMineHiddenRadioactive, canMineHiddenIce, bot.username,
                    candidateOres.length > 0 ? candidateOres : Object.keys(quotas),
                    hasModulatedLaser,
                    undefined, undefined, undefined, false,
                    deepCoreCap.canMineHidden, deepCoreCap.canMineVisibleDeepCore
                  );
                  break;
                }
            
            // First try current system
const allPois = miningType === "ice" ? pois.filter(p => isIceFieldPoi(p.type)) :
                            miningType === "ore" ? pois.filter(p => isOreBeltPoi(p.type) || p.hidden === true) :
                            miningType === "radioactive" ? pois.filter(p => {
                              const isOreBelt = isOreBeltPoi(p.type) ||
                                (p.name && (p.name.toLowerCase().includes('belt') ||
                                            p.name.toLowerCase().includes('mineral field') ||
                                            p.name.toLowerCase().includes('asteroid')));
                              return canMineBasicRadioactive &&
                                !isForbiddenRadioactiveSystem(bot.system, allowFrontier, allowFactionGateFrontier) && (
                                isOreBelt ||
                                (!p.hidden && canMineDeepCoreRadioactive) ||
                                (p.hidden && canMineHiddenRadioactive)
                              );
                            }) :
                            pois.filter(p => isGasCloudPoi(p.type));

              for (const poi of allPois) {
                const sysData = mapStore.getSystem(bot.system);
                 const storedPoi = sysData?.pois.find(p => p.id === poi.id);
                 if (!storedPoi?.resources) continue;
                 // Deep-core-only POIs: hidden ones need scanner+extractor, visible ones need extractor.
                 if (storedPoi.deep_core_only) {
                   if (storedPoi.hidden === true && !deepCoreCap.canMineHidden) continue;
                   if (storedPoi.hidden !== true && !deepCoreCap.canMineVisibleDeepCore) continue;
                 }
               const availableOres = storedPoi.resources.filter(r => {
                 const oreEntry = storedPoi.ores_found.find(o => o.item_id === r.resource_id);
                 if (miningType === "ice" && !r.resource_id.toLowerCase().includes("ice")) return false;
                 if (miningType === "gas" && !r.resource_id.toLowerCase().includes("gas")) return false;
                 if (miningType === "ore" && (r.resource_id.toLowerCase().includes("gas") || r.resource_id.toLowerCase().includes("ice"))) return false;
                 if (r.remaining <= 0 && r.max_remaining > 0) return false;
         if (oreEntry?.depleted && !isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs)) return false;
         if (r.depleted && !isDepletionExpired(r.depleted_at, depletionTimeoutMs)) return false;
                  if (shouldEnforceStandardMiningLimits(r.resource_id, hasModulatedLaser) && r.supported_power && r.supported_power > 0 && totalMiningPower > r.supported_power * 4) return false;
                 return true;
               });

               if (availableOres.length > 0) {
                 const resource = availableOres[0];
                 newTarget = resource.resource_id;
                 newPoiId = storedPoi.id;
                 newPoiName = storedPoi.name;
                 newSystemId = bot.system;
                 ctx.log("mining", `Found ${newTarget} @ ${storedPoi.name} (no quota, mining any)`);
                 break;
               }
             }

             // If stayOutUntilFull is enabled and cargo is not full, search other systems using resource scan data
            if (!newTarget && settings.stayOutUntilFull) {
              const fillRatio = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
              if (fillRatio < cargoThresholdRatio) {
                ctx.log("mining", "stayOutUntilFull enabled and cargo not full — searching other systems using resource scan data...");
                // Use the new scoring system to find best available location
                const bestLocations = mapStore.findBestMiningLocation(effectiveTarget || (miningType === "ore" ? "iron_ore" : miningType === "gas" ? "argon_gas" : miningType === "radioactive" ? "uranium_ore" : "water_ice"), bot.system, blacklist, undefined, undefined, undefined, useDeepCore);

                for (const loc of bestLocations) {
                  if (loc.systemId === bot.system) continue; // Skip current system
                  if (loc.jumpsAway > maxJumps) continue; // Too far
                  if (loc.poiId === miningPoi?.id) continue; // Skip current POI

                  // Check if this POI has available resources
                  const sys = mapStore.getSystem(loc.systemId);
                  const poi = sys?.pois.find(p => p.id === loc.poiId);
                  if (!poi) continue;

                  // Verify POI type matches - only filter by hidden status, trust map data
                  if (miningType === "ore") {
                    if (poi.hidden) continue; // Hidden POIs need special handling
                  }
                  if (miningType === "radioactive") {
                    if (isForbiddenRadioactiveSystem(loc.systemId, allowFrontier, allowFactionGateFrontier)) continue;
                    if (poi.hidden && !canMineHiddenRadioactive) continue;
                  }
                  if (miningType === "gas") {
                    if (poi.hidden && !canMineHiddenRadioactive) continue;
                  }
                  if (miningType === "ice") {
                    if (poi.hidden && !canMineHiddenIce) continue;
                  }
                  if (miningType === "radioactive" && !(canMineBasicRadioactive &&
                    !isForbiddenRadioactiveSystem(loc.systemId, allowFrontier, allowFactionGateFrontier) && (
                    isOreBeltPoi(poi.type) ||
                    (!poi.hidden && canMineDeepCoreRadioactive) ||
                    (poi.hidden && canMineHiddenRadioactive)
                  ))) continue;
                  if (miningType === "gas" && !isGasCloudPoi(poi.type)) continue;
                  if (miningType === "ice" && !isIceFieldPoi(poi.type)) continue;

// Check if not depleted (or expired)
                   const oreEntry = poi.ores_found.find(o => o.item_id === loc.resourceId || o.item_id === effectiveTarget);
                   const resourceEntry = poi.resources?.find(r => r.resource_id === loc.resourceId || r.resource_id === effectiveTarget);
                   // Check both ores_found and resources for depletion status
                   if (resourceEntry?.depleted) {
                     // Skip completely exhausted POIs regardless of settings
                     if (loc.remaining <= 0 && loc.maxRemaining > 0) continue;
                     if (!isDepletionExpired(resourceEntry.depleted_at, depletionTimeoutMs)) continue;
                   }
                   if (oreEntry?.depleted) {
                     // Skip completely exhausted POIs regardless of settings
                     if (loc.remaining <= 0 && loc.maxRemaining > 0) continue;
                     if (!isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs)) continue;
                   }

                   // Check supported_power for high-power miners
                    if (shouldEnforceStandardMiningLimits(loc.resourceId || effectiveTarget, hasModulatedLaser) && totalMiningPower > 0 && resourceEntry?.supported_power && resourceEntry.supported_power > 0 && totalMiningPower > resourceEntry.supported_power * 4) {
                     continue;
                   }

                  // Found a good target
                  const hiddenTag = loc.isHidden ? " [HIDDEN POI]" : "";
                  const scanInfo = loc.minutesSinceScan === Infinity ? "(never scanned)" : `(${loc.remaining.toLocaleString()}/${loc.maxRemaining.toLocaleString()}, ${loc.depletionPercent.toFixed(1)}% available, richness: ${loc.richness}, score: ${loc.score})`;
                  newTarget = effectiveTarget || oreEntry?.item_id || loc.resourceId;
                  newPoiId = loc.poiId;
                  newPoiName = loc.poiName;
                  newSystemId = loc.systemId;
                  ctx.log("mining", `Found ${newTarget} @ ${loc.poiName} in ${loc.systemName} (${loc.jumpsAway} jumps)${hiddenTag} ${scanInfo} - stayOutUntilFull`);
                  break;
                }
              }
            }
          }

          if (newTarget && newPoiId && newPoiName) {
            // Update target and continue mining
            const oldTarget = effectiveTarget;
            const oldPoi = miningPoi;
            
            // CRITICAL: Update effectiveTarget to the new target
            effectiveTarget = newTarget;

            // Update session if active
            if (recoveredSession) {
              await updateMiningSession(bot.username, {
                targetResourceId: newTarget,
                targetResourceName: newTarget,
                targetPoiId: newPoiId,
                targetPoiName: newPoiName,
              });
            }

            // Travel to new POI (may be in different system)
            if (newSystemId && newSystemId !== bot.system) {
              // Need to jump to new system first
              ctx.log("mining", `Traveling to ${newTarget} in ${newSystemId} (${newPoiName}) - stayOutUntilFull`);
              const travelOpts = {
                ...safetyOpts,
                skipBlacklist: hasCloak && bot.isCloaked && settings.cloakIgnoreBlacklist,
                onJump: async (jumpNumber: number) => {
                  // Check if target POI is still available
                  const sys = mapStore.getSystem(newSystemId);
                  const poi = sys?.pois.find(p => p.id === newPoiId);
                  const oreEntry = poi?.ores_found.find(o => o.item_id === targetResource);
                  if (oreEntry && oreEntry.depleted && !isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs)) {
                    ctx.log("mining", `Target POI ${newPoiName} depleted by another bot during travel (jump ${jumpNumber}) — aborting travel`);
                    return false;
                  }
                  return true;
                }
              };
              const arrived = await travelToSystemSmart(ctx, newSystemId, travelOpts, frontierCfg);
              if (!arrived) {
                ctx.log("error", "Failed to reach new system — returning home");
                stopReason = `${resourceLabel} field depleted (travel failed)`;
                break;
              }
              // Update pois list for new system
              const { pois: newPois } = await getSystemInfo(ctx);
              pois = newPois;
              bot.system = newSystemId;
            }

            if (newPoiId !== bot.poi) {
              ctx.log("mining", `Traveling to new target: ${newTarget} @ ${newPoiName}`);
              const travelResp = await runLibCommand(bot.commands.spacemolt.travel({ id: newPoiId }));

              // Check for battle notifications
              if (travelResp.notifications && Array.isArray(travelResp.notifications)) {
                const battleDetected = await handleBattleNotifications(ctx, travelResp.notifications, battleState);
                if (battleDetected) {
                  ctx.log("error", "Battle detected while traveling to new target - fleeing!");
                  stopReason = "battle detected";
                  break;
                }
              }

              // CRITICAL: Check for battle interrupt error
              if (travelResp.error && (travelResp.error.code === "battle_interrupt" ||
                  travelResp.error.message.toLowerCase().includes("interrupted by battle") ||
                  travelResp.error.message.toLowerCase().includes("interrupted by combat"))) {
                ctx.log("combat", `Travel to new target interrupted by battle! ${travelResp.error.message} - fleeing!`);
                await fleeFromBattle(ctx);
                stopReason = "battle detected";
                break;
              }

              if (travelResp.error && !travelResp.error.message.includes("already")) {
                ctx.log("error", `Travel to new target failed: ${travelResp.error.message}`);
                stopReason = `${resourceLabel} field depleted (travel failed)`;
                break;
              }
              bot.poi = newPoiId;
            }

            miningPoi = { id: newPoiId!, name: newPoiName! };
            ctx.log("mining", `Continuing mining session with new target: ${newTarget}`);
            continue; // Continue the harvest loop with new target
          } else {
            ctx.log("mining", `No alternative ${resourceLabel} found — ending mining cycle`);
            stopReason = `${resourceLabel} field depleted (no alternatives)`;
            break;
          }
        }
        if (msg.includes("cargo") && msg.includes("full")) {
          stopReason = "cargo full"; break;
        }
        if (isDeepCoreAccessError(mineResp.error) && bot.poi) {
          const poiName = miningPoi?.name || bot.poi;
          const marked = mapStore.markPoiDeepCoreOnly(bot.system, bot.poi);
          ctx.log("error", `${poiName} is a deep-core-only POI (requires a deep_core_access extractor) — ${marked ? "recorded in map" : "already recorded"}; non-deep-core miners will skip it`);
          miningPoi = null;
          effectiveTarget = "";
          targetResource = "";
          quotaTargetResource = "";
          stopReason = "deep core only POI";
          if (recoveredSession) {
            await failMiningSession(bot.username, "Deep core only POI");
            recoveredSession = null;
          }
          break;
        }

        if (msg.includes("harvester") || msg.includes("equipment") || msg.includes("mining") || msg.includes("too sparse") || msg.includes("deposit_too_sparse")) {
          ctx.log("warn", `Mining equipment error: ${mineResp.error.message}`);
          
          if (msg.includes("too sparse") || msg.includes("deposit_too_sparse")) {
            ctx.log("error", "Deposit too sparse for current mining array — equipment power exceeds deposit density");
            ctx.log("error", "Cannot refit modules in the field — must return to station to adjust loadout");
            
            stopReason = "deposit too sparse for equipment";
            if (recoveredSession) {
              await failMiningSession(bot.username, "Deposit too sparse for equipment");
              recoveredSession = null;
            }
            break;
          }
          
          let poiHasTargetResource = false;
          let poiResourceTypes: string[] = [];
          
          try {
            const verifyResp = await bot.exec("get_poi", { poi_id: bot.poi });
            if (!verifyResp.error && verifyResp.result) {
              const result = verifyResp.result as Record<string, unknown>;
              const poiData = result?.poi as Record<string, unknown> | undefined;
              const resources = Array.isArray(result.resources)
                ? (result.resources as Array<Record<string, unknown>>)
                : Array.isArray(poiData?.resources)
                ? (poiData.resources as Array<Record<string, unknown>>)
                : [];

              // CRITICAL FIX: Update mapstore with the scan data from get_poi
              const resourceData = (resources as Array<Record<string, unknown>>).map((r) => ({
                resource_id: (r.resource_id as string) || "",
                name: (r.name as string) || (r.resource_id as string) || "",
                richness: (r.richness as number) || 0,
                remaining: (r.remaining as number) ?? (r.quantity as number) ?? 0,
                max_remaining: (r.max_remaining as number) ?? 0,
                depletion_percent: (r.depletion_percent as number) ?? 100,
                supported_power: (r.supported_power as number) ?? 0,
              }));

              if (resourceData.length > 0) {
                mapStore.updatePoiResources(bot.system, bot.poi, resourceData);
                ctx.log("map", `Updated mapstore with equipment error verification scan for ${bot.poi}: ${resourceData.length} resources`);
              }

              for (const res of resources) {
                const resId = (res.resource_id as string) || (res.id as string) || "";
                const remaining = (res.remaining as number) ?? (res.quantity as number) ?? 0;
                if (resId) {
                  poiResourceTypes.push(resId);
                  if (resId === effectiveTarget && remaining > 0) {
                    poiHasTargetResource = true;
                  }
                }
              }
              
              ctx.log("mining", `POI resource check at ${miningPoi?.name || 'unknown'}: ${poiResourceTypes.length > 0 ? poiResourceTypes.join(', ') : 'none detected'}`);
              if (effectiveTarget) {
                ctx.log("mining", `Target resource ${effectiveTarget}: ${poiHasTargetResource ? 'AVAILABLE' : 'NOT FOUND'}`);
              }

              // STRIP MINER FIX: If using strip miner and target ore not available,
              // switch to mining whichever common ore IS available at this POI
              if (usingStripMiner && !poiHasTargetResource && effectiveTarget) {
                const availableCommonOres = poiResourceTypes.filter(oreId => isStripMinerOre(oreId));
                if (availableCommonOres.length > 0) {
                  // Switch target to the first available common ore
                  const newTarget = availableCommonOres[0];
                  ctx.log("mining", `Strip miner: ${effectiveTarget} not available — switching to ${newTarget} (available at current POI)`);
                  effectiveTarget = newTarget;
                  poiHasTargetResource = true; // Now the target is available
                } else {
                  ctx.log("warn", `Strip miner: No common ores available at ${miningPoi?.name || 'current POI'} — cannot mine here`);
                }
              }
            }
          } catch (e) {
            ctx.log("warn", `Failed to verify POI resources: ${e}`);
          }

          // If the target resource is confirmed available, this is likely a transient error
          // Retry instead of exiting the routine
          if (poiHasTargetResource) {
            ctx.log("warn", `Equipment error but target resource is available — likely transient error, will retry`);
            await ctx.sleep(5000);
            continue; // Retry mining
          }
          
          // Resource not available - check if POI type mismatch
          const hasGasResources = poiResourceTypes.some(r => r.includes('gas') || getMiningTypeForResource(r) === 'gas');
          const hasIceResources = poiResourceTypes.some(r => r.includes('ice') || getMiningTypeForResource(r) === 'ice');
          const hasOreResources = poiResourceTypes.some(r => !r.includes('gas') && !r.includes('ice') && getMiningTypeForResource(r) === 'ore');
          
          // Determine actual POI type from resources
          let actualPoiType: "ore" | "gas" | "ice" | "unknown" = "unknown";
          if (hasGasResources && !hasOreResources && !hasIceResources) actualPoiType = "gas";
          else if (hasIceResources && !hasOreResources && !hasGasResources) actualPoiType = "ice";
          else if (hasOreResources || (hasGasResources && hasIceResources)) actualPoiType = "ore"; // Mixed = likely ore belt
          
          // Check if there's a type mismatch
          if (actualPoiType !== "unknown" && actualPoiType !== miningType && !(miningType === "radioactive" && actualPoiType === "ore")) {
            ctx.log("error", `POI type mismatch: mining ${miningType} but POI has ${actualPoiType} resources — searching for correct POI type`);
            // Mark current POI as wrong type and search for alternative
            miningPoi = null;
            
            // Search for correct POI type in current system
            const altPoi = pois.find(p => {
              if (miningType === "ore") return isOreBeltPoi(p.type);
                if (miningType === "radioactive") {
                  const isOreBelt = isOreBeltPoi(p.type) ||
                                    (p.name && (p.name.toLowerCase().includes('belt') || 
                                                p.name.toLowerCase().includes('mineral field') ||
                                                p.name.toLowerCase().includes('asteroid')));
                  return canMineBasicRadioactive && (
                    isOreBelt ||
                    (!p.hidden && canMineDeepCoreRadioactive) ||
                    (p.hidden && canMineHiddenRadioactive)
                  );
                }
              if (miningType === "gas") return isGasCloudPoi(p.type);
              if (miningType === "ice") return isIceFieldPoi(p.type);
              return false;
            });
            
            if (altPoi) {
              ctx.log("mining", `Found correct POI type: ${altPoi.name}`);
              const travelResp = await runLibCommand(bot.commands.spacemolt.travel({ id: altPoi.id }));
              
              // Check for battle notifications
              if (travelResp.notifications && Array.isArray(travelResp.notifications)) {
                const battleDetected = await handleBattleNotifications(ctx, travelResp.notifications, battleState);
                if (battleDetected) {
                  ctx.log("error", "Battle detected while traveling to alternative POI - fleeing!");
                  stopReason = "battle detected";
                  break;
                }
              }

              // CRITICAL: Check for battle interrupt error
              if (travelResp.error && (travelResp.error.code === "battle_interrupt" ||
                  travelResp.error.message.toLowerCase().includes("interrupted by battle") ||
                  travelResp.error.message.toLowerCase().includes("interrupted by combat"))) {
                ctx.log("combat", `Travel to alternative POI interrupted by battle! ${travelResp.error.message} - fleeing!`);
                await fleeFromBattle(ctx);
                stopReason = "battle detected";
                break;
              }

              if (!travelResp.error || travelResp.error.message.includes("already")) {
                bot.poi = altPoi.id;
                miningPoi = { id: altPoi.id, name: altPoi.name };
                continue; // Continue mining at correct POI
              }
            }
            
             // No alternative found - clear target and return to station to pick a new one
             ctx.log("error", `No correct POI type found — clearing target and returning to station`);
             effectiveTarget = "";
             targetResource = "";
             stopReason = "POI type mismatch (no alternatives)";
             break;
          }
          
          // GENUINE EQUIPMENT ERROR: No resources at all or truly missing equipment
          // Only exit after multiple retries to handle transient issues
          miningErrorCount = (miningErrorCount || 0) + 1;
          if (miningErrorCount >= 3) {
            ctx.log("error", `Missing ${resourceLabel} harvesting module after ${miningErrorCount} retries: ${mineResp.error.message}`);
            ctx.log("error", `Genuine equipment issue detected — returning to station`);
            stopReason = "missing harvesting module";
            break;
          }
          
          ctx.log("warn", `Equipment error (${miningErrorCount}/3) — retrying in 10s...`);
          await ctx.sleep(10000);
          continue; // Retry mining
        }
        ctx.log("error", `Harvest error: ${mineResp.error.message}`);
        break;
      }

      // Successful mining - reset error counter
      miningErrorCount = 0;
      harvestCycles++;

      let { oreId, oreName } = parseOreFromMineResult(mineResp.result);

      // Self-diagnosing guard: if we still can't identify the mined resource
      // despite a successful mine, dump the raw result so the shape mismatch
      // is visible instead of silently logging "unknown".
      // Also compute the cargo delta every time — it both identifies the ore
      // AND yields the true mined quantity for harvest responses (ice/gas),
      // which return a full game-state delta with no explicit `quantity` field.
      const cargoDelta = parseOreFromCargoDelta(mineResp.result, bot.inventory, targetResource || resourceLabel);
      if (!oreId && mineResp.result && typeof mineResp.result === "object") {
        const raw = mineResp.result as Record<string, unknown>;
        const keys = Object.keys(raw);
        const nested = raw.details && typeof raw.details === "object"
          ? Object.keys(raw.details as Record<string, unknown>)
          : null;
        ctx.log("debug", `parseOreFromMineResult found no ore: topKeys=${keys.join(",")}${nested ? ` detailsKeys=${nested.join(",")}` : ""}`);

        // FALLBACK: the mine response can be a full game-state delta
        // (top-level ship,cargo,queue,skills) with no details/item block.
        // Identify the mined ore by diffing the post-mine cargo against the
        // known pre-mine inventory. Falls back to the quota target resource.
        if (cargoDelta.oreId) {
          ctx.log("debug", `parseOreFromCargoDelta recovered ore: ${cargoDelta.oreId}`);
          oreId = cargoDelta.oreId;
          oreName = cargoDelta.oreName || cargoDelta.oreId;
        }
      }

      // MINING RESULT SUMMARY: Log exactly what was mined for visibility
      // The mine response may be nested under 'details' field per OpenAPI spec
      if (mineResp.result && typeof mineResp.result === "object") {
        const result = mineResp.result as Record<string, unknown>;
        const responseData = (result.details as Record<string, unknown>) || result;
        // Prefer the explicit quantity from the response. Harvest responses
        // (ice/gas) are a full game-state delta with no quantity field, so fall
        // back to the cargo-delta amount (the real mined count). Default to 1.
        const explicitQty = (responseData.quantity as number) ?? (responseData.amount as number);
        const quantity = (explicitQty != null && explicitQty > 0)
          ? explicitQty
          : (cargoDelta.oreId && cargoDelta.quantity > 0 ? cargoDelta.quantity : 1);
        const richness = (responseData.richness as number) ?? 0;
        const resourceType = (responseData.resource_type as string) ?? (responseData.type as string) ?? "";
        const poiName = (typeof responseData.poi_name === "string" ? responseData.poi_name : undefined) ?? (typeof responseData.location === "string" ? responseData.location : undefined) ?? miningPoi?.name ?? "";
        
        // Build a detailed summary of what was mined
        const summaryParts = [`Mined ${quantity}x ${oreName || "unknown"}`];
        if (poiName) summaryParts.push(`@ ${poiName}`);
        if (richness > 0) summaryParts.push(`[richness: ${richness}]`);
        if (resourceType) summaryParts.push(`[type: ${resourceType}]`);
        if (oreId && oreId !== oreName) summaryParts.push(`[id: ${oreId}]`);
        
        const dcTag = isDeepCoreMining ? " [DEEP CORE]" : "";
        ctx.log("mining", `${summaryParts.join(" ")}${dcTag}`);
        
        // SKILL XP DISPLAY: Show skill gains from the mine response
        const xpGained = responseData.xp_gained as Record<string, number> | undefined;
        if (xpGained && Object.keys(xpGained).length > 0) {
          const xpParts = Object.entries(xpGained)
            .map(([skill, amount]) => `${skill}: +${amount}`)
            .join(", ");
          ctx.log("mining", `Skill XP gained: ${xpParts}`);
        }
      } else if (oreId) {
        // Fallback if result structure is unexpected
        const dcTag = isDeepCoreMining ? " [deep core]" : "";
        ctx.log("mining", `Mined ${oreName}${dcTag}`);
      }
      
      if (oreId && bot.poi) {
        mapStore.recordMiningYield(bot.system, bot.poi, { item_id: oreId, name: oreName });
        resourcesMinedMap.set(oreName, (resourcesMinedMap.get(oreName) || 0) + 1);
        bot.stats.totalMined++;

        // JETTISON: If the mined ore is in the jettison list, dump it immediately
        if (activeJettisonList.includes(oreId)) {
          try {
            await bot.commands.spacemolt.jettison({ id: oreId, quantity: 9999 });
            const dcTag = isDeepCoreMining ? " [deep core]" : (isGasMining ? " [gas]" : "");
            ctx.log("mining", `Jettisoned ${oreName} (low-value item configured for jettison${dcTag})`);
            await bot.refreshCargo();
          } catch { /* jettison failed */ }
        }

        // JETTISON: Also clear any other jettison-listed items that may have accumulated in cargo
        for (const jettisonItemId of activeJettisonList) {
          if (jettisonItemId === oreId) continue; // Already jettisoned above
          const cargoItem = bot.inventory.find(i => i.itemId === jettisonItemId);
          if (cargoItem && cargoItem.quantity > 0) {
            try {
              await bot.commands.spacemolt.jettison({ id: jettisonItemId, quantity: cargoItem.quantity });
              const jettisonName = cargoItem.name || jettisonItemId;
              const dcTag = isDeepCoreMining ? " [deep core]" : (isGasMining ? " [gas]" : "");
              ctx.log("mining", `Jettisoned ${cargoItem.quantity}x ${jettisonName} (configured for jettison${dcTag})`);
              await bot.refreshCargo();
            } catch { /* jettison failed */ }
          }
        }

        // Update session with mined resources
        if (recoveredSession) {
          const currentMined = recoveredSession.resourcesMined[oreName] || 0;
          await updateMiningSession(bot.username, {
            resourcesMined: { ...recoveredSession.resourcesMined, [oreName]: currentMined + 1 },
            cyclesMined: recoveredSession.cyclesMined + 1,
          });
        }

        // MAP UPDATE: Record successful mining at this POI
        // This helps validate that the POI still has this resource available
        const sysData = mapStore.getSystem(bot.system);
        const storedPoi = sysData?.pois.find(p => p.id === bot.poi);
        if (storedPoi) {
          const oreEntry = storedPoi.ores_found.find(o => o.item_id === oreId);
          if (oreEntry) {
            // Update last_seen and increment times_seen
            oreEntry.last_seen = new Date().toISOString();
            oreEntry.times_seen = (oreEntry.times_seen || 0) + 1;
            // Clear depleted flag if it was marked depleted
            if (oreEntry.depleted) {
              oreEntry.depleted = false;
              oreEntry.depleted_at = undefined;
              ctx.log("map", `Cleared depletion flag for ${oreId} at ${bot.poi} (successful mining)`);
            }
          }
        }
      }

      await bot.refreshCargo();
      const fillRatio = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
      if (fillRatio >= cargoThresholdRatio) {
        stopReason = `cargo at ${Math.round(fillRatio * 100)}%`; break;
      }

      yield "harvesting";
    }

    // Harvest summary
    if (harvestCycles > 0) {
      const resourceList = [...resourcesMinedMap.entries()].map(([name, qty]) => `${qty}x ${name}`).join(", ");
      ctx.log("mining", `Harvested ${harvestCycles} cycles (${resourceList})${stopReason ? ` — ${stopReason}` : ""}`);
    } else if (stopReason) {
      ctx.log("mining", `Stopped before harvesting — ${stopReason}`);
    }

    if (bot.state !== "running") break;

    // ── Return to home system if we traveled away ──
    // When stayOutUntilFull is enabled, only return home if cargo is full OR
    // if we stopped mining due to depletion (no alternative POI found)
    const fillRatio = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
    const isDepleted = stopReason && stopReason.includes("depleted");
    const isFuelLowStop = stopReason && stopReason.includes("fuel low");
    // A hull-critical stop means the hazard is killing the ship — always leave
    // for home to repair, regardless of stayOutUntilFull / cargo fill.
    const isHullCriticalStop = stopReason && stopReason.includes("hull critical");

    // When stopping due to fuel low mid-mining:
    // - Don't deposit cargo at the refuel station
    // - Refuel and continue mining instead of returning home
    // This prevents depositing at random stations during refuel detours
    const isCargoFull = fillRatio >= cargoThresholdRatio;
    const shouldStayOutDueToFuel = isFuelLowStop && !isCargoFull;

    const shouldReturnHome = isHullCriticalStop
      ? (!!homeSystem && bot.system !== homeSystem)
      : settings.noMidMiningRetarget
      ? (bot.system !== homeSystem && homeSystem)
      : (settings.stayOutUntilFull
        ? ((fillRatio >= cargoThresholdRatio || isDepleted) && bot.system !== homeSystem && homeSystem)
        : (bot.system !== homeSystem && homeSystem));

    if (shouldStayOutDueToFuel) {
      // CRITICAL FIX: Fuel low stop with stayOutUntilFull enabled - refuel and continue mining
      // DO NOT deposit cargo at random station, DO NOT return home yet
      ctx.log("mining", `Fuel low but cargo not full (${(fillRatio * 100).toFixed(0)}%) — refueling and continuing mining`);
      
      // Refuel at local/current station - do NOT deposit cargo here
      const { pois: currentPois } = await getSystemInfo(ctx);
      const currentStation = findStation(currentPois);
      if (currentStation) {
        // Dock and refuel but do NOT unload cargo
        let docked = false;
        try {
          await bot.commands.spacemolt.dock();
          docked = true;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          if (msg.includes("already")) docked = true;
          else ctx.log("error", `Dock failed: ${e}`);
        }
        if (docked) {
          bot.docked = true;
          ctx.log("system", `Refueling at ${currentStation.name} (cargo: ${bot.cargo}/${bot.cargoMax}, will deposit at home)`);
          try {
            await bot.commands.spacemolt.refuel();
            ctx.log("system", "Refueled — continuing mining (cargo kept onboard)");
          } catch (e) {
            ctx.log("error", `Refuel failed: ${e}`);
          }
        }
      } else {
        // No station in current system - use ensureFueled to get fuel
        await ensureFueled(ctx, safetyOpts.fuelThresholdPct);
      }
      
      // Continue the mining cycle instead of returning home to deposit
      // Reset stopReason so the outer loop continues
      stopReason = "";
      continue;
    } else if (shouldReturnHome) {
      yield "return_home";
      yield "pre_return_fuel";
      // Update session state
      if (recoveredSession) {
        await updateMiningSession(bot.username, { state: "returning_home" });
      }
      const returnFueled = await ensureFueled(ctx, safetyOpts.fuelThresholdPct);
      if (!returnFueled && stationPoi) {
        await refuelAtStation(ctx, stationPoi, safetyOpts.fuelThresholdPct);
      }

      const arrived = await travelToSystemSmart(ctx, homeSystem, safetyOpts, frontierCfg);
      if (!arrived) {
        ctx.log("error", "Failed to return to home system — keeping cargo, will retry next cycle");
        // CRITICAL FIX: Do NOT fall back to nearest station when returning home
        // This prevents depositing cargo at random stations
        await ensureUndocked(ctx);
        stopReason = "";
        continue;
      }

      const { pois: homePois } = await getSystemInfo(ctx);
      const want = settings.homeStation ? settings.homeStation.toLowerCase() : "";
      const picked = want
        ? homePois.find((p) => isStationPoi(p) && p.id.toLowerCase() === want)
          ?? homePois.find((p) => isStationPoi(p) && (p.name || "").toLowerCase() === want)
          ?? findStation(homePois)
        : findStation(homePois);
      stationPoi = picked ? { id: picked.id, name: picked.name } : null;
      if (!stationPoi) {
        ctx.log("error", "No station found in home system — keeping cargo, will retry next cycle");
        await ensureUndocked(ctx);
        stopReason = "";
        continue;
      }
    }

    // ── Ensure we have a valid station to dock at ──
    if (!stationPoi || bot.system === homeSystem) {
      const { pois: currentPois } = await getSystemInfo(ctx);
      const want = settings.homeStation ? settings.homeStation.toLowerCase() : "";
      const homePoi = want
        ? currentPois.find((p) => isStationPoi(p) && p.id.toLowerCase() === want)
          ?? currentPois.find((p) => isStationPoi(p) && (p.name || "").toLowerCase() === want)
        : null;
      const station = homePoi ?? findStation(currentPois);
      if (station) {
        stationPoi = { id: station.id, name: station.name };
      }
    }

    // ── Travel to station ──
    yield "travel_to_station";
    if (stationPoi) {
      const travelStationResp = await runLibCommand(bot.commands.spacemolt.travel({ id: stationPoi.id }));
      
      // Check for battle notifications
      if (travelStationResp.notifications && Array.isArray(travelStationResp.notifications)) {
        const battleDetected = await handleBattleNotifications(ctx, travelStationResp.notifications, battleState);
        if (battleDetected) {
          ctx.log("error", "Battle detected while traveling to station - fleeing!");
          // Don't dock - handle battle first
          stationPoi = null;
        }
      }

      // CRITICAL: Check for battle interrupt error
      if (travelStationResp.error && (travelStationResp.error.code === "battle_interrupt" ||
          travelStationResp.error.message.toLowerCase().includes("interrupted by battle") ||
          travelStationResp.error.message.toLowerCase().includes("interrupted by combat"))) {
        ctx.log("combat", `Travel to station interrupted by battle! ${travelStationResp.error.message} - fleeing!`);
        await fleeFromBattle(ctx);
        // Don't dock - handle battle first
        stationPoi = null;
      } else if (travelStationResp.error && !travelStationResp.error.message.includes("already")) {
        ctx.log("error", `Travel to station failed: ${travelStationResp.error.message}`);
        stationPoi = null;
      }
    }

    // ── CRITICAL: Only deposit at HOME system ──
    // If we're not at home system, either navigate home first or skip deposit entirely
    // This prevents depositing at random stations during refuel detours
    const isAtHome = !homeSystem || bot.system === homeSystem;
    
    if (!isAtHome) {
      ctx.log("mining", `Not at home system (${bot.system}) — will navigate home before depositing cargo`);
      const arrived = await travelToSystemSmart(ctx, homeSystem, safetyOpts, frontierCfg);
      if (!arrived) {
        ctx.log("error", "Failed to reach home system — keeping cargo, will retry next cycle");
        // Don't deposit - keep cargo and restart mining loop
        await ensureUndocked(ctx);
        stopReason = "";
        continue;
      }
      // Refresh station info after arriving home
      const { pois: homePois } = await getSystemInfo(ctx);
      const want = settings.homeStation ? settings.homeStation.toLowerCase() : "";
      const picked = want
        ? homePois.find((p) => isStationPoi(p) && p.id.toLowerCase() === want)
          ?? homePois.find((p) => isStationPoi(p) && (p.name || "").toLowerCase() === want)
          ?? findStation(homePois)
        : findStation(homePois);
      stationPoi = picked ? { id: picked.id, name: picked.name } : null;
    }

    // ── Dock ──
    // A stop may have landed while we were returning home / traveling to the
    // station. Bail before attempting to dock and deposit: docking a bot that
    // is no longer running only produces spurious `not_docked` errors.
    if (bot.state !== "running") break;
    yield "dock";

    // Signal escorts that we're docking (they should stay on patrol)
    const minerDockSettings = await getMinerSettings(bot.username);
    await signalEscort(ctx, "dock", undefined, "chat");

    // Signal flock that we're docking
    if (settings.flockEnabled && settings.flockName) {
      ctx.log("flock", "Signaling flock: miner docking...");
      flockPhase = "docked";
      await updateFlockPhase(settings.flockName, "docked", isFlockLeader);
    }

    let dockFailed = false;
    try {
      await bot.commands.spacemolt.dock();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!msg.includes("already")) {
        ctx.log("error", `Dock failed: ${e}`);
        dockFailed = true;
      }
    }
    if (dockFailed) {
      const dockOpts: Parameters<typeof ensureDocked>[3] = {};
      if (stationPoi) {
        dockOpts.targetStationId = stationPoi.id;
        dockOpts.strictTarget = true;
      }
      const docked = await ensureDocked(ctx, true, 0, dockOpts);
      if (!docked) {
        ctx.log("error", "Failed to find station — waiting before retry");
        await ctx.sleep(5000);
        continue;
      }
    } else {
      bot.docked = true;
    }

    // ── Ensure weapons are loaded with ammo after docking ──
    // Miner ships may have weapons that need ammo loaded before combat
    // When docked at home system, also withdraw ammo from faction storage
    const weapons = await getWeaponModules(ctx);
    if (weapons.length > 0) {
      ctx.log("mining", `Docked: checking ammo for ${weapons.length} weapon(s)`);
      
      // If at home system and docked, resupply from faction storage first
      if (bot.system === homeSystem && bot.docked) {
        await ensureMinerResupply(ctx);
      }
      
      const hasAmmo = await ensureAmmoLoaded(ctx, 5, 3, 1, 25);
      if (!hasAmmo) {
        ctx.log("warn", "Docked: low on weapon ammo — will resupply if at home station");
      }
    }

    // ── Collect storage + unload cargo ──
    await collectFromStorage(ctx);
    const creditsBefore = bot.credits;

    yield "unload_cargo";
    const cargoResp = await bot.commands.spacemolt.get_cargo();
    const result = (cargoResp.structuredContent ?? {}) as Record<string, unknown>;
    const cargoItems = (
      Array.isArray(result) ? result :
      Array.isArray(result.items) ? result.items :
      Array.isArray(result.cargo) ? result.cargo : []
    ) as Array<Record<string, unknown>>;

      const modeLabel: Record<string, string> = {
        storage: "station storage", faction: "faction storage", sell: "market",
      };
      const intendedLabel = settings.depositBot
        ? `${settings.depositBot}'s storage`
        : (modeLabel[settings.depositMode] || "storage");

      const unloadedItems: string[] = [];
      let hadFallback = false;
      for (const item of cargoItems) {
        const itemId = (item.item_id as string) || "";
        const quantity = (item.quantity as number) || 0;
        if (!itemId || quantity <= 0) continue;
        const displayName = (item.name as string) || itemId;

        if (settings.depositMode === "sell") {
          try {
            await bot.commands.spacemolt.sell({ id: itemId, quantity });
          } catch (err) {
            ctx.log("warn", `Market sell failed for ${displayName} — falling back to personal storage`);
            try {
              await bot.commands.spacemolt_storage.deposit({ item_id: itemId, quantity });
              hadFallback = true;
            } catch (fallbackErr) {
              ctx.log("warn", `Personal storage fallback also failed for ${displayName}: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)} — keeping cargo aboard`);
            }
          }
        } else if (settings.depositMode === "faction") {
          try {
            await bot.commands.spacemolt_storage.deposit({ item_id: itemId, quantity, target: "faction" });
          } catch (err) {
            ctx.log("warn", `Faction deposit failed for ${displayName}: ${err instanceof Error ? err.message : String(err)} — falling back to personal storage`);
            try {
              await bot.commands.spacemolt_storage.deposit({ item_id: itemId, quantity });
              hadFallback = true;
            } catch (fallbackErr) {
              // Not actually docked (e.g. a stop landed mid-dock) — never throw a
              // deposit failure during shutdown; keep the cargo and retry next cycle.
              ctx.log("warn", `Personal storage fallback also failed for ${displayName}: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)} — keeping cargo aboard`);
            }
          }
        } else if (settings.depositBot) {
          try {
            await bot.commands.spacemolt_storage.withdraw({ item_id: itemId, quantity, target: settings.depositBot });
          } catch (err) {
            ctx.log("warn", `Gift to ${settings.depositBot} failed for ${displayName}: ${err instanceof Error ? err.message : String(err)} — falling back to personal storage`);
            try {
              await bot.commands.spacemolt_storage.deposit({ item_id: itemId, quantity });
              hadFallback = true;
            } catch (fallbackErr) {
              ctx.log("warn", `Personal storage fallback also failed for ${displayName}: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)} — keeping cargo aboard`);
            }
          }
        } else {
          try {
            await bot.commands.spacemolt_storage.deposit({ item_id: itemId, quantity });
          } catch (err) {
            ctx.log("warn", `Deposit failed for ${displayName}: ${err instanceof Error ? err.message : String(err)} — keeping cargo aboard`);
          }
        }
        unloadedItems.push(`${quantity}x ${displayName}`);
        yield "unloading";
      }

      if (unloadedItems.length > 0) {
        const actualLabel = hadFallback ? "personal storage (fallback)" : intendedLabel;
        ctx.log("trade", `Unloaded ${unloadedItems.join(", ")} → ${actualLabel}`);
      }

      // Update session state after depositing
      if (recoveredSession) {
        await updateMiningSession(bot.username, { state: "depositing" });
      }

    // Top up fuel cells from faction storage before departing.
    // Faction storage is universal, so this runs whenever we're docked (not just at home).
    await ensureFuelCellsStocked(ctx);

    await bot.refreshLocation();
    await bot.refreshStorage();

    const earnings = bot.credits - creditsBefore;
    await factionDonateProfit(ctx, earnings);

    // Complete mining session after successful deposit
    if (recoveredSession) {
      // Unregister from coordination before completing session
      if (settings.enableCoordination) {
        unregisterCoordinationTarget(bot.username, recoveredSession.targetSystemId, recoveredSession.targetPoiId);
      }
      await completeMiningSession(bot.username);
      ctx.log("mining", `Mining session completed: ${recoveredSession.cyclesMined} cycles, ${Object.entries(recoveredSession.resourcesMined).map(([k, v]) => `${v}x ${k}`).join(", ")}`);
      recoveredSession = null;
    }

    // Flock: unregister member after cycle completes (optional - can stay in flock across cycles)
    // Uncomment if you want bots to leave flock after each cycle:
    // if (settings.flockEnabled && settings.flockName) {
    //   await unregisterFlockMember(settings.flockName, bot.username);
    //   ctx.log("flock", "Left flock after cycle completion");
    // }

    // ── Mission handling: complete and accept missions ──
    if (settings0.enableMissions) {
      yield "complete_missions";
      await completeActiveMissions(ctx);

      yield "accept_missions";
      await checkAndAcceptMinerMissions(ctx);
    }

    // ── Refuel + Repair ──
    yield "refuel";
    await tryRefuel(ctx);
    yield "repair";
    await repairShip(ctx);

    yield "check_skills";
    await bot.checkSkills();

    await bot.refreshLocation();
    const endFuel = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
    ctx.log("info", `Cycle done — ${bot.credits} credits, ${endFuel}% fuel, ${bot.cargo}/${bot.cargoMax} cargo`);
  }

  // Unregister chat handler
  chatChannel.offMessage(bot.username, chatHandler);
};
