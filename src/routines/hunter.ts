/**
 * Hunter routine â€” patrols a system hunting pirate NPCs for bounties and loot.
 *
 * Modes:
 *   - roam_systems: Navigate to configured patrol system, or find nearest huntable system
 *   - roam_system: Stay in current system and patrol POIs
 *   - stationary: Stay in one POI, wait for targets
 *   - patrol_systems: Cycle through a configured list of systems
 *   - cycle_patrols: Cycle through named patrol profiles
 *   - patrol_radius: Patrol all systems within X jumps of a pirate base system
 *   - creature_farm: Farm creatures across a Hunter Patrol Profile's systems
 *   - creature_farm_random: Farm creatures across randomly selected systems
 *   - hunt_big_creatures: Hunt known large creatures (Cloudwhale, Molt Leviathan,
 *     Rainbow Leviathan) using explorer wildlife data. Targets the closest known
 *     big creature, falls back to random creature farm when none are known.
 *   - repeater_hunter: Hunt repeater NPCs using a custom route (entrance/loop/exit
 *     with optional pathfinder jumps) or, when repeaterHunterUsePatrolProfile is
 *     enabled, across a Hunter Patrol Profile's patrolSystems using normal jump-gate
 *     routing only (no pathfinder). When attacked without engaging a local repeater,
 *     roams the system's POIs looting the repeater wrecks before continuing.
 *   - fleet_arena: Stay in the current POI and do nothing until the fleet enters battle
 *   - pvp: Camp a single system POI (never move) and send an attack command every
 *          tick at a configured target player (hunter.targetPlayer / per-bot override)
 *
 * Modes:
 *   - boarding: Hunt pirates as usual, but when a target's shields drop below
 *          boardingShieldThreshold and the ship has boarding capability + marines,
 *          enter the board stance (committing boardingMarines) instead of firing
 *          to destruction. Monitors the boarding operation to completion.
 *
 * Loop:
 *   1. Navigate to configured patrol system
 *   2. Visit each POI looking for pirate targets (boarding mode includes
 *      station POIs, so pirate stations on the jump-in point are checked too)
 *   3. Scan -> engage -> loot each target
 *   4. Flee and dock if hull drops below flee threshold
 *   5. Post-patrol: complete missions, accept new missions,
 *      insure ship, refuel, repair
 *
 * Combat stances:
 *   - Fire   (default): 100% damage dealt â€” ALWAYS used
 *   - No Brace: Never blocks firing to recover shields (missile ships would use this)
 *   - No Retreat: Stay at engaged range, never move to inner/mid/outer (moving costs damage ticks)
 *   - Flee   (hull critical): auto-retreat â€” triggers when hull <= fleeThreshold
 *
 * Settings (data/settings.json under "hunter"):
 *   system          â€” system ID to patrol (default: current system)
 *   refuelThreshold â€” fuel % to trigger refuel stop (default: 40)
 *   repairThreshold â€” hull % to abort patrol and dock (default: 30)
 *   fleeThreshold   â€” hull % to flee an active fight (default: 20)
 *   shieldRechargePct â€” post-battle shield % to top up to with shield_charge items (default: 80)
  *   desiredShieldCharges â€” how many shield_charge the bot tries to keep stocked (default: 20)
  *   desiredRepairKits    â€” how many repair kits (advanced + regular) the bot tries to keep stocked (default: 12)
  *   desiredFuelCells     â€” how many fuel cells the bot tries to keep stocked (-1 = fill cargo, default: -1)
  *   Auto-uses repair kits (advanced_repair_kit preferred, then repair_kit) from cargo after fights when hull deficit > 100
 *   onlyNPCs        â€” only attack NPC pirates, never players (default: true)
 *   ignorePirates    â€” never attack pirates (creatures only); intended for
 *                     creature-farm hunter bots that operate in pirate strongholds
 *                     and must avoid station reputation penalties (default: false)
 *   ammoReloadAbsoluteThreshold â€” ammo count to reload when weapon has â‰¤50 total ammo (default: 1; 0 = only reload when empty, avoids wasting a round on small magazines)
 *   ammoReloadPercentThreshold â€” % of max ammo to reload when weapon has >50 total ammo (default: 25)
 *   pirateBaseSystem â€” system ID for patrol_radius mode (default: "" - currently configured base)
 *   patrolRadius    â€” max jumps from pirate base for patrol_radius mode (default: 5)
 *   cloakOnStart    â€” stay cloaked until attack command, then re-cloak after battle (default: false)
 *   meatShield      â€” enter/continue battles even with no weapons/ammo instead of aborting to resupply (default: false)
 *   stopOnDeath     â€” stop the routine on death instead of respawning into a new hunt (default: false)
 *   combatDebug     â€” log all raw battle JSON to data/logs/combat_debug/{botName}_combat_debug.log (default: false)
*   targetRandomly  â€” shuffle target order each scan (default: false)
*   repeaterHunterUsePatrolProfile â€” when true, repeater_hunter uses the assigned
*                     Hunter Patrol Profile's patrolSystems as a simple loop with
*                     normal jump-gate routing only (no pathfinder jumps, no entrance/
*                     exit segments). Requires hunter.hunterPatrols and
*                     hunter.botHunterPatrolAssignments configured (default: false)
*
* Fleet/Arena mode settings (mode = "fleet_arena"; legacy "fleet" is accepted):
 *   fleetIdlePollSeconds      â€” standby tick length in seconds (default: 2)
 *   fleetBattleConfirmSeconds â€” get_battle_status fallback poll interval, in case a
 *                               battle push event is missed (default: 10, 0 = push only)
 *   fleetFightPlayers         â€” fight players too, since the fleet leader picked the
 *                               target (default: true; false = honour onlyNPCs and flee players)
 *   fleetUndockToFight        â€” undock when a battle starts while docked (default: true)
 *   fleetRefuelThreshold      â€” fuel % at which a wingman tops itself up from cargo
 *                               fuel cells while standing by (0 = use refuelThreshold;
 *                               default: refuelThreshold). Stops a follower from
 *                               stalling the whole fleet at the next jump.
 *   fleetMfcTarget            â€” military_fuel_cell count a docked wingman keeps
 *                               restocked from faction storage (default: 10, 0 = skip).
 *
 * Fleet fuel/refuel coordination (non-API bot chat channel, channel "fleet"):
 *   Members broadcast tank fuel + MFC reserve; the primary (e.g. the boarding
 *   hunter) docks the whole fleet for a low wingman before it jumps, and each
 *   member refuels/restocks itself (a fleet dock docks everyone, but the refuel
 *   command is per-ship).
 *   boardingEnabled          â€” when true, the hunter switches to boarding stance on eligible targets with low shields instead of killing them (default: false)
 *   boardingShieldThreshold   â€” shield % at or below which to attempt boarding (default: 5)
 *   boardingMarines           â€” marines to commit to the board stance (0 = all fit marines on board; default: 0)
 *   boardingShieldChargePct   â€” when in boarding mode, reserve this % of cargo capacity for shield_charge items (default: 0 = use normal desiredShieldCharges logic)
 *   boardingBraceOnRetreat    â€” switch to brace stance while retreating from a stronghold after clearing all pirates (default: false)
 *   boardingPrizeDestination  â€” optional per-profile prize destination for boarding mode
 */

import type { Routine, RoutineContext } from "../bot.js";
import { mapStore } from "../mapstore.js";
import { catalogStore } from "../catalogstore.js";
import { botChatChannel } from "../bot_chat_channel.js";
import { getEffectiveSystemBlacklist } from "../web/server.js";
import { writeSettings, isCombatDebugEnabled, getGlobalHomeBase } from "./common.js";
import { combatDebugLog } from "../debug.js";
import { boardingClaims, BOARDING_CLAIM_TTL_MS, pickUnclaimedBoardingTarget } from "../boardingCooperation.js";
import { creatureKillStore } from "../creaturekillstore.js";
import { wildlifeStore, type WildlifeDetail, normalizeCreatureName } from "../wildlivestore.js";
import {
  findStation,
  isStationPoi,
  getSystemInfo,
  collectFromStorage,
  ensureDocked,
  ensureUndocked,
  tryRefuel,
  repairShip,
  treatPersonnel,
  recruitPersonnel,
  ensureFueledEx,
  type FuelCheckOutcome,
  navigateToSystem,
  fetchSecurityLevel,
  scavengeWrecks,
  depositNonFuelCargo,
  ensureInsured,
  detectAndRecoverFromDeath,
  getModProfile,
  ensureModsFitted,
  readSettings,
  logStatus,
  getBattleStatus,
  type BattleState,
  handleBattleNotifications,
   checkAndFleeFromBattle,
   checkAndFleeFromBattlePolice,
  checkBattleAfterCommand,
  getItemSize,
  topUpShields,
  useRepairKits,
  acquireFuelCellsAndRefuel,
  getFuelCellFuelValue,
  parseWrecks,
} from "./common.js";

import type { Bot } from "../bot.js";
import { fleetStatus, fleetDock, fleetUndock, fleetLeave, isFleetLeader } from "./fleet.js";
import type { PirateTier, NearbyEntity } from "./battle.js";
import type { BattleStatus, PrizeInfo } from "../types/game.js";
import { executePathfinderJumpToBearing } from "./pathfinder.js";
import { travelToSystemSmart, buildFrontierTravelConfig } from "./frontierTravel.js";
import {
  parseNearby,
  isPirateTarget,
  isCreatureTarget,
  isCreatureName,
  isRepeaterTarget,
  isRepeaterName,
  isRepeaterSpoolName,
  ensureAmmoLoaded,
  engageTarget,
  analyzeExistingBattle,
  fightFreshBattle,
  fightJoinedBattle,
  getWeaponModules,
  emergencyFleeSpam,
  waitForNextBattleTick,
  recloakAfterBattle,
  ensureCloakedIfNeeded,
  detectBoardingHunterInBattle,
  checkAndFleeFromMultiSideBattle,
} from "./battle.js";



async function checkFleeThresholdAndHandleFleet(ctx: RoutineContext, settings: ReturnType<typeof getHunterSettings>): Promise<boolean> {
  const hullPct = ctx.bot.maxHull > 0 ? Math.round((ctx.bot.hull / ctx.bot.maxHull) * 100) : 100;
  if (hullPct > settings.fleeThreshold) return false;

  ctx.log("emergency", `🚨 Hull critical (${hullPct}% ≤ ${settings.fleeThreshold}%) — fleeing and returning home.`);

  try {
    const status = await fleetStatus(ctx);
    if (status?.in_fleet) {
      const amILeader = isFleetLeader(status, ctx.bot.username);
      if (amILeader) {
        await fleetDock(ctx);
      } else {
        await fleetLeave(ctx);
      }
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    ctx.log("debug", `Fleet status check failed during flee (${msg}) — proceeding with return home`);
  }

  const bot = ctx.bot as unknown as { _state: string; _abortController: AbortController | null };
  if (bot._state === "running") {
    bot._state = "stopping";
    bot._abortController?.abort();
  }

  const botName = ctx.bot.username;
  setTimeout(() => {
    void (async () => {
      try {
        const { handleStart, getBot } = await import("../botmanager.js");
        const target = getBot(botName);
        if (!target) return;
        if (target.state === "running") return;
        await handleStart({ type: "start", bot: botName, routine: "return_home" });
      } catch {}
    })();
  }, 1000);

  return true;
}


async function ensureObservationSubscribed(): Promise<void> {
      // Intentionally left empty - observation subscription replaced with polling
    }

async function resubscribeObservationAfterMove(bot: Bot): Promise<void> {
     bot.clearObservationState();
   }

function isStationEntity(e: NearbyEntity): boolean {
  return e.type.toLowerCase() === "station";
}

function buildEmpireNpcNameSet(nearbyResult: unknown): Set<string> {
  const set = new Set<string>();
  const r = nearbyResult as Record<string, unknown> | null;
  const arr = Array.isArray(r?.empire_npcs) ? r!.empire_npcs as Array<Record<string, unknown>> : [];
  for (const npc of arr) {
    const n = String(npc.name || npc.username || npc.id || npc.player_id || "").toLowerCase().trim();
    if (n) set.add(n);
  }
  // Also treat the dedicated npcs/players arrays? Empire NPCs sometimes listed under npcs
  const npcs = Array.isArray(r?.npcs) ? r!.npcs as Array<Record<string, unknown>> : [];
  for (const npc of npcs) {
    const n = String(npc.name || npc.username || npc.id || "").toLowerCase().trim();
    if (n && (npc.type === "empire_npc" || npc.is_empire_npc)) set.add(n);
  }
  return set;
}

function isEmpireNpcTarget(entity: NearbyEntity, nearbyResult: unknown): boolean {
  const name = (entity.name || "").toLowerCase().trim();
  if (!name) return false;
  // Name-based police/empire NPC detection
  if (name.startsWith("[police]") || name.startsWith("[customs]") || name.includes("police") || name.includes("customs") || name.includes("pact enforcer") || name.includes("rim ranger") || name.includes("pact border")) return true;
  // Empire NPC schema check
  const set = buildEmpireNpcNameSet(nearbyResult);
  if (set.has(name)) return true;
  // NPC flag check: if it's an NPC but not a pirate/creature, treat as empire NPC
  if (entity.isNPC && !entity.isPirate && !(entity as any).isCreature) {
    // Could be a real pest? Pirates/creatures handled separately; an NPC that isn't
    // pirate/creature and shows up in empire schema is empire. If name in empire set already caught.
  }
  return false;
}

async function getObservationOrNearby(bot: Bot): Promise<{ result: unknown; isObservation: boolean }> {
      const resp = await bot.exec("get_nearby");
      if (resp.result) {
        const r = resp.result as Record<string, unknown>;
        const prizesFromPrizes = Array.isArray(r.prizes) ? r.prizes : [];
        const prizesFromNearby = Array.isArray(r.nearby_prizes) ? r.nearby_prizes : [];
        const allPrizes = prizesFromPrizes.length > 0 ? prizesFromPrizes : prizesFromNearby;
        const prizeSummary = allPrizes.map(p => `prize_id=${p.prize_id} ship_id=${p.ship_id} status=${p.status} ship=${p.ship_name || p.ship_class}`).join(" | ") || "no prizes";
        bot.log("debug", `[get_nearby] poi=${r.poi_id || bot.poi} prizes=${allPrizes.length}: ${prizeSummary}`);
      }
      return { result: resp.result, isObservation: false };
    }

function getObservationDebugLine(bot: Bot): string {
     return "observation: disabled (using polling)";
   }


function prioritizeLeviathans(creatures: NearbyEntity[]): NearbyEntity[] {
  if (!creatures.length) return creatures;
  const prioritized = creatures.filter(e => isLeviathanCreature(e.name, e.species));
  const rest = creatures.filter(e => !isLeviathanCreature(e.name, e.species));
  return [...prioritized, ...rest];
}

function prioritizeBigCreatures(creatures: NearbyEntity[]): NearbyEntity[] {
  if (!creatures.length) return creatures;
  const big = creatures.filter(e => isBigCreature(e.name));
  const leviathans = creatures.filter(e => !isBigCreature(e.name) && isLeviathanCreature(e.name, e.species));
  const rest = creatures.filter(e => !isBigCreature(e.name) && !isLeviathanCreature(e.name, e.species));
  return [...big, ...leviathans, ...rest];
}

/**
 * Returns true if a creature is a leviathan (worth a coordinated multi-hunter
 * assist). Everything else dies to a single hunter shot, so pulling in extra
 * hunters just splits the loot at the choke-point bottlenecks.
 *
 * Currently only Rainbow Leviathan spawns, but the match is generic so any
 * future leviathan variant is still coordinated.
 */
function isLeviathanCreature(name: string | undefined, species?: string): boolean {
  if (name && name.toLowerCase().includes("leviathan")) return true;
  if (species && species.toLowerCase().includes("leviathan")) return true;
  return false;
}

/**
 * Returns true if a creature is one of the big creatures that require care to
 * engage: Cloudwhale, Molt Leviathan, Rainbow Leviathan. They are prioritised
 * as targets rather than avoided — the ship-tier based avoid/flee detection was
 * removed because it misdetected high-tier ships and made hunters flee from
 * creatures they could easily kill.
 */
function isBigCreature(name: string | undefined): boolean {
  if (!name) return false;
  const lower = name.toLowerCase();
  return lower.includes("cloudwhale") || lower.includes("leviathan");
}

/**
 * Returns true if a creature has been branded by another faction/ranch.
 * Branded creatures must NEVER be attacked — the branding marker lives in the
 * creature's display name (not the hex id), so we check the name before picking
 * the id to attack. Future game updates may impose penalties for killing branded
 * livestock, so we skip them everywhere today.
 *
 * Detection covers two name formats:
 *   1. The word "BRANDED" in the name — e.g. "[RNC] BRANDED Belt-Grazer"
 *   2. A faction-tag prefix like "[RNC] " where the stripped name is a known
 *      creature species — e.g. "[RNC] Belt-Grazer" (only true when the
 *      de-tagged name is a known creature, so player ships with faction tags
 *      like "[POLICE]" are not false-positives).
 */
function isBrandedCreature(name: string | undefined): boolean {
  if (!name) return false;
  const lower = name.toLowerCase();
  // Format 1: "BRANDED" keyword in the name
  if (lower.includes("branded")) return true;
  // Format 2: faction-tag prefix "[TAG] SpeciesName" — only branded if the
  // stripped name is a known creature (avoids false positives on players).
  const tagMatch = name.match(/^\[[^\]]+\]\s*(.*)/);
  if (tagMatch) {
    const stripped = tagMatch[1].trim();
    if (stripped && isCreatureName(stripped)) return true;
  }
  return false;
}

/**
 * Returns true if a creature is protected and must NEVER be attacked.
 *
 * Any creature whose name contains "hatchling", "calf", "young", or "juvenile"
 * is protected — this blanket rule covers Cloudwhale Calves,
 * Molt/Rainbow/Hoarfrost Leviathan Hatchlings, young and juvenile variants of
 * any species, and any future young-of-species names. Killing young/juvenile
 * creatures prevents the adult from ever spawning, and they drop poor loot.
 * This is checked at target-selection time (pickCreatureTargets / big creature
 * hunt) so the hunter simply skips over them and engages other targets instead.
 */
function isProtectedCreature(name: string | undefined): boolean {
  if (!name) return false;
  const lower = name.toLowerCase();
  return lower.includes("hatchling") || lower.includes("calf") || lower.includes("young") || lower.includes("juvenile");
}

/**
 * Returns true if a creature is an adult Cloud Whale (not a calf or hatchling,
 * not a leviathan). Cloud Whales hunt in packs and should only be engaged when
 * enough are present to leave breeding pairs behind.
 */
function isCloudWhale(name: string | undefined): boolean {
  if (!name) return false;
  const lower = name.toLowerCase();
  return lower.includes("cloudwhale") && !lower.includes("calf") && !lower.includes("hatchling") && !lower.includes("young") && !lower.includes("juvenile");
}

/**
 * Apply the Cloud Whale pack rule to a list of creature entities.
 *
 * Cloud Whales attack in packs. We only engage them when at least 3 are present,
 * and when we do, we kill only 1 and leave the remaining 2+ to breed. With 2 or
 * fewer, we remove all of them so they can breed undisturbed.
 */
function applyCloudWhalePackRule(entities: NearbyEntity[]): NearbyEntity[] {
  const cloudWhales = entities.filter(e => isCloudWhale(e.name));
  const others = entities.filter(e => !isCloudWhale(e.name));
  if (cloudWhales.length < 3) {
    return others;
  }
  return [...others, cloudWhales[0]];
}

/**
 * Record a creature kill to the historical data store for later system scoring.
 * Only records when creatureFarmRecordKills is enabled and the target is actually
 * a creature (not a pirate).
 */
function recordCreatureKill(bot: Bot, target: NearbyEntity): void {
  const settings = getHunterSettings(bot.username);
  if (!settings.creatureFarmRecordKills) return;
  if (!bot.system || !bot.poi) return;
  const isCreature = !!(target as any).isCreature || (target as any).type === "creature" || isCreatureName(target.name) || isCreatureName((target as any).species);
  if (!isCreature) return;
  const species = (target as any).species || normalizeCreatureName(target.name) || "unknown";
  creatureKillStore.recordKill(bot.system, bot.poi, species);
}

/**
 * Sort combat targets so the hunter always engages the most valuable pirate
 * first. Ordering (highest priority first):
 *
 *   1. Non-station pirates sorted by tier (desc) â†’ shield% (desc) â†’ hull% (desc)
 *      Higher-tier ships and those with more shields/hull remaining are engaged
 *      first so the hunter focuses fire on the biggest threat before it can
 *      damage us.
 *   2. Stations are ALWAYS deprioritised to the end of the list. Boarding is not
 *      currently supported on stations, and auto-targeting stations while active
 *      pirates are still firing on us is wasteful. A station is only ever
 *      auto-targeted when it is the very last NPC/pirate entity in the fight.
 */
function sortTargetsByPriority(targets: NearbyEntity[]): NearbyEntity[] {
  const TIER_ORDER: Record<string, number> = {
    small: 1,
    medium: 2,
    large: 3,
    capitol: 4,
    boss: 5,
  };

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
  const spools: NearbyEntity[] = [];

  for (const e of targets) {
    if (isRepeaterSpoolName(e.name)) {
      // Repeater Spools are high-value NPCs that can flee — destroy them first,
      // ahead of any pirate or station.
      spools.push(e);
    } else if (isStationEntity(e)) {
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

  return [...spools, ...pirates, ...stations];
}

/**
 * Used by the reactive battle-join paths (API battle detection while scanning /
 * navigating). If a battle we are NOT already part of contains a NON-leviathan
 * creature that another hunter is already fighting, we skip it â€” that creature is
 * already being solo'd (and likely claimed), so piling in just splits loot at the
 * shared choke-point bottlenecks.
 * Leviathan battles still pass through so the wing can assist as intended.
 */
function isWeakCreatureBattleAlreadyHandled(ctx: RoutineContext, battleStatus: { is_participant?: boolean; participants?: Array<{ username?: string }> }, coordinationMode: HunterCoordinationMode): boolean {
  if (coordinationMode !== "avoid") return false;
  if (battleStatus.is_participant) return false; // we're already in it â€” fight
  const participants = battleStatus.participants || [];
  const creatures = participants.filter(p => isCreatureName(p.username));
  if (creatures.length === 0) return false;
  if (creatures.some(p => isLeviathanCreature(p.username))) return false; // leviathans: group assist
  const allies = participants.filter(p => {
    const u = p.username || "";
    if (isCreatureName(u)) return false;
    if (u === ctx.bot.username) return false;
    if (u.startsWith("[POLICE]")) return false;
    if (u.toLowerCase().includes("pirate") || u.toLowerCase().includes("drifter")) return false;
    return true;
  });
  return allies.length > 0;
}

/**
 * Creature-hunter protection against friendly fire on boarding operations.
 *
 * When a creature hunter (creature_farm / creature_farm_random) finds itself
 * in a battle alongside one of our boarding hunter(s), it immediately switches
 * to the brace stance and STAYS in that stance until the battle finishes.
 * This prevents the creature hunter's weapons from destroying the boarding
 * hunter's prize target — and the marines committed to it.
 *
 * Boarding hunters are detected automatically from the client connect list
 * (getFleetStatus / getFleetStatusAsync — every connected bot across all
 * clients): any bot whose routine is "hunter"/"boarding" which has
 * hunter.boardingEnabled === true and is a participant in this battle counts.
 * No chat channel and no CSV name list is required.
 *
 * Returns true when the bot entered and held brace stance until the battle
 * ended (a boarding hunter was present). Returns false when no boarding
 * hunter was detected, in which case the caller should fight normally.
 */
async function holdBraceVsBoardingHunter(
  ctx: RoutineContext,
  status: BattleStatus,
): Promise<boolean> {
  const { bot } = ctx;

  const boardingHunterPresent = await detectBoardingHunterInBattle(ctx, status);
  if (!boardingHunterPresent) return false;

  ctx.log(
    "combat",
    `🤝 Boarding hunter detected in battle ${status.battle_id} — switching to brace stance and holding until the battle ends (no friendly fire on the prize / marines)`,
  );

  await bot.exec("battle", { action: "stance", stance: "brace" });

  const start = Date.now();
  const MAX_HOLD_MS = 900000; // 15-minute safety cap so a stuck battle can't strand the bot

  while (bot.state === "running" && Date.now() - start < MAX_HOLD_MS) {
    await ctx.sleep(5000);
    const current = await getBattleStatus(ctx);
    if (!current) {
      ctx.log("combat", "Battle ended — releasing brace stance");
      return true;
    }
    // Re-issue brace each poll so it sticks across server ticks.
    await bot.exec("battle", { action: "stance", stance: "brace" });
  }

  ctx.log("warn", `Brace hold ended (time cap reached) for battle ${status.battle_id}`);
  return true;
}

export interface UnexpectedBattleInfo {
  /** True when this call actually joined/fought a battle. */
  handled: boolean;
  /** True when the battle roster included a repeater NPC. */
  involvesRepeater: boolean;
}

async function handleUnexpectedBattle(
  ctx: RoutineContext,
  maxAttackTier: PirateTier,
  minPiratesToFlee: number,
  fleeThreshold: number,
  fleeFromTier: PirateTier,
  repairThreshold: number = 0,
  onlyNPCs: boolean = false,
  boardingEnabled: boolean = false,
  boardingShieldThreshold: number = 5,
  boardingMarines: number = 0,
  shieldRechargePct: number = 80,
  cloakOnStart: boolean = false,
  info?: UnexpectedBattleInfo,
): Promise<void> {
   const battleStatus = await getBattleStatus(ctx);
   if (!battleStatus) return;

   // If attacked by police, do NOT engage — flee and leave system.
   if (battleStatus.participants && await checkAndFleeFromBattlePolice(ctx, battleStatus.participants)) {
      return;
   }

   // 3+ sides = flee immediately and hold until battle ends (prevent friendly fire on friendlies)
   if (await checkAndFleeFromMultiSideBattle(ctx, battleStatus)) {
      return;
   }

  const hsettings = getHunterSettings(ctx.bot.username);
  if (isWeakCreatureBattleAlreadyHandled(ctx, battleStatus, hsettings.coordinationMode)) {
    ctx.log("combat", `â­ï¸ Skipping battle (ID: ${battleStatus.battle_id}) â€” non-leviathan creature already handled by an ally`);
    return;
  }

  ctx.log("combat", `âš ï¸ Unexpectedly in battle (ID: ${battleStatus.battle_id}) during scanning`);

  const analysis = await analyzeExistingBattle(ctx, maxAttackTier, minPiratesToFlee);
  if (!analysis.shouldJoin) {
    ctx.log("combat", `⏭️ Skipping unexpected battle: ${analysis.reason}`);
    return;
  }

  // Creature-hunter protection: if a boarding hunter is in this battle,
  // switch to brace stance and hold it until the battle ends so we never
  // friendly-fire the boarding hunter's prize target (and its marines).
  // Yield the fight entirely to the boarding hunter.
  if (await holdBraceVsBoardingHunter(ctx, battleStatus)) {
    return; // battle ended while we held brace
  }

  const effectiveShieldRechargePct = shieldRechargePct > 0 ? shieldRechargePct : (hsettings.shieldRechargePct ?? 80);

  ctx.log("combat", `âœ… Engaging unexpected battle on side ${analysis.sideId}: ${analysis.reason} â€” holding and fighting`);

  if (info) {
    info.handled = true;
    info.involvesRepeater = battleStatus.participants.some(p => isRepeaterName(p.username || ""));
  }

  const spoolEnemy = battleStatus.participants.find(p => p.side_id !== analysis.sideId && !p.is_destroyed && !isBrandedCreature(p.username || "") && isRepeaterSpoolName(p.username || ""));
  const enemy = spoolEnemy ?? battleStatus.participants.find(p => {
    if (p.side_id === analysis.sideId || p.is_destroyed || isBrandedCreature(p.username || "")) return false;
    const shipClass = (p.ship_class || "").toLowerCase();
    const kind = ((p as any).kind || "").toLowerCase();
    if (shipClass === "station" || kind === "station") return false;
    return true;
  });
  const fakeTarget = enemy ? { id: enemy.player_id || enemy.username || "", name: enemy.username || enemy.player_id || "enemy" } as any : null;
  const fakeTargetIsCreature = fakeTarget ? isCreatureName(fakeTarget.name) : false;

  if (boardingEnabled && fakeTarget) {
    // NEVER attempt boarding on creatures or repeaters - they are not capturable ships
    const boardingTargetName = fakeTarget.name || "";
    if (isCreatureName(boardingTargetName) || isRepeaterName(boardingTargetName)) {
      ctx.log("combat", `⚠️ ${boardingTargetName} is a creature/repeater - cannot board, engaging with fire stance`);
    } else {
      const canBoard = await checkBoardingCapability(ctx);
      if (canBoard) {
        const fitMarines = await getFitMarineCount(ctx);
        const marineRequirement = boardingMarines > 0 ? boardingMarines : 1;
        if (fitMarines < marineRequirement) {
          ctx.log("combat", `Boarding: insufficient fit marines (${fitMarines} aboard, need ${marineRequirement}) â€” cannot board`);
        } else {
          const boardingTarget = pickLowestShieldsEnemy(battleStatus, analysis.sideId) || fakeTarget;
          // Double-check the actual target isn't a creature or repeater
          if (isCreatureName(boardingTarget.name) || isRepeaterName(boardingTarget.name)) {
            ctx.log("combat", `âš ï¸ ${boardingTarget.name} is a creature/repeater - cannot board, engaging with fire stance`);
          } else {
            ctx.log("combat", `ðŸ›¸ Boarding: engaging unexpected battle with ${boardingTarget.name} (shields â‰¤ ${boardingShieldThreshold}% â†’ board)`);
            broadcastHunterAssist(ctx, boardingTarget, isCreatureName(boardingTarget.name));
            broadcastBoardingClaim(ctx, boardingTarget);
            const result = await boardingSubroutine(ctx, boardingTarget, boardingShieldThreshold, boardingMarines, fleeThreshold, effectiveShieldRechargePct, cloakOnStart);
            if (result === "failed") {
              ctx.log("combat", `Boarding failed for ${boardingTarget.name} â€” switching to fire stance to finish`);
              // âš ï¸ CRITICAL: Pass cloakOnStart through â€” re-cloak must happen immediately after battle
              await fightJoinedBattle(ctx, boardingTarget, fleeThreshold, fleeFromTier, maxAttackTier, repairThreshold, false, effectiveShieldRechargePct, onlyNPCs,     cloakOnStart, true);
            }
            return;
          }
        }
      }
    }
  }

  if (fakeTarget) {
    broadcastHunterAssist(ctx, fakeTarget, fakeTargetIsCreature);
  }
  await fightJoinedBattle(ctx, fakeTarget, fleeThreshold, fleeFromTier, maxAttackTier, repairThreshold, false, effectiveShieldRechargePct, onlyNPCs, cloakOnStart, fakeTargetIsCreature);
}

async function checkAndHandleExistingBattle(ctx: RoutineContext, settings: ReturnType<typeof getHunterSettings>, info?: UnexpectedBattleInfo): Promise<boolean> {
  // Process any incoming hunter-assist requests from allies in our POI first.
  // (No-op if disabled, docked, already busy, or no pending requests.)
  await checkHunterCoordRequests(ctx, settings);

  // Check via API first to validate/clear stale WebSocket state
  let apiChecked = false;
  try {
    const battleStatus = await getBattleStatus(ctx);
    apiChecked = true;
    if (battleStatus) {
      ctx.log("combat", `âš ï¸ Battle detected via API (ID: ${battleStatus.battle_id}) - engaging instead of navigating`);
      await handleUnexpectedBattle(ctx, settings.maxAttackTier, settings.minPiratesToFlee, settings.fleeThreshold, settings.fleeFromTier, settings.repairThreshold, settings.onlyNPCs, settings.boardingEnabled, settings.boardingShieldThreshold, settings.boardingMarines, settings.shieldRechargePct, settings.cloakOnStart, info);
      return true;
    }
    // API returned no battle - clear stale WebSocket state if present
    if (ctx.bot.isInBattle()) {
      ctx.log("combat", `Clearing stale WebSocket battle state (API reports no battle)`);
      ctx.bot.currentBattle.inBattle = false;
      ctx.bot.currentBattle.battleId = null;
      ctx.bot.currentBattle.participants = [];
    }
  } catch (e) {
    // API check failed - rely on WebSocket state
    ctx.log("combat", `API battle check failed, relying on WebSocket state`);
  }
  
  // If API check succeeded and returned no battle, we're done
  if (apiChecked) return false;
  
  // API failed, check WebSocket state as fallback
  if (ctx.bot.isInBattle()) {
    ctx.log("combat", `âš ï¸ WebSocket battle state detected (ID: ${ctx.bot.currentBattle.battleId}) - engaging instead of navigating`);
     await handleUnexpectedBattle(ctx, settings.maxAttackTier, settings.minPiratesToFlee, settings.fleeThreshold, settings.fleeFromTier, settings.repairThreshold, settings.onlyNPCs, settings.boardingEnabled, settings.boardingShieldThreshold, settings.boardingMarines, settings.shieldRechargePct, settings.cloakOnStart, info);
    return true;
  }
  
  return false;
}

/**
 * Handle a fuel check that did not come back "fueled".
 *
 * A non-"fueled" outcome is NOT always a fuel problem:
 *
 *   "in_battle" â€” the fuel subsystem deliberately skipped itself because a
 *                 battle is live. Fuel is not consumed in combat, so there is
 *                 nothing to fix. GO FIGHT, immediately.
 *   "failed"    â€” genuinely could not secure fuel. But a battle may still have
 *                 started part-way through the fuel run, so check for that
 *                 before deciding to idle.
 *
 * Blindly sleeping 30s here is exactly the wrong move: the hunter sits there
 * absorbing hits while the battle-handling code further down the loop is never
 * reached, and the next iteration hits the same guard â€” forever. That is how a
 * hunter with a 95% tank and a hold full of military_fuel_cells ended up
 * logging "Cannot secure fuel â€” waiting 30s..." for 40 minutes straight while
 * being shot at.
 *
 * So: if a battle is live, FIGHT IT. Only wait when fuel is genuinely the problem.
 */
async function handleFuelCheckFailure(
  ctx: RoutineContext,
  settings: ReturnType<typeof getHunterSettings>,
  outcome: FuelCheckOutcome,
): Promise<void> {
  // Straight into the fighting functions â€” no fuel logic, no sleep, no delay.
  if (await checkAndHandleExistingBattle(ctx, settings)) {
    ctx.log("combat", "Fuel check yielded to combat â€” battle handled, resuming patrol");
    return;
  }

  if (outcome === "in_battle") {
    // Battle flag was set but has already resolved (or was stale). Loop straight
    // back around and re-check fuel rather than burning 30s for nothing.
    ctx.log("combat", "Battle already resolved â€” re-checking fuel immediately");
    return;
  }

  await ctx.bot.refreshShip();
  const fuelPct = ctx.bot.maxFuel > 0 ? Math.round((ctx.bot.fuel / ctx.bot.maxFuel) * 100) : 100;
  ctx.log("error", `Cannot secure fuel (at ${fuelPct}%, threshold ${settings.refuelThreshold}%) â€” waiting 30s...`);
  await ctx.sleep(30000);
}

// â”€â”€ Settings â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export type HunterCoordinationMode = "off" | "assist" | "avoid";

export type HunterMode = "roam_systems" | "roam_system" | "stationary" | "patrol_systems" | "cycle_patrols" | "patrol_radius" | "station_protection" | "protect_here" | "protect_claims" | "creature_farm" | "creature_farm_random" | "hunt_big_creatures" | "repeater_hunter" | "fleet_arena" | "fleet" | "pvp" | "boarding" | "poi_ambush";

/**
 * A Creature Farm "route" is just a Hunter Patrol Profile (hunter.hunterPatrols).
 * Each bot is assigned (per-bot) to one named profile via
 * hunter.botHunterPatrolAssignments. The profile's `patrolSystems` is the list of
 * systems the creature-farm bot routes across, farming `creatureFarmLoopsPerSystem`
 * loops in each before advancing to the next system (cycling back to the first).
 *
 * The home base used to bank loot and restock ammo comes from the hunter
 * homeSystem / homeStation settings (same as every other hunter mode). Optional
 * per-profile `targetPois` restrict farming to specific POIs.
 */

export type PatrolCycleMode = "random" | "sequential";

export interface HunterPatrolProfile {
  name: string;
  patrolSystems: string[];
  /** Optional per-profile POI filter. When set, only these POIs are farmed /
   *  patrolled (matched by POI id or name). Used by the creature_farm sub-routine
   *  to restrict a profile to specific creature spawns. */
  targetPois?: string[];
  /** Optional per-profile prize destination for boarding mode. When set,
   *  captured prize ships are sent to this station instead of the global
   *  homeStation. Accepts the same format as homeStation (POI id, base id,
   *  base name, or "system|poi"). */
  boardingPrizeDestination?: string;
  /** Optional creature farm radius mode: when set, the profile generates its
   *  patrol system list dynamically from `creatureFarmCenterSystem` rather than
   *  using the static `patrolSystems` array. The center system is resolved by ID
   *  or name, and all systems within `creatureFarmPatrolRadius` jumps are
   *  collected, shuffled, and farmed in random order. */
  creatureFarmCenterSystem?: string;
  creatureFarmPatrolRadius?: number;
}

/**
 * One step of a repeater-hunter route segment (entrance or exit).
 *
 * `system` is the step's DESTINATION. The routine first tries a normal jump
 * there; if no normal route exists (e.g. a frontier system) it pathfinder-jumps
 * using a bearing computed from map.json (no manual angle required).
 *
 * `degree` is an OPTIONAL manual override: when set, the routine moves to
 * `system` as the origin (best-effort) and then performs a Pathfinder jump at
 * that absolute bearing. When `degree` is null the bearing is auto-derived.
 *
 * `dock` / `refuel` optionally dock at a station in the resulting system and
 * refuel there (refuel requires being docked).
 */
export interface RepeaterRouteStep {
  system: string;
  degree: number | null;
  dock: boolean;
  refuel: boolean;
}

/**
 * A full segmented repeater-hunter route.
 *
 *   entrance   — steps taken to get from home out to the hunting loop.
 *   loopSystems — the whole systems hunted repeatedly (each swept once per
 *                 loop pass, in order, cycling back to the first).
 *   exit       — steps taken to get back home to deposit + replenish. When the
 *                user leaves this empty it is auto-derived as the reverse of
 *                `entrance` (same systems, reverse order, negated bearings).
 */
export interface RepeaterHunterRoute {
  entrance: RepeaterRouteStep[];
  loopSystems: string[];
  exit: RepeaterRouteStep[];
}

function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 9301 + 49297) % 233280;
    return state / 233280;
  };
}

export function normalizeHunterMode(mode: HunterMode | string): HunterMode {
  return mode === "fleet" ? "fleet_arena" : (mode as HunterMode);
}

export function isFleetArenaMode(mode: HunterMode | string): boolean {
  return normalizeHunterMode(mode) === "fleet_arena";
}

function resolveCoordinationMode(
  rawMode: unknown,
  legacyCoordinateHunts: boolean,
): HunterCoordinationMode {
  const mode = typeof rawMode === "string" ? rawMode.toLowerCase().trim() : "";
  if (mode === "assist" || mode === "avoid" || mode === "off") return mode;
  return legacyCoordinateHunts ? "avoid" : "off";
}

/** Parse and normalize a persisted repeater-hunter route from settings. */
function parseRepeaterHunterRoute(raw: unknown): RepeaterHunterRoute {
  const empty: RepeaterHunterRoute = { entrance: [], loopSystems: [], exit: [] };
  if (!raw || typeof raw !== "object") return empty;
  const r = raw as Record<string, unknown>;
  const parseSteps = (v: unknown): RepeaterRouteStep[] =>
    Array.isArray(v)
      ? v
          .filter((s): s is Record<string, unknown> => !!s && typeof s === "object")
          .map((s) => ({
            system: String((s.system as string) || ""),
            degree:
              typeof (s.degree as number) === "number" && !isNaN(s.degree as number)
                ? (s.degree as number)
                : null,
            dock: (s.dock as boolean) === true,
            refuel: (s.refuel as boolean) === true,
          }))
      : [];
  return {
    entrance: parseSteps(r.entrance),
    loopSystems: Array.isArray(r.loopSystems)
      ? (r.loopSystems as unknown[]).map((s) => String(s || "")).filter((s) => s.length > 0)
      : [],
    exit: parseSteps(r.exit),
  };
}

/**
 * Parse the (possibly comma-separated) PVP / war-target player list.
 * Accepts a single name or "A, B, C" (trailing commas ignored).
 */
export function parsePvpTargetPlayers(value: string | null | undefined): string[] {
  if (!value) return [];
  return String(value)
    .split(",")
    .map(s => s.trim())
    .filter(s => s.length > 0);
}

// Aliases for the war-target feature (same semantics).
export const parseWarTargets = parsePvpTargetPlayers;
export const parseTargetPlayers = parsePvpTargetPlayers;
export const getPvpTargetPlayers = parsePvpTargetPlayers;
export const getWarTargets = parsePvpTargetPlayers;

/**
 * Return the nearby entities that match any of the configured war/PVP targets.
 * Matching is case-insensitive on both name and id.
 */
export function findWarTargetsInNearby(
  nearbyResult: unknown,
  targets: string | string[] | null | undefined,
): any[] {
  const list = Array.isArray(targets) ? targets : parsePvpTargetPlayers(targets as string);
  const entities = parseNearby(nearbyResult) as any[];
  const needles = list.map((t: string) => t.toLowerCase());
  if (needles.length === 0) return [];
  return entities.filter((e: any) =>
    needles.includes((e.name || "").toLowerCase()) ||
    needles.includes((e.id || "").toLowerCase()),
  );
}

export const findWarPlayers = findWarTargetsInNearby;
export const findWarPlayersInNearby = findWarTargetsInNearby;
export const getWarTargetsFromNearby = findWarTargetsInNearby;
export const checkWarTargets = findWarTargetsInNearby;

export function getHunterSettings(username?: string): {
  mode: HunterMode;
  patrolCycleMode: PatrolCycleMode;
  system: string;
  refuelThreshold: number;
  returnHomeOnFuelCellsRemaining: number;
  repairThreshold: number;
  fleeThreshold: number;
  shieldRechargePct: number;
   onlyNPCs: boolean;
   ignorePirates: boolean;
   huntCreatures: boolean;
  coordinateHunts: boolean;
  coordinationMode: HunterCoordinationMode;
  autoCloak: boolean;
  cloakOnStart: boolean;
  ammoThreshold: number;
  ammoReloadAbsoluteThreshold: number;
  ammoReloadPercentThreshold: number;
  maxReloadAttempts: number;
  responseRange: number;
  maxAttackTier: PirateTier;
  fleeFromTier: PirateTier;
  minPiratesToFlee: number;
  disableScanCommandForPirates: boolean;
  disableWreckSalvaging: boolean;
  patrolSystems: string[];
  singleLoop: boolean;
  stayInPoi: boolean;
  homeSystem: string;
  homeStation: string;
  desiredShieldCharges: number;
  desiredRepairKits: number;
  desiredFuelCells: number;
  desiredEmergencyWarpDevices: number;
  desiredAmmoBoxes: number;
  desiredMedicalSupplies: number;
  disableResupply: boolean;
  pirateBaseSystem: string;
  patrolRadius: number;
  meatShield: boolean;
  stopOnDeath: boolean;
  targetRandomly: boolean;
  combatDebug: boolean;
  targetPlayer: string;
  targetPlayers: string[];
  maxCreaturesPerScan: number;
  creatureFarmLoopsPerSystem: number;
  creatureFarmCargoFullPct: number;
  creatureFarmMaxPassesPerPoi: number;
  creatureFarmMaxSystemSweeps: number;
   fleetIdlePollSeconds: number;
  fleetBattleConfirmSeconds: number;
   fleetFightPlayers: boolean;
   fleetUndockToFight: boolean;
  fleetRefuelThreshold: number;
  fleetMfcTarget: number;
    boardingEnabled: boolean;
  boardingShieldThreshold: number;
  boardingMarines: number;
  boardingPrizeDestination: string;
  boardingShieldChargePct: number;
boardingBraceOnRetreat: boolean;
  boardingCargoFullPct: number;
  creatureFarmSystems: string[];
  creatureFarmRoamJumps: number;
  creatureFarmRecordKills: boolean;
  creatureFarmUseHistoricalData: boolean;
  ambushSystem: string;
  ambushPoi: string;
  ambushLootPoi: string;
  ambushCargoFullPct: number;
  ambushProtectScan: boolean;
  ambushProtectScanTicks: number;
  ambushPathfinderTargetSystem: string;
    pathfinderFrontierJumpThreshold: number;
    pathfinderFrontierMaxJumps: number;
    pathfinderJumpTimeLimitMin: number;
    repeaterHunterRoute: RepeaterHunterRoute;
    repeaterDesiredAmmo: number;
    repeaterDesiredShieldCharges: number;
    repeaterDesiredFuelCells: number;
    repeaterHunterUsePatrolProfile: boolean;
} {
  const all = readSettings();
  const h = all.hunter || {};
  const botOverrides = username ? (all[username] || {}) : {};

  // New multi-profile support (like crafter)
  const hunterPatrols: HunterPatrolProfile[] = Array.isArray(h.hunterPatrols) ? h.hunterPatrols : [];
  const botHunterPatrolAssignments: Record<string, string> = (h.botHunterPatrolAssignments as Record<string, string>) || {};

  let resolvedPatrolSystems: string[] = [];
  let assignedProfile: HunterPatrolProfile | undefined;

  if (hunterPatrols.length > 0 && username) {
    const assignedProfileName = botHunterPatrolAssignments[username] || hunterPatrols[0]?.name || "Default Patrol";
    assignedProfile = hunterPatrols.find(p => p.name === assignedProfileName) || hunterPatrols[0];
    resolvedPatrolSystems = assignedProfile?.patrolSystems || [];
  } else if (Array.isArray(h.patrolSystems)) {
    // Legacy single list
    resolvedPatrolSystems = h.patrolSystems;
  }

  const rawMode = ((botOverrides.hunterMode as HunterMode) || (h.mode as HunterMode) || "roam_systems") as HunterMode;
  const mode = normalizeHunterMode(rawMode);

  // Fleet mode refuel point: a dedicated threshold if set, otherwise reuse the
  // normal hunter refuelThreshold so existing setups keep working unchanged.
  const fleetRefuelThresholdRaw =
    (botOverrides.fleetRefuelThreshold as number) ?? (h.fleetRefuelThreshold as number);
  const fleetRefuelThreshold =
    typeof fleetRefuelThresholdRaw === "number" && fleetRefuelThresholdRaw > 0
      ? fleetRefuelThresholdRaw
      : ((h.refuelThreshold as number) || 40);

  return {
    mode,
    patrolCycleMode: ((botOverrides.patrolCycleMode as PatrolCycleMode) || (h.patrolCycleMode as PatrolCycleMode) || "sequential") as PatrolCycleMode,
    system: (botOverrides.system as string) || (h.system as string) || "",
    refuelThreshold: (h.refuelThreshold as number) || 40,
    repairThreshold: (h.repairThreshold as number) || 30,
    returnHomeOnFuelCellsRemaining: (h.returnHomeOnFuelCellsRemaining as number) ?? 2,
    fleeThreshold: (h.fleeThreshold as number) || 20,
    shieldRechargePct: (h.shieldRechargePct as number) || 80,
     onlyNPCs: h.onlyNPCs !== false && h.onlyNPCs !== "false",
    ignorePirates: (botOverrides.ignorePirates as boolean) ?? (h.ignorePirates as boolean) ?? false,
    huntCreatures: (botOverrides.huntCreatures ?? h.huntCreatures) !== false,
    coordinateHunts: (h.coordinateHunts as boolean) !== false,
    coordinationMode: resolveCoordinationMode(h.coordinationMode, (h.coordinateHunts as boolean) !== false),
    autoCloak: (h.autoCloak as boolean) ?? false,
    cloakOnStart: (h.cloakOnStart as boolean) ?? false,
    ammoThreshold: (h.ammoThreshold as number) || 5,
    ammoReloadAbsoluteThreshold: (h.ammoReloadAbsoluteThreshold as number) ?? 1,
    ammoReloadPercentThreshold: (h.ammoReloadPercentThreshold as number) || 25,
    maxReloadAttempts: (h.maxReloadAttempts as number) || 3,
    responseRange: (h.responseRange as number) ?? 4,
    maxAttackTier: ((h.maxAttackTier as PirateTier) || "large") as PirateTier,
    fleeFromTier: ((h.fleeFromTier as PirateTier) || "boss") as PirateTier,
    minPiratesToFlee: (h.minPiratesToFlee as number) || 3,
    disableScanCommandForPirates: (h.disableScanCommandForPirates as boolean) ?? false,
    disableWreckSalvaging: (botOverrides.disableWreckSalvaging as boolean) ?? (h.disableWreckSalvaging as boolean) ?? false,
    patrolSystems: resolvedPatrolSystems,
    singleLoop: (h.singleLoop as boolean) ?? false,
    stayInPoi: (botOverrides.stayInPoi as boolean) ?? (h.stayInPoi as boolean) ?? false,
    homeSystem: (botOverrides.homeSystem as string) || (botOverrides.hunterHomeSystem as string) || (h.homeSystem as string) || (all.return_home?.homeSystem as string) || (getGlobalHomeBase().system as string) || "",
    homeStation: (botOverrides.homeStation as string) || (botOverrides.hunterHomeStation as string) || (h.homeStation as string) || (all.return_home?.homeStation as string) || (getGlobalHomeBase().station as string) || "",
    desiredShieldCharges: (h.desiredShieldCharges as number) ?? 20,
    desiredRepairKits: (h.desiredRepairKits as number) ?? 12,
    desiredFuelCells: (h.desiredFuelCells as number) ?? -1,
    desiredEmergencyWarpDevices: (h.desiredEmergencyWarpDevices as number) ?? 3,
    desiredAmmoBoxes: (h.desiredAmmoBoxes as number) ?? -1,
    desiredMedicalSupplies: (h.desiredMedicalSupplies as number) ?? 0,
    disableResupply: (h.disableResupply as boolean) ?? false,
    pirateBaseSystem: (botOverrides.pirateBaseSystem as string) || (h.pirateBaseSystem as string) || "",
    patrolRadius: (botOverrides.patrolRadius as number) || (h.patrolRadius as number) || 5,
    meatShield: (h.meatShield as boolean) ?? false,
    stopOnDeath: (h.stopOnDeath as boolean) ?? false,
    targetRandomly: (h.targetRandomly as boolean) ?? false,
    combatDebug: (h.combatDebug as boolean) ?? false,
    targetPlayer: (botOverrides.targetPlayer as string) || (h.targetPlayer as string) || "",
    targetPlayers: parsePvpTargetPlayers((botOverrides.targetPlayer as string) || (h.targetPlayer as string) || ""),
    maxCreaturesPerScan: (h.maxCreaturesPerScan as number) ?? 10,
    creatureFarmLoopsPerSystem: ((botOverrides.creatureFarmLoopsPerSystem as number) || (h.creatureFarmLoopsPerSystem as number) || 3),
    creatureFarmCargoFullPct: ((h.creatureFarmCargoFullPct as number) > 0 ? (h.creatureFarmCargoFullPct as number) : 95) / 100,
    creatureFarmMaxPassesPerPoi: (h.creatureFarmMaxPassesPerPoi as number) ?? 6,
    creatureFarmMaxSystemSweeps: (h.creatureFarmMaxSystemSweeps as number) ?? 40,
    fleetIdlePollSeconds: (botOverrides.fleetIdlePollSeconds as number) ?? (h.fleetIdlePollSeconds as number) ?? 2,
    fleetBattleConfirmSeconds: (botOverrides.fleetBattleConfirmSeconds as number) ?? (h.fleetBattleConfirmSeconds as number) ?? 10,
    fleetFightPlayers: (botOverrides.fleetFightPlayers as boolean) ?? (h.fleetFightPlayers as boolean) ?? true,
    fleetUndockToFight: (botOverrides.fleetUndockToFight as boolean) ?? (h.fleetUndockToFight as boolean) ?? true,
    fleetRefuelThreshold,
    fleetMfcTarget: (botOverrides.fleetMfcTarget as number) ?? (h.fleetMfcTarget as number) ?? 10,
    boardingEnabled: (botOverrides.boardingEnabled as boolean) ?? (mode === "boarding"),
    boardingShieldThreshold: (botOverrides.boardingShieldThreshold as number) ?? (h.boardingShieldThreshold as number) ?? 5,
    boardingMarines: (botOverrides.boardingMarines as number) ?? (h.boardingMarines as number) ?? 0,
    boardingPrizeDestination:
      (assignedProfile?.boardingPrizeDestination as string) ||
      (botOverrides.boardingPrizeDestination as string) ||
      (h.boardingPrizeDestination as string) ||
      "",
    boardingShieldChargePct: (botOverrides.boardingShieldChargePct as number) ?? (h.boardingShieldChargePct as number) ?? 0,
    boardingBraceOnRetreat: (botOverrides.boardingBraceOnRetreat as boolean) ?? (h.boardingBraceOnRetreat as boolean) ?? false,
    boardingCargoFullPct: ((botOverrides.boardingCargoFullPct as number) > 0 ? (botOverrides.boardingCargoFullPct as number) : (h.boardingCargoFullPct as number) > 0 ? (h.boardingCargoFullPct as number) : 90) / 100,
    creatureFarmSystems: Array.isArray(h.creatureFarmSystems) ? h.creatureFarmSystems : [],
    creatureFarmRoamJumps: (botOverrides.creatureFarmRoamJumps as number) ?? (h.creatureFarmRoamJumps as number) ?? 1,
    creatureFarmRecordKills: (h.creatureFarmRecordKills as boolean) ?? true,
    creatureFarmUseHistoricalData: (h.creatureFarmUseHistoricalData as boolean) ?? false,
    ambushSystem: (botOverrides.ambushSystem as string) ?? (h.ambushSystem as string) ?? "",
    ambushPoi: (botOverrides.ambushPoi as string) ?? (h.ambushPoi as string) ?? "",
    ambushLootPoi: (botOverrides.ambushLootPoi as string) ?? (h.ambushLootPoi as string) ?? "",
    ambushCargoFullPct: (botOverrides.ambushCargoFullPct as number) ?? (h.ambushCargoFullPct as number) ?? 90,
    ambushProtectScan: (botOverrides.ambushProtectScan as boolean) ?? (h.ambushProtectScan as boolean) ?? false,
    ambushProtectScanTicks: (botOverrides.ambushProtectScanTicks as number) ?? (h.ambushProtectScanTicks as number) ?? 3,
     ambushPathfinderTargetSystem: (botOverrides.ambushPathfinderTargetSystem as string) ?? (h.ambushPathfinderTargetSystem as string) ?? "",
     pathfinderFrontierJumpThreshold: (botOverrides.pathfinderFrontierJumpThreshold as number) ?? (h.pathfinderFrontierJumpThreshold as number) ?? 15,
     pathfinderFrontierMaxJumps: (botOverrides.pathfinderFrontierMaxJumps as number) ?? (h.pathfinderFrontierMaxJumps as number) ?? 10,
     pathfinderJumpTimeLimitMin: (botOverrides.pathfinderJumpTimeLimitMin as number) ?? (h.pathfinderJumpTimeLimitMin as number) ?? 15,
     repeaterHunterRoute: parseRepeaterHunterRoute(h.repeaterHunterRoute),
    // Repeater-specific consumable targets. 0 = unconfigured (the mode refuses
    // to run until the user sets all three explicitly).
    repeaterDesiredAmmo: (h.repeaterDesiredAmmo as number) ?? 0,
    repeaterDesiredShieldCharges: (h.repeaterDesiredShieldCharges as number) ?? 0,
    repeaterDesiredFuelCells: (h.repeaterDesiredFuelCells as number) ?? 0,
    repeaterHunterUsePatrolProfile: (h.repeaterHunterUsePatrolProfile as boolean) ?? false,
  };
}

/** Persist hunter mode setting for a specific bot. */
export function setHunterMode(username: string, mode: HunterMode): void {
  writeSettings({
    [username]: { hunterMode: mode },
  });
}

/** Persist patrol systems list for a specific bot. */
export function setPatrolSystems(username: string, systems: string[]): void {
  writeSettings({
    [username]: { patrolSystems: systems },
  });
}

/** Persist patrol cycle mode (random or sequential) for a specific bot. */
export function setPatrolCycleMode(username: string, mode: PatrolCycleMode): void {
  writeSettings({
    [username]: { patrolCycleMode: mode },
  });
}

/** Persist patrol radius settings for a specific bot. */
export function setPatrolRadius(username: string, pirateBaseSystem: string, patrolRadius: number): void {
  writeSettings({
    [username]: { pirateBaseSystem, patrolRadius },
  });
}

/** Assign a bot to a named hunter patrol profile (new multi-bot system) */
export function assignBotToHunterPatrol(username: string, patrolProfileName: string): void {
  const all = readSettings();
  const h = (all.hunter || {}) as any;
  if (!h.botHunterPatrolAssignments) h.botHunterPatrolAssignments = {};
  h.botHunterPatrolAssignments[username] = patrolProfileName;
  writeSettings({ hunter: h });
}

/**
 * Resolve the Hunter Patrol Profile assigned to a bot (falls back to the first
 * profile). The creature_farm sub-routine reuses this structure as its route:
 * `patrolSystems` is the ordered list of systems to farm across, and optional
 * `targetPois` restricts which POIs are visited.
 */
export function getHunterPatrolProfile(username: string): HunterPatrolProfile | null {
  const all = readSettings();
  const h = (all.hunter || {}) as any;
  const profiles: HunterPatrolProfile[] = Array.isArray(h.hunterPatrols) ? h.hunterPatrols : [];
  if (profiles.length === 0) return null;
  const assignments: Record<string, string> = (h.botHunterPatrolAssignments as Record<string, string>) || {};
  const name = assignments[username] || profiles[0].name;
  return profiles.find(p => p.name === name) || profiles[0] || null;
}

/** Returns true if the bot is low on field repair consumables and should return to resupply. */
function isLowOnFieldConsumables(inventory: any[] | undefined, minRepairKits = 5, minShieldCharges = 5): boolean {
  const repair = (inventory || [])
    .filter(i => i.itemId.toLowerCase().includes("repair_kit"))
    .reduce((sum, i) => sum + (i.quantity || 0), 0);
  const shields = (inventory || [])
    .filter(i => i.itemId.toLowerCase().includes("shield_charge"))
    .reduce((sum, i) => sum + (i.quantity || 0), 0);
  return repair < minRepairKits || shields < minShieldCharges;
}

function countFuelCellsInInventory(inventory: any[] | undefined): number {
  return (inventory || [])
    .filter(i => {
      const id = (i.itemId || "").toLowerCase();
      return id === "fuel_cell" || id === "premium_fuel_cell" || id === "military_fuel_cell";
    })
    .reduce((sum, i) => sum + (i.quantity || 0), 0);
}

/**
 * Check if the bot can reach its home base with current tank fuel + cargo
 * fuel cells. Returns true if we can make it home (even arriving empty).
 * Used to decide whether to return home now while we still can, rather than
 * stranding mid-route.
 *
 * Considers cloak fuel consumption (1 fuel per tick while cloaked) and
 * slow hunter ship speeds. Conservative per-jump estimate.
 */
async function canReachHomeWithFuel(
  ctx: RoutineContext,
  settings: ReturnType<typeof getHunterSettings>,
): Promise<boolean> {
  const { bot } = ctx;
  if (!settings.homeSystem) return false;

  await bot.refreshShip();
  await bot.refreshCargo();
  await bot.refreshLocation();

  const normalizeSystemName = (name: string) => name.toLowerCase().replace(/_/g, ' ').trim();
  if (normalizeSystemName(bot.system) === normalizeSystemName(settings.homeSystem)) {
    return true; // Already at home
  }

  // Route to home (no blacklist — hunters use skipBlacklist)
  const route = mapStore.findRoute(bot.system, settings.homeSystem, []);
  if (!route || route.length <= 1) return false;
  const jumpsNeeded = route.length - 1;

  // Total available fuel: tank + cargo cells
  const tankFuel = bot.fuel || 0;
  const cellFuel = (bot.inventory || [])
    .filter(i => getFuelCellFuelValue(i.itemId) > 0)
    .reduce((s, i) => s + (getFuelCellFuelValue(i.itemId) * (i.quantity || 0)), 0);
  const totalAvailable = tankFuel + cellFuel;

  // Conservative per-jump fuel estimate: ~26/jump base + cloak overhead
  // (1 fuel/tick, slow ships take multiple ticks per jump)
  const perJumpFuel = settings.cloakOnStart ? 35 : 30;
  const estimatedFuelNeeded = jumpsNeeded * perJumpFuel;

  return totalAvailable >= estimatedFuelNeeded;
}

/**
 * Split a configured home station into its system and POI parts. The setting
 * may be a bare POI id ("grand_exchange_station") or a "system|poi" pair
 * ("diphda|2574b16e0e18d90b98354bcae963854e").
 */
function splitHomeStation(homeStation: string): { system: string; poi: string } {
  if (!homeStation) return { system: "", poi: "" };
  if (homeStation.includes("|")) {
    const [sys, poi] = homeStation.split("|");
    return { system: (sys || "").trim(), poi: (poi || "").trim() };
  }
  return { system: "", poi: homeStation.trim() };
}

/**
 * Navigate to the configured home base and dock there. Returns true only when
 * the bot is docked at a station in the home system (at the exact home station
 * when one is configured).
 *
 * HARD RULE — loot is NEVER dumped at a random station. If the home system
 * cannot be reached, no home base is configured, or the routine is stopping,
 * this returns false and the caller keeps the cargo aboard and retries later.
 * "Docking wherever possible" and depositing everything strands loot at a
 * random station halfway across the galaxy — the bot claims it is going home
 * and then dumps the hold in whatever system it happened to get stuck in.
 *
 * @param navOpts Passed through to navigateToSystem (fuel/cloak/blacklist opts).
 */
export async function navigateToHomeBaseAndDock(
  ctx: RoutineContext,
  homeSystem: string,
  homeStation: string,
  navOpts: { fuelThresholdPct: number; hullThresholdPct: number; autoCloak?: boolean; skipBlacklist?: boolean; isCombatBot?: boolean; joinBattles?: boolean },
  hunterSettings?: ReturnType<typeof getHunterSettings>,
): Promise<boolean> {
  const { bot } = ctx;

  const parts = splitHomeStation(homeStation);
  // A "system|poi" home station names the system its station actually lives in
  // — that is authoritative and overrides a stale/mismatched homeSystem.
  const effHomeSystem = parts.system || homeSystem;
  if (parts.system && homeSystem && homeSystem.toLowerCase() !== parts.system.toLowerCase()) {
    ctx.log("warn", `Home station "${homeStation}" lives in ${parts.system} — overriding stale homeSystem "${homeSystem}"`);
  }
  const homeLabel = homeStation || effHomeSystem || "(unconfigured)";

  // A stop request must never trigger a "helpful" dock-and-dump on the way out.
  if (bot.state !== "running") {
    ctx.log("warn", `Routine stopping — aborting return to home base ${homeLabel} (loot kept aboard)`);
    return false;
  }

  if (!effHomeSystem && !parts.poi) {
    ctx.log("error", `No home base configured — refusing to dock/dump loot at a random station (cargo kept aboard)`);
    await ctx.sleep(30000);
    return false;
  }

  // No home system configured: the configured station POI must exist in the
  // system we are already in — otherwise docking "anywhere" here would dump the
  // loot at a random station in a random system.
  if (!effHomeSystem && parts.poi) {
    const { pois } = await getSystemInfo(ctx);
    const stationHere = pois.some(p => p.id === parts.poi && isStationPoi(p));
    if (!stationHere) {
      ctx.log("error", `Home station ${parts.poi} is not in ${bot.system} and no home system is configured — loot kept aboard (will retry next cycle)`);
      await ctx.sleep(30000);
      return false;
    }
  }

  await bot.refreshLocation();

  const inHomeSystem = !!effHomeSystem && (bot.system || "").toLowerCase() === effHomeSystem.toLowerCase();
  const atHomeStation = !!parts.poi && bot.poi === parts.poi;

  if (atHomeStation && bot.docked) return true;

  // Docked anywhere that is not the intended destination — undock so we can travel.
  if (bot.docked && (!inHomeSystem || (parts.poi && bot.poi !== parts.poi))) {
    await ensureUndocked(ctx);
  }

  // Navigate to the home system when we are not already there.
  // Use navigateToSystemOrPathfinder with relaxed limits so we can always reach
  // home even if it's across the frontier gap.
  if (effHomeSystem && !inHomeSystem) {
    const arrived = hunterSettings
      ? await navigateToSystemOrPathfinder(ctx, effHomeSystem, hunterSettings, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
      : await navigateToSystem(ctx, effHomeSystem, { ...navOpts, homeSystem: effHomeSystem, homeStation });
    await bot.refreshLocation();
    const nowInHome = (bot.system || "").toLowerCase() === effHomeSystem.toLowerCase();
    if (!arrived || !nowInHome) {
      ctx.log("error", `Could not reach home system ${effHomeSystem} — loot kept aboard (${bot.cargo}/${bot.cargoMax} cargo), will retry next cycle`);
      await ctx.sleep(30000);
      return false;
    }
  }

  if (bot.state !== "running") {
    ctx.log("warn", `Routine stopping — aborting return to home base ${homeLabel} (loot kept aboard)`);
    return false;
  }

  // Strict dock: at the configured home station only, or (when none is
  // configured) at a station in the verified home system. Never wander to
  // another system to dock, never dump loot at a random station.
  const docked = parts.poi
    ? await ensureDocked(ctx, true, 0, { targetStationId: parts.poi, strictTarget: true })
    : await ensureDocked(ctx, true, 0, { strictTarget: true });
  if (!docked) {
    ctx.log("error", `Could not dock at home base ${homeLabel} — loot kept aboard (${bot.cargo}/${bot.cargoMax} cargo), will retry next cycle`);
    await ctx.sleep(30000);
    return false;
  }
  return true;
}

/**
 * If a battle is live, fight it out BEFORE continuing a return-home trip.
 *
 * The server rejects jump/dock/travel with `in_battle`, so a hunter that ignores
 * an active fight and keeps trying to reach home just loops forever — logging
 * "Could not reach home system" / "Could not dock" every cycle while the enemy
 * (and the hunter's own drones) do all the fighting. A hunter FIGHTS; it does
 * not sit there whining about fuel cells while being shot.
 *
 * Returns true when a battle was detected and handed to the combat routine, in
 * which case the caller should pause the home trip and let the next loop
 * iteration re-evaluate (the fight runs to completion inside
 * handleNavigationBattleInterrupt → fightJoinedBattle).
 */
async function fightActiveBattleBeforeReturnHome(
  ctx: RoutineContext,
  settings: ReturnType<typeof getHunterSettings>,
): Promise<boolean> {
  if (!ctx.bot.isInBattle()) return false;

  // Validate against the API so a stale WebSocket flag can't strand us in a
  // phantom fight (mirrors handleNavigationBattleInterrupt / ensureFueledEx).
  const status = await getBattleStatus(ctx);
  if (!status) {
    ctx.log("combat", "Clearing stale WebSocket battle state (API reports no battle)");
    ctx.bot.currentBattle.inBattle = false;
    ctx.bot.currentBattle.battleId = null;
    ctx.bot.currentBattle.participants = [];
    return false;
  }

  ctx.log("combat", "In battle — fighting it out before returning home (jumps/docking are rejected in combat)");
  await handleNavigationBattleInterrupt(ctx, settings);
  return true;
}

async function returnToHomeAndResupply(
  ctx: RoutineContext,
  settings: ReturnType<typeof getHunterSettings>,
): Promise<void> {
  const { bot } = ctx;

  // Never start a home trip while a fight is live — fight first, then resupply
  // on the next cycle. Otherwise the in_battle jump rejection turns the return
  // trip into an endless "could not reach home" loop while we're shot at.
  if (await fightActiveBattleBeforeReturnHome(ctx, settings)) return;

  const homeSystem = settings.homeSystem || "";
  const homeStation = settings.homeStation || "";
  // Use a low fuel threshold (10%) when navigating home — we only need enough
  // fuel for the next jump, not the entire trip. The ensureFueled logic will
  // consume cargo fuel cells as needed during the journey.
  const safetyOpts = {
    fuelThresholdPct: 10,
    hullThresholdPct: settings.repairThreshold,
    autoCloak: settings.autoCloak,
    skipBlacklist: true,
    isCombatBot: true,
    joinBattles: true,
    allowWormholes: true,
    preferServerRoute: true,
  };

  ctx.log("system", `Returning to home base ${homeStation || homeSystem || "(default)"} — depositing loot + restocking...`);
  try {
    const docked = await navigateToHomeBaseAndDock(ctx, homeSystem, homeStation, safetyOpts, settings);
    if (!docked) {
      // Navigation can fail because a battle started mid-trip (jumps are
      // rejected with in_battle). Fight it instead of looping on the failure.
      if (await fightActiveBattleBeforeReturnHome(ctx, settings)) return;
      ctx.log("error", "Could not dock at home base — loot not deposited");
      return;
    }

    await ensureHunterResupply(ctx);
    await collectFromStorage(ctx);
    // Tell the fleet we are docked and refuelling so any docked wingman tops up
    // its tank and MFCs at the same time (a solo dock does not dock the wingmen).
    await bot.refreshCargo();
    broadcastFleetFuelReport(ctx, "primary");
    broadcastFleetRefuelIntent(ctx);
    await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
    await ensureInsured(ctx);
    await bot.checkSkills();
    await ensureUndocked(ctx);
    ctx.log("info", "Resupplied at home base — resuming patrol");
  } catch (e) {
    ctx.log("error", `Error returning to home base: ${e}`);
  }
}

async function handleNavigationBattleInterrupt(ctx: RoutineContext, settings: ReturnType<typeof getHunterSettings>): Promise<void> {
  // Check via API first to validate/clear stale WebSocket state
  let battleStatus: Awaited<ReturnType<typeof getBattleStatus>> = null;
  let apiChecked = false;
  
  try {
    battleStatus = await getBattleStatus(ctx);
    apiChecked = true;
    if (!battleStatus && ctx.bot.isInBattle()) {
      // API says no battle, but WebSocket says there is one - clear stale state
      ctx.log("combat", `Clearing stale WebSocket battle state (API reports no battle)`);
      ctx.bot.currentBattle.inBattle = false;
      ctx.bot.currentBattle.battleId = null;
      ctx.bot.currentBattle.participants = [];
      return;
    }
  } catch (e) {
    // API check failed - fall back to WebSocket state
    ctx.log("combat", `API battle check failed, relying on WebSocket state`);
  }
  
  // If API check succeeded and returned no battle, we're done
  if (apiChecked && !battleStatus) return;
  
  // API failed, check WebSocket state as fallback
  if (!battleStatus && ctx.bot.isInBattle()) {
    battleStatus = {
      battle_id: ctx.bot.currentBattle.battleId || "",
      participants: ctx.bot.currentBattle.participants as any,
      is_participant: true,
    } as any;
  }
  
   if (!battleStatus) return;

   // If attacked by police during navigation, flee and leave system — do not fight.
   if (battleStatus.participants && await checkAndFleeFromBattlePolice(ctx, battleStatus.participants)) {
     return;
   }
    // Don't get pulled into a one-shot creature battle another hunter is already solo'ing
    // (and likely claimed). Leviathans still pass through for the group assist.
    if (isWeakCreatureBattleAlreadyHandled(ctx, battleStatus, settings.coordinationMode)) {
    ctx.log("combat", `â­ï¸ Navigation battle (ID: ${battleStatus.battle_id}) skipped â€” non-leviathan creature already handled by an ally`);
    return;
  }

  // 3+ sides = flee immediately and hold until battle ends (prevent friendly fire on friendlies)
  if (await checkAndFleeFromMultiSideBattle(ctx, battleStatus)) {
    return;
  }

  ctx.log("combat", `âš ï¸ Navigation interrupted by battle (ID: ${battleStatus.battle_id}) - hunter fights, not flees!`);

  const analysis = await analyzeExistingBattle(ctx, settings.maxAttackTier, settings.minPiratesToFlee);
  if (!analysis.shouldJoin) {
    ctx.log("combat", `Skipping battle: ${analysis.reason}`);
    return;
  }

  if (analysis.sideId !== undefined) {
    ctx.log("combat", `Joining battle on side ${analysis.sideId} - FIGHTING!`);
    const engageResp = await ctx.bot.exec("battle", { action: "engage", side_id: analysis.sideId.toString() });
    if (engageResp.error) {
      const errMsg = engageResp.error.message.toLowerCase();
      if (errMsg.includes("already in a battle") || errMsg.includes("already_in_battle")) {
        ctx.log("combat", "Already in battle â€” proceeding to fight");
      } else {
        ctx.log("error", `Failed to join battle: ${engageResp.error.message}`);
        return;
      }
    }

const spoolEnemy = (battleStatus?.participants ?? []).find((p: any) => p.side_id !== analysis.sideId && !p.is_destroyed && !isBrandedCreature(p.username || "") && isRepeaterSpoolName(p.username || ""));
    const enemy = spoolEnemy ?? (battleStatus?.participants ?? []).find((p: any) => {
      if (p.side_id === analysis.sideId || p.is_destroyed || isBrandedCreature(p.username || "")) return false;
      const shipClass = (p.ship_class || "").toLowerCase();
      const kind = ((p as any).kind || "").toLowerCase();
      if (shipClass === "station" || kind === "station") return false;
      return true;
    });
    const fakeTarget = enemy ? { id: enemy.player_id || enemy.username || "", name: enemy.username || enemy.player_id || "enemy" } as any : null;
    await fightJoinedBattle(ctx, fakeTarget, settings.fleeThreshold, settings.fleeFromTier, settings.maxAttackTier, settings.repairThreshold, false, settings.shieldRechargePct, settings.onlyNPCs, settings.cloakOnStart, true);
  }
}

// â”€â”€ Security level helpers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

function isHuntableSystem(securityLevel: string | number | undefined | null): boolean {
  if (securityLevel == null || securityLevel === "") return false;
  const level = String(securityLevel).toLowerCase().trim();

  if (level.includes("low") || level.includes("frontier") ||
      level.includes("lawless") || level.includes("null") ||
      level.includes("unregulated") || level.includes("minimal")) return true;

  if (level.includes("high") || level.includes("medium") ||
      level.includes("maximum") || level.includes("empire")) return false;

  const numeric = parseInt(level, 10);
  if (!isNaN(numeric)) return numeric <= 25;

  return false;
}

function findNearestHuntableSystem(bot: { routineName: string | null }, fromSystemId: string): string | null {
  // Phase 1: BFS through stored connections
  const visited = new Set<string>([fromSystemId]);
  const queue: string[] = [fromSystemId];

  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const conn of mapStore.getConnections(current)) {
      if (visited.has(conn.system_id)) continue;
      visited.add(conn.system_id);

      const secLevel = conn.security_level || mapStore.getSystem(conn.system_id)?.security_level;
      if (isHuntableSystem(secLevel)) return conn.system_id;

      queue.push(conn.system_id);
    }
  }

  // Phase 2: scan all known systems
  const blacklist = getEffectiveSystemBlacklist(bot);
  for (const systemId of mapStore.getAllSystemIds()) {
    if (visited.has(systemId)) continue;
    // Skip blacklisted systems
    if (blacklist.some(b => b.toLowerCase() === systemId.toLowerCase())) continue;
    const sys = mapStore.getSystem(systemId);
    if (!sys || !isHuntableSystem(sys.security_level)) continue;
    if (mapStore.findRoute(fromSystemId, systemId, blacklist)) return systemId;
  }

  return null;
}

function isSafeSystem(securityLevel: string | number | undefined | null): boolean {
  if (securityLevel == null || securityLevel === "") return false;
  const level = String(securityLevel).toLowerCase().trim();

  if (level.includes("high") || level.includes("maximum") ||
      level.includes("empire")) return true;

  if (level.includes("low") || level.includes("frontier") ||
      level.includes("lawless") || level.includes("null") ||
      level.includes("unregulated") || level.includes("medium") ||
      level.includes("minimal")) return false;

  const numeric = parseInt(level, 10);
  if (!isNaN(numeric)) return numeric > 50;
  return false;
}

function findNearestSafeSystem(fromSystemId: string): string | null {
  const visited = new Set<string>([fromSystemId]);
  const queue: string[] = [fromSystemId];

  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const conn of mapStore.getConnections(current)) {
      if (visited.has(conn.system_id)) continue;
      visited.add(conn.system_id);

      const secLevel = conn.security_level || mapStore.getSystem(conn.system_id)?.security_level;
      if (isSafeSystem(secLevel)) return conn.system_id;

      queue.push(conn.system_id);
    }
  }
  return null;
}

// â”€â”€ Mission helpers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

const COMBAT_MISSION_KEYWORDS = [
  "bounty", "pirate", "hunt", "kill", "eliminate", "destroy", "drifter",
  "combat", "hostile", "contract", "patrol", "neutralize",
];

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
    Array.isArray(r.missions) ? r.missions :
    []
  ) as Array<Record<string, unknown>>;

  for (const mission of available) {
    if (activeCount >= 5) break;

    const missionId = (mission.id as string) || (mission.mission_id as string) || "";
    if (!missionId) continue;

    const name = ((mission.name as string) || "").toLowerCase();
    const desc = ((mission.description as string) || "").toLowerCase();
    const type = ((mission.type as string) || "").toLowerCase();

    if (!COMBAT_MISSION_KEYWORDS.some(kw => name.includes(kw) || desc.includes(kw) || type.includes(kw))) continue;

    const acceptResp = await bot.exec("accept_mission", { mission_id: missionId });
    if (!acceptResp.error) {
      activeCount++;
      ctx.log("info", `Mission accepted: ${(mission.name as string) || missionId} (${activeCount}/5 active)`);
    }
  }
}
async function completeActiveMissions(ctx: RoutineContext): Promise<void> {
  const { bot } = ctx;
  if (!bot.docked) return;

  const activeResp = await bot.exec("get_active_missions");
  if (!activeResp.result || typeof activeResp.result !== "object") return;

  const r = activeResp.result as Record<string, unknown>;
  const missions = (
    Array.isArray(r) ? r :
    Array.isArray(r.missions) ? r.missions :
    []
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
// â”€â”€ Safe-system docking â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

async function navigateToSafeStation(ctx: RoutineContext, safetyOpts: { fuelThresholdPct: number; hullThresholdPct: number }): Promise<boolean> {
  const { bot } = ctx;

  const currentSec = mapStore.getSystem(bot.system)?.security_level;
  if (!isSafeSystem(currentSec)) {
    const safeSystem = findNearestSafeSystem(bot.system);
    if (safeSystem) {
      const sys = mapStore.getSystem(safeSystem);
      ctx.log("travel", `Heading to safe system ${sys?.name || safeSystem} (${sys?.security_level}) for repairs...`);
      const arrived = await navigateToSystem(ctx, safeSystem, { ...safetyOpts, skipBlacklist: true, joinBattles: true });
      if (!arrived) {
        ctx.log("error", "Could not reach safe system â€” attempting local dock");
      }
    } else {
      ctx.log("info", "No safe system mapped yet â€” docking locally");
    }
  }

  const { pois } = await getSystemInfo(ctx);
  const station = findStation(pois, "repair") || findStation(pois);
  if (station) {
    const tResp = await bot.exec("travel", { target_poi: station.id });
    if (tResp.error && !tResp.error.message.includes("already")) {
      ctx.log("error", `Travel to station failed: ${tResp.error.message}`);
    }
    bot.poi = station.id;
  }

  const dockResp = await bot.exec("dock");
  if (dockResp.error && !dockResp.error.message.includes("already")) {
    ctx.log("error", `Dock failed: ${dockResp.error.message}`);
    return false;
  }
  bot.docked = true;
  await collectFromStorage(ctx);
  await ensureHunterResupply(ctx);
  return true;
}


function findNextHuntSystem(fromSystemId: string): string | null {
  const conns = mapStore.getConnections(fromSystemId);
  if (conns.length === 0) return null;

  // Priority 1: adjacent lawless/null-sec system
  for (const conn of conns) {
    const sec = String(conn.security_level || mapStore.getSystem(conn.system_id)?.security_level || "").toLowerCase();
    if (sec.includes("lawless") || sec.includes("null") || sec.includes("unregulated")) {
      return conn.system_id;
    }
  }

  // Priority 2: any adjacent huntable system
  for (const conn of conns) {
    const sec = conn.security_level || mapStore.getSystem(conn.system_id)?.security_level;
    if (isHuntableSystem(sec)) return conn.system_id;
  }

  // Priority 3: unmapped adjacent system
  const unmapped = conns.find(c => !mapStore.getSystem(c.system_id)?.security_level);
  if (unmapped) return unmapped.system_id;

  return null;
}

function findSystemsWithinRadius(fromSystemId: string, maxJumps: number): string[] {
  const normalizedFrom = fromSystemId.toLowerCase().replace(/_/g, ' ');
  let resolvedSystemId: string | null = null;
  
  if (mapStore.getSystem(fromSystemId)) {
    resolvedSystemId = fromSystemId;
  } else {
    for (const sysId of mapStore.getAllSystemIds()) {
      const sys = mapStore.getSystem(sysId);
      if (!sys) continue;
      const sysName = (sys.name || sysId).toLowerCase().replace(/_/g, ' ');
      const connNames = (sys.connections || []).map(c => 
        ((c.system_name || c.system_id) || "").toLowerCase().replace(/_/g, ' ')
      );
      if (sysName === normalizedFrom || connNames.includes(normalizedFrom)) {
        resolvedSystemId = sysId;
        break;
      }
    }
  }
  
  if (!resolvedSystemId) {
    return [];
  }
  
  const result: string[] = [];
  const visited = new Set<string>([resolvedSystemId]);
  const queue: Array<{ id: string; hops: number }> = [{ id: resolvedSystemId, hops: 0 }];
  
  while (queue.length > 0) {
    const current = queue.shift()!;
    result.push(current.id);
    
    if (current.hops >= maxJumps) continue;
    
    const conns = mapStore.getConnections(current.id);
    for (const conn of conns) {
      const nextId = conn.system_id;
      if (!nextId || visited.has(nextId)) continue;
      
      visited.add(nextId);
      queue.push({ id: nextId, hops: current.hops + 1 });
    }
  }
  
  return result;
}

/**
 * Resolve a system reference (ID or name) to a canonical system ID from the
 * map store. Returns null if the system cannot be found.
 */
function resolveSystemId(ref: string): string | null {
  const normalized = ref.toLowerCase().replace(/_/g, ' ');
  if (mapStore.getSystem(ref)) return ref;
  for (const sysId of mapStore.getAllSystemIds()) {
    const sys = mapStore.getSystem(sysId);
    if (!sys) continue;
    const sysName = (sys.name || sysId).toLowerCase().replace(/_/g, ' ');
    if (sysName === normalized) return sysId;
  }
  return null;
}

// â”€â”€ Ammo management â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

// â”€â”€ Faction alert response â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/** Cooldown per system so we don't divert repeatedly (5 minutes). */
const ALERT_RESPONSE_COOLDOWN_MS = 5 * 60 * 1000;
/** Ignore faction alerts older than this (seconds, if API returns Unix time). */
const ALERT_STALENESS_SECS = 2 * 60;
/** Throttle the "skipping stale ... alert" debug log so it doesn't scroll-spam the console. */
const STALE_ALERT_LOG_MS = 30 * 1000;

/** Map<systemId, lastRespondedTimestamp> â€” persists across loop iterations. */
const respondedAlerts = new Map<string, number>();
/** Per-bot dedup: Set of help-request message keys already acted on (key: sender|timestamp). */
const handledHelpRequestMsgs = new Map<string, Set<string>>();
/** Map<systemId, lastOutOfRangeLogTimestamp> â€” prevents re-logging "out of range" for the same system every tick. */
const outOfRangeAlertSystems = new Map<string, number>();
/** Don't re-log "out of range" for the same system more than once per 10 minutes. */
const OUT_OF_RANGE_LOG_COOLDOWN_MS = 10 * 60 * 1000;

// â”€â”€ Hunter-to-Hunter coordination (non-API bot chat channel) â”€â”€
//
// When a hunter engages a creature (or pirate) it broadcasts an "assist" message
// on the in-memory bot chat channel. Other hunters in the SAME POI pick it up and
// join the fight. This is how faction members get pulled into a creature battle
// they'd otherwise miss (the server does not auto-add same-POI allies).

interface HunterCoordRequest {
  sender: string;
  system: string;
  poi: string;
  targetName: string;
  targetId: string;
  creature: boolean;
  timestamp: number;
}

/** Per-bot pending coordination requests (drained by the routine loop). */
const coordRequests = new Map<string, HunterCoordRequest[]>();
/** Per-bot dedupe set of requests we've already acted on (key: targetId|sender). */
const coordHandled = new Map<string, Set<string>>();
/** Bots that already have a message handler registered. */
const coordListeners = new Set<string>();
/** True while we are engaging a target as a coordination *response* â€” suppresses
 *  our own broadcast so responders don't echo the assist request back. */
let coordResponding = false;

// â”€â”€ Creature "claim" lock (non-API bot chat channel) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// Because we no longer want multiple hunters piling onto a weak one-shot creature
// (it only splits loot at the crowded choke-point POIs all the tour bots share),
// the first hunter to start attacking a non-leviathan creature "claims" it over the
// in-memory bot chat channel. Other hunters in the same process honour the claim and
// skip that creatureId so they pick a different target instead.
//
// Leviathans are explicitly NOT claimed â€” they still get the full assist broadcast
// (see isLeviathanCreature / broadcastHunterAssist) so the whole wing lands on them.

/** How long a claim stays valid before it is treated as stale (ms). Covers the case
 *  where the claiming bot dies mid-fight and never releases the lock. */
const CREATURE_CLAIM_TTL_MS = 5 * 60 * 1000;
/** Map<creatureId, { claimer, expires }> â€” shared across all bots in this process. */
const creatureClaims = new Map<string, { claimer: string; expires: number }>();

function releaseExpiredCreatureClaims(): void {
  const now = Date.now();
  for (const [id, claim] of creatureClaims) {
    if (claim.expires <= now) creatureClaims.delete(id);
  }
}

import { writeFileSync, existsSync, readFileSync, mkdirSync } from "fs";
import { join } from "path";

const DATA_DIR = join(process.cwd(), "data");
const BIG_CREATURE_CLAIMS_FILE = join(DATA_DIR, "big_creature_claims.json");

function ensureDataDir(): void {
  if (!existsSync(DATA_DIR)) {
    mkdirSync(DATA_DIR, { recursive: true });
  }
}

function loadBigCreatureClaimsFromFile(): Record<string, { claimer: string; expires: number }> {
  try {
    if (!existsSync(BIG_CREATURE_CLAIMS_FILE)) return {};
    const parsed = JSON.parse(readFileSync(BIG_CREATURE_CLAIMS_FILE, "utf-8")) as Record<string, { claimer: string; expires: number }>;
    return parsed || {};
  } catch {
    return {};
  }
}

function saveBigCreatureClaimsToFile(claims: Record<string, { claimer: string; expires: number }>): void {
  try {
    ensureDataDir();
    writeFileSync(BIG_CREATURE_CLAIMS_FILE, JSON.stringify(claims, null, 2), "utf-8");
  } catch {
    // best-effort persistence
  }
}

function syncBigCreatureClaimsToFile(): void {
  const now = Date.now();
  const claims: Record<string, { claimer: string; expires: number }> = {};
  for (const [key, claim] of bigCreatureHuntAnnouncements) {
    if (claim.expires > now) {
      claims[key] = claim;
    }
  }
  saveBigCreatureClaimsToFile(claims);
}

function loadPersistedBigCreatureClaims(): void {
  const claims = loadBigCreatureClaimsFromFile();
  const now = Date.now();
  for (const [key, claim] of Object.entries(claims)) {
    if (claim.expires > now) {
      bigCreatureHuntAnnouncements.set(key, claim);
    }
}
}

// — Protect Here Routine (stay in one POI near station, wait 3 ticks before attacking) —

async function* protectHereRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;

  await bot.refreshLocation();
  let totalKills = 0;

  // Store the original position to stay in
  const originalSystem = bot.system;
  const originalPoi = bot.poi;

  if (!originalPoi) {
    ctx.log("error", "No current POI set — cannot operate in protect_here mode");
    return;
  }

  ctx.log("info", `Protect Here mode: staying in ${originalPoi} (${originalSystem}) — waiting 3 ticks before engaging pirates`);

  // Track how many scans we've seen a target without engaging (3-tick delay)
  let targetWaitTicks = new Map<string, number>();

  while (bot.state === "running") {
    // — Death recovery —
    const settings = getHunterSettings(bot.username);
    const death = await handleDeath(ctx, settings);
    if (death === "stop") return;
    if (death === "wait") continue;

    // — Status —
    yield "get_status";
    await bot.refreshLocation();
    logStatus(ctx);

    // — Position update for visual display —
    yield "get_system";
    await bot.exec("get_system");
    yield "get_poi";
    if (bot.poi) await bot.exec("get_poi", { poi_id: bot.poi });

    // — Battle check — defend if under attack —
    const battleStatus = await getBattleStatus(ctx);
    if (battleStatus && battleStatus.is_participant) {
      ctx.log("combat", `⚔️ Station under attack (ID: ${battleStatus.battle_id}) — defending as hunter!`);
      await stationProtectionFight(ctx, settings);
      ctx.log("info", "Station defense complete — returning to protection post.");
      if (bot.system !== originalSystem) {
        ctx.log("travel", `Returning to protect system ${originalSystem}...`);
        const safetyOpts = {
          fuelThresholdPct: settings.refuelThreshold,
          hullThresholdPct: settings.repairThreshold,
          autoCloak: false,
          skipBlacklist: true,
          isCombatBot: true,
          joinBattles: true,
          allowWormholes: true,
          preferServerRoute: true,
        };
        const arrived = await navigateToSystem(ctx, originalSystem, safetyOpts);
        if (!arrived) {
          ctx.log("error", `Could not return to ${originalSystem} — staying in ${bot.system}`);
        }
      }
      if (bot.poi !== originalPoi) {
        ctx.log("travel", `Returning to protect POI ${originalPoi}...`);
        const travelResp = await bot.exec("travel", { target_poi: originalPoi });
        if (travelResp.error && !travelResp.error.message.includes("already")) {
          ctx.log("error", `Failed to return to POI ${originalPoi}: ${travelResp.error.message}`);
        } else {
          bot.poi = originalPoi;
        }
      }
      await dockAtStation(ctx);
      continue;
    }

    // — Skip fuel/cargo checks entirely (permanent station guard) —
    // No fuel check, no cargo full check, no return-home logic

    // — Hull check — retreat to repair if critical —
    await bot.refreshShip();
    const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    if (hullPct <= settings.repairThreshold) {
      ctx.log("system", `Hull at ${hullPct}% — retreating to high-security system for repairs`);
      yield "emergency_repair";
      const safetyOpts = {
        fuelThresholdPct: settings.refuelThreshold,
        hullThresholdPct: settings.repairThreshold,
        autoCloak: false,
        skipBlacklist: true,
        isCombatBot: true,
        joinBattles: true,
        allowWormholes: true,
        preferServerRoute: true,
      };
      const docked = await navigateToSafeStation(ctx, safetyOpts);
      if (docked) {
        await completeActiveMissions(ctx);
        await repairShip(ctx);
        await tryRefuel(ctx, { skipApprovedCheck: true });
        await checkAndAcceptMissions(ctx);
        await ensureInsured(ctx);
        await bot.checkSkills();
        await ensureUndocked(ctx);
        // Return to protect position
        if (bot.system !== originalSystem) {
          ctx.log("travel", `Returning to protect system ${originalSystem}...`);
          const arrived = await navigateToSystem(ctx, originalSystem, safetyOpts);
          if (!arrived) {
            ctx.log("error", `Could not return to ${originalSystem} — staying in ${bot.system}`);
          }
        }
        if (bot.poi !== originalPoi) {
          ctx.log("travel", `Returning to protect POI ${originalPoi}...`);
          const travelResp = await bot.exec("travel", { target_poi: originalPoi });
          if (travelResp.error && !travelResp.error.message.includes("already")) {
            ctx.log("error", `Failed to return to POI ${originalPoi}: ${travelResp.error.message}`);
          } else {
            bot.poi = originalPoi;
          }
        }
      }
      // Clear target wait tracking after returning from repair
      targetWaitTicks.clear();
      continue;
    }

    // â”€â”€ Flee threshold check — emergency return home if hull critical â”€â”€
    if (await checkFleeThresholdAndHandleFleet(ctx, settings)) {
      return; // Exit routine, return_home will be scheduled
    }

    // — Faction alert check — only respond if in current system —
    yield "faction_alert_check";
    const alertTarget = await checkFactionAlerts(ctx, settings.responseRange);
    if (alertTarget && alertTarget !== bot.system) {
      ctx.log("info", `Faction alert in ${alertTarget} — ignoring (protect_here mode)`);
    }

    // — Wait and scan for targets —
    ctx.log("info", `Waiting for targets at ${originalPoi}...`);
    yield "scan_for_targets";
    await ensureObservationSubscribed();
    const obsResult = await getObservationOrNearby(bot);
    const nearbyData = obsResult.result;
    const isObservation = obsResult.isObservation;

    if (!nearbyData) {
      ctx.log("error", `No observation/nearby data at ${originalPoi}`);
      await ctx.sleep(5000);
      continue;
    }

    if (isObservation) {
      ctx.log("debug", `obs: ${getObservationDebugLine(bot)}`);
    }

    // Track player names and wildlife from observation or nearby scan
    bot.trackNearbyPlayers(nearbyData);
    bot.trackWildlife(nearbyData); bot.trackRepeaters(nearbyData);

    // Check if we got pulled into battle during scanning
    await handleUnexpectedBattle(ctx, settings.maxAttackTier, settings.minPiratesToFlee, settings.fleeThreshold, settings.fleeFromTier, settings.repairThreshold, settings.onlyNPCs, settings.boardingEnabled, settings.boardingShieldThreshold, settings.boardingMarines, settings.shieldRechargePct, settings.cloakOnStart);

    // Immediate reaction to pirate scan notification (NPC only, not player scans)
    if ((nearbyData as any).notifications) {
      const notifs = Array.isArray((nearbyData as any).notifications) ? (nearbyData as any).notifications : [];
      for (const n of notifs) {
        const msg = (n as any)?.data?.message || (n as any)?.message || "";
        if (msg.includes("You were scanned by") && msg.includes("[COMBAT]")) {
          ctx.log("combat", "Pirate scan detected - immediate get_nearby + engage");
          const scanNearby = await bot.exec("get_nearby");
          if (!scanNearby.error) {
            bot.trackNearbyPlayers(scanNearby.result);
            bot.trackWildlife(scanNearby.result); bot.trackRepeaters(scanNearby.result);
               const scanEntities = parseNearby(scanNearby.result);
                 const scanTargets = sortTargetsByPriority([...scanEntities.filter(e => isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) && !isStationEntity(e) && !isEmpireNpcTarget(e, scanNearby.result)), ...findWarTargetsInNearby(scanNearby.result, settings.targetPlayer), ...pickCreatureTargets(scanEntities, bot, settings.huntCreatures, settings.maxCreaturesPerScan, settings.coordinationMode).filter(t => !isEmpireNpcTarget(t, scanNearby.result))]);
            for (const t of scanTargets) {
              await hunterEngage(ctx, t, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
            }
            // top up shields after immediate scan-target engagements
            const ssettings = getHunterSettings(bot.username);
            await topUpShields(ctx, (ssettings.shieldRechargePct ?? 80) / 100);
            await useRepairKits(ctx);
          }
          break;
        }
      }
    }

    const entities = parseNearby(nearbyData);
    const war_targets = findWarTargetsInNearby(nearbyData, settings.targetPlayer);
    const pirate_targets = entities.filter(e => isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) && !isEmpireNpcTarget(e, nearbyData));
    const creature_targets = pickCreatureTargets(entities, bot, settings.huntCreatures, settings.maxCreaturesPerScan, settings.coordinationMode).filter(t => !isEmpireNpcTarget(t, nearbyData));
    let targets = war_targets.length > 0 ? war_targets : [...pirate_targets, ...creature_targets];
    targets = pickUnclaimedBoardingTarget(targets, bot.username);

    if (targets.length === 0) {
      ctx.log("combat", `No targets at ${originalPoi}`);
      // Clean up wait tracking for targets no longer present
      targetWaitTicks.clear();
      if (!settings.disableWreckSalvaging) await scavengeWrecks(ctx);
      await ctx.sleep(5000);
      continue;
    }

    ctx.log("combat", `Found ${pirate_targets.length} pirate(s), ${creature_targets.length} creature(s) at ${originalPoi}`);

    const targetsToEngage = sortTargetsByPriority(targets);

    // — 3-tick delay logic: track which targets we've seen —
    const currentTargetIds = new Set(targetsToEngage.map(t => t.id || t.name));
    const targetsToRemove: string[] = [];
    for (const [trackedId, ticks] of targetWaitTicks.entries()) {
      if (!currentTargetIds.has(trackedId)) {
        targetsToRemove.push(trackedId);
      }
    }
    for (const id of targetsToRemove) {
      targetWaitTicks.delete(id);
    }

    // Filter targets: only engage those we've seen for 3+ ticks
    const readyTargets: NearbyEntity[] = [];
    for (const target of targetsToEngage) {
      const key = target.id || target.name;
      const ticksSeen = targetWaitTicks.get(key) || 0;
      targetWaitTicks.set(key, ticksSeen + 1);
      
      if (ticksSeen >= 3) {
        readyTargets.push(target);
      } else {
        ctx.log("combat", `⏳ ${target.name} detected — waiting ${3 - ticksSeen} more tick(s) before engaging (pirate flee time)`);
      }
    }

    if (readyTargets.length === 0) {
      if (!settings.disableWreckSalvaging) await scavengeWrecks(ctx);
      await ctx.sleep(5000);
      continue;
    }

    ctx.log("combat", `Engaging ${readyTargets.length} target(s) after 3-tick delay`);

    // Engage each ready target
    for (const target of readyTargets) {
      if (bot.state !== "running") break;

      await bot.refreshShip();
      const preHull = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
      if (preHull <= settings.repairThreshold) {
        ctx.log("system", `Hull at ${preHull}% — too low for another fight`);
        break;
      }

      await useRepairKits(ctx);

      // Pre-fight ammo check
      const hasAmmo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
      if (!hasAmmo && !settings.meatShield) {
        ctx.log("combat", "Out of ammo — aborting to resupply");
        break;
      }

      yield "engage";
      const won = await hunterEngage(ctx, target, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);

      if (won) {
        totalKills++;
        ctx.log("combat", `Kill #${totalKills} — looting wreck before next target...`);

        if (!settings.disableWreckSalvaging) {
          yield "loot";
          await scavengeWrecks(ctx);
        }

        // Safety check for new threats
        yield "safety_check";
        const safetyCheckResp = await bot.exec("get_nearby");
        if (!safetyCheckResp.error) {
          bot.trackNearbyPlayers(safetyCheckResp.result);
          await handleUnexpectedBattle(ctx, settings.maxAttackTier, settings.minPiratesToFlee, settings.fleeThreshold, settings.fleeFromTier, settings.repairThreshold, settings.onlyNPCs, settings.boardingEnabled, settings.boardingShieldThreshold, settings.boardingMarines, settings.shieldRechargePct, settings.cloakOnStart);
          const nearbyEntities = parseNearby(safetyCheckResp.result);
          const newThreats = nearbyEntities.filter(e =>
            isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) &&
            !isStationEntity(e) &&
            e.id !== target.id &&
            e.name !== target.name
          );

          if (newThreats.length > 0) {
            ctx.log("combat", `🚨 ${newThreats.length} new pirate(s) detected: ${newThreats.map(t => t.name).join(", ")} — engaging!`);
            for (const newThreat of newThreats) {
              if (bot.state !== "running") break;

              const newWon = await hunterEngage(ctx, newThreat, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
              if (newWon) {
                totalKills++;
                ctx.log("combat", `Kill #${totalKills} (additional threat)`);
              } else {
                ctx.log("combat", "Retreated from new threat");
                break;
              }
            }
          }
        }

        // Post-kill reload
        const hasAmmo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
        if (!hasAmmo && !settings.meatShield) {
          ctx.log("combat", "No ammo after kill — aborting to resupply");
          break;
        }

        await topUpShields(ctx, (settings.shieldRechargePct ?? 80) / 100);
        await useRepairKits(ctx);
        await bot.refreshCargo();
        if (isLowOnFieldConsumables(bot.inventory)) {
          ctx.log("combat", "Low on repair kits or shield charges — stopping to resupply");
          break;
        }
        await bot.refreshShip();
        ctx.log("combat", `Post-fight: hull ${bot.hull}/${bot.maxHull} | ammo ${bot.ammo} | credits ${bot.credits}`);

        // Remove this target from wait tracking since it's dead
        const key = target.id || target.name;
        targetWaitTicks.delete(key);

      } else {
        ctx.log("combat", `Could not engage ${target.name} (already gone, fighting, or retreated) — skipping to next target`);
        await ctx.sleep(800);
      }
    }

    // After fighting, wait a bit before next scan
    await ctx.sleep(5000);
  }
}

// ═════════════════════════════════════════════════════════════════════════════════════════════════════════
//
// Multiple big-creature hunters can pick the same known target without
// coordination. We avoid that by broadcasting our chosen target system/POI
// and ignoring recently announced targets from other hunters when choosing
// ours. Claims are persisted to disk so newly started bots honour existing
// claims even if they missed the in-memory broadcast.

const BIG_CREATURE_HUNT_TTL_MS = 10 * 60 * 1000;
const bigCreatureHuntAnnouncements = new Map<string, { claimer: string; expires: number }>();
const bigCreatureHuntInFlight = new Map<string, string>();

function releaseExpiredBigCreatureHunts(): void {
  const now = Date.now();
  for (const [key, claim] of bigCreatureHuntAnnouncements) {
    if (claim.expires <= now) bigCreatureHuntAnnouncements.delete(key);
  }
  for (const [key, claimer] of bigCreatureHuntInFlight) {
    const persisted = bigCreatureHuntAnnouncements.get(key);
    if (!persisted || persisted.claimer !== claimer) bigCreatureHuntInFlight.delete(key);
  }
  syncBigCreatureClaimsToFile();
}

function announceBigCreatureHunt(bot: Bot, system: string, poi: string, targetName: string): void {
  if (!system || !poi) return;
  const settings = getHunterSettings(bot.username);
  if (settings.coordinationMode === "off") return;
  const key = `${system}|${poi}`;
  const existing = bigCreatureHuntAnnouncements.get(key);
  if (existing && existing.claimer === bot.username) return;
  bigCreatureHuntAnnouncements.set(key, { claimer: bot.username, expires: Date.now() + BIG_CREATURE_HUNT_TTL_MS });
  botChatChannel.send({
    sender: bot.username,
    recipients: [],
    channel: "coordination",
    content: `[BIG CREATURE HUNT] ${bot.username} heading to ${targetName} at ${system}/${poi}`,
    metadata: {
      type: "big_creature_hunt",
      system,
      poi,
      targetName,
    },
  });
  const syncLight = (globalThis as any).syncLight as { queueBigCreatureClaim?: (claim: any) => void } | undefined;
  if (syncLight?.queueBigCreatureClaim) {
    syncLight.queueBigCreatureClaim({
      claimer: bot.username,
      system,
      poi,
      targetName,
      expiresAt: Date.now() + BIG_CREATURE_HUNT_TTL_MS,
    });
  }
  syncBigCreatureClaimsToFile();
}

function isBigCreatureHuntClaimedByOther(system: string, poi: string, username: string): boolean {
  const key = `${system}|${poi}`;
  const claim = bigCreatureHuntAnnouncements.get(key);
  if (!claim) return false;
  if (claim.expires <= Date.now()) {
    bigCreatureHuntAnnouncements.delete(key);
    syncBigCreatureClaimsToFile();
    return false;
  }
  return claim.claimer !== username;
}

function isBigCreatureHuntInFlightOrClaimedByOther(system: string, poi: string, username: string): boolean {
  const key = `${system}|${poi}`;
  if (isBigCreatureHuntClaimedByOther(system, poi, username)) return true;
  const inFlight = bigCreatureHuntInFlight.get(key);
  if (inFlight && inFlight !== username) return true;
  return false;
}

/** Broadcast a claim lock for a non-leviathan creature we're about to engage. */
function claimCreature(ctx: RoutineContext, target: { id: string; name: string }): void {
  const { bot } = ctx;
  if (!bot.system || !bot.poi) return;
  const settings = getHunterSettings(bot.username);
  if (settings.coordinationMode === "off") return;
  const isCreature = !!(target as any).isCreature || isCreatureTarget(target as any, true);
  if (!isCreature || isLeviathanCreature(target.name) || isBrandedCreature(target.name) || isProtectedCreature(target.name)) return;
  const existing = creatureClaims.get(target.id);
  if (existing && existing.claimer === bot.username) return;
  creatureClaims.set(target.id, { claimer: bot.username, expires: Date.now() + CREATURE_CLAIM_TTL_MS });
  botChatChannel.send({
    sender: bot.username,
    recipients: [],
    channel: "coordination",
    content: `[CREATURE CLAIM] ${bot.username} claiming ${target.name} (${target.id}) at ${bot.system}/${bot.poi}`,
    metadata: {
      type: "creature_claim",
      system: bot.system,
      poi: bot.poi,
      targetName: target.name,
      targetId: target.id,
    },
  });
  const syncLight = (globalThis as any).syncLight as { queueCreatureClaim?: (claim: any) => void } | undefined;
  if (syncLight?.queueCreatureClaim) {
    syncLight.queueCreatureClaim({
      claimer: bot.username,
      targetId: target.id,
      targetName: target.name,
      system: bot.system,
      poi: bot.poi,
      expiresAt: Date.now() + CREATURE_CLAIM_TTL_MS,
    });
  }
}

/** True if a different hunter has an active claim on this creatureId. */
function isCreatureClaimedByOther(creatureId: string, username: string): boolean {
  const claim = creatureClaims.get(creatureId);
  if (!claim) return false;
  if (claim.expires <= Date.now()) {
    creatureClaims.delete(creatureId);
    return false;
  }
  return claim.claimer !== username;
}

/**
 * Pick the creatures a hunter should engage, honouring other hunters' claim locks.
 * Leviathans are never filtered (they want the group assist) and are prioritised
 * first. Non-leviathan creatures already claimed by another bot are dropped so the
 * hunter picks a different, unclaimed target instead.
 */
function pickCreatureTargets(entities: NearbyEntity[], bot: Bot, huntCreatures: boolean, max: number, coordinationMode: HunterCoordinationMode): NearbyEntity[] {
  releaseExpiredCreatureClaims();
  const creatures = applyCloudWhalePackRule(entities.filter(e => isCreatureTarget(e, huntCreatures) && !isStationEntity(e) && !isBrandedCreature(e.name) && !isProtectedCreature(e.name)));
  const unclaimed = creatures.filter(e =>
    isLeviathanCreature(e.name) || coordinationMode !== "avoid" || !isCreatureClaimedByOther(e.id, bot.username),
  );
  const result = prioritizeLeviathans(unclaimed).slice(0, Math.max(0, max));
  for (const c of result) {
    if (!isLeviathanCreature(c.name) && !creatureClaims.has(c.id)) {
      creatureClaims.set(c.id, { claimer: bot.username, expires: Date.now() + CREATURE_CLAIM_TTL_MS });
    }
  }
  return result;
}

/**
 * How many times a single system sweep may restart its POI loop after a repeater
 * kill. A repeater's wreck can end up in any POI of the system, so the sweep
 * restarts to visit every POI again and loot them all. The cap stops a system
 * full of repeaters from trapping the hunter in an endless POI loop.
 */
const REPEATER_POI_SWEEP_RESET_LIMIT = 3;

/**
 * Pick the repeater NPCs a creature hunter should engage.
 *
 * Repeaters live in their own `get_nearby` section and behave like creatures in
 * combat: they are attacked the same way (no boarding) and shoot back once one
 * of them is destroyed. Sorted by hull so the biggest relay is dropped first.
 */
function pickRepeaterTargets(entities: NearbyEntity[], max: number): NearbyEntity[] {
  return entities
    .filter(e => isRepeaterTarget(e) && !isStationEntity(e))
    .sort((a, b) => (b.maxHull || b.hull || 0) - (a.maxHull || a.hull || 0))
    .slice(0, Math.max(0, max));
}

/**
 * Wrapper around engageTarget that broadcasts a hunter-assist request (so same-POI
 * allies can join) before fighting. Skips the broadcast when we are ourselves
 * responding to someone else's assist request, to avoid echo loops.
 */
async function hunterEngage(
  ctx: RoutineContext,
  target: { id: string; name: string; isCreature?: boolean; type?: string },
  fleeThreshold: number,
  fleeFromTier: PirateTier,
  minPiratesToFlee: number,
  maxAttackTier: PirateTier,
  sideId?: number,
  skipScan: boolean = false,
  repairThreshold: number = 0,
  onlyNPCs: boolean = false,
  cloakOnStart: boolean = false,
): Promise<boolean> {
  const isCreature = !!target.isCreature || target.type === "creature" || target.id.startsWith("crt_") || isCreatureName(target.name);
  if (!coordResponding) {
    broadcastHunterAssist(ctx, target, isCreature);
    claimCreature(ctx, target);
  }
  const hsettings = getHunterSettings(ctx.bot.username);
  return engageTarget(ctx, target as any, fleeThreshold, fleeFromTier, minPiratesToFlee, maxAttackTier, sideId, skipScan, repairThreshold, onlyNPCs, cloakOnStart, hsettings.shieldRechargePct ?? 80, hsettings.ammoThreshold, hsettings.maxReloadAttempts, hsettings.ammoReloadAbsoluteThreshold,     hsettings.ammoReloadPercentThreshold, true);
}

// â”€â”€ Boarding claim lock (non-API bot chat channel) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// When a hunter starts boarding a target it broadcasts a claim on the
// in-memory bot chat channel. Other hunters in the same POI honour the
// claim: with multiple targets they pick a different ship, and with only
// one target they switch to brace stance so they do not damage the prize.

function broadcastBoardingClaim(ctx: RoutineContext, target: { id: string; name: string }): void {
  const { bot } = ctx;
  if (!bot.system || !bot.poi) return;
  const settings = getHunterSettings(bot.username);
  if (settings.coordinationMode === "off") return;
  boardingClaims.set(target.id, { claimer: bot.username, expires: Date.now() + BOARDING_CLAIM_TTL_MS });
  botChatChannel.send({
    sender: bot.username,
    recipients: [],
    channel: "coordination",
    content: `[BOARDING CLAIM] ${bot.username} boarding ${target.name} (${target.id}) at ${bot.system}/${bot.poi}`,
    metadata: {
      type: "hunter_boarding_claim",
      system: bot.system,
      poi: bot.poi,
      targetName: target.name,
      targetId: target.id,
    },
  });
}

/** Register the bot's coordination listener once. */
function ensureHunterCoordListener(username: string): void {
  if (coordListeners.has(username)) return;
  coordListeners.add(username);
  if (!coordRequests.has(username)) coordRequests.set(username, []);
  if (!coordHandled.has(username)) coordHandled.set(username, new Set());

  botChatChannel.onMessage(username, (msg) => {
    if (msg.channel !== "coordination") return;
    if (msg.sender === username) return;
    const settings = getHunterSettings(username);
    if (settings.coordinationMode === "off") return;
    const meta = (msg.metadata || {}) as Record<string, unknown>;
    if (meta.type === "hunter_assist") {
      const system = (meta.system as string) || "";
      const poi = (meta.poi as string) || "";
      if (!system || !poi) return;
      const req: HunterCoordRequest = {
        sender: msg.sender,
        system,
        poi,
        targetName: (meta.targetName as string) || "",
        targetId: (meta.targetId as string) || "",
        creature: !!(meta.creature),
        timestamp: msg.timestamp,
      };
      coordRequests.get(username)!.push(req);
    } else if (meta.type === "creature_claim") {
      const targetId = (meta.targetId as string) || "";
      if (!targetId) return;
      const incomingClaimer = (msg.sender || "").trim();
      if (!incomingClaimer) return;
      const existing = creatureClaims.get(targetId);
      if (existing && existing.claimer === incomingClaimer) return;
      creatureClaims.set(targetId, { claimer: incomingClaimer, expires: Date.now() + CREATURE_CLAIM_TTL_MS });
    } else if (meta.type === "hunter_boarding_claim") {
      const targetId = (meta.targetId as string) || "";
      if (targetId) {
        boardingClaims.set(targetId, { claimer: msg.sender, expires: Date.now() + BOARDING_CLAIM_TTL_MS });
      }
    } else if (meta.type === "big_creature_hunt") {
      const system = (meta.system as string) || "";
      const poi = (meta.poi as string) || "";
      if (!system || !poi) return;
      const key = `${system}|${poi}`;
      const incomingClaimer = (msg.sender || "").trim();
      if (!incomingClaimer) return;
      const existing = bigCreatureHuntAnnouncements.get(key);
      if (existing && existing.claimer === incomingClaimer) return;
      bigCreatureHuntAnnouncements.set(key, { claimer: incomingClaimer, expires: Date.now() + BIG_CREATURE_HUNT_TTL_MS });
    } else if (meta.type === "help_request") {
      const system = (meta.system as string) || "";
      const poi = (meta.poi as string) || "";
      if (!system || !poi) return;
      const req: HunterCoordRequest = {
        sender: msg.sender,
        system,
        poi,
        targetName: "",
        targetId: "",
        creature: false,
        timestamp: msg.timestamp,
      };
      coordRequests.get(username)!.push(req);
    }
  });
}

/** Broadcast that we're engaging a target so same-POI allies can join in. */
function broadcastHunterAssist(ctx: RoutineContext, target: { id: string; name: string }, creature: boolean): void {
  const { bot } = ctx;
  if (!bot.system || !bot.poi) return;
  const settings = getHunterSettings(bot.username);
  if (settings.coordinationMode === "off") return;
  // Branded creatures are NEVER broadcast â€” they belong to another faction.
  if (creature && isBrandedCreature(target.name)) return;
  // Protected creatures (e.g. Cloudwhale Calf) are NEVER broadcast — they must
  // not be attacked or drawn into combat via assist requests.
  if (creature && isProtectedCreature(target.name)) return;
  if (creature && settings.coordinationMode === "avoid" && !isLeviathanCreature(target.name)) return;
  botChatChannel.send({
    sender: bot.username,
    recipients: [],
    channel: "coordination",
    content: `[HUNTER ASSIST] ${bot.username} engaging ${target.name} (${creature ? "creature" : "pirate"}) at ${bot.system}/${bot.poi}`,
    metadata: {
      type: "hunter_assist",
      system: bot.system,
      poi: bot.poi,
      targetName: target.name,
      targetId: target.id,
      creature,
    },
  });
}

/**
 * After a failed engagement, check if we actually retreated from a live battle
 * (need to abort the patrol) or if the target just vanished / became untargetable
 * (should skip it and keep patrolling).
 */
async function shouldAbortPatrolAfterEngage(ctx: RoutineContext, won: boolean, targetName: string): Promise<boolean> {
  if (won) return false;
  const inBattle = await getBattleStatus(ctx);
  if (inBattle) {
    ctx.log("combat", "Retreated â€” aborting patrol to dock and repair");
    return true;
  }
  ctx.log("combat", `${targetName} unavailable â€” skipping and continuing patrol`);
  return false;
}

/**
 * Drain pending coordination requests and join any battle for a target that is in
 * our current POI. Called from the routine's scan / battle-check cadence so the
 * actual fighting happens inside the generator (never from the event handler).
 */
async function checkHunterCoordRequests(ctx: RoutineContext, settings: ReturnType<typeof getHunterSettings>): Promise<void> {
  const { bot } = ctx;
  if (settings.coordinationMode === "off") return;
  if (bot.docked) return;

  const queue = coordRequests.get(bot.username);
  if (!queue || queue.length === 0) return;
  const handled = coordHandled.get(bot.username)!;

  const pending = queue.splice(0, queue.length);
  for (const req of pending) {
    if (bot.state !== "running") break;
    const key = `${req.targetId}|${req.sender}`;
    if (req.sender === bot.username || handled.has(key)) continue;

    // In avoid mode, only coordinate-assist leviathan creatures.
    // In assist mode, coordinate ALL creatures so the wing can group-assist.
    // Branded creatures are NEVER assisted either â€” they belong to another faction.
    if (req.creature && settings.coordinationMode === "avoid" && (!isLeviathanCreature(req.targetName) || isBrandedCreature(req.targetName))) {
      handled.add(key);
      continue;
    }

    // Only respond to requests from our exact POI.
    if (req.system !== bot.system || req.poi !== bot.poi) {
      // Drop stale cross-POI requests so the queue doesn't grow forever.
      if (Date.now() - req.timestamp > 5 * 60 * 1000) handled.add(key);
      continue;
    }

    // Already fighting something? Don't pile into a second battle.
    const existing = await getBattleStatus(ctx);
    if (existing) {
      handled.add(key);
      continue;
    }

    // Health / supply gate before committing to an assist.
    await bot.refreshShip();
    const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    if (hullPct <= settings.repairThreshold) {
      handled.add(key);
      await ctx.sleep(5000);

      await ctx.sleep(5000);

      continue;
    }
     await ensureObservationSubscribed();
     const nearbyResult = await getObservationOrNearby(bot);
     const nearbyData = nearbyResult.result;
    if (!nearbyData) {
      ctx.log("error", `No observation/nearby data available for assist matching`);
      handled.add(key);
      continue;
    }
    bot.trackNearbyPlayers(nearbyData);
    bot.trackWildlife(nearbyData); bot.trackRepeaters(nearbyData);

    const entities = parseNearby(nearbyData);
    const match = entities.find(e =>
      (req.targetId && e.id === req.targetId) ||
      (req.targetName && e.name === req.targetName) ||
      (req.targetName && e.name.toLowerCase().includes(req.targetName.toLowerCase()))
    );
    if (!match) {
      // Target not visible here anymore â€” mark handled to avoid re-polling forever.
      handled.add(key);
      continue;
    }

    const valid = req.creature
      ? isCreatureTarget(match, true) && !isBrandedCreature(match.name) && !isProtectedCreature(match.name)
      : isPirateTarget(match, settings.onlyNPCs, settings.maxAttackTier);
    if (!valid) {
      if (req.creature && isProtectedCreature(req.targetName)) {
        ctx.log("combat", `Skipping assist: ${req.targetName} is a protected creature (hatchling/calf/young)`);
      }
      handled.add(key);
      continue;
    }

    handled.add(key);
    ctx.log("combat", `ðŸ¤ Hunter coordination: ${req.sender} requested assist vs ${req.targetName} â€” joining battle at ${req.poi}!`);
    coordResponding = true;
    try {
      await hunterEngage(ctx, match, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
    } finally {
      coordResponding = false;
    }
  }
}
/** Extract the system ID from a [COMBAT WARNING], [HULL DAMAGE], or [HELP REQUEST] message. */
function extractAlertSystem(content: string, metadata?: Record<string, unknown>): string | null {
  // Prefer metadata if available (structured, reliable)
  if (metadata && typeof metadata.system === "string" && metadata.system) {
    return metadata.system;
  }
  // Fallback: parse from content string ...| sys_xxxx/poi_yyyy
  const match = content.match(/\|\s*(sys_[a-z0-9_]+)\//i);
  return match ? match[1] : null;
}



/**
 * Scan recent faction chat for combat alerts from allied bots.
 * Returns the nearest threatened system if it's within `responseRange` jumps,
 * or null if there's nothing to respond to.
 */
async function checkFactionAlerts(
  ctx: RoutineContext,
  responseRange: number,
): Promise<string | null> {
  const { bot } = ctx;

  // Read from the local bot chat channel (instant, in-process / client-synced)
  // instead of faction chat. Other bots (e.g. glass miner) broadcast help
  // requests there when they are attacked.
  const msgs = botChatChannel.getHistory(undefined, 100);

  const nowMs = Date.now();

  // Per-bot dedup: each alert/help-request message is evaluated ONCE so stale
  // out-of-range requests aren't re-logged and re-checked every loop tick.
  let handled = handledHelpRequestMsgs.get(bot.username);
  if (!handled) {
    handled = new Set<string>();
    handledHelpRequestMsgs.set(bot.username, handled);
  }
  const cutoff = nowMs - ALERT_STALENESS_SECS * 1000;
  for (const k of handled) {
    const ts = Number(k.split("|").pop());
    // Keep ts===0 entries (evaluated once, never re-checked); prune only stale
    // timestamped entries that have aged out of the freshness window.
    if (ts > 0 && !isNaN(ts) && ts < cutoff) handled.delete(k);
  }

  // Walk from newest â†' oldest (slice().reverse() in case order is oldest-first)
  for (const msg of [...msgs].reverse()) {
    const content = (msg.content as string) || "";
    if (!content.includes("[COMBAT WARNING]") && !content.includes("[HULL DAMAGE]") && !content.includes("[HELP REQUEST]")) continue;

    const ts = (msg.timestamp as number) || 0;
    const msgKey = `${msg.sender}|${ts}`;
    // Only evaluate each message once -- mark it handled up front so old /
    // out-of-range requests stop spamming the debug log on every tick.
    if (handled.has(msgKey)) continue;
    handled.add(msgKey);

    // Only fresh alerts (< 2 min old). Messages we can't timestamp are skipped
    // since we can't verify they're fresh.
    if (ts === 0) continue;
    const ageMs = nowMs - ts;
    if (ageMs > ALERT_STALENESS_SECS * 1000) continue;

    const alertSystem = extractAlertSystem(content, msg.metadata as Record<string, unknown> | undefined);
    if (!alertSystem) {
      if (content.includes("[HELP REQUEST]")) {
        ctx.log("debug", `[DEBUG] Hunter ${bot.username} RECEIVED help request but could not extract system: ${content.substring(0, 100)}`);
      }
      continue;
    }

    // Already here — no need to divert
    if (alertSystem === bot.system) continue;

    // Cooldown per system
    const lastMs = respondedAlerts.get(alertSystem) ?? 0;
    if (nowMs - lastMs < ALERT_RESPONSE_COOLDOWN_MS) continue;

    // Check proximity via known map routes (use blacklist)
    const blacklist = getEffectiveSystemBlacklist(bot);
    const route = mapStore.findRoute(bot.system, alertSystem, blacklist);
    if (!route || route.length > responseRange) {
      if (content.includes("[HELP REQUEST]")) {
        const lastOutOfRange = outOfRangeAlertSystems.get(alertSystem) ?? 0;
        if (nowMs - lastOutOfRange >= OUT_OF_RANGE_LOG_COOLDOWN_MS) {
          outOfRangeAlertSystems.set(alertSystem, nowMs);
          ctx.log("debug", `[DEBUG] Hunter ${bot.username} help request for ${alertSystem} out of range (route=${route?.length || "none"}, range=${responseRange})`);
        }
      }
      continue;
    }

    if (content.includes("[HELP REQUEST]")) {
      ctx.log("debug", `[DEBUG] Hunter ${bot.username} RECEIVED help request from ${msg.sender}: system=${alertSystem} metadata.system=${msg.metadata?.system} metadata.poi=${msg.metadata?.poi}`);
      ctx.log("combat", `[DEBUG] Hunter ${bot.username} will respond to help request in ${alertSystem} (${route.length} jumps)`);
    }

    return alertSystem;
  }

  return null;
}

// â”€â”€ Death handling â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// Result of a death check at the top of a routine loop iteration:
//   "ok"   â€” bot is alive, routine should continue
//   "wait" â€” bot is dead but still recovering/unavailable; loop should sleep + continue
//   "stop" â€” stopOnDeath is enabled; routine should return (stop) immediately
type DeathHandleResult = "ok" | "wait" | "stop";

/**
 * Hunter death handling.
 *
 * By default the routine recovers from death (claim insurance, respawn, re-dock/
 * repair) and keeps hunting from wherever it respawns. When `settings.stopOnDeath`
 * is enabled we instead STOP the routine entirely â€” the ship stays where it
 * respawned and the bot does not immediately start hunting from a random point.
 */
async function handleDeath(
  ctx: RoutineContext,
  settings: ReturnType<typeof getHunterSettings>,
): Promise<DeathHandleResult> {
  const { bot } = ctx;
  await bot.refreshShip();
  const dead = bot.hull <= 0 || bot.isDead;
  if (!dead) return "ok";

  if (settings.stopOnDeath) {
    ctx.log(
      "system",
      "ðŸ’€ Death detected and stopOnDeath is enabled â€” stopping hunter routine instead of respawning into a hunt.",
    );
    ctx.bot.stop();
    return "stop";
  }

  const alive = await detectAndRecoverFromDeath(ctx);
  if (!alive) {
    await ctx.sleep(30000);
    return "wait";
  }
  return "ok";
}

// Helper function to format observation updates in a human-readable way
function formatObservationUpdate(payload: any): string {
  const parts = [];

  // Handle nearby_changed (players who arrived or had updates)
  if (payload.nearby_changed && Array.isArray(payload.nearby_changed) && payload.nearby_changed.length > 0) {
    const changes = payload.nearby_changed.map((p: any) => {
      const username = p.username || p.player_id || 'unknown';
      const faction = p.faction_tag || p.faction_id || '';
      const shipClass = p.ship_class || '';
      const shipName = p.ship_name || '';
      const inCombat = p.in_combat ? ' [IN COMBAT]' : '';
      const status = p.status_message || '';
      
      let result = `${username}`;
      if (faction) result += ` [${faction}]`;
      if (shipClass) result += ` ${shipClass}`;
      if (shipName) result += ` "${shipName}"`;
      result += inCombat;
      if (status) result += `: ${status}`;
      return result;
    });
    parts.push(`+${changes.join(', ')}`);
  }

  // Handle nearby_departed (players who left)
  if (payload.nearby_departed && Array.isArray(payload.nearby_departed) && payload.nearby_departed.length > 0) {
    const departed = payload.nearby_departed.map((id: string) => id);
    parts.push(`-${departed.join(', ')}`);
  }

  // Handle system_changed (players who changed systems)
  if (payload.system_changed && Array.isArray(payload.system_changed) && payload.system_changed.length > 0) {
    const changes = payload.system_changed.map((p: any) => {
      const username = p.username || p.player_id || 'unknown';
      const faction = p.faction_tag || p.faction_id || '';
      const shipClass = p.ship_class || '';
      const shipName = p.ship_name || '';
      const inCombat = p.in_combat ? ' [IN COMBAT]' : '';
      const status = p.status_message || '';
      
      let result = `${username}`;
      if (faction) result += ` [${faction}]`;
      if (shipClass) result += ` ${shipClass}`;
      if (shipName) result += ` "${shipName}"`;
      result += inCombat;
      if (status) result += `: ${status}`;
      return result;
    });
    parts.push(`~${changes.join(', ')}`); // Using ~ to indicate system change
  }

  // Handle unknown signature
  if (payload.unknown_signature === true) {
    parts.push('(unknown signature present)');
  }

  return parts.length > 0 ? parts.join(' | ') : '(no changes)';
}

// â”€â”€ Hunter routine â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export const hunterRoutine: Routine = async function* (ctx: RoutineContext) {
  const { bot } = ctx;

  // Check per-bot mode
  const initialSettings = getHunterSettings(bot.username);
  const isFleetArena = isFleetArenaMode(initialSettings.mode);

// Observation setup removed: using polling instead of subscription

  try {
    // Register the bot chat channel listener so allied hunters can pull us into
    // creature/pirate battles happening in our POI.
    ensureHunterCoordListener(bot.username);

    // Cloak on start if cloakOnStart is enabled.
    // Cloaking requires being UNDOCKED, so if we're docked we undock first, activate
    // the cloak, then immediately re-dock so the start-of-routine resupply (which can
    // only run while docked) still works. This prevents the ship from getting stuck
    // undocked with a stale `docked` flag, which made every withdraw fail with not_docked.
    const wasDockedAtStart = bot.docked;
    if (
      !isFleetArena &&
      initialSettings.mode !== "station_protection" &&
      initialSettings.cloakOnStart &&
      !bot.isCloaked
    ) {
      // Undock first if currently docked â€” the cloak command cannot enable while docked.
      if (bot.docked) {
        const undockResp = await bot.exec("undock");
        if (!undockResp.error) {
          bot.docked = false;
        } else {
          ctx.log("warn", `Failed to undock for cloak: ${undockResp.error.message}`);
        }
      }

      const cloakResp = await bot.exec("cloak", { enable: true });
      if (!cloakResp.error) {
        ctx.log("system", "Cloak enabled on routine start (cloakOnStart)");

        // Re-dock so we remain at the station for the start-of-routine resupply.
        if (wasDockedAtStart) {
          const redockResp = await bot.exec("dock");
          if (!redockResp.error || (redockResp.error?.message || "").toLowerCase().includes("already")) {
            bot.docked = true;
          } else {
            ctx.log("warn", `Failed to re-dock after cloak (continuing undocked): ${redockResp.error.message}`);
          }
        }
      } else {
        const msg = cloakResp.error.message.toLowerCase();
        if (!msg.includes("already cloaked") && !msg.includes("already_cloaked")) {
          ctx.log("warn", `Failed to cloak on start: ${cloakResp.error.message}`);
        }
      }
    }

    // Fleet/Arena mode never performs startup logistics or leaves its current POI.
    if (bot.docked && !isFleetArena && initialSettings.mode !== "station_protection") {
      await repairShip(ctx);
      await tryRefuel(ctx, { skipApprovedCheck: true });
      await ensureHunterResupply(ctx);
      await ensureUndocked(ctx);
      await ensureAmmoLoaded(ctx, initialSettings.ammoThreshold, initialSettings.maxReloadAttempts, initialSettings.ammoReloadAbsoluteThreshold, initialSettings.ammoReloadPercentThreshold);
    }

    // Field repair using cargo kits on routine start (in case started with battle damage and not docked)
    if (!isFleetArena && initialSettings.mode !== "station_protection") {
      await useRepairKits(ctx);
    }

    if (initialSettings.mode === "roam_system") {
      yield* roamSystemRoutine(ctx);
      return;
    }
    if (initialSettings.mode === "stationary") {
      yield* stationaryRoutine(ctx);
      return;
    }
    if (initialSettings.mode === "patrol_systems") {
      yield* patrolSystemsRoutine(ctx);
      return;
    }
    if (initialSettings.mode === "cycle_patrols") {
      yield* cyclePatrolsRoutine(ctx);
      return;
    }
    if (initialSettings.mode === "patrol_radius") {
      yield* patrolRadiusRoutine(ctx);
      return;
    }
    if (initialSettings.mode === "station_protection") {
      yield* stationProtectionRoutine(ctx);
      return;
    }
    if (initialSettings.mode === "protect_here") {
      yield* protectHereRoutine(ctx);
      return;
    }
    if (initialSettings.mode === "protect_claims") {
      yield* protectClaimsRoutine(ctx);
      return;
    }

    if (initialSettings.mode === "creature_farm" || initialSettings.mode === "creature_farm_random") {
      yield* creatureFarmRoutine(ctx);
      return;
    }

    if (initialSettings.mode === "repeater_hunter") {
      yield* repeaterHunterRouteRoutine(ctx);
      return;
    }

    if (initialSettings.mode === "hunt_big_creatures") {
      yield* huntBigCreaturesRoutine(ctx);
      return;
    }

    if (isFleetArenaMode(initialSettings.mode)) {
      yield* fleetArenaModeRoutine(ctx);
      return;
    }

    if (initialSettings.mode === "poi_ambush") {
      yield* poiAmbushRoutine(ctx);
      return;
    }

    if (initialSettings.mode === "pvp") {
      yield* pvpRoutine(ctx);
      return;
    }

    if (initialSettings.mode === "boarding") {
      yield* boardingRoutine(ctx);
      return;
    }

    // Default to roam_systems
    yield* roamSystemsRoutine(ctx);
} finally {
     // Clean up observation subscription (replaced with polling)
   }
};

// â”€â”€ Creature Farm Routine â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// Creature-SPECIFIC hunter sub-routine. Differences from the pirate-focused
// roam modes:
//   * It does NOT treat a POI as "empty" after engaging a single creature. It
//     repeatedly re-scans the same POI (up to `maxPassesPerPoi` passes) to mop
//     up respawns, then moves on. The goal is to clear as many creatures as
//     possible for their loot (used to make food).
//   * It farms until the cargo is full (or field consumables / ammo run low),
//     then returns to the home base (hunter homeSystem / homeStation) to deposit
//     loot and restock ammo.
//   * Its route is a Hunter Patrol Profile (hunter.hunterPatrols) assigned to the
//     bot. The profile's `patrolSystems` is the ordered list of systems farmed;
//     the bot does `creatureFarmLoopsPerSystem` loops in each system before
//     advancing to the next (cycling back to the first). Optional per-profile
//     `targetPois` restricts farming to specific POIs.

/** Navigate to the home base, deposit loot, and restock ammo/shields/repair. */
async function returnToCreatureFarmHome(
  ctx: RoutineContext,
  settings: ReturnType<typeof getHunterSettings>,
  homeSystem: string,
  homeStation: string,
): Promise<void> {
  const { bot } = ctx;
  const safetyOpts = {
    fuelThresholdPct: settings.refuelThreshold,
    hullThresholdPct: settings.repairThreshold,
    autoCloak: settings.autoCloak,
    skipBlacklist: true,
    isCombatBot: true,
    joinBattles: true,
    allowWormholes: true,
    preferServerRoute: true,
  };

  // Fight first: an in_battle jump rejection would otherwise turn this into an
  // endless "could not reach home" loop while the hunter is under fire.
  if (await fightActiveBattleBeforeReturnHome(ctx, settings)) return;

  ctx.log("system", `Returning to home base ${homeStation || homeSystem || "(default)"} — depositing loot + restocking ammo...`);
  try {
    // Strict home-base navigation: never dock/dump loot at a random station
    // when the home base cannot be reached — keep the cargo aboard instead.
    const docked = await navigateToHomeBaseAndDock(ctx, homeSystem, homeStation, safetyOpts, settings);
    if (!docked) {
      // A battle that started mid-trip rejects the jump/dock — fight it out
      // rather than spinning on the failed return.
      if (await fightActiveBattleBeforeReturnHome(ctx, settings)) return;
      ctx.log("error", "Could not dock at home base — loot not deposited");
      return;
    }

    // ensureHunterResupply deposits non-protected loot to (faction) storage and
    // withdraws ammo / repair kits / shield charges / fuel cells from storage.
    await ensureHunterResupply(ctx);
    await collectFromStorage(ctx);
    await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
    await ensureInsured(ctx);
    await bot.checkSkills();
    await ensureUndocked(ctx);
    ctx.log("info", "Resupplied at home base — heading back to creature farm");
  } catch (e) {
    ctx.log("error", `Error returning to home base: ${e}`);
  }
}

async function* creatureFarmRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;

  await ensureHunterCoordListener(bot.username);

  await bot.refreshLocation();
  let totalKills = 0;
  // Guard against an infinite resupply loop: if the home base cannot fully
  // restock (e.g. no shield charges in faction storage), isLowOnFieldConsumables
  // stays true and would otherwise send us home every single loop iteration
  // without ever farming. After a resupply we set this and skip the consumable
  // return-home check once so the bot actually leaves for the target system.
  let justResupplied = false;

  // Routing state across the whole run: which profile system we're currently
  // farming. A "loop" = one full sweep of every POI in the system (re-scanning
  // each POI up to creatureFarmMaxPassesPerPoi times to mop up respawns). We do
  // `creatureFarmLoopsPerSystem` loops in the current system, then advance to
  // the next system in the assigned Hunter Patrol Profile, cycling back to the
  // first when we reach the end. Whether we cycle systems forever (singleLoop =
  // false) or return home to restock after each full profile cycle (singleLoop =
  // true) is governed by the hunter.singleLoop setting. These persist for the
  // lifetime of the generator (the routine run).
  let sysIndex = 0;
  let creatureFarmExpandedSystems: string[] = [];
  let stayPoiAnchor: { system: string; poi: string | null } | null = null;

  while (bot.state === "running") {
    const settings = getHunterSettings(bot.username);
    const profile = getHunterPatrolProfile(bot.username);
    if (
      (settings.mode === "creature_farm" && !profile) ||
      (settings.mode === "creature_farm_random" && (!settings.creatureFarmSystems || settings.creatureFarmSystems.length === 0))
    ) {
      const missing = settings.mode === "creature_farm"
        ? "no Hunter Patrol Profile assigned (set hunter.hunterPatrols + hunter.botHunterPatrolAssignments)"
        : "no creatureFarmSystems configured";
      ctx.log("error", `${settings.mode} mode but ${missing}. Waiting 60s...`);
      await ctx.sleep(60000);
      continue;
    }

    let effectiveSystems: string[];
    if (settings.mode === "creature_farm_random") {
      if (creatureFarmExpandedSystems.length === 0) {
        const basePool = settings.creatureFarmSystems;
        const baseSystem = basePool[Math.floor(Math.random() * basePool.length)];
        if (settings.creatureFarmRoamJumps > 0) {
          const resolvedBase = resolveSystemId(baseSystem);
          if (resolvedBase) {
            const expanded = findSystemsWithinRadius(resolvedBase, settings.creatureFarmRoamJumps);
            creatureFarmExpandedSystems = expanded.length > 0 ? expanded : [resolvedBase];
            ctx.log("info", `Creature farm random mode: base=${baseSystem}, expanded to ${creatureFarmExpandedSystems.length} systems (roam ${settings.creatureFarmRoamJumps} jumps)`);
          } else {
            creatureFarmExpandedSystems = basePool;
          }
        } else {
          creatureFarmExpandedSystems = [baseSystem];
          ctx.log("info", `Creature farm random mode: base=${baseSystem}, no roaming`);
        }
      }

      if (settings.creatureFarmUseHistoricalData) {
        const totals = creatureKillStore.getAllSystemTotals();
        const scored = creatureFarmExpandedSystems
          .map(sysId => ({ system: sysId, score: totals[sysId] || 0 }))
          .sort((a, b) => b.score - a.score);
        effectiveSystems = scored.map(s => s.system);
        const topScore = scored[0]?.score || 0;
        if (topScore > 0) {
          ctx.log("info", `Creature farm random: sorted by historical kills (top: ${topScore} in ${scored[0].system})`);
        } else {
          ctx.log("info", "Creature farm random: no historical data yet â€” using random order");
        }
      } else {
        effectiveSystems = creatureFarmExpandedSystems;
      }
    } else {
      effectiveSystems = profile!.patrolSystems;
      if (profile!.creatureFarmCenterSystem && profile!.creatureFarmPatrolRadius) {
        const centerId = resolveSystemId(profile!.creatureFarmCenterSystem);
        if (centerId) {
          const radiusSystems = findSystemsWithinRadius(centerId, profile!.creatureFarmPatrolRadius);
          if (radiusSystems.length > 0) {
            for (let i = radiusSystems.length - 1; i > 0; i--) {
              const j = Math.floor(Math.random() * (i + 1));
              [radiusSystems[i], radiusSystems[j]] = [radiusSystems[j], radiusSystems[i]];
            }
            effectiveSystems = radiusSystems;
            ctx.log("info", `Creature farm radius mode: ${effectiveSystems.length} systems within ${profile!.creatureFarmPatrolRadius} jumps of ${centerId}`);
          } else {
            ctx.log("warn", `No systems found within ${profile!.creatureFarmPatrolRadius} jumps of ${centerId} â€” falling back to profile patrolSystems`);
          }
        } else {
          ctx.log("warn", `Could not resolve creature farm center system ${profile!.creatureFarmCenterSystem} â€” falling back to profile patrolSystems`);
        }
      }
    }

    if (sysIndex >= effectiveSystems.length) {
      sysIndex = 0;
      if (settings.mode === "creature_farm_random") {
        creatureFarmExpandedSystems = [];
      }
    }

    const homeSystem = settings.homeSystem || "";
    const homeStation = settings.homeStation || "";
    let targetSystem = effectiveSystems[sysIndex];
    const targetPois = profile?.targetPois || [];

    // Stay-in-POI mode: lock the bot to its current system (and eventually its
    // current POI) so it re-scans one location for respawns instead of roaming
    // between POIs and systems. The anchor is captured once on first entry and
    // then re-applied every outer-loop iteration to pin `targetSystem`.
    if (settings.stayInPoi) {
      if (!stayPoiAnchor) {
        stayPoiAnchor = { system: bot.system, poi: bot.poi || null };
        ctx.log("system", `Stay-in-POI mode: anchored at ${stayPoiAnchor.system}` +
          (stayPoiAnchor.poi ? ` / ${stayPoiAnchor.poi}` : " â€” will lock to the first POI encountered"));
      }
      targetSystem = stayPoiAnchor.system;
    }
    // `loopsPerSystem` is the number of full POI sweeps to perform in this system
    // before advancing to the next profile system. This is the "loops" setting
    // the user configures (creatureFarmLoopsPerSystem); it drives the inner
    // sweep loop directly. `maxSweeps` is a hidden, non-UI safety ceiling so the
    // loop can never run away even if a bad loopsPerSystem value is supplied.
    const loopsPerSystem = settings.creatureFarmLoopsPerSystem > 0 ? settings.creatureFarmLoopsPerSystem : 3;
    const cargoFullPct = settings.creatureFarmCargoFullPct > 0 ? settings.creatureFarmCargoFullPct : 0.95;
    const maxPasses = settings.creatureFarmMaxPassesPerPoi > 0 ? settings.creatureFarmMaxPassesPerPoi : 6;
    const maxSweeps = settings.creatureFarmMaxSystemSweeps > 0 ? settings.creatureFarmMaxSystemSweeps : 40;
    const loopCap = Math.min(loopsPerSystem, maxSweeps);

    const safetyOpts = {
      fuelThresholdPct: settings.refuelThreshold,
      hullThresholdPct: settings.repairThreshold,
      autoCloak: settings.autoCloak,
      skipBlacklist: true,
      isCombatBot: true,
      joinBattles: true,
      allowWormholes: true,
      preferServerRoute: true,
    };

    // â”€â”€ Death recovery â”€â”€
    const death = await handleDeath(ctx, settings);
    if (death === "stop") return;
    if (death === "wait") continue;

    // â”€â”€ Status â”€â”€
    yield "get_status";
    await bot.refreshLocation();
    logStatus(ctx);

    // â”€â”€ Fuel â”€â”€
    const fueled = await ensureFueledEx(ctx, settings.refuelThreshold, { homeSystem, homeStation, skipBlacklist: true, skipFleeCheck: true });
    if (fueled !== "fueled") {
      await handleFuelCheckFailure(ctx, settings, fueled);
      continue;
    }

    // â”€â”€ Hull â”€â”€
    await bot.refreshShip();
    const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    if (hullPct <= settings.repairThreshold) {
      ctx.log("system", `Hull at ${hullPct}% â€” returning home to repair`);
      await returnToCreatureFarmHome(ctx, settings, homeSystem, homeStation);
      justResupplied = true;
      continue;
    }

    // â”€â”€ Flee threshold check — emergency return home if hull critical â”€â”€
    if (await checkFleeThresholdAndHandleFleet(ctx, settings)) {
      return; // Exit routine, return_home will be scheduled
    }

    // â”€â”€ Low fuel cells check â”€â”€
    await bot.refreshCargo();
    const fuelCellCount = countFuelCellsInInventory(bot.inventory);
    if (settings.returnHomeOnFuelCellsRemaining > 0 && fuelCellCount <= settings.returnHomeOnFuelCellsRemaining) {
      // Can we reach home with remaining tank fuel + cargo cells?
      const canMakeItHome = await canReachHomeWithFuel(ctx, settings);
      if (canMakeItHome) {
        ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining but can reach home — returning to resupply`);
        await returnToHomeAndResupply(ctx, settings);
        justResupplied = true;
        continue;
      }
      ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining and cannot reach home — proceeding anyway`);
    }

    // â”€â”€ Cargo full? â”€â”€
    await bot.refreshCargo();
    const cargoPct0 = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
    if (cargoPct0 >= cargoFullPct) {
      ctx.log("system", `Cargo ${Math.round(cargoPct0 * 100)}% â€” returning home to deposit loot + restock ammo`);
      await returnToCreatureFarmHome(ctx, settings, homeSystem, homeStation);
      justResupplied = true;
      continue;
    }

    // â”€â”€ Ammo â”€â”€
    const hasAmmo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
    if (!hasAmmo && !settings.meatShield) {
      ctx.log("combat", "Out of ammo â€” returning home to restock");
      await returnToCreatureFarmHome(ctx, settings, homeSystem, homeStation);
      justResupplied = true;
      continue;
    }

    // â”€â”€ Field consumables â”€â”€
    // Gated by !justResupplied so a home base that can't fully restock (e.g. no
    // shield charges in faction storage) doesn't trap us in a return-home loop.
    // Only bail to resupply when we are COMPLETELY out of REPAIR KITS (0) â€” a
    // missing shield charge is a luxury we can farm without, and repair kits are
    // the real life-savers (and almost never used by a healthy routine). Using
    // minRepairKits=1 means `< 1` == `=== 0`; minShieldCharges=0 disables the
    // shield check entirely.
    if (isLowOnFieldConsumables(bot.inventory, 1, 0) && !justResupplied) {
      ctx.log("combat", "Low on repair kits / shield charges â€” returning home to resupply");
      await returnToCreatureFarmHome(ctx, settings, homeSystem, homeStation);
      justResupplied = true;
      continue;
    }

    // â”€â”€ Navigate to target system â”€â”€
    if (bot.system !== targetSystem) {
      ctx.log("travel", `Creature farm: heading to target system ${targetSystem}...`);
      const arrived = await navigateToSystem(ctx, targetSystem, safetyOpts);
      if (!arrived) {
        const battleAfterNav = await getBattleStatus(ctx);
        if (battleAfterNav) {
          await handleNavigationBattleInterrupt(ctx, settings);
        } else {
          ctx.log("error", `Could not reach ${targetSystem} â€” retrying next cycle`);
          await ctx.sleep(5000);
        }
        continue;
      }
      await resubscribeObservationAfterMove(bot);
    }

    // We've left home and are committed to farming. Normally we clear the
    // resupply guard so a genuinely depleted stash triggers a real resupply trip
    // later. BUT if the home base could NOT actually restock us (e.g. no repair
    // kits in faction storage) we are STILL completely out â€” bailing back would
    // accomplish nothing and just loop forever. In that case keep the guard set
    // so we stay out and farm with what we have. Shield charges are intentionally
    // ignored here (luxury, not a life-saver).
    if (isLowOnFieldConsumables(bot.inventory, 1, 0)) {
      justResupplied = true;
    } else {
      justResupplied = false;
    }

    // â”€â”€ Farm: sweep the system `loopCap` times (creatureFarmLoopsPerSystem),
    //    re-scanning each POI to catch respawns, then advance to the next
    //    profile system. â”€â”€
    let sweeps = 0;
    let cargoFull = false;
    while (bot.state === "running" && sweeps < loopCap && !cargoFull) {
      sweeps++;
      yield "scan_system";
      const { pois } = await getSystemInfo(ctx);
      let patrolPois = pois.filter(p => !isStationPoi(p));
      if (targetPois && targetPois.length > 0) {
        patrolPois = patrolPois.filter(p => targetPois.includes(p.id) || targetPois.includes(p.name));
      }

      // Stay-in-POI mode: once anchored to a specific POI, only ever farm that
      // one POI each sweep so the bot re-scans it for respawns instead of
      // roaming between POIs. The anchor's poi is null until the first sweep
      // lands on a non-station POI (e.g. when starting from a station).
      const anchor = stayPoiAnchor;
      if (settings.stayInPoi && anchor) {
        if (!anchor.poi && patrolPois.length > 0) {
          anchor.poi = patrolPois[0].id;
          ctx.log("system", `Stay-in-POI mode: locked to POI ${anchor.poi} in ${anchor.system}`);
        }
        if (anchor.poi) {
          const anchoredPoi = patrolPois.find(p => p.id === anchor.poi || p.name === anchor.poi);
          patrolPois = anchoredPoi ? [anchoredPoi] : [];
        }
      }

      if (patrolPois.length === 0) {
        ctx.log("info", "No non-station POIs in target system â€” waiting 30s");
        await ctx.sleep(30000);
        break;
      }

      ctx.log("info", `Creature farm sweep ${sweeps}/${loopCap} â€” ${patrolPois.length} POI(s) in ${targetSystem}`);
      let sweepKills = 0;
      // Set when a repeater dies: its wreck can surface in any POI of the system,
      // so the POI loop restarts to visit every POI again and loot them all.
      let repeaterKilledThisSweep = false;
      let poiSweepRestarts = 0;

      for (let poiIdx = 0; poiIdx < patrolPois.length; poiIdx++) {
        const poi = patrolPois[poiIdx];
        if (bot.state !== "running") break;

        // Mid-loop safety checks
        await bot.refreshShip();
        const midHull = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
        if (midHull <= settings.repairThreshold) {
          ctx.log("system", "Hull low â€” aborting sweep to return home");
          break;
        }
        await bot.refreshCargo();
        const midCargo = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
        if (midCargo >= cargoFullPct) { cargoFull = true; break; }
        const midAmmo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
        if (!midAmmo && !settings.meatShield) {
          ctx.log("combat", "Out of ammo mid-farm â€” aborting sweep to home");
          break;
        }

        if (await checkAndHandleExistingBattle(ctx, settings)) {
          // Got pulled into a battle â€” re-evaluate next iteration
        }

        // Travel to POI
        yield "travel_to_poi";
        ctx.log("travel", `Farming ${poi.name}...`);
        const travelResp = await bot.exec("travel", { target_poi: poi.id });
        if (travelResp.error && !travelResp.error.message.includes("already")) {
          ctx.log("error", `Travel to ${poi.name} failed: ${travelResp.error.message}`);
          continue;
        }
        bot.poi = poi.id;
        bot.clearObservationState();
        await ctx.sleep(1000);

        // Repeatedly scan + engage ALL creatures here to mop up respawns.
        let passes = 0;
        while (bot.state === "running" && passes < maxPasses && !cargoFull) {
          passes++;
          yield "scan_for_targets";
          const obsResult = await getObservationOrNearby(bot);
          const nearbyData = obsResult.result;
          if (!nearbyData) {
            ctx.log("error", `No nearby data at ${poi.name}`);
            break;
          }
          bot.trackNearbyPlayers(nearbyData);
          bot.trackWildlife(nearbyData); bot.trackRepeaters(nearbyData);

          await handleUnexpectedBattle(ctx, settings.maxAttackTier, settings.minPiratesToFlee, settings.fleeThreshold, settings.fleeFromTier, settings.repairThreshold, settings.onlyNPCs, settings.boardingEnabled, settings.boardingShieldThreshold, settings.boardingMarines, settings.shieldRechargePct, settings.cloakOnStart);

          // Re-fetch after potential battle â€” the old snapshot is now stale
          const afterBattleResp = await getObservationOrNearby(bot);
          const afterBattleData = afterBattleResp.result;
          if (!afterBattleData) {
            ctx.log("error", `No nearby data at ${poi.name} after battle check`);
            break;
          }
          bot.trackNearbyPlayers(afterBattleData);
          bot.trackWildlife(afterBattleData); bot.trackRepeaters(afterBattleData);

          const entities = parseNearby(afterBattleData);
          const warTargetsHere = findWarTargetsInNearby(afterBattleData, settings.targetPlayer);
          if (warTargetsHere.length > 0) {
            ctx.log("combat", "War target(s) detected in POI - halting creature hunting to attack");
            for (const wt of warTargetsHere) {
              if (bot.state !== "running") break;
              await hunterEngage(ctx, wt, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, false, settings.cloakOnStart);
            }
            break;
          }
          const creatures = pickCreatureTargets(entities, bot, true, settings.maxCreaturesPerScan, settings.coordinationMode);
          // Repeaters are their own get_nearby section but behave like creatures:
          // engage them on sight (never board them).
          const repeaters = pickRepeaterTargets(entities, settings.maxCreaturesPerScan);
          const pirates = settings.ignorePirates ? [] : entities.filter(e => isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier));
          let targets = [...creatures, ...repeaters, ...pirates];
          targets = pickUnclaimedBoardingTarget(targets, bot.username);

          const targetsToEngage = sortTargetsByPriority(targets);

          if (targetsToEngage.length === 0) {
            // POI currently clear — stop re-scanning this POI for now
            break;
          }

          ctx.log("combat", `Found ${pirates.length} pirate(s), ${creatures.length} creature(s), ${repeaters.length} repeater(s) at ${poi.name} (pass ${passes}/${maxPasses})${settings.ignorePirates ? " — ignoring pirates" : ""}`);

          for (const target of targetsToEngage) {
            if (bot.state !== "running") break;

            await bot.refreshShip();
            const preHull = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
            if (preHull <= settings.repairThreshold) break;

            await useRepairKits(ctx);
            const ammo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
            if (!ammo && !settings.meatShield) {
              ctx.log("combat", "Out of ammo mid-farm â€” aborting");
              break;
            }

            yield "engage";

            const freshScanResp = await bot.exec("get_nearby");
            let freshEntities: NearbyEntity[] = [];
            if (!freshScanResp.error && freshScanResp.result) {
              bot.trackNearbyPlayers(freshScanResp.result);
              bot.trackWildlife(freshScanResp.result); bot.trackRepeaters(freshScanResp.result);
              freshEntities = parseNearby(freshScanResp.result);
            }
            const stillPresent = freshEntities.find(e => e.id === target.id || e.name === target.name);
            if (!stillPresent) {
              ctx.log("combat", `âš ï¸ ${target.name} is no longer at this POI â€” skipping to next target`);
              continue;
            }

            const won = await hunterEngage(ctx, target, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
            if (won) {
              totalKills++;
              sweepKills++;
              recordCreatureKill(bot, target);
              if (isRepeaterTarget(target)) {
                repeaterKilledThisSweep = true;
                ctx.log("combat", `Repeater destroyed (${target.name}) — its wreck may surface in another POI of ${targetSystem}`);
              }
              ctx.log("combat", `Kill #${totalKills} (${target.name}) â€” looting before next...`);
              if (!settings.disableWreckSalvaging) await scavengeWrecks(ctx);
              const cset = getHunterSettings(bot.username);
              await topUpShields(ctx, (cset.shieldRechargePct ?? 80) / 100);
              await useRepairKits(ctx);
              await bot.refreshCargo();
              if (isLowOnFieldConsumables(bot.inventory, 1, 0) && !justResupplied) {
                ctx.log("combat", "Low on consumables â€” ending sweep to resupply");
                break;
              }
              const cp = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
              if (cp >= cargoFullPct) { cargoFull = true; break; }
            }
          }
          if (cargoFull) break;
          // Re-scan shortly to catch respawns before moving on
          await ctx.sleep(1500);
        }
        if (cargoFull) break;

        // Check this POI for wrecks even when it had no targets: a repeater
        // killed in another POI of the system can leave loot here.
        if (!settings.disableWreckSalvaging && bot.state === "running" && !bot.docked) {
          await scavengeWrecks(ctx);
        }

        // A repeater's wreck can surface in any POI of the system — restart the
        // POI sweep so every POI is visited again and all the wrecks are looted.
        if (repeaterKilledThisSweep && poiSweepRestarts < REPEATER_POI_SWEEP_RESET_LIMIT && !cargoFull && !settings.disableWreckSalvaging) {
          poiSweepRestarts++;
          repeaterKilledThisSweep = false;
          poiIdx = -1; // the for-loop increment lands back on the first POI
          ctx.log("combat", `Repeater killed in ${targetSystem} — restarting POI sweep (${poiSweepRestarts}/${REPEATER_POI_SWEEP_RESET_LIMIT}) to loot wrecks across all POIs`);
        }
      }
      await bot.refreshCargo();
      const afterCargo = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
      if (afterCargo >= cargoFullPct) break; // top of loop routes home
      if (sweepKills === 0) {
        ctx.log("info", "Sweep found no creatures â€” waiting for respawns...");
        await ctx.sleep(10000);
      }
    }

    if (cargoFull) {
      await bot.refreshCargo();
      const cp = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
      ctx.log("system", `Cargo full (${Math.round(cp * 100)}%) â€” returning home to deposit loot + restock ammo`);
      await returnToCreatureFarmHome(ctx, settings, homeSystem, homeStation);
    }

    // â”€â”€ Routing: advance to the next profile system â”€â”€
    // The inner loop above already performed `creatureFarmLoopsPerSystem`
    // (loopCap) sweeps in the current system, so one "loop" of the system is
    // complete. Advance to the next system in the profile, cycling back to the
    // first at the end. We cycle systems forever; when singleLoop is enabled we
    // additionally return home to restock after finishing a full profile cycle
    // (mirrors the patrol_systems Single Loop Mode behaviour).
    const prevSystem = targetSystem;
    const wasLastSystem = (sysIndex + 1) >= effectiveSystems.length;
    sysIndex = (sysIndex + 1) % effectiveSystems.length;
    const nextSystem = effectiveSystems[sysIndex];
    if (nextSystem !== prevSystem) {
      ctx.log("info", `Creature farm: completed ${loopsPerSystem} loop(s) in ${prevSystem} â€” routing to ${nextSystem} (${sysIndex + 1}/${effectiveSystems.length})`);
    } else {
      ctx.log("debug", `Creature farm: completed ${loopsPerSystem} loop(s) in ${prevSystem} (only system in profile)`);
    }

    if (settings.singleLoop && wasLastSystem) {
      ctx.log("system", "Single loop mode â€” returning to faction home base for resupply...");
      await returnToCreatureFarmHome(ctx, settings, homeSystem, homeStation);
    }
  }
}

// â”€â”€ Hunt Big Creatures Routine â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// Targets known large creatures (Cloudwhale, Molt Leviathan, Rainbow Leviathan)
// using the explorer wildlife data. Selects the closest known big creature,
// navigates there, and farms it. Falls back to random creature farm when no
// big creatures are currently known.

const BIG_CREATURE_KEYWORDS = ["cloudwhale", "leviathan"];

/**
 * Pirate stronghold systems that the big creature hunter must never travel to.
 *
 * Big creatures spawn inside pirate stronghold POIs. We fight pirates, so
 * travelling to one of those POIs means shooting the stronghold's own station
 * and its defenders. Any big creature sighted in one of these systems is
 * ignored and the next-closest target is picked instead.
 *
 * This ban is consulted ONLY by the hunt_big_creatures mode (via
 * findKnownBigCreatures / shouldAbortForBigCreatureHunt). No other hunter mode
 * or routine reads it, and the global system blacklist is deliberately left
 * untouched.
 */
const BIG_CREATURE_BANNED_SYSTEMS: ReadonlySet<string> = new Set<string>([
  "barnard_44",
  "gsc_0008",
  "gliese_581",
  "algol",
  "xamidimura",
  "alhena",
  "sheratan",
  "zaniah",
  "bellatrix",
]);

/** True when the system is a pirate stronghold the big creature hunt must skip. */
function isBigCreatureBannedSystem(system: string | undefined): boolean {
  if (!system) return false;
  return BIG_CREATURE_BANNED_SYSTEMS.has(system.trim().toLowerCase());
}

/** Human-readable id of the last banned sighting set we logged (dedupes the loop log). */
let lastLoggedBannedBigCreatures = "";

/**
 * True when a wildlife store entry is an ADULT big creature worth travelling
 * to. The keyword match is the same one the combat path uses, but young
 * variants of a big species (Molt/Rainbow Leviathan Hatchling, Cloudwhale
 * Calf, ...) carry the same species keyword ("molt_leviathan") and would
 * otherwise be selected as hunt targets — they are protected, drop poor loot,
 * and killing one prevents the adult from ever spawning. Without this check
 * the hunt loop burns fuel and jumps on a system that only holds hatchlings.
 */
function isKnownBigCreature(creature: WildlifeDetail): boolean {
  const name = (creature.name || "").toLowerCase();
  const species = (creature.species || "").toLowerCase();
  if (!BIG_CREATURE_KEYWORDS.some(kw => name.includes(kw) || species.includes(kw))) return false;
  return !isProtectedCreature(creature.name);
}

/**
 * Minimum number of adult Cloudwhales that must be known alive in a system
 * before the big creature hunter will travel there. Cloud Whales hunt in
 * packs, so the count is aggregated across the whole system — a pack split
 * between a belt and a cloud still counts as one pack. The live engagement
 * rule in applyCloudWhalePackRule then guarantees at least two always survive.
 */
const CLOUDWHALE_MIN_PACK_SIZE = 3;

/**
 * How long a system whose Cloudwhale pack could not be engaged is skipped
 * before the hunt loop re-checks it. A pack that is split across POIs (no
 * single POI holding CLOUDWHALE_MIN_PACK_SIZE together) can never be legally
 * engaged, so without this cooldown the hunter would sweep the same system
 * every loop iteration forever. Instead it leaves and does a random creature
 * farm cycle elsewhere, then re-checks in case the pack drifted back together.
 */
const CLOUDWHALE_UNENGAGEABLE_TTL_MS = 15 * 60 * 1000;
const unengageableCloudwhaleSystems = new Map<string, number>();

/** True when a wildlife store entry is an ADULT Cloudwhale (name or species match). */
function isCloudWhaleEntry(c: WildlifeDetail): boolean {
  if (isProtectedCreature(c.name)) return false;
  const name = (c.name || "").toLowerCase();
  const species = (c.species || "").toLowerCase();
  return name.includes("cloudwhale") || species.includes("cloudwhale");
}

/** Unique adult Cloudwhale ids sighted anywhere in a system (pack may be split across POIs). */
function countSystemCloudwhales(system: string): number {
  const ids = new Set<string>();
  for (const c of wildlifeStore.getAll()) {
    if (c.system !== system || c.count <= 0 || !isCloudWhaleEntry(c)) continue;
    for (const id of c.ids) ids.add(id);
  }
  return ids.size;
}

/** True while a system is on cooldown because its Cloudwhale pack could not be engaged. */
function isCloudwhaleSystemUnengageable(system: string): boolean {
  const expires = unengageableCloudwhaleSystems.get(system);
  if (expires === undefined) return false;
  if (expires <= Date.now()) {
    unengageableCloudwhaleSystems.delete(system);
    return false;
  }
  return true;
}

/** Big creature sightings we are deliberately ignoring because they sit in a banned system. */
function findBannedBigCreatureSightings(): Array<{ system: string; poi: string; name: string; count: number }> {
  return wildlifeStore.getAll()
    .filter(c => isKnownBigCreature(c) && c.count > 0 && isBigCreatureBannedSystem(c.system))
    .map(c => ({ system: c.system, poi: c.poi, name: c.name, count: c.count }));
}

function findKnownBigCreatures(): Array<{ system: string; poi: string; name: string; count: number }> {
  releaseExpiredBigCreatureHunts();
  const all = wildlifeStore.getAll();
  // Cloudwhale packs are gated on the SYSTEM population, not the per-POI
  // sighting: a pack split across POIs still counts as one pack, and the
  // hunter never travels for a system that cannot spare a single whale.
  // Leviathans have no pack rule and are unaffected.
  const cloudwhaleIdsBySystem = new Map<string, Set<string>>();
  for (const c of all) {
    if (c.count <= 0 || isBigCreatureBannedSystem(c.system) || !isCloudWhaleEntry(c)) continue;
    let ids = cloudwhaleIdsBySystem.get(c.system);
    if (!ids) {
      ids = new Set<string>();
      cloudwhaleIdsBySystem.set(c.system, ids);
    }
    for (const id of c.ids) ids.add(id);
  }
  return all
    .filter(c => isKnownBigCreature(c) && c.count > 0 && !isBigCreatureBannedSystem(c.system))
    .filter(c => {
      if (!isCloudWhaleEntry(c)) return true;
      if (isCloudwhaleSystemUnengageable(c.system)) return false;
      return (cloudwhaleIdsBySystem.get(c.system)?.size ?? 0) >= CLOUDWHALE_MIN_PACK_SIZE;
    })
    .map(c => ({
      system: c.system,
      poi: c.poi,
      name: c.name,
      count: c.count,
    }));
}

/** Log (once per change) the banned big creature sightings we are skipping. */
function logBannedBigCreatureSightings(ctx: RoutineContext): void {
  const banned = findBannedBigCreatureSightings();
  const summary = banned
    .map(t => `${t.name} @ ${t.system}/${t.poi}`)
    .sort()
    .join(", ");
  if (summary === lastLoggedBannedBigCreatures) return;
  lastLoggedBannedBigCreatures = summary;
  if (!summary) return;
  ctx.log("info", `Big creature hunt: ignoring ${banned.length} sighting(s) in banned pirate stronghold system(s): ${summary}`);
}

function pickClosestBigCreatureTarget(
  fromSystem: string,
  targets: Array<{ system: string; poi: string; name: string; count: number }>,
  claimerUsername: string,
  claimTarget: boolean = false,
): { target: { system: string; poi: string; name: string; count: number }; distance: number } | null {
  releaseExpiredBigCreatureHunts();
  let best: { target: { system: string; poi: string; name: string; count: number }; distance: number } | null = null;
  const seen = new Set<string>();
  for (const t of targets) {
    const key = `${t.system}|${t.poi}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (isBigCreatureHuntInFlightOrClaimedByOther(t.system, t.poi, claimerUsername)) continue;
    const route = mapStore.findRoute(fromSystem, t.system);
    const jumps = route ? Math.max(0, route.length - 1) : Infinity;
    if (jumps === Infinity) continue;
    if (!best || jumps < best.distance) {
      best = { target: t, distance: jumps };
    }
  }

  if (claimTarget && best) {
    const targetKey = `${best.target.system}|${best.target.poi}`;
    bigCreatureHuntAnnouncements.set(targetKey, { claimer: claimerUsername, expires: Date.now() + BIG_CREATURE_HUNT_TTL_MS });
    bigCreatureHuntInFlight.set(targetKey, claimerUsername);
    syncBigCreatureClaimsToFile();
  }

  return best;
}

async function shouldAbortForBigCreatureHunt(ctx: RoutineContext, settings: ReturnType<typeof getHunterSettings>, username: string): Promise<boolean> {
  if (settings.mode !== "hunt_big_creatures") return false;
  const knownTargets = findKnownBigCreatures();
  if (knownTargets.length === 0) return false;

  const currentSystem = ctx.bot.system;
  const best = pickClosestBigCreatureTarget(currentSystem, knownTargets, username, false);
  if (!best) return false;

  if (isBigCreatureHuntClaimedByOther(best.target.system, best.target.poi, username)) return false;

  ctx.log("info", `Big creature available: ${best.target.name} at ${best.target.system}/${best.target.poi} (${best.distance} jumps) â€” diverting from fallback`);
  return true;
}

/**
 * True when the battle we just handled involved at least one repeater NPC.
 * Checks both the live API status and the WebSocket battle state (the battle
 * may already be over by the time the caller checks).
 */
async function recentBattleInvolvesRepeater(ctx: RoutineContext): Promise<boolean> {
  const status = await getBattleStatus(ctx);
  if (status?.participants?.some(p => isRepeaterName(p.username || ""))) return true;
  // The API may already report no battle if the kill ended it. The WebSocket
  // battle state keeps the last roster briefly — trust it only while it is fresh
  // so a stale roster from an old fight cannot trigger a bogus wreck hunt.
  const cb = ctx.bot.currentBattle;
  if (cb && Array.isArray(cb.participants) && cb.lastUpdate > 0 && Date.now() - cb.lastUpdate < 60_000) {
    for (const p of cb.participants) {
      const name = ((p as Record<string, unknown>).username as string)
        || ((p as Record<string, unknown>).name as string)
        || "";
      if (isRepeaterName(name)) return true;
    }
  }
  return false;
}

type WreckRoamResult = "found" | "empty" | "interrupted";

/**
 * Roam every POI in the system (starting at `startIndex`, wrapping around),
 * looting wrecks, until the repeater wrecks are recovered. Returns:
 *   - "found"       — a wreck with loot was found and looted
 *   - "empty"       — every POI was checked and nothing was looted
 *   - "interrupted" — a battle/dock/shutdown interrupted the search
 */
async function roamPoisForRepeaterWrecks(
  ctx: RoutineContext,
  pois: Array<{ id: string; name: string }>,
  startIndex: number,
): Promise<WreckRoamResult> {
  const { bot } = ctx;
  if (pois.length === 0) return "empty";
  const start = ((startIndex % pois.length) + pois.length) % pois.length;
  const order = [...pois.slice(start), ...pois.slice(0, start)];

  for (const poi of order) {
    if (bot.state !== "running" || bot.docked) return "interrupted";
    if (bot.isInBattle()) return "interrupted";

    const travelResp = await bot.exec("travel", { target_poi: poi.id });
    if (travelResp.error && !travelResp.error.message.includes("already")) {
      ctx.log("error", `Repeater wreck hunt: travel to ${poi.name} failed: ${travelResp.error.message}`);
      continue;
    }
    bot.poi = poi.id;
    bot.clearObservationState();
    await ctx.sleep(1000);
    if (bot.state !== "running" || bot.docked) return "interrupted";
    if (bot.isInBattle()) return "interrupted";

    await bot.refreshCargo();
    const looted = await sweepWrecksAtPoi(ctx);
    if (looted > 0) {
      ctx.log("combat", `Repeater wreck hunt: recovered ${looted} item(s) at ${poi.name}`);
      return "found";
    }
  }
  return "empty";
}

// ─── Repeater Hunter Routine ──────────────────────────────────
//
// Repeater-SPECIFIC hunter sub-routine. It focuses entirely on the repeater
// NPCs from their own `get_nearby` section.
//
// Routing is identical to the creature farm: an ordered Hunter Patrol Profile
// system list, `creatureFarmLoopsPerSystem` sweeps per system, then advance to
// the next system and cycle back at the end. `singleLoop` returns home for
// resupply after a full profile cycle.
//
// Repeater-specific behaviour:
//   * Pirates are never engaged on purpose. If a pirate attacks, the hunter
//     fights back but keeps hunting repeaters.
//   * If the hunter is attacked WITHOUT having engaged a local repeater, the
//     attacker was a repeater that was not in the POI we scanned (or one that
//     shot first). Its wreck can be in any POI of the system, so the hunter
//     roams every POI looting wrecks until it recovers the loot, and only then
//     continues its route.
//   * After a repeater kill the POI sweep restarts (like the creature farm) so
//     wrecks that surfaced in other POIs are still looted.
async function* repeaterHunterRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;

  await ensureHunterCoordListener(bot.username);

  await bot.refreshLocation();
  let totalKills = 0;
  let justResupplied = false;
  let sysIndex = 0;

  while (bot.state === "running") {
    const settings = getHunterSettings(bot.username);
    const profile = getHunterPatrolProfile(bot.username);
    if (!profile || profile.patrolSystems.length === 0) {
      ctx.log("error", "repeater_hunter mode but no Hunter Patrol Profile assigned (set hunter.hunterPatrols + hunter.botHunterPatrolAssignments). Waiting 60s...");
      await ctx.sleep(60000);
      continue;
    }

    const effectiveSystems = profile.patrolSystems;
    if (sysIndex >= effectiveSystems.length) sysIndex = 0;
    const homeSystem = settings.homeSystem || "";
    const homeStation = settings.homeStation || "";
    const targetPois = profile.targetPois || [];
    const targetSystem = effectiveSystems[sysIndex];

    const cargoFullPct = settings.creatureFarmCargoFullPct > 0 ? settings.creatureFarmCargoFullPct : 0.95;
    const maxPasses = settings.creatureFarmMaxPassesPerPoi > 0 ? settings.creatureFarmMaxPassesPerPoi : 6;
    const maxSweeps = settings.creatureFarmMaxSystemSweeps > 0 ? settings.creatureFarmMaxSystemSweeps : 40;
    // Repeater hunter visits each system exactly ONCE: we walk every POI a single
    // time. Re-looping the same system's POIs is never wanted here — if we had to
    // traverse the system to find the repeaters, their wrecks are at the POI where
    // we killed them (already looted). The only multi-POI search is the
    // "attacked on entering" wreck roam, which stops as soon as wrecks are found.
    const loopCap = Math.min(1, maxSweeps);
    const disableWreckSalvaging = settings.disableWreckSalvaging === true;

    const safetyOpts = {
      fuelThresholdPct: settings.refuelThreshold,
      hullThresholdPct: settings.repairThreshold,
      autoCloak: settings.autoCloak,
      skipBlacklist: true,
      isCombatBot: true,
      joinBattles: true,
      allowWormholes: true,
      preferServerRoute: true,
    };

    // ── Death recovery ──
    const death = await handleDeath(ctx, settings);
    if (death === "stop") return;
    if (death === "wait") continue;

    // ── Status ──
    yield "get_status";
    await bot.refreshLocation();
    logStatus(ctx);

    // ── Fuel ──
    const fueled = await ensureFueledEx(ctx, settings.refuelThreshold, { homeSystem, homeStation, skipBlacklist: true, skipFleeCheck: true });
    if (fueled !== "fueled") {
      await handleFuelCheckFailure(ctx, settings, fueled);
      continue;
    }

    // ── Hull ──
    await bot.refreshShip();
    const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    if (hullPct <= settings.repairThreshold) {
      ctx.log("system", `Hull at ${hullPct}% — returning home to repair`);
      await returnToCreatureFarmHome(ctx, settings, homeSystem, homeStation);
      justResupplied = true;
      continue;
    }

    // ── Low fuel cells ──
    await bot.refreshCargo();
    const fuelCellCount = countFuelCellsInInventory(bot.inventory);
    if (settings.returnHomeOnFuelCellsRemaining > 0 && fuelCellCount <= settings.returnHomeOnFuelCellsRemaining) {
      const canMakeItHome = await canReachHomeWithFuel(ctx, settings);
      if (canMakeItHome) {
        ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining but can reach home — returning to resupply`);
        await returnToHomeAndResupply(ctx, settings);
        justResupplied = true;
        continue;
      }
      ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining and cannot reach home — proceeding anyway`);
    }

    // ── Cargo full? ──
    await bot.refreshCargo();
    const cargoPct0 = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
    if (cargoPct0 >= cargoFullPct) {
      ctx.log("system", `Cargo ${Math.round(cargoPct0 * 100)}% — returning home to deposit loot + restock ammo`);
      await returnToCreatureFarmHome(ctx, settings, homeSystem, homeStation);
      justResupplied = true;
      continue;
    }

    // ── Ammo ──
    const hasAmmo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
    if (!hasAmmo && !settings.meatShield) {
      ctx.log("combat", "Out of ammo — returning home to restock");
      await returnToCreatureFarmHome(ctx, settings, homeSystem, homeStation);
      justResupplied = true;
      continue;
    }

    // ── Field consumables ──
    if (isLowOnFieldConsumables(bot.inventory, 1, 0) && !justResupplied) {
      ctx.log("combat", "Low on repair kits — returning home to resupply");
      await returnToCreatureFarmHome(ctx, settings, homeSystem, homeStation);
      justResupplied = true;
      continue;
    }

    // ── Navigate to target system ──
    if (bot.system !== targetSystem) {
      ctx.log("travel", `Repeater hunter: heading to target system ${targetSystem}...`);
      const arrived = await navigateToSystem(ctx, targetSystem, safetyOpts);
      if (!arrived) {
        const battleAfterNav = await getBattleStatus(ctx);
        if (battleAfterNav) {
          await handleNavigationBattleInterrupt(ctx, settings);
        } else {
          ctx.log("error", `Could not reach ${targetSystem} — retrying next cycle`);
          await ctx.sleep(5000);
        }
        continue;
      }
      await resubscribeObservationAfterMove(bot);
    }

    if (isLowOnFieldConsumables(bot.inventory, 1, 0)) {
      justResupplied = true;
    } else {
      justResupplied = false;
    }

    // ── Sweep the system ──
    let sweeps = 0;
    let cargoFull = false;
    while (bot.state === "running" && sweeps < loopCap && !cargoFull) {
      sweeps++;
      yield "scan_system";
      const { pois } = await getSystemInfo(ctx);
      let patrolPois = pois.filter(p => !isStationPoi(p));
      if (targetPois.length > 0) {
        patrolPois = patrolPois.filter(p => targetPois.includes(p.id) || targetPois.includes(p.name));
      }
      // Look at the POI we are already in FIRST before running off to the first
      // POI in the list. When the hunter starts (or resumes) already sitting in a
      // patrolled POI, walking the route from index 0 makes it jump away and then
      // back just to scan where it already is — wasting travel time and missing
      // repeaters that are right here. Rotating the current POI to the front
      // makes the loop scan it first (travel is a no-op "already there") and only
      // then continue through the rest of the system.
      const currentPoiIdx = patrolPois.findIndex(p => p.id === bot.poi || p.name === bot.poi);
      if (currentPoiIdx > 0) {
        const [currentPoi] = patrolPois.splice(currentPoiIdx, 1);
        patrolPois.unshift(currentPoi);
        ctx.log("info", `Repeater hunter: starting sweep at current POI ${currentPoi.name} before travelling the route`);
      }
      if (patrolPois.length === 0) {
        ctx.log("info", "Repeater hunter: no non-station POIs in target system — waiting 30s");
        await ctx.sleep(30000);
        break;
      }

      ctx.log("info", `Repeater hunter sweep ${sweeps}/${loopCap} — ${patrolPois.length} POI(s) in ${targetSystem}`);
      let sweepKills = 0;
      // Set when a battle we did NOT start involved a repeater: the kill's wreck
      // may be in another POI, so we roam the system for it before moving on.
      let wreckHuntPending = false;
      let wreckHuntsThisSweep = 0;
      // When attacked on entry (no local repeater engaged) we search each POI ONCE
      // for the repeater wrecks, stopping as soon as they're found. One roam per
      // sweep keeps this to a single pass — we never loop the system's POIs.
      const WRECK_HUNTS_PER_SWEEP = 1;

      for (let poiIdx = 0; poiIdx < patrolPois.length; poiIdx++) {
        const poi = patrolPois[poiIdx];
        if (bot.state !== "running") break;

        // ── Mid-loop safety checks ──
        await bot.refreshShip();
        const midHull = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
        if (midHull <= settings.repairThreshold) {
          ctx.log("system", "Hull low — aborting sweep to return home");
          break;
        }
        await bot.refreshCargo();
        const midCargo = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
        if (midCargo >= cargoFullPct) { cargoFull = true; break; }
        const midAmmo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
        if (!midAmmo && !settings.meatShield) {
          ctx.log("combat", "Out of ammo mid-hunt — aborting sweep to home");
          break;
        }

        // A battle left over from the previous POI (e.g. a repeater that shot
        // us while we were travelling) must be finished before we scan here.
        const carriedInfo: UnexpectedBattleInfo = { handled: false, involvesRepeater: false };
        await checkAndHandleExistingBattle(ctx, settings, carriedInfo);
        if (carriedInfo.handled && carriedInfo.involvesRepeater) {
          // The repeater died at our current (local) POI — loot its wreck HERE,
          // before travelling to the next POI. The wreck is almost always at the
          // POI where the repeater was killed; roaming off to the other POIs first
          // (and only reaching this one last) is exactly the bug we're fixing.
          let localLoot = 0;
          if (!disableWreckSalvaging && bot.state === "running" && !bot.docked) {
            localLoot = await sweepWrecksAtPoi(ctx);
          }
          if (localLoot > 0) {
            ctx.log("combat", `Recovered ${localLoot} item(s) from the local repeater wreck — continuing route`);
          } else if (!disableWreckSalvaging && bot.state === "running" && !bot.docked && wreckHuntsThisSweep < WRECK_HUNTS_PER_SWEEP) {
            // Local POI is empty — roam every POI once (starting here) until the
            // repeater wrecks are found, then resume the route.
            wreckHuntsThisSweep++;
            const localPoiIdx = patrolPois.findIndex(p => p.id === bot.poi || p.name === bot.poi);
            ctx.log("combat", `No repeater wrecks at local POI — roaming ${patrolPois.length} POI(s) in ${targetSystem} for the repeater wrecks`);
            const roam = await roamPoisForRepeaterWrecks(ctx, patrolPois, localPoiIdx >= 0 ? localPoiIdx : poiIdx);
            if (roam === "found") {
              ctx.log("combat", "Repeater wrecks recovered — resuming route");
            } else if (roam === "empty") {
              ctx.log("combat", `No repeater wrecks found in ${targetSystem} — resuming route`);
            }
          }
          // Handled here (looted or roamed) — the in-loop roam must not fire again.
          wreckHuntPending = false;
        }

        // ── Travel to POI ──
        yield "travel_to_poi";
        ctx.log("travel", `Repeater hunter: travelling to ${poi.name}...`);
        const travelResp = await bot.exec("travel", { target_poi: poi.id });
        if (travelResp.error && !travelResp.error.message.includes("already")) {
          ctx.log("error", `Travel to ${poi.name} failed: ${travelResp.error.message}`);
          continue;
        }
        bot.poi = poi.id;
        bot.clearObservationState();
        await ctx.sleep(1000);

        let engagedRepeaterHere = false;
        let passes = 0;
        while (bot.state === "running" && passes < maxPasses && !cargoFull) {
          passes++;
          yield "scan_for_targets";
          const obsResult = await getObservationOrNearby(bot);
          const nearbyData = obsResult.result;
          if (!nearbyData) {
            ctx.log("error", `No nearby data at ${poi.name}`);
            break;
          }
          bot.trackNearbyPlayers(nearbyData);
          bot.trackWildlife(nearbyData); bot.trackRepeaters(nearbyData);

          // Fight back if a pirate/repeater attacks, but never go looking for
          // non-repeater targets on purpose. If the fight involves a repeater and
          // we did not start it, the kill's wreck may be in another POI.
          const battleBefore = await getBattleStatus(ctx);
          if (battleBefore && !engagedRepeaterHere && await recentBattleInvolvesRepeater(ctx)) {
            wreckHuntPending = true;
          }
          const battleInfo: UnexpectedBattleInfo = { handled: false, involvesRepeater: false };
          await handleUnexpectedBattle(ctx, settings.maxAttackTier, settings.minPiratesToFlee, settings.fleeThreshold, settings.fleeFromTier, settings.repairThreshold, settings.onlyNPCs, settings.boardingEnabled, settings.boardingShieldThreshold, settings.boardingMarines, settings.shieldRechargePct, settings.cloakOnStart, battleInfo);
          if (battleInfo.handled && battleInfo.involvesRepeater && !engagedRepeaterHere) {
            wreckHuntPending = true;
          }

          // Re-fetch after potential battle — the old snapshot is now stale.
          const afterBattleResp = await getObservationOrNearby(bot);
          const afterBattleData = afterBattleResp.result;
          if (!afterBattleData) {
            ctx.log("error", `No nearby data at ${poi.name} after battle check`);
            break;
          }
          bot.trackNearbyPlayers(afterBattleData);
          bot.trackWildlife(afterBattleData); bot.trackRepeaters(afterBattleData);

          const entities = parseNearby(afterBattleData);
          const warTargetsHere = findWarTargetsInNearby(afterBattleData, settings.targetPlayer);
          if (warTargetsHere.length > 0) {
            ctx.log("combat", "War target(s) detected - attacking immediately");
            for (const wt of warTargetsHere) {
              if (bot.state !== "running") break;
              await hunterEngage(ctx, wt, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, false, settings.cloakOnStart);
            }
            break;
          }
          const repeaters = pickRepeaterTargets(entities, settings.maxCreaturesPerScan);
          if (repeaters.length === 0) {
            break;
          }

          ctx.log("combat", `Found ${repeaters.length} repeater(s) at ${poi.name} (pass ${passes}/${maxPasses})`);

          for (const target of repeaters) {
            if (bot.state !== "running") break;

            await bot.refreshShip();
            const preHull = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
            if (preHull <= settings.repairThreshold) break;

            await useRepairKits(ctx);
            const ammo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
            if (!ammo && !settings.meatShield) {
              ctx.log("combat", "Out of ammo mid-hunt — aborting");
              break;
            }

            yield "engage";

            const freshScanResp = await bot.exec("get_nearby");
            let freshEntities: NearbyEntity[] = [];
            if (!freshScanResp.error && freshScanResp.result) {
              bot.trackNearbyPlayers(freshScanResp.result);
              bot.trackWildlife(freshScanResp.result); bot.trackRepeaters(freshScanResp.result);
              freshEntities = parseNearby(freshScanResp.result);
            }
            const stillPresent = freshEntities.find(e => e.id === target.id || e.name === target.name);
            if (!stillPresent) {
              ctx.log("combat", `${target.name} is no longer at this POI — skipping to next target`);
              continue;
            }

            const won = await hunterEngage(ctx, target, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
            if (won) {
              totalKills++;
              sweepKills++;
              engagedRepeaterHere = true;
              ctx.log("combat", `Kill #${totalKills} (${target.name}) — looting before next...`);
              // Loot the kill site. We never re-sweep the system's POIs: if we had to
              // traverse the system to find this repeater, its wreck is right here.
              if (!disableWreckSalvaging) await sweepWrecksAtPoi(ctx);
              const cset = getHunterSettings(bot.username);
              await topUpShields(ctx, (cset.shieldRechargePct ?? 80) / 100);
              await useRepairKits(ctx);
              await bot.refreshCargo();
              if (isLowOnFieldConsumables(bot.inventory, 1, 0) && !justResupplied) {
                ctx.log("combat", "Low on consumables — ending sweep to resupply");
                break;
              }
              const cp = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
              if (cp >= cargoFullPct) { cargoFull = true; break; }
            }
          }
          if (cargoFull) break;
          await ctx.sleep(1500);
        }
        if (cargoFull) break;

        // Check this POI for wrecks even when it had no repeaters: a repeater
        // killed elsewhere in the system can leave loot here.
        let lootedAtThisPoi = 0;
        if (!disableWreckSalvaging && bot.state === "running" && !bot.docked) {
          lootedAtThisPoi = await sweepWrecksAtPoi(ctx);
        }

        // Attacked without engaging a local repeater → the attacker was a repeater
        // that shot us on entry, so its wreck can be in any POI of the system. Roam
        // each POI ONCE, stopping as soon as the wrecks are recovered, then resume
        // the normal single-pass route. We never re-walk the system's POIs here.
        // If we already looted wrecks at THIS POI, the hunt is done — don't roam.
        if (lootedAtThisPoi > 0) {
          wreckHuntPending = false;
        }
        if (wreckHuntPending && !disableWreckSalvaging && bot.state === "running" && !bot.docked) {
          if (wreckHuntsThisSweep >= WRECK_HUNTS_PER_SWEEP) {
            wreckHuntPending = false;
            ctx.log("combat", `Wreck hunt limit (${WRECK_HUNTS_PER_SWEEP}) reached for this sweep — resuming route`);
          } else {
            wreckHuntPending = false;
            wreckHuntsThisSweep++;
            ctx.log("combat", `Attacked without engaging a local repeater — roaming ${patrolPois.length} POI(s) in ${targetSystem} for the repeater wrecks`);
            // Start at our current POI so the local wreck is re-checked first
            // (it may have spawned items a moment after the last sweep), then
            // move outward through the rest of the system's POIs.
            const roam = await roamPoisForRepeaterWrecks(ctx, patrolPois, poiIdx);
            if (roam === "found") {
              ctx.log("combat", "Repeater wrecks recovered — resuming route");
            } else if (roam === "empty") {
              ctx.log("combat", `No repeater wrecks found in ${targetSystem} — resuming route`);
            }
            // Do NOT restart the POI sweep: the roam already visited every POI once,
            // and re-walking them would loop the system's POIs more than once.
          }
        }
      }

      // Note: no post-loop wreck roam. The "attacked on entry" case is handled
      // inside the POI loop above (gated on lootedAtThisPoi so it never fires when
      // this POI already yielded wrecks). Re-walking every POI here would violate
      // the "each POI visited at most once per system" rule.

      if (cargoFull) {
        await bot.refreshCargo();
        const cp = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
        break;
      }
      if (sweepKills === 0) {
        ctx.log("info", "Sweep found no repeaters — waiting for respawns...");
        await ctx.sleep(10000);
      }
    }

    if (cargoFull) {
      await bot.refreshCargo();
      const cp = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
      ctx.log("system", `Cargo full (${Math.round(cp * 100)}%) — returning home to deposit loot + restock ammo`);
      await returnToCreatureFarmHome(ctx, settings, homeSystem, homeStation);
    }

    // ── Routing: advance to the next profile system ──
    const prevSystem = targetSystem;
    const wasLastSystem = (sysIndex + 1) >= effectiveSystems.length;
    sysIndex = (sysIndex + 1) % effectiveSystems.length;
    const nextSystem = effectiveSystems[sysIndex];
    if (nextSystem !== prevSystem) {
      ctx.log("info", `Repeater hunter: swept ${prevSystem} once — routing to ${nextSystem} (${sysIndex + 1}/${effectiveSystems.length})`);
    } else {
      ctx.log("debug", `Repeater hunter: swept ${prevSystem} once (only system in profile)`);
    }

    if (settings.singleLoop && wasLastSystem) {
      ctx.log("system", "Single loop mode — returning to faction home base for resupply...");
      await returnToCreatureFarmHome(ctx, settings, homeSystem, homeStation);
    }
  }
}

// ─── Repeater Hunter Route Driver ─────────────────────────────
//
// The repeater hunter uses an explicit three-segment route (route required):
//   entrance -> loopSystems (hunted repeatedly) -> exit -> resupply at home.
// The exit segment defaults to the reverse of the entrance when left empty.
// Repeater-specific consumable targets (ammo / shield charges / fuel cells)
// must be configured explicitly; the mode refuses to run otherwise.

/** Reverse a segment's steps (used to auto-derive the exit from the entrance). */
function reverseRepeaterSteps(steps: RepeaterRouteStep[]): RepeaterRouteStep[] {
  return [...steps].reverse().map((s) => ({
    ...s,
    degree: s.degree === null ? null : ((-s.degree % 360) + 360) % 360,
  }));
}

/**
 * Validate a repeater-hunter route plus its explicit consumable targets.
 * Returns a list of human-readable problems; empty means ready to run.
 */
function validateRepeaterRoute(
  route: RepeaterHunterRoute,
  settings: ReturnType<typeof getHunterSettings>,
  username?: string,
): string[] {
  const errors: string[] = [];
  // If using patrol profile, we don't need a custom route
  if (settings.repeaterHunterUsePatrolProfile) {
    const profile = getHunterPatrolProfile(username || "");
    if (!profile || profile.patrolSystems.length === 0) {
      errors.push("repeaterHunterUsePatrolProfile is enabled but no Hunter Patrol Profile with patrolSystems is assigned");
    }
    return errors;
  }
  if (route.loopSystems.length === 0) {
    errors.push("route has no loop systems (configure at least one hunting system)");
  }
  if (settings.repeaterDesiredAmmo <= 0) {
    errors.push("repeaterDesiredAmmo is not set (must be > 0)");
  }
  if (settings.repeaterDesiredShieldCharges <= 0) {
    errors.push("repeaterDesiredShieldCharges is not set (must be > 0)");
  }
  if (settings.repeaterDesiredFuelCells <= 0) {
    errors.push("repeaterDesiredFuelCells is not set (must be > 0)");
  }
  return errors;
}

/**
 * Execute one route step: normal-jump to `system`, optional Pathfinder jump at
 * `degree`, optional dock, optional refuel. Mirrors the civilian-transport
 * isolated step, trimmed for a combat hunter.
 */
/**
 * Navigate to a system, bridging the main <-> Frontier gap with a Pathfinder
 * jump ONLY when there is genuinely no normal (jump-gate) route.
 *
 * This delegates the "check normal jump routing to the closest pathfinder jump
 * point" work to the frontier-aware router (frontierTravel.travelToSystemSmart):
 *   - Same side of the gap (both main or both Frontier) -> normal jump-gate
 *     routing only. It NEVER pathfinds between linked systems, so a combat-
 *     interrupted jump mid-loop is retried normally instead of being "solved"
 *     with a blind jump from the wrong origin (the old bug: pathfinding toward
 *     exit 2 from an arbitrary mid-route system while exit 1 was the real
 *     staging point).
 *   - Opposite sides -> stage the crossing from the closest SAFE main-network
 *     hub (reached by normal jumps) and refuse a landing that is blocked/void,
 *     so we never jump from the wrong origin or into an occupied system.
 *
 * A live battle blocks all pathfinding: a crossing strands the ship in the void
 * for minutes, unable to fight or flee (normal navigation self-aborts in combat
 * too, so we just report failure and let the caller retry after the fight).
 */
async function navigateToSystemOrPathfinder(
  ctx: RoutineContext,
  targetSystem: string,
  settings: ReturnType<typeof getHunterSettings>,
  maxJumpsOverride?: number,
  maxJumpMinutesOverride?: number,
): Promise<boolean> {
  const { bot } = ctx;
  // Use refreshStatus(true) to force an authoritative server query.
  // For library-backed bots, refreshLocation() only reads stale account.state cache.
  await bot.refreshStatus(true);
  const targetLower = targetSystem.toLowerCase();
  if ((bot.system || "").toLowerCase() === targetLower) return true;

  // Never cross the frontier gap while in combat.
  if (await getBattleStatus(ctx)) {
    ctx.log("warn", `In battle - cannot pathfinder to ${targetSystem} yet`);
    return false;
  }

  const safetyOpts = {
    fuelThresholdPct: settings.refuelThreshold,
    hullThresholdPct: settings.repairThreshold,
    autoCloak: settings.autoCloak,
    skipBlacklist: true,
    isCombatBot: true,
    joinBattles: true,
    blacklist: [] as string[],
    allowWormholes: true,
    preferServerRoute: true,
  };

  // Frontier-aware routing: normal jump-gates whenever possible, otherwise a
  // safe Pathfinder crossing staged from the closest reachable hub.
  // Use relaxed limits (MAX_SAFE_INTEGER) when crossing the main<->frontier gap
  // so we can always reach any frontier system, not just the ambush system.
  const fromFrontier = mapStore.isFrontierSystem(bot.system || "");
  const toFrontier = mapStore.isFrontierSystem(targetSystem);
  const crossingFrontierGap = fromFrontier !== toFrontier;
  const effectiveMaxJumps = crossingFrontierGap && maxJumpsOverride === undefined
    ? Number.MAX_SAFE_INTEGER
    : (maxJumpsOverride ?? settings.pathfinderFrontierMaxJumps);
  const effectiveMaxJumpMinutes = crossingFrontierGap && maxJumpMinutesOverride === undefined
    ? Number.MAX_SAFE_INTEGER
    : (maxJumpMinutesOverride ?? settings.pathfinderJumpTimeLimitMin);

   const frontierCfg = buildFrontierTravelConfig(
      {
        pathfinderFrontierJumpThreshold: settings.pathfinderFrontierJumpThreshold,
         pathfinderFrontierMaxJumps: effectiveMaxJumps,
         pathfinderJumpTimeLimitMin: effectiveMaxJumpMinutes,
       },
      bot.hasPathfinderDrive,
    );

  ctx.log("travel", `Navigating to ${targetSystem}${crossingFrontierGap ? " (crossing frontier gap, relaxed limits)" : ""}`);
  const ok = await travelToSystemSmart(ctx, targetSystem, safetyOpts, frontierCfg);
  if (ok) {
    await bot.refreshLocation();
    if ((bot.system || "").toLowerCase() === targetLower) {
      await resubscribeObservationAfterMove(bot);
      return true;
    }
  } else {
    ctx.log("warn", `Could not reach ${targetSystem} (no normal route and no safe pathfinder crossing)`);
  }
  return false;
}

async function* executeRepeaterRouteStep(
  ctx: RoutineContext,
  settings: ReturnType<typeof getHunterSettings>,
  step: RepeaterRouteStep,
  label: string,
): AsyncGenerator<string, "advance" | "stopped", void> {
  const { bot } = ctx;
  const hasManualDegree = step.degree !== null && step.degree !== undefined;

  if (hasManualDegree) {
    // Manual absolute bearing: optionally move to step.system as the origin
    // (best-effort), then jump at the given bearing.
    if (step.system) {
      await bot.refreshLocation();
      await bot.refreshStatus();
      const sysNow = (bot.system || "").toLowerCase();
      const sysTarget = step.system.toLowerCase();
      if (sysNow !== sysTarget) {
        ctx.log("travel", `Repeater route ${label}: navigating to origin ${step.system}`);
        const ok = await navigateToSystem(ctx, step.system, {
          fuelThresholdPct: settings.refuelThreshold,
          hullThresholdPct: settings.repairThreshold,
          autoCloak: settings.autoCloak,
          skipBlacklist: true,
          isCombatBot: true,
          joinBattles: true,
        });
        if (!ok) {
          ctx.log("warn", `Repeater route ${label}: no normal route to origin ${step.system} - jumping from ${bot.system} instead`);
        } else {
          await bot.refreshLocation();
          await bot.refreshStatus();
          if ((bot.system || "").toLowerCase() !== sysTarget) {
            ctx.log("warn", `Repeater route ${label}: not at origin ${step.system} (at ${bot.system}) - jumping from here`);
          } else {
            await resubscribeObservationAfterMove(bot);
          }
        }
      }
    }
    if (!bot.hasPathfinderDrive) await bot.refreshShipMods();
    if (!bot.hasPathfinderDrive) {
      ctx.log("error", `Repeater route ${label}: pathfinder jump requested but no Pathfinder Drive fitted`);
      return "stopped";
    }
    ctx.log("travel", `Repeater route ${label}: pathfinder jump at bearing ${step.degree} deg from ${bot.system}`);
    const originSys = mapStore.getSystem(bot.system || "");
    const originPos = originSys?.position ? { x: originSys.position.x, y: originSys.position.y } : null;
    const jump = await executePathfinderJumpToBearing(ctx, step.degree as number, originPos, { waitForCompletion: true, targetSystemId: step.system || undefined });
    if (!jump.success) {
      ctx.log("error", `Repeater route ${label}: pathfinder jump at ${step.degree} deg failed`);
      return "stopped";
    }
    await bot.refreshLocation();
    await bot.refreshStatus();
    await resubscribeObservationAfterMove(bot);
    ctx.log("travel", `Repeater route ${label}: landed in ${bot.system} after pathfinder jump`);
  } else if (step.system) {
    // Auto: step.system is the destination. Normal jump if reachable, otherwise
    // pathfinder-jump there using a bearing computed from map.json.
    const reached = await navigateToSystemOrPathfinder(ctx, step.system, settings);
    if (!reached) {
      ctx.log("error", `Repeater route ${label}: could not reach ${step.system}`);
      return "stopped";
    }
  }

  // Optional dock (a station in the current system).
  if (step.dock && !bot.docked) {
    ctx.log("travel", `Repeater route ${label}: docking at a station in ${bot.system}`);
    const ok = await ensureDocked(ctx);
    if (!ok) {
      ctx.log("error", `Repeater route ${label}: could not dock in ${bot.system}`);
      return "stopped";
    }
    await bot.refreshStatus();
  }

  // Optional refuel (requires being docked).
  if (step.refuel) {
    if (!bot.docked) {
      const docked = await ensureDocked(ctx);
      if (!docked) {
        ctx.log("warn", `Repeater route ${label}: could not dock to refuel - skipping refuel`);
      } else {
        await bot.refreshStatus();
      }
    }
    if (bot.docked) {
      await bot.refreshShip();
      const beforePct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 0;
      ctx.log("travel", `Repeater route ${label}: refueling (fuel at ${beforePct}%)`);
      await tryRefuel(ctx, { homeSystem: settings.homeSystem, skipApprovedCheck: true });
      await bot.refreshShip();
      const afterPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 0;
      ctx.log("travel", `Repeater route ${label}: fuel after refuel: ${afterPct}%`);
    }
  }

  return "advance";
}

/** Run a whole segment (ordered list of steps). */
async function* runRepeaterRouteSegment(
  ctx: RoutineContext,
  settings: ReturnType<typeof getHunterSettings>,
  steps: RepeaterRouteStep[],
  label: string,
): AsyncGenerator<string, "advance" | "stopped", void> {
  for (let i = 0; i < steps.length; i++) {
    if (ctx.bot.state !== "running") return "stopped";
    const r = yield* executeRepeaterRouteStep(ctx, settings, steps[i], `${label} ${i + 1}/${steps.length}`);
    if (r === "stopped") {
      if (ctx.bot.state !== "running") return "stopped";
      // A single failed step must NOT abort the rest of the segment (e.g. the
      // home leg of an exit). Log it and keep going.
      ctx.log("warn", `${label} step ${i + 1}/${steps.length} failed - continuing with remaining steps`);
    }
  }
  return "advance";
}

/**
 * Pre-hunt safety check shared by the route driver. Returns:
 *   "ok"       - safe to keep hunting
 *   "resupply" - head home (exit segment) to deposit and replenish
 *   "stopped"  - bot was stopped (caller should return)
 * A non-"fueled" fuel outcome that is really a live battle is handled inline
 * and reported as "ok" so the caller re-loops immediately.
 */
async function checkRepeaterSafety(
  ctx: RoutineContext,
  settings: ReturnType<typeof getHunterSettings>,
  justResupplied: boolean,
): Promise<"ok" | "resupply" | "stopped"> {
  const { bot } = ctx;
  const homeSystem = settings.homeSystem || "";
  const homeStation = settings.homeStation || "";
  const cargoFullPct = settings.creatureFarmCargoFullPct > 0 ? settings.creatureFarmCargoFullPct : 0.95;

  // Fuel.
  const fueled = await ensureFueledEx(ctx, settings.refuelThreshold, { homeSystem, homeStation, skipBlacklist: true, skipFleeCheck: true });
  if (fueled !== "fueled") {
    await handleFuelCheckFailure(ctx, settings, fueled);
    return "ok";
  }

  // Hull.
  await bot.refreshShip();
  const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
  if (hullPct <= settings.repairThreshold) {
    ctx.log("system", `Hull at ${hullPct}% - returning home to repair`);
    return "resupply";
  }

  // â”€â”€ Flee threshold check — emergency return home if hull critical â”€â”€
  if (await checkFleeThresholdAndHandleFleet(ctx, settings)) {
    return "stopped";
  }

  // Low fuel cells.
  await bot.refreshCargo();
  const fuelCellCount = countFuelCellsInInventory(bot.inventory);
  if (settings.returnHomeOnFuelCellsRemaining > 0 && fuelCellCount <= settings.returnHomeOnFuelCellsRemaining) {
    if (await canReachHomeWithFuel(ctx, settings)) {
      ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining but can reach home - returning to resupply`);
      return "resupply";
    }
    ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining and cannot reach home - proceeding anyway`);
  }

  // Cargo full.
  const cargoPct0 = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
  if (cargoPct0 >= cargoFullPct) {
    ctx.log("system", `Cargo ${Math.round(cargoPct0 * 100)}% - returning home to deposit loot and restock ammo`);
    return "resupply";
  }

  // Ammo.
  const hasAmmo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
  if (!hasAmmo && !settings.meatShield) {
    ctx.log("combat", "Out of ammo - returning home to restock");
    return "resupply";
  }

  // Field consumables (guarded so a failed resupply does not loop forever).
  if (isLowOnFieldConsumables(bot.inventory, 1, 0) && !justResupplied) {
    ctx.log("combat", "Low on repair kits - returning home to resupply");
    return "resupply";
  }

  return "ok";
}

interface RepeaterSweepResult {
  cargoFull: boolean;
  kills: number;
  stopped: boolean;
}

/**
 * Sweep one system's POIs once for repeaters. Extracted from the legacy
 * repeater routine so both the legacy path and the route driver share it.
 */
async function* sweepRepeaterSystemOnce(
  ctx: RoutineContext,
  settings: ReturnType<typeof getHunterSettings>,
  targetSystem: string,
  targetPois: string[],
  loopCap: number,
  cargoFullPct: number,
  maxPasses: number,
  disableWreckSalvaging: boolean,
  justResupplied: boolean,
  totalKillsRef: { value: number },
): AsyncGenerator<string, RepeaterSweepResult, void> {
  const { bot } = ctx;
  let sweeps = 0;
  let cargoFull = false;
  let sweepKills = 0;

  while (bot.state === "running" && sweeps < loopCap && !cargoFull) {
    sweeps++;
    yield "scan_system";
    const { pois } = await getSystemInfo(ctx);
    let patrolPois = pois.filter((p) => !isStationPoi(p));
    if (targetPois.length > 0) {
      patrolPois = patrolPois.filter((p) => targetPois.includes(p.id) || targetPois.includes(p.name));
    }
    const currentPoiIdx = patrolPois.findIndex((p) => p.id === bot.poi || p.name === bot.poi);
    if (currentPoiIdx > 0) {
      const [currentPoi] = patrolPois.splice(currentPoiIdx, 1);
      patrolPois.unshift(currentPoi);
      ctx.log("info", `Repeater hunter: starting sweep at current POI ${currentPoi.name} before travelling the route`);
    }
    if (patrolPois.length === 0) {
      ctx.log("info", "Repeater hunter: no non-station POIs in target system - waiting 30s");
      await ctx.sleep(30000);
      break;
    }

    ctx.log("info", `Repeater hunter sweep ${sweeps}/${loopCap} - ${patrolPois.length} POI(s) in ${targetSystem}`);
    let wreckHuntPending = false;
    let wreckHuntsThisSweep = 0;
    const WRECK_HUNTS_PER_SWEEP = 1;

    for (let poiIdx = 0; poiIdx < patrolPois.length; poiIdx++) {
      const poi = patrolPois[poiIdx];
      if (bot.state !== "running") break;

      await bot.refreshShip();
      const midHull = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
      if (midHull <= settings.repairThreshold) {
        ctx.log("system", "Hull low - aborting sweep to return home");
        break;
      }
      await bot.refreshCargo();
      const midCargo = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
      if (midCargo >= cargoFullPct) { cargoFull = true; break; }
      const midAmmo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
      if (!midAmmo && !settings.meatShield) {
        ctx.log("combat", "Out of ammo mid-hunt - aborting sweep to home");
        break;
      }

      const carriedInfo: UnexpectedBattleInfo = { handled: false, involvesRepeater: false };
      await checkAndHandleExistingBattle(ctx, settings, carriedInfo);
      if (carriedInfo.handled && carriedInfo.involvesRepeater) {
        let localLoot = 0;
        if (!disableWreckSalvaging && bot.state === "running" && !bot.docked) {
          localLoot = await sweepWrecksAtPoi(ctx);
        }
        if (localLoot > 0) {
          ctx.log("combat", `Recovered ${localLoot} item(s) from the local repeater wreck - continuing route`);
        } else if (!disableWreckSalvaging && bot.state === "running" && !bot.docked && wreckHuntsThisSweep < WRECK_HUNTS_PER_SWEEP) {
          wreckHuntsThisSweep++;
          const localPoiIdx = patrolPois.findIndex((p) => p.id === bot.poi || p.name === bot.poi);
          ctx.log("combat", `No repeater wrecks at local POI - roaming ${patrolPois.length} POI(s) in ${targetSystem} for the repeater wrecks`);
          const roam = await roamPoisForRepeaterWrecks(ctx, patrolPois, localPoiIdx >= 0 ? localPoiIdx : poiIdx);
          if (roam === "found") {
            ctx.log("combat", "Repeater wrecks recovered - resuming route");
          } else if (roam === "empty") {
            ctx.log("combat", `No repeater wrecks found in ${targetSystem} - resuming route`);
          }
        }
        wreckHuntPending = false;
      }

      yield "travel_to_poi";
      ctx.log("travel", `Repeater hunter: travelling to ${poi.name}...`);
      const travelResp = await bot.exec("travel", { target_poi: poi.id });
      if (travelResp.error && !travelResp.error.message.includes("already")) {
        ctx.log("error", `Travel to ${poi.name} failed: ${travelResp.error.message}`);
        continue;
      }
      bot.poi = poi.id;
      bot.clearObservationState();
      await ctx.sleep(1000);

      let engagedRepeaterHere = false;
      let passes = 0;
      while (bot.state === "running" && passes < maxPasses && !cargoFull) {
        passes++;
        yield "scan_for_targets";
        const obsResult = await getObservationOrNearby(bot);
        const nearbyData = obsResult.result;
        if (!nearbyData) {
          ctx.log("error", `No nearby data at ${poi.name}`);
          break;
        }
        bot.trackNearbyPlayers(nearbyData);
        bot.trackWildlife(nearbyData); bot.trackRepeaters(nearbyData);

        const battleBefore = await getBattleStatus(ctx);
        if (battleBefore && !engagedRepeaterHere && await recentBattleInvolvesRepeater(ctx)) {
          wreckHuntPending = true;
        }
        const battleInfo: UnexpectedBattleInfo = { handled: false, involvesRepeater: false };
        await handleUnexpectedBattle(ctx, settings.maxAttackTier, settings.minPiratesToFlee, settings.fleeThreshold, settings.fleeFromTier, settings.repairThreshold, settings.onlyNPCs, settings.boardingEnabled, settings.boardingShieldThreshold, settings.boardingMarines, settings.shieldRechargePct, settings.cloakOnStart, battleInfo);
        if (battleInfo.handled && battleInfo.involvesRepeater && !engagedRepeaterHere) {
          wreckHuntPending = true;
        }

        const afterBattleResp = await getObservationOrNearby(bot);
        const afterBattleData = afterBattleResp.result;
        if (!afterBattleData) {
          ctx.log("error", `No nearby data at ${poi.name} after battle check`);
          break;
        }
        bot.trackNearbyPlayers(afterBattleData);
        bot.trackWildlife(afterBattleData); bot.trackRepeaters(afterBattleData);

        const entities = parseNearby(afterBattleData);
        const warTargetsHere = findWarTargetsInNearby(afterBattleData, settings.targetPlayer);
        if (warTargetsHere.length > 0) {
          ctx.log("combat", "War target(s) detected - attacking immediately");
          for (const wt of warTargetsHere) {
            if (bot.state !== "running") break;
            await hunterEngage(ctx, wt, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, false, settings.cloakOnStart);
          }
          break;
        }
        const repeaters = pickRepeaterTargets(entities, settings.maxCreaturesPerScan);
        if (repeaters.length === 0) {
          break;
        }

        ctx.log("combat", `Found ${repeaters.length} repeater(s) at ${poi.name} (pass ${passes}/${maxPasses})`);

        for (const target of repeaters) {
          if (bot.state !== "running") break;

          await bot.refreshShip();
          const preHull = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
          if (preHull <= settings.repairThreshold) break;

          await useRepairKits(ctx);
          const ammo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
          if (!ammo && !settings.meatShield) {
            ctx.log("combat", "Out of ammo mid-hunt - aborting");
            break;
          }

          yield "engage";

          const freshScanResp = await bot.exec("get_nearby");
          let freshEntities: NearbyEntity[] = [];
          if (!freshScanResp.error && freshScanResp.result) {
            bot.trackNearbyPlayers(freshScanResp.result);
            bot.trackWildlife(freshScanResp.result); bot.trackRepeaters(freshScanResp.result);
            freshEntities = parseNearby(freshScanResp.result);
          }
          const stillPresent = freshEntities.find((e) => e.id === target.id || e.name === target.name);
          if (!stillPresent) {
            ctx.log("combat", `${target.name} is no longer at this POI - skipping to next target`);
            continue;
          }

          const won = await hunterEngage(ctx, target, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
          if (won) {
            totalKillsRef.value++;
            sweepKills++;
            engagedRepeaterHere = true;
            ctx.log("combat", `Kill #${totalKillsRef.value} (${target.name}) - looting before next...`);
            if (!disableWreckSalvaging) await sweepWrecksAtPoi(ctx);
            const cset = getHunterSettings(bot.username);
            await topUpShields(ctx, (cset.shieldRechargePct ?? 80) / 100);
            await useRepairKits(ctx);
            await bot.refreshCargo();
            if (isLowOnFieldConsumables(bot.inventory, 1, 0) && !justResupplied) {
              ctx.log("combat", "Low on consumables - ending sweep to resupply");
              break;
            }
            const cp = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
            if (cp >= cargoFullPct) { cargoFull = true; break; }
          }
        }
        if (cargoFull) break;
        await ctx.sleep(1500);
      }
      if (cargoFull) break;

      let lootedAtThisPoi = 0;
      if (!disableWreckSalvaging && bot.state === "running" && !bot.docked) {
        lootedAtThisPoi = await sweepWrecksAtPoi(ctx);
      }

      if (lootedAtThisPoi > 0) {
        wreckHuntPending = false;
      }
      if (wreckHuntPending && !disableWreckSalvaging && bot.state === "running" && !bot.docked) {
        if (wreckHuntsThisSweep >= WRECK_HUNTS_PER_SWEEP) {
          wreckHuntPending = false;
          ctx.log("combat", `Wreck hunt limit (${WRECK_HUNTS_PER_SWEEP}) reached for this sweep - resuming route`);
        } else {
          wreckHuntPending = false;
          wreckHuntsThisSweep++;
          ctx.log("combat", `Attacked without engaging a local repeater - roaming ${patrolPois.length} POI(s) in ${targetSystem} for the repeater wrecks`);
          const roam = await roamPoisForRepeaterWrecks(ctx, patrolPois, poiIdx);
          if (roam === "found") {
            ctx.log("combat", "Repeater wrecks recovered - resuming route");
          } else if (roam === "empty") {
            ctx.log("combat", `No repeater wrecks found in ${targetSystem} - resuming route`);
          }
        }
      }
    }

    if (cargoFull) {
      await bot.refreshCargo();
      break;
    }
    if (sweepKills === 0) {
      ctx.log("info", "Sweep found no repeaters - waiting for respawns...");
      await ctx.sleep(10000);
    }
  }

  return { cargoFull, kills: sweepKills, stopped: bot.state !== "running" };
}

/**
 * Run the exit segment, then get home (pathfinding across the frontier gap when
 * no normal route exists) and resupply. returnToCreatureFarmHome only normal-
 * jumps, so we first ensure we are in the home system via the pathfinder.
 */
async function* repeaterExitAndResupply(
  ctx: RoutineContext,
  settings: ReturnType<typeof getHunterSettings>,
  exitSteps: RepeaterRouteStep[],
  homeSystem: string,
  homeStation: string,
): AsyncGenerator<string, void, void> {
  const { bot } = ctx;
  ctx.log("system", `Repeater hunter: exiting route (${exitSteps.length} step(s)) to resupply at ${homeSystem || "home"}`);
  const ex = yield* runRepeaterRouteSegment(ctx, settings, exitSteps, "exit");
  if (ex === "stopped" || bot.state !== "running") return;
  // Always get home and resupply, even if an exit step failed above.
  if (homeSystem && (bot.system || "").toLowerCase() !== homeSystem.toLowerCase()) {
    const ok = await navigateToSystemOrPathfinder(ctx, homeSystem, settings);
    if (!ok) ctx.log("warn", `Repeater hunter: could not reach home system ${homeSystem}`);
  }
  await returnToCreatureFarmHome(ctx, settings, homeSystem, homeStation);
}

/**
 * Route-driven repeater hunter. Requires a configured route (entrance / loop
 * systems / exit) and explicit repeater consumable targets. Runs the entrance
 * segment, hunts the loop systems repeatedly, and on any resupply need runs the
 * exit segment, restocks at home, then re-runs the entrance to head back out.
 * 
 * When repeaterHunterUsePatrolProfile is enabled, uses the assigned Hunter Patrol
 * Profile's patrolSystems as a simple loop (no entrance/exit, no pathfinder jumps).
 */
async function* repeaterHunterRouteRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;

  await ensureHunterCoordListener(bot.username);
  await bot.refreshLocation();

  const totalKillsRef = { value: 0 };
  let justResupplied = false;

  while (bot.state === "running") {
    // Fleet integration: a repeater hunter that is a fleet MEMBER (not the leader)
    // does not fly its own route. It stays with the fleet, auto-resupplies whenever
    // it is docked at home base, and otherwise sits on fleet/arena standby until a
    // battle pulls it in. The leader (or a solo hunter) runs the normal route below.
    const roster = await getFleetRoster(ctx);
    if (roster.inFleet && !isSelfFleetLeader(roster, bot.username)) {
      const memberResult = yield* repeaterFleetMemberRoutine(ctx);
      if (memberResult === "stopped") return;
      // "resume_route": the bot left the fleet or became the leader — re-evaluate.
      continue;
    }

    const settings = getHunterSettings(bot.username);
    const route = settings.repeaterHunterRoute;
    const usePatrolProfile = settings.repeaterHunterUsePatrolProfile;

    // Route + consumables are REQUIRED for this mode (unless using patrol profile).
    const errors = validateRepeaterRoute(route, settings, bot.username);
    if (errors.length > 0) {
      for (const e of errors) ctx.log("error", `repeater_hunter: ${e}`);
      ctx.log("error", "repeater_hunter mode requires a configured route (entrance/loop/exit) and explicit consumable targets, or repeaterHunterUsePatrolProfile with an assigned patrol profile. Waiting 60s...");
      await ctx.sleep(60000);
      continue;
    }

    const homeSystem = settings.homeSystem || "";
    const homeStation = settings.homeStation || "";
    const cargoFullPct = settings.creatureFarmCargoFullPct > 0 ? settings.creatureFarmCargoFullPct : 0.95;
    const maxPasses = settings.creatureFarmMaxPassesPerPoi > 0 ? settings.creatureFarmMaxPassesPerPoi : 6;
    const maxSweeps = settings.creatureFarmMaxSystemSweeps > 0 ? settings.creatureFarmMaxSystemSweeps : 40;
    const loopCap = Math.min(1, maxSweeps);
    const disableWreckSalvaging = settings.disableWreckSalvaging === true;
    const targetPois = getHunterPatrolProfile(bot.username)?.targetPois || [];

    // Determine loop systems: from patrol profile or from custom route
    let loopSystems: string[];
    let exitSteps: RepeaterRouteStep[];
    if (usePatrolProfile) {
      const profile = getHunterPatrolProfile(bot.username);
      if (!profile || profile.patrolSystems.length === 0) {
        ctx.log("error", "repeaterHunterUsePatrolProfile enabled but no patrol profile assigned. Waiting 60s...");
        await ctx.sleep(60000);
        continue;
      }
      loopSystems = profile.patrolSystems;
      exitSteps = []; // No exit segment when using patrol profile
      ctx.log("info", `Repeater hunter using patrol profile "${profile.name}" with ${loopSystems.length} system(s)`);
    } else {
      loopSystems = route.loopSystems;
      exitSteps = route.exit.length > 0 ? route.exit : reverseRepeaterSteps(route.entrance);
    }

    // Death recovery.
    const death = await handleDeath(ctx, settings);
    if (death === "stop") return;
    if (death === "wait") continue;

    // Status.
    yield "get_status";
    await bot.refreshLocation();
    logStatus(ctx);

    // Pre-hunt safety.
    const safety = await checkRepeaterSafety(ctx, settings, justResupplied);
    if (safety === "stopped") return;
    if (safety === "resupply") {
      if (usePatrolProfile) {
        yield* repeaterExitAndResupply(ctx, settings, [], homeSystem, homeStation);
      } else {
        yield* repeaterExitAndResupply(ctx, settings, exitSteps, homeSystem, homeStation);
      }
      justResupplied = true;
      continue;
    }

    // Entrance segment: get from home out to the hunting loop (only for custom route).
    if (!usePatrolProfile) {
      const ent = yield* runRepeaterRouteSegment(ctx, settings, route.entrance, "entrance");
      if (ent === "stopped") continue;
    }

    // Hunting loop.
    let needResupply = false;
    let loopIdx = 0;
    while (bot.state === "running") {
      const targetSystem = loopSystems[loopIdx];

      const sysSafety = await checkRepeaterSafety(ctx, settings, justResupplied);
      if (sysSafety === "stopped") return;
      if (sysSafety === "resupply") { needResupply = true; break; }

      if ((bot.system || "").toLowerCase() !== targetSystem.toLowerCase()) {
        ctx.log("travel", `Repeater hunter: heading to loop system ${targetSystem}...`);
        const arrived = usePatrolProfile
          ? await navigateToSystem(ctx, targetSystem, {
              fuelThresholdPct: settings.refuelThreshold,
              hullThresholdPct: settings.repairThreshold,
              autoCloak: settings.autoCloak,
              skipBlacklist: true,
              isCombatBot: true,
              joinBattles: true,
            })
          : await navigateToSystemOrPathfinder(ctx, targetSystem, settings);
        if (!arrived) {
          const battleAfterNav = await getBattleStatus(ctx);
          if (battleAfterNav) {
            await handleNavigationBattleInterrupt(ctx, settings);
          } else {
            ctx.log("error", `Could not reach ${targetSystem} - retrying next cycle`);
            await ctx.sleep(5000);
          }
          needResupply = true;
          break;
        }
      }

      if (isLowOnFieldConsumables(bot.inventory, 1, 0)) {
        justResupplied = true;
      } else {
        justResupplied = false;
      }

      const res = yield* sweepRepeaterSystemOnce(ctx, settings, targetSystem, targetPois, loopCap, cargoFullPct, maxPasses, disableWreckSalvaging, justResupplied, totalKillsRef);
      if (res.stopped) return;
      if (res.cargoFull) { needResupply = true; break; }

      loopIdx = (loopIdx + 1) % loopSystems.length;
      if (loopIdx === 0) {
        ctx.log("info", `Repeater hunter: completed a full loop of ${loopSystems.length} system(s) - ${totalKillsRef.value} total kill(s)`);
      }
    }

    if (needResupply) {
      if (usePatrolProfile) {
        yield* repeaterExitAndResupply(ctx, settings, [], homeSystem, homeStation);
      } else {
        yield* repeaterExitAndResupply(ctx, settings, exitSteps, homeSystem, homeStation);
      }
      justResupplied = true;
      continue;
    }
  }
}

async function* huntBigCreaturesRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;

  await ensureHunterCoordListener(bot.username);
  loadPersistedBigCreatureClaims();

  let huntLoopCount = 0;
  while (bot.state === "running") {
    const settings = getHunterSettings(bot.username);
    releaseExpiredBigCreatureHunts();

    // Periodically reload persisted claims from other processes so we don't
    // race against a claim that was written while we were in a long fallback.
    if (++huntLoopCount % 5 === 0) {
      loadPersistedBigCreatureClaims();
    }

    // â”€â”€ Death recovery â”€â”€
    const death = await handleDeath(ctx, settings);
    if (death === "stop") return;
    if (death === "wait") continue;

    // â”€â”€ Refresh known big creature locations â”€â”€
    const knownTargets = findKnownBigCreatures();
    logBannedBigCreatureSightings(ctx);

    if (knownTargets.length === 0) {
      // Double-check right before committing to a fallback â€” a creature may
      // have been discovered during the previous loop iteration.
      if (await shouldAbortForBigCreatureHunt(ctx, settings, bot.username)) {
        continue;
      }
      ctx.log("info", "No known big creatures â€” doing a random creature farm cycle before rechecking");
      // Fallback: one creature_farm_random style cycle
      yield "fallback_random_farm";
      await creatureFarmRandomFallbackCycle(ctx, settings);
      continue;
    }

    const currentSystem = bot.system;
    const best = pickClosestBigCreatureTarget(currentSystem, knownTargets, bot.username, true);

    if (!best) {
      ctx.log("warn", "No reachable big creature targets â€” falling back to random farm");
      yield "fallback_random_farm";
      await creatureFarmRandomFallbackCycle(ctx, settings);
      continue;
    }

    const target = best.target;
    const targetKey = `${target.system}|${target.poi}`;
    announceBigCreatureHunt(bot, target.system, target.poi, target.name);
    ctx.log("info", `Big creature hunt: ${target.name} at ${target.system}/${target.poi} (${best.distance} jumps away)`);

    // â”€â”€ Standard pre-hunt checks â”€â”€
    yield "get_status";
    await bot.refreshLocation();
    logStatus(ctx);

    const fueled = await ensureFueledEx(ctx, settings.refuelThreshold, { homeSystem: settings.homeSystem, homeStation: settings.homeStation, skipBlacklist: true, skipFleeCheck: true });
    if (fueled !== "fueled") {
      bigCreatureHuntInFlight.delete(targetKey);
      await handleFuelCheckFailure(ctx, settings, fueled);
      continue;
    }

    await bot.refreshShip();
    const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    if (hullPct <= settings.repairThreshold) {
      bigCreatureHuntInFlight.delete(targetKey);
      ctx.log("system", `Hull at ${hullPct}% — returning home to repair`);
      await returnToCreatureFarmHome(ctx, settings, settings.homeSystem, settings.homeStation);
      continue;
    }

    // â”€â”€ Flee threshold check — emergency return home if hull critical â”€â”€
    if (await checkFleeThresholdAndHandleFleet(ctx, settings)) {
      return; // Exit routine, return_home will be scheduled
    }

    await bot.refreshCargo();
    const fuelCellCount = countFuelCellsInInventory(bot.inventory);
    if (settings.returnHomeOnFuelCellsRemaining > 0 && fuelCellCount <= settings.returnHomeOnFuelCellsRemaining) {
      // Can we reach home with remaining tank fuel + cargo cells?
      const canMakeItHome = await canReachHomeWithFuel(ctx, settings);
      if (canMakeItHome) {
        bigCreatureHuntInFlight.delete(targetKey);
        ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining but can reach home — returning to resupply`);
        await returnToCreatureFarmHome(ctx, settings, settings.homeSystem, settings.homeStation);
        continue;
      }
      bigCreatureHuntInFlight.delete(targetKey);
      ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining and cannot reach home — proceeding anyway`);
    }

    const cargoPct = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
    if (cargoPct >= (settings.creatureFarmCargoFullPct || 0.95)) {
      bigCreatureHuntInFlight.delete(targetKey);
      ctx.log("system", `Cargo ${Math.round(cargoPct * 100)}% â€” returning home`);
      await returnToCreatureFarmHome(ctx, settings, settings.homeSystem, settings.homeStation);
      continue;
    }

    const hasAmmo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
    if (!hasAmmo && !settings.meatShield) {
      bigCreatureHuntInFlight.delete(targetKey);
      ctx.log("combat", "Out of ammo â€” returning home to restock");
      await returnToCreatureFarmHome(ctx, settings, settings.homeSystem, settings.homeStation);
      continue;
    }

    if (isLowOnFieldConsumables(bot.inventory, 1, 0)) {
      bigCreatureHuntInFlight.delete(targetKey);
      ctx.log("combat", "Low on repair kits â€” returning home to resupply");
      await returnToCreatureFarmHome(ctx, settings, settings.homeSystem, settings.homeStation);
      continue;
    }

    // â”€â”€ Navigate to target system â”€â”€
    if (bot.system !== target.system) {
      if (isBigCreatureHuntInFlightOrClaimedByOther(target.system, target.poi, bot.username)) {
        ctx.log("warn", `Big creature hunt: ${target.name} at ${target.system}/${target.poi} was claimed by another hunter while we were preparing â€” rechecking targets`);
        bigCreatureHuntInFlight.delete(targetKey);
        continue;
      }
      ctx.log("travel", `Big creature hunt: heading to ${target.system}...`);
    const safetyOpts = {
      fuelThresholdPct: settings.refuelThreshold,
      hullThresholdPct: settings.repairThreshold,
      autoCloak: settings.autoCloak,
      skipBlacklist: true,
      isCombatBot: true,
      joinBattles: true,
      allowWormholes: true,
      preferServerRoute: true,
    };
      const arrived = await navigateToSystem(ctx, target.system, safetyOpts);
      if (!arrived) {
        bigCreatureHuntInFlight.delete(targetKey);
        const battleAfterNav = await getBattleStatus(ctx);
        if (battleAfterNav) {
          await handleNavigationBattleInterrupt(ctx, settings);
        } else {
          ctx.log("error", `Could not reach ${target.system} â€” rechecking targets next cycle`);
        }
        continue;
      }
      await resubscribeObservationAfterMove(bot);
    }

    bigCreatureHuntInFlight.delete(targetKey);

    // â”€â”€ Farm the target system for the big creature â”€â”€
    yield "farm_big_creature";
    const farmResult = await farmSystemForBigCreature(ctx, settings, target);
    if (farmResult.kills > 0) {
      ctx.log("combat", `Big creature hunt: ${farmResult.kills} kill(s) in ${target.system}`);
    }

    // Cloudwhale pack rule: if the system holds an engageable-by-the-numbers
    // pack (>= CLOUDWHALE_MIN_PACK_SIZE adults alive system-wide) but not a
    // single whale died, the pack cannot be engaged right now - it is split
    // across POIs so no single POI holds 3+ together, or this ship is too
    // small to fight them. Leave the system and go do a random creature farm
    // cycle elsewhere instead of re-sweeping it every loop; the system stays
    // skipped until the cooldown expires, then gets re-checked in case the
    // pack drifted back together.
    if (farmResult.cloudwhaleKills === 0) {
      const packSize = countSystemCloudwhales(target.system);
      if (packSize >= CLOUDWHALE_MIN_PACK_SIZE) {
        unengageableCloudwhaleSystems.set(target.system, Date.now() + CLOUDWHALE_UNENGAGEABLE_TTL_MS);
        ctx.log("info", `Cloudwhale pack in ${target.system} (${packSize} adults) could not be engaged - leaving for a random farm elsewhere (needs ${CLOUDWHALE_MIN_PACK_SIZE} together in one POI; re-checking in ${Math.round(CLOUDWHALE_UNENGAGEABLE_TTL_MS / 60000)}m)`);
      }
    }

    // Brief pause before rechecking known locations
    await ctx.sleep(5000);
  }
}

/**
 * True if any wreck at the current POI still holds lootable items.
 */
async function poiHasLootableWrecks(ctx: RoutineContext): Promise<boolean> {
  const resp = await ctx.bot.exec("get_wrecks");
  if (resp.error || !resp.result) return false;
  return parseWrecks(resp.result).some(w => w.items.length > 0);
}

/**
 * Loot EVERY wreck at the current POI, not just the one belonging to the
 * creature we killed. Big creature fights usually also destroy player ships
 * (expensive modules!) and other creatures, and another hunter may land the
 * killing blow on the big creature itself — all of that loot is worth taking.
 *
 * Wrecks can also appear a few seconds after the battle ends, so we re-check
 * briefly instead of doing a single loot pass and moving on.
 */
async function sweepWrecksAtPoi(ctx: RoutineContext): Promise<number> {
  const { bot } = ctx;
  let totalLooted = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (bot.state !== "running") return totalLooted;
    if (bot.docked) return totalLooted;
    // Do NOT bail on `bot.isInBattle()` here: the WebSocket battle flag can stay
    // set after a won fight (no battle_end push), which would make us skip looting
    // wrecks that are sitting right here. `scavengeWrecks` confirms against the API
    // and clears stale state before looting, so defer that decision to it.
    await bot.refreshCargo();
    if (bot.cargoMax > 0 && bot.cargo >= bot.cargoMax) return totalLooted;

    const looted = await scavengeWrecks(ctx);
    totalLooted += looted;
    if (looted > 0) {
      // Grabbed something — a short pause, then confirm nothing else spawned.
      if (attempt < 2) await ctx.sleep(1500);
      continue;
    }

    // Nothing looted this pass: give late-spawning wrecks a moment, then bail
    // out if the POI really is empty.
    if (attempt >= 1) return totalLooted;
    await ctx.sleep(4000);
    if (bot.state !== "running" || bot.docked) return totalLooted;
    if (!(await poiHasLootableWrecks(ctx))) return totalLooted;
  }
  return totalLooted;
}

async function farmSystemForBigCreature(
  ctx: RoutineContext,
  settings: ReturnType<typeof getHunterSettings>,
  target: { system: string; poi: string; name: string; count: number },
): Promise<{ kills: number; cloudwhaleKills: number }> {
  const { bot } = ctx;
  const maxPasses = settings.creatureFarmMaxPassesPerPoi || 6;
  let totalKills = 0;
  let cloudwhaleKills = 0;
  let targetKilled = false;
  let engagedAtPoi = false;

  // Focus on the target POI first, then sweep other non-station POIs
  const { pois } = await getSystemInfo(ctx);
  let patrolPois = pois.filter(p => !isStationPoi(p));
  // Sort target POI to the front
  patrolPois.sort((a, b) => {
    const aIsTarget = a.id === target.poi || a.name === target.poi ? -1 : 1;
    const bIsTarget = b.id === target.poi || b.name === target.poi ? -1 : 1;
    return aIsTarget - bIsTarget;
  });

  let repeaterKilled = false;
  let poiSweepRestarts = 0;
  for (let poiIdx = 0; poiIdx < patrolPois.length; poiIdx++) {
    const poi = patrolPois[poiIdx];
    if (bot.state !== "running") break;
    if (targetKilled) break;
    engagedAtPoi = false;

    await bot.refreshShip();
    const midHull = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    if (midHull <= settings.repairThreshold) break;

    await bot.refreshCargo();
    const midCargo = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
    if (midCargo >= (settings.creatureFarmCargoFullPct || 0.95)) break;

    const ammo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
    if (!ammo && !settings.meatShield) break;

    ctx.log("travel", `Big creature hunt: scanning ${poi.name}...`);
    const travelResp = await bot.exec("travel", { target_poi: poi.id });
    if (travelResp.error && !travelResp.error.message.includes("already")) {
      ctx.log("error", `Travel to ${poi.name} failed: ${travelResp.error.message}`);
      continue;
    }
    bot.poi = poi.id;
    bot.clearObservationState();
    await ctx.sleep(1000);

    if (bot.isInBattle()) {
      ctx.log("combat", "Big creature hunt: already in battle â€” skipping POI scan");
      continue;
    }

    let passes = 0;
    while (bot.state === "running" && passes < maxPasses && !targetKilled) {
      passes++;

      if (bot.isInBattle()) {
        ctx.log("combat", "Big creature hunt: already in battle â€” breaking pass loop");
        break;
      }

      const obsResult = await getObservationOrNearby(bot);
      const nearbyData = obsResult.result;
      if (!nearbyData) break;

      bot.trackNearbyPlayers(nearbyData);
      bot.trackWildlife(nearbyData); bot.trackRepeaters(nearbyData);

      const afterBattleResp = await getObservationOrNearby(bot);
      const afterBattleData = afterBattleResp.result;
      if (!afterBattleData) break;
      bot.trackNearbyPlayers(afterBattleData);
      bot.trackWildlife(afterBattleData); bot.trackRepeaters(afterBattleData);

      const entities = parseNearby(afterBattleData);
      const allCreatures = applyCloudWhalePackRule(entities.filter(e => isCreatureTarget(e, true) && !isStationEntity(e) && !isBrandedCreature(e.name) && !isProtectedCreature(e.name)));
      const bigCreatures = allCreatures.filter(e => isBigCreature(e.name));
      const otherCreatures = allCreatures.filter(e => !isBigCreature(e.name));
      const creatures = [...prioritizeBigCreatures(bigCreatures), ...prioritizeLeviathans(otherCreatures)].slice(0, settings.maxCreaturesPerScan);
      // Repeaters are their own get_nearby section but behave like creatures.
      const repeaters = pickRepeaterTargets(entities, settings.maxCreaturesPerScan);
      const pirates = settings.ignorePirates ? [] : entities.filter(e => isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier));
      let targets = [...creatures, ...repeaters, ...pirates];
      targets = pickUnclaimedBoardingTarget(targets, bot.username);
      const targetsToEngage = sortTargetsByPriority(targets);
      const prioritizedTargets = prioritizeBigCreatures(targetsToEngage.filter(t => isCreatureTarget(t, true) || isRepeaterTarget(t) || (!settings.ignorePirates && isPirateTarget(t, settings.onlyNPCs, settings.maxAttackTier))));

      if (prioritizedTargets.length === 0) break;

      const bigCount = prioritizedTargets.filter(t => isBigCreature(t.name)).length;
      ctx.log("combat", `Big creature hunt: ${pirates.length} pirate(s), ${allCreatures.length} creature(s), ${repeaters.length} repeater(s) at ${poi.name} (pass ${passes}/${maxPasses}, ${bigCount} big target(s))${settings.ignorePirates ? " — ignoring pirates" : ""}`);

      for (const t of prioritizedTargets) {
        if (bot.state !== "running") break;
        if (targetKilled) break;

        if (bot.isInBattle()) {
          ctx.log("combat", "Big creature hunt: already in battle â€” stopping target queue");
          break;
        }

        await bot.refreshShip();
        const preHull = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
        if (preHull <= settings.repairThreshold) break;

        await useRepairKits(ctx);
        const ammo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
        if (!ammo && !settings.meatShield) break;

        const freshScanResp = await bot.exec("get_nearby");
        let freshEntities: NearbyEntity[] = [];
        if (!freshScanResp.error && freshScanResp.result) {
          bot.trackNearbyPlayers(freshScanResp.result);
          bot.trackWildlife(freshScanResp.result); bot.trackRepeaters(freshScanResp.result);
          freshEntities = parseNearby(freshScanResp.result);
        }
        const stillPresent = freshEntities.find(e => e.id === t.id || e.name === t.name);
        if (!stillPresent) {
          ctx.log("combat", `⚠️ ${t.name} no longer at ${poi.name} — skipping`);
          continue;
        }

        engagedAtPoi = true;
        const won = await hunterEngage(ctx, t, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
        if (won) {
          totalKills++;
          if (isCloudWhale(t.name)) cloudwhaleKills++;
          recordCreatureKill(bot, t);
          if (isRepeaterTarget(t)) repeaterKilled = true;
          ctx.log("combat", `Kill #${totalKills} (${t.name}) — looting...`);
          if (!settings.disableWreckSalvaging) {
            if (bot.isInBattle()) {
              ctx.log("combat", "Clearing stale battle state after big creature kill â€” looting immediately");
              bot.currentBattle.inBattle = false;
              bot.currentBattle.battleId = null;
              bot.currentBattle.participants = [];
            }
            const battleStatusBeforeLoot = await getBattleStatus(ctx);
            if (!battleStatusBeforeLoot && bot.isInBattle()) {
              ctx.log("combat", "API confirms no battle — clearing stale WebSocket state before looting");
              bot.currentBattle.inBattle = false;
              bot.currentBattle.battleId = null;
              bot.currentBattle.participants = [];
            }
            await sweepWrecksAtPoi(ctx);
          }
          const cset = getHunterSettings(bot.username);
          await topUpShields(ctx, (cset.shieldRechargePct ?? 80) / 100);
          await useRepairKits(ctx);
          await bot.refreshCargo();
          const cp = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
          if (cp >= (settings.creatureFarmCargoFullPct || 0.95)) {
            targetKilled = true;
            break;
          }
          if (isBigCreature(t.name)) {
            ctx.log("info", `Big creature hunt: killed target ${t.name} â€” done with this POI`);
            targetKilled = true;
            break;
          }
        }
      }
      if (totalKills > 0 && totalKills % 3 === 0) {
        await bot.refreshCargo();
        const cp2 = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
        if (cp2 >= (settings.creatureFarmCargoFullPct || 0.95)) {
          targetKilled = true;
          break;
        }
      }
      await ctx.sleep(1500);
    }

    // Check this POI for wrecks even when nothing was engaged here: a repeater
    // killed in another POI of the system can leave loot behind.
    if (!settings.disableWreckSalvaging && bot.state === "running" && !bot.docked) {
      await sweepWrecksAtPoi(ctx);
    }

    // A repeater's wreck can surface in any POI of the system — restart the POI
    // loop so every POI is visited again and all the wrecks are looted.
    if (repeaterKilled && !targetKilled && poiSweepRestarts < REPEATER_POI_SWEEP_RESET_LIMIT && !settings.disableWreckSalvaging) {
      poiSweepRestarts++;
      repeaterKilled = false;
      poiIdx = -1;
      ctx.log("combat", `Repeater killed in ${target.system} — restarting POI sweep (${poiSweepRestarts}/${REPEATER_POI_SWEEP_RESET_LIMIT}) to loot wrecks across all POIs`);
    }
  }

  // The POI loop exited for any reason (target killed, damage/cargo/ammo limits,
  // passes exhausted). Never leave the POI we fought at without looting EVERY
  // wreck: big creature fights usually also destroy player ships (expensive
  // modules!), another hunter may have landed the killing blow on the big
  // creature, and wrecks can spawn a few seconds after the battle ends.
  if (engagedAtPoi && !settings.disableWreckSalvaging && bot.state === "running" && !bot.docked) {
    ctx.log("combat", "Big creature hunt: looting all remaining wrecks before leaving the POI");
    await sweepWrecksAtPoi(ctx);
  }

  return { kills: totalKills, cloudwhaleKills };
}

async function creatureFarmRandomFallbackCycle(
  ctx: RoutineContext,
  settings: ReturnType<typeof getHunterSettings>,
): Promise<void> {
  const { bot } = ctx;
  const basePool = settings.creatureFarmSystems || [];
  if (basePool.length === 0) {
    ctx.log("info", "No creatureFarmSystems configured for fallback â€” waiting 30s");
    await ctx.sleep(30000);
    return;
  }

  // If a big creature has appeared since we last checked, abort the fallback
  // so the hunt loop can redirect immediately.
  if (await shouldAbortForBigCreatureHunt(ctx, settings, bot.username)) {
    return;
  }

  const baseSystem = basePool[Math.floor(Math.random() * basePool.length)];
  let targetSystem = baseSystem;
  if (settings.creatureFarmRoamJumps > 0) {
    const resolvedBase = resolveSystemId(baseSystem);
    if (resolvedBase) {
      const expanded = findSystemsWithinRadius(resolvedBase, settings.creatureFarmRoamJumps);
      if (expanded.length > 0) {
        targetSystem = expanded[Math.floor(Math.random() * expanded.length)];
      }
    }
  }

  const safetyOpts = {
    fuelThresholdPct: settings.refuelThreshold,
    hullThresholdPct: settings.repairThreshold,
    autoCloak: settings.autoCloak,
    skipBlacklist: true,
    isCombatBot: true,
    joinBattles: true,
    allowWormholes: true,
    preferServerRoute: true,
  };

  // â”€â”€ Pre-navigation survival checks â”€â”€
  // This fallback is reached from hunt_big_creatures when no known big
  // creatures exist. A bot started out in the wild with 0 fuel cells cannot
  // refuel in the field, so check the cell stash BEFORE committing to a jump â€”
  // otherwise it strands itself on a random system hop (the reported bug).
  // These mirror the pre-engagement checks in creatureFarmRoutine /
  // huntBigCreaturesRoutine, adapted to return out of this one-shot cycle.
  const homeSystem = settings.homeSystem || "";
  const homeStation = settings.homeStation || "";

  await bot.refreshCargo();
  const fuelCellCount = countFuelCellsInInventory(bot.inventory);
  if (settings.returnHomeOnFuelCellsRemaining > 0 && fuelCellCount <= settings.returnHomeOnFuelCellsRemaining) {
    // Can we reach home with remaining tank fuel + cargo cells?
    const canMakeItHome = await canReachHomeWithFuel(ctx, settings);
    if (canMakeItHome) {
      ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining but can reach home — returning to resupply`);
      await returnToHomeAndResupply(ctx, settings);
      return;
    }
    ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining and cannot reach home — proceeding anyway`);
  }

  const fueled = await ensureFueledEx(ctx, settings.refuelThreshold, { homeSystem, homeStation, skipBlacklist: true, skipFleeCheck: true });
  if (fueled !== "fueled") {
    await handleFuelCheckFailure(ctx, settings, fueled);
    return;
  }

  await bot.refreshShip();
  const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
  if (hullPct <= settings.repairThreshold) {
    ctx.log("system", `Hull at ${hullPct}% â€” returning home to repair`);
    await returnToHomeAndResupply(ctx, settings);
    return;
  }

  if (bot.system !== targetSystem) {
    ctx.log("travel", `Fallback farm: heading to ${targetSystem}...`);
    const arrived = await navigateToSystem(ctx, targetSystem, safetyOpts);
    if (!arrived) {
      ctx.log("error", `Could not reach ${targetSystem} for fallback farm`);
      return;
    }
    await resubscribeObservationAfterMove(bot);
  }

  const loopsPerSystem = settings.creatureFarmLoopsPerSystem || 3;
  const cargoFullPct = settings.creatureFarmCargoFullPct || 0.95;
  const maxPasses = settings.creatureFarmMaxPassesPerPoi || 6;
  let sweeps = 0;
  while (bot.state === "running" && sweeps < loopsPerSystem) {
    sweeps++;

    // Check between sweeps: a big creature may have been noticed while we
    // were farming the previous POI.
    if (await shouldAbortForBigCreatureHunt(ctx, settings, bot.username)) {
      return;
    }

    const { pois } = await getSystemInfo(ctx);
    const patrolPois = pois.filter(p => !isStationPoi(p));
    if (patrolPois.length === 0) break;

    ctx.log("info", `Fallback farm sweep ${sweeps}/${loopsPerSystem} — ${patrolPois.length} POI(s)`);
    let repeaterKilledThisSweep = false;
    let poiSweepRestarts = 0;
    for (let poiIdx = 0; poiIdx < patrolPois.length; poiIdx++) {
      const poi = patrolPois[poiIdx];
      if (bot.state !== "running") break;
      await bot.refreshShip();
      const midHull = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
      if (midHull <= settings.repairThreshold) break;
      await bot.refreshCargo();
      if ((bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0) >= cargoFullPct) break;

      const travelResp = await bot.exec("travel", { target_poi: poi.id });
      if (travelResp.error && !travelResp.error.message.includes("already")) continue;
      bot.poi = poi.id;
      bot.clearObservationState();
      await ctx.sleep(1000);

      let passes = 0;
      while (bot.state === "running" && passes < maxPasses) {
        passes++;
        const obsResult = await getObservationOrNearby(bot);
        const nearbyData = obsResult.result;
        if (!nearbyData) break;
        bot.trackNearbyPlayers(nearbyData);
        bot.trackWildlife(nearbyData); bot.trackRepeaters(nearbyData);

        const afterBattleResp = await getObservationOrNearby(bot);
        const afterBattleData = afterBattleResp.result;
        if (!afterBattleData) break;
        bot.trackNearbyPlayers(afterBattleData);
        bot.trackWildlife(afterBattleData); bot.trackRepeaters(afterBattleData);

        const entities = parseNearby(afterBattleData);
        const warTargetsHere = findWarTargetsInNearby(afterBattleData, settings.targetPlayer);
        if (warTargetsHere.length > 0) {
          ctx.log("combat", "War target(s) detected - attacking immediately");
          for (const wt of warTargetsHere) {
            if (bot.state !== "running") break;
            await hunterEngage(ctx, wt, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, false, settings.cloakOnStart);
          }
          continue;
        }
        const creatures = pickCreatureTargets(entities, bot, true, settings.maxCreaturesPerScan, settings.coordinationMode);
        const repeaters = pickRepeaterTargets(entities, settings.maxCreaturesPerScan);
        const targets = [...creatures, ...repeaters];
        if (targets.length === 0) break;

        for (const t of targets) {
          if (bot.state !== "running") break;
          await useRepairKits(ctx);
          const ammo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
          if (!ammo && !settings.meatShield) break;

          const won = await hunterEngage(ctx, t, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
          if (won) {
            recordCreatureKill(bot, t);
            if (isRepeaterTarget(t)) repeaterKilledThisSweep = true;
            if (!settings.disableWreckSalvaging) await scavengeWrecks(ctx);
            const cset = getHunterSettings(bot.username);
            await topUpShields(ctx, (cset.shieldRechargePct ?? 80) / 100);
            await useRepairKits(ctx);
            await bot.refreshCargo();
            if ((bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0) >= cargoFullPct) break;
          }

          // Between fights: if a big creature has appeared, abort the fallback
          // and let the hunt loop redirect to it.
          if (await shouldAbortForBigCreatureHunt(ctx, settings, bot.username)) {
            return;
          }
        }
        await ctx.sleep(1500);
      }

      // Check this POI for wrecks even when it had no targets: a repeater killed
      // in another POI of the system can leave loot here.
      if (!settings.disableWreckSalvaging && bot.state === "running" && !bot.docked) {
        await scavengeWrecks(ctx);
      }

      // Repeater wreck may be in any POI — restart the POI loop to loot them all.
      if (repeaterKilledThisSweep && poiSweepRestarts < REPEATER_POI_SWEEP_RESET_LIMIT && !settings.disableWreckSalvaging) {
        poiSweepRestarts++;
        repeaterKilledThisSweep = false;
        poiIdx = -1;
        ctx.log("combat", `Repeater killed in ${targetSystem} — restarting POI sweep (${poiSweepRestarts}/${REPEATER_POI_SWEEP_RESET_LIMIT}) to loot wrecks across all POIs`);
      }
    }
  }
}

// â”€â”€ Roam Systems Routine (original behavior) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

async function* roamSystemsRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;

  await bot.refreshStatus();
  let totalKills = 0;

  while (bot.state === "running") {
    // â”€â”€ Death recovery â”€â”€
    const settings = getHunterSettings(bot.username);
    const death = await handleDeath(ctx, settings);
    if (death === "stop") return;
    if (death === "wait") continue;

    const safetyOpts = {
      fuelThresholdPct: settings.refuelThreshold,
      hullThresholdPct: settings.repairThreshold,
      autoCloak: settings.autoCloak,
      skipBlacklist: true,
      isCombatBot: true,
      joinBattles: true,
      allowWormholes: true,
      preferServerRoute: true,
    };
    const patrolSystem = settings.system || "";

    // â”€â”€ Status â”€â”€
    yield "get_status";
    await bot.refreshLocation();
    logStatus(ctx);

    // â”€â”€ Position update for visual display â”€â”€
    yield "get_system";
    await bot.exec("get_system");
    yield "get_poi";
    if (bot.poi) await bot.exec("get_poi", { poi_id: bot.poi });

// â”€â”€ Fuel check â”€â”€
    yield "fuel_check";
    const fueled = await ensureFueledEx(ctx, settings.refuelThreshold, { homeSystem: settings.homeSystem, homeStation: settings.homeStation, skipBlacklist: true, skipFleeCheck: true });
    if (fueled !== "fueled") {
      await handleFuelCheckFailure(ctx, settings, fueled);
      continue;
    }

// â”€â”€ Hull check â€” retreat to a high-security system to repair â”€â”€
     await bot.refreshShip();
     const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
if (hullPct <= settings.repairThreshold) {
        ctx.log("system", `Hull at ${hullPct}% â€” retreating to high-security system for repairs`);
        yield "emergency_repair";
        const docked = await navigateToSafeStation(ctx, safetyOpts);
        if (docked) {
          await completeActiveMissions(ctx);
          await repairShip(ctx);
          await tryRefuel(ctx, { skipApprovedCheck: true });
          await checkAndAcceptMissions(ctx);
          await ensureInsured(ctx);
          await bot.checkSkills();
          await ensureUndocked(ctx);
          await resubscribeObservationAfterMove(bot);
        }
        continue;
      }

      // â”€â”€ Flee threshold check — emergency return home if hull critical â”€â”€
      if (await checkFleeThresholdAndHandleFleet(ctx, settings)) {
        return; // Exit routine, return_home will be scheduled
      }

      // â”€â”€ Low fuel cells check â”€â”€
    await bot.refreshCargo();
    const fuelCellCount = countFuelCellsInInventory(bot.inventory);
    if (settings.returnHomeOnFuelCellsRemaining > 0 && fuelCellCount <= settings.returnHomeOnFuelCellsRemaining) {
      ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining â€” returning home to deposit and resupply`);
      await returnToHomeAndResupply(ctx, settings);
        continue;
      }
  

      // â”€â”€ Faction alert check â€” divert if an ally is nearby and under attack â”€â”€
      yield "faction_alert_check";
    const alertTarget = await checkFactionAlerts(ctx, settings.responseRange);
    if (alertTarget) {
      // CRITICAL: Check for existing battle before navigating
      if (await checkAndHandleExistingBattle(ctx, settings)) {
        continue;
      }
      const sys = mapStore.getSystem(alertTarget);
      const blacklist = getEffectiveSystemBlacklist(bot);
      const route = mapStore.findRoute(bot.system, alertTarget, blacklist);
      const jumps = route ? route.length : "?";
      ctx.log("combat", `Faction alert! ${sys?.name || alertTarget} is under attack (${jumps} jump(s)) â€” diverting to assist`);
      respondedAlerts.set(alertTarget, Date.now());
      try {
        await bot.exec("chat", {
          channel: "faction",
          content: `[HUNTER RESPONSE] ${bot.username} en route to ${sys?.name || alertTarget} (${jumps} jump(s)) to assist`,
        });
      } catch { /* non-fatal */ }
// Override patrol target for this cycle
       const arrived = await navigateToSystem(ctx, alertTarget, safetyOpts);
       if (arrived) {
         await resubscribeObservationAfterMove(bot);
       } else {
         // Check if battle interrupted navigation
         const battleAfterNav = await getBattleStatus(ctx);
         if (battleAfterNav) {
           ctx.log("combat", `Battle detected after navigation attempt - hunter fights, not flees!`);
           await handleNavigationBattleInterrupt(ctx, settings);
         } else {
            ctx.log("error", `Could not reach ${alertTarget} â€” resuming normal patrol`);
          }
        }
      }

    // â”€â”€ Navigate to a huntable (low/unregulated) system â”€â”€
    yield "find_patrol_system";

    // CRITICAL: Check for existing battle before navigating
    if (await checkAndHandleExistingBattle(ctx, settings)) {
      continue;
    }

    if (patrolSystem && bot.system !== patrolSystem) {
      ctx.log("travel", `Navigating to configured patrol system ${patrolSystem}...`);
      const arrived = await navigateToSystem(ctx, patrolSystem, safetyOpts);
      if (arrived) {
        await resubscribeObservationAfterMove(bot);
      }
      if (!arrived) {
        const battleAfterNav = await getBattleStatus(ctx);
        if (battleAfterNav) {
          ctx.log("combat", `Battle detected after navigation - hunter fights, not flees!`);
          await handleNavigationBattleInterrupt(ctx, settings);
        } else {
          ctx.log("error", `Could not reach ${patrolSystem} â€” patrolling ${bot.system} instead`);
        }
      }
    } else {
      await fetchSecurityLevel(ctx, bot.system);
      const currentSec = mapStore.getSystem(bot.system)?.security_level;

        if (!isHuntableSystem(currentSec)) {
          ctx.log("travel", `${bot.system} is ${currentSec || "unknown"} security â€” searching for a huntable system...`);

const huntTarget = findNearestHuntableSystem(bot, bot.system);
          if (huntTarget) {
            const sys = mapStore.getSystem(huntTarget);
            ctx.log("travel", `Found huntable system: ${sys?.name || huntTarget} (${sys?.security_level}) â€” navigating...`);
            const huntArrived = await navigateToSystem(ctx, huntTarget, safetyOpts);
            if (huntArrived) {
              await resubscribeObservationAfterMove(bot);
            }
            if (!huntArrived) {
              const battleAfterNav = await getBattleStatus(ctx);
              if (battleAfterNav) {
                ctx.log("combat", `Battle detected after navigation - hunter fights, not flees!`);
                await handleNavigationBattleInterrupt(ctx, settings);
              }
            }
          } else {
            const conns = mapStore.getConnections(bot.system);
            const unmapped = conns.find(c => !mapStore.getSystem(c.system_id)?.security_level);
            const target = unmapped ?? conns[0];
            if (target) {
              ctx.log("travel", `No huntable system mapped yet â€” scouting ${target.system_name || target.system_id}...`);
              const scoutArrived = await navigateToSystem(ctx, target.system_id, safetyOpts);
              if (scoutArrived) {
                await resubscribeObservationAfterMove(bot);
              }
              if (!scoutArrived) {
                const battleAfterNav = await getBattleStatus(ctx);
                if (battleAfterNav) {
                  ctx.log("combat", `Battle detected after navigation - hunter fights, not flees!`);
                  await handleNavigationBattleInterrupt(ctx, settings);
                }
              }
              await getSystemInfo(ctx);
              await fetchSecurityLevel(ctx, bot.system);
            } else {
              ctx.log("error", "No connected systems found â€” waiting 30s");
              await ctx.sleep(30000);
              continue;
            }
          }
        }
    }

    if (bot.state !== "running") break;

    // â”€â”€ Confirm we're actually in a huntable system â”€â”€
    await fetchSecurityLevel(ctx, bot.system);
    const confirmedSec = mapStore.getSystem(bot.system)?.security_level;
    if (!isHuntableSystem(confirmedSec)) {
      ctx.log("info", `${bot.system} is ${confirmedSec || "unknown"} security â€” no pirates here. Will search again next cycle`);
      await ctx.sleep(3000);
      continue;
    }

    // â”€â”€ Get system layout â”€â”€
    yield "scan_system";
    await fetchSecurityLevel(ctx, bot.system);
    const { pois } = await getSystemInfo(ctx);
    const station = findStation(pois);
    const patrolPois = pois.filter(p => !isStationPoi(p));

    if (patrolPois.length === 0) {
      ctx.log("info", "No non-station POIs to patrol â€” docking to refuel");
      if (station) {
        await bot.exec("travel", { target_poi: station.id });
        await bot.exec("dock");
        bot.docked = true;
        await tryRefuel(ctx, { skipApprovedCheck: true });
        await ensureUndocked(ctx);
      }
      continue;
    }

    ctx.log("info", `Patrolling ${patrolPois.length} POI(s) in ${bot.system}...`);

    await ensureObservationSubscribed();

    // â”€â”€ Patrol loop â€” visit each non-station POI â”€â”€
    let patrolKills = 0;
    let abortPatrol = false;

    for (const poi of patrolPois) {
      if (bot.state !== "running" || abortPatrol) break;

      await bot.refreshShip();
      const midHull = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
      const midFuel = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
      if (midHull <= settings.repairThreshold) {
        ctx.log("system", `Hull at ${midHull}% â€” aborting patrol, heading to station`);
        abortPatrol = true;
        break;
      }
      if (midFuel < settings.refuelThreshold) {
        ctx.log("system", `Fuel at ${midFuel}% â€” aborting patrol, heading to refuel`);
        abortPatrol = true;
        break;
      }

      // CRITICAL: Check for existing battle before traveling to POI
      if (await checkAndHandleExistingBattle(ctx, settings)) {
        abortPatrol = true;
        break;
      }

// Travel to POI
       yield "travel_to_poi";
       ctx.log("travel", `Patrolling ${poi.name}...`);
       const travelResp = await bot.exec("travel", { target_poi: poi.id });
       if (travelResp.error && !travelResp.error.message.includes("already")) {
         ctx.log("error", `Travel to ${poi.name} failed: ${travelResp.error.message}`);
         
         // Check if we're in battle - this might be why travel failed
         const battleStatus = await getBattleStatus(ctx);
         if (battleStatus) {
           ctx.log("combat", `âš ï¸ Battle detected during travel failure (ID: ${battleStatus.battle_id})`);
           ctx.log("combat", `Battle participants: ${battleStatus.participants.map(p => p.username || p.player_id).join(", ")}`);
           
         // Parse nearby entities to find the attacker
         const nearbyResult = await getObservationOrNearby(bot);
         const nearbyData = nearbyResult.result;
         if (nearbyData) {
           bot.trackNearbyPlayers(nearbyData);
           bot.trackWildlife(nearbyData); bot.trackRepeaters(nearbyData);
            const entities = parseNearby(nearbyData);
              const nonStationThreats = entities.filter(e => isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) && !isStationEntity(e));
              const stationThreats = entities.filter(e => isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) && isStationEntity(e));
              const threats = [...nonStationThreats, ...stationThreats];
              
              if (threats.length > 0) {
               ctx.log("combat", `ðŸš¨ Threat(s) detected: ${threats.map(t => t.name).join(", ")}`);
               // Engage the threats
                for (const threat of threats) {
                  const won = await hunterEngage(ctx, threat, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
                  if (await shouldAbortPatrolAfterEngage(ctx, won, threat.name)) {
                    abortPatrol = true;
                    break;
                  }
                }
               if (abortPatrol) break;
             }
           }
           // top up after engaging threats that interrupted travel
           const tsettings = getHunterSettings(bot.username);
           await topUpShields(ctx, (tsettings.shieldRechargePct ?? 80) / 100);
           await useRepairKits(ctx);
         }
         continue;
       }
       bot.poi = poi.id;
// Clear observation state to clear stale data from previous location
        bot.clearObservationState();
        // observationCache.delete(bot); // removed

        // Brief pause to ensure travel fully processed (especially for jumps between systems)
        await ctx.sleep(1000);

      // Scan for targets
      yield "scan_for_targets";
      await ensureObservationSubscribed();
      const nearbyResult = await getObservationOrNearby(bot);
      const nearbyData = nearbyResult.result;
      const isObservation = nearbyResult.isObservation;

      if (!nearbyData) {
        ctx.log("error", `No observation/nearby data at ${poi.name}`);
        continue;
      }

      if (isObservation) {
        ctx.log("debug", `obs: ${getObservationDebugLine(bot)}`);
      }

      // Track player names and wildlife from observation or nearby scan
      bot.trackNearbyPlayers(nearbyData);
      bot.trackWildlife(nearbyData); bot.trackRepeaters(nearbyData);

      // Check if we got pulled into battle during scanning
      await handleUnexpectedBattle(ctx, settings.maxAttackTier, settings.minPiratesToFlee, settings.fleeThreshold, settings.fleeFromTier, settings.repairThreshold, settings.onlyNPCs, settings.boardingEnabled, settings.boardingShieldThreshold, settings.boardingMarines, settings.shieldRechargePct, settings.cloakOnStart);

      // Immediate reaction to pirate scan notification (NPC only, not player scans)
      if ((nearbyData as any).notifications) {
        const notifs = Array.isArray((nearbyData as any).notifications) ? (nearbyData as any).notifications : [];
        for (const n of notifs) {
          const msg = (n as any)?.data?.message || (n as any)?.message || "";
          if (msg.includes("You were scanned by") && msg.includes("[COMBAT]")) {
            ctx.log("combat", "Pirate scan detected - immediate get_nearby + engage");
            const scanNearby = await bot.exec("get_nearby");
            if (!scanNearby.error) {
              bot.trackNearbyPlayers(scanNearby.result);
              bot.trackWildlife(scanNearby.result); bot.trackRepeaters(scanNearby.result);
              const scanEntities = parseNearby(scanNearby.result);
                const scanTargets = sortTargetsByPriority([...scanEntities.filter(e => isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) && !isStationEntity(e)), ...findWarTargetsInNearby(scanNearby.result, settings.targetPlayer), ...pickCreatureTargets(scanEntities, bot, settings.huntCreatures, settings.maxCreaturesPerScan, settings.coordinationMode)]);
              for (const t of scanTargets) {
                await hunterEngage(ctx, t, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
              }
              // top up shields after immediate scan-target engagements (no per-target post-battle block)
              const ssettings = getHunterSettings(bot.username);
              await topUpShields(ctx, (ssettings.shieldRechargePct ?? 80) / 100);
              await useRepairKits(ctx);
            }
            break;
          }
        }
      }

       const entities = parseNearby(nearbyData);
       ctx.log("info", `entities: ${entities}`);
       const war_targets = findWarTargetsInNearby(nearbyData, settings.targetPlayer);
       const pirate_targets = entities.filter(e => isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) && !isEmpireNpcTarget(e, nearbyData));
       const creature_targets = pickCreatureTargets(entities, bot, settings.huntCreatures, settings.maxCreaturesPerScan, settings.coordinationMode).filter(t => !isEmpireNpcTarget(t, nearbyData));

      let allTargets = war_targets.length > 0 ? war_targets : [...pirate_targets, ...creature_targets];
      allTargets = pickUnclaimedBoardingTarget(allTargets, bot.username);

      if (allTargets.length === 0) {
        ctx.log("combat", `No targets at ${poi.name}`);
        if (!settings.disableWreckSalvaging) await scavengeWrecks(ctx);
        continue;
      }

      const allTargets2 = allTargets;
      ctx.log("combat", `Found ${pirate_targets.length} pirate(s), ${creature_targets.length} creature(s) at ${poi.name}`);

      const targetsToEngage = sortTargetsByPriority(allTargets2);

      if (targetsToEngage.length === 0) {
        ctx.log("combat", `No targets at ${poi.name}`);
        if (!settings.disableWreckSalvaging) await scavengeWrecks(ctx);
        continue;
      }

      // Engage each target
      for (const target of targetsToEngage) {
        if (bot.state !== "running") break;

        await bot.refreshShip();
        const preHull = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
        if (preHull <= settings.repairThreshold) {
          ctx.log("system", `Hull at ${preHull}% â€” too low for another fight`);
          abortPatrol = true;
          break;
        }

        await useRepairKits(ctx); // use cargo kits if hull deficit >100 before engaging

        // CRITICAL: Check if we're already in battle before engaging
        // A pirate might have attacked us while we were doing other actions
        const existingBattle = await getBattleStatus(ctx);
        if (existingBattle) {
          ctx.log("combat", `âš ï¸ Already in battle (ID: ${existingBattle.battle_id}) before engaging ${target.name}`);
          ctx.log("combat", `Battle participants: ${existingBattle.participants.map(p => p.username || p.player_id).join(", ")}`);
          
          // Check if this battle is with our intended target
          const targetInBattle = existingBattle.participants.find(
            p => p.player_id === target.id || p.username === target.name
          );
          
          if (targetInBattle && !targetInBattle.is_destroyed) {
            ctx.log("combat", `Target ${target.name} is already in battle - joining fight`);
            // Skip engage and let engageTarget handle the existing battle
          } else {
            // We're in battle with someone else - analyze and handle
            ctx.log("combat", `In battle with other entities - analyzing...`);
          }
        }

        // Pre-fight ammo check - use ensureAmmoLoaded since bot.ammo may not reflect module-level ammo
        const hasAmmo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
        if (!hasAmmo && !settings.meatShield) {
          ctx.log("combat", "Out of ammo â€” aborting patrol to resupply");
          abortPatrol = true;
          break;
        }
        if (!hasAmmo) {
          ctx.log("combat", "Meat-shield mode â€” no ammo but entering battle anyway");
        }

        yield "engage";
        const won = await hunterEngage(ctx, target, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);

        if (await shouldAbortPatrolAfterEngage(ctx, won, target.name)) {
          abortPatrol = true;
          break;
        }
        if (won) {
          totalKills++;
          patrolKills++;
          recordCreatureKill(bot, target);
          ctx.log("combat", `Kill #${totalKills} â€” checking for new threats before looting...`);

          // CRITICAL: Check for new pirates before looting (safety first!)
          yield "safety_check";
          const safetyCheckResp = await bot.exec("get_nearby");
          if (!safetyCheckResp.error) {
            bot.trackNearbyPlayers(safetyCheckResp.result);
            bot.trackWildlife(safetyCheckResp.result); bot.trackRepeaters(safetyCheckResp.result);
            const nearbyEntities = parseNearby(safetyCheckResp.result);
             const newThreats = nearbyEntities.filter(e => 
               isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) &&
               !isStationEntity(e) &&
               e.id !== target.id &&
               e.name !== target.name
             );

            if (newThreats.length > 0) {
              ctx.log("combat", `ðŸš¨ ${newThreats.length} new pirate(s) detected: ${newThreats.map(t => t.name).join(", ")} â€” engaging instead of looting!`);
              // Fight the new threats first
              for (const newThreat of newThreats) {
                if (bot.state !== "running") break;
                
                const newWon = await hunterEngage(ctx, newThreat, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
                if (await shouldAbortPatrolAfterEngage(ctx, newWon, newThreat.name)) {
                  abortPatrol = true;
                  break;
                }
                if (newWon) {
                  totalKills++;
                  patrolKills++;
                  ctx.log("combat", `Kill #${totalKills} (additional threat)`);
                }
              }
              
              // After fighting new threats, check again before looting
              if (abortPatrol) break;
              ctx.log("combat", "Area clear â€” now looting wrecks...");
            } else {
              ctx.log("combat", "Area clear â€” no new threats detected");
            }
          }

           if (!settings.disableWreckSalvaging) {
             yield "loot";
             await scavengeWrecks(ctx);
           }

          // Post-kill reload
          const hasAmmo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
          if (!hasAmmo) {
            ctx.log("combat", "No ammo after kill â€” aborting patrol to resupply");
            abortPatrol = true;
          }

          await topUpShields(ctx, (settings.shieldRechargePct ?? 80) / 100);
          await useRepairKits(ctx);
          await bot.refreshCargo();
          if (isLowOnFieldConsumables(bot.inventory)) {
            ctx.log("combat", "Low on repair kits or shield charges â€” aborting patrol to resupply");
            abortPatrol = true;
          }
          await bot.refreshShip();
          ctx.log("combat", `Post-fight: hull ${bot.hull}/${bot.maxHull} | ammo ${bot.ammo} | credits ${bot.credits}`);
        }
      }
    }

    // â”€â”€ Post-patrol decision â”€â”€
    yield "post_patrol";
    await bot.refreshCargo();
    await bot.refreshShip();
    const postHull = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    const postFuel = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;

    // Only return home for repairs when hull is actually low
    const needsRepair = postHull <= settings.repairThreshold;

    // Only return home for fuel when we have ZERO fuel cells of any type in cargo
     // Only return home for fuel when fuel is actually low AND we have no fuel cells
     const hasFuelCells = bot.inventory?.some(i =>
       i.itemId.toLowerCase() === 'fuel_cell' ||
       i.itemId.toLowerCase() === 'premium_fuel_cell' ||
       i.itemId.toLowerCase() === 'military_fuel_cell'
     );
     const needsFuel = postFuel < (settings.refuelThreshold ?? 20) && !hasFuelCells;
    if (needsRepair || needsFuel) {
      const reason = needsRepair ? `hull ${postHull}%` : `fuel ${postFuel}%`;
      ctx.log("system", `Patrol sweep done â€” ${patrolKills} kill(s). Returning to safe system (${reason})...`);

      // When needsFuel is true, go directly to home base for full resupply
      if (needsFuel && settings.homeSystem) {
        ctx.log("system", "Returning to home base for full resupply...");
        await navigateToSystem(ctx, settings.homeSystem, safetyOpts);
        const hs = settings.homeStation || "";
        const [hsys, hpoi] = hs.includes("|") ? hs.split("|") : ["", ""];
        if (hsys && hpoi) {
          await bot.exec("travel", { target_poi: hpoi });
          await bot.exec("dock");
          bot.docked = true;
        } else {
          await ensureDocked(ctx);
        }
        await ensureHunterResupply(ctx);

        yield "complete_missions";
        await completeActiveMissions(ctx);

        await bot.refreshLocation();

        yield "check_missions";
        await checkAndAcceptMissions(ctx);

        yield "ensure_insured";
        await ensureInsured(ctx);

        yield "refuel";
        await tryRefuel(ctx, { skipApprovedCheck: true });

        yield "repair";
        await repairShip(ctx);

        yield "reload";
        await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);

        yield "fit_mods";
        const modProfile = getModProfile("hunter");
        if (modProfile.length > 0) await ensureModsFitted(ctx, modProfile);

        yield "check_skills";
        await bot.checkSkills();

        ctx.log("info", `=== Patrol complete. Total kills: ${totalKills} | Credits: ${bot.credits} ===`);
      } else {
        yield "dock";
        const docked = await navigateToSafeStation(ctx, safetyOpts);
        if (!docked) {
          ctx.log("error", "Could not dock anywhere â€” retrying next cycle");
          continue;
        }

        await collectFromStorage(ctx);

        yield "complete_missions";
        await completeActiveMissions(ctx);

        await bot.refreshLocation();

        yield "check_missions";
        await checkAndAcceptMissions(ctx);

        yield "ensure_insured";
        await ensureInsured(ctx);

        yield "refuel";
        await tryRefuel(ctx, { skipApprovedCheck: true });

        yield "repair";
        await repairShip(ctx);

        yield "reload";
        await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);

        yield "fit_mods";
        const modProfile = getModProfile("hunter");
        if (modProfile.length > 0) await ensureModsFitted(ctx, modProfile);

        yield "check_skills";
        await bot.checkSkills();

        ctx.log("info", `=== Patrol complete. Total kills: ${totalKills} | Credits: ${bot.credits} ===`);

        if (settings.singleLoop) {
          ctx.log("system", "Single loop mode â€” returning to faction home base for resupply...");
          const hs = settings.homeStation || "";
          const [hsys, hpoi] = hs.includes("|") ? hs.split("|") : ["", ""];
          if (hsys && hpoi) {
            await navigateToSystem(ctx, hsys, safetyOpts);
            const t = await bot.exec("travel", { target_poi: hpoi });
            if (!t.error) { bot.poi = hpoi; await bot.exec("dock"); bot.docked = true; }
          } else {
            await navigateToSafeStation(ctx, safetyOpts);
          }
          await ensureHunterResupply(ctx);
        }
      }

    } else {
      ctx.log("system", `Patrol sweep done â€” ${patrolKills} kill(s). Hull: ${postHull}% | Fuel: ${postFuel}% â€” continuing hunt...`);

      if (!patrolSystem) {
        const nextSystem = findNextHuntSystem(bot.system);
        if (nextSystem) {
          const sys = mapStore.getSystem(nextSystem);
          ctx.log("travel", `Moving to ${sys?.name || nextSystem} (${sys?.security_level || "unknown"}) to continue hunt...`);
          await navigateToSystem(ctx, nextSystem, safetyOpts);
          await getSystemInfo(ctx);
          await fetchSecurityLevel(ctx, bot.system);
        } else {
          ctx.log("info", "No adjacent huntable system found â€” will search next cycle");
        }
      }
    }
  }
}
// â”€â”€ Roam System Routine (stay in current system) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

async function* roamSystemRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;

  await bot.refreshLocation();
  let totalKills = 0;

  while (bot.state === "running") {
    // â”€â”€ Death recovery â”€â”€
    const settings = getHunterSettings(bot.username);
    const death = await handleDeath(ctx, settings);
    if (death === "stop") return;
    if (death === "wait") continue;

    const safetyOpts = {
      fuelThresholdPct: settings.refuelThreshold,
      hullThresholdPct: settings.repairThreshold,
      autoCloak: settings.autoCloak,
      skipBlacklist: true,
      isCombatBot: true,
    };

    // â”€â”€ Status â”€â”€
    yield "get_status";
    await bot.refreshLocation();
    logStatus(ctx);

    // â”€â”€ Position update for visual display â”€â”€
    yield "get_system";
    await bot.exec("get_system");
    yield "get_poi";
    if (bot.poi) await bot.exec("get_poi", { poi_id: bot.poi });

// â”€â”€ Fuel check â”€â”€
    yield "fuel_check";
    const fueled = await ensureFueledEx(ctx, settings.refuelThreshold, { homeSystem: settings.homeSystem, homeStation: settings.homeStation, skipBlacklist: true, skipFleeCheck: true });
    if (fueled !== "fueled") {
      await handleFuelCheckFailure(ctx, settings, fueled);
      continue;
    }

// â”€â”€ Hull check â€” retreat to a high-security system to repair â”€â”€
     await bot.refreshShip();
     const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
     if (hullPct <= settings.repairThreshold) {
       ctx.log("system", `Hull at ${hullPct}% â€” retreating to high-security system for repairs`);
       yield "emergency_repair";
       const docked = await navigateToSafeStation(ctx, safetyOpts);
       if (docked) {
         await completeActiveMissions(ctx);
         await repairShip(ctx);
         await tryRefuel(ctx, { skipApprovedCheck: true });
         await checkAndAcceptMissions(ctx);
         await ensureInsured(ctx);
         await bot.checkSkills();
         await ensureUndocked(ctx);
         await resubscribeObservationAfterMove(bot);
        }
        continue;
      }

      // â”€â”€ Flee threshold check — emergency return home if hull critical â”€â”€
      if (await checkFleeThresholdAndHandleFleet(ctx, settings)) {
        return; // Exit routine, return_home will be scheduled
      }


      // â”€â”€ Low fuel cells check â”€â”€
    await bot.refreshCargo();
    const fuelCellCount = countFuelCellsInInventory(bot.inventory);
    if (settings.returnHomeOnFuelCellsRemaining > 0 && fuelCellCount <= settings.returnHomeOnFuelCellsRemaining) {
      ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining â€” returning home to deposit and resupply`);
      await returnToHomeAndResupply(ctx, settings);
      continue;
    }

      // â”€â”€ Faction alert check â€” divert if an ally is nearby and under attack â”€â”€
      yield "faction_alert_check";
     const alertTarget = await checkFactionAlerts(ctx, settings.responseRange);
     if (alertTarget && alertTarget === bot.system) {
       ctx.log("combat", `Faction alert! Responding in current system`);
       // Since we're already in the system, proceed to patrol
     } else if (alertTarget) {
       // If alert is in another system, we can't respond since we're in roam_system mode
       ctx.log("info", `Faction alert in ${alertTarget} â€” ignoring (roam_system mode)`);
     }

    // â”€â”€ Confirm we're actually in a huntable system â”€â”€
    await fetchSecurityLevel(ctx, bot.system);
    const confirmedSec = mapStore.getSystem(bot.system)?.security_level;
    if (!isHuntableSystem(confirmedSec)) {
      ctx.log("info", `${bot.system} is ${confirmedSec || "unknown"} security â€” no pirates here. Waiting for pirates to appear...`);
      await ctx.sleep(5000);
      continue;
    }

    // â”€â”€ Get system layout â”€â”€
    yield "scan_system";
    await fetchSecurityLevel(ctx, bot.system);
    const { pois } = await getSystemInfo(ctx);
    const station = findStation(pois);
    const patrolPois = pois.filter(p => !isStationPoi(p));

    if (patrolPois.length === 0) {
      ctx.log("info", "No non-station POIs to patrol â€” docking to refuel");
      if (station) {
        await bot.exec("travel", { target_poi: station.id });
        await bot.exec("dock");
        bot.docked = true;
        await tryRefuel(ctx, { skipApprovedCheck: true });
        await ensureUndocked(ctx);
      }
      continue;
    }

    ctx.log("info", `Patrolling ${patrolPois.length} POI(s) in ${bot.system}...`);

    await ensureObservationSubscribed();

    // â”€â”€ Patrol loop â€” visit each non-station POI â”€â”€
    let patrolKills = 0;
    let abortPatrol = false;

    for (const poi of patrolPois) {
      if (bot.state !== "running" || abortPatrol) break;

      await bot.refreshShip();
      const midHull = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
      const midFuel = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
      if (midHull <= settings.repairThreshold) {
        ctx.log("system", `Hull at ${midHull}% â€” aborting patrol, heading to station`);
        abortPatrol = true;
        break;
      }
      if (midFuel < settings.refuelThreshold) {
        ctx.log("system", `Fuel at ${midFuel}% â€” aborting patrol, heading to refuel`);
        abortPatrol = true;
        break;
      }

      // CRITICAL: Check for existing battle before traveling to POI
      if (await checkAndHandleExistingBattle(ctx, settings)) {
        abortPatrol = true;
        break;
      }

// Travel to POI
       yield "travel_to_poi";
       ctx.log("travel", `Patrolling ${poi.name}...`);
       const travelResp = await bot.exec("travel", { target_poi: poi.id });
       if (travelResp.error && !travelResp.error.message.includes("already")) {
         ctx.log("error", `Travel to ${poi.name} failed: ${travelResp.error.message}`);
         continue;
       }
       bot.poi = poi.id;
// Clear observation state to clear stale data from previous location
        bot.clearObservationState();
//        observationCache.delete(bot); // removed

// Brief pause to ensure travel fully processed
        await ctx.sleep(1000);

      // Scan for targets
      yield "scan_for_targets";
      await ensureObservationSubscribed();
      const obsResult = await getObservationOrNearby(bot);
      const nearbyData = obsResult.result;
      const isObservation = obsResult.isObservation;

      if (!nearbyData) {
        ctx.log("error", `No observation/nearby data at ${poi.name}`);
        continue;
      }

      if (isObservation) {
        ctx.log("debug", `obs: ${getObservationDebugLine(bot)}`);
      }

      // Track player names and wildlife from observation or nearby scan
      bot.trackNearbyPlayers(nearbyData);
      bot.trackWildlife(nearbyData); bot.trackRepeaters(nearbyData);

      // Check if we got pulled into battle during scanning
      await handleUnexpectedBattle(ctx, settings.maxAttackTier, settings.minPiratesToFlee, settings.fleeThreshold, settings.fleeFromTier, settings.repairThreshold, settings.onlyNPCs, settings.boardingEnabled, settings.boardingShieldThreshold, settings.boardingMarines, settings.shieldRechargePct, settings.cloakOnStart);

      // Immediate reaction to pirate scan notification (NPC only, not player scans)
      if ((nearbyData as any).notifications) {
        const notifs = Array.isArray((nearbyData as any).notifications) ? (nearbyData as any).notifications : [];
        for (const n of notifs) {
          const msg = (n as any)?.data?.message || (n as any)?.message || "";
          if (msg.includes("You were scanned by") && msg.includes("[COMBAT]")) {
            ctx.log("combat", "Pirate scan detected - immediate get_nearby + engage");
            const scanNearby = await bot.exec("get_nearby");
            if (!scanNearby.error) {
              bot.trackNearbyPlayers(scanNearby.result);
              bot.trackWildlife(scanNearby.result); bot.trackRepeaters(scanNearby.result);
              const scanEntities = parseNearby(scanNearby.result);
                const scanTargets = sortTargetsByPriority([...scanEntities.filter(e => isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) && !isStationEntity(e)), ...findWarTargetsInNearby(scanNearby.result, settings.targetPlayer), ...pickCreatureTargets(scanEntities, bot, settings.huntCreatures, settings.maxCreaturesPerScan, settings.coordinationMode)]);
              for (const t of scanTargets) {
                await hunterEngage(ctx, t, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
              }
              // top up shields after immediate scan-target engagements (no per-target post-battle block)
              const ssettings = getHunterSettings(bot.username);
              await topUpShields(ctx, (ssettings.shieldRechargePct ?? 80) / 100);
              await useRepairKits(ctx);
            }
            break;
          }
        }
      }

       const entities = parseNearby(nearbyData);
       ctx.log("info", `entities: ${entities}`);
       const war_targets = findWarTargetsInNearby(nearbyData, settings.targetPlayer);
       const pirate_targets = entities.filter(e => isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) && !isEmpireNpcTarget(e, nearbyData));
       const creature_targets = pickCreatureTargets(entities, bot, settings.huntCreatures, settings.maxCreaturesPerScan, settings.coordinationMode).filter(t => !isEmpireNpcTarget(t, nearbyData));

      let allTargets = war_targets.length > 0 ? war_targets : [...pirate_targets, ...creature_targets];
      allTargets = pickUnclaimedBoardingTarget(allTargets, bot.username);

      if (allTargets.length === 0) {
        ctx.log("combat", `No targets at ${poi.name}`);
        if (!settings.disableWreckSalvaging) await scavengeWrecks(ctx);
        continue;
      }

      const allTargets2 = allTargets;
      ctx.log("combat", `Found ${pirate_targets.length} pirate(s), ${creature_targets.length} creature(s) at ${poi.name}`);

      const targetsToEngage = sortTargetsByPriority(allTargets2);

      if (targetsToEngage.length === 0) {
        ctx.log("combat", `No targets at ${poi.name}`);
        if (!settings.disableWreckSalvaging) await scavengeWrecks(ctx);
        continue;
      }

      // Engage each target
      for (const target of targetsToEngage) {
        if (bot.state !== "running") break;

        await bot.refreshShip();
        const preHull = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
        if (preHull <= settings.repairThreshold) {
          ctx.log("system", `Hull at ${preHull}% â€” too low for another fight`);
          abortPatrol = true;
          break;
        }

        await useRepairKits(ctx); // use cargo kits if hull deficit >100 before engaging

        // Pre-fight ammo check
        const hasAmmo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
        if (!hasAmmo && !settings.meatShield) {
          ctx.log("combat", "Out of ammo â€” aborting patrol to resupply");
          abortPatrol = true;
          break;
        }
        if (!hasAmmo) {
          ctx.log("combat", "Meat-shield mode â€” no ammo but entering battle anyway");
        }

        yield "engage";
        const won = await hunterEngage(ctx, target, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);

        if (await shouldAbortPatrolAfterEngage(ctx, won, target.name)) {
          abortPatrol = true;
          break;
        }
        if (won) {
          totalKills++;
          patrolKills++;
          recordCreatureKill(bot, target);
          ctx.log("combat", `Kill #${totalKills} â€” checking for new threats before looting...`);

          // Safety check for new threats
          yield "safety_check";
          const safetyCheckResp = await bot.exec("get_nearby");
          if (!safetyCheckResp.error) {
            bot.trackNearbyPlayers(safetyCheckResp.result);
            bot.trackWildlife(safetyCheckResp.result); bot.trackRepeaters(safetyCheckResp.result);
            const nearbyEntities = parseNearby(safetyCheckResp.result);
            const newThreats = nearbyEntities.filter(e =>
              isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) &&
              !isStationEntity(e) &&
              e.id !== target.id &&
              e.name !== target.name
            );

            if (newThreats.length > 0) {
              ctx.log("combat", `ðŸš¨ ${newThreats.length} new pirate(s) detected: ${newThreats.map(t => t.name).join(", ")} â€” engaging instead of looting!`);
              for (const newThreat of newThreats) {
                if (bot.state !== "running") break;

                const newWon = await hunterEngage(ctx, newThreat, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
                if (await shouldAbortPatrolAfterEngage(ctx, newWon, newThreat.name)) {
                  abortPatrol = true;
                  break;
                }
                if (newWon) {
                  totalKills++;
                  patrolKills++;
                  ctx.log("combat", `Kill #${totalKills} (additional threat)`);
                }
              }

              if (abortPatrol) break;
              ctx.log("combat", "Area clear â€” now looting wrecks...");
            } else {
              ctx.log("combat", "Area clear â€” no new threats detected");
            }
          }

          if (!settings.disableWreckSalvaging) {
            yield "loot";
            await scavengeWrecks(ctx);
          }

          // Post-kill reload
          const hasAmmo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
          if (!hasAmmo) {
            ctx.log("combat", "No ammo after kill â€” aborting patrol to resupply");
            abortPatrol = true;
          }

          await topUpShields(ctx, (settings.shieldRechargePct ?? 80) / 100);
          await useRepairKits(ctx);
          await bot.refreshCargo();
          if (isLowOnFieldConsumables(bot.inventory)) {
            ctx.log("combat", "Low on repair kits or shield charges â€” aborting patrol to resupply");
            abortPatrol = true;
          }
          await bot.refreshShip();
          ctx.log("combat", `Post-fight: hull ${bot.hull}/${bot.maxHull} | ammo ${bot.ammo} | credits ${bot.credits}`);
        }
      }
    }

    // â”€â”€ Post-patrol decision â”€â”€
    yield "post_patrol";
    await bot.refreshCargo();
    await bot.refreshShip();
    const postHull = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    const postFuel = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;

    // Only return home for repairs when hull is actually low
    const needsRepair = postHull <= settings.repairThreshold;

    // Only return home for fuel when we have ZERO fuel cells of any type in cargo
     // Only return home for fuel when fuel is actually low AND we have no fuel cells
     const hasFuelCells = bot.inventory?.some(i =>
       i.itemId.toLowerCase() === 'fuel_cell' ||
       i.itemId.toLowerCase() === 'premium_fuel_cell' ||
       i.itemId.toLowerCase() === 'military_fuel_cell'
     );
     const needsFuel = postFuel < (settings.refuelThreshold ?? 20) && !hasFuelCells;
    if (needsRepair || needsFuel) {
      const reason = needsRepair ? `hull ${postHull}%` : `fuel ${postFuel}%`;
      ctx.log("system", `Patrol sweep done â€” ${patrolKills} kill(s). Returning to safe system (${reason})...`);

      // When needsFuel is true, go directly to home base for full resupply
      if (needsFuel && settings.homeSystem) {
        ctx.log("system", "Returning to home base for full resupply...");
        await navigateToSystem(ctx, settings.homeSystem, safetyOpts);
        const hs = settings.homeStation || "";
        const [hsys, hpoi] = hs.includes("|") ? hs.split("|") : ["", ""];
        if (hsys && hpoi) {
          await bot.exec("travel", { target_poi: hpoi });
          await bot.exec("dock");
          bot.docked = true;
        } else {
          await ensureDocked(ctx);
        }
        await ensureHunterResupply(ctx);

        yield "complete_missions";
        await completeActiveMissions(ctx);

        await bot.refreshLocation();

        yield "check_missions";
        await checkAndAcceptMissions(ctx);

        yield "ensure_insured";
        await ensureInsured(ctx);

        yield "refuel";
        await tryRefuel(ctx, { skipApprovedCheck: true });

        yield "repair";
        await repairShip(ctx);

        yield "reload";
        await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);

        yield "fit_mods";
        const modProfile = getModProfile("hunter");
        if (modProfile.length > 0) await ensureModsFitted(ctx, modProfile);

        yield "check_skills";
        await bot.checkSkills();

        ctx.log("info", `=== Patrol complete. Total kills: ${totalKills} | Credits: ${bot.credits} ===`);
      } else {
        yield "dock";
        const docked = await navigateToSafeStation(ctx, safetyOpts);
        if (!docked) {
          ctx.log("error", "Could not dock anywhere â€” retrying next cycle");
          continue;
        }

        await collectFromStorage(ctx);

        yield "complete_missions";
        await completeActiveMissions(ctx);

        await bot.refreshLocation();

        yield "check_missions";
        await checkAndAcceptMissions(ctx);

        yield "ensure_insured";
        await ensureInsured(ctx);

        yield "refuel";
        await tryRefuel(ctx, { skipApprovedCheck: true });

        yield "repair";
        await repairShip(ctx);

        yield "reload";
        await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);

        yield "fit_mods";
        const modProfile = getModProfile("hunter");
        if (modProfile.length > 0) await ensureModsFitted(ctx, modProfile);

        yield "check_skills";
        await bot.checkSkills();

        ctx.log("info", `=== Patrol complete. Total kills: ${totalKills} | Credits: ${bot.credits} ===`);
      }

    } else {
      ctx.log("system", `Patrol sweep done â€” ${patrolKills} kill(s). Hull: ${postHull}% | Fuel: ${postFuel}% â€” continuing hunt in system...`);
      // In roam_system mode, we just continue the loop without moving to another system
    }
  }
}
// â”€â”€ Stationary Routine (stay in one POI) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

async function* stationaryRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;

  await bot.refreshLocation();
  let totalKills = 0;

  // Store the original position to stay in
  const originalSystem = bot.system;
  const originalPoi = bot.poi;

  if (!originalPoi) {
    ctx.log("error", "No current POI set â€” cannot operate in stationary mode");
    return;
  }

  ctx.log("info", `Stationary mode: staying in ${originalPoi} (${originalSystem})`);

  while (bot.state === "running") {
    // â”€â”€ Death recovery â”€â”€
    const settings = getHunterSettings(bot.username);
    const death = await handleDeath(ctx, settings);
    if (death === "stop") return;
    if (death === "wait") continue;

    const safetyOpts = {
      fuelThresholdPct: settings.refuelThreshold,
      hullThresholdPct: settings.repairThreshold,
      autoCloak: settings.autoCloak,
      skipBlacklist: true,
      isCombatBot: true,
      allowWormholes: true,
      preferServerRoute: true,
    };

    // â”€â”€ Status â”€â”€
    yield "get_status";
    await bot.refreshLocation();
    logStatus(ctx);

    // â”€â”€ Position update for visual display â”€â”€
    yield "get_system";
    await bot.exec("get_system");
    yield "get_poi";
    if (bot.poi) await bot.exec("get_poi", { poi_id: bot.poi });

    // â”€â”€ Battle check â€” defend the station if under attack â”€â”€
    const battleStatus = await getBattleStatus(ctx);
    if (battleStatus && battleStatus.is_participant) {
      ctx.log("combat", `âš ï¸ Station under attack (ID: ${battleStatus.battle_id}) â€” defending as hunter!`);
      await stationProtectionFight(ctx, settings);
      ctx.log("info", "Station defense complete â€” returning to protection post.");
      if (bot.system !== originalSystem) {
        ctx.log("travel", `Returning to stationary system ${originalSystem}...`);
        const arrived = await navigateToSystem(ctx, originalSystem, safetyOpts);
        if (!arrived) {
          ctx.log("error", `Could not return to ${originalSystem} â€” staying in ${bot.system}`);
        }
      }
      if (bot.poi !== originalPoi) {
        ctx.log("travel", `Returning to stationary POI ${originalPoi}...`);
        const travelResp = await bot.exec("travel", { target_poi: originalPoi });
        if (travelResp.error && !travelResp.error.message.includes("already")) {
          ctx.log("error", `Failed to return to POI ${originalPoi}: ${travelResp.error.message}`);
        } else {
          bot.poi = originalPoi;
        }
      }
      await dockAtStation(ctx);
      continue;
    }

    // â”€â”€ Fuel check â”€â”€
    yield "fuel_check";
    const fueled = await ensureFueledEx(ctx, settings.refuelThreshold, { homeSystem: settings.homeSystem, homeStation: settings.homeStation, skipBlacklist: true, skipFleeCheck: true });
    if (fueled !== "fueled") {
      await handleFuelCheckFailure(ctx, settings, fueled);
      continue;
    }

    // â”€â”€ Can we make it home with remaining fuel? â”€â”€
    const fuelCellCount = countFuelCellsInInventory(bot.inventory);
    if (settings.returnHomeOnFuelCellsRemaining > 0 && fuelCellCount <= settings.returnHomeOnFuelCellsRemaining) {
      const canMakeItHome = await canReachHomeWithFuel(ctx, settings);
      if (canMakeItHome) {
        ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining but can reach home — returning to resupply`);
        await returnToHomeAndResupply(ctx, settings);
        continue;
      }
      ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining and cannot reach home — proceeding anyway`);
    }

    // â”€â”€ Hull check â€” retreat to a high-security system to repair â”€â”€
     await bot.refreshShip();
     const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
     if (hullPct <= settings.repairThreshold) {
       ctx.log("system", `Hull at ${hullPct}% â€” retreating to high-security system for repairs`);
       yield "emergency_repair";
       const docked = await navigateToSafeStation(ctx, safetyOpts);
       if (docked) {
         await completeActiveMissions(ctx);
         await repairShip(ctx);
         await tryRefuel(ctx, { skipApprovedCheck: true });
         await checkAndAcceptMissions(ctx);
         await ensureInsured(ctx);
         await bot.checkSkills();
         await ensureUndocked(ctx);
         // Return to stationary position
         if (bot.system !== originalSystem) {
           ctx.log("travel", `Returning to stationary system ${originalSystem}...`);
           const arrived = await navigateToSystem(ctx, originalSystem, safetyOpts);
           if (!arrived) {
             ctx.log("error", `Could not return to ${originalSystem} â€” staying in ${bot.system}`);
           }
         }
         if (bot.poi !== originalPoi) {
           ctx.log("travel", `Returning to stationary POI ${originalPoi}...`);
           const travelResp = await bot.exec("travel", { target_poi: originalPoi });
           if (travelResp.error && !travelResp.error.message.includes("already")) {
             ctx.log("error", `Failed to return to POI ${originalPoi}: ${travelResp.error.message}`);
           } else {
             bot.poi = originalPoi;
           }
         }
       }
        continue;
      }

      // â”€â”€ Flee threshold check — emergency return home if hull critical â”€â”€
      if (await checkFleeThresholdAndHandleFleet(ctx, settings)) {
        return; // Exit routine, return_home will be scheduled
      }

      // â”€â”€ Faction alert check â€” only respond if in current system â”€â”€
     yield "faction_alert_check";
     const alertTarget = await checkFactionAlerts(ctx, settings.responseRange);
     if (alertTarget && alertTarget !== bot.system) {
       ctx.log("info", `Faction alert in ${alertTarget} â€” ignoring (stationary mode)`);
     }

     // â”€â”€ Wait and scan for targets â”€â”€
     ctx.log("info", `Waiting for targets at ${originalPoi}...`);
     yield "scan_for_targets";
    await ensureObservationSubscribed();
    const obsResult = await getObservationOrNearby(bot);
    const nearbyData = obsResult.result;
    const isObservation = obsResult.isObservation;

    if (!nearbyData) {
      ctx.log("error", `No observation/nearby data at ${originalPoi}`);
      await ctx.sleep(5000);
      continue;
    }

    if (isObservation) {
      ctx.log("debug", `obs: ${getObservationDebugLine(bot)}`);
    }

    // Track player names and wildlife from observation or nearby scan
    bot.trackNearbyPlayers(nearbyData);
    bot.trackWildlife(nearbyData); bot.trackRepeaters(nearbyData);

    // Check if we got pulled into battle during scanning
    await handleUnexpectedBattle(ctx, settings.maxAttackTier, settings.minPiratesToFlee, settings.fleeThreshold, settings.fleeFromTier, settings.repairThreshold, settings.onlyNPCs, settings.boardingEnabled, settings.boardingShieldThreshold, settings.boardingMarines, settings.shieldRechargePct, settings.cloakOnStart);

      // Immediate reaction to pirate scan notification (NPC only, not player scans)
      if ((nearbyData as any).notifications) {
        const notifs = Array.isArray((nearbyData as any).notifications) ? (nearbyData as any).notifications : [];
        for (const n of notifs) {
          const msg = (n as any)?.data?.message || (n as any)?.message || "";
          if (msg.includes("You were scanned by") && msg.includes("[COMBAT]")) {
            ctx.log("combat", "Pirate scan detected - immediate get_nearby + engage");
            const scanNearby = await bot.exec("get_nearby");
            if (!scanNearby.error) {
              bot.trackNearbyPlayers(scanNearby.result);
              bot.trackWildlife(scanNearby.result); bot.trackRepeaters(scanNearby.result);
              const scanEntities = parseNearby(scanNearby.result);
                const scanTargets = sortTargetsByPriority([...scanEntities.filter(e => isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) && !isStationEntity(e)), ...findWarTargetsInNearby(scanNearby.result, settings.targetPlayer), ...pickCreatureTargets(scanEntities, bot, settings.huntCreatures, settings.maxCreaturesPerScan, settings.coordinationMode)]);
              for (const t of scanTargets) {
                await hunterEngage(ctx, t, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
              }
              // top up shields after immediate scan-target engagements (no per-target post-battle block)
              const ssettings = getHunterSettings(bot.username);
              await topUpShields(ctx, (ssettings.shieldRechargePct ?? 80) / 100);
              await useRepairKits(ctx);
            }
            break;
          }
        }
      }

      const entities = parseNearby(nearbyData);
      const war_targets = findWarTargetsInNearby(nearbyData, settings.targetPlayer);
       const pirate_targets = entities.filter(e => isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) && !isEmpireNpcTarget(e, nearbyData));
       const creature_targets = pickCreatureTargets(entities, bot, settings.huntCreatures, settings.maxCreaturesPerScan, settings.coordinationMode).filter(t => !isEmpireNpcTarget(t, nearbyData));
      let targets = war_targets.length > 0 ? war_targets : [...pirate_targets, ...creature_targets];
      targets = pickUnclaimedBoardingTarget(targets, bot.username);

      if (targets.length === 0) {
        ctx.log("combat", `No targets at ${originalPoi}`);
        if (!settings.disableWreckSalvaging) await scavengeWrecks(ctx);
        await ctx.sleep(5000); // Wait 30 seconds before next scan
        continue;
      }

      ctx.log("combat", `Found ${pirate_targets.length} pirate(s), ${creature_targets.length} creature(s) at ${originalPoi}`);

      const targetsToEngage = sortTargetsByPriority(targets);

      if (targetsToEngage.length === 0) {
        ctx.log("combat", `No targets at ${originalPoi}`);
        if (!settings.disableWreckSalvaging) await scavengeWrecks(ctx);
        continue;
      }

// Engage each target
      for (const target of targetsToEngage) {
        if (bot.state !== "running") break;

        await bot.refreshShip();
        const preHull = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
      if (preHull <= settings.repairThreshold) {
        ctx.log("system", `Hull at ${preHull}% â€” too low for another fight`);
        break;
      }

      await useRepairKits(ctx); // use cargo kits if hull deficit >100 before engaging

      // Pre-fight ammo check
      const hasAmmo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
      if (!hasAmmo && !settings.meatShield) {
        ctx.log("combat", "Out of ammo â€” aborting to resupply");
        break;
        }

        yield "engage";
        const won = await hunterEngage(ctx, target, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);

        if (won) {
          totalKills++;
          ctx.log("combat", `Kill #${totalKills} â€” looting wreck before next target...`);

          if (!settings.disableWreckSalvaging) {
            yield "loot";
            await scavengeWrecks(ctx);
          }

          // Safety check for new threats
          yield "safety_check";
          const safetyCheckResp = await bot.exec("get_nearby");
          if (!safetyCheckResp.error) {
            bot.trackNearbyPlayers(safetyCheckResp.result);
            await handleUnexpectedBattle(ctx, settings.maxAttackTier, settings.minPiratesToFlee, settings.fleeThreshold, settings.fleeFromTier, settings.repairThreshold, settings.onlyNPCs, settings.boardingEnabled, settings.boardingShieldThreshold, settings.boardingMarines, settings.shieldRechargePct, settings.cloakOnStart);
            const nearbyEntities = parseNearby(safetyCheckResp.result);
            const newThreats = nearbyEntities.filter(e =>
              isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) &&
              !isStationEntity(e) &&
              e.id !== target.id &&
              e.name !== target.name
            );

            if (newThreats.length > 0) {
              ctx.log("combat", `ðŸš¨ ${newThreats.length} new pirate(s) detected: ${newThreats.map(t => t.name).join(", ")} â€” engaging!`);
              for (const newThreat of newThreats) {
                if (bot.state !== "running") break;

                  const newWon = await hunterEngage(ctx, newThreat, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
                  if (newWon) {
                  totalKills++;
                  ctx.log("combat", `Kill #${totalKills} (additional threat)`);
                } else {
                  ctx.log("combat", "Retreated from new threat");
                  break;
                }
              }
              }
          }

          // Post-kill reload
          const hasAmmo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
          if (!hasAmmo && !settings.meatShield) {
            ctx.log("combat", "No ammo after kill â€” aborting to resupply");
            break;
          }

          await topUpShields(ctx, (settings.shieldRechargePct ?? 80) / 100);
          await useRepairKits(ctx);
          await bot.refreshCargo();
          if (isLowOnFieldConsumables(bot.inventory)) {
            ctx.log("combat", "Low on repair kits or shield charges â€” stopping to resupply");
            break;
          }
          await bot.refreshShip();
          ctx.log("combat", `Post-fight: hull ${bot.hull}/${bot.maxHull} | ammo ${bot.ammo} | credits ${bot.credits}`);

      } else {
        ctx.log("combat", `Could not engage ${target.name} (already gone, fighting, or retreated) â€” skipping to next target`);
        await ctx.sleep(800);
        // continue to try remaining targets in this scan instead of aborting the whole list
      }
    }

    // After fighting, wait a bit before next scan
    await ctx.sleep(5000);
  }
}

// â”€â”€ PVP Routine â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// Player-vs-Player hunter. It does NOT patrol or roam: it camps a single system
// POI and never moves (no navigation, no travel, no flee). Every tick it sends an
// `attack` command at a configured target player name (global under
// hunter.targetPlayer, overridable per-bot via <bot>.targetPlayer). If a battle is
// live it keeps fire stance + re-targets the player each tick. Ammo is reloaded and
// field repair kits are used in place, but the ship never leaves its POI.
//
// The target player must be physically present at the same POI for the attack to
// land; if they are not, the attack just fails and is re-issued next tick (this is
// the intended "always attacking" behaviour).

async function* pvpRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;

  await bot.refreshLocation();

  // Camp wherever we already are. We must be at a POI (not docked, in open space)
  // for the attack command to reach a nearby player.
  const originalSystem = bot.system;
  const originalPoi = bot.poi;

  if (bot.docked) {
    ctx.log("error", "PVP mode cannot camp while docked â€” undock first (start the routine undocked at the target POI).");
    return;
  }
  if (!originalPoi) {
    ctx.log("error", "PVP mode requires a current POI (be in a system POI, not a station). Cannot start.");
    return;
  }

  ctx.log("info", `PVP mode: camping ${originalPoi} (${originalSystem}) â€” will attack the configured target player every tick (no movement).`);

  // Tick cadence for re-issuing the attack command.
  const TICK_MS = 10000;

  while (bot.state === "running") {
    const settings = getHunterSettings(bot.username);
    const warTargets = parsePvpTargetPlayers(settings.targetPlayer);
    const targetPlayer = (warTargets.length ? warTargets[0] : (settings.targetPlayer || "")).trim();

    if (!targetPlayer) {
      ctx.log("error", "PVP mode has no target player set (Settings â–¸ Hunter â–¸ PVP Target Player). Standing by...");
      await ctx.sleep(10000);
      continue;
    }

    // â”€â”€ Death recovery â”€â”€
    const death = await handleDeath(ctx, settings);
    if (death === "stop") return;
    if (death === "wait") continue;

    // â”€â”€ Status â”€â”€
    yield "get_status";
    await bot.refreshLocation();
    await bot.refreshShip();
    logStatus(ctx);

    // â”€â”€ Flee threshold check — emergency return home if hull critical â”€â”€
    if (await checkFleeThresholdAndHandleFleet(ctx, settings)) {
      return; // Exit routine, return_home will be scheduled
    }

    // â”€â”€ Low fuel cells check â”€â”€
    await bot.refreshCargo();
    const fuelCellCount = countFuelCellsInInventory(bot.inventory);
    if (settings.returnHomeOnFuelCellsRemaining > 0 && fuelCellCount <= settings.returnHomeOnFuelCellsRemaining) {
      ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining â€” returning home to deposit and resupply`);
      await returnToHomeAndResupply(ctx, settings);
      continue;
    }

    // â”€â”€ Ammo reload (in place, no travel) â”€â”€
    await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);

    // â”€â”€ Find the target player in our POI â”€â”€
    yield "scan_for_targets";
    let targetEntity: NearbyEntity | null = null;
    const nearbyResp = await bot.exec("get_nearby");
    if (!nearbyResp.error && nearbyResp.result) {
      bot.trackNearbyPlayers(nearbyResp.result);
      const entities = parseNearby(nearbyResp.result);
      const needle = targetPlayer.toLowerCase();
      targetEntity = entities.find(
        e =>
          e.name.toLowerCase() === needle ||
          e.id.toLowerCase() === needle,
      ) || null;
    }

    // â”€â”€ Send an attack command every tick, or enter combat loop if already fighting â”€â”€
    const targetId = targetEntity ? targetEntity.id : targetPlayer;
    const fakeTarget = targetEntity ? targetEntity : { id: targetPlayer, name: targetPlayer } as NearbyEntity;

    const existingBattle = await getBattleStatus(ctx);
    if (existingBattle) {
      ctx.log("combat", `âš”ï¸ Already in battle â€” engaging ${targetPlayer}`);
      await fightJoinedBattle(ctx, fakeTarget, settings.fleeThreshold, settings.fleeFromTier, settings.maxAttackTier, settings.repairThreshold, false, settings.shieldRechargePct, settings.onlyNPCs, settings.cloakOnStart, true, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
      continue;
    }

    const atk = await bot.exec("attack", { target_id: targetId });
    if (atk.error) {
      const msg = atk.error.message.toLowerCase();
      if (msg.includes("not found") || msg.includes("invalid") || msg.includes("not in") || msg.includes("no target")) {
        const atk2 = await bot.exec("attack", { target_id: targetPlayer });
        if (atk2.error) {
          ctx.log("combat", `âš”ï¸ ${targetPlayer} not attackable at ${originalPoi} (${atk2.error.message}) â€” re-issuing next tick`);
        } else {
          ctx.log("combat", `âš”ï¸ Attack command sent to ${targetPlayer} (name fallback)`);
        }
      } else if (msg.includes("interrupted by combat") || msg.includes("interrupted by battle")) {
        ctx.log("combat", `âš”ï¸ Attack interrupted by combat â€” entering battle immediately`);
        const battleStatus = await getBattleStatus(ctx);
        if (battleStatus) {
          await fightJoinedBattle(ctx, fakeTarget, settings.fleeThreshold, settings.fleeFromTier, settings.maxAttackTier, settings.repairThreshold, false, settings.shieldRechargePct, settings.onlyNPCs, settings.cloakOnStart, true, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
        }
      } else if (msg.includes("action is already pending") || msg.includes("already pending") || msg.includes("already in progress")) {
        const battleStatus = await getBattleStatus(ctx);
        if (battleStatus) {
          ctx.log("combat", `âš”ï¸ Attack blocked by pending action â€” battle is live, entering combat loop`);
          await fightJoinedBattle(ctx, fakeTarget, settings.fleeThreshold, settings.fleeFromTier, settings.maxAttackTier, settings.repairThreshold, false, settings.shieldRechargePct, settings.onlyNPCs, settings.cloakOnStart, true, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
        } else {
          ctx.log("combat", `âš”ï¸ Attack on ${targetPlayer}: ${atk.error.message} â€” re-issuing next tick`);
        }
      } else {
        ctx.log("combat", `âš”ï¸ Attack on ${targetPlayer}: ${atk.error.message}`);
      }
    } else {
      ctx.log("combat", `âš”ï¸ Attack command sent to ${targetPlayer}${targetEntity ? "" : " (not in range â€” re-issued next tick)"}`);
      await ctx.sleep(1000);
      await fightJoinedBattle(ctx, fakeTarget, settings.fleeThreshold, settings.fleeFromTier, settings.maxAttackTier, settings.repairThreshold, false, settings.shieldRechargePct, settings.onlyNPCs, settings.cloakOnStart, true, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
    }

    // â”€â”€ Field repair (in place) â”€â”€
    await useRepairKits(ctx);

    // â”€â”€ Stay put: re-assert our camp position if we somehow drifted POIs â”€â”€
    if (bot.poi && bot.poi !== originalPoi) {
      ctx.log("travel", `PVP: re-asserting camp POI ${originalPoi} (no movement otherwise)`);
      const travelResp = await bot.exec("travel", { target_poi: originalPoi });
      if (!travelResp.error || (travelResp.error.message || "").toLowerCase().includes("already")) {
        bot.poi = originalPoi;
      }
    }

    await ctx.sleep(TICK_MS);
  }
}

// â”€â”€ Station Protection Routine â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// "Visual deterrent" mode: the hunter docks at the station and sits, uncloaked,
// as a show of force. It performs the usual docked housekeeping (cargo check,
// ammo top-off, repair kits, shield charges, fuel, repairs, missions, insurance)
// on a slow cadence. It does NOT roam or scan for prey.
//
// Detection is via the spacemolt-lib battle push events, which Bot already
// tracks in `bot.currentBattle` / `bot.isInBattle()` the instant a battle
// starts/updates anywhere the bot is involved (including a station raid that
// pulls the docked defender in). We do NO polling â€” we just idle and check the
// `isInBattle()` flag, which is updated for free by the library's push
// subscription. The moment it flips we:
//   1. Undock (a docked ship cannot fight) â€” we assume a raid does NOT
//      auto-undock us, so we do it ourselves.
//   2. Join the fight as a regular hunter (full combat loop).
//   3. Once the battle is over, re-dock with the station and resume waiting.
//
// If a raid somehow forced us undocked, we just fight normally and re-dock after.

/**
 * Dock at the CURRENT station POI without traveling. Station protection keeps
 * the bot at one station, so we must NOT call the generic `ensureDocked` (which
 * will travel between a station's multiple POIs and cause a dock/undock
 * flip-flop). Just issue a plain dock where we already are.
 */
async function dockAtStation(ctx: RoutineContext): Promise<boolean> {
  const { bot } = ctx;
  if (bot.docked) return true;
  const resp = await bot.exec("dock");
  if (!resp.error || (resp.error?.message || "").toLowerCase().includes("already")) {
    bot.docked = true;
    return true;
  }
  ctx.log("warn", `Dock at current station failed: ${resp.error?.message}`);
  return false;
}

/**
 * Run a full hunter combat engagement against whatever battle is happening at
 * the station. Mirrors what the other hunter modes do when pulled into a fight:
 * analyze, engage the side, then fight until the battle ends.
 */
async function stationProtectionFight(ctx: RoutineContext, settings: ReturnType<typeof getHunterSettings>): Promise<void> {
  const { bot } = ctx;

  // A docked ship cannot participate in a battle. Undock if still docked
  // (a raid is assumed NOT to auto-undock us, so we do it ourselves).
  if (bot.docked) {
    ctx.log("combat", "Station under attack â€” undocking to defend!");
    const undockResp = await bot.exec("undock");
    if (!undockResp.error) {
      bot.docked = false;
    } else {
      ctx.log("error", `Failed to undock for defense: ${undockResp.error.message}`);
      // If undock fails we can't fight, bail and stay put.
      return;
    }
  }

  ctx.log("combat", `âš ï¸ Station battle detected (ID: ${bot.currentBattle.battleId}) â€” defending as hunter!`);

  const stationBattleStatus = await getBattleStatus(ctx);
  if (stationBattleStatus && await checkAndFleeFromMultiSideBattle(ctx, stationBattleStatus)) {
    return;
  }

  const analysis = await analyzeExistingBattle(ctx, settings.maxAttackTier, settings.minPiratesToFlee);
  if (!analysis.shouldJoin) {
    ctx.log("combat", `Skipping station battle: ${analysis.reason}`);
    return;
  }

  if (analysis.sideId !== undefined) {
    const engageResp = await bot.exec("battle", { action: "engage", side_id: analysis.sideId.toString() });
    if (engageResp.error) {
      const errMsg = engageResp.error.message.toLowerCase();
      if (!errMsg.includes("already in a battle") && !errMsg.includes("already_in_battle")) {
        ctx.log("error", `Failed to join station defense: ${engageResp.error.message}`);
        return;
      }
    }
  }

  const enemy = (bot.currentBattle.participants ?? []).find((p: any) => p.side_id !== analysis.sideId && !p.is_destroyed && !isBrandedCreature(p.username || ""));
  const fakeTarget = enemy ? { id: enemy.player_id || enemy.username || "", name: enemy.username || enemy.player_id || "enemy" } as any : null;
  const fakeTargetIsCreature = fakeTarget ? isCreatureName(fakeTarget.name) : false;
  if (fakeTarget) {
    broadcastHunterAssist(ctx, fakeTarget, fakeTargetIsCreature);
  }
  await fightJoinedBattle(ctx, fakeTarget, settings.fleeThreshold, settings.fleeFromTier, settings.maxAttackTier, settings.repairThreshold, false, settings.shieldRechargePct, settings.onlyNPCs,     settings.cloakOnStart, true);
}

async function* stationProtectionRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;

  await bot.refreshLocation();
  const settings = getHunterSettings(bot.username);

  ctx.log("info", "Station Protection mode: docking at station as a visual deterrent, uncloaked, awaiting attacks (battle push notifications only).");

  // Ensure we're docked at the station (without traveling between POIs).
  await dockAtStation(ctx);

  // Initial docked housekeeping + make sure we are NOT cloaked (visual deterrent).
  if (bot.docked) {
    if (bot.isCloaked) {
      const uncloakResp = await bot.exec("cloak", { enable: false });
      if (!uncloakResp.error) ctx.log("system", "Uncloaked â€” station protection must remain visible");
    }
    await repairShip(ctx);
    await tryRefuel(ctx, { skipApprovedCheck: true });
    await ensureHunterResupply(ctx);
    await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
  }

  // Docked housekeeping only runs on this cadence â€” the rest of the time we idle.
  const MAINTENANCE_INTERVAL_MS = 5 * 60 * 1000;
  let lastMaintenance = 0;

  while (bot.state === "running") {
    // â”€â”€ Death recovery â”€â”€
    const s = getHunterSettings(bot.username);
    const death = await handleDeath(ctx, s);
    if (death === "stop") return;
    if (death === "wait") continue;

    // â”€â”€ Low fuel cells check â”€â”€
    await bot.refreshCargo();
    const fuelCellCount = countFuelCellsInInventory(bot.inventory);
    if (s.returnHomeOnFuelCellsRemaining > 0 && fuelCellCount <= s.returnHomeOnFuelCellsRemaining) {
      ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining â€” returning home to deposit and resupply`);
      await returnToHomeAndResupply(ctx, s);
      continue;
    }

    // â”€â”€ Flee threshold check — emergency return home if hull critical â”€â”€
    if (await checkFleeThresholdAndHandleFleet(ctx, s)) {
      return; // Exit routine, return_home will be scheduled
    }

    // â”€â”€ Instant battle detection via lib push events â”€â”€
    // bot.isInBattle() is set by the library the moment a battle push arrives
    // (battle_started / battle_update / battle_damage). No polling required.
    if (bot.isInBattle()) {
      ctx.log("combat", "Battle push received at station â€” engaging as hunter!");
      await stationProtectionFight(ctx, s);
      // After the fight, return to assigned protection station and resume waiting.
      ctx.log("info", "Station defense complete â€” returning to assigned station to resume protection.");
      const hs = s.homeStation || "";
      const [hsys, hpoi] = hs.includes("|") ? hs.split("|") : ["", ""];
      if (hsys && hpoi && (bot.system !== hsys || bot.poi !== hpoi)) {
        ctx.log("travel", `Returning to protection station ${hpoi} in ${hsys}...`);
        if (bot.system !== hsys) {
          const safetyOpts = {
            fuelThresholdPct: s.refuelThreshold,
            hullThresholdPct: s.repairThreshold,
            autoCloak: false,
            skipBlacklist: true,
            isCombatBot: true,
            joinBattles: true,
            allowWormholes: true,
            preferServerRoute: true,
          };
          await navigateToSystem(ctx, hsys, safetyOpts);
        }
        await bot.exec("travel", { target_poi: hpoi });
        bot.poi = hpoi;
      }
      const redocked = await dockAtStation(ctx);
      if (redocked) {
        if (bot.isCloaked) {
          const uncloakResp = await bot.exec("cloak", { enable: false });
          if (!uncloakResp.error) ctx.log("system", "Uncloaked after defense â€” resuming visible deterrent");
        }
        await repairShip(ctx);
        await tryRefuel(ctx, { skipApprovedCheck: true });
        await ensureHunterResupply(ctx);
        await ensureAmmoLoaded(ctx, s.ammoThreshold, s.maxReloadAttempts, s.ammoReloadAbsoluteThreshold, s.ammoReloadPercentThreshold);
      }
      lastMaintenance = Date.now();
      continue;
    }

    // â”€â”€ Keep the deterrent visible: never cloaked while docked â”€â”€
    if (bot.docked && bot.isCloaked) {
      const uncloakResp = await bot.exec("cloak", { enable: false });
      if (!uncloakResp.error) ctx.log("system", "Re-uncloaked (station protection stays visible)");
    }

    // â”€â”€ Docked housekeeping on a slow timer (not every loop) â”€â”€
    if (bot.docked && Date.now() - lastMaintenance >= MAINTENANCE_INTERVAL_MS) {
      yield "docked_maintenance";
      await bot.refreshLocation();
      await bot.refreshShip();
      logStatus(ctx);
      const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
      const shieldPct = bot.maxShield > 0 ? Math.round((bot.shield / bot.maxShield) * 100) : 100;

      // Field-consumable / ammo top-off (the "usual check cargo" + restock).
      await ensureHunterResupply(ctx);
      await ensureAmmoLoaded(ctx, s.ammoThreshold, s.maxReloadAttempts, s.ammoReloadAbsoluteThreshold, s.ammoReloadPercentThreshold);
      if (shieldPct < (s.shieldRechargePct ?? 80)) {
        await topUpShields(ctx, (s.shieldRechargePct ?? 80) / 100);
      }
      await tryRefuel(ctx, { skipApprovedCheck: true });
      if (hullPct <= s.repairThreshold) {
        await repairShip(ctx);
      }

      // Missions + insurance upkeep while docked.
      await completeActiveMissions(ctx);
      await checkAndAcceptMissions(ctx);
      await ensureInsured(ctx);
      if (bot.isCloaked) {
        const uncloakResp = await bot.exec("cloak", { enable: false });
        if (!uncloakResp.error) ctx.log("system", "Uncloaked during maintenance â€” station protection stays visible");
      }
      lastMaintenance = Date.now();
    } else if (!bot.docked) {
      // We got undocked somehow (e.g. raid yanked us out). Re-dock at the
      // CURRENT station POI â€” do NOT travel between POIs (that causes a
      // dock/undock flip-flop on stations with multiple POIs).
      ctx.log("info", "No longer docked during station protection â€” re-docking at current station.");
      await dockAtStation(ctx);
      if (bot.isCloaked) {
        const uncloakResp = await bot.exec("cloak", { enable: false });
        if (!uncloakResp.error) await bot.refreshLocation();
      }
      // Brief pause so a failed re-dock doesn't spin instantly.
      await ctx.sleep(3000);
    }

    // Idle: do nothing but wait. The library's battle push will flip
    // isInBattle() the instant a fight breaks out â€” no polling needed.
    yield "waiting";
    await ctx.sleep(2000);
  }
}

// â”€â”€ Fleet/Arena Mode Routine â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// "Wingman" sub-routine for a hunter flying in an in-game fleet.
//
// The problem it solves: when the fleet leader opens fire, the server pulls the
// fleet members into the battle but does NOT give them a target. Without an
// explicit order the bot just sits in the battle doing nothing (soaking damage)
// while the leader fights alone.
//
// Fleet mode does NOTHING until it detects it has joined a battle:
//
//   1. Standby   â€” no scanning, no patrolling, no navigation, no dock/undock.
//                  Detection is free: spacemolt-lib push events flip
//                  bot.isInBattle() the instant a battle we are in starts. A slow
//                  get_battle_status poll runs as a fallback in case a push is
//                  missed (benign "not in battle" errors are not logged).
//   2. Wake up   â€” undock if docked (a docked ship cannot fight), uncloak, pick
//                  the enemy (whoever is shooting at us first, then whatever the
//                  fleet leader is shooting at, then the focus-fired target),
//                  attack it, advance to engaged range and fight it out via the
//                  standard hunter combat loop (fightJoinedBattle).
//   3. Stand down â€” loot wrecks, top up shields, use repair kits, reload ammo,
//                  then go straight back to standby. It never travels on its own:
//                  fleet movement stays the leader's job (fleet jump/dock/undock).
//
// Everything else (flee threshold, in-combat repair kits/shield charges, salvage,
// death handling) reuses the normal hunter settings.

/** Battle snapshot shape returned by common.getBattleStatus. */
type FleetBattleSnapshot = NonNullable<Awaited<ReturnType<typeof getBattleStatus>>>;

/** Refresh the dashboard status line this often while standing by. */
const FLEET_STANDBY_STATUS_REFRESH_MS = 60 * 1000;

/** How often standby checks for death (a death can only happen in a battle). */
const FLEET_DEATH_CHECK_MS = 30 * 1000;

/**
 * Battle probe that does NOT depend on push state.
 *
 * `getBattleStatus` short-circuits to null for library-backed bots whenever
 * `isInBattle()` is false, which is exactly the case we must double-check in
 * fleet mode (a missed battle_started push would otherwise leave the bot asleep
 * inside a live fight). So we hit the API directly. A "not in battle" response is
 * a benign, unlogged error (see Bot.libExec), so this is safe to poll.
 */
async function probeFleetBattle(ctx: RoutineContext): Promise<FleetBattleSnapshot | null> {
  const { bot } = ctx;
  const resp = await bot.exec("get_battle_status");
  if (resp.error || !resp.result) return null;

  const result = resp.result as Record<string, unknown>;
  const innerErr = result.error as Record<string, unknown> | undefined;
  if (innerErr && innerErr.code === "not_in_battle") return null;

  const battleId = (result.battle_id as string) || "";
  if (!battleId) return null;

  return {
    battle_id: battleId,
    tick: (result.tick as number) ?? undefined,
    system_id: (result.system_id as string) || undefined,
    sides: (result.sides as FleetBattleSnapshot["sides"]) || [],
    participants: (result.participants as FleetBattleSnapshot["participants"]) || [],
    your_side_id: (result.your_side_id as number) ?? undefined,
    your_zone: result.your_zone as FleetBattleSnapshot["your_zone"],
    your_stance: result.your_stance as FleetBattleSnapshot["your_stance"],
    your_target_id: (result.your_target_id as string) || undefined,
    auto_pilot: (result.auto_pilot as boolean) ?? undefined,
    // Kept as undefined when the server omits it so we can tell "not our battle"
    // (false) apart from "the server didn't say" (absent).
    is_participant: (result.is_participant as boolean | undefined),
  };
}

/** Keep bot.currentBattle in sync with what the API just told us. */
function syncFleetBattleState(bot: Bot, status: FleetBattleSnapshot | null): void {
  if (status) {
    bot.currentBattle.inBattle = true;
    bot.currentBattle.battleId = status.battle_id;
    if (status.participants?.length) {
      bot.currentBattle.participants = status.participants as unknown as Array<Record<string, unknown>>;
    }
    bot.currentBattle.lastUpdate = Date.now();
    return;
  }
  if (bot.currentBattle.inBattle) {
    bot.clearBattleState("fleet mode probe: API reports no active battle");
  }
}

/**
 * True when this battle is actually ours to fight (not just a battle we can see).
 *
 * `pushDetected` is bot.isInBattle() from BEFORE the probe: the lib only pushes
 * battle_started/update/damage for battles we are involved in, so it is a valid
 * last-resort signal when the API response omits the participation fields. The
 * one push that can fire for someone else's fight is battle_alert (a raid on the
 * station we are docked at) â€” and that case is caught by an explicit
 * `is_participant: false` from the API.
 */
function isFleetBattleParticipant(
  status: FleetBattleSnapshot,
  username: string,
  pushDetected: boolean,
): boolean {
  if (status.is_participant === true) return true;
  if (status.is_participant === false) return false;
  if (status.your_side_id !== undefined && status.your_side_id !== null) return true;
  const lower = (username || "").toLowerCase();
  if (lower && (status.participants || []).some(p => (p.username || "").toLowerCase() === lower)) {
    return true;
  }
  return pushDetected;
}

interface FleetRoster {
  /** Lowercased usernames of every fleet member (including us). */
  members: Set<string>;
  leader: string;
  inFleet: boolean;
}

/** Read the in-game fleet roster so we can tell friend from foe in a battle. */
async function getFleetRoster(ctx: RoutineContext): Promise<FleetRoster> {
  const me = (ctx.bot.username || "").toLowerCase();
  const empty: FleetRoster = { members: new Set(me ? [me] : []), leader: "", inFleet: false };
  try {
    const status = await fleetStatus(ctx);
    if (!status || !status.in_fleet) return empty;
    const members = new Set<string>(me ? [me] : []);
    for (const m of status.members || []) {
      const name = (m.username || "").toLowerCase();
      if (name) members.add(name);
    }
    const leader = status.leader || (status.members || []).find(m => m.is_leader)?.username || "";
    return { members, leader, inFleet: true };
  } catch {
    return empty;
  }
}

/** Our own side in this battle (API value first, then roster inference). */
function resolveFleetBattleSide(
  status: FleetBattleSnapshot,
  username: string,
  roster: FleetRoster,
): number | undefined {
  if (status.your_side_id !== undefined && status.your_side_id !== null) return status.your_side_id;

  const lower = (username || "").toLowerCase();
  const mine = (status.participants || []).find(p => (p.username || "").toLowerCase() === lower);
  if (mine) return mine.side_id;

  // Not listed (the server sometimes trims the roster) â€” fall back to whichever
  // side a fleet-mate is on. That is the side the leader is fighting for.
  const mate = (status.participants || []).find(p => roster.members.has((p.username || "").toLowerCase()));
  return mate?.side_id;
}

/**
 * Choose who to shoot in a fleet battle, in priority order:
 *   1. Whoever is currently targeting US (the attacker).
 *   2. Whatever the fleet leader is shooting at (follow the leader's call).
 *   3. The enemy our side is focus-firing (most friendly targets pointed at it).
 *   4. The weakest remaining enemy, to finish it off.
 */
function pickFleetBattleEnemy(
  status: FleetBattleSnapshot,
  ourSideId: number | undefined,
  ourIds: string[],
  roster: FleetRoster,
): { id: string; name: string; reason: string } | null {
  const participants = status.participants || [];

  // Friendly = a fleet-mate, or anyone sharing a side with us or a fleet-mate.
  // Allies who joined the same side (police, faction-mates) must never be shot at.
  const friendlySides = new Set<number>();
  if (ourSideId !== undefined) friendlySides.add(ourSideId);
  for (const p of participants) {
    if (roster.members.has((p.username || "").toLowerCase()) && typeof p.side_id === "number") {
      friendlySides.add(p.side_id);
    }
  }
  const isFriendly = (p: FleetBattleSnapshot["participants"][number]): boolean => {
    if (roster.members.has((p.username || "").toLowerCase())) return true;
    return typeof p.side_id === "number" && friendlySides.has(p.side_id);
  };

  const enemies = participants.filter(p => !p.is_destroyed && (p.player_id || p.username) && !isFriendly(p));
  if (enemies.length === 0) return null;

  const asTarget = (p: FleetBattleSnapshot["participants"][number], reason: string) => ({
    id: p.player_id || p.username || "",
    name: p.username || p.player_id || "enemy",
    reason,
  });
  const matches = (p: FleetBattleSnapshot["participants"][number], id: string | undefined): boolean =>
    !!id && (p.player_id === id || p.username === id);

  // 1. The attacker: an enemy whose target is us.
  const ourIdSet = new Set(ourIds.filter(Boolean));
  if (ourIdSet.size > 0) {
    const onUs = enemies.find(p => p.target_id && ourIdSet.has(p.target_id));
    if (onUs) return asTarget(onUs, "attacking us");
  }

  // With no side information at all we cannot prove who is hostile, so only the
  // "attacking us" case above is safe. Bail out and let fightJoinedBattle
  // re-acquire a hostile from the nearby scan instead of risking friendly fire.
  if (friendlySides.size === 0) return null;

  // 2. The leader's target.
  const leaderLower = (roster.leader || "").toLowerCase();
  const leader = leaderLower
    ? participants.find(p => (p.username || "").toLowerCase() === leaderLower)
    : undefined;
  if (leader?.target_id) {
    const leaderTarget = enemies.find(p => matches(p, leader.target_id));
    if (leaderTarget) return asTarget(leaderTarget, `fleet leader ${leader.username} is on it`);
  }

  // 3. Focus fire with whoever is already shooting.
  const targetCounts = new Map<string, number>();
  for (const p of participants) {
    if (!isFriendly(p) || !p.target_id) continue;
    targetCounts.set(p.target_id, (targetCounts.get(p.target_id) ?? 0) + 1);
  }
  let focused: FleetBattleSnapshot["participants"][number] | null = null;
  let focusedCount = 0;
  for (const e of enemies) {
    const count = Math.max(
      e.player_id ? targetCounts.get(e.player_id) ?? 0 : 0,
      e.username ? targetCounts.get(e.username) ?? 0 : 0,
    );
    if (count > focusedCount) {
      focusedCount = count;
      focused = e;
    }
  }
  if (focused) return asTarget(focused, `focus fire (${focusedCount} ally target${focusedCount === 1 ? "" : "s"})`);

  // 4. Weakest enemy.
  const hullOf = (p: FleetBattleSnapshot["participants"][number]): number =>
    p.hull_pct ?? p.hull_percent ?? 100;
  const weakest = [...enemies].sort((a, b) => hullOf(a) - hullOf(b))[0];
  return asTarget(weakest ?? enemies[0], "weakest hostile on the other side");
}

/**
 * Returns true if every fitted weapon module is a Null Cannon (typical AoE mode
 * layout). Used by the fleet/arena Null Cannon brace-fire cycle.
 */
async function hasOnlyNullCannons(ctx: RoutineContext): Promise<boolean> {
  const weapons = await getWeaponModules(ctx);
  if (weapons.length === 0) return false;
  return weapons.every(w => {
    const name = (w.name || "").toLowerCase();
    const moduleId = (w.moduleId || "").toLowerCase();
    return (
      (name.includes("null") && name.includes("cannon")) ||
      (moduleId.includes("null") && moduleId.includes("cannon"))
    );
  });
}

/**
 * Wake up and fight the battle the fleet dragged us into.
 * Returns true if the battle ended in our favour (or simply ended).
 */
async function fleetModeFight(
  ctx: RoutineContext,
  settings: ReturnType<typeof getHunterSettings>,
  status: FleetBattleSnapshot,
): Promise<boolean> {
  const { bot } = ctx;

  // A docked ship cannot participate in a battle.
  if (bot.docked) {
    if (!settings.fleetUndockToFight) {
      ctx.log("combat", "In a fleet battle while docked, but fleetUndockToFight is disabled â€” holding at the station");
      return false;
    }
    ctx.log("combat", "Fleet battle started while docked â€” undocking to fight!");
    const undockResp = await bot.exec("undock");
    const undockMsg = (undockResp.error?.message || "").toLowerCase();
    if (undockResp.error && !undockMsg.includes("already") && !undockMsg.includes("not docked")) {
      ctx.log("error", `Failed to undock for the fleet battle: ${undockResp.error.message}`);
      return false;
    }
    bot.docked = false;
  }

  // Guns don't fire through a cloak. fightJoinedBattle re-cloaks after the fight
  // when cloakOnStart is enabled.
  if (bot.isCloaked) {
    const uncloakResp = await bot.exec("cloak", { enable: false });
    if (!uncloakResp.error) ctx.log("combat", "Uncloaked to join the fleet's battle");
  }

  const roster = await getFleetRoster(ctx);
  const ourSideId = resolveFleetBattleSide(status, bot.username, roster);
  const ourParticipant = (status.participants || [])
    .find(p => (p.username || "").toLowerCase() === (bot.username || "").toLowerCase());

  const enemy = pickFleetBattleEnemy(status, ourSideId, [ourParticipant?.player_id || "", bot.username], roster);
  if (enemy) {
    ctx.log("combat", `ðŸŽ¯ Fleet target: ${enemy.name} (${enemy.reason})${ourSideId !== undefined ? ` | our side ${ourSideId}` : ""}`);
  } else {
    ctx.log("combat", "No hostile listed in the battle roster â€” fightJoinedBattle will re-acquire the attacker from a nearby scan");
  }

  // Top off the magazines from cargo before shooting. Unlike patrol modes we never
  // abandon the fleet over ammo â€” we are already in the fight.
  const hasAmmo = await ensureAmmoLoaded(
    ctx,
    settings.ammoThreshold,
    settings.maxReloadAttempts,
    settings.ammoReloadAbsoluteThreshold,
    settings.ammoReloadPercentThreshold,
  );
  if (!hasAmmo) {
    ctx.log("combat", "âš ï¸ No ammo loaded for this fleet battle â€” fighting anyway (fleet mode never abandons the fleet mid-battle)");
  }

  const nullCannonOnly = await hasOnlyNullCannons(ctx);
  if (nullCannonOnly) {
    ctx.log("combat", "ðŸ” Null Cannon only detected â€” enabling brace-fire cycle (1 fire / 3 brace per 4-tick recycle)");
  }

  return await fightJoinedBattle(
    ctx,
    enemy ? ({ id: enemy.id, name: enemy.name } as NearbyEntity) : null,
    settings.fleeThreshold,
    settings.fleeFromTier,
    settings.maxAttackTier,
    settings.repairThreshold,
    true,                               // canFlee â€” bail out when hull hits fleeThreshold
    settings.shieldRechargePct ?? 80,   // percentage; fightJoinedBattle divides by 100
    settings.onlyNPCs && !settings.fleetFightPlayers,        // onlyNPCs â€” fleet leader picks targets, but still honour global onlyNPCs unless fleetFightPlayers is enabled
    settings.cloakOnStart,
    false,                              // stayAtEngaged
    settings.ammoThreshold,
    settings.maxReloadAttempts,
    settings.ammoReloadAbsoluteThreshold,
    settings.ammoReloadPercentThreshold,
    nullCannonOnly,                     // nullCannonBraceCycle
    true,                               // fightRemainingStations — stay and destroy the station until it's defeated
  );
}

// ─── Fleet fuel / refuel coordination (non-API bot chat channel) ───
//
// A fleet jumps and docks as ONE unit, but each ship refuels ITSELF. A single
// wingman with a low tank therefore stalls the whole fleet at the next jump —
// the server refuses the jump with "Fleet member <name> has insufficient fuel
// for the jump", which the primary (the routine that actually commands jumps,
// e.g. the boarding hunter) sees only as a generic "jump failed" and then skips
// the system, never realising a wingman is the cause.
//
// To fix that, every fleet member broadcasts its tank fuel + military fuel cell
// (MFC) reserve over the in-memory bot chat channel. The primary uses those
// reports to dock the fleet (a fleet dock docks everyone) and let a low member
// refuel + restock MFCs before it tries to jump again. Docking is a fleet
// command; the refuel itself is per-ship, so each member refuels on its own.

type FleetCoordRole = "primary" | "wingman";

interface FleetFuelReport {
  sender: string;
  role: FleetCoordRole;
  fuelPct: number;
  fuel: number;
  maxFuel: number;
  /** Military fuel cells aboard (the dense 100-fuel cells). */
  mfcCount: number;
  /** Tank fuel those MFCs could deliver. */
  mfcFuel: number;
  docked: boolean;
  system: string;
  poi: string;
  timestamp: number;
}

/** Last fuel report per fleet member (lowercased username), with a short TTL. */
const fleetFuelReports = new Map<string, FleetFuelReport>();
/** How long a fuel report is considered fresh (members report ~every 30s). */
const FLEET_FUEL_REPORT_TTL_MS = 90_000;
/** Usernames (lowercased) that have asked the primary to dock for a refuel. */
const fleetRefuelRequests = new Set<string>();
/** Usernames that should run an immediate refuel on their next tick (refuel intent). */
const fleetRefuelIntentPending = new Set<string>();
/** Bots that have registered a fleet-coordination chat listener. */
const fleetCoordRegistered = new Set<string>();

/** Count of military fuel cells (the dense 100-fuel cells) currently aboard. */
function countMilitaryFuelCells(bot: Bot): number {
  return (bot.inventory || [])
    .filter((i) => (i.itemId || "").toLowerCase() === "military_fuel_cell")
    .reduce((sum, i) => sum + (i.quantity || 0), 0);
}

/** True when a fuel report is recent enough to act on. */
function isFreshFleetReport(r: FleetFuelReport | undefined): r is FleetFuelReport {
  return !!r && Date.now() - r.timestamp <= FLEET_FUEL_REPORT_TTL_MS;
}

/** Fresh fuel reports from OTHER members currently below `minPct`. */
function getLowFuelFleetMembers(minPct: number, self: string): FleetFuelReport[] {
  const me = (self || "").toLowerCase();
  const low: FleetFuelReport[] = [];
  for (const [key, r] of fleetFuelReports) {
    if (key === me) continue;
    if (!isFreshFleetReport(r)) continue;
    if (r.fuelPct < minPct) low.push(r);
  }
  return low;
}

/** Broadcast (and locally record) our own tank fuel + MFC reserve. */
function broadcastFleetFuelReport(ctx: RoutineContext, role: FleetCoordRole): void {
  const { bot } = ctx;
  const mfcCount = countMilitaryFuelCells(bot);
  const report: FleetFuelReport = {
    sender: bot.username,
    role,
    fuelPct: bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100,
    fuel: bot.fuel,
    maxFuel: bot.maxFuel,
    mfcCount,
    mfcFuel: mfcCount * getFuelCellFuelValue("military_fuel_cell"),
    docked: bot.docked,
    system: bot.system || "",
    poi: bot.poi || "",
    timestamp: Date.now(),
  };
  fleetFuelReports.set((bot.username || "").toLowerCase(), report);
  botChatChannel.send({
    sender: bot.username,
    recipients: [],
    channel: "fleet",
    content: `[FLEET FUEL] ${bot.username} (${role}) fuel ${report.fuelPct}% | MFCs ${mfcCount} (${report.mfcFuel} fuel) | ${bot.docked ? "docked" : "undocked"} @ ${bot.system || "?"}`,
    metadata: { type: "fleet_fuel_report", ...report },
  });
}

/** Primary announces it has docked and is refuelling, so wingmen do the same. */
function broadcastFleetRefuelIntent(ctx: RoutineContext): void {
  const { bot } = ctx;
  botChatChannel.send({
    sender: bot.username,
    recipients: [],
    channel: "fleet",
    content: `[FLEET REFUEL] ${bot.username} docked and refuelling — wingmen should dock + refuel + restock MFCs`,
    metadata: { type: "fleet_refuel_intent", system: bot.system || "", poi: bot.poi || "" },
  });
}

/** A wingman asks the primary to dock the fleet so it can refuel. */
function broadcastFleetRefuelRequest(ctx: RoutineContext): void {
  const { bot } = ctx;
  fleetRefuelRequests.add((bot.username || "").toLowerCase());
  botChatChannel.send({
    sender: bot.username,
    recipients: [],
    channel: "fleet",
    content: `[FLEET REFUEL] ${bot.username} low on fuel — requesting the fleet dock to refuel`,
    metadata: { type: "fleet_refuel_request", system: bot.system || "", poi: bot.poi || "" },
  });
}

/** Register the bot's fleet-coordination listener once. */
function ensureFleetCoordListener(username: string): void {
  if (fleetCoordRegistered.has(username)) return;
  fleetCoordRegistered.add(username);
  botChatChannel.onMessage(username, (msg) => {
    if (msg.channel !== "fleet") return;
    if (msg.sender === username) return;
    const meta = (msg.metadata || {}) as Record<string, unknown>;
    if (meta.type === "fleet_fuel_report") {
      const sender = (msg.sender || "").toLowerCase();
      if (!sender) return;
      fleetFuelReports.set(sender, {
        sender: msg.sender,
        role: meta.role === "primary" ? "primary" : "wingman",
        fuelPct: Number(meta.fuelPct) || 0,
        fuel: Number(meta.fuel) || 0,
        maxFuel: Number(meta.maxFuel) || 0,
        mfcCount: Number(meta.mfcCount) || 0,
        mfcFuel: Number(meta.mfcFuel) || 0,
        docked: !!meta.docked,
        system: (meta.system as string) || "",
        poi: (meta.poi as string) || "",
        timestamp: msg.timestamp,
      });
    } else if (meta.type === "fleet_refuel_request") {
      const sender = (msg.sender || "").toLowerCase();
      if (sender) fleetRefuelRequests.add(sender);
    } else if (meta.type === "fleet_refuel_intent") {
      // The primary docked to refuel — run an immediate top-up on our next tick.
      fleetRefuelIntentPending.add(username);
    }
  });
}

/**
 * While docked, top the military fuel cell (MFC) reserve back up from faction
 * storage (free). MFCs are the dense 100-fuel cells a wingman burns to refuel
 * in place without leaving the fleet's POI, so keeping them stocked is what
 * lets a wingman recover without breaking formation.
 */
async function restockMilitaryFuelCells(
  ctx: RoutineContext,
  settings: ReturnType<typeof getHunterSettings>,
): Promise<void> {
  const { bot } = ctx;
  if (!bot.docked || bot.isInBattle()) return;
  const target = settings.fleetMfcTarget ?? 10;
  if (target <= 0) return;
  await bot.refreshCargo();
  const have = countMilitaryFuelCells(bot);
  if (have >= target) return;
  const size = getItemSize("military_fuel_cell");
  const freeSpace = Math.max(0, (bot.cargoMax || 0) - (bot.cargo || 0));
  const qty = Math.min(target - have, Math.floor(freeSpace / size));
  if (qty <= 0) {
    ctx.log("system", `Fleet mode: docked but no cargo space for MFCs (${have}/${target} aboard)`);
    return;
  }
  const wResp = await bot.exec("storage", { action: "withdraw", target: "faction", item_id: "military_fuel_cell", quantity: qty });
  if (!wResp.error) {
    await bot.refreshCargo();
    ctx.log("system", `Fleet mode: restocked ${qty}x military_fuel_cell from faction storage (${have + qty}/${target})`);
  } else {
    ctx.log("system", `Fleet mode: could not restock MFCs (${wResp.error.message}) — relying on what is aboard`);
  }
}

/** How often the primary re-checks the fleet's fuel before travelling. */
const FLEET_PRIMARY_CHECK_MS = 20 * 1000;
/** How long the primary waits for a low wingman to refuel after docking. */
const FLEET_REFUEL_WAIT_MS = 120 * 1000;

/**
 * Primary-side gate run before the fleet attempts a jump. If any wingman's last
 * report is below the refuel threshold (or a wingman explicitly asked), dock the
 * fleet so the low member can refuel + restock MFCs, then wait for the reports
 * to show it is topped up before undocking and continuing. A no-op when not in a
 * fleet, so non-fleet primaries are unaffected.
 */
async function ensureFleetReadyForJump(
  ctx: RoutineContext,
  settings: ReturnType<typeof getHunterSettings>,
): Promise<void> {
  const { bot } = ctx;
  if (bot.isInBattle()) return;
  const roster = await getFleetRoster(ctx);
  if (!roster.inFleet) return;

  await bot.refreshCargo();
  broadcastFleetFuelReport(ctx, "primary");

  // Only consider reports from actual fleet members (a stray wingman report from
  // a non-member must never trigger a fleet dock).
  const low = getLowFuelFleetMembers(settings.fleetRefuelThreshold, bot.username)
    .filter((r) => roster.members.has((r.sender || "").toLowerCase()));
  const lowNames = new Set(low.map((r) => r.sender.toLowerCase()));
  for (const name of fleetRefuelRequests) {
    if (roster.members.has(name)) lowNames.add(name);
  }
  fleetRefuelRequests.clear();
  if (lowNames.size === 0) return;

  ctx.log("system", `Fleet mode: ${[...lowNames].join(", ")} low on fuel — docking the fleet to refuel before the next jump`);
  const docked = await fleetDock(ctx);
  if (!docked.success) {
    ctx.log("error", `Fleet mode: could not command fleet dock (${docked.message})`);
    return;
  }
  broadcastFleetRefuelIntent(ctx);

  // Wait for the low members to report a topped-up tank (or time out).
  const deadline = Date.now() + FLEET_REFUEL_WAIT_MS;
  while (Date.now() < deadline && bot.state === "running") {
    // A combat primary must never sit docked through a battle: break out and let
    // the routine's combat handling take over.
    if (bot.isInBattle()) {
      ctx.log("combat", "Fleet mode: battle started while waiting for a wingman refuel — undocking to fight");
      await fleetUndock(ctx);
      await bot.refreshLocation();
      return;
    }
    await ctx.sleep(5000);
    let allReady = true;
    for (const name of lowNames) {
      const r = fleetFuelReports.get(name);
      if (!isFreshFleetReport(r) || r.fuelPct < settings.fleetRefuelThreshold) { allReady = false; break; }
    }
    if (allReady) break;
  }

  await bot.refreshCargo();
  broadcastFleetFuelReport(ctx, "primary");
  await fleetUndock(ctx);
  await bot.refreshLocation();
}

/** How often a standing-by wingman re-checks its fuel tank. */
const FLEET_FUEL_CHECK_MS = 30 * 1000;

/**
 * Keep a fleet wingman fuelled without breaking formation.
 *
 * Fleet mode normally does nothing while standing by, but a low tank means the
 * whole fleet stalls at the next jump. So — never in combat — we watch the tank
 * and top it up from whatever is already aboard:
 *
 *   1. Docked   -> station fuel / storage / market via tryRefuel.
 *   2. Undocked -> burn cargo fuel cells in place. `refuel` draws from cargo
 *                  while undocked, so this never leaves the fleet's POI.
 *
 * If the tank still cannot reach the threshold with what is aboard we log a
 * warning and keep formation rather than wandering off to a station mid-fleet.
 */
async function fleetModeRefuel(
  ctx: RoutineContext,
  settings: ReturnType<typeof getHunterSettings>,
  announce: boolean = false,
): Promise<void> {
  const { bot } = ctx;
  const threshold = settings.fleetRefuelThreshold;

  await bot.refreshShip();
  let fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;

  // Fuel is not consumed in combat and the fleet needs our guns — top up later.
  if (bot.isInBattle()) {
    if (fuelPct < threshold) {
      ctx.log("combat", `Fleet mode: fuel at ${fuelPct}% but a battle is live — will refuel after the fight`);
    }
    return;
  }

  if (bot.docked) {
    // Docked (the fleet docked): always try to top the MFC reserve back up, then
    // refuel the tank if it is below the threshold.
    await restockMilitaryFuelCells(ctx, settings);
    if (fuelPct < threshold) {
      ctx.log("system", `Fleet mode: docked, fuel at ${fuelPct}% (threshold ${threshold}%) — refuelling`);
      await tryRefuel(ctx, { skipApprovedCheck: true, homeSystem: settings.homeSystem });
      await bot.refreshShip();
      fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
      if (fuelPct < threshold) {
        // Still short and docked: pull cells from faction/station storage or market.
        await acquireFuelCellsAndRefuel(ctx);
        await bot.refreshShip();
        fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
      }
    }
    if (announce) {
      await bot.refreshCargo();
      broadcastFleetFuelReport(ctx, "wingman");
    }
    return;
  }

  // Undocked: only act when the tank is below the threshold.
  if (fuelPct >= threshold) return;

  ctx.log("system", `Fleet mode: fuel at ${fuelPct}% (threshold ${threshold}%) — topping up without leaving the fleet`);

  // Undocked: consume cargo fuel cells in place so we never leave the fleet's POI.
  await bot.refreshCargo();
  const cargoCellFuel = (bot.inventory || [])
    .filter((i) => getFuelCellFuelValue(i.itemId) > 0)
    .reduce((sum, i) => sum + getFuelCellFuelValue(i.itemId) * (i.quantity || 0), 0);
  if (cargoCellFuel <= 0) {
    ctx.log("warn", `Fleet mode: fuel at ${fuelPct}% and no fuel cells in cargo — asking the primary to dock the fleet for a refuel`);
    if (announce) {
      broadcastFleetRefuelRequest(ctx);
      broadcastFleetFuelReport(ctx, "wingman");
    }
    return;
  }
  for (let attempt = 0; attempt < 40 && bot.state === "running"; attempt++) {
    const resp = await bot.exec("refuel");
    if (resp.error) {
      const msg = (resp.error.message || "").toLowerCase();
      if (msg.includes("already full") || msg.includes("tank_full") || msg.includes("max")) break;
      if (msg.includes("no_fuel_cells") || msg.includes("no fuel cells") || msg.includes("no fuel")) break;
      ctx.log("error", `Fleet refuel error: ${resp.error.message}`);
      break;
    }
    await bot.refreshShip();
    fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
    // Stop as soon as we are above the threshold — each refuel burns a whole
    // MFC, so topping to full would waste cells the fleet may need later.
    if (fuelPct >= threshold) break;
  }

  await bot.refreshShip();
  fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
  if (fuelPct >= threshold) {
    ctx.log("system", `Fleet mode: refuelled — fuel now ${fuelPct}%`);
  } else {
    ctx.log("warn", `Fleet mode: fuel still at ${fuelPct}% (threshold ${threshold}%) — no usable fuel source without leaving the fleet`);
    if (announce) broadcastFleetRefuelRequest(ctx);
  }
  if (announce) {
    await bot.refreshCargo();
    broadcastFleetFuelReport(ctx, "wingman");
  }
}

interface FleetStandbyLoopOptions {
  /** Tag prefixed to log lines, e.g. "Fleet mode" or "Repeater hunter (fleet)". */
  logTag: string;
  /** Re-read the fleet roster this often (ms). */
  rosterRefreshMs: number;
  /** When true, exit with "resume_route" if we are no longer a fleet wingman. */
  exitWhenNotWingman: boolean;
  /** Honour the low-fuel-cells return-home check (fleet arena only). */
  returnHomeOnLowFuelCells: boolean;
  /** Extra per-standby-tick work (home-base resupply for the repeater wingman). */
  onStandbyTick?: (settings: ReturnType<typeof getHunterSettings>, roster: FleetRoster) => Promise<void>;
  /** Log the verbose post-battle status line. */
  verbosePostBattleStatus: boolean;
}

/**
 * Shared fleet/arena standby loop: do nothing until a battle we are part of is
 * detected, then wake up and fight, then stand down and top up. Both the
 * fleet-arena hunter and the repeater-hunter fleet wingman run this, differing
 * only via the options (log tag, roster refresh cadence, home-base resupply hook).
 */
async function* fleetStandbyLoop(
  ctx: RoutineContext,
  opts: FleetStandbyLoopOptions,
): AsyncGenerator<string, "stopped" | "resume_route", void> {
  const { bot } = ctx;

  let roster = await getFleetRoster(ctx);
  let battleCount = 0;
  let lastProbe = 0;
  let lastStatusRefresh = Date.now();
  let lastDeathCheck = Date.now();
  let lastFuelCheck = 0;
  let lastRosterRefresh = Date.now();
  let standbyLogged = true;
  let ignoredBattleId = "";
  let consecutiveReengages = 0;

  while (bot.state === "running") {
    const settings = getHunterSettings(bot.username);
    const idleMs = Math.max(1000, (settings.fleetIdlePollSeconds || 2) * 1000);
    const confirmSeconds = settings.fleetBattleConfirmSeconds ?? 10;
    const confirmMs = confirmSeconds > 0 ? Math.max(5000, confirmSeconds * 1000) : 0;

    // Periodically re-read the roster: pick up a fleet formed after we started and,
    // for a repeater wingman, hand control back if we are no longer a wingman.
    if (Date.now() - lastRosterRefresh >= opts.rosterRefreshMs) {
      lastRosterRefresh = Date.now();
      roster = await getFleetRoster(ctx);
      if (opts.exitWhenNotWingman && (!roster.inFleet || isSelfFleetLeader(roster, bot.username))) {
        ctx.log("info", `${opts.logTag}: no longer a fleet wingman (left the fleet or now the leader) - resuming the normal repeater route.`);
        return "resume_route";
      }
    }

    // Death recovery (throttled - a death can only happen in a battle).
    if (Date.now() - lastDeathCheck >= FLEET_DEATH_CHECK_MS) {
      lastDeathCheck = Date.now();
      const death = await handleDeath(ctx, settings);
      if (death === "stop") return "stopped";
      if (death === "wait") continue;
    }

    // (Fleet arena only) return home when out of fuel cells.
    if (opts.returnHomeOnLowFuelCells && !isFleetArenaMode(settings.mode)) {
      await bot.refreshCargo();
      const fuelCellCount = countFuelCellsInInventory(bot.inventory);
      if (settings.returnHomeOnFuelCellsRemaining > 0 && fuelCellCount <= settings.returnHomeOnFuelCellsRemaining) {
        ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining - returning home to deposit and resupply`);
        await returnToHomeAndResupply(ctx, settings);
        continue;
      }
      }

      // â”€â”€ Flee threshold check — emergency return home if hull critical â”€â”€
      if (await checkFleeThresholdAndHandleFleet(ctx, settings)) {
        return "stopped"; // Exit routine, return_home will be scheduled
      }

      // Detect: push flag first (free), slow API probe as missed-push insurance.
    const pushDetected = bot.isInBattle();
    let status: FleetBattleSnapshot | null = null;
    if (pushDetected) {
      status = await probeFleetBattle(ctx);
      lastProbe = Date.now();
      syncFleetBattleState(bot, status);
    } else if (confirmMs > 0 && Date.now() - lastProbe >= confirmMs) {
      lastProbe = Date.now();
      status = await probeFleetBattle(ctx);
      if (status) {
        ctx.log("combat", `${opts.logTag}: battle found by fallback poll (no push event arrived) - waking up`);
        syncFleetBattleState(bot, status);
      }
    }

    // Standby: genuinely do nothing.
    if (!status || !isFleetBattleParticipant(status, bot.username, pushDetected)) {
      if (status && ignoredBattleId !== status.battle_id) {
        ignoredBattleId = status.battle_id;
        ctx.log("combat", `Battle ${status.battle_id} visible but we are not a participant - staying on standby.`);
      }
      if (!standbyLogged) {
        ctx.log("info", `${opts.logTag}: standby - waiting for the fleet's next fight.`);
        standbyLogged = true;
      }
      if (Date.now() - lastStatusRefresh >= FLEET_STANDBY_STATUS_REFRESH_MS) {
        lastStatusRefresh = Date.now();
        yield "get_status";
        await bot.refreshStatus();
        logStatus(ctx);
      }

      // Optional per-tick hook (the repeater wingman auto-resupplies at home here).
      if (opts.onStandbyTick) {
        await opts.onStandbyTick(settings, roster);
      }

      // Keep the wingman fuelled so a low tank never stalls the whole fleet at the
      // next jump. Throttled, skipped while a battle is live, and a no-op when solo.
      const refuelIntent = fleetRefuelIntentPending.delete(bot.username);
      const dueCheck = Date.now() - lastFuelCheck >= FLEET_FUEL_CHECK_MS;
      if (refuelIntent && !dueCheck) await bot.refreshLocation();
      if (dueCheck || (refuelIntent && bot.docked)) {
        lastFuelCheck = Date.now();
        await bot.refreshLocation();
        await fleetModeRefuel(ctx, settings, roster.inFleet);
      }
      yield "waiting";
      await ctx.sleep(idleMs);
      continue;
    }

    // Wake up and fight.
    battleCount++;
    standbyLogged = false;
    ignoredBattleId = "";
    ctx.log("combat", `${opts.logTag} wake-up: joined battle ${status.battle_id} (fleet battle #${battleCount}) - engaging!`);

    yield "engage";
    const won = await fleetModeFight(ctx, settings, status);

    // Stand down. Force a death check next iteration (the only place a wingman dies).
    lastDeathCheck = 0;
    await ctx.sleep(1000);
    const after = await probeFleetBattle(ctx);
    lastProbe = Date.now();
    syncFleetBattleState(bot, after);
    if (after && isFleetBattleParticipant(after, bot.username, bot.isInBattle())) {
      consecutiveReengages++;
      const backoffMs = Math.min(30000, 3000 * consecutiveReengages);
      ctx.log("combat", `Battle ${after.battle_id} still active after the combat loop - re-engaging in ${Math.round(backoffMs / 1000)}s.`);
      await ctx.sleep(backoffMs);
      continue;
    }
    consecutiveReengages = 0;

    if (bot.hull <= 0 || bot.isDead) {
      continue;
    }

    ctx.log("combat", won
      ? `${opts.logTag} battle #${battleCount} over - standing down.`
      : `${opts.logTag} battle #${battleCount} ended (retreated or disengaged) - standing down.`);

    if (!settings.disableWreckSalvaging && !bot.docked) {
      yield "loot";
      await scavengeWrecks(ctx);
    }
    await topUpShields(ctx, (settings.shieldRechargePct ?? 80) / 100);
    await useRepairKits(ctx);
    await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
    await bot.refreshShip();
    if (opts.verbosePostBattleStatus) {
      const postFuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
      ctx.log("info", `${opts.logTag}: back on standby - hull ${bot.hull}/${bot.maxHull} | shields ${bot.shield}/${bot.maxShield} | ammo ${bot.ammo} | fuel ${postFuelPct}%`);
    }
    lastStatusRefresh = Date.now();
    standbyLogged = true;
  }

  return "stopped";
}

async function* fleetArenaModeRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;

  await bot.refreshLocation();

  const roster = await getFleetRoster(ctx);
  if (roster.inFleet) {
    ctx.log("info", `Fleet mode: in fleet (leader ${roster.leader || "unknown"}, ${roster.members.size} member(s)).`);
  } else {
    ctx.log("warn", "Fleet mode: not currently in a fleet - standing by anyway; the bot still reacts to any battle it gets pulled into.");
  }
  ctx.log(
    "info",
    `Fleet mode: standby at ${bot.poi || "(no POI)"} in ${bot.system || "(unknown system)"} - doing nothing until a battle starts, then engaging the fleet's target.`,
  );

  // Join the fleet fuel/refuel coordination channel so the primary knows our tank
  // and MFC reserve, and we learn when it docks to refuel.
  ensureFleetCoordListener(bot.username);
  if (roster.inFleet) {
    await bot.refreshCargo();
    broadcastFleetFuelReport(ctx, "wingman");
  }

  yield* fleetStandbyLoop(ctx, {
    logTag: "Fleet mode",
    rosterRefreshMs: FLEET_STANDBY_STATUS_REFRESH_MS,
    exitWhenNotWingman: false,
    returnHomeOnLowFuelCells: true,
    onStandbyTick: undefined,
    verbosePostBattleStatus: true,
  });
}

// â”€â”€ Patrol Systems Routine (cycle through configured list) â”€â”€â”€â”€â”€â”€â”€â”€

// ─── POI Ambush / Wreck-Looter Routine ───
//
// Waits at a SAFE "stationary" POI (fleet-arena standby) while hourly enemies
// spawn at a separate hazard POI. When the bot is pulled into the battle and the
// kill is done, it travels to the configured loot POI, loots the wreck(s), then
// returns to the safe POI and waits again. Repeats until cargo is full (by %),
// hull is low, or field consumables run out — then it returns home, deposits,
// resupplies, and heads back out.
//
// Per-bot settings (hunter.ambush* / <bot>.ambush*):
//   ambushSystem       — system the safe POI lives in
//   ambushPoi          — safe POI id to wait at
//   ambushLootPoi      — hazard POI id to travel to and loot
//   ambushCargoFullPct — cargo % that triggers a return-home (default 90)
//   ambushProtectScan  — when true, also scan for pirates while on standby and
//                        engage them after `ambushProtectScanTicks` scans
//                        (default 3; set to 0 for instant attack).
//                        Mirrors protect_here behaviour, keeping the loot +
//                        resupply support.

const AMBUSH_SUPPLY_CHECK_MS = 15000;

async function* poiAmbushRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;

  await bot.refreshLocation();
  await ensureHunterCoordListener(bot.username);

  const startSettings = getHunterSettings(bot.username);
  const ambushSystem = startSettings.ambushSystem;
  const safePoi = startSettings.ambushPoi;
  const lootPoi = startSettings.ambushLootPoi;

  if (!ambushSystem || !safePoi) {
    ctx.log("error", "POI Ambush mode: no ambush system / stationary POI configured — set them in the bot's manual control panel or Settings → Hunter");
    return;
  }
  if (!lootPoi) {
    ctx.log("warn", "POI Ambush mode: no loot POI configured — the bot will wait and fight but cannot loot wrecks");
  }

  const safetyOpts = {
    fuelThresholdPct: startSettings.refuelThreshold,
    hullThresholdPct: startSettings.repairThreshold,
    autoCloak: startSettings.autoCloak,
    skipBlacklist: true,
    isCombatBot: true,
    joinBattles: true,
    allowWormholes: true,
    preferServerRoute: true,
  };

  const inAmbushSystem = () => (bot.system || "").toLowerCase() === ambushSystem.toLowerCase();

  // Travel to the safe POI (navigating to the ambush system first if needed).
  const goToSafePoi = async (): Promise<void> => {
    if (bot.state !== "running") return;
    // Authoritative position/docked refresh. A library bot's cached system/poi/
    // docked can be stale after a socket drop, and the game server auto-docks
    // (and relocates) a ship that has been idle for ~30 minutes without commands.
    // Trust get_status over the cache before deciding what to do — otherwise the
    // bot "runs" forever at the wrong place doing nothing.
    await bot.refreshStatus(true);
    if (bot.docked) {
      ctx.log("travel", `POI Ambush: docked at ${bot.poi || "a station"} — undocking to return to the safe POI`);
      await ensureUndocked(ctx);
    }
    if (!inAmbushSystem()) {
      ctx.log("travel", `POI Ambush: returning to ambush system ${ambushSystem}...`);
      // Use relaxed pathfinder limits for the ambush system — it's our "home"
      // for this routine, so we should always be able to reach it even if the
      // crossing exceeds the normal configured limits.
      const arrived = await navigateToSystemOrPathfinder(
        ctx,
        ambushSystem,
        startSettings,
        Number.MAX_SAFE_INTEGER,
        Number.MAX_SAFE_INTEGER,
      );
      await bot.refreshStatus(true);
      if (!arrived || !inAmbushSystem()) {
        ctx.log("error", `POI Ambush: could not reach ${ambushSystem} — will retry`);
        return;
      }
    }
    if (bot.poi !== safePoi) {
      ctx.log("travel", `POI Ambush: traveling to safe POI ${safePoi}...`);
      const travelResp = await bot.exec("travel", { target_poi: safePoi });
      if (travelResp.error && !travelResp.error.message.includes("already")) {
        ctx.log("error", `POI Ambush: travel to safe POI ${safePoi} failed: ${travelResp.error.message}`);
      } else {
        bot.poi = safePoi;
        bot.clearObservationState();
      }
    }
  };

  ctx.log(
    "info",
    `POI Ambush mode: waiting at ${safePoi} in ${ambushSystem}; looting at ${lootPoi || "(none configured)"}.`,
  );

  await bot.refreshShip();
  await bot.refreshCargo();
  await bot.refreshStatus(true);

  // Startup supply check: bank loot and resupply before waiting at the safe POI
  // so the hunter never leaves with an empty hold or missing essentials.
  const startupCargoPct = bot.cargoMax > 0 ? (bot.cargo / bot.cargoMax) * 100 : 0;
  const startupCargoFull = startSettings.ambushCargoFullPct > 0 && startupCargoPct >= startSettings.ambushCargoFullPct;
  const inv = bot.inventory || [];
  const hasShieldCharges = inv.some((i) => {
    const id = (i.itemId || "").toLowerCase();
    return id.includes("shield") && id.includes("charge") && (i.quantity || 0) > 0;
  });
  const hasRepairKits = inv.some(
    (i) => (i.itemId || "").toLowerCase().includes("repair_kit") && (i.quantity || 0) > 0,
  );
  const startupNoConsumables = !hasShieldCharges && !hasRepairKits;
  const fuelCellCount = countFuelCellsInInventory(inv);
  const startupLowFuelCells =
    startSettings.returnHomeOnFuelCellsRemaining > 0 &&
    fuelCellCount <= startSettings.returnHomeOnFuelCellsRemaining;
  const startupHasAmmo = await ensureAmmoLoaded(
    ctx,
    startSettings.ammoThreshold,
    startSettings.maxReloadAttempts,
    startSettings.ammoReloadAbsoluteThreshold,
    startSettings.ammoReloadPercentThreshold,
  );
  const startupNoAmmo = !startupHasAmmo && !startSettings.meatShield;

  if (startupCargoFull || startupNoConsumables || startupLowFuelCells || startupNoAmmo) {
    if (startupNoAmmo) {
      ctx.log("system", "POI Ambush: no ammo aboard on startup — returning home to resupply");
    } else if (startupNoConsumables) {
      ctx.log("system", "POI Ambush: no shield charges / repair kits aboard on startup — returning home to resupply");
    } else if (startupLowFuelCells) {
      ctx.log("system", `POI Ambush: only ${fuelCellCount} fuel cell(s) remaining ≤ threshold ${startSettings.returnHomeOnFuelCellsRemaining} on startup — returning home to deposit and resupply`);
    } else {
      ctx.log("system", `POI Ambush: cargo ${Math.round(startupCargoPct)}% full on startup — returning home to deposit + resupply`);
    }
    await returnToHomeAndResupply(ctx, startSettings);
  }

  let lastDeathCheck = 0;
  let lastProbe = 0;
  let lastFuelCheck = 0;
  let lastSupplyCheck = 0;
  let lastStaleAlertLog = 0;
  let standbyLogged = false;
  let emptyResupplyDone = false;
  let ignoredBattleId = "";
  let consecutiveReengages = 0;
  let battleCount = 0;
  // Protect-scan 3-tick delay tracking (protect_here parity), per-target.
  const protectWaitTicks = new Map<string, number>();

  await goToSafePoi();

  while (bot.state === "running") {
    const settings = getHunterSettings(bot.username);
    const idleMs = Math.max(1000, (settings.fleetIdlePollSeconds || 2) * 1000);
    const confirmSeconds = settings.fleetBattleConfirmSeconds ?? 10;
    const confirmMs = confirmSeconds > 0 ? Math.max(5000, confirmSeconds * 1000) : 0;

    // Death recovery (throttled — a death can only happen in a battle).
    if (Date.now() - lastDeathCheck >= FLEET_DEATH_CHECK_MS) {
      lastDeathCheck = Date.now();
      const death = await handleDeath(ctx, settings);
      if (death === "stop") return;
      if (death === "wait") continue;
    }

    // Return-home triggers are only evaluated while standing by (never mid-fight)
    // and are throttled so standby stays quiet on the wire.
    // Detect: push flag first (free), slow API probe as missed-push insurance.
    const pushDetected = bot.isInBattle();
    let status: FleetBattleSnapshot | null = null;
    if (pushDetected) {
      status = await probeFleetBattle(ctx);
      lastProbe = Date.now();
      syncFleetBattleState(bot, status);
    } else if (confirmMs > 0 && Date.now() - lastProbe >= confirmMs) {
      lastProbe = Date.now();
      status = await probeFleetBattle(ctx);
      if (status) {
        ctx.log("combat", "POI Ambush: battle found by fallback poll (no push event arrived) — waking up");
        syncFleetBattleState(bot, status);
      }
    }

    // Standby: genuinely do nothing.
    if (!status || !isFleetBattleParticipant(status, bot.username, pushDetected)) {
      if (status && ignoredBattleId !== status.battle_id) {
        ignoredBattleId = status.battle_id;
        ctx.log("combat", `POI Ambush: battle ${status.battle_id} visible but we are not a participant — staying on standby.`);
      }
      if (!standbyLogged) {
        ctx.log("info", "POI Ambush: standby — waiting for the next spawn/battle.");
        standbyLogged = true;
      }

      // Protect-scan (attack-first) — optional per-bot. Mirrors protect_here:
      // while on standby, scan for pirates and engage them first after a 3-tick
      // delay (their flee window), then fall through to the normal loot/resupply
      // handling below. Only runs when the bot's ambushProtectScan flag is set.
      if (settings.ambushProtectScan) {
        yield "scan_for_targets";
        await ensureObservationSubscribed();
        const obsResult = await getObservationOrNearby(bot);
        const nearbyData = obsResult.result;

        if (!nearbyData) {
          ctx.log("error", `POI Ambush: no observation/nearby data at ${safePoi}`);
        } else {
          if (obsResult.isObservation) {
            ctx.log("debug", `obs: ${getObservationDebugLine(bot)}`);
          }
          bot.trackNearbyPlayers(nearbyData);
          bot.trackWildlife(nearbyData);
          bot.trackRepeaters(nearbyData);

          // If the scan pulled us into a battle, let the fleet fighter take over.
          await handleUnexpectedBattle(ctx, settings.maxAttackTier, settings.minPiratesToFlee, settings.fleeThreshold, settings.fleeFromTier, settings.repairThreshold, settings.onlyNPCs, settings.boardingEnabled, settings.boardingShieldThreshold, settings.boardingMarines, settings.shieldRechargePct, settings.cloakOnStart);

          const entities = parseNearby(nearbyData);
          const warTargetsHere = findWarTargetsInNearby(nearbyData, settings.targetPlayer);
          if (warTargetsHere.length > 0) {
            ctx.log("combat", "War target(s) detected in POI - attacking immediately");
            for (const wt of warTargetsHere) {
              if (bot.state !== "running") break;
              await hunterEngage(ctx, wt, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, false, settings.cloakOnStart);
            }
            continue;
          }
          let pirate_targets = entities.filter(
            (e) => (isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) || isRepeaterTarget(e)) && !isStationEntity(e),
          );
          pirate_targets = pickUnclaimedBoardingTarget(pirate_targets, bot.username);
          const targetsToEngage = sortTargetsByPriority(pirate_targets);

          // 3-tick delay bookkeeping (same as protect_here): only engage targets
          // we've now seen for 3+ scans.
          const currentTargetIds = new Set(targetsToEngage.map((t) => t.id || t.name));
          for (const trackedId of [...protectWaitTicks.keys()]) {
            if (!currentTargetIds.has(trackedId)) protectWaitTicks.delete(trackedId);
          }

          const readyTargets: NearbyEntity[] = [];
          for (const target of targetsToEngage) {
            const key = target.id || target.name;
            const ticksSeen = protectWaitTicks.get(key) || 0;
            protectWaitTicks.set(key, ticksSeen + 1);
            if (ticksSeen >= settings.ambushProtectScanTicks) {
              readyTargets.push(target);
            } else {
              ctx.log("combat", `⏳ ${target.name} detected — waiting ${settings.ambushProtectScanTicks - ticksSeen} more tick(s) before engaging (pirate flee time)`);
            }
          }

          if (readyTargets.length === 0 && targetsToEngage.length > 0) {
            ctx.log("combat", `Protect-scan: ${targetsToEngage.length} pirate(s) at ${safePoi} — still in ${settings.ambushProtectScanTicks}-tick delay`);
          }

          for (const target of readyTargets) {
            if (bot.state !== "running") break;

            await bot.refreshShip();
            const preHull = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
            if (preHull <= settings.repairThreshold) {
              ctx.log("system", `Hull at ${preHull}% — too low for another fight`);
              break;
            }

            await useRepairKits(ctx);

            const hasAmmo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
            if (!hasAmmo && !settings.meatShield) {
              ctx.log("combat", "Out of ammo — aborting to resupply");
              break;
            }

            yield "engage";
            ctx.log("combat", `Protect-scan: engaging ${target.name} after ${settings.ambushProtectScanTicks}-tick delay`);
            const won = await hunterEngage(ctx, target, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
            const key = target.id || target.name;

            if (won) {
              protectWaitTicks.delete(key);
              ctx.log("combat", "Kill — looting wreck before next target...");
              if (!settings.disableWreckSalvaging) {
                yield "loot";
                await scavengeWrecks(ctx);
              }

              await topUpShields(ctx, (settings.shieldRechargePct ?? 80) / 100);
              await useRepairKits(ctx);

              const postAmmo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
              if (!postAmmo && !settings.meatShield) {
                ctx.log("combat", "No ammo after kill — aborting to resupply");
                break;
              }

              await bot.refreshCargo();
              if (isLowOnFieldConsumables(bot.inventory)) {
                ctx.log("combat", "Low on repair kits or shield charges — stopping to resupply");
                break;
              }
              standbyLogged = false;
            } else {
              ctx.log("combat", `Could not engage ${target.name} (already gone, fighting, or retreated) — skipping`);
              await ctx.sleep(800);
            }
          }
        }
      }

      // Return-home triggers: cargo full (by %) or low hull. Throttled so standby
      // stays quiet; only checked while not in a battle.
      if (Date.now() - lastSupplyCheck >= AMBUSH_SUPPLY_CHECK_MS) {
        lastSupplyCheck = Date.now();
        await bot.refreshShip();
        await bot.refreshCargo();
        // Re-validate position/docked state on the same throttle. During a long
        // socket outage the routine sends nothing, so the server can auto-dock /
        // relocate the idle ship; after recovery the cached state is stale and the
        // bot would otherwise standby forever at the wrong POI ("running but doing
        // nothing"). get_status is authoritative for docked/system/poi.
        await bot.refreshStatus(true);

        // Keep shields topped up (to shieldRechargePct) and patch hull with repair
        // kits while standing by — same as the hunter does in and out of combat.
        // Only call topUpShields when actually below target so it doesn't spam
        // "recharge skipped" every tick; it still logs when it really uses a charge.
        const shieldPct = (settings.shieldRechargePct ?? 80) / 100;
        if (bot.maxShield > 0 && bot.shield < Math.floor(bot.maxShield * shieldPct)) {
          await topUpShields(ctx, shieldPct);
        }
        await useRepairKits(ctx);
        const cargoPct = bot.cargoMax > 0 ? (bot.cargo / bot.cargoMax) * 100 : 0;
        const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
        const cargoFull = settings.ambushCargoFullPct > 0 && cargoPct >= settings.ambushCargoFullPct;

        // No consumables (no shield charges AND no repair kits) → resupply. Guarded
        // so it fires once per trip: after a resupply it re-arms only once consumables
        // are actually back aboard, so an empty faction storage can't cause a
        // home→back→home loop.
        const inv = bot.inventory || [];
        const hasShieldCharges = inv.some((i) => {
          const id = (i.itemId || "").toLowerCase();
          return id.includes("shield") && id.includes("charge") && (i.quantity || 0) > 0;
        });
        const hasRepairKits = inv.some(
          (i) => (i.itemId || "").toLowerCase().includes("repair_kit") && (i.quantity || 0) > 0,
        );
        const noConsumables = !hasShieldCharges && !hasRepairKits;
        if (!noConsumables) emptyResupplyDone = false;

        // Low fuel cells check: return home when cargo fuel cells run low.
        await bot.refreshCargo();
        const fuelCellCount = countFuelCellsInInventory(bot.inventory);
        const lowFuelCells =
          settings.returnHomeOnFuelCellsRemaining > 0 &&
          fuelCellCount <= settings.returnHomeOnFuelCellsRemaining;

        // Ammo check: if we're out of ammo and not in meatShield mode, return home to resupply
        const hasAmmo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
        const noAmmo = !hasAmmo && !settings.meatShield;

        if (cargoFull || hullPct <= settings.repairThreshold || (noConsumables && !emptyResupplyDone) || noAmmo || lowFuelCells) {
          if (noAmmo) {
            ctx.log("system", "POI Ambush: out of ammo — returning home to resupply");
          } else if (noConsumables && !cargoFull && hullPct > settings.repairThreshold) {
            ctx.log("system", "POI Ambush: no shield charges / repair kits aboard — returning home to resupply");
          } else if (lowFuelCells) {
            ctx.log("system", `POI Ambush: only ${fuelCellCount} fuel cell(s) remaining ≤ threshold ${settings.returnHomeOnFuelCellsRemaining} — returning home to deposit and resupply`);
          } else {
            ctx.log("system", `POI Ambush: returning home to deposit + resupply (cargo ${Math.round(cargoPct)}%, hull ${hullPct}%)`);
          }
          if (noConsumables) emptyResupplyDone = true;
          await returnToHomeAndResupply(ctx, settings);
          await goToSafePoi();
          standbyLogged = false;
          continue;
        }

        // â”€â”€ Flee threshold check — emergency return home if hull critical â”€â”€
        if (await checkFleeThresholdAndHandleFleet(ctx, settings)) {
          return; // Exit routine, return_home will be scheduled
        }

        // Position validation: only reposition if no resupply is needed.
        // This ensures ammo/fuel/cargo checks run even when not at the safe POI.
        if (bot.docked || !inAmbushSystem() || bot.poi !== safePoi) {
          ctx.log(
            "system",
            `POI Ambush: not at the safe POI (docked=${bot.docked}, location=${bot.system}/${bot.poi}) — repositioning`,
          );
          await goToSafePoi();
          standbyLogged = false;
          continue;
        }
      }
      // Keep fuel topped up while waiting (throttled, skipped during a live battle).
      // POI Ambush is NOT fleet mode — refuel from cargo cells only, no fleet
      // broadcasts, no "ask the primary to dock" behavior.
      if (Date.now() - lastFuelCheck >= FLEET_FUEL_CHECK_MS) {
        lastFuelCheck = Date.now();
        await bot.refreshShip();
        const fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
        if (fuelPct < settings.refuelThreshold && !bot.isInBattle()) {
          await bot.refreshCargo();
          const cargoCellFuel = (bot.inventory || [])
            .filter((i) => getFuelCellFuelValue(i.itemId) > 0)
            .reduce((sum, i) => sum + getFuelCellFuelValue(i.itemId) * (i.quantity || 0), 0);
          if (cargoCellFuel <= 0) {
            ctx.log("system", `POI Ambush: fuel at ${fuelPct}% (threshold ${settings.refuelThreshold}%) — no fuel cells in cargo`);
          } else {
            ctx.log("system", `POI Ambush: fuel at ${fuelPct}% (threshold ${settings.refuelThreshold}%) — topping up from cargo`);
            for (let attempt = 0; attempt < 40 && bot.state === "running"; attempt++) {
              const resp = await bot.exec("refuel");
              if (resp.error) {
                const msg = (resp.error.message || "").toLowerCase();
                if (msg.includes("already full") || msg.includes("tank_full") || msg.includes("max") ||
                    msg.includes("no_fuel_cells") || msg.includes("no fuel cells") || msg.includes("no fuel")) break;
                ctx.log("error", `POI Ambush refuel error: ${resp.error.message}`);
                break;
              }
              await bot.refreshShip();
              const newPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
              if (newPct >= settings.refuelThreshold) break;
            }
            await bot.refreshShip();
            const finalPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
            if (finalPct >= settings.refuelThreshold) {
              ctx.log("system", `POI Ambush: refuelled — fuel now ${finalPct}%`);
            } else {
              ctx.log("warn", `POI Ambush: fuel still at ${finalPct}% (threshold ${settings.refuelThreshold}%)`);
            }
          }
        }
      }

        // Respond to assistance requests from allied bots (e.g. glass miner)
        // broadcast on the local bot chat channel.
        const assistTarget = await checkFactionAlerts(ctx, settings.responseRange);
        if (assistTarget) {
          ctx.log("combat", `Assistance request in ${assistTarget} — diverting to assist`);
           respondedAlerts.set(assistTarget, Date.now());
           const arrived = await navigateToSystemOrPathfinder(ctx, assistTarget, settings);
           if (arrived) {
            await checkAndHandleExistingBattle(ctx, settings);
          } else {
            const battleAfterNav = await getBattleStatus(ctx);
            if (battleAfterNav) {
              await handleUnexpectedBattle(ctx, settings.maxAttackTier, settings.minPiratesToFlee, settings.fleeThreshold, settings.fleeFromTier, settings.repairThreshold, settings.onlyNPCs, settings.boardingEnabled, settings.boardingShieldThreshold, settings.boardingMarines, settings.shieldRechargePct, settings.cloakOnStart);
            }
          }
          await goToSafePoi();
          standbyLogged = false;
          continue;
        }

        // Same-system assistance: an allied bot (e.g. glass miner) in the same
        // system is under attack at a different POI. Travel there to join the
        // fight, then return to the safe POI.
        {
          const msgs = botChatChannel.getHistory(undefined, 100);
          const nowMs = Date.now();
          // Per-bot dedup: each bot tracks which help-request messages it has
          // already acted on. This stops the same stale chat-history message from
          // forcing a move on every loop iteration, without blocking other bots.
          let handled = handledHelpRequestMsgs.get(bot.username);
          if (!handled) {
            handled = new Set<string>();
            handledHelpRequestMsgs.set(bot.username, handled);
          }
          const cutoff = nowMs - ALERT_STALENESS_SECS * 1000;
          for (const k of handled) {
            const ts = Number(k.split("|").pop());
            if (!isNaN(ts) && ts < cutoff) handled.delete(k);
          }
          let assistPoi: string | null = null;
          let assistSys: string | null = null;
          for (const msg of [...msgs].reverse()) {
            const content = (msg.content as string) || "";
            if (!content.includes("[HELP REQUEST]")) continue;
            // Timestamp lives at top level and/or in metadata — check both.
            const ts = (msg.timestamp as number) || (msg.metadata as Record<string, unknown> | undefined)?.timestamp as number || 0;
            // Never re-process a message this bot has already acted on.
            const msgKey = `${msg.sender}|${ts}`;
            if (handled.has(msgKey)) continue;
            if (ts > 0 && nowMs - ts > ALERT_STALENESS_SECS * 1000) {
              if (nowMs - lastStaleAlertLog >= STALE_ALERT_LOG_MS) {
                lastStaleAlertLog = nowMs;
                ctx.log("debug", `[DEBUG] POI Ambush ${bot.username} skipping stale help request from ${msg.sender} (age=${Math.round((nowMs - ts)/1000)}s)`);
              }
              continue;
            }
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
            if (!parsedSys || !parsedPoi) {
              ctx.log("debug", `[DEBUG] POI Ambush ${bot.username} help request from ${msg.sender} missing system/poi: meta.sys=${sys} meta.poi=${poi}`);
              continue;
            }
            if (parsedSys.toLowerCase() !== (bot.system || "").toLowerCase()) continue;
            if (!parsedPoi || parsedPoi.toLowerCase() === (bot.poi || "").toLowerCase()) continue;
            const key = `${parsedSys}/${parsedPoi}`;
            const lastMs = respondedAlerts.get(key) ?? 0;
            if (nowMs - lastMs < ALERT_RESPONSE_COOLDOWN_MS) continue;
            ctx.log("debug", `[DEBUG] POI Ambush ${bot.username} RECEIVED help request from ${msg.sender}: system=${parsedSys} poi=${parsedPoi} (meta.system=${sys} meta.poi=${poi})`);
            assistPoi = parsedPoi;
            assistSys = parsedSys;
            handled.add(msgKey);
            break;
          }
        if (assistPoi) {
          ctx.log("combat", `[DEBUG] POI Ambush ${bot.username} responding to help request at ${assistPoi} — moving to assist`);
          const travelResp = await bot.exec("travel", { target_poi: assistPoi });
          if (travelResp.error && !travelResp.error.message.includes("already")) {
            ctx.log("error", `POI Ambush: travel to assist POI ${assistPoi} failed: ${travelResp.error.message}`);
          } else {
            bot.poi = assistPoi;
            bot.clearObservationState();
            const key = `${assistSys}/${assistPoi}`;
            const lastMs = respondedAlerts.get(key) ?? 0;
            if (nowMs - lastMs >= ALERT_RESPONSE_COOLDOWN_MS) {
              respondedAlerts.set(key, nowMs);
              await checkAndHandleExistingBattle(ctx, settings);
              await goToSafePoi();
              standbyLogged = false;
              continue;
            }
          }
        }
        }

        // Coord-request assistance: drain pending hunter-assist / help-request
        // coordination messages captured in real time by ensureHunterCoordListener.
        // Handles cross-POI help requests (same system, different POI) by
        // traveling to the request's POI to join the fight.
        {
          const queue = coordRequests.get(bot.username);
          if (queue && queue.length > 0) {
            const handled = coordHandled.get(bot.username)!;
            const pending = queue.splice(0, queue.length);
            const nowMs = Date.now();
            let assisted = false;
            for (const req of pending) {
              if (bot.state !== "running") break;
              const key = `${req.targetId}|${req.sender}`;
              if (req.sender === bot.username || handled.has(key)) continue;
              // Only same-system requests are actionable from the safe POI.
              if (req.system.toLowerCase() !== (bot.system || "").toLowerCase()) continue;
              if (!req.poi || req.poi.toLowerCase() === (bot.poi || "").toLowerCase()) continue;
              // Drop stale coord requests — anything over 2 minutes is old news.
              if (req.timestamp > 0 && nowMs - req.timestamp > ALERT_STALENESS_SECS * 1000) {
                handled.add(key);
                continue;
              }
              const alertKey = `${req.system}/${req.poi}`;
              const lastMs = respondedAlerts.get(alertKey) ?? 0;
              if (nowMs - lastMs < ALERT_RESPONSE_COOLDOWN_MS) continue;
              const already = await getBattleStatus(ctx);
              if (already) {
                handled.add(key);
                continue; // already in a battle
              }
              ctx.log("combat", `[DEBUG] POI Ambush ${bot.username} responding to coord help request at ${req.poi} — moving to assist`);
              respondedAlerts.set(alertKey, nowMs);
              handled.add(key);
              const travelResp = await bot.exec("travel", { target_poi: req.poi });
              if (travelResp.error && !travelResp.error.message.includes("already")) {
                ctx.log("error", `POI Ambush: travel to coord assist POI ${req.poi} failed: ${travelResp.error.message}`);
                respondedAlerts.delete(alertKey); // allow retry on next loop
              } else {
                bot.poi = req.poi;
                bot.clearObservationState();
                await checkAndHandleExistingBattle(ctx, settings);
                await goToSafePoi();
                standbyLogged = false;
                assisted = true;
                break;
              }
            }
            if (assisted) continue;
          }
        }

        // Backup: if a poi ambush hunter sees a repeater announcement message
        // (glass miner detected repeaters at the dangerous loot POI), go check
        // ambushLootPoi for the repeater — just in case the assist message from
        // the miner didn't get through or didn't trigger a response.
        if (lootPoi) {
          const msgs = botChatChannel.getHistory(undefined, 100);
          const nowMs = Date.now();
          for (const msg of [...msgs].reverse()) {
            const content = (msg.content as string) || "";
            if (!content.includes("[REPEATER ANNOUNCEMENT]")) continue;
            const ts = (msg.timestamp as number) || 0;
            if (ts > 0 && nowMs - ts > ALERT_STALENESS_SECS * 1000) {
              if (nowMs - lastStaleAlertLog >= STALE_ALERT_LOG_MS) {
                lastStaleAlertLog = nowMs;
                ctx.log("debug", `[DEBUG] POI Ambush ${bot.username} skipping stale repeater announcement from ${msg.sender} (age=${Math.round((nowMs - ts)/1000)}s)`);
              }
              continue;
            }
            const meta = (msg.metadata as Record<string, unknown> | undefined) || {};
            const annSystem = (meta.system as string) || "";
            const annPoi = (meta.poi as string) || "";
            // Require metadata for reliable cooldown key; skip if missing
            if (!annSystem || !annPoi) {
              ctx.log("debug", `[DEBUG] POI Ambush ${bot.username} repeater announcement missing metadata, skipping`);
              continue;
            }
            // Only respond to announcements from our ambush system
            if (annSystem.toLowerCase() !== ambushSystem.toLowerCase()) continue;
            const key = `repeater_announcement:${annSystem}/${annPoi}`;
            const lastMs = respondedAlerts.get(key) ?? 0;
            if (nowMs - lastMs < ALERT_RESPONSE_COOLDOWN_MS) continue;
            ctx.log("debug", `[DEBUG] POI Ambush ${bot.username} RECEIVED repeater announcement from ${msg.sender}: system=${annSystem} poi=${annPoi}`);
            ctx.log("combat", `[DEBUG] POI Ambush ${bot.username} responding to repeater announcement at ${annPoi} — checking POI for repeater`);
            respondedAlerts.set(key, nowMs);
            if (!inAmbushSystem()) {
              const arrived = await navigateToSystemOrPathfinder(ctx, ambushSystem, startSettings);
              await bot.refreshStatus(true);
              if (!arrived || !inAmbushSystem()) {
                ctx.log("error", `Repeater announcement: could not reach ${ambushSystem} — will retry later`);
                break;
              }
            }
            // Travel to the announced POI (where repeaters were detected), not just lootPoi
            const targetPoi = annPoi || lootPoi;
            if (bot.poi !== targetPoi) {
              ctx.log("travel", `Repeater announcement: traveling to POI ${targetPoi}...`);
              const travelResp = await bot.exec("travel", { target_poi: targetPoi });
              if (travelResp.error && !travelResp.error.message.includes("already")) {
                ctx.log("error", `Repeater announcement: travel to POI ${targetPoi} failed: ${travelResp.error.message}`);
              } else {
                bot.poi = targetPoi;
                bot.clearObservationState();
              }
            }
            await checkAndHandleExistingBattle(ctx, settings);
            await goToSafePoi();
            standbyLogged = false;
            continue;
          }
        }

        yield "waiting";
       await ctx.sleep(idleMs);
       continue;
    }

    // Wake up and fight.
    // Alert other miners in the same system so they can join the battle.
    try {
      botChatChannel.send({
        sender: bot.username,
        recipients: [],
        channel: "coordination",
        content: `[HELP REQUEST] ${bot.username} under attack | ${bot.system}/${bot.poi}`,
        metadata: {
          type: "help_request",
          system: bot.system,
          poi: bot.poi,
          battle_id: status.battle_id,
          timestamp: Date.now(),
        },
      });
    } catch { /* non-fatal */ }
    battleCount++;
    standbyLogged = false;
    ignoredBattleId = "";
    ctx.log("combat", `⚔️ POI Ambush wake-up: joined battle ${status.battle_id} (ambush battle #${battleCount}) — engaging!`);
    yield "engage";
    const won = await fleetModeFight(ctx, settings, status);

    // Stand down.
    // Force a death check on the next iteration: this is the only place a wingman dies.
    lastDeathCheck = 0;
    await ctx.sleep(1000);
    const after = await probeFleetBattle(ctx);
    lastProbe = Date.now();
    syncFleetBattleState(bot, after);
    if (after && isFleetBattleParticipant(after, bot.username, bot.isInBattle())) {
      consecutiveReengages++;
      const backoffMs = Math.min(30000, 3000 * consecutiveReengages);
      ctx.log("combat", `Battle ${after.battle_id} still active after the combat loop — re-engaging in ${Math.round(backoffMs / 1000)}s.`);
      await ctx.sleep(backoffMs);
      continue;
    }
    consecutiveReengages = 0;

    if (bot.hull <= 0 || bot.isDead) {
      continue;
    }

    ctx.log(
      "combat",
      won
        ? `✅ POI Ambush battle #${battleCount} won — going to loot.`
        : `POI Ambush battle #${battleCount} ended (retreated or disengaged) — going to loot.`,
    );

    // Loot trip: travel to the loot POI, sweep wrecks, then return to the safe POI.
    const pfTarget = (settings.ambushPathfinderTargetSystem || "").trim();
    if (pfTarget && !settings.disableWreckSalvaging) {
      // Loot trip to the spot the seam glass miner is heading to. Prefer a
      // normal jump-gate route (server-aware, so faction gates the local map
      // hasn't recorded yet are caught) over a Pathfinder jump — never burn a
      // slow 5x-fuel Pathfinder hop when a free gate lane exists. Pathfinder
      // remains the fallback when the spot is genuinely unreachable by gates.
      const stationedSystem = ambushSystem;
      if ((bot.system || "").toLowerCase() !== stationedSystem.toLowerCase()) {
        await goToSafePoi();
        await bot.refreshLocation();
      }

      const inReached = await navigateToSystemOrPathfinder(
        ctx,
        pfTarget,
        startSettings,
        Number.MAX_SAFE_INTEGER,
        Number.MAX_SAFE_INTEGER,
      );
      await bot.refreshLocation();
      if (!inReached) {
        ctx.log("error", `POI Ambush: could not reach spot system ${pfTarget}`);
        await goToSafePoi();
      } else {
        ctx.log("travel", `POI Ambush: reached spot system ${pfTarget}`);
        // Loot at the spot POI if configured.
        const spotPoi = lootPoi || bot.poi;
        if (spotPoi && bot.poi !== spotPoi) {
          const tr = await bot.exec("travel", { target_poi: spotPoi });
          if (!tr.error || tr.error.message.includes("already")) bot.poi = spotPoi;
          await ctx.sleep(1000);
        }
        if (!settings.disableWreckSalvaging) {
          yield "loot";
          const looted = await sweepWrecksAtPoi(ctx);
          ctx.log("loot", `POI Ambush: looted ${looted} item(s) at spot`);
        }
        // OUT: spot -> stationed
        const outReached = await navigateToSystemOrPathfinder(
          ctx,
          stationedSystem,
          startSettings,
          Number.MAX_SAFE_INTEGER,
          Number.MAX_SAFE_INTEGER,
        );
        if (!outReached) ctx.log("error", "POI Ambush: could not return to stationed system");
      }
      await goToSafePoi();
    } else if (lootPoi && !settings.disableWreckSalvaging) {
      if (!inAmbushSystem()) {
        // Use pathfinder with relaxed limits to reach ambush system for looting
        await navigateToSystemOrPathfinder(
          ctx,
          ambushSystem,
          startSettings,
          Number.MAX_SAFE_INTEGER,
          Number.MAX_SAFE_INTEGER,
        );
        await bot.refreshLocation();
      }
      if (inAmbushSystem()) {
        if (bot.poi !== lootPoi) {
          ctx.log("travel", `POI Ambush: traveling to loot POI ${lootPoi}...`);
          const travelResp = await bot.exec("travel", { target_poi: lootPoi });
          if (travelResp.error && !travelResp.error.message.includes("already")) {
            ctx.log("error", `POI Ambush: travel to loot POI ${lootPoi} failed: ${travelResp.error.message}`);
          } else {
            bot.poi = lootPoi;
            bot.clearObservationState();
            await ctx.sleep(1000);
          }
        }
        if (bot.poi === lootPoi) {
          yield "loot";
          const looted = await sweepWrecksAtPoi(ctx);
          ctx.log("loot", `POI Ambush: looted ${looted} item(s) at ${lootPoi}`);
        }
      }
      await goToSafePoi();
    } else {
      await goToSafePoi();
    }

    // Post-battle upkeep.
    await topUpShields(ctx, (settings.shieldRechargePct ?? 80) / 100);
    await useRepairKits(ctx);
    await ensureAmmoLoaded(
      ctx,
      settings.ammoThreshold,
      settings.maxReloadAttempts,
      settings.ammoReloadAbsoluteThreshold,
      settings.ammoReloadPercentThreshold,
    );
    await bot.refreshShip();
    standbyLogged = false;
  }
}

// ─── Repeater Hunter: fleet-member standby ───
//
// A repeater hunter that is a fleet MEMBER (not the leader) does not fly its own
// route. The leader commands the fleet's jumps/docks, so the member simply:
//   1. Detects when the fleet has brought it home and docked, then deposits loot,
//      restocks ammo/repair/shield/fuel cells, repairs, and refuels (once per dock).
//   2. Otherwise sits on the same standby loop as fleet/arena mode — doing nothing
//      until a battle it is part of is detected, then waking up to fight.
// When the bot is no longer a member (left/kicked) or becomes the leader, control
// returns to the normal repeater route driver.

/** True when `username` is the fleet leader according to the roster. */
function isSelfFleetLeader(roster: FleetRoster, username: string): boolean {
  const me = (username || "").toLowerCase();
  return !!me && (roster.leader || "").toLowerCase() === me;
}

/**
 * True when the bot is docked at the configured home base. The home station may
 * be a bare system, a "system|poi" pair, or just a POI id (resolved against the
 * current system). Requires positive evidence (a matching system or POI) so an
 * unconfigured home base never triggers a "helpful" dock-and-dump.
 */
function isDockedAtHomeBase(bot: Bot, homeSystem: string, homeStation: string): boolean {
  if (!bot.docked) return false;
  const parts = splitHomeStation(homeStation);
  const effSystem = parts.system || homeSystem;
  if (effSystem && (bot.system || "").toLowerCase() !== effSystem.toLowerCase()) return false;
  if (parts.poi && bot.poi !== parts.poi) return false;
  return !!(effSystem || parts.poi);
}

/** How often a standby fleet member re-checks its own fleet membership. */
const FLEET_MEMBER_RECHECK_MS = 15 * 1000;
/** How often a standby fleet member checks whether it is docked at home base. */
const REPEATER_HOME_RESUPPLY_CHECK_MS = 10 * 1000;

/**
 * Standby loop for a repeater hunter that is a fleet wingman. Auto-resupplies at
 * home base and otherwise waits for the fleet's next battle (fleet/arena parity).
 * Returns "resume_route" when the bot is no longer a wingman, "stopped" on stop.
 */
async function* repeaterFleetMemberRoutine(
  ctx: RoutineContext,
): AsyncGenerator<string, "resume_route" | "stopped", void> {
  const { bot } = ctx;

  await bot.refreshLocation();

  const roster = await getFleetRoster(ctx);
  ctx.log(
    "info",
    `Repeater hunter: fleet member (leader ${roster.leader || "unknown"}, ${roster.members.size} member(s)) - staying with the fleet, auto-resupplying at home base, and standing by for the fleet's next battle.`,
  );

  ensureFleetCoordListener(bot.username);
  await bot.refreshCargo();
  broadcastFleetFuelReport(ctx, "wingman");

  let resuppliedAtThisDock = false;
  let lastHomeResupplyCheck = 0;

  // Home-base auto-resupply hook: when the leader has docked the fleet at home,
  // deposit loot + restock + refuel once per dock (re-armed on undock / leaving).
  const onStandbyTick = async (
    settings: ReturnType<typeof getHunterSettings>,
    _roster: FleetRoster,
  ): Promise<void> => {
    if (Date.now() - lastHomeResupplyCheck < REPEATER_HOME_RESUPPLY_CHECK_MS) return;
    lastHomeResupplyCheck = Date.now();
    await bot.refreshLocation();
    if (!bot.docked || !isDockedAtHomeBase(bot, settings.homeSystem, settings.homeStation)) {
      resuppliedAtThisDock = false;
      return;
    }
    if (resuppliedAtThisDock) return;
    ctx.log("system", "Repeater hunter (fleet): docked at home base - depositing loot, restocking, and refuelling.");
    // ensureHunterResupply deposits non-protected loot, repairs, refuels, and
    // withdraws ammo / repair kits / shield charges / fuel cells using the repeater
    // consumable targets. No-op if the ship is not docked.
    await ensureHunterResupply(ctx);
    await collectFromStorage(ctx);
    await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
    await ensureInsured(ctx);
    await bot.checkSkills();
    resuppliedAtThisDock = true;
    await bot.refreshCargo();
    broadcastFleetFuelReport(ctx, "wingman");
  };

  return yield* fleetStandbyLoop(ctx, {
    logTag: "Repeater hunter (fleet)",
    rosterRefreshMs: FLEET_MEMBER_RECHECK_MS,
    exitWhenNotWingman: true,
    returnHomeOnLowFuelCells: false,
    onStandbyTick,
    verbosePostBattleStatus: false,
  });
}

// ─── Patrol Systems Routine (cycle through configured list) ───

async function* patrolSystemsRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;

  await bot.refreshLocation();
  let totalKills = 0;
  let systemIndex = 0;

  while (bot.state === "running") {
    const settings = getHunterSettings(bot.username);
    const death = await handleDeath(ctx, settings);
    if (death === "stop") return;
    if (death === "wait") continue;

    // â”€â”€ Fuel check â”€â”€
    const fueled = await ensureFueledEx(ctx, settings.refuelThreshold, { homeSystem: settings.homeSystem, homeStation: settings.homeStation, skipBlacklist: true, skipFleeCheck: true });
    if (fueled !== "fueled") {
      await handleFuelCheckFailure(ctx, settings, fueled);
      continue;
    }

    // â”€â”€ Hull check â”€â”€
    await bot.refreshShip();
    const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    if (hullPct <= settings.repairThreshold) {
      ctx.log("system", `Hull at ${hullPct}% â€” returning home to repair`);
      await returnToHomeAndResupply(ctx, settings);
      continue;
    }

    // â”€â”€ Flee threshold check — emergency return home if hull critical â”€â”€
    if (await checkFleeThresholdAndHandleFleet(ctx, settings)) {
      return; // Exit routine, return_home will be scheduled
    }

    // â”€â”€ Low fuel cells check â”€â”€
    await bot.refreshCargo();
    const fuelCellCount = countFuelCellsInInventory(bot.inventory);
    if (settings.returnHomeOnFuelCellsRemaining > 0 && fuelCellCount <= settings.returnHomeOnFuelCellsRemaining) {
      const canMakeItHome = await canReachHomeWithFuel(ctx, settings);
      if (canMakeItHome) {
        ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining â€” returning home to deposit and resupply`);
        await returnToHomeAndResupply(ctx, settings);
        continue;
      }
      ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining and cannot reach home â€” proceeding anyway`);
    }

    const patrolList = settings.patrolSystems || [];
    if (patrolList.length === 0) {
      ctx.log("error", "patrol_systems mode but no patrolSystems configured â€” falling back to roam_systems");
      yield* roamSystemsRoutine(ctx);
      return;
    }

    const targetSystem = patrolList[systemIndex % patrolList.length];
    systemIndex++;

    const safetyOpts = {
      fuelThresholdPct: settings.refuelThreshold,
      hullThresholdPct: settings.repairThreshold,
      autoCloak: settings.autoCloak,
      skipBlacklist: true,
      isCombatBot: true,
      joinBattles: true,
      allowWormholes: true,
      preferServerRoute: true,
    };

    // Navigate to the target system in the list
    if (bot.system !== targetSystem) {
      ctx.log("travel", `Patrol systems: heading to ${targetSystem}...`);
      const arrived = await navigateToSystem(ctx, targetSystem, safetyOpts);
      if (!arrived) {
        const battleAfterNav = await getBattleStatus(ctx);
        if (battleAfterNav) {
          ctx.log("combat", `Battle detected after navigation - hunter fights, not flees!`);
          await handleNavigationBattleInterrupt(ctx, settings);
        } else {
          ctx.log("error", `Could not reach ${targetSystem} â€” skipping`);
          await ctx.sleep(5000);
          continue;
        }
      }
    }

    // Reuse the core patrol logic from roamSystem by calling a single-system patrol pass
    // For simplicity, we run one full roamSystem-like sweep but targeted
    ctx.log("info", `Starting patrol sweep in ${targetSystem}`);
    // Delegate to a single pass of the roam logic but force the system
    // (reuse existing code path by temporarily overriding via settings isn't clean,
    // so we just call the navigation + let the main loop handle; instead do direct patrol here)
    // Simpler: run the stationary-style patrol in this system
    let outOfFuel = false;
    yield* (async function* singleSystemPatrol() {
      // inline minimal patrol of current system (copy of key parts)
      await fetchSecurityLevel(ctx, bot.system);
      const { pois } = await getSystemInfo(ctx);
      const patrolPois = pois.filter(p => !isStationPoi(p));
      if (patrolPois.length === 0) {
        ctx.log("info", "No POIs â€” moving to next system");
        return;
      }
      for (const poi of patrolPois) {
        if (bot.state !== "running") break;
        // Fuel check before each POI travel
        await bot.refreshShip();
        const fuelPct = bot.maxFuel > 0 ? (bot.fuel / bot.maxFuel) * 100 : 100;
        if (fuelPct < settings.refuelThreshold) {
          const f = await ensureFueledEx(ctx, settings.refuelThreshold, { homeSystem: settings.homeSystem, homeStation: settings.homeStation, skipBlacklist: true, skipFleeCheck: true });
          if (f !== "fueled") {
            outOfFuel = true;
            return;
          }
        }
        const travelResp = await bot.exec("travel", { target_poi: poi.id });
        if (travelResp.error) {
          const msg = (travelResp.error.message || "").toLowerCase();
          ctx.log("error", `travel failed: ${travelResp.error.message}`);
          if (msg.includes("fuel") || msg.includes("insufficient")) {
            outOfFuel = true;
            return;
          }
          continue;
        }
        bot.poi = poi.id;
        await ctx.sleep(500);
        await ensureObservationSubscribed();
        const nearbyResult = await getObservationOrNearby(bot);
        const nearbyData = nearbyResult.result;
        if (!nearbyData) continue;
        bot.trackNearbyPlayers(nearbyData);
        const entities = parseNearby(nearbyData);
        const war_targets = findWarTargetsInNearby(nearbyData, settings.targetPlayer);
         const pirate_targets = entities.filter(e => isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) && !isEmpireNpcTarget(e, nearbyData));
         const creature_targets = pickCreatureTargets(entities, bot, settings.huntCreatures, settings.maxCreaturesPerScan, settings.coordinationMode).filter(t => !isEmpireNpcTarget(t, nearbyData));
        let targets = war_targets.length > 0 ? war_targets : [...pirate_targets, ...creature_targets];
        targets = pickUnclaimedBoardingTarget(targets, bot.username);
        for (const target of targets) {
          await useRepairKits(ctx); // patch hull with kits before fight if deficit >100
          await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
          const won = await hunterEngage(ctx, target, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
          if (won) {
            totalKills++;
            recordCreatureKill(bot, target);
            if (!settings.disableWreckSalvaging) await scavengeWrecks(ctx);
            // top up shields (this path previously had no shield recharge after kills)
            const csettings = getHunterSettings(bot.username);
            await topUpShields(ctx, (csettings.shieldRechargePct ?? 80) / 100);
            await useRepairKits(ctx);
            await bot.refreshCargo();
            if (isLowOnFieldConsumables(bot.inventory)) {
              ctx.log("combat", "Low on repair kits or shield charges â€” stopping to resupply");
              break;
            }
          }
        }
      }
    })();

    if (outOfFuel) {
      ctx.log("error", "Out of fuel during patrol sweep â€” handling fuel...");
      const f = await ensureFueledEx(ctx, settings.refuelThreshold, { homeSystem: settings.homeSystem, homeStation: settings.homeStation, skipBlacklist: true, skipFleeCheck: true });
      if (f !== "fueled") {
        await handleFuelCheckFailure(ctx, settings, f);
      }
      continue;
    }

    // Single loop support for patrol_systems mode
    // After completing one full cycle, return to base for resupply, then repeat
    if (settings.singleLoop && systemIndex >= (settings.patrolSystems?.length || 1)) {
      ctx.log("system", "Single loop mode â€” returning to faction home base for resupply...");
      const hs = settings.homeStation || "";
      const [hsys, hpoi] = hs.includes("|") ? hs.split("|") : ["", ""];
      if (hsys && hpoi) {
        await navigateToSystem(ctx, hsys, safetyOpts);
        const t = await bot.exec("travel", { target_poi: hpoi });
        if (!t.error) { bot.poi = hpoi; await bot.exec("dock"); bot.docked = true; }
      } else {
        await navigateToSafeStation(ctx, safetyOpts);
      }
      await ensureHunterResupply(ctx);
      systemIndex = 0; // restart the patrol list
    }
  }
}

/**
 * Protect Claims routine — patrols a configured list of systems guarding Claim
 * Beacons / faction territory.
 *
 * Like patrol_systems, the bot cycles through `hunter.patrolSystems` and sweeps
 * every non-station POI in each system. Target selection is deliberately narrow:
 *
 *   * Pirate NPCs are always hunted.
 *   * Players are attacked ONLY when their name/id appears in the hunter
 *     "PVP Target Player" list (settings/hunter web UI, comma-separated). That
 *     list is the "wish us harm" list — everyone else is treated as a friend and
 *     is never engaged.
 *   * Automatic creature hunting is REMOVED. Creatures are never targeted.
 *
 * This keeps claim-beacon territory clear of pirates and the listed hostile
 * players without the bot wandering off to kill wildlife or random players.
 */
async function* protectClaimsRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;

  await bot.refreshLocation();
  let totalKills = 0;
  let systemIndex = 0;

  while (bot.state === "running") {
    const settings = getHunterSettings(bot.username);
    const death = await handleDeath(ctx, settings);
    if (death === "stop") return;
    if (death === "wait") continue;

    // Fuel check
    const fueled = await ensureFueledEx(ctx, settings.refuelThreshold, { homeSystem: settings.homeSystem, homeStation: settings.homeStation, skipBlacklist: true, skipFleeCheck: true });
    if (fueled !== "fueled") {
      await handleFuelCheckFailure(ctx, settings, fueled);
      continue;
    }

    // Hull check
    await bot.refreshShip();
    const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    if (hullPct <= settings.repairThreshold) {
      ctx.log("system", `Hull at ${hullPct}% — returning home to repair`);
      await returnToHomeAndResupply(ctx, settings);
      continue;
    }

    // Flee threshold check — emergency return home if hull critical
    if (await checkFleeThresholdAndHandleFleet(ctx, settings)) {
      return; // Exit routine, return_home will be scheduled
    }

    // Low fuel cells check
    await bot.refreshCargo();
    const fuelCellCount = countFuelCellsInInventory(bot.inventory);
    if (settings.returnHomeOnFuelCellsRemaining > 0 && fuelCellCount <= settings.returnHomeOnFuelCellsRemaining) {
      const canMakeItHome = await canReachHomeWithFuel(ctx, settings);
      if (canMakeItHome) {
        ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining — returning home to deposit and resupply`);
        await returnToHomeAndResupply(ctx, settings);
        continue;
      }
      ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining and cannot reach home — proceeding anyway`);
    }

    const patrolList = settings.patrolSystems || [];
    if (patrolList.length === 0) {
      ctx.log("error", "protect_claims mode but no patrolSystems configured — falling back to roam_systems");
      yield* roamSystemsRoutine(ctx);
      return;
    }

    const targetSystem = patrolList[systemIndex % patrolList.length];
    systemIndex++;

    const safetyOpts = {
      fuelThresholdPct: settings.refuelThreshold,
      hullThresholdPct: settings.repairThreshold,
      autoCloak: settings.autoCloak,
      skipBlacklist: true,
      isCombatBot: true,
      joinBattles: true,
      allowWormholes: true,
      preferServerRoute: true,
    };

    // Navigate to the target system in the list
    if (bot.system !== targetSystem) {
      ctx.log("travel", `Protect Claims: heading to ${targetSystem}...`);
      const arrived = await navigateToSystem(ctx, targetSystem, safetyOpts);
      if (!arrived) {
        const battleAfterNav = await getBattleStatus(ctx);
        if (battleAfterNav) {
          ctx.log("combat", `Battle detected after navigation - hunter fights, not flees!`);
          await handleNavigationBattleInterrupt(ctx, settings);
        } else {
          ctx.log("error", `Could not reach ${targetSystem} — skipping`);
          await ctx.sleep(5000);
          continue;
        }
      }
    }

    // Sweep every non-station POI in the system, hunting pirates and listed
    // hostile players only (creatures are never targeted here).
    ctx.log("info", `Starting Protect Claims sweep in ${targetSystem}`);
    let outOfFuel = false;
    let lastSupplyCheck = 0;
    yield* (async function* singleSystemPatrol() {
      await fetchSecurityLevel(ctx, bot.system);
      const { pois } = await getSystemInfo(ctx);
      const patrolPois = pois.filter(p => !isStationPoi(p));
      if (patrolPois.length === 0) {
        ctx.log("info", "No POIs — moving to next system");
        return;
      }
      for (const poi of patrolPois) {
        if (bot.state !== "running") break;
        // Fuel check before each POI travel
        await bot.refreshShip();
        const fuelPct = bot.maxFuel > 0 ? (bot.fuel / bot.maxFuel) * 100 : 100;
        if (fuelPct < settings.refuelThreshold) {
          const f = await ensureFueledEx(ctx, settings.refuelThreshold, { homeSystem: settings.homeSystem, homeStation: settings.homeStation, skipBlacklist: true, skipFleeCheck: true });
          if (f !== "fueled") {
            outOfFuel = true;
            return;
          }
        }
        const travelResp = await bot.exec("travel", { target_poi: poi.id });
        if (travelResp.error) {
          const msg = (travelResp.error.message || "").toLowerCase();
          ctx.log("error", `travel failed: ${travelResp.error.message}`);
          if (msg.includes("fuel") || msg.includes("insufficient")) {
            outOfFuel = true;
            return;
          }
          continue;
        }
        bot.poi = poi.id;
        await ctx.sleep(500);
        await ensureObservationSubscribed();
        const nearbyResult = await getObservationOrNearby(bot);
        const nearbyData = nearbyResult.result;
        if (!nearbyData) continue;
        bot.trackNearbyPlayers(nearbyData);
        const entities = parseNearby(nearbyData);
        // Players are engaged ONLY when listed in the PVP Target Player list.
        // Everyone else is treated as a friend and ignored.
        const war_targets = findWarTargetsInNearby(nearbyData, settings.targetPlayer);
        const pirate_targets = entities.filter(e => isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) && !isEmpireNpcTarget(e, nearbyData));
        // Creatures are intentionally NOT hunted in Protect Claims mode.
        const targets = [...war_targets, ...pirate_targets];
        const sortedTargets = pickUnclaimedBoardingTarget(targets, bot.username);
        for (const target of sortedTargets) {
          await useRepairKits(ctx); // patch hull with kits before fight if deficit >100
          await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
          const won = await hunterEngage(ctx, target, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
          if (won) {
            totalKills++;
            if (!settings.disableWreckSalvaging) await scavengeWrecks(ctx);
            // top up shields after kills
            const csettings = getHunterSettings(bot.username);
            await topUpShields(ctx, (csettings.shieldRechargePct ?? 80) / 100);
            await useRepairKits(ctx);
            await bot.refreshCargo();
            if (isLowOnFieldConsumables(bot.inventory)) {
              ctx.log("combat", "Low on repair kits or shield charges — stopping to resupply");
              break;
            }
          }
        }

        // Consumable loadout check (poi_ambush parity): keep shields topped up,
        // patch hull with repair kits, and return home when out of consumables
        // or ammo so the bot stays well stocked and protected while patrolling.
        if (Date.now() - lastSupplyCheck >= 15000) {
          lastSupplyCheck = Date.now();
          await bot.refreshShip();
          await bot.refreshCargo();
          const shieldPct = (settings.shieldRechargePct ?? 80) / 100;
          if (bot.maxShield > 0 && bot.shield < Math.floor(bot.maxShield * shieldPct)) {
            await topUpShields(ctx, shieldPct);
          }
          await useRepairKits(ctx);
          await bot.refreshCargo();
          const cargoPct = bot.cargoMax > 0 ? (bot.cargo / bot.cargoMax) * 100 : 0;
          const hullPctNow = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
          const inv = bot.inventory || [];
          const hasShieldCharges = inv.some((i) => {
            const id = (i.itemId || "").toLowerCase();
            return id.includes("shield") && id.includes("charge") && (i.quantity || 0) > 0;
          });
          const hasRepairKits = inv.some(
            (i) => (i.itemId || "").toLowerCase().includes("repair_kit") && (i.quantity || 0) > 0,
          );
          const noConsumables = !hasShieldCharges && !hasRepairKits;
          const hasAmmo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
          const noAmmo = !hasAmmo && !settings.meatShield;
          if (noAmmo) {
            ctx.log("system", "Protect Claims: out of ammo — returning home to resupply");
            await returnToHomeAndResupply(ctx, settings);
            return;
          }
          if (noConsumables) {
            ctx.log("system", "Protect Claims: no shield charges / repair kits aboard — returning home to resupply");
            await returnToHomeAndResupply(ctx, settings);
            return;
          }
          if (settings.ambushCargoFullPct > 0 && cargoPct >= settings.ambushCargoFullPct) {
            ctx.log("system", `Protect Claims: cargo full (${Math.round(cargoPct)}%) — returning home to deposit + resupply`);
            await returnToHomeAndResupply(ctx, settings);
            return;
          }
          if (hullPctNow <= settings.repairThreshold) {
            ctx.log("system", `Protect Claims: hull at ${hullPctNow}% — returning home to repair`);
            await returnToHomeAndResupply(ctx, settings);
            return;
          }
        }
      }
    })();

    if (outOfFuel) {
      ctx.log("error", "Out of fuel during patrol sweep — handling fuel...");
      const f = await ensureFueledEx(ctx, settings.refuelThreshold, { homeSystem: settings.homeSystem, homeStation: settings.homeStation, skipBlacklist: true, skipFleeCheck: true });
      if (f !== "fueled") {
        await handleFuelCheckFailure(ctx, settings, f);
      }
      continue;
    }

    // Single loop support for protect_claims mode
    // After completing one full cycle, return to base for resupply, then repeat
    if (settings.singleLoop && systemIndex >= (settings.patrolSystems?.length || 1)) {
      ctx.log("system", "Single loop mode — returning to faction home base for resupply...");
      const hs = settings.homeStation || "";
      const [hsys, hpoi] = hs.includes("|") ? hs.split("|") : ["", ""];
      if (hsys && hpoi) {
        await navigateToSystem(ctx, hsys, safetyOpts);
        const t = await bot.exec("travel", { target_poi: hpoi });
        if (!t.error) { bot.poi = hpoi; await bot.exec("dock"); bot.docked = true; }
      } else {
        await navigateToSafeStation(ctx, safetyOpts);
      }
      await ensureHunterResupply(ctx);
      systemIndex = 0; // restart the patrol list
    }
  }
}

/** Hunter resupply: ammo, advanced repair kits, and military fuel cells from faction storage or station. */
export async function ensureHunterResupply(ctx: RoutineContext): Promise<void> {
  const { bot } = ctx;

  if (!bot.docked) return;

  const hs = getHunterSettings(bot.username);

  // Repeater hunter uses its own explicit consumable targets (harder hunt).
  // When set (> 0) they override the normal desired* values for this resupply.
  const isRepeater = hs.mode === "repeater_hunter";
  const repeaterAmmo = isRepeater && hs.repeaterDesiredAmmo > 0 ? hs.repeaterDesiredAmmo : null;
  const repeaterShield = isRepeater && hs.repeaterDesiredShieldCharges > 0 ? hs.repeaterDesiredShieldCharges : null;
  const repeaterFuel = isRepeater && hs.repeaterDesiredFuelCells > 0 ? hs.repeaterDesiredFuelCells : null;

  // Buying is currently disabled - we only withdraw from faction storage
  const allowBuying = false;

  // Always try to refuel when docked at home base (free fuel)
  await tryRefuel(ctx, { skipApprovedCheck: true });

  // Repair hull if damaged
  await repairShip(ctx);

  // Treat injured crew/marines before doing anything else
  await treatPersonnel(ctx);

  // Wait for treat_personnel to fully complete on the server before issuing
  // recruit_personnel — these are mutation commands that don't queue and can
  // take up to 10 seconds depending on server tick timing.
  await ctx.sleep(10000);

  // Recruit fresh crew and marines up to ship capacity every time we are
  // docked/restocking. Passing full capacity (or the 1500/450 fallback when
  // capacity is unknown) is safe: the server only recruits what the ship can
  // actually hold, so this always tops crew and marines off completely.
  await bot.refreshShip();
  const maxCrew = bot.crewCapacity || 1500;
  const maxMarines = bot.marineCapacity || 450;
  await recruitPersonnel(ctx, maxCrew, maxMarines);
  await ctx.sleep(11_000);

  await bot.refreshLocation();
  await bot.refreshCargo();

  // Determine which ammo types this hunter's weapons actually use, so we only
  // protect (keep) those and dump unwanted/legacy ammo that's clogging the hold.
  const weapons = await getWeaponModules(ctx);
  const neededAmmoIds = new Set<string>();
  const ammoIndex = catalogStore.getAmmoTypeIndex();
  for (const w of weapons) {
    if (w.ammoType && w.ammoType !== "none") {
      for (const id of (ammoIndex[w.ammoType] || [])) {
        neededAmmoIds.add(id.toLowerCase());
      }
    }
  }

  // Deposit any extra loot so user can see what was brought home.
  // When disableResupply is enabled, deposit EVERYTHING so the bot undocks
  // with an empty cargo hold (suicide / no-return runs).
  for (const item of [...bot.inventory]) {
    if (item.quantity <= 0) continue;

    if (!hs.disableResupply) {
      const id = item.itemId.toLowerCase();
      const isProtected =
        neededAmmoIds.has(id) ||
        id.includes("cell_pack") ||
        id.includes("plasma_cell") ||
        id.includes("fuel_cell") ||
        id.includes("repair_kit") ||
        id.includes("shield_charge") ||
        id.includes("medical_supplies");
      if (isProtected) continue;
    }

    const dResp = await bot.exec("faction_deposit_items", { item_id: item.itemId, quantity: item.quantity });
    if (dResp.error) {
      await bot.exec("deposit_items", { item_id: item.itemId, quantity: item.quantity });
    }
    ctx.log("trade", `Deposited ${item.quantity}x ${item.name} to storage`);
  }
  await bot.refreshCargo();

  if (hs.disableResupply) {
    ctx.log("trade", "Resupply disabled â€” skipping repair kits, shield charges, and warp devices");
  }

  let freeSpace = Math.max(0, bot.cargoMax - (bot.cargo || 0));
  if (freeSpace < 5) {
    ctx.log("trade", "Cargo almost full â€” skipping resupply");
    return;
  }

  // Count what we already have in cargo for protected resupply items (so we only top off)
  // Note: currentAmmo is total across all types; we calculate per-type below
  const currentRepair = bot.inventory
    .filter(i => i.itemId.toLowerCase().includes("repair_kit"))
    .reduce((sum, i) => sum + (i.quantity || 0), 0);

  const currentFuel = bot.inventory
    .filter(i => i.itemId.toLowerCase().includes("fuel_cell"))
    .reduce((sum, i) => sum + (i.quantity || 0), 0);

  const currentShield = bot.inventory
    .filter(i => i.itemId.toLowerCase().includes("shield_charge"))
    .reduce((sum, i) => sum + (i.quantity || 0), 0);

  // 1. Ammo resupply - handle ALL ammo types needed by all weapons
  ctx.log("debug", `Hunter resupply: detected ${weapons.length} weapons`);

  for (const w of weapons) {
    ctx.log("debug", `  Weapon: ${w.name} | ammoType: ${w.ammoType || 'none'} | maxAmmo: ${w.maxAmmo}`);
  }

  // Collect all unique ammo types needed by weapons
  const weaponAmmoTypes = new Set<string>();
  for (const w of weapons) {
    if (w.ammoType && w.ammoType !== "none") {
      weaponAmmoTypes.add(w.ammoType);
    }
  }

  let gotAnyAmmo = false;
  const desiredAmmoBoxes = repeaterAmmo ?? (hs.desiredAmmoBoxes ?? -1);
  for (const ammoType of weaponAmmoTypes) {
    let typeAmmoGotten = 0;
    const ammoIndex = catalogStore.getAmmoTypeIndex();
    const possibleAmmo = ammoIndex[ammoType] || [];
    ctx.log("debug", `Catalog ammo options for ${ammoType}: ${possibleAmmo.join(", ") || "none"}`);

    if (possibleAmmo.length === 0) {
      ctx.log("trade", `No catalog options for ${ammoType} â€” skipping`);
      continue;
    }

    if (desiredAmmoBoxes === 0) {
      ctx.log("trade", `Ammo withdrawal disabled (desiredAmmoBoxes=0) â€” skipping ${ammoType}`);
      continue;
    }

    // Calculate current ammo count for this specific type
    const currentAmmoForType = bot.inventory
      .filter(i => possibleAmmo.includes(i.itemId))
      .reduce((sum, i) => sum + (i.quantity || 0), 0);

     // Calculate ammo needed for this type
     const weaponsUsingThisAmmo = weapons.filter(w => w.ammoType === ammoType);
     const totalAmmoCapacity = weaponsUsingThisAmmo.reduce((sum, w) => sum + (w.maxAmmo || 0), 0);
     const maxAmmoForType = totalAmmoCapacity > 0 ? Math.max(...weaponsUsingThisAmmo.map(w => w.maxAmmo || 0)) : 0;
     let ammoToGet: number;
     if (maxAmmoForType > 50) {
       ammoToGet = Math.max(0, Math.ceil(totalAmmoCapacity * 0.25) - currentAmmoForType);
     } else if (maxAmmoForType > 0) {
       ammoToGet = Math.max(0, Math.ceil(totalAmmoCapacity * 0.5) - currentAmmoForType);
     } else {
       ammoToGet = Math.max(0, 20 - currentAmmoForType);
     }

     if (desiredAmmoBoxes > 0) {
       ammoToGet = Math.max(0, Math.min(ammoToGet, desiredAmmoBoxes - currentAmmoForType));
     }

    // Prefer currently loaded ammo if available
    let chosenAmmoId: string | null = null;
    const loadedAmmo = weaponsUsingThisAmmo.find(w => w.loadedAmmoId && possibleAmmo.includes(w.loadedAmmoId));
    if (loadedAmmo && loadedAmmo.loadedAmmoId) {
      chosenAmmoId = loadedAmmo.loadedAmmoId;
      ctx.log("debug", `Preferring currently loaded ammo: ${chosenAmmoId}`);
    } else {
      chosenAmmoId = possibleAmmo[0];
    }

    if (!chosenAmmoId) {
      ctx.log("trade", `No suitable ammo found for ${ammoType} â€” skipping`);
      continue;
    }

    const ammoOrder = chosenAmmoId && possibleAmmo.includes(chosenAmmoId)
      ? [chosenAmmoId, ...possibleAmmo.filter(a => a !== chosenAmmoId)]
      : possibleAmmo;
    for (const ammoId of ammoOrder) {
      // Honor a stop request â€” don't keep issuing withdraws after stop
      if (bot.state !== "running") return;
      const ammoSize = getItemSize(ammoId);
      let actualQty = Math.min(ammoToGet, Math.floor(freeSpace / ammoSize));
      if (desiredAmmoBoxes > 0) {
        actualQty = Math.min(actualQty, desiredAmmoBoxes - typeAmmoGotten);
      }
      if (actualQty <= 0) {
        continue;
      }

      const wResp = await bot.exec("storage", {
        action: "withdraw",
        target: "faction",
        item_id: ammoId,
        quantity: actualQty
      });
      if (!wResp.error) {
        ctx.log("trade", `Withdrew ${actualQty} ${ammoId} from faction storage`);
        freeSpace -= actualQty * ammoSize;
        typeAmmoGotten += actualQty;
        gotAnyAmmo = true;
        break;
      } else {
        ctx.log("trade", `Failed to withdraw ${ammoId} for ${ammoType}: ${wResp.error.message}`);
      }
    }
  }

  if (!gotAnyAmmo) {
    ctx.log("trade", "No ammo withdrawn â€” skipping ammo resupply");
  }

  const desiredRepair = hs.desiredRepairKits ?? 12;

  if (!hs.disableResupply) {
    // 2. Repair kits (~10) - try advanced first, then fallback to regular (top off only)
    const repairKits = ["advanced_repair_kit", "repair_kit"];
    let gotRepairKits = false;
    const repairToGet = Math.max(0, desiredRepair - currentRepair);
    for (const kitId of repairKits) {
      const kitSize = getItemSize(kitId);
      const kitQty = Math.min(repairToGet, Math.floor(freeSpace / kitSize));
      if (kitQty <= 0) continue;

      const wResp = await bot.exec("storage", {
        action: "withdraw",
        target: "faction",
        item_id: kitId,
        quantity: kitQty
      });
      if (!wResp.error) {
        ctx.log("trade", `Withdrew ${kitQty} ${kitId} from faction storage`);
        freeSpace -= kitQty * kitSize;
        gotRepairKits = true;
        break;
      }
    }
    if (!gotRepairKits) {
      ctx.log("trade", "Repair kits: relying on faction storage");
    }
  } else {
    ctx.log("trade", "Skipping repair kits (disableResupply enabled)");
  }

  const desiredShield = repeaterShield ?? (hs.desiredShieldCharges ?? 20);

  if (!hs.disableResupply) {
    const shieldIds = ["shield_charge"];
    let gotShield = false;
    let shieldToGet = Math.max(0, desiredShield - currentShield);

    if (hs.mode === "boarding" && (hs.boardingShieldChargePct ?? 0) > 0) {
      const pct = hs.boardingShieldChargePct as number;
      const shieldSize = getItemSize("shield_charge");
      const shieldTargetCount = Math.floor((bot.cargoMax * (pct / 100)) / shieldSize);
      const boardingShieldNeed = Math.max(0, shieldTargetCount - currentShield);
      shieldToGet = boardingShieldNeed;
      ctx.log("trade", `Boarding mode shield reserve: targeting ${pct}% of cargo = ${shieldTargetCount} shield_charge (need ${boardingShieldNeed} more)`);
    }

    for (const shId of shieldIds) {
      const shSize = getItemSize(shId);
      const shQty = Math.min(shieldToGet, Math.floor(freeSpace / shSize));
      if (shQty <= 0) continue;

      const wResp = await bot.exec("storage", {
        action: "withdraw",
        target: "faction",
        item_id: shId,
        quantity: shQty
      });
      if (!wResp.error) {
        ctx.log("trade", `Withdrew ${shQty} ${shId} from faction storage`);
        freeSpace -= shQty * shSize;
        gotShield = true;
        break;
      } else {
        ctx.log("trade", `${shId}: relying on faction storage (${shQty} needed)`);
      }
    }
    if (!gotShield) {
      ctx.log("trade", "Shield charges: relying on faction storage");
    }
  } else {
    ctx.log("trade", "Skipping shield charges (disableResupply enabled)");
  }

  const desiredWarp = hs.desiredEmergencyWarpDevices ?? 3;
  const currentWarp = bot.inventory
    .filter(i => i.itemId.toLowerCase().includes("emergency_warp_device"))
    .reduce((sum, i) => sum + (i.quantity || 0), 0);
  const warpToGet = Math.max(0, desiredWarp - currentWarp);
  if (!hs.disableResupply && warpToGet > 0 && freeSpace >= getItemSize("emergency_warp_device")) {
    const wResp = await bot.exec("storage", {
      action: "withdraw",
      target: "faction",
      item_id: "emergency_warp_device",
      quantity: warpToGet
    });
    if (!wResp.error) {
      ctx.log("trade", `Withdrew ${warpToGet} emergency_warp_device from faction storage`);
    } else {
      ctx.log("trade", `Emergency warp devices: relying on faction storage (${warpToGet} needed)`);
    }
  }

  const desiredMedical = hs.desiredMedicalSupplies ?? 0;
  const currentMedical = bot.inventory
    .filter(i => i.itemId.toLowerCase().includes("medical_supplies"))
    .reduce((sum, i) => sum + (i.quantity || 0), 0);
  const medicalToGet = Math.max(0, desiredMedical - currentMedical);
  if (!hs.disableResupply && medicalToGet > 0 && freeSpace >= getItemSize("medical_supplies")) {
    const wResp = await bot.exec("storage", {
      action: "withdraw",
      target: "faction",
      item_id: "medical_supplies",
      quantity: medicalToGet
    });
    if (!wResp.error) {
      ctx.log("trade", `Withdrew ${medicalToGet} medical_supplies from faction storage`);
      freeSpace -= medicalToGet * getItemSize("medical_supplies");
    } else {
      ctx.log("trade", `Medical supplies: relying on faction storage (${medicalToGet} needed)`);
    }
  }

  // 3. Fuel cells â€” fill the rest (prefer faction storage, densest first)
  if (!hs.disableResupply) {
    const fuelTypes = [
      { id: "military_fuel_cell", size: getItemSize("military_fuel_cell") },
      { id: "premium_fuel_cell", size: getItemSize("premium_fuel_cell") },
      { id: "fuel_cell", size: getItemSize("fuel_cell") },
    ];
    const desiredFuel = repeaterFuel ?? (hs.desiredFuelCells ?? -1);
    const fillCargo = desiredFuel < 0;
    let remainingNeed = fillCargo ? 0 : Math.max(0, desiredFuel - currentFuel);
    for (const { id, size } of fuelTypes) {
      if (!fillCargo && remainingNeed <= 0) break;
      if (freeSpace < size) continue;
      const maxFit = Math.floor(freeSpace / size);
      const qty = fillCargo ? maxFit : Math.min(remainingNeed, maxFit);
      if (qty <= 0) continue;

      if (allowBuying) {
        const fuelResp = await bot.exec("buy", { item_id: id, quantity: qty });
        if (!fuelResp.error) {
          ctx.log("trade", `Resupplied ${qty} ${id}`);
          freeSpace -= qty * size;
          if (!fillCargo) remainingNeed -= qty;
        }
      } else {
        const wResp = await bot.exec("storage", {
          action: "withdraw",
          target: "faction",
          item_id: id,
          quantity: qty
        });
        if (!wResp.error) {
          ctx.log("trade", `Withdrew ${qty} ${id} from faction storage`);
          freeSpace -= qty * size;
          if (!fillCargo) remainingNeed -= qty;
        } else {
          ctx.log("trade", `${id}: relying on faction storage (${qty} needed)`);
        }
      }
    }
  } else {
    ctx.log("trade", "Skipping fuel cells (disableResupply enabled)");
  }

  // Refresh the in-memory inventory so the freshly withdrawn repair kits /
  // shield charges / fuel cells are reflected. Without this, isLowOnFieldConsumables
  // keeps reading the pre-resupply (often 0) counts and re-triggers a return-home.
  await bot.refreshCargo();
}

// â”€â”€ Cycle Patrols Routine (cycle through all patrol profiles) â”€â”€â”€â”€â”€

async function* cyclePatrolsRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;

  await bot.refreshLocation();
  let totalKills = 0;

  const all = readSettings();
  const h = (all.hunter || {}) as any;
  const hunterPatrols: HunterPatrolProfile[] = Array.isArray(h.hunterPatrols) ? h.hunterPatrols : [];
  const settings = getHunterSettings(bot.username);

  if (hunterPatrols.length === 0) {
    ctx.log("error", "cycle_patrols mode but no hunterPatrols configured â€” falling back to roam_systems");
    yield* roamSystemsRoutine(ctx);
    return;
  }

  const botSeed = bot.username.split("").reduce((a, c) => a + c.charCodeAt(0), 0);
  const random = seededRandom(botSeed);
  const initialProfileIndex = Math.floor(random() * hunterPatrols.length);

  let nextShuffle: number[] | null = null;
  let shuffleIndex = 0;
  let profileIndex = initialProfileIndex;

  while (bot.state === "running") {
    const death = await handleDeath(ctx, settings);
    if (death === "stop") return;
    if (death === "wait") continue;

    // â”€â”€ Fuel check â”€â”€
    const fueled = await ensureFueledEx(ctx, settings.refuelThreshold, { homeSystem: settings.homeSystem, homeStation: settings.homeStation, skipBlacklist: true, skipFleeCheck: true });
    if (fueled !== "fueled") {
      await handleFuelCheckFailure(ctx, settings, fueled);
      continue;
    }

    // â”€â”€ Low fuel cells check â”€â”€
    await bot.refreshCargo();
    const fuelCellCount = countFuelCellsInInventory(bot.inventory);
    if (settings.returnHomeOnFuelCellsRemaining > 0 && fuelCellCount <= settings.returnHomeOnFuelCellsRemaining) {
      const canMakeItHome = await canReachHomeWithFuel(ctx, settings);
      if (canMakeItHome) {
        ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining â€” returning home to deposit and resupply`);
        await returnToHomeAndResupply(ctx, settings);
        continue;
      }
      ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining and cannot reach home â€” proceeding anyway`);
    }

    // â”€â”€ Flee threshold check — emergency return home if hull critical â”€â”€
    if (await checkFleeThresholdAndHandleFleet(ctx, settings)) {
      return; // Exit routine, return_home will be scheduled
    }

    const cycleMode = settings.patrolCycleMode || "sequential";
    let targetIndex: number;

    if (cycleMode === "random") {
      if (!nextShuffle || shuffleIndex >= nextShuffle.length) {
        nextShuffle = [...Array(hunterPatrols.length).keys()].sort(() => random() - 0.5);
        shuffleIndex = 0;
      }
      targetIndex = nextShuffle[shuffleIndex];
      shuffleIndex++;
    } else {
      targetIndex = profileIndex;
      profileIndex = (profileIndex + 1) % hunterPatrols.length;
    }

    const profile = hunterPatrols[targetIndex];
    if (!profile || !profile.patrolSystems || profile.patrolSystems.length === 0) {
      ctx.log("error", `Invalid or empty patrol profile at index ${targetIndex} â€” skipping`);
      await ctx.sleep(5000);
      continue;
    }

    ctx.log("info", `Cycle patrols: now patrolling "${profile.name}" (${profile.patrolSystems.length} systems)`);

    const safetyOpts = {
      fuelThresholdPct: settings.refuelThreshold,
      hullThresholdPct: settings.repairThreshold,
      autoCloak: settings.autoCloak,
      skipBlacklist: true,
      isCombatBot: true,
      joinBattles: true,
      allowWormholes: true,
      preferServerRoute: true,
    };

    for (const targetSystem of profile.patrolSystems) {
      if (bot.state !== "running") break;

      if (bot.system !== targetSystem) {
        ctx.log("travel", `Cycle patrols: heading to ${targetSystem}...`);
        const arrived = await navigateToSystem(ctx, targetSystem, safetyOpts);
        if (!arrived) {
          const battleAfterNav = await getBattleStatus(ctx);
          if (battleAfterNav) {
            ctx.log("combat", `Battle detected after navigation - hunter fights, not flees!`);
            await handleNavigationBattleInterrupt(ctx, settings);
          } else {
            ctx.log("error", `Could not reach ${targetSystem} â€” skipping`);
            await ctx.sleep(5000);
            continue;
          }
        }
      }

      await fetchSecurityLevel(ctx, bot.system);
      const { pois } = await getSystemInfo(ctx);
      const patrolPois = pois.filter(p => !isStationPoi(p));

      if (patrolPois.length === 0) {
        ctx.log("info", "No POIs â€” moving to next system");
        continue;
      }

      for (const poi of patrolPois) {
        if (bot.state !== "running") break;
        await bot.refreshShip();
        const fuelPct = bot.maxFuel > 0 ? (bot.fuel / bot.maxFuel) * 100 : 100;
        if (fuelPct < settings.refuelThreshold) {
          const f = await ensureFueledEx(ctx, settings.refuelThreshold, { homeSystem: settings.homeSystem, homeStation: settings.homeStation, skipBlacklist: true, skipFleeCheck: true });
          if (f !== "fueled") { await handleFuelCheckFailure(ctx, settings, f); break; }
        }
        const travelResp = await bot.exec("travel", { target_poi: poi.id });
        if (travelResp.error) {
          const msg = (travelResp.error.message || "").toLowerCase();
          ctx.log("error", `travel failed: ${travelResp.error.message}`);
          if (msg.includes("fuel") || msg.includes("insufficient")) { await handleFuelCheckFailure(ctx, settings, "failed"); break; }
          continue;
        }
        bot.poi = poi.id;
        await ctx.sleep(500);
        await ensureObservationSubscribed();
        const nearbyResult = await getObservationOrNearby(bot);
        const nearbyData = nearbyResult.result;
        if (!nearbyData) continue;
        bot.trackNearbyPlayers(nearbyData);
        const entities = parseNearby(nearbyData);
        const war_targets = findWarTargetsInNearby(nearbyData, settings.targetPlayer);
         const pirate_targets = entities.filter(e => isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) && !isEmpireNpcTarget(e, nearbyData));
         const creature_targets = pickCreatureTargets(entities, bot, settings.huntCreatures, settings.maxCreaturesPerScan, settings.coordinationMode).filter(t => !isEmpireNpcTarget(t, nearbyData));
        let targets = war_targets.length > 0 ? war_targets : [...pirate_targets, ...creature_targets];
        targets = pickUnclaimedBoardingTarget(targets, bot.username);
        for (const target of targets) {
          await useRepairKits(ctx); // patch hull with kits before fight if deficit >100
          await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
          const won = await hunterEngage(ctx, target, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
          if (won) {
            totalKills++;
            recordCreatureKill(bot, target);
            if (!settings.disableWreckSalvaging) await scavengeWrecks(ctx);
            // top up shields (this path previously had no shield recharge after kills)
            const csettings = getHunterSettings(bot.username);
            await topUpShields(ctx, (csettings.shieldRechargePct ?? 80) / 100);
            await useRepairKits(ctx);
            await bot.refreshCargo();
            if (isLowOnFieldConsumables(bot.inventory)) {
              ctx.log("combat", "Low on repair kits or shield charges â€” stopping to resupply");
              break;
            }
          }
        }
      }
    }

    if (settings.singleLoop) {
      ctx.log("system", "Single loop mode â€” returning to faction home base for resupply...");
      const hs = settings.homeStation || "";
      const [hsys, hpoi] = hs.includes("|") ? hs.split("|") : ["", ""];
      if (hsys && hpoi) {
        await navigateToSystem(ctx, hsys, safetyOpts);
        const t = await bot.exec("travel", { target_poi: hpoi });
        if (!t.error) { bot.poi = hpoi; await bot.exec("dock"); bot.docked = true; }
      } else {
        await navigateToSafeStation(ctx, safetyOpts);
      }
      await ensureHunterResupply(ctx);
      profileIndex = 0;
    }
  }
}
async function* patrolRadiusRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;

  await bot.refreshLocation();
  let totalKills = 0;

  const settings = getHunterSettings(bot.username);
  const pirateBase = settings.pirateBaseSystem;
  const maxJumps = settings.patrolRadius;

  if (!pirateBase) {
    ctx.log("error", "patrol_radius mode requires pirateBaseSystem to be configured â€” falling back to roam_systems");
    yield* roamSystemsRoutine(ctx);
    return;
  }

  const normalizedPirateBase = pirateBase.toLowerCase().replace(/_/g, ' ');
  let pirateBaseSystemId: string | null = null;
  
  if (mapStore.getSystem(pirateBase)) {
    pirateBaseSystemId = pirateBase;
  } else {
    for (const sysId of mapStore.getAllSystemIds()) {
      const sys = mapStore.getSystem(sysId);
      if (!sys) continue;
      const sysName = (sys.name || sysId).toLowerCase().replace(/_/g, ' ');
      if (sysName === normalizedPirateBase) {
        pirateBaseSystemId = sysId;
        break;
      }
    }
  }
  
  if (!pirateBaseSystemId) {
    ctx.log("info", `Navigating to pirate base ${pirateBase} to map it...`);
    const safetyOpts = {
      fuelThresholdPct: settings.refuelThreshold,
      hullThresholdPct: settings.repairThreshold,
      autoCloak: settings.autoCloak,
      skipBlacklist: true,
      isCombatBot: true,
      joinBattles: true,
      allowWormholes: true,
      preferServerRoute: true,
    };
    const arrived = await navigateToSystem(ctx, pirateBase, safetyOpts);
    if (!arrived) {
      ctx.log("error", `Could not reach pirate base ${pirateBase} â€” falling back to roam_systems`);
      yield* roamSystemsRoutine(ctx);
      return;
    }
    await getSystemInfo(ctx);
    pirateBaseSystemId = bot.system;
  }

  const patrolList = findSystemsWithinRadius(pirateBaseSystemId, maxJumps);
  if (patrolList.length === 0) {
    ctx.log("error", `patrol_radius mode: no systems found within ${maxJumps} jumps of ${pirateBaseSystemId} â€” falling back to roam_systems`);
    yield* roamSystemsRoutine(ctx);
    return;
  }

  ctx.log("info", `Patrol radius mode: ${patrolList.length} systems within ${maxJumps} jumps of ${pirateBaseSystemId}`);
  let systemIndex = 0;

  while (bot.state === "running") {
    const currentSettings = getHunterSettings(bot.username);
    const death = await handleDeath(ctx, currentSettings);
    if (death === "stop") return;
    if (death === "wait") continue;

    // â”€â”€ Fuel check â”€â”€
    const fueled = await ensureFueledEx(ctx, currentSettings.refuelThreshold, { homeSystem: currentSettings.homeSystem, homeStation: currentSettings.homeStation, skipBlacklist: true, skipFleeCheck: true });
    if (fueled !== "fueled") {
      await handleFuelCheckFailure(ctx, currentSettings, fueled);
      continue;
    }

    // â”€â”€ Hull check â”€â”€
    await bot.refreshShip();
    const hullPctR = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    if (hullPctR <= currentSettings.repairThreshold) {
      ctx.log("system", `Hull at ${hullPctR}% â€” returning home to repair`);
      await returnToHomeAndResupply(ctx, currentSettings);
      continue;
    }

    // â”€â”€ Flee threshold check — emergency return home if hull critical â”€â”€
    if (await checkFleeThresholdAndHandleFleet(ctx, currentSettings)) {
      return; // Exit routine, return_home will be scheduled
    }

    // â”€â”€ Low fuel cells check â”€â”€
    await bot.refreshCargo();
    const fuelCellCount = countFuelCellsInInventory(bot.inventory);
    if (currentSettings.returnHomeOnFuelCellsRemaining > 0 && fuelCellCount <= currentSettings.returnHomeOnFuelCellsRemaining) {
      const canMakeItHome = await canReachHomeWithFuel(ctx, currentSettings);
      if (canMakeItHome) {
        ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining â€” returning home to deposit and resupply`);
        await returnToHomeAndResupply(ctx, currentSettings);
        continue;
      }
      ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining and cannot reach home â€” proceeding anyway`);
    }

    const currentSafetyOpts = {
      fuelThresholdPct: currentSettings.refuelThreshold,
      hullThresholdPct: currentSettings.repairThreshold,
      autoCloak: currentSettings.autoCloak,
      skipBlacklist: true,
      isCombatBot: true,
      joinBattles: true,
    };

    const targetSystem = patrolList[systemIndex % patrolList.length];
    systemIndex++;

    if (bot.system !== targetSystem) {
      ctx.log("travel", `Patrol radius: heading to ${targetSystem}...`);
      const arrived = await navigateToSystem(ctx, targetSystem, currentSafetyOpts);
      if (!arrived) {
        const battleAfterNav = await getBattleStatus(ctx);
        if (battleAfterNav) {
          ctx.log("combat", `Battle detected after navigation - hunter fights, not flees!`);
          await handleNavigationBattleInterrupt(ctx, currentSettings);
        } else {
          ctx.log("error", `Could not reach ${targetSystem} â€” skipping`);
          await ctx.sleep(5000);
          continue;
        }
      }
    }

    ctx.log("info", `Starting patrol sweep in ${targetSystem}`);
    let outOfFuel = false;
    yield* (async function* singleSystemPatrol() {
      await fetchSecurityLevel(ctx, bot.system);
      const { pois } = await getSystemInfo(ctx);
      const patrolPois = pois.filter(p => !isStationPoi(p));
      if (patrolPois.length === 0) {
        ctx.log("info", "No POIs â€” moving to next system");
        return;
      }
      for (const poi of patrolPois) {
        if (bot.state !== "running") break;
        await bot.refreshShip();
        const fuelPct = bot.maxFuel > 0 ? (bot.fuel / bot.maxFuel) * 100 : 100;
        if (fuelPct < currentSettings.refuelThreshold) {
          const f = await ensureFueledEx(ctx, currentSettings.refuelThreshold, { homeSystem: currentSettings.homeSystem, homeStation: currentSettings.homeStation, skipBlacklist: true, skipFleeCheck: true });
          if (f !== "fueled") { outOfFuel = true; return; }
        }
        const travelResp = await bot.exec("travel", { target_poi: poi.id });
        if (travelResp.error) {
          const msg = (travelResp.error.message || "").toLowerCase();
          ctx.log("error", `travel failed: ${travelResp.error.message}`);
          if (msg.includes("fuel") || msg.includes("insufficient")) { outOfFuel = true; return; }
          continue;
        }
        bot.poi = poi.id;
        await ctx.sleep(500);
        await ensureObservationSubscribed();
        const nearbyResult = await getObservationOrNearby(bot);
        const nearbyData = nearbyResult.result;
        if (!nearbyData) continue;
        bot.trackNearbyPlayers(nearbyData);
        const entities = parseNearby(nearbyData);
        const war_targets = findWarTargetsInNearby(nearbyData, currentSettings.targetPlayer);
         const pirate_targets = entities.filter(e => isPirateTarget(e, currentSettings.onlyNPCs, currentSettings.maxAttackTier) && !isEmpireNpcTarget(e, nearbyData));
         const creature_targets = pickCreatureTargets(entities, bot, currentSettings.huntCreatures, currentSettings.maxCreaturesPerScan, currentSettings.coordinationMode).filter(t => !isEmpireNpcTarget(t, nearbyData));
        let targets = war_targets.length > 0 ? war_targets : [...pirate_targets, ...creature_targets];
        targets = pickUnclaimedBoardingTarget(targets, bot.username);
        for (const target of targets) {
          await useRepairKits(ctx);
          await ensureAmmoLoaded(ctx, currentSettings.ammoThreshold, currentSettings.maxReloadAttempts, currentSettings.ammoReloadAbsoluteThreshold, currentSettings.ammoReloadPercentThreshold);
          const won = await hunterEngage(ctx, target, currentSettings.fleeThreshold, currentSettings.fleeFromTier, currentSettings.minPiratesToFlee, currentSettings.maxAttackTier, undefined, currentSettings.disableScanCommandForPirates, currentSettings.repairThreshold, currentSettings.onlyNPCs, currentSettings.cloakOnStart);
          if (won) {
            totalKills++;
            recordCreatureKill(bot, target);
            await scavengeWrecks(ctx);
            const csettings = getHunterSettings(bot.username);
            await topUpShields(ctx, (csettings.shieldRechargePct ?? 80) / 100);
            await useRepairKits(ctx);
            await bot.refreshCargo();
            if (isLowOnFieldConsumables(bot.inventory)) {
              ctx.log("combat", "Low on repair kits or shield charges â€” stopping to resupply");
              break;
            }
          }
        }
      }
    })();

    if (outOfFuel) {
      ctx.log("error", "Out of fuel during patrol sweep â€” handling fuel...");
      const f = await ensureFueledEx(ctx, currentSettings.refuelThreshold, { homeSystem: currentSettings.homeSystem, homeStation: currentSettings.homeStation, skipBlacklist: true, skipFleeCheck: true });
      if (f !== "fueled") {
        await handleFuelCheckFailure(ctx, currentSettings, f);
      }
      continue;
    }

    if (currentSettings.singleLoop && systemIndex >= patrolList.length) {
      ctx.log("system", "Single loop mode â€” returning to faction home base for resupply...");
      const hs = currentSettings.homeStation || "";
      const [hsys, hpoi] = hs.includes("|") ? hs.split("|") : ["", ""];
      if (hsys && hpoi) {
        await navigateToSystem(ctx, hsys, currentSafetyOpts);
        const t = await bot.exec("travel", { target_poi: hpoi });
        if (!t.error) { bot.poi = hpoi; await bot.exec("dock"); bot.docked = true; }
      } else {
        await navigateToSafeStation(ctx, currentSafetyOpts);
      }
    }
  }
}
// â”€â”€ Boarding Subroutine â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// Called from a hunter combat flow when boarding is enabled and the target's
// shields have dropped below boardingShieldThreshold. The subroutine:
//   1. Suppresses shields with fire stance until below threshold.
//   2. Issues `battle target` + `battle stance board` (V1: stance="board",
//      target_id, marines) to initiate the boarding operation.
//   3. Monitors the `boarding` array in get_battle_status until the operation
//      completes (phase = "victory" or "defeat" or "withdrawn") or the battle
//      ends.
//   4. Returns true if the boarding was successful, false otherwise.
//
// The boarding stance is persistent: once issued it stays active for multiple
// ticks (auto-closes to point-blank range). The bot does not fire normal weapons
// while boarding. Friendly fire can still destroy the target and kill the
// marines, so the subroutine keeps an eye on hull and bails to fire/brace if
// things go badly.

const BOARD_TICK_MS = 10000;

/**
 * When fit marines drop below this fraction of the ship's marine capacity,
 * the boarding hunter returns home to treat injured personnel and recruit
 * fresh marines before continuing the patrol. This prevents the bot from
 * sailing out to board targets with no crew left to actually perform
 * captures.
 */
const MARINE_HEALTH_CHECK_THRESHOLD_PCT = 50;

/**
 * Get the number of fit marines aboard the bot's ship.
 * Calls get_ship to refresh personnel data.
 */
async function getFitMarineCount(ctx: RoutineContext): Promise<number> {
  await ctx.bot.refreshShip();
  return ctx.bot.fitMarines;
}

/**
 * Check if the bot's fit marine count is below the threshold fraction of
 * its marine capacity. When true, the boarding hunter should return home
 * to treat injured personnel and recruit fresh marines before continuing.
 */
async function isMarineHealthCritical(ctx: RoutineContext): Promise<boolean> {
  const { bot } = ctx;
  await bot.refreshShip();
  const maxMarines = bot.marineCapacity || 0;
  if (maxMarines <= 0) return false;
  const fitMarines = bot.fitMarines || 0;
  const marinePct = Math.round((fitMarines / maxMarines) * 100);
  if (marinePct < MARINE_HEALTH_CHECK_THRESHOLD_PCT) {
    ctx.log("system", `Marine health critical: ${fitMarines}/${maxMarines} fit (${marinePct}%) â€” below ${MARINE_HEALTH_CHECK_THRESHOLD_PCT}% threshold`);
    return true;
  }
  return false;
}

/**
 * Check if the bot's ship has boarding capability.
 */
async function checkBoardingCapability(ctx: RoutineContext): Promise<boolean> {
  await ctx.bot.refreshShip();
  return ctx.bot.hasBoardingCapability;
}

/**
 * Returns info about the bot's installed boarding clamp module.
 * Detects "boarding_clamp" (latch strength 8) and "assault_boarding_lock"
 * (latch strength 18). When latch strength > 0, the bot can attempt
 * boarding; higher latch strength enables more aggressive damage
 * before the target becomes unsalvageable.
 */
interface BoardingClampInfo {
  /** True if any boarding clamp module is installed. */
  hasClamp: boolean;
  /** Latch strength of the installed module (8 for Boarding Clamp, 18 for Assault Boarding Lock). 0 if none. */
  latchStrength: number;
  /** Human-readable module name. */
  moduleName: string | null;
  /** Whether the assault (advanced) version is installed. */
  isAssaultLock: boolean;
}

function getBoardingClampInfo(bot: Bot): BoardingClampInfo {
  const mods = bot.installedMods;
  const latchStrength = bot.boardingClampLatchStrength;
  if (latchStrength > 0) {
    const isAssault = latchStrength >= 15;
    return {
      hasClamp: true,
      latchStrength,
      moduleName: isAssault ? "Assault Boarding Lock" : "Boarding Clamp",
      isAssaultLock: isAssault,
    };
  }
  return {
    hasClamp: false,
    latchStrength: 0,
    moduleName: null,
    isAssaultLock: false,
  };
}

/**
 * Resolve how many marines to commit to the boarding stance.
 * boardingMarines=0 means "all fit marines on board".
 */
function resolveMarineCommitment(fitMarines: number, configured: number): number {
  if (configured > 0) {
    return Math.min(configured, fitMarines);
  }
  return fitMarines;
}

/**
 * Pick the enemy with the lowest shields from a battle status.
 * Used by boarding to ensure we engage the most vulnerable target.
 * Stations are excluded â€” boarding is not currently supported on stations.
 */
/**
 * Returns true when a battle-roster participant is a creature or repeater and so
 * must NEVER be chosen as a boarding target (creatures/repeaters are not capturable
 * ships — issuing a board stance against them fails with "creatures are not
 * capturable ships"). The battle roster only carries the display name + ship_class,
 * so we check both the name indexes and the ship_class/kind markers.
 */
function isNonBoardableParticipant(p: {
  username?: string;
  player_id?: string;
  ship_class?: string;
  kind?: string;
}): boolean {
  const name = p.username || p.player_id || "";
  const shipClass = (p.ship_class || "").toLowerCase();
  const kind = ((p as any).kind || "").toLowerCase();
  if (isCreatureName(name) || isRepeaterName(name)) return true;
  if (shipClass === "creature" || shipClass.includes("creature")) return true;
  if (shipClass.includes("repeater") || kind.includes("repeater")) return true;
  return false;
}

function pickLowestShieldsEnemy(
  status: NonNullable<Awaited<ReturnType<typeof getBattleStatus>>>,
  ourSideId: number | undefined,
): { id: string; name: string } | null {
  if (!status.participants || status.participants.length === 0) return null;
  const side = ourSideId ?? status.your_side_id;
  const enemies = status.participants.filter(
    p => side === undefined || p.side_id !== side,
  );
  const boardable = enemies.filter(p => !isNonBoardableParticipant(p as any));
  const source = boardable.length > 0 ? boardable : enemies;
  const nonStation = source.filter(p => {
    const shipClass = (p.ship_class || "").toLowerCase();
    const kind = (p as any).kind || "";
    return shipClass !== "station" && kind.toLowerCase() !== "station";
  });
  const candidates = nonStation;
  if (candidates.length === 0) return null;
  const alive = candidates.filter(p => !p.is_destroyed && (p.player_id || p.username));
  if (alive.length === 0) return null;
  const sorted = alive.sort(
    (a, b) =>
      (a.shield_pct ?? a.shield_percent ?? 100) -
      (b.shield_pct ?? b.shield_percent ?? 100),
  );
  const chosen = sorted[0];
  return {
    id: chosen.player_id || chosen.username || "",
    name: chosen.username || chosen.player_id || "enemy",
  };
}

/**
 * Find the target participant in the battle and return its shield percentage.
 */
function getTargetShieldPct(
  status: NonNullable<Awaited<ReturnType<typeof getBattleStatus>>>,
  targetId: string,
  targetName?: string,
): number | null {
  const participant = status.participants.find(
    p => p.player_id === targetId || p.username === targetId || (targetName ? p.username === targetName : false),
  );
  if (!participant) return null;
  // shield_pct is optional in the API â€” when omitted, treat as 0 (shields depleted)
  const pct = participant.shield_pct ?? participant.shield_percent ?? 0;
  return pct;
}

/**
 * Check if any boarding operation in the battle status is for our target.
 */
function findBoardingOperation(
  status: NonNullable<Awaited<ReturnType<typeof getBattleStatus>>>,
  targetId: string,
): { operation_id: string; phase: string; progress?: string } | null {
  if (!status.boarding || status.boarding.length === 0) return null;
  const op = status.boarding.find(
    b => b.target_id === targetId || b.attacker_id === status.your_target_id,
  );
  if (!op) {
    // If we can't match by target, but there's a boarding operation where attacker matches our ship
    const ourOp = status.boarding[0];
    return {
      operation_id: ourOp.operation_id,
      phase: ourOp.phase,
      progress: ourOp.progress,
    };
  }
  return {
    operation_id: op.operation_id,
    phase: op.phase,
    progress: op.progress,
  };
}

/**
 * The boarding subroutine: open the battle directly (scan + attack + advance to
 * engaged), suppress shields with fire stance until below threshold, then issue
 * the board stance and monitor the boarding operation to completion.
 *
 * This does NOT call engageTarget â€” that function runs fightFreshBattle to total
 * destruction, which would prevent boarding. Instead we replicate the battle-opening
 * and zone-closing logic inline, then interpose the boarding stance when shields are
 * low enough.
 *
  * Returns:
  *   "captured" â€” boarding operation succeeded (target captured)
  *   "target_eliminated" â€” target was destroyed (before, during, or after boarding)
  *   "failed" â€” boarding failed, aborted, or timed out; the caller may re-engage normally
  *   "retreat" â€” hull critical, must flee
  *
  * On "captured", the prize ship may be at the current POI or at the POI where
  * the battle started (battles are system-wide). The caller handles prize recovery.
 */
export async function boardingSubroutine(
  ctx: RoutineContext,
  target: NearbyEntity,
  shieldThreshold: number,
  marinesConfigured: number,
  fleeThreshold: number,
  shieldRechargePct: number,
  cloakOnStart: boolean = false,
): Promise<"captured" | "target_eliminated" | "failed" | "retreat"> {
  const { bot } = ctx;
  if (!target.id) {
    ctx.log("combat", "Boarding: no target ID — aborting");
    return "failed";
  }

  // Defensive guard: creatures and repeaters are not capturable ships. Issuing a
  // board stance against them fails ("creatures are not capturable ships"). Never
  // enter the boarding subroutine for one — let the caller finish with fire stance.
  if (isCreatureTarget(target as any, true) || isRepeaterTarget(target as any) || isNonBoardableParticipant(target as any)) {
    ctx.log("combat", `⚠️ Boarding: ${target.name} is a creature/repeater — cannot board, not a capturable ship`);
    return "failed";
  }

  broadcastBoardingClaim(ctx, target);

  // Check boarding capability
  const canBoard = await checkBoardingCapability(ctx);
  if (!canBoard) {
    ctx.log("combat", "Boarding: ship lacks boarding capability â€” falling back to fire stance");
    return "failed";
  }

  // Detect boarding clamp module for latch strength info (optional)
  const clampInfo = getBoardingClampInfo(bot);
  if (clampInfo.hasClamp) {
    ctx.log("combat", `ðŸ›¸ Boarding: ${clampInfo.moduleName} installed (latch strength: ${clampInfo.latchStrength})`);
  } else {
    ctx.log("combat", `ðŸ›¸ Boarding: ship has boarding capability â€” using configured shield threshold (${shieldThreshold}%)`);
  }

  // Resolve marine commitment
  const fitMarines = await getFitMarineCount(ctx);
  if (fitMarines < 1) {
    ctx.log("combat", "Boarding: no fit marines aboard â€” cannot board");
    return "failed";
  }
  const marines = resolveMarineCommitment(fitMarines, marinesConfigured);
  ctx.log("combat", `Boarding: ${fitMarines} fit marines aboard, committing ${marines} to board stance (threshold: ${shieldThreshold}%)`);

  // â”€â”€ Phase 1: Open the battle directly (scan + attack) â”€â”€
  ctx.log("combat", `âš”ï¸ Boarding: engaging ${target.name}...`);

  // If already in a battle, skip scan/attack and go straight to advance.
  let battleActive = false;
  const preAttackStatus = await getBattleStatus(ctx);
  if (preAttackStatus) {
    battleActive = true;
    ctx.log("combat", `âš”ï¸ Boarding: already in battle with ${target.name} â€” closing to engaged`);
  }

  if (!battleActive) {
    // Scan the target to get ship info (non-fatal if it fails)
    let scanResp = await bot.exec("scan", { target_id: target.id });
    if (scanResp.error) {
      const errMsg = scanResp.error.message.toLowerCase();
      if (errMsg.includes("in_battle") || errMsg.includes("in combat")) {
        ctx.log("combat", `âš”ï¸ Scan revealed battle already active with ${target.name} â€” entering combat directly`);
        battleActive = true;
      } else if (errMsg.includes("invalid_target")) {
        scanResp = await bot.exec("scan", { target_id: target.name });
      }
    }
    if (!scanResp.error && scanResp.result) {
      const s = scanResp.result as Record<string, unknown>;
      const shipType = (s.ship_type as string) || (s.ship as string) || "unknown";
      const faction = (s.faction as string) || target.faction || "unknown";
      ctx.log("combat", `   Scan: ${target.name} â€” ${shipType} | Faction: ${faction}`);
    }

    if (!battleActive) {
      let attackResp = await bot.exec("attack", { target_id: target.id });
      if (attackResp.error) {
        const msg = attackResp.error.message.toLowerCase();
        if (msg.includes("not found") || msg.includes("invalid") || msg.includes("not in")) {
          ctx.log("combat", `Attack with id failed â€” trying name "${target.name}"...`);
          attackResp = await bot.exec("attack", { target_id: target.name });
        }
      }
      if (attackResp.error) {
        const msg = attackResp.error.message.toLowerCase();
        if (msg.includes("not found") || msg.includes("invalid") ||
            msg.includes("no target") || msg.includes("already") || msg.includes("not in")) {
          return "failed";
        }
        // Attack error but maybe a battle was started anyway â€” check
        const postStatus = await getBattleStatus(ctx);
        if (postStatus) {
          battleActive = true;
          ctx.log("combat", `âš”ï¸ Attack errored ("${attackResp.error.message}") but battle is active â€” entering combat`);
        } else {
          ctx.log("error", `Attack failed on ${target.name}: ${attackResp.error.message}`);
          return "failed";
        }
      } else {
        battleActive = true;
      }
    }
  }

  if (!battleActive) {
    // Verify battle is live
    const checkStatus = await getBattleStatus(ctx);
    if (!checkStatus) {
      ctx.log("combat", "Boarding: no active battle after attack â€” target may have been eliminated");
      return "target_eliminated";
    }
  }

   // â”€â”€ Phase 2+3: Suppress shields â†’ close distance â†’ board â†’ monitor â”€â”€
   //
   // User's directive: "as soon as the target is ready to board, we just engage
   // boarding stance. it will get us closer and do things for us."
   //
   // So instead of a rigid advance-to-engaged phase followed by a separate
   // shield-check, we run a single unified loop that:
   //   1. Checks if battle/target ended / hull is critical
   //   2. Checks target shield % â€” if â‰¤ threshold, brace + board IMMEDIATELY
   //      (the board stance itself closes distance, so zone doesn't matter)
   //   3. If shields still high, use fire to suppress + advance to close range
   //   4. Once boarding starts, monitor the operation to completion
   const zoneDirMap: Record<string, number> = { outer: 0, mid: 1, inner: 2, engaged: 3 };

     let boardingActive = false;
    let lastHull = bot.hull;
    let boardStanceIssued = false;
    let lastBoardIssueTime = 0;

    while (bot.state === "running") {
      // Only stop boarding when we have no healthy marines left.
      const fitMarinesCheck = await getFitMarineCount(ctx);
      if (fitMarinesCheck < 1) {
        ctx.log("combat", "Boarding: no fit marines left aboard â€” stopping boarding.");
        await bot.exec("battle", { action: "stance", stance: "fire" });
        return boardStanceIssued ? "captured" : "failed";
      }

      // â”€â”€ Shield/hull replenishment â€” ALWAYS checked every tick, even
      // during active boarding. Items can be used at any time in battle and
      // take 1 tick in addition to stance/movement, so never skip this.
      await bot.refreshShip();
      const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
      if (hullPct <= fleeThreshold) {
        ctx.log("combat", `💀 Boarding: hull critical (${hullPct}%) — FLEEING!`);
        const fled = await emergencyFleeSpam(ctx, `hull at ${hullPct}% during boarding`);
        if (fled) return "retreat";
        return "failed";
      }
      const shieldPctBot = bot.maxShield > 0 ? Math.round((bot.shield / bot.maxShield) * 100) : 100;
      const shieldTopUpPct = shieldRechargePct / 100;
      if (shieldPctBot < shieldTopUpPct * 100) {
        await topUpShields(ctx, shieldTopUpPct);
        await useRepairKits(ctx);
      }

      const status = await getBattleStatus(ctx);
          if (!status) {
            if (boardingActive) {
              ctx.log("combat", `âœ… Boarding: battle ended during active boarding â€” polling for captured prize (up to 8 checks, 3s apart)`);
              await recloakAfterBattle(ctx, cloakOnStart);
              let foundPrize = false;
             for (let prizeTick = 0; prizeTick < 8; prizeTick++) {
               await ctx.sleep(3000);
               const nearbyResult = await getObservationOrNearby(bot);
               const nearbyData = nearbyResult.result;
               const prizes = nearbyData ? getNearbyPrizes(nearbyData) : [];
                const capturedPrize = prizes.find(p =>
                  p.ship_id === target.id && (p.status === "available" || p.status === "claimed")
                ) || prizes.find(p => p.status === "available" || p.status === "claimed");
                if (capturedPrize) {
                  ctx.log("combat", `âœ… Boarding: CAPTURED ${target.name}! (prize found on poll ${prizeTick + 1}: ${capturedPrize.ship_name || capturedPrize.prize_id})`);
                  bot.registerCapturedPrize(capturedPrize.ship_id, capturedPrize.ship_class || target.name, "", capturedPrize.prize_id);
                  foundPrize = true;
                  break;
                }
              ctx.log("combat", `ðŸ›¸ Prize poll ${prizeTick + 1}/8 â€” no prize yet, waiting...`);
              
              await bot.refreshStatus();
              const recoveries = bot.prizeRecoveries;
              const activeRecovery = recoveries.find(r => r.status === "in_transit" || r.status === "claimed");
              if (activeRecovery) {
                ctx.log("combat", `âœ… Boarding: CAPTURED ${target.name}! (active prize recovery: ${activeRecovery.ship_name || activeRecovery.prize_id})`);
                foundPrize = true;
                break;
              }
            }
            
            if (!foundPrize) {
              ctx.log("combat", `âš ï¸ Boarding: prize not visible after 8 polls â€” checking target status`);
              const nearbyResult = await getObservationOrNearby(bot);
              const nearbyData = nearbyResult.result;
              const prizes = nearbyData ? getNearbyPrizes(nearbyData) : [];
              const capturedPrize = prizes.find(p =>
                p.ship_id === target.id && (p.status === "available" || p.status === "claimed")
              ) || prizes.find(p => p.status === "available" || p.status === "claimed");
              if (capturedPrize) {
                ctx.log("combat", `âœ… Boarding: CAPTURED ${target.name}! (prize found in final check)`);
                bot.registerCapturedPrize(capturedPrize.ship_id, capturedPrize.ship_class || target.name, "", capturedPrize.prize_id);
                await recloakAfterBattle(ctx, cloakOnStart);
                return "captured";
              }
              
              const finalStatus = await getBattleStatus(ctx);
              if (finalStatus) {
                const tp = finalStatus.participants.find(p => p.player_id === target.id || p.username === target.name);
                if (tp && tp.is_destroyed) {
                  ctx.log("combat", `âœ… Boarding: battle ended â€” ${target.name} eliminated!`);
                  await recloakAfterBattle(ctx, cloakOnStart);
                  return "target_eliminated";
                }
              }
              
              ctx.log("combat", `âœ… Boarding: CAPTURED ${target.name}! (boarding was active, assuming capture â€” prize may still be spawning)`);
              await recloakAfterBattle(ctx, cloakOnStart);
              return "captured";
            }
            
            if (foundPrize) {
              await recloakAfterBattle(ctx, cloakOnStart);
              return "captured";
            }
             const tracked = Array.from(bot.capturedPrizeTracker.values()).find((cp: any) => cp.ship_id === target.id || cp.ship_class === target.name || cp.battle_id === (bot.currentBattle?.battleId || ""));
            if (tracked) {
              ctx.log("combat", ` Boarding: CAPTURED ${target.name}! (found in local captured prize tracker)`);
              await recloakAfterBattle(ctx, cloakOnStart);
              return "captured";
            }
          } else {
             ctx.log("combat", ` Boarding: battle ended during boarding (local state lost?) — polling for captured prize (up to 8 checks, 3s apart)`);
            let foundPrize2 = false;
            for (let prizeTick = 0; prizeTick < 8; prizeTick++) {
              await ctx.sleep(3000);
              const nearbyResult = await getObservationOrNearby(bot);
              const nearbyData = nearbyResult.result;
              const prizes = nearbyData ? getNearbyPrizes(nearbyData) : [];
              const capturedPrize = prizes.find(p =>
                p.ship_id === target.id && (p.status === "available" || p.status === "claimed")
              ) || prizes.find(p => p.status === "available" || p.status === "claimed");
              if (capturedPrize) {
                 ctx.log("combat", ` Boarding: CAPTURED ${target.name}! (prize found on poll ${prizeTick + 1}: ${capturedPrize.ship_name || capturedPrize.prize_id})`);
                bot.registerCapturedPrize(capturedPrize.ship_id, capturedPrize.ship_class || target.name, "", capturedPrize.prize_id);
                foundPrize2 = true;
                break;
              }
               ctx.log("combat", ` Prize poll ${prizeTick+1}/8 — no prize yet, waiting...`);
              await bot.refreshStatus();
              const recoveries = bot.prizeRecoveries;
              const activeRecovery = recoveries.find(r => r.status === "in_transit" || r.status === "claimed");
              if (activeRecovery) {
                 ctx.log("combat", ` Boarding: CAPTURED ${target.name}! (active prize recovery: ${activeRecovery.ship_name || activeRecovery.prize_id})`);
                foundPrize2 = true;
                break;
              }
            }
            if (foundPrize2) {
              await recloakAfterBattle(ctx, cloakOnStart);
              return "captured";
            }
             const tracked2 = Array.from(bot.capturedPrizeTracker.values()).find((cp: any) => cp.ship_id === target.id || cp.ship_class === target.name || cp.battle_id === (bot.currentBattle?.battleId || ""));
            if (tracked2) {
               ctx.log("combat", ` Boarding: CAPTURED ${target.name}! (found in local captured prize tracker after poll)`);
              await recloakAfterBattle(ctx, cloakOnStart);
              return "captured";
            }

             ctx.log("combat", ` Boarding: battle ended — ${target.name} eliminated!`);
             await recloakAfterBattle(ctx, cloakOnStart);
           }
           return "target_eliminated";
         }






     const damageThisTick = Math.max(0, lastHull - bot.hull);
     lastHull = bot.hull;

      // Check if our target is destroyed or no longer in the battle
      const targetParticipant = status.participants.find(
        p => p.player_id === target.id || p.username === target.name,
      );
      if (!targetParticipant) {
        // Target is no longer in the battle â€” it was captured or eliminated
        // by someone else. Switch to the next eligible enemy so we can
        // continue boarding instead of firing at nothing.
        const nextEnemy = status.participants.find(p => {
          if (p.side_id === status.your_side_id || p.is_destroyed) return false;
          if (p.player_id === target.id || p.username === target.name) return false;
          // NEVER switch a boarding target to a creature/repeater — they are
          // not capturable ships and the board stance would fail.
          if (isNonBoardableParticipant(p as any)) return false;
          const shipClass = (p.ship_class || "").toLowerCase();
          const kind = (p as any).kind || "";
          if (shipClass === "station" || kind.toLowerCase() === "station") return false;
          return true;
        });
        if (nextEnemy) {
          const newTargetName = nextEnemy.username || nextEnemy.player_id || "unknown";
          ctx.log("combat", `ðŸŽ¯ Target ${target.name} no longer in battle â€” switching to ${newTargetName} for boarding`);
          target = { id: nextEnemy.player_id || nextEnemy.username, name: newTargetName } as any;
          await bot.exec("battle", { action: "target", target_id: target.id });
          continue;
        }
        ctx.log("combat", `âœ… No more enemies â€” boarding subroutine complete`);
        await bot.exec("battle", { action: "stance", stance: "fire" });
        return boardStanceIssued ? "captured" : "target_eliminated";
      }
       if (targetParticipant.is_destroyed) {
         ctx.log("combat", `âš ï¸ Boarding: ${target.name} was destroyed before boarding could complete`);
         return "target_eliminated";
       }

       // â”€â”€ Dynamic re-targeting: always board the weakest enemy â”€â”€
       const lowestShieldsEnemy = pickLowestShieldsEnemy(status, status.your_side_id);
       if (lowestShieldsEnemy && (lowestShieldsEnemy.id !== target.id && lowestShieldsEnemy.name !== target.name)) {
         const lowShieldPct = getTargetShieldPct(status, lowestShieldsEnemy.id, lowestShieldsEnemy.name);
         const currentShieldPct = getTargetShieldPct(status, target.id, target.name);
         if (lowShieldPct !== null && currentShieldPct !== null && lowShieldPct < currentShieldPct) {
           const newTargetName = lowestShieldsEnemy.name || "unknown";
           ctx.log("combat", `ðŸŽ¯ Re-targeting to ${newTargetName} (shields ${lowShieldPct}% < ${currentShieldPct}% on ${target.name})`);
           target = { id: lowestShieldsEnemy.id, name: newTargetName } as any;
           await bot.exec("battle", { action: "target", target_id: target.id });
         }
       }

        // â”€â”€ Phase 3: Shield suppression + boarding â”€â”€
       if (!boardingActive) {
         // Check shield percentage â€” BEFORE zone check.
         // If shields are already at/below threshold, brace + board immediately
         // regardless of our zone. The boarding stance auto-closes distance.
         const shieldPct = getTargetShieldPct(status, target.id, target.name);
          // When no boarding clamp is installed, we must wait until shields are completely
          // depleted (0%) before boarding â€” otherwise boarding will fail / not be available.
          // With a boarding clamp, the configured shieldThreshold applies normally.
          const effectiveShieldThreshold = clampInfo.hasClamp ? shieldThreshold : 0;

          if (shieldPct !== null && shieldPct <= effectiveShieldThreshold) {
            ctx.log("combat", `ðŸ›¸ Boarding: ${target.name} shields at ${shieldPct}% (â‰¤ ${effectiveShieldThreshold}%) â€” initiating board stance with ${marines} marines!`);
            
            const boardResp = await bot.exec("battle", {
              action: "stance",
              stance: "board",
              target_id: target.id,
              marines: marines,
            });
             if (boardResp.error) {
               const msg = boardResp.error.message.toLowerCase();
               if (msg.includes("not in battle") || msg.includes("no active battle")) {
                 ctx.log("combat", "âœ… Boarding: battle ended before board stance could be issued");
                 return "target_eliminated";
               }
               const boardRespName = await bot.exec("battle", {
                 action: "stance",
                 stance: "board",
                 target_id: target.name,
                 marines: marines,
               });
               if (boardRespName.error) {
                 const msg2 = boardRespName.error.message.toLowerCase();
                 if (msg2.includes("not in battle") || msg2.includes("no active battle")) {
                   ctx.log("combat", "âœ… Boarding: battle ended before board stance could be issued (name)");
                   return "target_eliminated";
                 }
                 if (msg2.includes("already has a boarding stance transition queued this tick") ||
                     msg2.includes("boarding stance transition queued") ||
                     msg2.includes("already")) {
                   ctx.log("combat", "ðŸ›¸ Boarding: transition already queued â€” switching to passive monitoring");
                    boardingActive = true;
                    lastBoardIssueTime = Date.now();
                    boardStanceIssued = true;
     } else {
                   ctx.log("combat", `âš ï¸ Boarding: failed to issue board stance â€” ${boardRespName.error.message} (${boardResp.error.message}) â€” switching to fire to finish`);
                   await bot.exec("battle", { action: "stance", stance: "fire" });
                   boardingActive = false;
                 }
                } else {
                  ctx.log("combat", `Boarding: board stance issued (via name)! Operation beginning.`);
                  boardingActive = true;
                  lastBoardIssueTime = Date.now();
                  boardStanceIssued = true;
                }
              } else {
                ctx.log("combat", `Boarding: board stance issued! Operation beginning.`);
                boardingActive = true;
                lastBoardIssueTime = Date.now();
                boardStanceIssued = true;
              }
         } else {
          // Shields still high â€” suppress with fire stance.
          // Use fire + advance to close distance and reduce shields.
          // The key: we keep firing ONLY while shields are above threshold.
          // As soon as they drop, the next loop iteration will brace + board.
          const enemyStance = targetParticipant?.stance || "unknown";
          const enemyZone = targetParticipant?.zone || "unknown";
          const ourZone = status.your_zone || "outer";
          ctx.log("combat", `Boarding: Enemy=${enemyStance}/${enemyZone} | Hull=${hullPct}% | Target shields=${shieldPct ?? "unknown"}% (need â‰¤${effectiveShieldThreshold}%) | Dmg=${damageThisTick}`);

          await bot.exec("battle", { action: "stance", stance: "fire" });
          if (ourZone !== "engaged" && zoneDirMap[ourZone] !== undefined && zoneDirMap[ourZone] < 3) {
            const adv = await bot.exec("battle", { action: "advance" });
            if (adv.error) {
              const amsg = adv.error.message.toLowerCase();
              if (amsg.includes("not in battle") || amsg.includes("no active battle")) {
                ctx.log("combat", "âœ… Boarding: battle ended during advance â€” target eliminated!");
                return "target_eliminated";
              }
              ctx.log("combat", `âš ï¸ Advance note: ${adv.error.message}`);
            }
          }
          await ctx.sleep(BOARD_TICK_MS);
        }
      } else {
        // Boarding is active â€” monitor the operation
        if (!boardStanceIssued) {
          ctx.log("combat", `ðŸ›¸ Boarding: waiting for board stance to activate...`);
          await ctx.sleep(BOARD_TICK_MS);
          continue;
        }

      const boardingOp = findBoardingOperation(status, target.id);
      if (boardingOp) {
        ctx.log("combat", `ðŸ›¸ Boarding: operation ${boardingOp.operation_id} â€” phase=${boardingOp.phase} progress=${boardingOp.progress ?? "n/a"}`);
        if (boardingOp.phase === "victory") {
          ctx.log("combat", `âœ… Boarding: CAPTURED ${target.name}!`);
          
           // Switch to the next closest enemy instead of staying locked on the captured ship
           const closerEnemy = status.participants.find(p => {
             if (p.side_id === status.your_side_id || p.is_destroyed) return false;
             if (p.player_id === target.id || p.username === target.name) return false;
             const shipClass = (p.ship_class || "").toLowerCase();
             const kind = (p as any).kind || "";
             if (shipClass === "station" || kind.toLowerCase() === "station") return false;
             return true;
           });
          
          if (closerEnemy) {
            const newTargetName = closerEnemy.username || closerEnemy.player_id || "unknown";
            ctx.log("combat", `ðŸŽ¯ Switching to ${newTargetName} after capturing ${target.name}`);
            target = { id: closerEnemy.player_id || closerEnemy.username, name: newTargetName } as any;
            await bot.exec("battle", { action: "target", target_id: target.id });
            await bot.exec("battle", { action: "stance", stance: "fire" });
            boardingActive = false;
            boardStanceIssued = false;
            return "captured";
          } else {
            // No more enemies â€” battle should end soon
            ctx.log("combat", `âœ… No more enemies after capturing ${target.name} â€” awaiting battle end`);
            await bot.exec("battle", { action: "stance", stance: "fire" });
            boardingActive = false;
            boardStanceIssued = false;
            return "captured";
          }
        }
        if (boardingOp.phase === "defeat" || boardingOp.phase === "withdrawn") {
          ctx.log("combat", `Boarding: operation ${boardingOp.phase} â€” target ${boardingOp.phase === "defeat" ? "resisted" : "withdrawn"}`);
          boardingActive = false;
          boardStanceIssued = false;
        }
      } else {
        // Boarding operation not found in get_battle_status response.
        const ourStanceNow = status.your_stance || "";
        if (ourStanceNow === "board") {
          ctx.log("combat", `ðŸ›¸ Boarding: operation data not in status yet (stance=board) â€” continuing to monitor`);
        } else if (boardStanceIssued) {
          // Transition period: board stance issued but not yet effective on the server.
          // If shields regenerated above threshold during this window, boarding can't
          // proceed — reset to fire stance to suppress shields again.
          const shieldPctNow = getTargetShieldPct(status, target.id, target.name);
          const effectiveShieldThresholdNow = clampInfo.hasClamp ? shieldThreshold : 0;
          if (
            shieldPctNow !== null &&
            effectiveShieldThresholdNow > 0 &&
            shieldPctNow > effectiveShieldThresholdNow &&
            shieldPctNow > 10
          ) {
            ctx.log("combat", `âš ï¸ Boarding: ${target.name} shields regenerated to ${shieldPctNow}% (above ${effectiveShieldThresholdNow}% threshold) — resetting boarding attempt, switching to fire`);
            await bot.exec("battle", { action: "stance", stance: "fire" });
            boardingActive = false;
            boardStanceIssued = false;
            await ctx.sleep(BOARD_TICK_MS);
            continue;
          }

          ctx.log("combat", `Boarding: board stance not yet active (still ${ourStanceNow}) — re-issuing to ensure it takes effect`);
          const targetGone = !targetParticipant || targetParticipant.is_destroyed;
          if (targetGone) {
             const nextEnemy = status.participants.find(p => {
               if (p.side_id === status.your_side_id || p.is_destroyed) return false;
               if (p.player_id === target.id || p.username === target.name) return false;
               const shipClass = (p.ship_class || "").toLowerCase();
               const kind = (p as any).kind || "";
               if (shipClass === "station" || kind.toLowerCase() === "station") return false;
               return true;
             });
            if (nextEnemy) {
              const newTargetName = nextEnemy.username || nextEnemy.player_id || "unknown";
              ctx.log("combat", `ðŸŽ¯ Target ${target.name} captured/eliminated â€” switching to ${newTargetName}`);
              target = { id: nextEnemy.player_id || nextEnemy.username, name: newTargetName } as any;
              await bot.exec("battle", { action: "target", target_id: target.id });
            } else {
              ctx.log("combat", `âœ… No more enemies after ${target.name} â€” boarding subroutine complete`);
              await bot.exec("battle", { action: "stance", stance: "fire" });
              return "captured";
            }
          } else {
            const now = Date.now();
            if (now - lastBoardIssueTime < BOARD_TICK_MS) {
              ctx.log("combat", `Boarding: stance issued ${Math.round(now - lastBoardIssueTime)}ms ago, waiting for server tick before re-issuing`);
              await ctx.sleep(5000);
              continue;
            }
            const boardResp = await bot.exec("battle", {
              action: "stance",
              stance: "board",
              target_id: target.id,
              marines: marines,
            });
            if (boardResp.error) {
              const msg = boardResp.error.message.toLowerCase();
              if (msg.includes("not in battle") || msg.includes("no active battle")) {
                ctx.log("combat", "âœ… Boarding: battle ended during board retry");
                await recloakAfterBattle(ctx, cloakOnStart);
                return "target_eliminated";
              }
              if (msg.includes("already has a boarding stance transition queued this tick") ||
                  msg.includes("boarding stance transition queued") ||
                  msg.includes("already")) {
                ctx.log("combat", `ðŸ›¸ Boarding: transition already queued â€” continuing to monitor`);
                boardingActive = true;
                lastBoardIssueTime = Date.now();
                boardStanceIssued = true;
              } else {
                ctx.log("combat", `âš ï¸ Boarding: re-issue board failed â€” ${boardResp.error.message} â€” switching to fire to finish`);
                await bot.exec("battle", { action: "stance", stance: "fire" });
                boardingActive = false;
                boardStanceIssued = false;
              }
            } else {
              ctx.log("combat", `ðŸ›¸ Boarding: board stance re-issued! Continuing operation.`);
              boardingActive = true;
              lastBoardIssueTime = Date.now();
              boardStanceIssued = true;
            }
            await ctx.sleep(5000);
            continue;
          }
        } else {
          const targetStillAlive = targetParticipant && !targetParticipant.is_destroyed;
          if (!targetStillAlive) {
            ctx.log("combat", `âœ… Boarding: ${target.name} eliminated during operation`);
            return "target_eliminated";
          }
          const shieldPctNow = getTargetShieldPct(status, target.id, target.name);
          const effectiveShieldThresholdNow = clampInfo.hasClamp ? shieldThreshold : 0;
          if (shieldPctNow !== null && shieldPctNow <= effectiveShieldThresholdNow) {
            const now = Date.now();
            if (now - lastBoardIssueTime < BOARD_TICK_MS) {
              ctx.log("combat", `Boarding: stance issued ${Math.round(now - lastBoardIssueTime)}ms ago, waiting for server tick before re-issuing`);
              await ctx.sleep(5000);
              continue;
            }
            ctx.log("combat", `Boarding: shields still low (${shieldPctNow}% â‰¤ ${effectiveShieldThresholdNow}%) — re-issuing board stance`);
            const retryBoard = await bot.exec("battle", {
              action: "stance",
              stance: "board",
              target_id: target.id,
              marines: marines,
            });
              if (retryBoard.error) {
                const msg = retryBoard.error.message.toLowerCase();
                if (msg.includes("not in battle") || msg.includes("no active battle")) {
                  ctx.log("combat", "âœ… Boarding: battle ended during board retry");
                  await recloakAfterBattle(ctx, cloakOnStart);
                  return "target_eliminated";
                }
              if (msg.includes("already") || msg.includes("queued")) {
                ctx.log("combat", `ðŸ›¸ Boarding: board stance already queued â€” monitoring without further retries`);
                boardingActive = true;
                lastBoardIssueTime = Date.now();
                boardStanceIssued = true;
              } else {
                ctx.log("combat", `âš ï¸ Boarding: re-issue board failed â€” ${retryBoard.error.message}`);
              }
            } else {
              ctx.log("combat", `ðŸ›¸ Boarding: board stance re-issued! Continuing operation.`);
              boardingActive = true;
              lastBoardIssueTime = Date.now();
              boardStanceIssued = true;
            }
          } else {
            ctx.log("combat", `Boarding: operation ended, shields at ${shieldPctNow ?? "unknown"}% â€” finishing with fire stance`);
            await bot.exec("battle", { action: "stance", stance: "fire" });
            boardingActive = false;
            boardStanceIssued = false;
          }
        }
      }

      // In-combat repair / shield top-up if needed
      await ctx.sleep(boardStanceIssued ? 5000 : BOARD_TICK_MS);
    }
  }

    await recloakAfterBattle(ctx, cloakOnStart);
    return "failed";
  }

/**
 * Update the captured prize tracker with the actual prize data from get_nearby.
 * This fixes mismatches where the initial ship_captured registration used the
 * pre-capture ship_id instead of the prize's actual ship_id.
 */
function syncCapturedPrizeTracker(bot: Bot, prize: { ship_id?: string; prize_id?: string; ship_class?: string; status?: string }): void {
  if (!prize.ship_id) return;
  const existing = bot.getCapturedPrizeByShipId(prize.ship_id);
  if (!existing && !prize.prize_id) return;
  if (existing && existing.prize_id) {
    if (prize.status === "claimed" || prize.status === "in_transit") {
      bot.markPrizeClaimVerified(prize.ship_id);
    }
    return;
  }
  bot.registerCapturedPrize(prize.ship_id, prize.ship_class || "", "", prize.prize_id);
  if (prize.status === "claimed" || prize.status === "in_transit") {
    bot.markPrizeClaimVerified(prize.ship_id);
  }
}

/**
 * Check if a prize recovery is still present at the current POI via get_nearby.
 */
async function isPrizeStillAtPoi(ctx: RoutineContext, recovery: { prize_id: string; ship_id?: string; ship_class?: string }): Promise<boolean> {
  const { bot } = ctx;
  const nearbyResult = await getObservationOrNearby(bot);
  const nearbyData = nearbyResult.result;
  if (!nearbyData) return false;

  const prizes = getNearbyPrizes(nearbyData);
  const match = prizes.find(p => p.prize_id === recovery.prize_id || p.ship_id === recovery.ship_id);
  if (match) {
    syncCapturedPrizeTracker(bot, match);
  }
  return !!match;
}

const SERVICED_PRIZE_CACHE_TTL_MS = 60 * 1000;
const servicedPrizeCache = new Map<string, number>();

async function refuelSelfAfterPrize(ctx: RoutineContext, transferredFuel: number): Promise<void> {
  const { bot } = ctx;

  await bot.refreshShip();
  const deficit = Math.max(0, bot.maxFuel - bot.fuel);
  if (deficit <= 0) {
    ctx.log("trade", "Self-refuel: ship already full â€” no refuel needed");
    return;
  }

  const targetAdd = transferredFuel > 0
    ? Math.ceil(transferredFuel / 100) * 100
    : Math.ceil(deficit / 100) * 100;
  const actualAdd = Math.min(targetAdd, deficit);
  if (actualAdd <= 0) return;

  const cellsNeeded = Math.ceil(actualAdd / 100);

  if (bot.docked) {
    const cellTypes = ["military_fuel_cell", "premium_fuel_cell", "fuel_cell"];
    let withdrawn = 0;

    for (const cellId of cellTypes) {
      if (withdrawn >= cellsNeeded) break;
      const remaining = cellsNeeded - withdrawn;
      const wResp = await bot.exec("storage", {
        action: "withdraw",
        target: "faction",
        item_id: cellId,
        quantity: remaining,
      });
      if (!wResp.error) {
        ctx.log("trade", `Self-refuel: withdrew ${remaining} ${cellId} from faction storage`);
        withdrawn += remaining;
        break;
      }
    }

    if (withdrawn <= 0) {
      ctx.log("trade", "Self-refuel: no fuel cells available in faction storage");
      return;
    }

    await bot.refreshCargo();

    for (let i = 0; i < withdrawn && bot.state === "running"; i++) {
      const rResp = await bot.exec("refuel");
      if (rResp.error) {
        ctx.log("error", `Self-refuel: refuel failed at cell ${i + 1}/${withdrawn}: ${rResp.error.message}`);
        break;
      }
      await bot.refreshShip();
      if (bot.fuel >= bot.maxFuel) break;
    }

    ctx.log("trade", `Self-refuel complete: added ${actualAdd} fuel (${withdrawn} cells)`);
    return;
  }

  ctx.log("trade", "Self-refuel: not docked â€” attempting refuel from cargo fuel cells");
  await bot.refreshCargo();
  const cargoCells = bot.inventory
    .filter((i) => ["military_fuel_cell", "premium_fuel_cell", "fuel_cell"].includes(i.itemId))
    .reduce((s, i) => s + (i.quantity || 0), 0);

  if (cargoCells <= 0) {
    ctx.log("trade", "Self-refuel: no cargo fuel cells available while undocked â€” skipping");
    return;
  }

  for (let i = 0; i < cellsNeeded && bot.state === "running"; i++) {
    const rResp = await bot.exec("refuel");
    if (rResp.error) {
      ctx.log("error", `Self-refuel: refuel failed at cell ${i + 1}/${cellsNeeded}: ${rResp.error.message}`);
      break;
    }
    await bot.refreshShip();
    if (bot.fuel >= bot.maxFuel) break;
  }

  ctx.log("trade", `Self-refuel complete from cargo: added up to ${actualAdd} fuel`);
}

/**
 * Service a prize (refuel/repair) via spacemolt_salvage service_prize.
 */
async function servicePrize(ctx: RoutineContext, recovery: { prize_id: string; ship_id?: string; ship_class?: string }, action: "refuel" | "repair" | "stop" | "resume" | "redirect", target?: string, quantity?: number): Promise<boolean> {
  const { bot } = ctx;
  const cacheKey = `${recovery.prize_id}|${action}`;
  const cached = servicedPrizeCache.get(cacheKey);
  if (cached && Date.now() - cached < SERVICED_PRIZE_CACHE_TTL_MS) {
    return true;
  }

  if (action === "refuel") {
    const fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
    if (fuelPct < 50) {
      ctx.log("combat", `ServicePrize: ship fuel at ${fuelPct}% â€” topping up before prize refuel`);
      await acquireFuelCellsAndRefuel(ctx);
    }
  }

  const payload: Record<string, unknown> = {
    id: recovery.prize_id,
    service_action: action,
  };
  if (target) payload.target = target;
  if (quantity !== undefined) payload.quantity = quantity;

  const resp = await bot.exec("service_prize", payload);
  if (resp.error) {
    const msg = resp.error.message.toLowerCase();
    if (msg.includes("not found") || msg.includes("invalid") || msg.includes("no prize")) {
      ctx.log("combat", `ServicePrize: prize not found (${recovery.prize_id}) â€” may have left`);
      return false;
    }
    if (msg.includes("fuel_full")) {
      ctx.log("combat", `âœ… Prize ${recovery.ship_class || recovery.prize_id} already fully fueled`);
      servicedPrizeCache.set(cacheKey, Date.now());
      return true;
    }
    if (msg.includes("insufficient_resources") && action === "refuel") {
      ctx.log("combat", `ServicePrize: insufficient resources to refuel prize â€” topping up ship fuel first`);
      await acquireFuelCellsAndRefuel(ctx);
      const retry = await bot.exec("service_prize", payload);
      if (!retry.error) {
        servicedPrizeCache.set(cacheKey, Date.now());
        ctx.log("combat", `âœ… Prize ${recovery.ship_class || recovery.prize_id} serviced (${action}) after refueling ship`);
        const retryResult = retry.result as Record<string, unknown> | undefined;
        const transferred = Math.abs((retryResult?.fuel as number) || (retryResult?.quantity as number) || 0);
        await refuelSelfAfterPrize(ctx, transferred);
        return true;
      }
      const retryMsg = retry.error.message.toLowerCase();
      if (retryMsg.includes("fuel_full")) {
        ctx.log("combat", `âœ… Prize ${recovery.ship_class || recovery.prize_id} already fully fueled (retry)`);
        servicedPrizeCache.set(cacheKey, Date.now());
        return true;
      }
      ctx.log("error", `ServicePrize retry failed (${action}): ${retry.error.message}`);
      return false;
    }
    if (msg.includes("another action is already pending") || msg.includes("already pending")) {
      ctx.log("combat", `ServicePrize: action already pending â€” waiting before retry`);
      await ctx.sleep(3000);
      const retry = await bot.exec("service_prize", payload);
      if (!retry.error) {
        servicedPrizeCache.set(cacheKey, Date.now());
        ctx.log("combat", `âœ… Prize ${recovery.ship_class || recovery.prize_id} serviced (${action}) after pending wait`);
        const retryResult = retry.result as Record<string, unknown> | undefined;
        const transferred = Math.abs((retryResult?.fuel as number) || (retryResult?.quantity as number) || 0);
        await refuelSelfAfterPrize(ctx, transferred);
        return true;
      }
      const retryMsg = retry.error.message.toLowerCase();
      if (retryMsg.includes("fuel_full")) {
        ctx.log("combat", `âœ… Prize ${recovery.ship_class || recovery.prize_id} already fully fueled (pending retry)`);
        servicedPrizeCache.set(cacheKey, Date.now());
        return true;
      }
      if (retryMsg.includes("insufficient_resources") && action === "refuel") {
        ctx.log("combat", `ServicePrize: insufficient resources after pending wait â€” topping up ship fuel`);
        await acquireFuelCellsAndRefuel(ctx);
        const retry2 = await bot.exec("service_prize", payload);
        if (!retry2.error) {
          servicedPrizeCache.set(cacheKey, Date.now());
          ctx.log("combat", `âœ… Prize ${recovery.ship_class || recovery.prize_id} serviced (${action}) after refueling ship`);
          const retry2Result = retry2.result as Record<string, unknown> | undefined;
          const transferred = Math.abs((retry2Result?.fuel as number) || (retry2Result?.quantity as number) || 0);
          await refuelSelfAfterPrize(ctx, transferred);
          return true;
        }
      }
      ctx.log("error", `ServicePrize pending retry failed (${action}): ${retry.error.message}`);
      return false;
    }
    ctx.log("error", `ServicePrize failed (${action}): ${resp.error.message}`);
    return false;
  }

  servicedPrizeCache.set(cacheKey, Date.now());
  ctx.log("combat", `âœ… Prize ${recovery.ship_class || recovery.prize_id} serviced (${action})`);

  if (action === "refuel") {
    const result = resp.result as Record<string, unknown> | undefined;
    const transferred = Math.abs((result?.fuel as number) || (result?.quantity as number) || quantity || 0);
    await refuelSelfAfterPrize(ctx, transferred);
  }

  return true;
}

/**
 * Service any stalled prizes at the current POI.
 * Checks get_nearby for prizes with wait_reason set and attempts to fix them.
 * The game enforces ownership â€” service_prize will fail if the prize isn't ours.
 */
async function serviceAnyStalledPrizes(ctx: RoutineContext, nearbyData?: unknown): Promise<void> {
  const { bot } = ctx;
  const result = nearbyData ?? (await getObservationOrNearby(bot)).result;
  if (!result) return;
  const prizes = getNearbyPrizes(result);
  for (const prize of prizes) {
    if (!prize.wait_reason) continue;
    if (bot.state !== "running") break;

    ctx.log("combat", `ðŸ›¸ Prize ${prize.ship_name || prize.prize_id} stalled at ${bot.poi} (${prize.wait_reason}) â€” attempting service`);

    if (prize.wait_reason === "no_fuel") {
      await servicePrize(ctx, prize, "refuel");
    } else if (prize.wait_reason === "incapacitated") {
      ctx.log("combat", `Prize incapacitated â€” cannot auto-fix`);
    } else if (prize.wait_reason === "destination_missing") {
      ctx.log("combat", `Prize destination missing â€” cannot auto-fix`);
    } else if (prize.wait_reason === "no_route") {
      ctx.log("combat", `Prize has no route â€” cannot auto-fix`);
    } else if (prize.wait_reason === "manual_stop") {
      await servicePrize(ctx, prize, "resume");
    }
  }
}

// â”€â”€ Prize Recovery â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// After a successful boarding capture, the prize ship remains at the current
// POI until claimed. The bot must be at the same POI (out of combat), then
// issue spacemolt_salvage(claim_prize, ...) with a destination station base ID.
// The prize then autonomously travels to the destination and appears in
// get_status().prize_recoveries with status "in_transit".

/**
 * Extract intact prize ships from a get_nearby / observation result.
 * Prizes appear in the `nearby_prizes` array of the get_nearby response.
 */
function getNearbyPrizes(result: unknown): PrizeInfo[] {
  if (!result || typeof result !== "object") return [];
  const r = result as Record<string, unknown>;
  const prizesFromPrizes = Array.isArray(r.prizes) ? r.prizes : [];
  const prizesFromNearby = Array.isArray(r.nearby_prizes) ? r.nearby_prizes : [];
  const prizesRaw = prizesFromPrizes.length > 0 ? prizesFromPrizes : prizesFromNearby;
  if (!prizesRaw || !Array.isArray(prizesRaw)) return [];

  return prizesRaw.map(p => ({
    prize_id: p.prize_id as string,
    actor_id: p.actor_id as string,
    ship_id: p.ship_id as string,
    ship_class: p.ship_class as string,
    ship_name: p.ship_name as string | undefined,
    status: (p.status as PrizeInfo["status"]) || "available",
    hull: p.hull as number,
    max_hull: p.max_hull as number,
    shield: p.shield as number,
    max_shield: p.max_shield as number,
    in_combat: p.in_combat as boolean,
    wait_reason: p.wait_reason as PrizeInfo["wait_reason"] | undefined,
  }));
}

/**
 * Find a station base ID to use as the prize recovery destination.
 *
 * When boarding mode is enabled and a `boardingPrizeDestination` is set on the
 * patrol profile, that station is used instead of the global `homeStation`.
 * This lets the boarding hunter send captured prizes to a nearby station
 * rather than crossing the galaxy to the home base.
 *
 * The destination is almost never in the current system, so we resolve it
 * from the global mapStore to get its `base_id`. claim_prize requires the
 * `base_id`, not the POI `id`.
 *
 * IMPORTANT: The destination may be stored as "system|poi" (e.g. "arneb|a356fc2c...").
 * We must extract the poi part BEFORE matching, otherwise the `|` breaks the lookup
 * and we return the raw string which claim_prize rejects.
 */
async function findDestinationBaseId(ctx: RoutineContext, settings: ReturnType<typeof getHunterSettings>): Promise<string | null> {
  const destination = settings.boardingEnabled && settings.boardingPrizeDestination
    ? settings.boardingPrizeDestination
    : (settings.homeStation || "");
  if (!destination) return null;

  // Handle "system|poi" format â€” extract the poi part for lookup
  const homePoi = destination.includes("|") ? destination.split("|")[1] : destination;
  const lowerHomePoi = homePoi.toLowerCase();

  // Resolve from mapStore (home station is global, not local)
  const allSystems = mapStore.getAllSystems();
  for (const [sysId, sys] of Object.entries(allSystems)) {
    for (const poi of sys.pois) {
      const travelId = poi.base_id || poi.id;
      if (
        travelId.toLowerCase() === lowerHomePoi ||
        poi.id.toLowerCase() === lowerHomePoi ||
        poi.base_id?.toLowerCase() === lowerHomePoi ||
        (poi.base_name && poi.base_name.toLowerCase().includes(lowerHomePoi.replace(/_/g, " "))) ||
        (poi.name && poi.name.toLowerCase().includes(lowerHomePoi.replace(/_/g, " ")))
      ) {
        return poi.base_id || poi.id;
      }
    }
  }

  // If we couldn't resolve it, return the raw setting as a last resort
  // (it might already be a base_id)
  return destination;
}

/**
 * Search all POIs in the current system for a prize matching the given ship_id
 * (if provided), or any available prize. When found, claim it with a destination
 * station.
 *
 * Battles are system-wide, so a captured prize may appear at a different POI
 * than where the bot is currently located.
 */
async function findAndClaimPrizeAcrossSystem(ctx: RoutineContext, settings: ReturnType<typeof getHunterSettings>, knownShipId?: string): Promise<boolean> {
  const { bot } = ctx;
  const destBaseId = await findDestinationBaseId(ctx, settings);
  if (!destBaseId) {
    ctx.log("combat", "FindPrize: no destination station found â€” cannot claim prize");
    return false;
  }

  const { pois } = await getSystemInfo(ctx);
  if (!pois || pois.length === 0) {
    ctx.log("combat", "FindPrize: no POIs found in current system");
    return false;
  }

  // Exclude stations from the POI search
  const searchPois = pois.filter(p => !isStationPoi(p));
  if (searchPois.length === 0) return false;

  // If we're already at a POI, check it first before traveling
  const currentPoiMatch = searchPois.find(p => p.id === bot.poi || p.name === bot.poi);
  const orderedPois = currentPoiMatch ? [currentPoiMatch, ...searchPois.filter(p => p !== currentPoiMatch)] : searchPois;

  for (const poi of orderedPois) {
    if (bot.state !== "running") return false;

    // Travel to this POI if not already there
    if (bot.poi !== poi.id) {
      ctx.log("travel", `ðŸ” FindPrize: searching for prize at ${poi.name}...`);
      const travelResp = await bot.exec("travel", { target_poi: poi.id });
      if (travelResp.error && !travelResp.error.message.includes("already")) {
        ctx.log("combat", `FindPrize: could not travel to ${poi.name}: ${travelResp.error.message}`);
        continue;
      }
      await ctx.sleep(2000);
    }

    // Check for prizes at this POI
    const nearbyResult = await getObservationOrNearby(bot);
    const nearbyData = nearbyResult.result;
    if (!nearbyData) continue;

      const prizes = getNearbyPrizes(nearbyData);
      
      // First check for prizes matching our captured prize tracker.
      // A prize with status="claimed" but no wait_reason is freshly claimed
      // and hasn't appeared in get_status prize_recoveries yet â€” claim it.
      // A prize with status="claimed" AND a wait_reason is already claimed
      // and stalled (e.g. no_fuel) â€” skip it to avoid re-issuing claim_prize.
      let availablePrize = prizes.find(p => {
        const match = bot.findCapturedPrizeMatch(p);
        return match && (p.status === "available" || (p.status === "claimed" && !p.wait_reason));
      });

      // Fall back to knownShipId match
      if (!availablePrize && knownShipId) {
        availablePrize = prizes.find(p =>
          (p.status === "available" || (p.status === "claimed" && !p.wait_reason)) &&
          p.ship_id === knownShipId,
        );
      }

      if (!availablePrize) {
        continue;
      }

      if (availablePrize) {
        ctx.log("combat", `ðŸ›¸ FindPrize: found prize ${availablePrize.ship_name || availablePrize.prize_id} at ${poi.name}!`);
        
        const trackedMatch = bot.findCapturedPrizeMatch(availablePrize);
        if (trackedMatch) {
          ctx.log("combat", `ðŸ›¸ FindPrize: matched tracked capture ship_id=${trackedMatch.ship_id}`);
        }

        // NOTE: Cannot refuel before claiming â€” only the claimant can service a prize,
        // and claiming sends it off immediately. We verify post-claim via get_nearby.

        const claimResp = await bot.exec("claim_prize", {
          id: availablePrize.prize_id,
          target: destBaseId,
          crew_disposition: "aboard",
        });

       if (claimResp.error) {
         const msg = claimResp.error.message.toLowerCase();
         if (msg.includes("no prize") || msg.includes("not found") || msg.includes("invalid")) {
           ctx.log("combat", `FindPrize: prize not claimable (${claimResp.error.message}) â€” may already be claimed`);
           continue;
         }
         ctx.log("error", `FindPrize: claim failed: ${claimResp.error.message}`);
         continue;
       }

       // VERIFY: Check get_nearby to confirm the prize is now claimed/in_transit
       await ctx.sleep(2000);
       const verifyResult = await getObservationOrNearby(bot);
       const verifyData = verifyResult.result;
       if (verifyData) {
         const verifyPrizes = getNearbyPrizes(verifyData);
         const verifyPrize = verifyPrizes.find(p => p.prize_id === availablePrize.prize_id || p.ship_id === availablePrize.ship_id);
          if (verifyPrize) {
            const newStatus = verifyPrize.status;
            if (newStatus === "claimed" || newStatus === "in_transit") {
              // If claimed but immediately stalled, don't report success
              if (newStatus === "claimed" && verifyPrize.wait_reason) {
                ctx.log("combat", `âš ï¸ FindPrize: prize verified as claimed but stalled (${verifyPrize.wait_reason}) â€” needs servicing`);
                if (verifyPrize.ship_id && verifyPrize.prize_id) {
                  const existing = bot.getCapturedPrizeByShipId(verifyPrize.ship_id);
                  if (existing) {
                    bot.registerCapturedPrize(verifyPrize.ship_id, verifyPrize.ship_class || existing.ship_class, existing.battle_id, verifyPrize.prize_id);
                  }
                }
                continue;
              }
              ctx.log("combat", `âœ… Prize ${availablePrize.ship_name || availablePrize.prize_id} verified as ${newStatus} via get_nearby!`);
             
             // Update the tracker
             if (verifyPrize.ship_id && verifyPrize.prize_id) {
               const existing = bot.getCapturedPrizeByShipId(verifyPrize.ship_id);
               if (existing) {
                 bot.registerCapturedPrize(verifyPrize.ship_id, verifyPrize.ship_class || existing.ship_class, existing.battle_id, verifyPrize.prize_id);
               }
             }
             
             return true;
             } else if (newStatus === "available") {
               ctx.log("combat", `âš ï¸ FindPrize: prize still shows as "available" after claim (verification lag) â€” treating as success`);
               if (verifyPrize.ship_id && verifyPrize.prize_id) {
                 const existing = bot.getCapturedPrizeByShipId(verifyPrize.ship_id);
                 if (existing) {
                   bot.registerCapturedPrize(verifyPrize.ship_id, verifyPrize.ship_class || existing.ship_class, existing.battle_id, verifyPrize.prize_id);
                 }
               }
               return true;
             }
          }
        }

        ctx.log("combat", `âš ï¸ FindPrize: prize not visible after claim â€” cannot verify`);
        continue;
      }
   }

  return false;
}

/**
 * Attempt to claim a prize at the current POI.
 *
 * After a successful boarding, the prize ship should be at the same POI,
 * out of combat. This function finds the prize in nearby_prizes, determines
 * a destination station, and calls claim_prize to send the prize recovering
 * to that station.
 *
 * When requireTrackerMatch is false (default true), any available/claimed
 * prize at the current POI will be claimed. The game enforces ownership.
 *
 * Returns true if the prize was claimed, false otherwise.
 */
async function claimPrizeAtCurrentPoi(ctx: RoutineContext, settings: ReturnType<typeof getHunterSettings>, requireTrackerMatch: boolean = true, specificPrize?: PrizeInfo): Promise<boolean> {
  const { bot } = ctx;

  // Need to be out of combat to claim a prize
  const battle = await getBattleStatus(ctx);
  if (battle) {
    ctx.log("combat", "ClaimPrize: still in battle â€” cannot claim prize yet");
    return false;
  }

  // Scan nearby for prizes
  const nearbyResult = await getObservationOrNearby(bot);
  const nearbyData = nearbyResult.result;
  if (!nearbyData) {
    ctx.log("combat", "ClaimPrize: no nearby data â€” cannot check for prizes");
    return false;
  }

  const prizes = getNearbyPrizes(nearbyData);
  
  let availablePrize: PrizeInfo | undefined;

  if (specificPrize) {
    availablePrize = specificPrize;
  } else if (requireTrackerMatch) {
    // Only claim prizes matching our captured ship tracker.
    // A prize with status="claimed" but no wait_reason is freshly claimed and
    // hasn't appeared in get_status prize_recoveries yet â€” claim it to assign a
    // destination. But a prize with status="claimed" AND a wait_reason is
    // already claimed and stalled (e.g. no_fuel) â€” re-issuing claim_prize is
    // idempotent and does nothing, so skip it to avoid an infinite loop.
    availablePrize = prizes.find(p => {
      const match = bot.findCapturedPrizeMatch(p);
      return match && (p.status === "available" || (p.status === "claimed" && !p.wait_reason));
    });
    
    if (!availablePrize) {
      if (prizes.length > 0) {
        ctx.log("combat", `ClaimPrize: found ${prizes.length} prize(s) but none match captured ship tracker`);
      }
      return false;
    }
  } else {
    // Claim any available prize, or a claimed prize without a wait_reason
    availablePrize = prizes.find(p => p.status === "available" || (p.status === "claimed" && !p.wait_reason));
    if (!availablePrize) {
      return false;
    }
  }
  
  // Log if this prize matches a tracked capture
  const trackedMatch = bot.findCapturedPrizeMatch(availablePrize);
  if (trackedMatch) {
    ctx.log("combat", `ðŸ›¸ ClaimPrize: matched tracked capture ship_id=${trackedMatch.ship_id} prize_id=${availablePrize.prize_id}`);
  }

  // Find a destination station
  const destBaseId = await findDestinationBaseId(ctx, settings);
  if (!destBaseId) {
    ctx.log("combat", "ClaimPrize: no destination station found to send prize to");
    return false;
  }

  ctx.log("combat", `ðŸ›¸ Claiming prize ${availablePrize.ship_name || availablePrize.prize_id} â†’ destination: ${destBaseId}`);

  // NOTE: Cannot refuel before claiming â€” only the claimant can service a prize,
  // and claiming sends it off immediately. We verify post-claim via get_nearby.

  const claimResp = await bot.exec("claim_prize", {
    id: availablePrize.prize_id,
    target: destBaseId,
    crew_disposition: "aboard",
  });

  if (claimResp.error) {
    const msg = claimResp.error.message.toLowerCase();
    if (msg.includes("no prize") || msg.includes("not found") || msg.includes("invalid")) {
      ctx.log("combat", `ClaimPrize: prize not claimable (${claimResp.error.message}) â€” may already be claimed`);
      return false;
    }
    if (msg.includes("rate limit") || msg.includes("retry")) {
      ctx.log("combat", `ClaimPrize: rate limited â€” will retry next tick`);
      return false;
    }
    ctx.log("error", `ClaimPrize failed: ${claimResp.error.message}`);
    return false;
  }

  // VERIFY: Check get_nearby to confirm the prize is now claimed/in_transit
  await ctx.sleep(2000);
  const verifyResult = await getObservationOrNearby(bot);
  const verifyData = verifyResult.result;
  if (verifyData) {
    const verifyPrizes = getNearbyPrizes(verifyData);
    const verifyPrize = verifyPrizes.find(p => p.prize_id === availablePrize.prize_id || p.ship_id === availablePrize.ship_id);
    if (verifyPrize) {
      const newStatus = verifyPrize.status;
      if (newStatus === "claimed" || newStatus === "in_transit") {
        // If the prize is claimed but immediately stalled (e.g. no_fuel),
        // don't report success â€” the recovery isn't progressing. Return false
        // so recoverPrize services it directly instead of looping on re-claim.
        if (newStatus === "claimed" && verifyPrize.wait_reason) {
          ctx.log("combat", `âš ï¸ ClaimPrize: prize verified as claimed but stalled (${verifyPrize.wait_reason}) â€” needs servicing`);
          // Still update the tracker with the confirmed prize_id
          if (verifyPrize.ship_id && verifyPrize.prize_id) {
            const existing = bot.getCapturedPrizeByShipId(verifyPrize.ship_id);
            if (existing) {
              bot.registerCapturedPrize(verifyPrize.ship_id, verifyPrize.ship_class || existing.ship_class, existing.battle_id, verifyPrize.prize_id);
            }
          }
          return false;
        }
        ctx.log("combat", `âœ… Prize ${availablePrize.ship_name || availablePrize.prize_id} verified as ${newStatus} via get_nearby!`);
        
        // Update the tracker with the confirmed prize_id
        if (verifyPrize.ship_id && verifyPrize.prize_id) {
          const existing = bot.getCapturedPrizeByShipId(verifyPrize.ship_id);
          if (existing) {
            bot.registerCapturedPrize(verifyPrize.ship_id, verifyPrize.ship_class || existing.ship_class, existing.battle_id, verifyPrize.prize_id);
          }
        }
        
        return true;
      } else if (newStatus === "available") {
        ctx.log("combat", `âš ï¸ ClaimPrize: prize still shows as "available" after claim command (verification lag) â€” treating as success`);
        // Update the tracker with the confirmed prize_id if visible
        if (verifyPrize.ship_id && verifyPrize.prize_id) {
          const existing = bot.getCapturedPrizeByShipId(verifyPrize.ship_id);
          if (existing) {
            bot.registerCapturedPrize(verifyPrize.ship_id, verifyPrize.ship_class || existing.ship_class, existing.battle_id, verifyPrize.prize_id);
          }
        }
        return true;
      }
    }
  }

  ctx.log("combat", `âš ï¸ ClaimPrize: prize not visible after claim â€” cannot verify`);

  // FALLBACK: Check get_status prize_recoveries to confirm the claim worked
  const statusResp = await bot.exec("get_status");
  if (!statusResp.error && statusResp.result && typeof statusResp.result === "object") {
    const statusRecoveries = (statusResp.result as Record<string, unknown>)?.prize_recoveries as Array<Record<string, unknown>> | undefined;
    const statusRecovery = statusRecoveries?.find((pr: Record<string, unknown>) => (pr.prize_id as string) === availablePrize.prize_id || (pr.ship_id as string) === availablePrize.ship_id);
    if (statusRecovery && (statusRecovery.status === "claimed" || statusRecovery.status === "in_transit")) {
      ctx.log("combat", `âœ… Prize ${availablePrize.ship_name || availablePrize.prize_id} verified as ${statusRecovery.status} via get_status!`);
      const recoveryShipId = statusRecovery.ship_id as string | undefined;
      const recoveryPrizeId = statusRecovery.prize_id as string | undefined;
      const recoveryShipClass = statusRecovery.ship_class as string | undefined;
      if (recoveryShipId && recoveryPrizeId) {
        const existing = bot.getCapturedPrizeByShipId(recoveryShipId);
        if (existing) {
          bot.registerCapturedPrize(recoveryShipId, recoveryShipClass || existing.ship_class, existing.battle_id, recoveryPrizeId);
        }
      }
      return true;
    }
  }

  return false;
}

/**
 * After a boarding capture, attempt to claim the prize and monitor its
 * recovery state until it reaches a terminal state.
 *
 * Battles are system-wide, so the prize ship may be at a different POI than
 * where the bot is currently located. This function searches all system POIs
 * for the prize if it's not at the current POI.
 *
 * Terminal states: delivered, destroyed, expired, recaptured.
 * Non-terminal states: available, claimed, in_transit.
 *
 * Returns true if the prize was successfully delivered, false otherwise.
 */
async function recoverPrize(ctx: RoutineContext, settings: ReturnType<typeof getHunterSettings>, knownShipId?: string): Promise<boolean> {
  const { bot } = ctx;
  const maxWaitTicks = 30;
  let waitTick = 0;

  bot.pruneStaleCapturedPrizes();

  while (bot.state === "running" && waitTick < maxWaitTicks) {
    waitTick++;

    await bot.refreshStatus();
    const recoveries = bot.prizeRecoveries;

    // Defensive: if we are still pinned in a battle whose only remaining enemies
    // are stations/creatures/repeaters (e.g. a fleeing attempt failed, or a
    // creature like Blanket re-joined the fight), break off so prize claims can
    // proceed. Without this the claim loop below spins forever while the
    // indestructible station keeps the battle active.
    const battleCheck = await getBattleStatus(ctx);
    if (battleCheck) {
      const threats = (battleCheck.participants || []).filter(p => {
        if (p.side_id === battleCheck.your_side_id || p.is_destroyed) return false;
        if (isNonBoardableParticipant(p as any)) return false;
        const shipClass = (p.ship_class || "").toLowerCase();
        const kind = (p as any).kind || "";
        return shipClass !== "station" && kind.toLowerCase() !== "station";
      });
      if (threats.length === 0) {
        ctx.log("combat", `RecoverPrize: still in battle with only station/creature enemies — fleeing to unlock prize claim (tick ${waitTick}/${maxWaitTicks})`);
        await retreatFromStronghold(ctx, settings);
        continue;
      }
    }

    // PHASE 1: Claim every available prize at the current POI.
    // Keep looping until get_nearby reports NO available prizes,
    // so we never leave a prize behind because a single claim attempt
    // failed (e.g. "Another action is already pending").
    const nearbyResult = await getObservationOrNearby(bot);
    const nearbyData = nearbyResult.result;
    if (nearbyData) {
      const nearbyPrizes = getNearbyPrizes(nearbyData);
      const availablePrizes = nearbyPrizes.filter(
        p => p.status === "available" || (p.status === "claimed" && !p.wait_reason),
      );

      if (availablePrizes.length > 0) {
        for (const prize of availablePrizes) {
          if (bot.state !== "running") return false;

          const trackedMatch = bot.findCapturedPrizeMatch(prize);
          if (!trackedMatch && !knownShipId && prize.status === "available") {
            ctx.log("combat", `ðŸ›¸ RecoverPrize: found untracked available prize ${prize.ship_name || prize.prize_id} â€” claiming`);
            const claimed = await claimPrizeAtCurrentPoi(ctx, settings, false, prize);
            if (claimed) {
              ctx.log("combat", `ðŸ† Untracked prize ${prize.ship_name || prize.prize_id} claimed`);
              if (prize.ship_id && prize.prize_id) {
                bot.registerCapturedPrize(prize.ship_id, prize.ship_class || "", "", prize.prize_id);
              }
            }
            await ctx.sleep(2000);
            continue;
          }

          if (trackedMatch || knownShipId) {
            if (prize.status === "claimed") {
              const verifyEntry = trackedMatch || (knownShipId ? bot.getCapturedPrizeByShipId(knownShipId) : undefined);
              if (verifyEntry) bot.markPrizeClaimVerified(verifyEntry.ship_id);
            }
            ctx.log("combat", `ðŸ›¸ RecoverPrize: attempting claim for ${prize.ship_name || prize.prize_id} (status=${prize.status})`);
            const claimed = await claimPrizeAtCurrentPoi(ctx, settings, true, prize);
            if (claimed) {
              ctx.log("combat", `ðŸ† RecoverPrize: prize ${prize.ship_name || prize.prize_id} claimed successfully`);
              if (prize.ship_id && prize.prize_id) {
                const existing = bot.getCapturedPrizeByShipId(prize.ship_id);
                if (existing) {
                  bot.registerCapturedPrize(prize.ship_id, prize.ship_class || existing.ship_class, existing.battle_id, prize.prize_id);
                }
              }
            }
            await ctx.sleep(2000);
          }
        }

        await bot.refreshStatus();
        const updatedRecoveries = bot.prizeRecoveries;
        const hasActiveRecovery = updatedRecoveries.some(r => {
          const entry = bot.capturedPrizeTracker.get(r.ship_id) || (r.prize_id ? bot.capturedPrizeTracker.get(r.prize_id) : undefined);
          return entry && (r.status === "in_transit" || r.status === "claimed");
        });

        if (hasActiveRecovery) {
          ctx.log("combat", "RecoverPrize: prize claimed, waiting for it to leave POI...");
          await ctx.sleep(5000);
          continue;
        }

        const postClaimNearby = await getObservationOrNearby(bot);
        const postClaimData = postClaimNearby.result;
        if (postClaimData) {
          const postClaimPrizes = getNearbyPrizes(postClaimData);
          const stillAvailable = postClaimPrizes.filter(
            p => p.status === "available" || (p.status === "claimed" && !p.wait_reason),
          );
          if (stillAvailable.length > 0) {
            ctx.log("combat", `RecoverPrize: ${stillAvailable.length} prize(s) still available after claim attempt â€” retrying next tick`);
            await ctx.sleep(5000);
            continue;
          }
        }

        // No prizes visible at all, and no active recovery â€” the prize may still
        // be spawning. Do NOT give up; wait and retry on the next tick.
        ctx.log("combat", `RecoverPrize: no prizes visible and no active recovery â€” prize may still be spawning, waiting (tick ${waitTick}/${maxWaitTicks})`);
        await ctx.sleep(5000);
        continue;
      }

      const stalled = nearbyPrizes.find(p => {
        const match = bot.findCapturedPrizeMatch(p);
        return match && p.status === "claimed" && p.wait_reason;
      });
      if (stalled) {
        // The prize was found at the POI with status=claimed â€” it is ours.
        // Mark it verified so that if it disappears from get_nearby later,
        // we know it left the POI (success) rather than "still spawning".
        const stalledMatch = bot.findCapturedPrizeMatch(stalled);
        if (stalledMatch) bot.markPrizeClaimVerified(stalledMatch.ship_id);

        if (stalled.wait_reason === "no_fuel") {
          ctx.log("combat", `RecoverPrize: prize stalled (no_fuel) â€” attempting refuel`);
          await servicePrize(ctx, stalled, "refuel");
        } else if (stalled.wait_reason === "manual_stop") {
          ctx.log("combat", `RecoverPrize: prize manually stopped â€” attempting resume`);
          await servicePrize(ctx, stalled, "resume");
        } else {
          ctx.log("combat", `RecoverPrize: prize stalled (${stalled.wait_reason}) â€” cannot auto-fix, waiting`);
        }
        await ctx.sleep(5000);
        continue;
      }
    }

    const trackedEntries = Array.from(bot.capturedPrizeTracker.values());
    let targetEntry = trackedEntries.find((e: { ship_id?: string; prize_id?: string; claim_verified?: boolean }) => {
      if (knownShipId && e.ship_id === knownShipId) return true;
      return e.ship_id && recoveries.some(r => r.ship_id === e.ship_id || r.prize_id === e.prize_id);
    });
    if (!targetEntry && trackedEntries.length > 0) {
      targetEntry = trackedEntries[0];
    }

    if (!targetEntry) {
      ctx.log("combat", `RecoverPrize: no tracked captured prize â€” aborting`);
      return false;
    }

    const recovery = recoveries.find(r => r.ship_id === targetEntry.ship_id || r.prize_id === targetEntry.prize_id);

    if (!recovery) {
      ctx.log("combat", `RecoverPrize: no recovery entry for tracked prize ship=${targetEntry.ship_id} prize=${targetEntry.prize_id || "?"}`);
      const claimed = await claimPrizeAtCurrentPoi(ctx, settings);
      if (claimed) {
        ctx.log("combat", `ðŸ† RecoverPrize: prize claimed, waiting for it to leave POI...`);
        await ctx.sleep(5000);
        continue;
      }

      const nearbyAfterFail = await getObservationOrNearby(bot);
      const nearbyAfterFailData = nearbyAfterFail.result;
      if (nearbyAfterFailData) {
        const nearbyAfterFailPrizes = getNearbyPrizes(nearbyAfterFailData);
        const targetPrize = nearbyAfterFailPrizes.find(p =>
          p.ship_id === targetEntry.ship_id || p.prize_id === targetEntry.prize_id,
        );
        if (!targetPrize) {
          // If we previously verified this prize at the POI (saw it with
          // status=claimed after servicing), its absence from get_nearby means
          // it left the POI â€” recovery is complete. Do NOT keep waiting.
          if (targetEntry.claim_verified) {
            ctx.log("combat", `âœ… RecoverPrize: tracked prize ${targetEntry.ship_id.slice(0,8)} no longer visible â€” left POI after being claimed (verified earlier)`);
            bot.capturedPrizeTracker.delete(targetEntry.ship_id);
            return true;
          }
          // Prize not visible yet â€” it may still be spawning. Do NOT delete the
          // tracker entry; wait and retry instead.
          ctx.log("combat", `RecoverPrize: tracked prize ${targetEntry.ship_id.slice(0,8)} not yet visible â€” waiting for spawn (tick ${waitTick}/${maxWaitTicks})`);
          await ctx.sleep(5000);
          continue;
        }
        if (targetPrize.status === "available" || (targetPrize.status === "claimed" && !targetPrize.wait_reason)) {
          ctx.log("combat", `RecoverPrize: claim at current POI failed â€” will retry next tick (tick ${waitTick}/${maxWaitTicks})`);
          await ctx.sleep(10000);
          continue;
        }
      }
      await ctx.sleep(10000);
      continue;
    }

    ctx.log("combat", `RecoverPrize[t=${targetEntry.ship_id.slice(0,8)}]: status=${recovery.status} fuel=${recovery.fuel}/${recovery.max_fuel} hull=${recovery.hull}/${recovery.max_hull} wait=${recovery.wait_reason || "none"}`);

    if (recovery.status === "delivered") {
      ctx.log("combat", `âœ… Prize ${recovery.ship_name || recovery.prize_id} delivered to ${recovery.destination_base_id}!`);
      bot.capturedPrizeTracker.delete(targetEntry.ship_id);
      return true;
    }
    if (recovery.status === "destroyed" || recovery.status === "expired" || recovery.status === "recaptured") {
      ctx.log("combat", `RecoverPrize: prize ${recovery.status} â€” aborting recovery`);
      bot.capturedPrizeTracker.delete(targetEntry.ship_id);
      return false;
    }

    if (recovery.status === "claimed" || recovery.status === "in_transit") {
      const stillThere = await isPrizeStillAtPoi(ctx, recovery);
      if (!stillThere) {
        ctx.log("combat", `âœ… Prize ${recovery.ship_name || recovery.prize_id} left the POI â€” recovery complete`);
        bot.capturedPrizeTracker.delete(targetEntry.ship_id);
        return true;
      }

      if (recovery.wait_reason === "no_fuel") {
        ctx.log("combat", `RecoverPrize: prize stalled (no_fuel) â€” attempting refuel`);
        const refueled = await servicePrize(ctx, recovery, "refuel");
        if (!refueled) {
          ctx.log("combat", `RecoverPrize: refuel failed â€” will retry next tick`);
        }
      } else if (recovery.wait_reason === "incapacitated") {
        ctx.log("combat", `RecoverPrize: prize stalled (incapacitated) â€” cannot auto-fix, waiting`);
      } else if (recovery.wait_reason === "destination_missing") {
        ctx.log("combat", `RecoverPrize: prize stalled (destination_missing) â€” cannot auto-fix, waiting`);
      } else if (recovery.wait_reason === "no_route") {
        ctx.log("combat", `RecoverPrize: prize stalled (no_route) â€” cannot auto-fix, waiting`);
      } else if (recovery.wait_reason === "manual_stop") {
        ctx.log("combat", `RecoverPrize: prize manually stopped â€” attempting resume`);
        const resumed = await servicePrize(ctx, recovery, "resume");
        if (!resumed) {
          ctx.log("combat", `RecoverPrize: resume failed â€” will retry next tick`);
        }
      }
    }

    await ctx.sleep(10000);
  }

  if (waitTick >= maxWaitTicks) {
    ctx.log("combat", "RecoverPrize: timed out waiting for prize to leave POI");
  }
  return false;
}

/**
 * After clearing all pirates in a stronghold, retreat to outer, optionally
 * brace, flee from the remaining station attackers, and re-cloak.
 *
 * This is the post-clear sequence for boarding mode: once every non-station
 * enemy is captured or destroyed, the station is still firing on us. We
 * explicitly disengage so the bot can safely claim prizes and resume the
 * patrol loop without tanking unnecessary station damage.
 */
async function retreatFromStronghold(
  ctx: RoutineContext,
  settings: ReturnType<typeof getHunterSettings>,
): Promise<void> {
  const { bot } = ctx;

  if (settings.boardingBraceOnRetreat) {
    ctx.log("combat", "Boarding retreat: bracing to reduce incoming damage while retreating");
    const braceResp = await bot.exec("battle", { action: "stance", stance: "brace" });
    if (braceResp.error) {
      ctx.log("warn", `Boarding retreat: brace failed: ${braceResp.error.message}`);
    }
    await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
  }

  ctx.log("combat", "Boarding retreat: moving to outer range (3 retreats)");
  for (let i = 0; i < 3; i++) {
    ctx.log("combat", `Boarding retreat: retreat ${i + 1}/3`);
    const retreatResp = await bot.exec("battle", { action: "retreat" });
    if (retreatResp.error) {
      ctx.log("warn", `Boarding retreat: retreat ${i + 1}/3 failed: ${retreatResp.error.message}`);
    }
    // Battle commands lock per server tick — wait for the tick to actually
    // process the retreat before issuing the next one.
    await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
  }

  ctx.log("combat", "Boarding retreat: switching to flee stance");
  const fleeResp = await bot.exec("battle", { action: "stance", stance: "flee" });
  if (fleeResp.error) {
    ctx.log("warn", `Boarding retreat: flee stance failed: ${fleeResp.error.message}`);
  }
  await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);

  // A single flee command can be silently dropped by the server tick, and the
  // station keeps the battle active until we successfully disengage. Re-issue
  // flee every tick until the battle ends (or we time out), instead of giving
  // up after a fixed number of checks and letting recoverPrize loop forever.
  const startTime = Date.now();
  const MAX_FLEE_WAIT_MS = 180000; // 3 minutes max, enough for slow ships
  let reissues = 0;
  const MAX_REISSUES = 20;

  // Stop immediately when the routine is stopped — a stop request means stop,
  // not "keep re-issuing flee until the station lets us go".
  while (bot.state === "running" && bot.isInBattle() && Date.now() - startTime < MAX_FLEE_WAIT_MS) {
    const status = await getBattleStatus(ctx);
    if (!status) break;
    if (status.battle_id !== bot.currentBattle.battleId) break;

    if (reissues < MAX_REISSUES) {
      reissues++;
      const elapsed = Math.floor((Date.now() - startTime) / 1000);
      ctx.log("combat", `Boarding retreat: still in battle after ${elapsed}s — re-issuing flee stance (${reissues}/${MAX_REISSUES})`);
      const re = await bot.exec("battle", { action: "stance", stance: "flee" });
      if (re.error) {
        ctx.log("warn", `Boarding retreat: flee re-issue failed: ${re.error.message}`);
      }
    }

    await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
  }

  if (!bot.isInBattle()) {
    ctx.log("combat", "Boarding retreat: successfully disengaged from battle");
  } else {
    ctx.log("warn", `Boarding retreat: flee timeout after ${MAX_FLEE_WAIT_MS / 1000}s — battle may still be active`);
  }

  await recloakAfterBattle(ctx, settings.cloakOnStart);
}

/**
 * If we are still in a battle after boarding and the only remaining enemies
 * are stations, creatures, or repeaters (i.e. nothing we can or want to fight
 * or board), flee that battle so prize claims can proceed.
 *
 * Creatures/repeaters count as non-threats here: they are not capturable ships,
 * a hunter cannot board them, and a creature that is merely following a pirate
 * (e.g. "Blanket" trailing Overlord Nyx) must not keep us pinned in a battle
 * that never ends. Without this, the prize claim loop spins forever because the
 * indestructible station keeps the battle active.
 */
async function maybeFleeStationAfterBoarding(
  ctx: RoutineContext,
  settings: ReturnType<typeof getHunterSettings>,
): Promise<void> {
  const status = await getBattleStatus(ctx);
  if (!status) return;

  const nonStationEnemies = status.participants.filter(p => {
    if (p.side_id === status.your_side_id || p.is_destroyed) return false;
    // Ignore stations, creatures and repeaters — none are fightable/boardable
    // prizes worth staying in the battle for.
    if (isNonBoardableParticipant(p as any)) return false;
    const shipClass = (p.ship_class || "").toLowerCase();
    const kind = (p as any).kind || "";
    return shipClass !== "station" && kind.toLowerCase() !== "station";
  });

  if (nonStationEnemies.length === 0) {
    ctx.log("combat", "Boarding cleanup: only station/creature/repeater enemies remain — fleeing battle");
    await retreatFromStronghold(ctx, settings);
  }
}

// â”€â”€ Boarding Routine (patrol mode with boarding) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// Similar patrol flow to roam_systems / cycle_patrols, but when boarding is
// enabled and a target's shields drop below the configured threshold, the
// hunter initiates a boarding operation instead of destroying the target.
// Supports multi-system patrol via hunter patrol profiles (hunterPatrols)
// or the legacy single `system` setting.

async function* boardingRoutine(ctx: RoutineContext): AsyncGenerator<string, void, void> {
  const { bot } = ctx;

  await bot.refreshLocation();
  let totalKills = 0;
  let totalBoardings = 0;

  await ensureObservationSubscribed();
  await ensureHunterCoordListener(bot.username);

  // Join the fleet fuel/refuel coordination channel as the primary: the wingmen
  // report their tank + MFC reserve here, and we dock the fleet for a low member
  // before attempting a jump (a low wingman otherwise stalls the whole fleet).
  ensureFleetCoordListener(bot.username);
  {
    const roster = await getFleetRoster(ctx);
    if (roster.inFleet) {
      await bot.refreshCargo();
      broadcastFleetFuelReport(ctx, "primary");
      ctx.log("info", `Fleet mode: leading fleet of ${roster.members.size} member(s) — coordinating wingman fuel before jumps.`);
    }
  }

  const all = readSettings();
  const h = (all.hunter || {}) as any;
  const hunterPatrols: HunterPatrolProfile[] = Array.isArray(h.hunterPatrols) ? h.hunterPatrols : [];
  let stayPoiAnchor: { system: string; poi: string } | null = null;
  let lastFleetCheck = 0;

  while (bot.state === "running") {
    const settings = getHunterSettings(bot.username);

    // â”€â”€ Death recovery â”€â”€
    const death = await handleDeath(ctx, settings);
    if (death === "stop") return;
    if (death === "wait") continue;

    const safetyOpts = {
      fuelThresholdPct: settings.refuelThreshold,
      hullThresholdPct: settings.repairThreshold,
      autoCloak: settings.autoCloak,
      skipBlacklist: true,
      isCombatBot: true,
      joinBattles: true,
      allowWormholes: true,
      preferServerRoute: true,
    };

    // Status
    yield "get_status";
    await bot.refreshLocation();
    logStatus(ctx);

    // â”€â”€ Fuel â”€â”€
    // Stay-in-POI is a manually-deployed emergency posture (e.g. a boarding
    // hunter sent to hold one POI until manually released). Returning home
    // on low fuel cells would abandon that post, and any captured prize
    // would be abandoned with it. The low-fuel-cells return-home trigger is
    // therefore disabled entirely in that mode. While a captured prize is
    // still unresolved the same rule applies: never abandon a prize to chase
    // a fuel-cell restock. Tank-level fuel is still checked immediately
    // before any actual inter-system travel (navigateToSystem calls
    // ensureFueled), so intra-POI combat/prize work is never blocked.
    // ── Fleet fuel coordination (primary) ──
    // When leading a fleet, make sure no wingman is too low on fuel to jump
    // before we travel — otherwise the whole fleet stalls at the jump with
    // "Fleet member <name> has insufficient fuel for the jump". No-op when not
    // in a fleet.
    if (Date.now() - lastFleetCheck >= FLEET_PRIMARY_CHECK_MS) {
      lastFleetCheck = Date.now();
      await ensureFleetReadyForJump(ctx, settings);
    }

    const inStayInPoi = !!settings.stayInPoi;
    const hasUnresolvedPrize = bot.capturedPrizeTracker.size > 0 || (bot.prizeRecoveries || []).some(r => r.status === "claimed" || r.status === "in_transit");

    // ── Fuel ──
    if (!inStayInPoi && !(hasUnresolvedPrize && settings.boardingEnabled)) {
      const fueled = await ensureFueledEx(ctx, settings.refuelThreshold, { homeSystem: settings.homeSystem, homeStation: settings.homeStation, skipBlacklist: true, skipFleeCheck: true });
      if (fueled !== "fueled") {
        await handleFuelCheckFailure(ctx, settings, fueled);
        continue;
      }
    }

    // ── Can we make it home with remaining fuel? ──
    // (disabled in stay-in-POI / unresolved-prize case above)
    const fuelCellCount = countFuelCellsInInventory(bot.inventory);
    if (!inStayInPoi && !hasUnresolvedPrize && settings.returnHomeOnFuelCellsRemaining > 0 && fuelCellCount <= settings.returnHomeOnFuelCellsRemaining) {
      const canMakeItHome = await canReachHomeWithFuel(ctx, settings);
      if (canMakeItHome) {
        ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining but can reach home — returning to resupply`);
        await returnToHomeAndResupply(ctx, settings);
        continue;
      }
      ctx.log("system", `Only ${fuelCellCount} fuel cell(s) remaining and cannot reach home — proceeding anyway`);
    }

    // â”€â”€ Hull check â€” retreat to a high-security system to repair â”€â”€
     await bot.refreshShip();
     const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
     if (hullPct <= settings.repairThreshold) {
       ctx.log("system", `Hull at ${hullPct}% â€” retreating to high-security system for repairs`);
       yield "emergency_repair";
       await ensureCloakedIfNeeded(ctx, settings.cloakOnStart);
       const docked = await navigateToSafeStation(ctx, safetyOpts);
       if (docked) {
         await completeActiveMissions(ctx);
         await repairShip(ctx);
         await tryRefuel(ctx, { skipApprovedCheck: true });
         await checkAndAcceptMissions(ctx);
         await ensureInsured(ctx);
         await bot.checkSkills();
         await ensureUndocked(ctx);
        await resubscribeObservationAfterMove(bot);
        }
        continue;
      }

      // â”€â”€ Flee threshold check — emergency return home if hull critical â”€â”€
      if (await checkFleeThresholdAndHandleFleet(ctx, settings)) {
        return; // Exit routine, return_home will be scheduled
      }

      // â”€â”€ Marine health check â”€â”€
     // If fit marines have dropped below half the ship's capacity (e.g. from
     // boarding losses), finish up here and head home so treat_personnel +
     // recruit_personnel can restore the crew. Without this check the bot
     // sails out to board targets with no marines left to capture ships.
     if (settings.boardingEnabled && await isMarineHealthCritical(ctx)) {
       yield "marine_health";

       // If we're in a battle, finish it before heading home
       const inBattle = await getBattleStatus(ctx);
       if (inBattle) {
         ctx.log("combat", "Marine health critical â€” finishing current battle before heading home to recruit");
         await handleUnexpectedBattle(ctx, settings.maxAttackTier, settings.minPiratesToFlee, settings.fleeThreshold, settings.fleeFromTier, settings.repairThreshold, settings.onlyNPCs, settings.boardingEnabled, settings.boardingShieldThreshold, settings.boardingMarines, settings.shieldRechargePct, settings.cloakOnStart);
       }

       // Never abandon a captured prize (or a stay-in-POI post) for a marine
       // resupply: the stay-in-POI sweep claims/services prizes each cycle,
       // and the top-of-loop fuel gate defers home returns while a prize is
       // unresolved.
       const unresolvedPrize = bot.capturedPrizeTracker.size > 0 || (bot.prizeRecoveries || []).some(r => r.status === "claimed" || r.status === "in_transit");
       if (settings.stayInPoi) {
         ctx.log("combat", "Marine health critical but stay-in-POI is set - holding post (marine resupply deferred until released)");
       } else if (unresolvedPrize) {
         ctx.log("combat", "Marine health critical but a captured prize is still unresolved - deferring home return until the prize is claimed/serviced");
       } else {
         ctx.log("system", `Fit marines critically low - returning home to treat and recruit personnel`);
         await returnToHomeAndResupply(ctx, settings);
         continue;
       }
     }

     // â”€â”€ Stay-in-POI mode: anchor at one POI and re-scan each cycle â”€â”€
     if (settings.stayInPoi) {
       if (!stayPoiAnchor) {
         stayPoiAnchor = { system: bot.system, poi: bot.poi };
         ctx.log("info", `Boarding stay-in-POI mode: anchored at POI ${bot.poi} in ${bot.system} â€” re-scanning each cycle`);
       }
       if (bot.system !== stayPoiAnchor.system) {
         ctx.log("travel", `Returning to anchor system ${stayPoiAnchor.system}...`);
         await ensureCloakedIfNeeded(ctx, settings.cloakOnStart);
         const arrived = await navigateToSystem(ctx, stayPoiAnchor.system, safetyOpts);
         if (arrived) {
           await resubscribeObservationAfterMove(bot);
           if (stayPoiAnchor.poi && bot.poi !== stayPoiAnchor.poi) {
            await ensureCloakedIfNeeded(ctx, settings.cloakOnStart);
            const t = await bot.exec("travel", { target_poi: stayPoiAnchor.poi });
            if (!t.error) {
              bot.poi = stayPoiAnchor.poi;
              bot.clearObservationState();
              await ctx.sleep(1000);
            }
          }
        } else {
          ctx.log("error", `Could not return to anchor system ${stayPoiAnchor.system} â€” continuing at current location`);
          stayPoiAnchor = null;
        }
      }
      const result = yield* engageBoardingTargetsAtCurrentPoi(ctx, settings, totalKills, totalBoardings);
      totalKills = result[0];
      totalBoardings = result[1];

      // Check cargo fullness in stay-in-POI mode
      await bot.refreshCargo();
      const cargoPct = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
      if (cargoPct >= settings.boardingCargoFullPct) {
        ctx.log("system", `Cargo ${Math.round(cargoPct * 100)}% (>= ${Math.round(settings.boardingCargoFullPct * 100)}%) — returning home to deposit loot`);
        yield "cargo_full";
        await returnToHomeAndResupply(ctx, settings);
        continue;
      }

      await ctx.sleep(10000);

      continue;
    }

    // â”€â”€ Determine systems to patrol â”€â”€
    const systemList = resolveBoardingPatrolSystems(ctx.bot.username, hunterPatrols);
    if (systemList.length === 0) {
      ctx.log("error", "Boarding mode: no patrol systems configured â€” falling back to single system setting");
      yield* boardingSystemPass(ctx, settings, safetyOpts, totalKills, totalBoardings);
      continue;
    }

    // â”€â”€ Iterate through all systems in the patrol profile â”€â”€
    let completedFullCycle = true;
    for (const targetSystem of systemList) {
      if (bot.state !== "running") { completedFullCycle = false; break; }

      if (bot.system !== targetSystem) {
        ctx.log("travel", `Boarding patrol: heading to ${targetSystem}...`);
        await ensureCloakedIfNeeded(ctx, settings.cloakOnStart);
        const arrived = await navigateToSystem(ctx, targetSystem, safetyOpts);
        if (arrived) {
          await resubscribeObservationAfterMove(bot);
          // Refresh location to get the current POI (jump-in point) so we scan it first
          await bot.refreshLocation();
          ctx.log("debug", `Arrived at ${targetSystem}, current POI: ${bot.poi}`);
        }
        if (!arrived) {
          const battleAfterNav = await getBattleStatus(ctx);
          if (battleAfterNav) {
            ctx.log("combat", `Battle detected after navigation - hunter fights, not flees!`);
            await handleNavigationBattleInterrupt(ctx, settings);
          } else {
            ctx.log("error", `Could not reach ${targetSystem} â€” skipping to next`);
            completedFullCycle = false;
            continue;
          }
        }
      }

      if (bot.state !== "running") { completedFullCycle = false; break; }

      // â”€â”€ Single system patrol pass (POI-by-POI with boarding) â”€â”€
      const result = yield* boardingSystemPass(ctx, settings, safetyOpts, totalKills, totalBoardings);
      if (result) {
        totalKills = result.kills;
        totalBoardings = result.boardings;
        if (result.cargoFull) {
          continue;
        }
      }
    }

    if (!completedFullCycle && bot.state !== "running") break;

    if (completedFullCycle) {
      ctx.log("info", `Boarding patrol cycle complete â€” ${totalKills} kill(s), ${totalBoardings} boarding(s). Restarting patrol...`);
    }
  }
}

/**
 * Resolve the list of systems to patrol in boarding mode.
 * Prefers the assigned hunter patrol profile's patrolSystems.
 * Returns empty array when no profile is found (caller uses findNearestHuntableSystem fallback).
 */
function resolveBoardingPatrolSystems(
  botUsername: string,
  hunterPatrols: HunterPatrolProfile[],
): string[] {
  if (hunterPatrols.length > 0) {
    const botHunterPatrolAssignments = ((readSettings().hunter || {}) as any)?.botHunterPatrolAssignments as Record<string, string> | undefined;
    const assignedProfileName = botHunterPatrolAssignments?.[botUsername] || botHunterPatrolAssignments?.[""] || hunterPatrols[0]?.name;
    const assignedProfile = hunterPatrols.find(p => p.name === assignedProfileName) || hunterPatrols[0];
    if (assignedProfile?.patrolSystems && assignedProfile.patrolSystems.length > 0) {
      return assignedProfile.patrolSystems;
    }
  }

  // No profile or system found â€” return empty (caller will use findNearestHuntableSystem fallback)
  return [];
}

/**
 * Engage any pirate targets present at the bot's current POI.
 *
 * This is the shared engagement sweep used by the stay-in-POI boarding
 * branch. It scans nearby entities, filters for valid boarding/fire
 * targets, engages them (boarding when enabled + shields are low enough,
 * otherwise normal fire), claims prizes, and scavenges wrecks.
 *
 * Unlike boardingSystemPass this does NOT travel between POIs or run the
 * post-sweep dock/resupply sequence â€” the caller (boardingRoutine's
 * main loop) handles hull/fuel checks and re-navigation on the next
 * cycle.
 *
 * Returns [totalKills, totalBoardings].
 */
async function* engageBoardingTargetsAtCurrentPoi(
  ctx: RoutineContext,
  settings: ReturnType<typeof getHunterSettings>,
  startKills: number,
  startBoardings: number,
): AsyncGenerator<string, [number, number], void> {
  const { bot } = ctx;
  let totalKills = startKills;
  let totalBoardings = startBoardings;

  yield "scan_for_targets";
  const nearbyResult = await getObservationOrNearby(bot);
  const nearbyData = nearbyResult.result;
  if (!nearbyData) {
    ctx.log("error", `No nearby data at ${bot.poi}`);
    return [totalKills, totalBoardings];
  }
  bot.trackNearbyPlayers(nearbyData);
  bot.trackWildlife(nearbyData); bot.trackRepeaters(nearbyData);

  await serviceAnyStalledPrizes(ctx, nearbyData);
  {
    const preSweepPrizes = getNearbyPrizes(nearbyData).filter(p => p.status === "available" || p.status === "claimed");
    for (const prePrize of preSweepPrizes) {
      ctx.log("combat", `\uD83D\uDEB8 Prize-first: claiming ${prePrize.ship_name || prePrize.prize_id} at ${bot.poi} before next engagement`);
      const claimed = await claimPrizeAtCurrentPoi(ctx, settings, false, prePrize);
      if (claimed) ctx.log("combat", `\uD83C\uDFC6 Prize-first: ${prePrize.ship_name || prePrize.prize_id} claimed`);
      await ctx.sleep(1000);
    }
  }

  if (await checkAndHandleExistingBattle(ctx, settings)) return [totalKills, totalBoardings];
  await handleUnexpectedBattle(ctx, settings.maxAttackTier, settings.minPiratesToFlee, settings.fleeThreshold, settings.fleeFromTier, settings.repairThreshold, settings.onlyNPCs, settings.boardingEnabled, settings.boardingShieldThreshold, settings.boardingMarines, settings.shieldRechargePct, settings.cloakOnStart);

  // Debug log: show the pirates section of get_nearby for patrol verification
  const debugResult = nearbyData as Record<string, unknown>;
  const debugPirates = Array.isArray(debugResult.pirates) ? debugResult.pirates : [];
  const debugPirateSummary = debugPirates.map(p => `${p.name || p.username || p.id} (tier: ${p.tier || "?"}, shields: ${p.shield || "?"}/${p.maxShield || "?"}, hull: ${p.hull || "?"}/${p.maxHull || "?"})`).join(" | ") || "none";
  ctx.log("debug", `[BOARDING PATROL] POI: ${bot.poi} | Pirates: ${debugPirates.length} | ${debugPirateSummary}`);

  const entities = parseNearby(nearbyData);
  let pirate_targets = entities.filter(e => isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) && !isStationEntity(e) && !e.isCreature && !isCreatureName(e.name));
  pirate_targets = pickUnclaimedBoardingTarget(pirate_targets, bot.username);

  if (pirate_targets.length > 0) {
    pirate_targets.sort((a, b) => {
      const ah = a.maxHull || a.hull || 0;
      const bh = b.maxHull || b.hull || 0;
      return bh - ah;
    });

    ctx.log("combat", `Found ${pirate_targets.length} boarding candidate(s) at ${bot.poi} (sorted by hull: ${pirate_targets.map(p => `${p.name}(${p.maxHull || p.hull || 0})`).join(", ")})`);

    for (let targetIdx = 0; targetIdx < pirate_targets.length; targetIdx++) {
      const target = pirate_targets[targetIdx];
      if (bot.state !== "running") break;

      await bot.refreshShip();
      const preHull = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
      if (preHull <= settings.repairThreshold) {
        ctx.log("system", `Hull at ${preHull}% â€” too low for another fight`);
        break;
      }

      await useRepairKits(ctx);
      const hasAmmo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
      if (!hasAmmo && !settings.meatShield) {
        ctx.log("combat", "Out of ammo â€” aborting sweep");
        break;
      }

      yield "engage";

      const freshScanResp = await bot.exec("get_nearby");
      let freshEntities: NearbyEntity[] = [];
      if (!freshScanResp.error && freshScanResp.result) {
        bot.trackNearbyPlayers(freshScanResp.result);
        bot.trackWildlife(freshScanResp.result); bot.trackRepeaters(freshScanResp.result);
        freshEntities = parseNearby(freshScanResp.result);
      }
      const stillPresent = freshEntities.find(e => e.id === target.id || e.name === target.name);
      if (!stillPresent) {
        ctx.log("combat", `âš ï¸ ${target.name} is no longer at this POI (likely claimed or left) â€” skipping to next target`);
        continue;
      }

      const preBattlePrizes = getNearbyPrizes(freshScanResp.result);
      const preBattlePrize = preBattlePrizes.find(p => p.status === "available" || p.status === "claimed");
      if (preBattlePrize) {
        ctx.log("combat", `ðŸ›¸ Found unclaimed prize ${preBattlePrize.ship_name || preBattlePrize.prize_id} at ${bot.poi} before engaging ${target.name}`);
        const claimed = await claimPrizeAtCurrentPoi(ctx, settings);
        if (claimed) ctx.log("combat", `ðŸ† Prize claimed before engaging ${target.name}`);
      }

      const canBoard = settings.boardingEnabled
        && settings.boardingShieldThreshold > 0
        && await checkBoardingCapability(ctx)
        && !isCreatureTarget(target as any, true) // NEVER board creatures - they are not capturable
        && !isRepeaterTarget(target as any); // NEVER board repeaters - they are NPC relays, not ships

      if (canBoard) {
        const fitMarines = await getFitMarineCount(ctx);
        const marineRequirement = settings.boardingMarines > 0 ? settings.boardingMarines : 1;
        if (fitMarines < marineRequirement) {
          ctx.log("combat", `Boarding: insufficient fit marines (${fitMarines} aboard, need ${marineRequirement}) â€” cannot board`);
        } else {
          ctx.log("combat", `âš”ï¸ Boarding engagement: ${target.name} (shields â‰¤ ${settings.boardingShieldThreshold}% â†’ board)`);
          const result = await boardingSubroutine(
            ctx,
            target,
            settings.boardingShieldThreshold,
            settings.boardingMarines,
            settings.fleeThreshold,
            settings.shieldRechargePct,
            settings.cloakOnStart,
          );

          // If marines were wiped out during boarding (e.g. another hunter
          // killed the target while we were latched), we can no longer board.
          // End the sweep so the main loop sends us home to treat and recruit.
if (settings.boardingEnabled && await isMarineHealthCritical(ctx)) {
            ctx.log("system", `Fit marines critically low after boarding attempt on ${target.name} — ending patrol to recruit`);
            return [totalKills, totalBoardings];
          }

          if (result === "captured") {
               totalKills++;
               totalBoardings++;
                 ctx.log("combat", `ðŸŽ‰ ${target.name} CAPTURED via boarding! (hull: ${target.hull || target.maxHull || "?"}%)`);
                await maybeFleeStationAfterBoarding(ctx, settings);
                 await topUpShields(ctx, (settings.shieldRechargePct ?? 80) / 100);
              await useRepairKits(ctx);
              await bot.refreshCargo();
              await bot.refreshStatus();
              const recoveries = bot.prizeRecoveries;
              if (recoveries.length > 0) {
                const cap = recoveries[0];
                ctx.log("combat", `ðŸ“¦ Prize tracked: prize_id=${cap.prize_id} ship_id=${cap.ship_id} status=${cap.status}`);
              }
               const recovered = await recoverPrize(ctx, settings, target.id);
              if (recovered) {
                ctx.log("combat", `ðŸ† Prize from ${target.name} successfully recovered!`);
              } else {
                ctx.log("combat", `âš ï¸ Could not recover prize from ${target.name} â€” another pilot may have claimed it, or the prize is at a different POI in this system`);
              }

            yield "safety_check";
            const postCaptureResp = await bot.exec("get_nearby");
            if (!postCaptureResp.error) {
              bot.trackNearbyPlayers(postCaptureResp.result);
              bot.trackWildlife(postCaptureResp.result); bot.trackRepeaters(postCaptureResp.result);
            }
            continue;
          } else if (result === "target_eliminated") {
            totalKills++;
            ctx.log("combat", `Kill #${totalKills} (${target.name}) â€” target eliminated`);
            if (!settings.disableWreckSalvaging) await scavengeWrecks(ctx);
            await topUpShields(ctx, (settings.shieldRechargePct ?? 80) / 100);
            await useRepairKits(ctx);
            await bot.refreshCargo();
            await maybeFleeStationAfterBoarding(ctx, settings);

            yield "safety_check";
            const postKillResp = await bot.exec("get_nearby");
            if (!postKillResp.error) {
              bot.trackNearbyPlayers(postKillResp.result);
              bot.trackWildlife(postKillResp.result); bot.trackRepeaters(postKillResp.result);
              const nearbyEntities = parseNearby(postKillResp.result);
              const newThreats = nearbyEntities.filter(e =>
                isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) &&
                !isStationEntity(e) &&
                e.id !== target.id &&
                e.name !== target.name
              );
              if (newThreats.length > 0) {
                ctx.log("combat", `ðŸš¨ ${newThreats.length} new pirate(s) detected after kill: ${newThreats.map(t => t.name).join(", ")} â€” engaging!`);
                for (const newThreat of newThreats) {
                  if (bot.state !== "running") break;
                  const newWon = await hunterEngage(ctx, newThreat, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
                  if (newWon) {
                    totalKills++;
                    ctx.log("combat", `Kill #${totalKills} (${newThreat.name}) â€” additional threat eliminated`);
                  }
                }
              }
            }
            continue;
          } else if (result === "retreat") {
            break;
          }
          ctx.log("combat", `Boarding failed for ${target.name} â€” engaging normally`);
        }
      }

      if (!coordResponding) {
        broadcastHunterAssist(ctx, target, !!(target.isCreature) || isCreatureTarget(target as any, true));
        claimCreature(ctx, target);
      }
        const hsettings = getHunterSettings(ctx.bot.username);
        const won = await engageTarget(ctx, target, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart, hsettings.shieldRechargePct ?? 80, hsettings.ammoThreshold, hsettings.maxReloadAttempts, hsettings.ammoReloadAbsoluteThreshold, hsettings.ammoReloadPercentThreshold, true);

      if (await shouldAbortPatrolAfterEngage(ctx, won, target.name)) break;
      if (won) {
        totalKills++;
        ctx.log("combat", `Kill #${totalKills} (${target.name}) â€” looting...`);
        yield "loot";
        if (!settings.disableWreckSalvaging) await scavengeWrecks(ctx);
        await topUpShields(ctx, (settings.shieldRechargePct ?? 80) / 100);
        await useRepairKits(ctx);
        await bot.refreshCargo();

        yield "safety_check";
        const postKillResp2 = await bot.exec("get_nearby");
        if (!postKillResp2.error) {
          bot.trackNearbyPlayers(postKillResp2.result);
          bot.trackWildlife(postKillResp2.result); bot.trackRepeaters(postKillResp2.result);
          const nearbyEntities2 = parseNearby(postKillResp2.result);
          const newThreats2 = nearbyEntities2.filter(e =>
            isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) &&
            !isStationEntity(e) &&
            e.id !== target.id &&
            e.name !== target.name
          );
          if (newThreats2.length > 0) {
            ctx.log("combat", `ðŸš¨ ${newThreats2.length} new pirate(s) detected after kill: ${newThreats2.map(t => t.name).join(", ")} â€” engaging!`);
            for (const newThreat of newThreats2) {
              if (bot.state !== "running") break;
              const newWon = await hunterEngage(ctx, newThreat, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
              if (newWon) {
                totalKills++;
                ctx.log("combat", `Kill #${totalKills} (${newThreat.name}) â€” additional threat eliminated`);
              }
            }
          }
        }
        if (isLowOnFieldConsumables(bot.inventory)) {
          ctx.log("combat", "Low on repair kits or shield charges â€” ending sweep");
          break;
        }
      }
    }
  } else {
    if (!settings.disableWreckSalvaging) await scavengeWrecks(ctx);
  }

  // After clearing all pirates at this POI, retreat from any remaining
  // station attackers before looting/claiming prizes.
  const inBattleAfterSweep = await getBattleStatus(ctx);
  if (inBattleAfterSweep) {
    await retreatFromStronghold(ctx, settings);
  }

  // After processing all targets at this POI, check for any prizes left behind
  // (from battles that happened before we arrived, or from captures we missed)
  yield "check_prizes";
  const prizeCheckResp = await bot.exec("get_nearby");
  if (!prizeCheckResp.error && prizeCheckResp.result) {
    const prizesAtPoi = getNearbyPrizes(prizeCheckResp.result);
    const missedPrizes = prizesAtPoi.filter(p => p.status === "available" || p.status === "claimed");
    for (const missedPrize of missedPrizes) {
      ctx.log("combat", `ðŸ›¸ Found unclaimed prize ${missedPrize.ship_name || missedPrize.prize_id} at ${bot.poi} after combat â€” claiming now`);
      const claimed = await claimPrizeAtCurrentPoi(ctx, settings, false, missedPrize);
      if (claimed) ctx.log("combat", `ðŸ† Missed prize from ${bot.poi} successfully claimed!`);
      await ctx.sleep(1000);
    }
    await serviceAnyStalledPrizes(ctx);
  }

   return [totalKills, totalBoardings];
 }

/**
 * Perform a single patrol pass through all POIs in the current system,
 * engaging pirates with boarding stance when conditions are met.
 *
 * Returns {kills, boardings, cargoFull} where cargoFull indicates the patrol
 * should return home to deposit loot.
 */
interface BoardingSystemPassResult {
  kills: number;
  boardings: number;
  cargoFull: boolean;
}

async function* boardingSystemPass(
  ctx: RoutineContext,
  settings: ReturnType<typeof getHunterSettings>,
  safetyOpts: { fuelThresholdPct: number; hullThresholdPct: number; autoCloak: boolean; skipBlacklist: boolean; isCombatBot: boolean; joinBattles: boolean },
  startKills: number,
  startBoardings: number,
): AsyncGenerator<string, BoardingSystemPassResult | null, void> {
  const { bot } = ctx;
  let totalKills = startKills;
  let totalBoardings = startBoardings;

  // â”€â”€ Confirm we're in a huntable system â”€â”€
  // In patrol mode we follow the configured route exactly â€” do NOT fall back
  // to searching for huntable systems, as that overrides the patrol route.
  await fetchSecurityLevel(ctx, bot.system);
  const currentSec = mapStore.getSystem(bot.system)?.security_level;
  if (!isHuntableSystem(currentSec)) {
    ctx.log("info", `${bot.system} is ${currentSec || "unknown"} security â€” continuing patrol route anyway (configured systems may include non-huntable)`);
  }

  // â”€â”€ Get system layout â”€â”€
  yield "scan_system";
  await fetchSecurityLevel(ctx, bot.system);
  const { pois } = await getSystemInfo(ctx);
  // Boarding mode sweeps every POI, including station POIs. Other hunter modes
  // skip stations to avoid station fights/docking, but pirate NPCs can spawn
  // around a pirate station (e.g. Nyx Nexus), and inter-system jumps often drop
  // the bot at that station. If it is filtered out here the bot leaves the
  // system without ever scanning the POI it arrived at.
  const patrolPois = [...pois];
  const currentPoi = patrolPois.find(p => p.id === bot.poi || p.name === bot.poi);
  if (currentPoi) {
    patrolPois.splice(patrolPois.indexOf(currentPoi), 1);
    patrolPois.unshift(currentPoi);
  }

if (patrolPois.length === 0) {
    ctx.log("info", "No POIs to patrol — waiting 30s");
    await ctx.sleep(30000);
    return { kills: totalKills, boardings: totalBoardings, cargoFull: false };
  }

  ctx.log("info", `Boarding mode: patrolling ${patrolPois.length} POI(s) in ${bot.system}...`);

  for (const poi of patrolPois) {
    if (bot.state !== "running") break;

    await bot.refreshShip();
    const midHull = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    if (midHull <= settings.repairThreshold) {
      ctx.log("system", `Hull at ${midHull}% â€” aborting patrol`);
      break;
    }

    if (await checkAndHandleExistingBattle(ctx, settings)) continue;

    // Prize-first at this POI (see engageBoardingTargetsAtCurrentPoi).
    await serviceAnyStalledPrizes(ctx);
    {
      const preSweepResp = await bot.exec("get_nearby");
      if (!preSweepResp.error && preSweepResp.result) {
        const preSweepPrizes = getNearbyPrizes(preSweepResp.result).filter(p => p.status === "available" || p.status === "claimed");
        for (const prePrize of preSweepPrizes) {
          const claimed = await claimPrizeAtCurrentPoi(ctx, settings, false, prePrize);
          if (claimed) ctx.log("combat", `\uD83C\uDFC6 Prize-first: ${prePrize.ship_name || prePrize.prize_id} claimed at ${poi.name}`);
          await ctx.sleep(1000);
        }
        await serviceAnyStalledPrizes(ctx);
      }
    }

    if (bot.poi !== poi.id) {
      yield "travel_to_poi";
      ctx.log("travel", `Boarding patrol: ${poi.name}...`);
      await ensureCloakedIfNeeded(ctx, settings.cloakOnStart);
      const travelResp = await bot.exec("travel", { target_poi: poi.id });
      if (travelResp.error && !travelResp.error.message.includes("already")) {
        ctx.log("error", `Travel to ${poi.name} failed: ${travelResp.error.message}`);
        continue;
      }
      bot.poi = poi.id;
    } else {
      ctx.log("travel", `Boarding patrol: already at ${poi.name} — scanning...`);
    }
    bot.clearObservationState();
    await ctx.sleep(1000);

    yield "scan_for_targets";
    const nearbyResult = await getObservationOrNearby(bot);
    const nearbyData = nearbyResult.result;
    if (!nearbyData) {
      ctx.log("error", `No nearby data at ${poi.name}`);
      continue;
    }
    bot.trackNearbyPlayers(nearbyData);
    bot.trackWildlife(nearbyData); bot.trackRepeaters(nearbyData);

    // Debug log: show the pirates section of get_nearby for patrol verification
    const debugResult = nearbyData as Record<string, unknown>;
    const debugPirates = Array.isArray(debugResult.pirates) ? debugResult.pirates : [];
    const debugPirateSummary = debugPirates.map(p => `${p.name || p.username || p.id} (tier: ${p.tier || "?"}, shields: ${p.shield || "?"}/${p.maxShield || "?"}, hull: ${p.hull || "?"}/${p.maxHull || "?"})`).join(" | ") || "none";
    ctx.log("debug", `[BOARDING PATROL] POI: ${poi.name} (${poi.id}) | Pirates: ${debugPirates.length} | ${debugPirateSummary}`);

    // Service any stalled prizes at this POI (refuel, resume, etc.)
    await serviceAnyStalledPrizes(ctx);

    await handleUnexpectedBattle(ctx, settings.maxAttackTier, settings.minPiratesToFlee, settings.fleeThreshold, settings.fleeFromTier, settings.repairThreshold, settings.onlyNPCs, settings.boardingEnabled, settings.boardingShieldThreshold, settings.boardingMarines, settings.shieldRechargePct, settings.cloakOnStart);

    const entities = parseNearby(nearbyData);
    let pirate_targets = entities.filter(e => isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) && !isStationEntity(e) && !e.isCreature && !isCreatureName(e.name));
    pirate_targets = pickUnclaimedBoardingTarget(pirate_targets, bot.username);

    if (pirate_targets.length === 0) {
      if (!settings.disableWreckSalvaging) await scavengeWrecks(ctx);
      continue;
    }

    // Sort by hull descending â€” board the largest (most valuable) ships first.
    // Lower-hull pirates can't threaten our shields, while high-hull pirates
    // are worth more and are the priority boarding targets.
    pirate_targets.sort((a, b) => {
      const ah = a.maxHull || a.hull || 0;
      const bh = b.maxHull || b.hull || 0;
      return bh - ah;
    });

    ctx.log("combat", `Found ${pirate_targets.length} boarding candidate(s) at ${poi.name} (sorted by hull: ${pirate_targets.map(p => `${p.name}(${p.maxHull || p.hull || 0})`).join(", ")})`);

    for (let targetIdx = 0; targetIdx < pirate_targets.length; targetIdx++) {
      const target = pirate_targets[targetIdx];
      if (bot.state !== "running") break;

      await bot.refreshShip();
      const preHull = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
      if (preHull <= settings.repairThreshold) {
        ctx.log("system", `Hull at ${preHull}% â€” too low for another fight`);
        break;
      }

      await useRepairKits(ctx);
      const hasAmmo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
      if (!hasAmmo && !settings.meatShield) {
        ctx.log("combat", "Out of ammo â€” aborting patrol to resupply");
        break;
      }

      yield "engage";

      const freshScanResp = await bot.exec("get_nearby");
      let freshEntities: NearbyEntity[] = [];
      if (!freshScanResp.error && freshScanResp.result) {
        bot.trackNearbyPlayers(freshScanResp.result);
        bot.trackWildlife(freshScanResp.result); bot.trackRepeaters(freshScanResp.result);
        freshEntities = parseNearby(freshScanResp.result);
      }
      const stillPresent = freshEntities.find(e => e.id === target.id || e.name === target.name);
      if (!stillPresent) {
        ctx.log("combat", `âš ï¸ ${target.name} is no longer at this POI (likely claimed or left) â€” skipping to next target`);
        continue;
      }

      // Check for any available prizes at this POI before engaging
      const preBattlePrizes = getNearbyPrizes(freshScanResp.result);
      const preBattleAvailable = preBattlePrizes.filter(p => p.status === "available" || p.status === "claimed");
      for (const preBattlePrize of preBattleAvailable) {
        ctx.log("combat", `ðŸ›¸ Found unclaimed prize ${preBattlePrize.ship_name || preBattlePrize.prize_id} at ${poi.name} before engaging ${target.name}`);
        const claimed = await claimPrizeAtCurrentPoi(ctx, settings, false, preBattlePrize);
        if (claimed) {
          ctx.log("combat", `ðŸ† Prize claimed before engaging ${target.name}`);
        }
        await ctx.sleep(1000);
      }

      // Determine if we should attempt boarding this target
      const canBoard = settings.boardingEnabled
        && settings.boardingShieldThreshold > 0
        && await checkBoardingCapability(ctx)
        && !isCreatureTarget(target as any, true) // NEVER board creatures - they are not capturable
        && !isRepeaterTarget(target as any); // NEVER board repeaters - they are NPC relays, not ships

      if (canBoard) {
        const fitMarines = await getFitMarineCount(ctx);
        const marineRequirement = settings.boardingMarines > 0 ? settings.boardingMarines : 1;
        if (fitMarines < marineRequirement) {
          ctx.log("combat", `Boarding: insufficient fit marines (${fitMarines} aboard, need ${marineRequirement}) â€” cannot board`);
        } else {
          ctx.log("combat", `âš”ï¸ Boarding engagement: ${target.name} (shields â‰¤ ${settings.boardingShieldThreshold}% â†’ board)`);
          const result = await boardingSubroutine(
            ctx,
            target,
            settings.boardingShieldThreshold,
            settings.boardingMarines,
            settings.fleeThreshold,
            settings.shieldRechargePct,
            settings.cloakOnStart,
          );

          // If marines were wiped out during boarding (e.g. another hunter
          // killed the target while we were latched), we can no longer board.
          // End the sweep so the main loop sends us home to treat and recruit.
          if (settings.boardingEnabled && await isMarineHealthCritical(ctx)) {
            ctx.log("system", `Fit marines critically low after boarding attempt on ${target.name} â€” ending patrol to recruit`);
return { kills: totalKills, boardings: totalBoardings, cargoFull: false };
          }

          if (result === "captured") {
            totalKills++;
            totalBoardings++;
             ctx.log("combat", `ðŸŽ‰ ${target.name} CAPTURED via boarding! (hull: ${target.hull || target.maxHull || "?"}%)`);
            await maybeFleeStationAfterBoarding(ctx, settings);
            await useRepairKits(ctx);
          await bot.refreshCargo();
          await bot.refreshStatus();
          const recoveries = bot.prizeRecoveries;
          if (recoveries.length > 0) {
            const cap = recoveries[0];
            ctx.log("combat", `ðŸ“¦ Prize tracked: prize_id=${cap.prize_id} ship_id=${cap.ship_id} status=${cap.status}`);
          }
           const recovered = await recoverPrize(ctx, settings, target.id);
          if (recovered) {
            ctx.log("combat", `ðŸ† Prize from ${target.name} successfully recovered!`);
          } else {
            ctx.log("combat", `âš ï¸ Could not recover prize from ${target.name} â€” another pilot may have claimed it, or the prize is at a different POI in this system`);
          }

          yield "safety_check";
          const postCaptureResp = await bot.exec("get_nearby");
          if (!postCaptureResp.error) {
            bot.trackNearbyPlayers(postCaptureResp.result);
            bot.trackWildlife(postCaptureResp.result); bot.trackRepeaters(postCaptureResp.result);
          }
         continue;
        } else if (result === "target_eliminated") {
          totalKills++;
          ctx.log("combat", `Kill #${totalKills} (${target.name}) â€” target eliminated`);
          if (!settings.disableWreckSalvaging) await scavengeWrecks(ctx);
          await topUpShields(ctx, (settings.shieldRechargePct ?? 80) / 100);
          await useRepairKits(ctx);
          await bot.refreshCargo();
          await maybeFleeStationAfterBoarding(ctx, settings);

          yield "safety_check";
          const postKillResp = await bot.exec("get_nearby");
          if (!postKillResp.error) {
            bot.trackNearbyPlayers(postKillResp.result);
            bot.trackWildlife(postKillResp.result); bot.trackRepeaters(postKillResp.result);
            const nearbyEntities = parseNearby(postKillResp.result);
            const newThreats = nearbyEntities.filter(e =>
              isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) &&
              !isStationEntity(e) &&
              e.id !== target.id &&
              e.name !== target.name
            );
            if (newThreats.length > 0) {
              ctx.log("combat", `ðŸš¨ ${newThreats.length} new pirate(s) detected after kill: ${newThreats.map(t => t.name).join(", ")} â€” engaging!`);
              for (const newThreat of newThreats) {
                if (bot.state !== "running") break;
                const newWon = await hunterEngage(ctx, newThreat, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
                if (newWon) {
                  totalKills++;
                  ctx.log("combat", `Kill #${totalKills} (${newThreat.name}) â€” additional threat eliminated`);
                }
              }
            }
          }
          continue;
       } else if (result === "retreat") {
          break;
        }
        // "failed" â€” fall through to normal fire engagement
        ctx.log("combat", `Boarding failed for ${target.name} â€” engaging normally`);
      }
    }

     // Normal fire engagement (fallback or boarding disabled)
     if (!coordResponding) {
         broadcastHunterAssist(ctx, target, !!(target.isCreature) || isCreatureTarget(target as any, true));
         claimCreature(ctx, target);
       }
       const hsettings = getHunterSettings(ctx.bot.username);
        const won = await engageTarget(ctx, target, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart, hsettings.shieldRechargePct ?? 80, hsettings.ammoThreshold, hsettings.maxReloadAttempts, hsettings.ammoReloadAbsoluteThreshold, hsettings.ammoReloadPercentThreshold, true);

       if (await shouldAbortPatrolAfterEngage(ctx, won, target.name)) break;
       if (won) {
         totalKills++;
         ctx.log("combat", `Kill #${totalKills} (${target.name}) â€” looting...`);
         yield "loot";
         if (!settings.disableWreckSalvaging) await scavengeWrecks(ctx);
         await topUpShields(ctx, (settings.shieldRechargePct ?? 80) / 100);
         await useRepairKits(ctx);
         await bot.refreshCargo();

         yield "safety_check";
         const postKillResp2 = await bot.exec("get_nearby");
         if (!postKillResp2.error) {
           bot.trackNearbyPlayers(postKillResp2.result);
           bot.trackWildlife(postKillResp2.result); bot.trackRepeaters(postKillResp2.result);
           const nearbyEntities2 = parseNearby(postKillResp2.result);
           const newThreats2 = nearbyEntities2.filter(e =>
             isPirateTarget(e, settings.onlyNPCs, settings.maxAttackTier) &&
             !isStationEntity(e) &&
             e.id !== target.id &&
             e.name !== target.name
           );
           if (newThreats2.length > 0) {
             ctx.log("combat", `ðŸš¨ ${newThreats2.length} new pirate(s) detected after kill: ${newThreats2.map(t => t.name).join(", ")} â€” engaging!`);
             for (const newThreat of newThreats2) {
               if (bot.state !== "running") break;
               const newWon = await hunterEngage(ctx, newThreat, settings.fleeThreshold, settings.fleeFromTier, settings.minPiratesToFlee, settings.maxAttackTier, undefined, settings.disableScanCommandForPirates, settings.repairThreshold, settings.onlyNPCs, settings.cloakOnStart);
               if (newWon) {
                 totalKills++;
                 ctx.log("combat", `Kill #${totalKills} (${newThreat.name}) â€” additional threat eliminated`);
               }
             }
           }
         }
         if (isLowOnFieldConsumables(bot.inventory)) {
           ctx.log("combat", "Low on repair kits or shield charges â€” ending sweep to resupply");
           break;
         }
      }
    }
  }

  // After clearing all pirates at this POI, retreat from any remaining
  // station attackers before looting/claiming prizes.
  const inBattleAfterSweep = await getBattleStatus(ctx);
  if (inBattleAfterSweep) {
    await retreatFromStronghold(ctx, settings);
  }

  // After processing all targets at this POI, check for any prizes left behind
  // (from battles that happened before we arrived, or from captures we missed)
  yield "check_prizes";
    const prizeCheckResp = await bot.exec("get_nearby");
    if (!prizeCheckResp.error && prizeCheckResp.result) {
      const prizesAtPoi = getNearbyPrizes(prizeCheckResp.result);
      const missedPrizes = prizesAtPoi.filter(p => p.status === "available" || p.status === "claimed");
      for (const missedPrize of missedPrizes) {
        ctx.log("combat", `ðŸ›¸ Found unclaimed prize ${missedPrize.ship_name || missedPrize.prize_id} at ${bot.poi} after combat â€” claiming now`);
        const claimed = await claimPrizeAtCurrentPoi(ctx, settings, false, missedPrize);
        if (claimed) {
          ctx.log("combat", `ðŸ† Missed prize from ${bot.poi} successfully claimed!`);
        }
        await ctx.sleep(1000);
      }
      
      // Service any stalled prizes (no fuel, etc.) regardless of tracker
      await serviceAnyStalledPrizes(ctx);
    }

   // â”€â”€ Post-patrol decision â”€â”€
  yield "post_patrol";
  await bot.refreshCargo();
  await bot.refreshShip();
  const postHull = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
  const postFuel = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
   const needsRepair = postHull <= settings.repairThreshold;
   const hasFuelCells = bot.inventory?.some(i =>
     i.itemId.toLowerCase() === 'fuel_cell' ||
     i.itemId.toLowerCase() === 'premium_fuel_cell' ||
     i.itemId.toLowerCase() === 'military_fuel_cell'
   );
   const needsFuel = postFuel < (settings.refuelThreshold ?? 20) && !hasFuelCells;
   const hasAmmo = await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
   const needsAmmo = !hasAmmo && !settings.meatShield;

    if (needsRepair || needsFuel || needsAmmo) {
      // When fuel is low and a home base is configured, go directly home so the
      // hunter returns to the correct faction storage / station instead of a
      // random bypass station.
if (needsFuel && settings.homeSystem) {
        ctx.log("system", `Low fuel (${postFuel}%) — returning to home base (${settings.homeSystem})...`);
        yield "dock";
        await ensureCloakedIfNeeded(ctx, settings.cloakOnStart);
        const homeOk = await navigateToSystem(ctx, settings.homeSystem, { fuelThresholdPct: 10, hullThresholdPct: 50, noJettison: true, skipBlacklist: true, homeSystem: settings.homeSystem, homeStation: settings.homeStation });
        if (!homeOk) {
          ctx.log("system", "Could not reach home base â€” falling back to nearest safe station");
          yield "dock";
          const docked = await navigateToSafeStation(ctx, safetyOpts);
          if (!docked) ctx.log("error", "Could not dock anywhere â€” retrying next cycle");
        } else {
          await bot.refreshLocation();
          const { pois: homePois } = await getSystemInfo(ctx);
          let homeStationPoi = settings.homeStation || "";
          if (homeStationPoi.includes("|")) {
            homeStationPoi = homeStationPoi.split("|")[1] || "";
          }
          let homeStation = homeStationPoi ? homePois.find(p => p.id === homeStationPoi && isStationPoi(p)) : null;
          if (!homeStation) {
            homeStation = findStation(homePois, "repair") || findStation(homePois);
          }
          if (homeStation) {
            if (homeStationPoi && homeStation.id === homeStationPoi) {
              await ensureDocked(ctx, true, 0, { targetStationId: homeStationPoi });
            } else {
              await ensureDocked(ctx);
            }
            await tryRefuel(ctx, { skipApprovedCheck: true });
            await ensureHunterResupply(ctx);
          }
          await bot.refreshShip();
          const newFuel = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
          if (newFuel < (settings.refuelThreshold ?? 20)) {
            ctx.log("system", `Still short on fuel (${newFuel}%) at home â€” falling back to nearest safe station`);
            yield "dock";
            const docked = await navigateToSafeStation(ctx, safetyOpts);
            if (!docked) ctx.log("error", "Could not dock anywhere â€” retrying next cycle");
          }
        }
      } else {
        const reason = needsAmmo ? `ammo depleted` : (needsRepair ? `hull ${postHull}%` : `fuel ${postFuel}%`);
        ctx.log("system", `Patrol sweep done â€” ${totalKills} kill(s), ${totalBoardings} boarding(s). Hull: ${postHull}% | Fuel: ${postFuel}% â€” ${reason}, returning to safe system...`);
        yield "dock";
        await ensureCloakedIfNeeded(ctx, settings.cloakOnStart);
        const docked = await navigateToSafeStation(ctx, safetyOpts);
        if (!docked) {
          ctx.log("error", "Could not dock anywhere â€” retrying next cycle");
        }
      }
      await collectFromStorage(ctx);
      yield "complete_missions";
      await completeActiveMissions(ctx);
      await bot.refreshLocation();
      yield "check_missions";
      await checkAndAcceptMissions(ctx);
      yield "ensure_insured";
      await ensureInsured(ctx);
      yield "refuel";
      await tryRefuel(ctx, { skipApprovedCheck: true });
      yield "repair";
      await repairShip(ctx);
      yield "reload";
      await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
      yield "fit_mods";
      const modProfile = getModProfile("hunter");
      if (modProfile.length > 0) await ensureModsFitted(ctx, modProfile);
      yield "check_skills";
      await bot.checkSkills();

      if (settings.singleLoop) {
        const hs = settings.homeStation || "";
        const [hsys, hpoi] = hs.includes("|") ? hs.split("|") : ["", ""];
        if (hsys && hpoi) {
          await ensureCloakedIfNeeded(ctx, settings.cloakOnStart);
          await navigateToSystem(ctx, hsys, safetyOpts);
          const t = await bot.exec("travel", { target_poi: hpoi });
          if (!t.error) { bot.poi = hpoi; await bot.exec("dock"); bot.docked = true; }
        } else {
          await ensureCloakedIfNeeded(ctx, settings.cloakOnStart);
          await navigateToSafeStation(ctx, safetyOpts);
        }
        await ensureHunterResupply(ctx);
    }
} else {
    // Check cargo fullness before continuing patrol
    await bot.refreshCargo();
    const cargoPct = bot.cargoMax > 0 ? bot.cargo / bot.cargoMax : 0;
    if (cargoPct >= settings.boardingCargoFullPct) {
      ctx.log("system", `Cargo ${Math.round(cargoPct * 100)}% (>= ${Math.round(settings.boardingCargoFullPct * 100)}%) — returning home to deposit loot`);
      yield "cargo_full";
      await returnToHomeAndResupply(ctx, settings);
      return { kills: totalKills, boardings: totalBoardings, cargoFull: true };
    }
    ctx.log("system", `Patrol sweep done — ${totalKills} kill(s), ${totalBoardings} boarding(s). Hull: ${postHull}% | Fuel: ${postFuel}% | Cargo: ${Math.round(cargoPct * 100)}% — continuing hunt...`);
  }

  return { kills: totalKills, boardings: totalBoardings, cargoFull: false };
}

// Flush creature kill store on exit so no data is lost.
process.on("exit", () => {
  try {
    creatureKillStore.flushSync();
  } catch {
    // nothing useful to do while exiting
  }
});




