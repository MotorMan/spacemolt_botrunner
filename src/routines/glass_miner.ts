import type { Routine, RoutineContext, Bot } from "../bot.js";
import type { BotChatMessage } from "../bot_chat_channel.js";
import { extractLibResult } from "../commandBridge.js";
import { mapStore, isDepletionExpired } from "../mapstore.js";
import { getBotChatChannel } from "../botmanager.js";
import { getEffectiveSystemBlacklist } from "../web/server.js";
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
  findStation,
  isStationPoi,
  parseOreFromMineResult,
  parseOreFromCargoDelta,
  collectFromStorage,
  depositNonFuelCargo,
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
  topUpShields,
  useRepairKits,
  checkAndFleeFromBattle,
  getBattleStatus as getBattleStatusCommon,
  fleeFromBattle,
  checkHullAndRepair,
} from "./common.js";
import {
  calculateBearingToTarget,
  executePathfinderJumpToBearing,
} from "./pathfinder.js";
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
  type MiningType,
} from "./minerActivity.js";
import {
  type BattleState,
  handleBattleNotifications,
  getBattleStatus,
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
  analyzeExistingBattle,
  fightJoinedBattle,
  fightFreshBattle,
  engageTarget,
  recloakAfterBattle,
  ensureCloakedIfNeeded,
  parseNearby,
  isPirateTarget,
  isCreatureTarget,
  isCreatureName,
  checkForBoardingAttempt,
  type NearbyEntity,
  type PirateTier,
  type WeaponModule,
  emergencyFleeSpam,
} from "./battle.js";

// ── Local hunter-like functions (copied from hunter.ts) ─────────────────────

function isLeviathanCreature(name: string | undefined): boolean {
  if (!name) return false;
  const lower = name.toLowerCase();
  return lower.includes("leviathan");
}

function isBrandedCreature(name: string | undefined): boolean {
  if (!name) return false;
  const lower = name.toLowerCase();
  if (lower.includes("branded")) return true;
  const tagMatch = name.match(/^\[[^\]]+\]\s*(.*)/);
  if (tagMatch) {
    const stripped = tagMatch[1].trim();
    if (stripped && isCreatureName(stripped)) return true;
  }
  return false;
}

function isProtectedCreature(name: string | undefined): boolean {
  if (!name) return false;
  const lower = name.toLowerCase();
  return lower.includes("hatchling") || lower.includes("calf") || lower.includes("young") || lower.includes("juvenile");
}

function isCloudWhale(name: string | undefined): boolean {
  if (!name) return false;
  const lower = name.toLowerCase();
  return lower.includes("cloudwhale") && !lower.includes("calf") && !lower.includes("hatchling") && !lower.includes("young") && !lower.includes("juvenile");
}

function applyCloudWhalePackRule(entities: NearbyEntity[]): NearbyEntity[] {
  const cloudWhales = entities.filter(e => isCloudWhale(e.name));
  const others = entities.filter(e => !isCloudWhale(e.name));
  if (cloudWhales.length < 3) {
    return others;
  }
  return [...others, cloudWhales[0]];
}

function pickCreatureTargets(entities: NearbyEntity[], bot: Bot, huntCreatures: boolean, max: number, coordinationMode: "off" | "assist" | "avoid"): NearbyEntity[] {
  const creatures = applyCloudWhalePackRule(entities.filter(e => isCreatureTarget(e, huntCreatures) && !isStationEntity(e) && !isBrandedCreature(e.name) && !isProtectedCreature(e.name)));
  const unclaimed = creatures.filter(e =>
    isLeviathanCreature(e.name) || coordinationMode !== "avoid"
  );
  const result = prioritizeLeviathans(unclaimed).slice(0, Math.max(0, max));
  return result;
}

function prioritizeLeviathans(creatures: NearbyEntity[]): NearbyEntity[] {
  if (!creatures.length) return creatures;
  const prioritized = creatures.filter(e => isLeviathanCreature(e.name));
  const rest = creatures.filter(e => !isLeviathanCreature(e.name));
  return [...prioritized, ...rest];
}

function isStationEntity(e: NearbyEntity): boolean {
  return e.type.toLowerCase() === "station";
}

const TIER_ORDER: Record<string, number> = {
  small: 1,
  medium: 2,
  large: 3,
  capitol: 4,
  boss: 5,
};

function sortTargetsByPriority(targets: NearbyEntity[]): NearbyEntity[] {
  function tierScore(e: NearbyEntity): number {
    return TIER_ORDER[(e.tier || "").toLowerCase()] || 0;
  }
  function shieldPct(e: NearbyEntity): number {
    if (!e.shield || !e.maxShield || e.maxShield <= 0) return 0;
    return e.shield / e.maxShield;
  }
  function hullPct(e: NearbyEntity): number {
    if (!e.hull || !e.maxHull || e.maxHull <= 0) return 0;
    return e.hull / e.maxHull;
  }

  const stations: NearbyEntity[] = [];
  const pirates: NearbyEntity[] = [];

  for (const e of targets) {
    if (isStationEntity(e)) {
      stations.push(e);
    } else {
      pirates.push(e);
    }
  }

  pirates.sort((a, b) => {
    const td = tierScore(b) - tierScore(a);
    if (td !== 0) return td;
    const sd = shieldPct(b) - shieldPct(a);
    if (sd !== 0) return sd;
    return hullPct(b) - hullPct(a);
  });

  return [...pirates, ...stations];
}

// ── Local waitForNextBattleTick (copied from battle.ts) ─────────────────────
async function waitForNextBattleTick(ctx: RoutineContext, lastTick: number | undefined): Promise<number | undefined> {
  const { bot } = ctx;
  const startTime = Date.now();
  while (Date.now() - startTime < 12000) {
    const status = await getBattleStatus(ctx);
    if (!status) return undefined;
    if (status.tick !== undefined && status.tick !== lastTick) {
      return status.tick;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  return undefined;
}

// ── Repeater NPC Detection ──────────────────────────────────────────────────

interface RepeaterInfo {
  isRepeater: boolean;
  variant: "silver" | "pane" | "spire" | "monolith" | "unknown";
  name: string;
  tier: string;
}

function detectRepeater(entity: NearbyEntity): RepeaterInfo {
  const name = (entity.name || "").toLowerCase();
  const tier = (entity.tier || "").toLowerCase();
  
  if (!name.includes("repeater")) {
    return { isRepeater: false, variant: "unknown", name: entity.name || "", tier: entity.tier || "" };
  }

  let variant: RepeaterInfo["variant"] = "unknown";
  if (name.includes("spire")) variant = "spire";
  else if (name.includes("monolith")) variant = "monolith";
  else if (name.includes("silver")) variant = "silver";
  else if (name.includes("pane")) variant = "pane";

  return { isRepeater: true, variant, name: entity.name || "", tier: entity.tier || "" };
}

function shouldFleeFromRepeater(variant: RepeaterInfo["variant"], settings: GlassMinerSettings): boolean {
  if (variant === "spire" || variant === "monolith") {
    return true;
  }
  return false;
}

function canHandleRepeater(variant: RepeaterInfo["variant"]): boolean {
  return variant === "silver" || variant === "pane";
}

// ── Lib command wrapper (copied from miner.ts) ──────────────────────────────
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

// ── Cloaking module detection and enablement ────────────────────────────────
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

function getMiningBlacklist(bot: { routineName: string | null; username?: string }, settings: GlassMinerSettings, isCloaked: boolean): string[] {
  const baseBlacklist = getEffectiveSystemBlacklist(bot);
  if (isCloaked && settings.cloakIgnoreBlacklist) {
    return [];
  }
  return baseBlacklist;
}

// ── Mission helpers ───────────────────────────────────────────
const MINER_MISSION_KEYWORDS = [
  "mine_resource", "mine", "mining", "extract", "harvest",
  "copper_requisition", "iron_supply_run", "prove_your_steel",
];

async function checkAndAcceptMinerMissions(ctx: RoutineContext): Promise<void> {
  const { bot } = ctx;
  if (!bot.docked) return;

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
    } catch { }
  }
}

async function completeActiveMissions(ctx: RoutineContext): Promise<void> {
  const { bot } = ctx;
  if (!bot.docked) return;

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
    } catch { }
  }
}

// ── Settings ─────────────────────────────────────────────────
type DepositMode = "storage" | "faction" | "sell";
type FlockRole = "leader" | "follower";

interface FlockGroupConfig {
  name: string;
  targetOre: string;
  targetGas: string;
  targetIce: string;
  miningType: MiningType;
  rallySystem?: string;
  systemOre?: string;
  systemGas?: string;
  systemIce?: string;
  maxMembers?: number;
  [key: string]: unknown;
}

// ── Glass Miner Routing Profiles ────────────────────────────────
// Similar to HunterPatrolProfile but for mining routes with pathfinder support

export interface GlassMinerRouteProfile {
  name: string;
  /** Ordered list of system IDs/names to jump through using regular jumps */
  routeSystems: string[];
  /**
   * Optional: simple destination system. When set (and no pathfinder jump is
   * used), the bot navigates here with regular find_route jumps — which now
   * traverse faction jump gates as normal connections — then mines. If a
   * mining POI/resource is not specified, a target is auto-selected in this
   * system. This is the "just give me a destination" path; no pathfinder needed.
   */
  destinationSystem?: string;
  /** Optional: Pathfinder jump from this system to the hazardous area */
  pathfinderStartSystem?: string;
  /** Optional: Target system for the pathfinder jump (hazardous mining area) */
  pathfinderTargetSystem?: string;
  /** Optional: Specific POI to mine in the hazardous system */
  miningPoiId?: string;
  /** Optional: Specific POI name to mine in the hazardous system */
  miningPoiName?: string;
  /** Optional: Resource ID to mine in the hazardous area */
  miningResourceId?: string;
  /** Optional: Bearing override for pathfinder jump (if pre-calculated) */
  pathfinderBearing?: number;
  /** Whether to use pathfinder jump for this route */
  usePathfinderJump: boolean;
  /** Cycle mode for the route */
  cycleMode: "sequential" | "random";
  /** Optional: return route (if different from outbound) */
  returnRouteSystems?: string[];
  /** Optional: pathfinder jump back from hazardous area */
  pathfinderReturnStartSystem?: string;
  /** Optional: pathfinder return target system */
  pathfinderReturnTargetSystem?: string;
  /** Optional: bearing override for return pathfinder jump */
  pathfinderReturnBearing?: number;
}

export interface GlassMinerSettings {
  miningType: MiningType;
  autoDetectMiningType: boolean;
  depositMode: DepositMode;
  depositFallback: DepositMode;
  cargoThreshold: number;
  refuelThreshold: number;
  repairThreshold: number;
  homeSystem: string;
  system: string;
  systemOre: string;
  systemGas: string;
  systemIce: string;
  systemRadioactive: string;
  systemDeepCore: string;
  depositBot: string;
  targetOre: string;
  targetGas: string;
  targetIce: string;
  targetRadioactive: string;
  targetDeepCore: string;
  oreQuotas: Record<string, number>;
  gasQuotas: Record<string, number>;
  iceQuotas: Record<string, number>;
  radioactiveQuotas: Record<string, number>;
  deepCoreQuotas: Record<string, number>;
  jettisonOres: string[];
  deepCoreJettisonOres: string[];
  radioactiveJettisonOres: string[];
  jettisonGas: string[];
  jettisonIce: string[];
  depletionTimeoutMinutes: number;
  ignoreDepletion: boolean;
  stayOutUntilFull: boolean;
  maxJumps: number;
  minimumFuelCells: number;
  returnHomeOnFuelCellsRemaining: number;
  noMidMiningRetarget: boolean;
  enableCloak: boolean;
  cloakIgnoreBlacklist: boolean;
  desiredEmergencyWarpDevices: number;
  desiredShieldCharges: number;
  desiredRepairKits: number;
  desiredAmmoBoxes: number;
  disableResupply: boolean;
  enableFighting: boolean;
  enableMissions: boolean;
  deepSleepIntervalMin: number;
  enableCoordination: boolean;
  maxBotsPerSystem: number;
  flockEnabled: boolean;
  flockName: string;
  flockRole: FlockRole;
  flockGroups: FlockGroupConfig[];
  // Glass Miner specific settings
  shieldRechargePct: number;
  shieldMonitorThresholdPct: number;
  repairKitThresholdPct: number;
  fleeSystemThresholdPct: number;
  desiredAdvancedRepairKits: number;
  enableFullTimeShieldMonitor: boolean;
  maxRepeaterTierToEngage: PirateTier;
fleeFromSpireMonolith: boolean;
  cloakOnStart: boolean;
  // Mine current seam_glass POI without traveling; keep shields/hull topped up
  mineOnly: boolean;
  // Routing profiles
  routeProfiles: GlassMinerRouteProfile[];
  activeRouteProfile: string;
  activeRouteProfiles: string[];
}

async function getGlassMinerSettings(username?: string): Promise<GlassMinerSettings> {
  const all = readSettings();
  const m = all.glass_miner || {};
  const botOverrides = username ? (all[username] || {}) : {};
  const flockCfg = (await readFlockSettings()) || { assignments: {}, flockGroups: [] };

  if (username && flockCfg.assignments && flockCfg.assignments[username]) {
    Object.assign(botOverrides, flockCfg.assignments[username]);
  }

  function parseDepositMode(val: unknown): DepositMode | null {
    if (val === "faction" || val === "sell" || val === "storage") return val;
    return null;
  }

  function parseMiningType(val: unknown): MiningType | null {
    if (val === "ore" || val === "gas" || val === "ice" || val === "radioactive") return val;
    return null;
  }

  function parseFlockRole(val: unknown): FlockRole | null {
    if (val === "leader" || val === "follower") return val;
    return null;
  }

  function parsePirateTier(val: unknown): PirateTier | null {
    const tiers: PirateTier[] = ["small", "medium", "large", "capitol", "boss"];
    if (typeof val === "string" && tiers.includes(val as PirateTier)) return val as PirateTier;
    return null;
  }

  function parseRouteProfiles(val: unknown): GlassMinerRouteProfile[] {
    if (!Array.isArray(val)) return [];
    return val.map((p: Record<string, unknown>) => ({
      name: (p.name as string) || "unnamed_route",
      routeSystems: Array.isArray(p.routeSystems) ? (p.routeSystems as string[]) : [],
      destinationSystem: (p.destinationSystem as string) || undefined,
      pathfinderStartSystem: (p.pathfinderStartSystem as string) || undefined,
      pathfinderTargetSystem: (p.pathfinderTargetSystem as string) || undefined,
      miningPoiId: (p.miningPoiId as string) || undefined,
      miningPoiName: (p.miningPoiName as string) || undefined,
      miningResourceId: (p.miningResourceId as string) || undefined,
      pathfinderBearing: typeof p.pathfinderBearing === "number" ? p.pathfinderBearing : undefined,
      usePathfinderJump: (p.usePathfinderJump as boolean) ?? false,
      cycleMode: (p.cycleMode as "sequential" | "random") ?? "sequential",
      returnRouteSystems: Array.isArray(p.returnRouteSystems) ? (p.returnRouteSystems as string[]) : [],
      pathfinderReturnStartSystem: (p.pathfinderReturnStartSystem as string) || undefined,
      pathfinderReturnTargetSystem: (p.pathfinderReturnTargetSystem as string) || undefined,
      pathfinderReturnBearing: typeof p.pathfinderReturnBearing === "number" ? p.pathfinderReturnBearing : undefined,
    }));
  }

  const rawFlockGroups = flockCfg.flockGroups || [];
  const flockGroups: FlockGroupConfig[] = rawFlockGroups.map((g: Record<string, unknown>) => ({
    name: (g.name as string) || "unnamed_flock",
    targetOre: (g.targetOre as string) || (g.target_ore as string) || "",
    targetGas: (g.targetGas as string) || (g.target_gas as string) || "",
    targetIce: (g.targetIce as string) || (g.target_ice as string) || "",
    miningType: parseMiningType(g.miningType) ?? parseMiningType(g.mining_type) ?? "ore",
    rallySystem: (g.rallySystem as string) ?? (g.rally_system as string) ?? undefined,
    systemOre: (g.systemOre as string) ?? (g.system_ore as string) ?? undefined,
    systemGas: (g.systemGas as string) ?? (g.system_gas as string) ?? undefined,
    systemIce: (g.systemIce as string) ?? (g.system_ice as string) ?? undefined,
    maxMembers: (g.maxMembers as number) ?? (g.max_members as number) ?? undefined,
  }));

  return {
    miningType:
      parseMiningType(botOverrides.miningType) ??
      parseMiningType(m.miningType) ?? "ore",
    depositMode:
      parseDepositMode(botOverrides.depositMode) ??
      parseDepositMode(m.depositMode) ?? "storage",
    depositFallback:
      parseDepositMode(botOverrides.depositFallback) ??
      parseDepositMode(m.depositFallback) ?? "storage",
    cargoThreshold: (m.cargoThreshold as number) || 80,
    refuelThreshold: (m.refuelThreshold as number) || 50,
    repairThreshold: (m.repairThreshold as number) || 40,
    homeSystem: (botOverrides.homeSystem as string) || (m.homeSystem as string) || "",
    system: (m.system as string) || "",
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
    depletionTimeoutMinutes: (m.depletionTimeoutMinutes as number) || 180,
    ignoreDepletion: (m.ignoreDepletion as boolean) ?? false,
    stayOutUntilFull: (m.stayOutUntilFull as boolean) ?? false,
    maxJumps: (m.maxJumps as number) ?? 10,
    minimumFuelCells: (m.minimumFuelCells as number) ?? 20,
    returnHomeOnFuelCellsRemaining: (m.returnHomeOnFuelCellsRemaining as number) ?? 2,
    noMidMiningRetarget: (m.noMidMiningRetarget as boolean) ?? false,
    enableCloak: (m.enableCloak as boolean) ?? false,
    cloakIgnoreBlacklist: (m.cloakIgnoreBlacklist as boolean) ?? false,
    enableMissions: (m.enableMissions as boolean) ?? true,
    deepSleepIntervalMin: (m.deepSleepIntervalMin as number) ?? 30,
    enableCoordination: (m.enableCoordination as boolean) ?? true,
    maxBotsPerSystem: (m.maxBotsPerSystem as number) ?? 3,
    flockEnabled: (botOverrides.flockEnabled === true || botOverrides.flockEnabled === "true"),
    flockName: (botOverrides.flockName as string) || "",
    flockRole: parseFlockRole(botOverrides.flockRole) ?? "follower",
    flockGroups,
    desiredEmergencyWarpDevices: (m.desiredEmergencyWarpDevices as number) ?? 3,
    desiredShieldCharges: (m.desiredShieldCharges as number) ?? 20,
    desiredRepairKits: (m.desiredRepairKits as number) ?? 12,
    desiredAmmoBoxes: (m.desiredAmmoBoxes as number) ?? -1,
    disableResupply: (m.disableResupply as boolean) ?? false,
    enableFighting: (m.enableFighting as boolean) ?? true,
    // Glass Miner specific
    shieldRechargePct: (m.shieldRechargePct as number) ?? 80,
    shieldMonitorThresholdPct: (m.shieldMonitorThresholdPct as number) ?? 50,
    repairKitThresholdPct: (m.repairKitThresholdPct as number) ?? 50,
    fleeSystemThresholdPct: (m.fleeSystemThresholdPct as number) ?? 30,
    desiredAdvancedRepairKits: (m.desiredAdvancedRepairKits as number) ?? 10,
    enableFullTimeShieldMonitor: (m.enableFullTimeShieldMonitor as boolean) ?? true,
    maxRepeaterTierToEngage: parsePirateTier(m.maxRepeaterTierToEngage) ?? "large",
    fleeFromSpireMonolith: (m.fleeFromSpireMonolith as boolean) ?? true,
    cloakOnStart: (m.cloakOnStart as boolean) ?? false,
    autoDetectMiningType: (m.miningType === "auto" || m.miningType === "Auto" || m.miningType === "AUTO"),
    mineOnly: (botOverrides.mineOnly as boolean) ?? (m.mineOnly as boolean) ?? false,
    // Routing profiles
    routeProfiles: parseRouteProfiles(m.routeProfiles),
    activeRouteProfile: (botOverrides.activeRouteProfile as string) || (m.activeRouteProfile as string) || "",
    activeRouteProfiles: (() => {
      const raw = (botOverrides.activeRouteProfiles as unknown) ?? (m.activeRouteProfiles as unknown);
      if (Array.isArray(raw)) return raw.filter((x): x is string => typeof x === "string");
      const single = (botOverrides.activeRouteProfile as string) || (m.activeRouteProfile as string) || "";
      return single ? [single] : [];
    })(),
  };
}

// ── Jettison helpers ──────────────────────────────────────────
function getJettisonListForMiningType(
  settings: GlassMinerSettings,
  miningType: "ore" | "gas" | "ice" | "radioactive",
): string[] {
  if (miningType === "gas") return settings.jettisonGas || [];
  if (miningType === "ice") return settings.jettisonIce || [];
  if (miningType === "radioactive") return settings.radioactiveJettisonOres || [];
  return settings.jettisonOres || [];
}

// ── Mining type detection ─────────────────────────────────────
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
  let hasDampedHead = false;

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
    if (checkStr.includes("damped_mining_head") || checkStr.includes("damped mining head")) {
      hasDampedHead = true;
    }
  }

  const hasRadioactiveEquipment = hasLeadLinedCargo && hasRadHarvester;

  const detectedTypes: string[] = [];
  if (hasMiningLaser || hasStripMiner || hasDampedHead) detectedTypes.push("ore");
  if (hasGasHarvester) detectedTypes.push("gas");
  if (hasIceHarvester) detectedTypes.push("ice");
  if (hasRadioactiveEquipment) detectedTypes.push("radioactive");

  if (hasRadioactiveEquipment) {
    ctx.log("info", "Radioactive mining equipment detected — radioactive mining mode");
    return "radioactive";
  }

  if (detectedTypes.length > 1) {
    ctx.log("info", `Multiple mining modules detected (${detectedTypes.join(", ")}) — using settings preference`);
    return "ore";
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
  if (hasDampedHead) {
    ctx.log("info", "Damped mining head detected — ore mining mode (hazard/seam_glass capable, scales to 1 power)");
    return "ore";
  }

  if (usingCachedModules && !hasMiningLaser && !hasStripMiner && !hasGasHarvester && !hasIceHarvester && !hasRadioactiveEquipment && !hasDampedHead) {
    ctx.log("warn", "Cached modules incomplete — retrying with fresh ship data");
    const freshResp = await bot.commands.spacemolt.get_ship();
    const freshShipData = freshResp.structuredContent as Record<string, unknown> | undefined;
    if (freshShipData) {
      const freshModules = Array.isArray(freshShipData.modules) ? freshShipData.modules : [];

      hasMiningLaser = false;
      hasStripMiner = false;
      hasGasHarvester = false;
      hasIceHarvester = false;
      hasLeadLinedCargo = false;
      hasRadHarvester = false;
      hasDampedHead = false;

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
        if (checkStr.includes("damped_mining_head") || checkStr.includes("damped mining head")) {
          hasDampedHead = true;
        }
      }

      const freshHasRadioactiveEquipment = hasLeadLinedCargo && hasRadHarvester;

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
        ctx.log("info", "Strip miner detected (fresh data) — ore mining mode (limited to common ores)");
        ctx.log("warn", "Strip miners can only mine common rarity ores");
        return "ore";
      }
      if (hasMiningLaser) {
        ctx.log("info", "Mining laser detected (fresh data) — ore mining mode");
        return "ore";
      }
      if (hasDampedHead) {
        ctx.log("info", "Damped mining head detected (fresh data) — ore mining mode (hazard/seam_glass capable, scales to 1 power)");
        return "ore";
      }
    }
  }

  ctx.log("error", "No mining equipment detected on ship");
  return null;
}

// ── Ship module caching ──────────────────────────────────────
async function cacheShipModules(ctx: RoutineContext): Promise<unknown[]> {
  const { bot } = ctx;
  const shipResp = await bot.commands.spacemolt.get_ship();
  const shipData = shipResp.structuredContent as Record<string, unknown> | undefined;
  if (!shipData) return [];
  const modules = Array.isArray(shipData.modules) ? shipData.modules : [];
  ctx.log("system", `Cached ${modules.length} ship modules for routine use`);
  return modules;
}

// ── Deep core capability checks ──────────────────────────────
const DEEP_CORE_ORES = new Set([
  "void_essence", "fury_crystal", "legacy_ore", "prismatic_nebulite",
  "exotic_matter", "dark_matter_residue", "adamantite_ore", "nebulium",
]);

export const ALLOWED_HIDDEN_POIS_FOR_PARTIAL_MINERS = new Set([
  "adamantite_core",
]);

export function isDeepCoreOre(resourceId: string): boolean {
  return DEEP_CORE_ORES.has(resourceId);
}

function shouldEnforceStandardMiningLimits(oreId: string, hasModulatedLaser: boolean | undefined): boolean {
  return !hasModulatedLaser && !isDeepCoreOre(oreId);
}

async function hasDeepCoreSurveyScanner(ctx: RoutineContext): Promise<boolean> {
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

async function hasDeepCoreExtractor(ctx: RoutineContext): Promise<boolean> {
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

async function hasModulatedMiningLaser(ctx: RoutineContext, cachedModules?: unknown[]): Promise<boolean> {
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
 * Damped Mining Heads are hazard-mining modules that can scale their output
 * down to 1 power, so they can work a seam_glass deposit all the way down to
 * the server's per-tick reservation floor (~1 power) instead of being rejected
 * for "equipment power exceeds 4x deposit density". When one is fitted we must
 * NOT enforce the standard power-vs-density limits.
 */
async function hasDampedMiningHead(ctx: RoutineContext, cachedModules?: unknown[]): Promise<boolean> {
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
    if (checkStr.includes("damped_mining_head") || checkStr.includes("damped mining head")) {
      return true;
    }
  }
  return false;
}

async function getDeepCoreCapability(ctx: RoutineContext, fieldTestActive: boolean = false): Promise<{
  hasScanner: boolean;
  hasExtractor: boolean;
  canMineHidden: boolean;
  canMineVisibleDeepCore: boolean;
}> {
  const hasScanner = await hasDeepCoreSurveyScanner(ctx);
  const hasExtractor = await hasDeepCoreExtractor(ctx);

  const canMineHidden = fieldTestActive ? hasExtractor : (hasScanner && hasExtractor);
  const canMineVisibleDeepCore = hasExtractor;

  return {
    hasScanner,
    hasExtractor,
    canMineHidden,
    canMineVisibleDeepCore,
  };
}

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

// ── Strip Miner Helpers ──────────────────────────────────────
const STRIP_MINER_ORES = new Set([
  "carbon_ore", "copper_ore", "iron_ore", "lead_ore", "silicon_ore", "aluminum_ore"
]);

function isStripMinerOre(oreId: string): boolean {
  return STRIP_MINER_ORES.has(oreId.toLowerCase());
}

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

// ── Mining Power Calculation ─────────────────────────────────
function getTotalMiningPower(modules: unknown[]): number {
  let totalPower = 0;

  const MINING_PREFIXES = [
    "mining_laser", "strip_miner", "rad_harvester", "ice_harvester",
    "gas_harvester", "deep_core_extractor", "damped_mining_head",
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

function checkDepositPowerCompatibility(
  totalMiningPower: number,
  supportedPower: number | undefined,
  oreId: string,
  hasModulatedMiningLaser?: boolean,
): { canMine: boolean; reason: string; effectivePower: number; requiredPower: number } {
  if (!shouldEnforceStandardMiningLimits(oreId, hasModulatedMiningLaser)) {
    return { canMine: true, reason: isDeepCoreOre(oreId) ? "deep core bypass" : "modulated mining laser bypass", effectivePower: totalMiningPower, requiredPower: supportedPower ?? 0 };
  }

  if (supportedPower === undefined || supportedPower === null || supportedPower <= 0) {
    return { canMine: true, reason: "no supported_power data", effectivePower: totalMiningPower, requiredPower: 0 };
  }
  
  if (totalMiningPower <= supportedPower) {
    return { canMine: true, reason: "power within limit", effectivePower: totalMiningPower, requiredPower: supportedPower };
  }
  
  if (totalMiningPower > supportedPower * 4) {
    return { 
      canMine: false, 
      reason: `equipment power (${totalMiningPower}) exceeds 4x deposit density (${supportedPower})`, 
      effectivePower: 0, 
      requiredPower: supportedPower 
    };
  }
  
  return { 
    canMine: true, 
    reason: `power capped at ${supportedPower} (equipment: ${totalMiningPower})`, 
    effectivePower: supportedPower, 
    requiredPower: supportedPower 
  };
}

function hasLocalMiningPoiOfType(
  botSystem: string,
  miningType: "ore" | "gas" | "ice" | "radioactive",
  canMineHiddenRadioactive: boolean,
  canMineHiddenIce: boolean,
): boolean {
  const sys = mapStore.getSystem(botSystem);
  if (!sys) return false;
  for (const poi of sys.pois) {
    const hidden = poi.hidden === true;
    if (hidden) {
      if (miningType === "radioactive" && !canMineHiddenRadioactive) continue;
      if (miningType === "ice" && !canMineHiddenIce) continue;
      if (miningType === "ore" && !ALLOWED_HIDDEN_POIS_FOR_PARTIAL_MINERS.has(poi.id)) continue;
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

// ── Mine-only (stationary) helpers ───────────────────────────

/**
 * When mine-only mode is enabled and the bot is already inside a seam_glass POI,
 * build a mining target from the current POI instead of traveling.
 */
function getCurrentSeamGlassTarget(settings: GlassMinerSettings, bot: Bot): { systemId: string; poiId: string; resourceId: string; poiName: string } | null {
  if (!settings.mineOnly) return null;
  if (bot.docked) return null;

  const sys = mapStore.getSystem(bot.system);
  if (!sys) return null;

  const poi = sys.pois.find(p => p.id === bot.poi);
  if (!poi) return null;

  const hasSeamGlass =
    (poi.ores_found || []).some(e => e.item_id === "seam_glass") ||
    (poi.resources || []).some(r => r.resource_id === "seam_glass");
  if (!hasSeamGlass) return null;

  return {
    systemId: bot.system,
    poiId: poi.id,
    resourceId: "seam_glass",
    poiName: poi.name || poi.id,
  };
}

/** Build a mining target from the active route profile (if it defines one). */
function getRouteProfileTarget(settings: GlassMinerSettings, bot: Bot, activeRoute?: GlassMinerRouteProfile | null): { systemId: string; poiId: string; resourceId: string; poiName: string } | null {
  const route = activeRoute || getActiveRouteProfile(settings);
  if (!route) return null;
  if (!route.miningPoiId || !route.miningResourceId) {
    // Auto-select a seam_glass POI in the current system when we are already
    // at this route's target system but no explicit POI was configured.
    const ts = route.pathfinderTargetSystem
      ? resolveSystemId(route.pathfinderTargetSystem)
      : (route.destinationSystem ? resolveSystemId(route.destinationSystem) : bot.system);
    if (ts && ts === bot.system) {
      // First try map store
      const sys = mapStore.getSystem(bot.system);
      let poi = sys?.pois.find((p) =>
        (p.ores_found || []).some((e: { item_id?: string }) => e.item_id === "seam_glass") ||
        (p.resources || []).some((r: { resource_id?: string }) => r.resource_id === "seam_glass")
      );
      // Fallback: if map store has no data, check bot's current POI directly
      if (!poi && bot.poi) {
        const currentPoi = sys?.pois.find(p => p.id === bot.poi);
        if (currentPoi) {
          const hasSeamGlass = (currentPoi.ores_found || []).some((e: { item_id?: string }) => e.item_id === "seam_glass") ||
                               (currentPoi.resources || []).some((r: { resource_id?: string }) => r.resource_id === "seam_glass");
          if (hasSeamGlass) {
            poi = currentPoi;
          }
        } else {
          // Map store doesn't have this POI (e.g., after client restart).
          // Trust bot.poi if we're in the target system - the game server
          // confirms our location, so we can mine at our current POI.
          poi = { id: bot.poi, name: bot.poi, resources: [{ resource_id: "seam_glass" }] } as any;
        }
      }
      if (poi) {
        return { systemId: bot.system, poiId: poi.id, resourceId: "seam_glass", poiName: poi.name || poi.id };
      }
    }
    return null;
  }

  const targetSystemId = route.pathfinderTargetSystem
    ? resolveSystemId(route.pathfinderTargetSystem)
    : route.destinationSystem
    ? resolveSystemId(route.destinationSystem)
    : bot.system;

  if (!targetSystemId) return null;

  // If we're already at the target system and POI, return it directly
  if (bot.system === targetSystemId && bot.poi === route.miningPoiId) {
    return {
      systemId: targetSystemId,
      poiId: route.miningPoiId,
      resourceId: route.miningResourceId,
      poiName: route.miningPoiName || route.miningPoiId,
    };
  }

  return {
    systemId: targetSystemId,
    poiId: route.miningPoiId,
    resourceId: route.miningResourceId,
    poiName: route.miningPoiName || route.miningPoiId,
  };
}

// ── Target selection ─────────────────────────────────────────
async function findBestMiningTarget(
  ctx: RoutineContext,
  settings: GlassMinerSettings,
  miningType: "ore" | "gas" | "ice" | "radioactive",
  totalMiningPower: number,
  blacklist: string[],
  canMineHiddenRadioactive: boolean,
  canMineHiddenIce: boolean,
  hasModulatedMiningLaser: boolean,
  fieldTestActive: boolean,
  cachedModules: unknown[],
  onlySystemId?: string,
): Promise<{ systemId: string; poiId: string; resourceId: string; poiName: string } | null> {
  const { bot } = ctx;
  const depletionTimeoutMs = settings.depletionTimeoutMinutes * 60 * 1000;
  
  const candidateOres: string[] = [];
  if (miningType === "ore") {
    if (settings.targetOre) candidateOres.push(settings.targetOre);
    if (settings.targetDeepCore) candidateOres.push(settings.targetDeepCore);
    for (const [ore, quota] of Object.entries(settings.oreQuotas)) {
      if (quota > 0 && !candidateOres.includes(ore)) candidateOres.push(ore);
    }
    for (const [ore, quota] of Object.entries(settings.deepCoreQuotas)) {
      if (quota > 0 && !candidateOres.includes(ore)) candidateOres.push(ore);
    }
  } else if (miningType === "gas") {
    if (settings.targetGas) candidateOres.push(settings.targetGas);
    for (const [gas, quota] of Object.entries(settings.gasQuotas)) {
      if (quota > 0 && !candidateOres.includes(gas)) candidateOres.push(gas);
    }
  } else if (miningType === "ice") {
    if (settings.targetIce) candidateOres.push(settings.targetIce);
    for (const [ice, quota] of Object.entries(settings.iceQuotas)) {
      if (quota > 0 && !candidateOres.includes(ice)) candidateOres.push(ice);
    }
  } else if (miningType === "radioactive") {
    if (settings.targetRadioactive) candidateOres.push(settings.targetRadioactive);
    for (const [rad, quota] of Object.entries(settings.radioactiveQuotas)) {
      if (quota > 0 && !candidateOres.includes(rad)) candidateOres.push(rad);
    }
  }

  const triedAndRejectedTargets = new Set<string>();
  const maxJumps = settings.maxJumps ?? 10;

  for (const ore of candidateOres) {
    const locs = mapStore.findOreLocations(ore, blacklist, blacklist.length > 0);
    if (locs.length === 0) continue;

    for (const loc of locs) {
      if (triedAndRejectedTargets.has(loc.poiId)) continue;
      
      const sys = mapStore.getSystem(loc.systemId);
      if (!sys) continue;

      // When a destination system is pinned, only mine there.
      if (onlySystemId && loc.systemId !== onlySystemId) continue;
      
      const poi = sys.pois.find(p => p.id === loc.poiId);
      if (!poi) continue;

      const hidden = poi.hidden === true;
      if (hidden) {
        if (miningType === "radioactive" && !canMineHiddenRadioactive) continue;
        if (miningType === "ice" && !canMineHiddenIce) continue;
        if (miningType === "ore" && !ALLOWED_HIDDEN_POIS_FOR_PARTIAL_MINERS.has(poi.id)) continue;
      }

      if (!settings.ignoreDepletion) {
        const oreEntry = poi.ores_found?.find((e: any) => e.item_id === ore);
        if (oreEntry?.depleted && !isDepletionExpired(oreEntry.depleted_at, depletionTimeoutMs)) {
          continue;
        }
      }

      const hasScanData = loc.minutesSinceScan !== Infinity;
      if (shouldEnforceStandardMiningLimits(ore, hasModulatedMiningLaser) && hasScanData && loc.remaining <= 300 && (!loc.supportedPower || loc.supportedPower <= 0)) {
        continue;
      }
      if (shouldEnforceStandardMiningLimits(ore, hasModulatedMiningLaser) && totalMiningPower > 0 && loc.supportedPower && loc.supportedPower > 0 && totalMiningPower > loc.supportedPower * 4) {
        continue;
      }

      if (settings.enableCoordination) {
        const currentCount = getMinerCountForSystem(loc.systemId);
        if (currentCount >= (settings.maxBotsPerSystem ?? 3)) {
          continue;
        }
      }

      const route = mapStore.findRoute(bot.system, loc.systemId, blacklist);
      if (!route || route.length > maxJumps + 1) continue;

      return { systemId: loc.systemId, poiId: loc.poiId, resourceId: ore, poiName: poi.name || loc.poiId };
    }
  }

  return null;
}

// ── Combat with full-time shield monitoring ──────────────────
async function handleCombatWithShieldMonitor(
  ctx: RoutineContext,
  settings: GlassMinerSettings,
  target: NearbyEntity,
): Promise<boolean> {
  const { bot } = ctx;
  const shieldRechargePctDecimal = settings.shieldRechargePct / 100;
  const shieldMonitorThresholdDecimal = settings.shieldMonitorThresholdPct / 100;
  const repairKitThresholdDecimal = settings.repairKitThresholdPct / 100;
  const fleeThreshold = settings.fleeSystemThresholdPct;

  ctx.log("combat", `🎯 Engaging ${target.name} (tier: ${target.tier}) with full-time shield monitoring`);

  const analysis = await analyzeExistingBattle(ctx, settings.maxRepeaterTierToEngage, 3);
  if (analysis.shouldJoin) {
    ctx.log("combat", `Joining existing battle on side ${analysis.sideId}`);
    return fightJoinedBattle(
      ctx,
      target,
      fleeThreshold,
      settings.maxRepeaterTierToEngage,
      settings.maxRepeaterTierToEngage,
      0,
      false,
      shieldRechargePctDecimal,
      true,
      settings.cloakOnStart,
      false
    );
  }

  return fightFreshBattle(
    ctx,
    target,
    fleeThreshold,
    settings.maxRepeaterTierToEngage,
    settings.maxRepeaterTierToEngage,
    0,
    settings.cloakOnStart,
    shieldRechargePctDecimal,
    5,
    3,
    1,
    25,
    true
  );
}

/** Broadcast a help request on the local bot chat channel when the glass miner is attacked. */
function broadcastGlassMinerHelpRequest(ctx: RoutineContext): void {
  const { bot } = ctx;
  if (!bot.system || !bot.poi) return;
  try {
    const channel = getBotChatChannel();
    const msg = {
      sender: bot.username,
      recipients: [],
      channel: "coordination" as const,
      content: `[HELP REQUEST] ${bot.username} under attack | ${bot.system}/${bot.poi}`,
      metadata: {
        type: "help_request",
        system: bot.system,
        poi: bot.poi,
        timestamp: Date.now(),
      },
    };
    channel.send(msg);
    ctx.log("combat", `[DEBUG] Glass miner ${bot.username} SENT help request: system=${bot.system} poi=${bot.poi}`);
  } catch (e) {
    // non-fatal
  }
  relayBotChatNow();
}

/** Broadcast a repeater announcement on the local bot chat channel when the glass miner detects repeaters. */
function broadcastRepeaterAnnouncement(ctx: RoutineContext): void {
  const { bot } = ctx;
  if (!bot.system || !bot.poi) return;
  try {
    const channel = getBotChatChannel();
    const msg = {
      sender: bot.username,
      recipients: [],
      channel: "coordination" as const,
      content: `[REPEATER ANNOUNCEMENT] ${bot.username} detected repeater(s) at ${bot.system}/${bot.poi}`,
      metadata: {
        type: "repeater_announcement",
        system: bot.system,
        poi: bot.poi,
        timestamp: Date.now(),
      },
    };
    channel.send(msg);
    ctx.log("combat", `[DEBUG] Glass miner ${bot.username} SENT repeater announcement: system=${bot.system} poi=${bot.poi}`);
  } catch (e) {
    // non-fatal
  }
  relayBotChatNow();
}

/** Push any pending local bot-chat messages to the master immediately so remote poi ambush hunters
 *  see them via client connect's non-API bot chat channel without waiting for the poll cycle. */
function relayBotChatNow(): void {
  try {
    const syncLight = (globalThis as any).syncLight as { pushChatNow?: () => Promise<void> } | undefined;
    if (syncLight?.pushChatNow) {
      syncLight.pushChatNow();
    }
  } catch {
    // best-effort; the next poll cycle will retry
  }
}

async function checkAndHandleNearbyThreats(
  ctx: RoutineContext,
  settings: GlassMinerSettings,
): Promise<boolean> {
  const { bot } = ctx;
  
  const nearbyResp = await bot.exec("get_nearby");
  if (nearbyResp.error || !nearbyResp.result) {
    return false;
  }

  bot.trackNearbyPlayers(nearbyResp.result);
  bot.trackWildlife(nearbyResp.result);
  bot.trackRepeaters(nearbyResp.result);

  const entities = parseNearby(nearbyResp.result);
  
  const repeaters = entities.filter(e => {
    const info = detectRepeater(e);
    return info.isRepeater;
  });

  if (repeaters.length === 0) {
    return false;
  }

  ctx.log("combat", `⚠️ ${repeaters.length} repeater(s) detected nearby`);
  broadcastGlassMinerHelpRequest(ctx);
  broadcastRepeaterAnnouncement(ctx);

  // BRACE MODE: If 12+ repeaters detected (warp scrambling swarm), go defensive
  // instead of attacking — we can't escape and attacking is suicide. Brace and wait
  // for POI ambush hunters to arrive.
  const BRACE_MODE_THRESHOLD = 12;
  if (repeaters.length >= BRACE_MODE_THRESHOLD) {
    ctx.log("combat", `🛡️ BRACE MODE: ${repeaters.length} repeaters detected (>= ${BRACE_MODE_THRESHOLD}) — entering defensive stance, waiting for hunter backup`);
    
    // Defensive actions: recharge shields, repair hull, enable cloak if available
    await bot.refreshShip();
    const shieldPct = bot.maxShield > 0 ? bot.shield / bot.maxShield : 1;
    const hullPct = bot.maxHull > 0 ? bot.hull / bot.maxHull : 1;
    const shieldThreshold = settings.shieldMonitorThresholdPct / 100;
    const repairThreshold = settings.repairKitThresholdPct / 100;
    
    if (bot.maxShield > 0 && shieldPct <= shieldThreshold) {
      ctx.log("combat", `🛡️ Brace: Shields at ${Math.round(shieldPct * 100)}% — recharging`);
      await topUpShields(ctx, settings.shieldRechargePct / 100);
    }
    if (hullPct <= repairThreshold) {
      ctx.log("combat", `🛠️ Brace: Hull at ${Math.round(hullPct * 100)}% — using repair kits`);
      await useRepairKits(ctx);
    }
    
    // Try to enable cloaking for extra survivability
    if (settings.enableCloak && !bot.isCloaked) {
      await enableCloakingIfPossible(ctx);
    }
    
    // Don't engage — just survive and wait for help
    return true;
  }

  for (const repeater of repeaters) {
    const info = detectRepeater(repeater);
    ctx.log("combat", `  Repeater: ${info.name} (variant: ${info.variant}, tier: ${info.tier})`);

    if (settings.fleeFromSpireMonolith && shouldFleeFromRepeater(info.variant, settings)) {
      ctx.log("combat", `🚨 ${info.variant.toUpperCase()} Repeater detected — FLEEING SYSTEM IMMEDIATELY!`);
      const fled = await emergencyFleeSpam(ctx, `${info.variant} repeater detected`);
      return fled;
    }

    if (canHandleRepeater(info.variant) || !settings.fleeFromSpireMonolith) {
      ctx.log("combat", `⚔️ Engaging ${info.variant} Repeater`);
      const engaged = await handleCombatWithShieldMonitor(ctx, settings, repeater);
      if (!engaged) {
        ctx.log("combat", `Failed to engage ${info.name} — may have fled or been destroyed`);
      }
      // Loot the wreck (repeaters drop valuable modules/cargo) before resuming mining.
      if (!bot.docked) {
        ctx.log("combat", `Scavenging wrecks after engaging ${info.name}`);
        const looted = await scavengeWrecks(ctx);
        if (looted > 0) {
          ctx.log("scavenge", `Looted ${looted} item stack(s) from ${info.name} wreck`);
        }
      }
      return true;
    }
  }

  return false;
}

/**
 * Get out of a damaging POI (radiation/hazard) immediately so the ship stops
 * taking environmental damage while we plan the full return-home journey.
 * Travels to a station POI in the same system if one exists; otherwise jumps to
 * the first adjacent system. Best-effort — never throws.
 */
async function escapeHazardPoi(ctx: RoutineContext): Promise<void> {
  const { bot } = ctx;
  try {
    await bot.refreshLocation();
    await bot.refreshPOI();
    // Already somewhere safe (station/docked) — nothing to do.
    if (bot.docked) return;
    const { pois } = await getSystemInfo(ctx);
    const currentPoi = pois.find(p => p.id === bot.poi);
    if (currentPoi && isStationPoi(currentPoi)) return;
    const safePoi = pois.find(p => p.id !== bot.poi && isStationPoi(p));
    if (safePoi) {
      ctx.log("combat", `Escaping hazardous POI ${bot.poi} → safe POI ${safePoi.id} (stop radiation)`);
      const travelResp = await bot.exec("travel", { target_poi: safePoi.id });
      if (!travelResp.error) {
        bot.poi = safePoi.id;
        await ctx.sleep(2000);
        return;
      }
      ctx.log("warn", `Could not travel to safe POI ${safePoi.id}: ${travelResp.error?.message}`);
    }
    // No safe POI in system — jump to an adjacent system immediately.
    const sys = mapStore.getSystem(bot.system);
    const connections = sys?.connections || [];
    if (connections.length > 0) {
      const adjacent = connections[0].system_id;
      if (adjacent) {
        ctx.log("combat", `No safe POI in system — emergency jumping to adjacent ${adjacent} to escape hazard`);
        const jumpResp = await bot.exec("jump", { target_system: adjacent });
        if (jumpResp.error) {
          ctx.log("warn", `Emergency jump failed: ${jumpResp.error.message}`);
        } else {
          bot.system = adjacent;
          await ctx.sleep(2000);
        }
      }
    }
  } catch (e) {
    ctx.log("warn", `escapeHazardPoi failed: ${e}`);
  }
}

/**
 * Full-time shield/hull monitoring, run every loop iteration (including while
 * mining).
 *
 * Returns `true` when the hull has dropped to the flee threshold and the routine
 * must abandon the current target (the caller breaks out and lets the outer loop
 * navigate home / pick a new target). Returns `false` otherwise.
 *
 * CRITICAL: environmental damage (radiation, hazard zones, etc.) is NOT a battle.
 * The old code called `emergencyFleeSpam` for the hull-critical case, but that
 * helper bails out immediately when there is no battle — so a glass miner sitting
 * in a radiation field just kept mining while its hull was eaten away, until the
 * Emergency Warp Stabilizer fired at critical hull. We now only use the battle
 * flee when actually in battle; otherwise we return home and repair.
 */
async function fullTimeShieldMonitor(
  ctx: RoutineContext,
  settings: GlassMinerSettings,
): Promise<boolean> {
  if (!settings.enableFullTimeShieldMonitor) return false;

  const { bot } = ctx;
  await bot.refreshShip();

  // Hull is checked regardless of shields. A ship with no shield generator
  // (maxShield <= 0) must still flee/repair on low hull — the old code returned
  // early here and never checked the hull at all.
  const hullPct = bot.maxHull > 0 ? bot.hull / bot.maxHull : 1;
  const shieldPct = bot.maxShield > 0 ? bot.shield / bot.maxShield : 1;

  const shieldThreshold = settings.shieldMonitorThresholdPct / 100;
  const repairThreshold = settings.repairKitThresholdPct / 100;
  const fleeThreshold = settings.fleeSystemThresholdPct / 100;

  // Trigger the hazard-leave a little earlier than the configured flee threshold
  // so there is enough hull left to survive a delayed escape (radiation keeps
  // ticking while we travel to a safe POI / jump out). Never later than 40%.
  const effectiveFleeThreshold = Math.max(fleeThreshold, 0.4);
  if (hullPct <= effectiveFleeThreshold) {
    const hullRounded = Math.round(hullPct * 100);
    if (bot.isInBattle()) {
      ctx.log("combat", `🚨 Hull at ${hullRounded}% ≤ flee threshold (${settings.fleeSystemThresholdPct}%) — FLEEING BATTLE!`);
      const fled = await emergencyFleeSpam(ctx, `hull critical ${hullRounded}%`);
      return fled;
    }
    // No battle (environmental / hazard / radiation damage): get out of the
    // damaging POI first, then return home and repair instead of no-op fleeing.
    ctx.log("combat", `🚨 Hull at ${hullRounded}% ≤ flee threshold (${settings.fleeSystemThresholdPct}%) — LEAVING HAZARD / RETURNING HOME!`);
    await escapeHazardPoi(ctx);
    await checkHullAndRepair(ctx, {
      hullThresholdPct: settings.fleeSystemThresholdPct,
      logPrefix: "glass_miner",
      autoReturnHome: true,
    });
    return true;
  }

  if (bot.maxShield > 0 && shieldPct <= shieldThreshold) {
    ctx.log("combat", `🛡️ Shields at ${Math.round(shieldPct * 100)}% ≤ monitor threshold (${settings.shieldMonitorThresholdPct}%) — recharging`);
    await topUpShields(ctx, settings.shieldRechargePct / 100);
  }

  if (hullPct <= repairThreshold) {
    ctx.log("combat", `🛠️ Hull at ${Math.round(hullPct * 100)}% ≤ repair threshold (${settings.repairKitThresholdPct}%) — using repair kits`);
    await useRepairKits(ctx);
  }

  return false;
}

// ── Resupply ──────────────────────────────────────────────────
async function ensureGlassMinerResupply(ctx: RoutineContext): Promise<void> {
  const { bot } = ctx;
  const settings = await getGlassMinerSettings(bot.username);

  if (!bot.docked) {
    ctx.log("trade", "Not docked - cannot resupply");
    return;
  }

  if (settings.disableResupply) {
    ctx.log("trade", "Resupply disabled — skipping repair kits, shield charges, and warp devices");
  }

  await bot.refreshLocation();
  await bot.refreshCargo();

  const weapons = await getWeaponModules(ctx);
  ctx.log("debug", `Glass Miner resupply: detected ${weapons.length} weapons`);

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

  const currentAdvancedRepair = bot.inventory
    .filter(i => i.itemId.toLowerCase() === "advanced_repair_kit")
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
  const desiredAdvancedRepair = settings.desiredAdvancedRepairKits ?? 10;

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

    const advancedRepairToGet = Math.max(0, desiredAdvancedRepair - currentAdvancedRepair);
    if (advancedRepairToGet > 0) {
      const kitQty = Math.min(advancedRepairToGet, Math.floor(freeSpace / getItemSize("advanced_repair_kit")));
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

  // Stock fuel cells from faction storage up to the configured minimum.
  const minFuelCells = settings.minimumFuelCells ?? 0;
  if (!settings.disableResupply && minFuelCells > 0) {
    await bot.refreshCargo();
    let fuelInCargo = 0;
    for (const item of bot.inventory) {
      if (isFuelCellItem(item.itemId) && item.quantity > 0) fuelInCargo += item.quantity;
    }
    const cellsNeeded = minFuelCells - fuelInCargo;
    if (cellsNeeded > 0) {
      let freeSpace2 = Math.max(0, bot.cargoMax - (bot.cargo || 0));
      const tryWithdrawFuel = async (itemId: string, mult: number): Promise<boolean> => {
        const spacePer = getItemSize(itemId);
        const qty = Math.min(cellsNeeded * mult, Math.floor(freeSpace2 / spacePer));
        if (qty <= 0) return false;
        try {
          await bot.commands.spacemolt_storage.withdraw({ target: "faction", item_id: itemId, quantity: qty });
          ctx.log("trade", `Withdrew ${qty} ${itemId} from faction storage`);
          freeSpace2 -= qty * spacePer;
          return true;
        } catch {
          return false;
        }
      };
      if (!(await tryWithdrawFuel("military_fuel_cell", 1))) {
        if (!(await tryWithdrawFuel("premium_fuel_cell", 1))) {
          await tryWithdrawFuel("fuel_cell", 2);
        }
      }
    }
  }
}

// ── Glass Miner Routing Helpers ──────────────────────────────────

interface GalacticPos {
  x: number;
  y: number;
}

interface JumpResult {
  success: boolean;
  landedSystem: string;
  arrivalPos: GalacticPos | null;
  ticksTraveled: number;
}

/** Get the active route profiles for this bot (multi-select) */
function getActiveRouteProfiles(settings: GlassMinerSettings): GlassMinerRouteProfile[] {
  const names = (settings.activeRouteProfiles && settings.activeRouteProfiles.length > 0)
    ? settings.activeRouteProfiles
    : (settings.activeRouteProfile ? [settings.activeRouteProfile] : []);
  const result: GlassMinerRouteProfile[] = [];
  for (const name of names) {
    const prof = settings.routeProfiles.find(p => p.name === name);
    if (prof && !result.includes(prof)) result.push(prof);
  }
  return result;
}

/** Get the active route profile for this bot */
function getActiveRouteProfile(settings: GlassMinerSettings): GlassMinerRouteProfile | null {
  const profiles = getActiveRouteProfiles(settings);
  return profiles.length > 0 ? profiles[0] : null;
}

/** Resolve system ID from name or ID */
function resolveSystemId(systemRef: string): string | null {
  if (!systemRef) return null;
  // Try exact match first
  if (mapStore.getSystem(systemRef)) return systemRef;
  // Try case-insensitive match
  const normalized = systemRef.toLowerCase().replace(/_/g, ' ');
  for (const sys of mapStore.getSystems()) {
    const sysName = (sys.name || sys.id).toLowerCase().replace(/_/g, ' ');
    if (sysName === normalized) return sys.id;
    if (sys.id.toLowerCase() === normalized) return sys.id;
  }
  return null;
}

/** Get galactic position for a system */
function getSystemPosition(systemId: string): GalacticPos | null {
  const sys = mapStore.getSystem(systemId);
  if (!sys?.position) return null;
  return { x: sys.position.x, y: sys.position.y };
}

/** Calculate bearing from origin system to target system */
function calculateRouteBearing(originSystemId: string, targetSystemId: string): number | undefined {
  const originPos = getSystemPosition(originSystemId);
  const targetPos = getSystemPosition(targetSystemId);
  if (!originPos || !targetPos) return undefined;
  return calculateBearingToTarget(originPos.x, originPos.y, targetPos.x, targetPos.y);
}

/** Execute a pathfinder jump at a calculated bearing */
async function executePathfinderJump(
  ctx: RoutineContext,
  bearing: number,
  originPos: GalacticPos | null
): Promise<JumpResult> {
  const result = await executePathfinderJumpToBearing(ctx, bearing, originPos, {
    waitForCompletion: true,
    midTransitWaitMs: 30000, // Wait 30 seconds mid-transit to get away from origin
  });
  return {
    success: result.success,
    landedSystem: result.landedSystem,
    arrivalPos: result.arrivalPos,
    ticksTraveled: result.ticksTraveled,
  };
}

/** Navigate through a list of systems using regular jumps */
async function navigateRouteSystems(
  ctx: RoutineContext,
  systems: string[],
  settings: GlassMinerSettings,
  direction: "outbound" | "return"
): Promise<boolean> {
  const { bot } = ctx;
  const safetyOpts = {
    fuelThresholdPct: settings.refuelThreshold,
    hullThresholdPct: settings.repairThreshold,
    autoCloak: settings.enableCloak,
    skipBlacklist: false,
    isCombatBot: true,
    joinBattles: true,
  };

  for (const systemRef of systems) {
    const systemId = resolveSystemId(systemRef);
    if (!systemId) {
      ctx.log("error", `Could not resolve system: ${systemRef}`);
      return false;
    }
    if (bot.system === systemId) {
      ctx.log("travel", `Already in ${systemId} (${direction})`);
      continue;
    }
    ctx.log("travel", `Navigating to ${systemId} (${direction})...`);
    const arrived = await navigateToSystem(ctx, systemId, safetyOpts);
    if (!arrived) {
      ctx.log("error", `Failed to reach ${systemId} on ${direction} route`);
      return false;
    }
    // Check for threats after each jump
    await fullTimeShieldMonitor(ctx, settings);
    const threatHandled = await checkAndHandleNearbyThreats(ctx, settings);
    if (threatHandled) {
      ctx.log("combat", `Threat handled during ${direction} route, continuing...`);
    }
    await ctx.sleep(2000);
  }
  return true;
}

/** Travel to a specific POI in the current system */
async function travelToPoi(ctx: RoutineContext, poiId: string, poiName: string): Promise<boolean> {
  const { bot } = ctx;
  if (bot.poi === poiId) {
    ctx.log("travel", `Already at POI ${poiName} (${poiId})`);
    return true;
  }
  ctx.log("travel", `Traveling to POI ${poiName} (${poiId})...`);
  const travelResp = await bot.exec("travel", { target_poi: poiId });
  if (travelResp.error && !travelResp.error.message.includes("already")) {
    ctx.log("error", `Travel to POI failed: ${travelResp.error.message}`);
    return false;
  }
  bot.poi = poiId;
  await ctx.sleep(2000);
  return true;
}

// ── State Machine Types ────────────────────────────────────────
type GlassMinerState =
  | "STARTUP"
  | "AT_HOME_DEPOSIT"
  | "RESUPPLY"
  | "TRAVELING_OUTBOUND"
  | "PATHFINDER_JUMP"
  | "TRAVEL_TO_POI"
  | "MINING"
  | "RETURNING_HOME"
  | "PATHFINDER_RETURN"
  | "WAITING_REPLENISH"
  | "DEAD";

interface MinerStateData {
  state: GlassMinerState;
  activeRoute: GlassMinerRouteProfile | null;
  target: { systemId: string; poiId: string; resourceId: string; poiName: string } | null;
  miningType: MiningType;
  totalMiningPower: number;
  hasModulatedLaser: boolean;
  bypassPowerLimits: boolean;
  canMineHiddenRadioactive: boolean;
  canMineHiddenIce: boolean;
  fieldTestActive: boolean;
  forceReturnHome: boolean;
  routeCursor: number;
  passStartCursor: number;
  cachedModules: unknown[];
  miningCycle: number;
  session: any;
  depletionTarget: { systemId: string; poiId: string } | null;
}

// ── State Machine Helpers ──────────────────────────────────────
async function refreshLocationAndCargo(ctx: RoutineContext): Promise<void> {
  const { bot } = ctx;
  await bot.refreshLocation();
  await bot.refreshShip();
  await bot.refreshCargo();
  await getSystemInfo(ctx);
}

async function ensureCloaked(ctx: RoutineContext, cachedModules: unknown[]): Promise<void> {
  if (await hasCloakingModule(ctx, cachedModules)) {
    await enableCloakingIfPossible(ctx, cachedModules);
  }
}

/**
 * Calculate the desired quantities of consumable items the glass miner needs
 * to keep in cargo for the next mining run. Returns a map of itemId -> desiredQty.
 */
function calculateDesiredConsumables(settings: GlassMinerSettings, weapons: any[]): Map<string, number> {
  const desired = new Map<string, number>();

  // Repair kits
  desired.set("repair_kit", settings.desiredRepairKits ?? 12);
  desired.set("advanced_repair_kit", settings.desiredAdvancedRepairKits ?? 10);

  // Shield charges
  desired.set("shield_charge", settings.desiredShieldCharges ?? 20);

  // Emergency warp devices
  desired.set("emergency_warp_device", settings.desiredEmergencyWarpDevices ?? 3);

  // Ammo for each weapon type
  const weaponAmmoTypes = new Set<string>();
  for (const w of weapons) {
    if (w.ammoType && w.ammoType !== "none") {
      weaponAmmoTypes.add(w.ammoType);
    }
  }
  const desiredAmmoBoxes = settings.desiredAmmoBoxes ?? -1;
  for (const ammoType of weaponAmmoTypes) {
    const ammoIndex = catalogStore.getAmmoTypeIndex();
    const possibleAmmo = ammoIndex[ammoType] || [];
    if (possibleAmmo.length === 0) continue;

    const weaponsUsingThisAmmo = weapons.filter(w => w.ammoType === ammoType);
    const maxAmmoForType = weaponsUsingThisAmmo.length > 0
      ? Math.max(...weaponsUsingThisAmmo.map(w => w.maxAmmo || 0))
      : 0;
    let ammoToGet: number;
    if (maxAmmoForType > 50) {
      ammoToGet = 20;
    } else if (maxAmmoForType > 0) {
      ammoToGet = 40;
    } else {
      ammoToGet = 30;
    }
    if (desiredAmmoBoxes > 0) {
      ammoToGet = Math.min(ammoToGet, desiredAmmoBoxes);
    }
    // Use the first possible ammo as the representative
    desired.set(possibleAmmo[0], ammoToGet);
  }

  // Fuel cells (minimum to keep)
  const minFuelCells = settings.minimumFuelCells ?? 0;
  if (minFuelCells > 0) {
    desired.set("military_fuel_cell", minFuelCells);
    desired.set("premium_fuel_cell", minFuelCells);
    desired.set("fuel_cell", minFuelCells * 2);
  }

  return desired;
}

/**
 * Smart deposit: only deposit items that exceed our desired consumable quantities.
 * Uses bulk deposit (faction_deposit_items) for efficiency.
 */
async function smartDepositCargo(ctx: RoutineContext, settings: GlassMinerSettings): Promise<boolean> {
  const { bot } = ctx;
  
  // Get current cargo
  const cargoResp = await bot.exec("get_cargo");
  if (!cargoResp.result || typeof cargoResp.result !== "object") return false;

  const cResult = cargoResp.result as Record<string, unknown>;
  const cargoItems = (
    Array.isArray(cResult) ? cResult :
    Array.isArray(cResult.items) ? (cResult.items as Array<Record<string, unknown>>) :
    Array.isArray(cResult.cargo) ? (cResult.cargo as Array<Record<string, unknown>>) :
    []
  );

  // Get weapons to calculate ammo needs
  const weapons = await getWeaponModules(ctx);
  const desiredConsumables = calculateDesiredConsumables(settings, weapons);

  let depositedAny = false;
  let totalDeposited = 0;

  for (const item of cargoItems) {
    const itemId = (item.item_id as string) || "";
    const quantity = (item.quantity as number) || 0;
    if (!itemId || quantity <= 0) continue;

    const lower = itemId.toLowerCase();
    // Never deposit fuel/energy cells
    if (lower.includes("fuel") || lower.includes("energy_cell")) continue;

    // Check if this is a consumable we want to keep
    const desiredQty = desiredConsumables.get(itemId) ?? 0;
    const excess = quantity - desiredQty;
    
    if (excess <= 0) {
      ctx.log("trade", `Keeping ${quantity}x ${itemId} (need ${desiredQty})`);
      continue;
    }

    const displayName = (item.name as string) || itemId;
    // Bulk deposit excess to faction storage
    const fResp = await bot.exec("faction_deposit_items", { item_id: itemId, quantity: excess });
    if (!fResp.error) {
      ctx.log("trade", `Deposited ${excess}x ${displayName} to faction storage (kept ${desiredQty})`);
      depositedAny = true;
      totalDeposited += excess;
    } else {
      // Fallback to station storage
      const sResp = await bot.exec("deposit_items", { item_id: itemId, quantity: excess });
      if (!sResp.error) {
        ctx.log("trade", `Deposited ${excess}x ${displayName} to station storage (kept ${desiredQty})`);
        depositedAny = true;
        totalDeposited += excess;
      } else {
        ctx.log("warn", `Failed to deposit ${excess}x ${displayName}: ${sResp.error?.message}`);
      }
    }
  }

  if (depositedAny) {
    ctx.log("trade", `Smart deposit complete: ${totalDeposited} items deposited`);
    await bot.refreshCargo();
  }
  return depositedAny;
}

async function doResupply(ctx: RoutineContext, settings: GlassMinerSettings, cachedModules: unknown[]): Promise<void> {
  const { bot } = ctx;
  await ensureDocked(ctx);
  await collectFromStorage(ctx);
  await ensureGlassMinerResupply(ctx);
  await ensureAmmoLoaded(ctx, 5, 3, 1, 25);
  await tryRefuel(ctx, { skipApprovedCheck: true });
  await ensureUndocked(ctx);
  await ensureCloaked(ctx, cachedModules);
}

async function executeOutboundRoute(ctx: RoutineContext, settings: GlassMinerSettings, route: GlassMinerRouteProfile): Promise<boolean> {
  if (route.routeSystems && route.routeSystems.length > 0) {
    const success = await navigateRouteSystems(ctx, route.routeSystems, settings, "outbound");
    if (!success) {
      ctx.log("error", "Outbound route failed");
      return false;
    }
  }
  return true;
}

async function executePathfinderJumpOutbound(ctx: RoutineContext, settings: GlassMinerSettings, route: GlassMinerRouteProfile): Promise<boolean> {
  if (!route.usePathfinderJump || !route.pathfinderStartSystem || !route.pathfinderTargetSystem) {
    return true;
  }
  
  const startSystemId = resolveSystemId(route.pathfinderStartSystem);
  const targetSystemId = resolveSystemId(route.pathfinderTargetSystem);
  
  if (!startSystemId || !targetSystemId) {
    ctx.log("error", "Could not resolve pathfinder start/target systems");
    return false;
  }
  
  if (ctx.bot.system !== startSystemId) {
    const safetyOpts = {
      fuelThresholdPct: settings.refuelThreshold,
      hullThresholdPct: settings.repairThreshold,
      autoCloak: settings.enableCloak,
      skipBlacklist: false,
      isCombatBot: true,
      joinBattles: true,
    };
    const arrived = await navigateToSystem(ctx, startSystemId, safetyOpts);
    if (!arrived) {
      ctx.log("error", `Could not reach pathfinder start system ${startSystemId}`);
      return false;
    }
  }
  
  let bearing = route.pathfinderBearing;
  if (bearing === undefined) {
    bearing = calculateRouteBearing(startSystemId, targetSystemId);
    if (bearing === undefined) {
      ctx.log("error", "Could not calculate bearing for pathfinder jump");
      return false;
    }
    ctx.log("system", `Calculated bearing: ${bearing.toFixed(2)}° from ${startSystemId} to ${targetSystemId}`);
  }
  
  const originPos = getSystemPosition(startSystemId);
  ctx.log("system", `Executing pathfinder jump at bearing ${bearing.toFixed(2)}°...`);
  const jumpResult = await executePathfinderJump(ctx, bearing, originPos);
  
  if (!jumpResult.success) {
    ctx.log("error", "Pathfinder jump failed");
    return false;
  }
  
  ctx.log("system", `Pathfinder jump successful, landed in ${jumpResult.landedSystem}`);
  return true;
}

async function travelToTargetPoi(ctx: RoutineContext, target: { systemId: string; poiId: string; resourceId: string; poiName: string }, settings: GlassMinerSettings): Promise<boolean> {
  const { bot } = ctx;
  
  if (!settings.mineOnly && bot.system !== target.systemId) {
    const safetyOpts = {
      fuelThresholdPct: settings.refuelThreshold,
      hullThresholdPct: settings.repairThreshold,
      autoCloak: true,
      skipBlacklist: false,
      isCombatBot: true,
      joinBattles: true,
    };
    const arrived = await navigateToSystem(ctx, target.systemId, safetyOpts);
    if (!arrived) {
      ctx.log("error", `Could not reach ${target.systemId}`);
      return false;
    }
  }
  
  if (!settings.mineOnly && bot.poi !== target.poiId) {
    const travelResp = await bot.exec("travel", { target_poi: target.poiId });
    if (travelResp.error && !travelResp.error.message.includes("already")) {
      ctx.log("error", `Travel to POI failed: ${travelResp.error.message}`);
      return false;
    }
    bot.poi = target.poiId;
    await ctx.sleep(2000);
  }
  
  return true;
}

async function executeReturnRoute(ctx: RoutineContext, settings: GlassMinerSettings, route: GlassMinerRouteProfile | null): Promise<boolean> {
  const { bot } = ctx;
  const homeSystem = settings.systemOre || settings.system || settings.homeSystem;
  
  if (route && route.returnRouteSystems && route.returnRouteSystems.length > 0) {
    const routeSuccess = await navigateRouteSystems(ctx, route.returnRouteSystems, settings, "return");
    if (routeSuccess && homeSystem && bot.system === homeSystem) {
      return true;
    }
    if (!routeSuccess) {
      ctx.log("warn", "Return route failed — trying direct navigation to home");
    }
  }
  
  if (route && route.usePathfinderJump && route.pathfinderReturnStartSystem && route.pathfinderReturnTargetSystem) {
    const startSystemId = resolveSystemId(route.pathfinderReturnStartSystem);
    const targetSystemId = resolveSystemId(route.pathfinderReturnTargetSystem);
    
    if (startSystemId && targetSystemId) {
      if (bot.system !== startSystemId) {
        const safetyOpts = {
          fuelThresholdPct: 10,
          hullThresholdPct: settings.repairThreshold,
          autoCloak: settings.enableCloak,
          skipBlacklist: false,
          isCombatBot: true,
          joinBattles: true,
        };
        const arrived = await navigateToSystem(ctx, startSystemId, safetyOpts);
        if (!arrived) {
          ctx.log("error", `Could not reach pathfinder return start system ${startSystemId}`);
        }
      }
      
      if (bot.system === startSystemId) {
        let bearing = route.pathfinderReturnBearing;
        if (bearing === undefined) {
          bearing = calculateRouteBearing(startSystemId, targetSystemId);
        }
        
        if (bearing !== undefined) {
          const originPos = getSystemPosition(startSystemId);
          ctx.log("system", `Executing pathfinder return jump at bearing ${bearing.toFixed(2)}°...`);
          const jumpResult = await executePathfinderJump(ctx, bearing, originPos);
          if (jumpResult.success) {
            ctx.log("system", `Pathfinder return jump successful, landed in ${jumpResult.landedSystem}`);
          }
        }
      }
    }
  }
  
  if (homeSystem) {
    const safetyOpts = {
      fuelThresholdPct: 10,
      hullThresholdPct: settings.repairThreshold,
      autoCloak: true,
      skipBlacklist: false,
      isCombatBot: true,
      joinBattles: true,
    };
    const arrived = await navigateToSystem(ctx, homeSystem, safetyOpts);
    return arrived;
  }
  
  return false;
}

async function waitForReplenish(ctx: RoutineContext, settings: GlassMinerSettings, depletionTarget: { systemId: string; poiId: string }): Promise<void> {
  const waitMinutes = settings.depletionTimeoutMinutes;
  ctx.log("system", `Docked and waiting ${waitMinutes} min (Depletion Timeout) for the depleted POI to replenish before returning to ${depletionTarget.systemId}/${depletionTarget.poiId}`);
  await ctx.sleep(waitMinutes * 60 * 1000);
}

// ── Main Routine ──────────────────────────────────────────────
export const glassMinerRoutine: Routine = async function* (ctx: RoutineContext) {
  const { bot } = ctx;
  const settings = await getGlassMinerSettings(bot.username);
  
  ctx.log("info", `🔮 Glass Miner routine started for ${bot.username}`);
  ctx.log("info", `Settings: shieldRechargePct=${settings.shieldRechargePct}%, shieldMonitorThreshold=${settings.shieldMonitorThresholdPct}%, repairKitThreshold=${settings.repairKitThresholdPct}%, fleeSystemThreshold=${settings.fleeSystemThresholdPct}%`);
  ctx.log("info", `Combat: enabled=${settings.enableFighting}, fleeSpireMonolith=${settings.fleeFromSpireMonolith}, maxRepeaterTier=${settings.maxRepeaterTierToEngage}`);

  // Initialize state
  let stateData: MinerStateData = {
    state: "STARTUP",
    activeRoute: null,
    target: null,
    miningType: "ore",
    totalMiningPower: 0,
    hasModulatedLaser: false,
    bypassPowerLimits: false,
    canMineHiddenRadioactive: false,
    canMineHiddenIce: false,
    fieldTestActive: false,
    forceReturnHome: false,
    routeCursor: 0,
    passStartCursor: 0,
    cachedModules: [],
    miningCycle: 0,
    session: null,
    depletionTarget: null,
  };

  // Initial setup
  stateData.cachedModules = await cacheShipModules(ctx);
  stateData.fieldTestActive = await hasFieldTestMission(ctx);
  await ensureCloaked(ctx, stateData.cachedModules);

  // Get initial live location
  await refreshLocationAndCargo(ctx);

  // Detect active route on startup
  const activeRouteList = getActiveRouteProfiles(settings);
  const startupRouteIndex = activeRouteList.findIndex((r) => {
    const ts = r.pathfinderTargetSystem
      ? resolveSystemId(r.pathfinderTargetSystem)
      : (r.destinationSystem ? resolveSystemId(r.destinationSystem) : null);
    return !!ts && ts === bot.system;
  });
  if (startupRouteIndex >= 0) {
    stateData.routeCursor = startupRouteIndex;
    stateData.passStartCursor = startupRouteIndex;
    stateData.activeRoute = activeRouteList[startupRouteIndex];
    ctx.log("system", `Detected current system matches route "${stateData.activeRoute.name}" — using it`);
  } else if (activeRouteList.length > 0) {
    stateData.activeRoute = activeRouteList[0];
  }

  // Main state machine loop
  while (bot.state === "running") {
    const activeRouteList = getActiveRouteProfiles(settings);
    stateData.activeRoute = activeRouteList.length > 0
      ? activeRouteList[stateData.routeCursor % activeRouteList.length]
      : null;

    // Death check - runs every state
    const alive = await detectAndRecoverFromDeath(ctx);
    if (!alive) {
      stateData.state = "DEAD";
      await ctx.sleep(30000);
      continue;
    }

    // Continuous threat monitoring
    const threatHandled = await checkAndHandleNearbyThreats(ctx, settings);
    if (threatHandled) {
      await ctx.sleep(2000);
      continue;
    }

    // Continuous shield/hull monitoring
    if (await fullTimeShieldMonitor(ctx, settings)) {
      // Hull critical - monitor already fled/returned home
      await ctx.sleep(2000);
      continue;
    }

    // Fuel check - runs in all states except mining (handled separately)
    const fuelCellsInCargo = getCargoFuelCells(bot);
    if (!settings.mineOnly && fuelCellsInCargo.cells <= settings.returnHomeOnFuelCellsRemaining) {
      ctx.log("system", `Fuel cells low (${fuelCellsInCargo.cells} <= ${settings.returnHomeOnFuelCellsRemaining}) — returning home to resupply`);
      stateData.state = "RETURNING_HOME";
    }

    // State machine
    switch (stateData.state) {
      case "STARTUP": {
        // Determine where we are and what to do
        const homeSystem = settings.systemOre || settings.system || settings.homeSystem;
        const atHome = homeSystem && bot.system === homeSystem;
        
        if (atHome) {
          if (bot.cargo > 0) {
            ctx.log("system", `At home (${homeSystem}) with ${bot.cargo} cargo — depositing`);
            stateData.state = "AT_HOME_DEPOSIT";
          } else {
            ctx.log("system", `At home (${homeSystem}) with empty cargo — resupplying`);
            stateData.state = "RESUPPLY";
          }
        } else if (stateData.activeRoute) {
          const routeTargetSystem = stateData.activeRoute.pathfinderTargetSystem
            ? resolveSystemId(stateData.activeRoute.pathfinderTargetSystem)
            : (stateData.activeRoute.destinationSystem ? resolveSystemId(stateData.activeRoute.destinationSystem) : null);
          
          const atRouteTarget = !!routeTargetSystem && bot.system === routeTargetSystem;
          
          if (atRouteTarget) {
            // Already at target system - go to POI
            stateData.target = getRouteProfileTarget(settings, bot, stateData.activeRoute);
            if (stateData.target) {
              ctx.log("system", `At route target system — traveling to POI ${stateData.target.poiName}`);
              stateData.state = "TRAVEL_TO_POI";
            } else {
              ctx.log("warn", "At route target but no POI found — will search");
              stateData.state = "TRAVELING_OUTBOUND";
            }
          } else {
            // Need to travel outbound
            ctx.log("system", `Starting outbound route: ${stateData.activeRoute.name}`);
            stateData.state = "TRAVELING_OUTBOUND";
          }
        } else {
          // No route profile - use auto target finding (fallback)
          ctx.log("system", "No active route profile — using automatic target finding");
          stateData.state = "TRAVELING_OUTBOUND";
        }
        break;
      }

      case "AT_HOME_DEPOSIT": {
        await ensureDocked(ctx);
        // Smart deposit: keep consumables needed for next run, bulk deposit the rest
        await smartDepositCargo(ctx, settings);
        stateData.state = "RESUPPLY";
        break;
      }

      case "RESUPPLY": {
        await doResupply(ctx, settings, stateData.cachedModules);
        
        // After resupply, decide next action
        if (stateData.activeRoute) {
          const routeTargetSystem = stateData.activeRoute.pathfinderTargetSystem
            ? resolveSystemId(stateData.activeRoute.pathfinderTargetSystem)
            : (stateData.activeRoute.destinationSystem ? resolveSystemId(stateData.activeRoute.destinationSystem) : null);
          
          const atRouteTarget = !!routeTargetSystem && bot.system === routeTargetSystem;
          
          if (atRouteTarget) {
            stateData.target = getRouteProfileTarget(settings, bot, stateData.activeRoute);
            if (stateData.target) {
              stateData.state = "TRAVEL_TO_POI";
            } else {
              stateData.state = "TRAVELING_OUTBOUND";
            }
          } else {
            stateData.state = "TRAVELING_OUTBOUND";
          }
        } else {
          stateData.state = "TRAVELING_OUTBOUND";
        }
        break;
      }

      case "TRAVELING_OUTBOUND": {
        if (!stateData.activeRoute) {
          // No route - find target automatically
          await refreshLocationAndCargo(ctx);
          
          // Detect mining capabilities
          const detectedMiningType = await detectMiningType(ctx, stateData.cachedModules);
          stateData.miningType = settings.autoDetectMiningType ? (detectedMiningType || "ore") : settings.miningType;
          
          const deepCoreCap = await getDeepCoreCapability(ctx, stateData.fieldTestActive);
          stateData.hasModulatedLaser = await hasModulatedMiningLaser(ctx, stateData.cachedModules);
          const hasDampedHead = await hasDampedMiningHead(ctx, stateData.cachedModules);
          stateData.bypassPowerLimits = stateData.hasModulatedLaser || hasDampedHead;
          stateData.totalMiningPower = getTotalMiningPower(stateData.cachedModules);
          
          const radioactiveCap = getRadioactiveCapabilityCached(stateData.cachedModules);
          stateData.canMineHiddenRadioactive = stateData.miningType === "radioactive" && 
            (radioactiveCap.canMineHiddenRadioactive || 
             (radioactiveCap.canMineBasicRadioactive && await hasDeepCoreSurveyScanner(ctx)));
          stateData.canMineHiddenIce = stateData.miningType === "ice" && deepCoreCap.hasExtractor;
          
          const blacklist = getMiningBlacklist(bot, settings, bot.isCloaked);
          
          stateData.target = await findBestMiningTarget(
            ctx,
            settings,
            stateData.miningType,
            stateData.totalMiningPower,
            blacklist,
            stateData.canMineHiddenRadioactive,
            stateData.canMineHiddenIce,
            stateData.bypassPowerLimits,
            stateData.fieldTestActive,
            stateData.cachedModules,
            undefined
          );
          
          if (stateData.target) {
            ctx.log("mining", `Auto-found target: ${stateData.target.resourceId} at ${stateData.target.poiName} (${stateData.target.systemId})`);
            stateData.state = "TRAVEL_TO_POI";
          } else {
            ctx.log("mining", "No viable mining target found — waiting");
            await ctx.sleep(settings.deepSleepIntervalMin * 60 * 1000);
          }
        } else if (await executeOutboundRoute(ctx, settings, stateData.activeRoute)) {
          // Check if pathfinder jump is needed
          if (stateData.activeRoute.usePathfinderJump && stateData.activeRoute.pathfinderStartSystem && stateData.activeRoute.pathfinderTargetSystem) {
            stateData.state = "PATHFINDER_JUMP";
          } else {
            // At target system, go to POI
            stateData.target = getRouteProfileTarget(settings, bot, stateData.activeRoute);
            if (stateData.target) {
              stateData.state = "TRAVEL_TO_POI";
            } else {
              // Auto-find in current system
              const blacklist = getMiningBlacklist(bot, settings, bot.isCloaked);
              const detectedMiningType = await detectMiningType(ctx, stateData.cachedModules);
              stateData.miningType = settings.autoDetectMiningType ? (detectedMiningType || "ore") : settings.miningType;
              
              stateData.target = await findBestMiningTarget(
                ctx,
                settings,
                stateData.miningType,
                stateData.totalMiningPower,
                blacklist,
                stateData.canMineHiddenRadioactive,
                stateData.canMineHiddenIce,
                stateData.bypassPowerLimits,
                stateData.fieldTestActive,
                stateData.cachedModules,
                bot.system
              );
              
              if (stateData.target) {
                stateData.state = "TRAVEL_TO_POI";
              } else {
                ctx.log("mining", "No viable mining target in target system — waiting");
                await ctx.sleep(settings.deepSleepIntervalMin * 60 * 1000);
              }
            }
          }
        } else {
          // Outbound route failed
          await ctx.sleep(settings.deepSleepIntervalMin * 60 * 1000);
        }
        break;
      }

      case "PATHFINDER_JUMP": {
        yield "pathfinder_jump";
        if (stateData.activeRoute && await executePathfinderJumpOutbound(ctx, settings, stateData.activeRoute)) {
          stateData.target = getRouteProfileTarget(settings, bot, stateData.activeRoute);
          if (stateData.target) {
            stateData.state = "TRAVEL_TO_POI";
          } else {
            // Auto-find in current system after jump
            const blacklist = getMiningBlacklist(bot, settings, bot.isCloaked);
            const detectedMiningType = await detectMiningType(ctx, stateData.cachedModules);
            stateData.miningType = settings.autoDetectMiningType ? (detectedMiningType || "ore") : settings.miningType;
            
            stateData.target = await findBestMiningTarget(
              ctx,
              settings,
              stateData.miningType,
              stateData.totalMiningPower,
              blacklist,
              stateData.canMineHiddenRadioactive,
              stateData.canMineHiddenIce,
              stateData.bypassPowerLimits,
              stateData.fieldTestActive,
              stateData.cachedModules,
              bot.system
            );
            
            if (stateData.target) {
              stateData.state = "TRAVEL_TO_POI";
            } else {
              ctx.log("mining", "No viable mining target after pathfinder jump — waiting");
              await ctx.sleep(settings.deepSleepIntervalMin * 60 * 1000);
            }
          }
        } else {
          await ctx.sleep(settings.deepSleepIntervalMin * 60 * 1000);
        }
        break;
      }

      case "TRAVEL_TO_POI": {
        if (stateData.target && await travelToTargetPoi(ctx, stateData.target, settings)) {
          // Detect mining type if not already set
          if (stateData.miningType === "ore" && settings.autoDetectMiningType) {
            const detectedMiningType = await detectMiningType(ctx, stateData.cachedModules);
            stateData.miningType = detectedMiningType || "ore";
          }
          
          // Start mining session
          const sysData = mapStore.getSystem(stateData.target.systemId);
          stateData.session = createMiningSession({
            botUsername: bot.username,
            miningType: stateData.miningType,
            targetResourceId: stateData.target.resourceId,
            targetResourceName: stateData.target.resourceId,
            targetSystemId: stateData.target.systemId,
            targetSystemName: sysData?.name || stateData.target.systemId,
            targetPoiId: stateData.target.poiId,
            targetPoiName: stateData.target.poiName,
            homeSystem: settings.homeSystem,
            isQuotaDriven: false,
          });
          await startMiningSession(stateData.session);
          
          if (settings.enableCoordination) {
            registerCoordinationTarget(bot.username, stateData.target.systemId, stateData.target.poiId);
          }
          
          stateData.miningCycle = 0;
          stateData.state = "MINING";
        } else {
          ctx.log("error", "Failed to travel to target POI");
          await ctx.sleep(10000);
        }
        break;
      }

      case "MINING": {
        if (!stateData.target) {
          stateData.state = "STARTUP";
          break;
        }
        
        stateData.miningCycle++;
        
        // Check cargo
        await bot.refreshCargo();
        const cargoPct = bot.cargoMax > 0 ? (bot.cargo / bot.cargoMax) * 100 : 0;
        if (cargoPct >= settings.cargoThreshold || (settings.stayOutUntilFull && cargoPct >= 95)) {
          ctx.log("mining", `Cargo full (${cargoPct.toFixed(1)}%) — ending mining session`);
          stateData.state = "RETURNING_HOME";
          break;
        }
        
        // Mine
        yield "mine";
        ctx.log("mining", `Mining cycle #${stateData.miningCycle} - ${stateData.target.resourceId}`);
        
        const mineResp = await runLibCommand(bot.commands.spacemolt.mine());
        
        // Check for battle notifications
        if (mineResp.notifications && Array.isArray(mineResp.notifications)) {
          const battleState: BattleState = {
            inBattle: false,
            battleId: null,
            battleStartTick: null,
            lastHitTick: null,
            isFleeing: false,
          };
          const battleDetected = await handleBattleNotifications(ctx, mineResp.notifications, battleState);
          if (battleDetected) {
            ctx.log("combat", "Battle detected while mining - engaging!");
            broadcastGlassMinerHelpRequest(ctx);
          }
        }
        
        if (mineResp.error) {
          const errMsg = mineResp.error.message.toLowerCase();
          if (mineResp.error.code === "battle_interrupt" || errMsg.includes("interrupted by battle") || errMsg.includes("interrupted by combat")) {
            ctx.log("combat", `Mine interrupted by battle! ${mineResp.error.message} - engaging!`);
            continue;
          }
          
          if (errMsg.includes("depleted") || errMsg.includes("empty") || errMsg.includes("no more")) {
            ctx.log("mining", `Deposit depleted — ending session`);
            stateData.forceReturnHome = true;
            stateData.depletionTarget = { systemId: stateData.target.systemId, poiId: stateData.target.poiId };
            stateData.state = "RETURNING_HOME";
            break;
          }
          if (errMsg.includes("too sparse") || errMsg.includes("deposit_too_sparse")) {
            ctx.log("error", "Deposit too sparse for current mining array — equipment power exceeds deposit density");
            stateData.forceReturnHome = true;
            stateData.depletionTarget = { systemId: stateData.target.systemId, poiId: stateData.target.poiId };
            stateData.state = "RETURNING_HOME";
            break;
          }
          ctx.log("error", `Mine failed: ${mineResp.error.message}`);
          await ctx.sleep(5000);
          continue;
        }
        
        // Parse and log mining result
        let { oreId, oreName } = parseOreFromMineResult(mineResp.result);
        const cargoDelta = parseOreFromCargoDelta(mineResp.result, bot.inventory, stateData.target.resourceId);
        
        if (!oreId && mineResp.result && typeof mineResp.result === "object") {
          const raw = mineResp.result as Record<string, unknown>;
          const keys = Object.keys(raw);
          const nested = raw.details && typeof raw.details === "object"
            ? Object.keys(raw.details as Record<string, unknown>)
            : null;
          ctx.log("debug", `parseOreFromMineResult found no ore: topKeys=${keys.join(",")}${nested ? ` detailsKeys=${nested.join(",")}` : ""}`);
          
          if (cargoDelta.oreId) {
            ctx.log("debug", `parseOreFromCargoDelta recovered ore: ${cargoDelta.oreId}`);
            oreId = cargoDelta.oreId;
            oreName = cargoDelta.oreName || cargoDelta.oreId;
          }
        }
        
        if (mineResp.result && typeof mineResp.result === "object") {
          const result = mineResp.result as Record<string, unknown>;
          const responseData = (result.details as Record<string, unknown>) || result;
          const explicitQty = (responseData.quantity as number) ?? (responseData.amount as number);
          const quantity = (explicitQty != null && explicitQty > 0)
            ? explicitQty
            : (cargoDelta.oreId && cargoDelta.quantity > 0 ? cargoDelta.quantity : 1);
          const richness = (responseData.richness as number) ?? 0;
          const resourceType = (responseData.resource_type as string) ?? (responseData.type as string) ?? "";
          const poiName = (typeof responseData.poi_name === "string" ? responseData.poi_name : undefined) ?? (typeof responseData.location === "string" ? responseData.location : undefined) ?? stateData.target.poiName ?? "";
          
          const summaryParts = [`Mined ${quantity}x ${oreName || "unknown"}`];
          if (poiName) summaryParts.push(`@ ${poiName}`);
          if (richness > 0) summaryParts.push(`[richness: ${richness}]`);
          if (resourceType) summaryParts.push(`[type: ${resourceType}]`);
          if (oreId && oreId !== oreName) summaryParts.push(`[id: ${oreId}]`);
          
          ctx.log("mining", `${summaryParts.join(" ")}`);
          
          const xpGained = responseData.xp_gained as Record<string, number> | undefined;
          if (xpGained && Object.keys(xpGained).length > 0) {
            const xpParts = Object.entries(xpGained)
              .map(([skill, amount]) => `${skill}: +${amount}`)
              .join(", ");
            ctx.log("mining", `Skill XP gained: ${xpParts}`);
          }
        } else if (oreId) {
          ctx.log("mining", `Mined ${oreName}`);
        }
        
        if (oreId && bot.poi) {
          mapStore.recordMiningYield(bot.system, bot.poi, { item_id: oreId, name: oreName });
          bot.stats.totalMined++;
          
          const activeJettisonList = getJettisonListForMiningType(settings, stateData.miningType);
          if (activeJettisonList.includes(oreId)) {
            ctx.log("mining", `Jettisoning unwanted ${oreId}`);
            await bot.exec("jettison", { item_id: oreId, quantity: bot.inventory.find(i => i.itemId === oreId)?.quantity || 1 });
          }
        }
        
        await updateMiningSession(bot.username, { cyclesMined: stateData.miningCycle });
        if (oreId) {
          await updateMiningSession(bot.username, { 
            resourcesMined: { [oreId]: (stateData.session.resourcesMined[oreId] || 0) + 1 }
          });
        }
        
        await ctx.sleep(2000);
        break;
      }

      case "RETURNING_HOME": {
        await completeMiningSession(bot.username);
        if (stateData.target) {
          unregisterCoordinationTarget(bot.username, stateData.target.systemId, stateData.target.poiId);
        }
        
        if (stateData.forceReturnHome) {
          stateData.forceReturnHome = false;
          const homeSystem = settings.systemOre || settings.system || settings.homeSystem;
          
          if (homeSystem && !settings.mineOnly) {
            // Execute return route / pathfinder return
            yield "pathfinder_return_jump";
            const returned = await executeReturnRoute(ctx, settings, stateData.activeRoute);
            
            if (returned && bot.system === homeSystem) {
              await ensureDocked(ctx);
              await depositNonFuelCargo(ctx);
              await collectFromStorage(ctx);
              await ensureGlassMinerResupply(ctx);
              await ensureAmmoLoaded(ctx, 5, 3, 1, 25);
              await tryRefuel(ctx, { skipApprovedCheck: true });
              
              // Wait for replenish while docked
              if (stateData.depletionTarget) {
                await waitForReplenish(ctx, settings, stateData.depletionTarget);
              }
              
              // Check fuel after wait
              await bot.refreshShip();
              const postWaitFuelPct = bot.maxFuel > 0 ? (bot.fuel / bot.maxFuel) * 100 : 100;
              if (postWaitFuelPct <= settings.refuelThreshold) {
                ctx.log("warn", `Fuel still at ${postWaitFuelPct.toFixed(1)}% after docked refuel — staying docked`);
                stateData.state = "WAITING_REPLENISH";
                break;
              }
              
              await ensureUndocked(ctx);
              await ensureCloaked(ctx, stateData.cachedModules);
              
              // Advance route cursor for multi-select
              if (activeRouteList.length > 1) {
                stateData.routeCursor = (stateData.routeCursor + 1) % activeRouteList.length;
                stateData.passStartCursor = stateData.routeCursor;
              }
              
              stateData.depletionTarget = null;
              stateData.state = "STARTUP";
            } else {
              // Couldn't reach home, still wait out depletion timer
              if (stateData.depletionTarget) {
                await waitForReplenish(ctx, settings, stateData.depletionTarget);
              }
              stateData.depletionTarget = null;
              stateData.state = "STARTUP";
            }
          } else if (!homeSystem) {
            ctx.log("warn", "No home system configured — waiting for POI to replenish");
            if (stateData.depletionTarget) {
              await waitForReplenish(ctx, settings, stateData.depletionTarget);
            }
            stateData.depletionTarget = null;
            stateData.state = "STARTUP";
          }
        } else {
          // Normal cargo-full return
          yield "return_home";
          const returned = await executeReturnRoute(ctx, settings, stateData.activeRoute);
          
          if (returned) {
            const homeSystem = settings.systemOre || settings.system || settings.homeSystem;
            if (homeSystem && bot.system === homeSystem) {
              await ensureDocked(ctx);
              await depositNonFuelCargo(ctx);
              await collectFromStorage(ctx);
              await ensureGlassMinerResupply(ctx);
              await ensureAmmoLoaded(ctx, 5, 3, 1, 25);
              await ensureUndocked(ctx);
              await ensureCloaked(ctx, stateData.cachedModules);
            }
          }
          
          // Advance route cursor for multi-select
          if (activeRouteList.length > 1) {
            stateData.routeCursor = (stateData.routeCursor + 1) % activeRouteList.length;
            stateData.passStartCursor = stateData.routeCursor;
          }
          
          stateData.state = "STARTUP";
        }
        break;
      }

      case "WAITING_REPLENISH": {
        // Just wait docked, refuel will be retried on next loop
        await ctx.sleep(60000);
        break;
      }

      case "DEAD": {
        await ctx.sleep(30000);
        stateData.state = "STARTUP";
        break;
      }
    }
  }
};

export default glassMinerRoutine;