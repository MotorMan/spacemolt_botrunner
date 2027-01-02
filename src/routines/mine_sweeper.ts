import type { Routine, RoutineContext } from "../bot.js";
import { mapStore } from "../mapstore.js";
import { getEffectiveSystemBlacklist } from "../web/server.js";
import { writeSettings, readSettings } from "./common.js";
import {
  findStation,
  getSystemInfo,
  collectFromStorage,
  ensureDocked,
  ensureUndocked,
  tryRefuel,
  repairShip,
  ensureFueledEx,
  type FuelCheckOutcome,
  navigateToSystem,
  scavengeWrecks,
  depositNonFuelCargo,
  ensureInsured,
  detectAndRecoverFromDeath,
  getModProfile,
  ensureModsFitted,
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
import {
  ensureAmmoLoaded,
  analyzeExistingBattle,
  fightJoinedBattle,
} from "./battle.js";
import type { Bot } from "../bot.js";

export interface MineSweeperSettings {
  targetSystem: string;
  homeStation: string;
  refuelThreshold: number;
  repairThreshold: number;
  cargoFullThreshold: number;
  shieldRechargePct: number;
  desiredShieldCharges: number;
  desiredRepairKits: number;
  desiredFuelCells: number;
  desiredAmmoBoxes: number;
  desiredMFCs: number;
  autoCloak: boolean;
  cloakOnStart: boolean;
  stopOnDeath: boolean;
  scanIntervalMs: number;
  maxDamageBeforeRepair: number;
  minFuelCells: number;
  ammoThreshold: number;
  maxReloadAttempts: number;
  ammoReloadAbsoluteThreshold: number;
  ammoReloadPercentThreshold: number;
  // Patrol profile fields (derived from assignment)
  usePatrolProfiles: boolean;
  activePatrolProfile: string;
  _patrolSystems: string[];
}

export interface MineSweeperPatrolProfile {
  name: string;
  patrolSystems: string[];
}

function getMineSweeperSettings(username?: string): MineSweeperSettings {
  const all = readSettings();
  const ms = all.mine_sweeper || {};
  const botOverrides = username ? (all[username] || {}) : {};

  const perBot = (ms.perBot as Record<string, Record<string, unknown>>) || {};
  const def = (ms.default as Record<string, unknown>) || ms;
  const chosen = (username && perBot[username]) || def;

  // Get per-bot patrol profile assignment
  const botPatrolAssignments = (ms.botMineSweeperPatrolAssignments as Record<string, string>) || {};
  const assignedProfileName = username ? botPatrolAssignments[username] : "";

  // Get the assigned patrol profile's systems
  const patrolProfiles = Array.isArray(ms.patrolProfiles) ? ms.patrolProfiles : [];
  const assignedProfile = assignedProfileName
    ? patrolProfiles.find(p => p.name === assignedProfileName)
    : null;
  const patrolSystems = assignedProfile?.patrolSystems || [];

  return {
    targetSystem: (botOverrides.targetSystem as string) || (chosen.targetSystem as string) || "",
    homeStation: (botOverrides.homeStation as string) || (botOverrides.mineSweeperHomeStation as string) || (chosen.homeStation as string) || (all.return_home?.homeStation as string) || "",
    refuelThreshold: (chosen.refuelThreshold as number) || 40,
    repairThreshold: (chosen.repairThreshold as number) || 30,
    cargoFullThreshold: (chosen.cargoFullThreshold as number) || 90,
    shieldRechargePct: (chosen.shieldRechargePct as number) || 80,
    desiredShieldCharges: (chosen.desiredShieldCharges as number) || 20,
    desiredRepairKits: (chosen.desiredRepairKits as number) || 12,
    desiredFuelCells: (chosen.desiredFuelCells as number) || -1,
    desiredAmmoBoxes: (chosen.desiredAmmoBoxes as number) || -1,
    desiredMFCs: (chosen.desiredMFCs as number) || 10,
    autoCloak: (chosen.autoCloak as boolean) ?? false,
    cloakOnStart: (chosen.cloakOnStart as boolean) ?? false,
    stopOnDeath: (chosen.stopOnDeath as boolean) ?? false,
    scanIntervalMs: (chosen.scanIntervalMs as number) || 5000,
    maxDamageBeforeRepair: (chosen.maxDamageBeforeRepair as number) || 100,
    minFuelCells: (chosen.minFuelCells as number) || 2,
    ammoThreshold: (chosen.ammoThreshold as number) || 5,
    maxReloadAttempts: (chosen.maxReloadAttempts as number) || 3,
    ammoReloadAbsoluteThreshold: (chosen.ammoReloadAbsoluteThreshold as number) ?? 1,
    ammoReloadPercentThreshold: (chosen.ammoReloadPercentThreshold as number) || 25,
    // New patrol profile fields
    usePatrolProfiles: patrolSystems.length > 0,
    activePatrolProfile: assignedProfileName,
    _patrolSystems: patrolSystems, // Internal: the actual systems from the assigned profile
  };
}

interface MineClearerModule {
  uuid: string;
  tier: number;
  name: string;
}

let cachedMineClearerModule: MineClearerModule | null = null;

async function detectMineClearerModule(ctx: RoutineContext): Promise<MineClearerModule | null> {
  if (cachedMineClearerModule) return cachedMineClearerModule;
  
  const { bot } = ctx;
  const shipResp = await bot.exec("get_ship");
  if (shipResp.error || !shipResp.result) {
    ctx.log("error", "Failed to get ship data for mine clearer detection");
    return null;
  }
  
  const shipData = shipResp.result as Record<string, unknown>;
  const modules = Array.isArray(shipData.modules) ? shipData.modules : [];
  
  let bestModule: MineClearerModule | null = null;
  
  for (const mod of modules) {
    const modObj = typeof mod === "object" && mod !== null ? mod as Record<string, unknown> : null;
    const modId = ((modObj?.id as string) || (modObj?.type_id as string) || "").toLowerCase();
    const modName = ((modObj?.name as string) || "").toLowerCase();
    const modSpecial = ((modObj?.special as string) || "").toLowerCase();
    const uuid = (modObj?.uuid as string) || (modObj?.module_id as string) || (modObj?.id as string) || "";
    
    let tier = 0;
    if (modId.includes("mine_clearer_iii") || modName.includes("mine clearer iii") || modSpecial.includes("mine clearer iii")) {
      tier = 3;
    } else if (modId.includes("mine_clearer_ii") || modName.includes("mine clearer ii") || modSpecial.includes("mine clearer ii")) {
      tier = 2;
    } else if (modId.includes("mine_clearer_i") || modName.includes("mine clearer i") || modSpecial.includes("mine clearer i")) {
      tier = 1;
    }
    
    if (tier > 0 && uuid) {
      ctx.log("mine_sweeper", `Found mine clearer module: ${modName || modId} (Tier ${tier}, UUID: ${uuid})`);
      if (!bestModule || tier > bestModule.tier) {
        bestModule = { uuid, tier, name: modName || modId };
      }
    }
  }
  
  if (bestModule) {
    ctx.log("mine_sweeper", `Selected best mine clearer: Tier ${bestModule.tier} (${bestModule.name})`);
    cachedMineClearerModule = bestModule;
  } else {
    ctx.log("error", "No mine clearer module (I, II, or III) found on ship!");
  }
  
  return bestModule;
}

function getMineSweeperPatrolProfiles(): MineSweeperPatrolProfile[] {
  const all = readSettings();
  const ms = all.mine_sweeper || {};
  return Array.isArray(ms.patrolProfiles) ? ms.patrolProfiles : [];
}

function getActivePatrolProfile(username?: string): MineSweeperPatrolProfile | null {
  const settings = getMineSweeperSettings(username);
  if (!settings.usePatrolProfiles || !settings.activePatrolProfile) return null;
  const profiles = getMineSweeperPatrolProfiles();
  return profiles.find(p => p.name === settings.activePatrolProfile) || null;
}

async function checkAndHandleBattle(ctx: RoutineContext, settings: MineSweeperSettings): Promise<boolean> {
  const battleStatus = await getBattleStatus(ctx);
  if (!battleStatus) return false;

  if (battleStatus.participants && await checkAndFleeFromBattlePolice(ctx, battleStatus.participants)) {
    return true;
  }

  ctx.log("combat", `⚔️ Unexpected battle detected (ID: ${battleStatus.battle_id}) — engaging`);
  const analysis = await analyzeExistingBattle(ctx, "boss", 3);
  if (!analysis.shouldJoin) {
    ctx.log("combat", `Skipping battle: ${analysis.reason}`);
    return true;
  }

  const enemy = battleStatus.participants.find(p => p.side_id !== analysis.sideId && !p.is_destroyed);
  const fakeTarget = enemy ? { id: enemy.player_id || enemy.username || "", name: enemy.username || enemy.player_id || "enemy" } as any : null;
  await fightJoinedBattle(ctx, fakeTarget, settings.repairThreshold, "boss", "boss", settings.repairThreshold, false, settings.shieldRechargePct / 100, true, settings.cloakOnStart, false);
  return true;
}

async function navigateToTargetSystem(ctx: RoutineContext, settings: MineSweeperSettings): Promise<boolean> {
  return navigateToTargetSystemWithTarget(ctx, settings, settings.targetSystem);
}

async function navigateToTargetSystemWithTarget(ctx: RoutineContext, settings: MineSweeperSettings, targetSystem: string): Promise<boolean> {
  const { bot } = ctx;
  if (!targetSystem) {
    ctx.log("error", "No target system configured for Mine Sweeper");
    return false;
  }

  await bot.refreshLocation();
  const currentSystem = (bot.system || "").toLowerCase();
  const target = targetSystem.toLowerCase();

  if (currentSystem === target) {
    return true;
  }

  ctx.log("system", `Navigating to target system: ${targetSystem}`);
  const blacklist = getEffectiveSystemBlacklist(bot);
  const arrived = await navigateToSystem(ctx, targetSystem, {
    fuelThresholdPct: settings.refuelThreshold,
    hullThresholdPct: settings.repairThreshold,
    autoCloak: settings.autoCloak,
    skipBlacklist: false,
    isCombatBot: true,
    joinBattles: true,
  });

  await bot.refreshLocation();
  return arrived && (bot.system || "").toLowerCase() === target;
}

async function scanAndGetPOI(ctx: RoutineContext, poiId: string): Promise<any> {
  const { bot } = ctx;
  
  ctx.log("mine_sweeper", `Scanning POI: ${poiId}`);
  const scanResp = await bot.exec("scan", {});
  if (scanResp.error) {
    ctx.log("error", `Scan failed at ${poiId}: ${scanResp.error.message}`);
    return null;
  }
  
  await ctx.sleep(2000);
  
  const poiResp = await bot.exec("get_poi", { poi_id: poiId });
  if (poiResp.error) {
    ctx.log("error", `get_poi failed at ${poiId}: ${poiResp.error.message}`);
    return null;
  }
  
  return poiResp.result;
}

async function recoverMinesAtPOI(ctx: RoutineContext, poiId: string, settings: MineSweeperSettings, module: MineClearerModule): Promise<boolean> {
  const { bot } = ctx;
  let consecutiveFailures = 0;
  const maxConsecutiveFailures = 5;
  let firstRecovery = true;
  
  while (bot.state === "running") {
    if (await checkAndHandleBattle(ctx, settings)) {
      continue;
    }
    
    await bot.refreshShip();
    await bot.refreshCargo();
    
    const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    if (hullPct <= settings.repairThreshold) {
      ctx.log("warn", `Hull critical (${hullPct}% ≤ ${settings.repairThreshold}%) — returning home for repairs`);
      return false;
    }
    
    const shieldPct = bot.maxShield > 0 ? Math.round((bot.shield / bot.maxShield) * 100) : 100;
    if (shieldPct < settings.shieldRechargePct) {
      ctx.log("mine_sweeper", `Shields at ${shieldPct}% — recharging to ${settings.shieldRechargePct}%`);
      await topUpShields(ctx, settings.shieldRechargePct);
    }
    
    const cargoPct = bot.cargoMax > 0 ? Math.round((bot.cargo / bot.cargoMax) * 100) : 0;
    if (cargoPct >= settings.cargoFullThreshold) {
      ctx.log("mine_sweeper", `Cargo full (${cargoPct}% ≥ ${settings.cargoFullThreshold}%) — returning home to deposit`);
      return false;
    }
    
    const fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
    if (fuelPct <= settings.refuelThreshold) {
      // Check for fuel cells in cargo to use before returning home
      await bot.refreshCargo();
      const hasFuelCells = bot.inventory.some((i) => getFuelCellFuelValue(i.itemId) > 0 && (i.quantity || 0) > 0);
      if (hasFuelCells) {
        ctx.log("mine_sweeper", `Fuel low (${fuelPct}%) — using cargo fuel cells`);
        const refuelResp = await bot.exec("refuel");
        if (!refuelResp.error) {
          const result = refuelResp.result as { structuredContent?: { details?: { fuel_now?: number; fuel_max?: number } } } | undefined;
          if (result?.structuredContent?.details?.fuel_now != null) {
            // Use the fuel level from the refuel response directly
            const details = result.structuredContent.details;
            const newFuel = details.fuel_now ?? 0;
            const maxFuel = details.fuel_max ?? bot.maxFuel;
            const newFuelPct = maxFuel > 0 ? Math.round((newFuel / maxFuel) * 100) : 100;
            ctx.log("mine_sweeper", `Refueled from cargo — fuel now ${newFuelPct}% (${newFuel}/${maxFuel})`);
            if (newFuelPct > settings.refuelThreshold) {
              continue;
            }
          } else {
            // Fallback: wait for server tick and refresh
            await ctx.sleep(2000);
            await bot.refreshShip();
            await bot.refreshCargo();
            const newFuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
            ctx.log("mine_sweeper", `Refueled from cargo — fuel now ${newFuelPct}%`);
            if (newFuelPct > settings.refuelThreshold) {
              continue;
            }
          }
        }
      }
      ctx.log("mine_sweeper", `Fuel low (${fuelPct}% ≤ ${settings.refuelThreshold}%) — returning home to refuel`);
      return false;
    }
    
    // Check fuel cell quantity in cargo
    await bot.refreshCargo();
    let fuelCellCount = 0;
    for (const item of bot.inventory || []) {
      if (getFuelCellFuelValue(item.itemId) > 0) {
        fuelCellCount += item.quantity || 0;
      }
    }
    if (fuelCellCount > 0 && fuelCellCount < settings.minFuelCells) {
      ctx.log("mine_sweeper", `Fuel cells in cargo (${fuelCellCount}) below minimum (${settings.minFuelCells}) — returning home to restock`);
      return false;
    }
    
    if (firstRecovery) {
      ctx.log("mine_sweeper", `🔧 Starting mine recovery at ${poiId} using ${module.name}`);
      firstRecovery = false;
    }
    
    const resp = await bot.exec("use_item", { id: module.uuid });
    
    if (resp.error) {
      const errorMsg = resp.error.message;
      
      if (errorMsg.includes("no_visible_mines")) {
        ctx.log("mine_sweeper", `No visible mines at ${poiId} — moving to next POI`);
        return true;
      }
      
      if (errorMsg.includes("cargo") || errorMsg.includes("full")) {
        ctx.log("warn", "Cargo full during mine recovery — returning home to deposit");
        return false;
      }
      
      if (errorMsg.includes("did not come free")) {
        consecutiveFailures++;
        ctx.log("mine_sweeper", `Mine did not come free (${consecutiveFailures}/${maxConsecutiveFailures})`);
        if (consecutiveFailures >= maxConsecutiveFailures) {
          ctx.log("mine_sweeper", "Too many consecutive failures — moving to next POI");
          return true;
        }
        await ctx.sleep(3000);
        continue;
      }
      
      if (errorMsg.includes("detonated harmlessly")) {
        ctx.log("mine_sweeper", "Mine detonated harmlessly — continuing");
        consecutiveFailures = 0;
        await ctx.sleep(2000);
        continue;
      }
      
      if (errorMsg.includes("detonated on your ship")) {
        const dmgMatch = errorMsg.match(/(\d+)\s*damage/i);
        const dmg = dmgMatch ? parseInt(dmgMatch[1], 10) : 0;
        ctx.log("warn", `Mine detonated on ship for ${dmg} damage`);
        
        await bot.refreshShip();
        const newHullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
        if (newHullPct <= settings.repairThreshold) {
          ctx.log("warn", `Hull critical after mine detonation (${newHullPct}%) — returning home`);
          return false;
        }
        
        if (dmg > settings.maxDamageBeforeRepair) {
          ctx.log("mine_sweeper", `High damage (${dmg} > ${settings.maxDamageBeforeRepair}) — repairing`);
          await useRepairKits(ctx);
          await topUpShields(ctx, settings.shieldRechargePct);
        }
        
        consecutiveFailures = 0;
        await ctx.sleep(3000);
        continue;
      }
      
      if (errorMsg.includes("Recovered") || errorMsg.includes("mine_type") || errorMsg.includes("placer")) {
        logMineRecovery(ctx, errorMsg);
        consecutiveFailures = 0;
        await ctx.sleep(2000);
        continue;
      }
      
      consecutiveFailures++;
      await ctx.sleep(3000);
      continue;
    }
    
    const resultMsg = resp.result ? JSON.stringify(resp.result) : "success";
    
    if (typeof resultMsg === "string") {
      if (resultMsg.includes("no_visible_mines")) {
        ctx.log("mine_sweeper", `No visible mines at ${poiId} — moving to next POI`);
        return true;
      }
      if (resultMsg.includes("cargo") && resultMsg.includes("full")) {
        ctx.log("warn", "Cargo full during mine recovery — returning home to deposit");
        return false;
      }
      if (resultMsg.includes("did not come free")) {
        consecutiveFailures++;
        if (consecutiveFailures >= maxConsecutiveFailures) {
          return true;
        }
      } else if (resultMsg.includes("detonated harmlessly")) {
        ctx.log("mine_sweeper", "Mine detonated harmlessly");
        consecutiveFailures = 0;
      } else if (resultMsg.includes("detonated on your ship")) {
        const dmgMatch = resultMsg.match(/(\d+)\s*damage/i);
        const dmg = dmgMatch ? parseInt(dmgMatch[1], 10) : 0;
        ctx.log("warn", `Mine detonated on ship for ${dmg} damage`);
        if (dmg > settings.maxDamageBeforeRepair) {
          await useRepairKits(ctx);
          await topUpShields(ctx, settings.shieldRechargePct);
        }
        consecutiveFailures = 0;
      } else if (resultMsg.includes("Recovered") || resultMsg.includes("mine_type") || resultMsg.includes("placer")) {
        logMineRecovery(ctx, resultMsg);
        consecutiveFailures = 0;
      }
    }
    
    await ctx.sleep(settings.scanIntervalMs);
  }
  
  return true;
}

function logMineRecovery(ctx: RoutineContext, msg: string): void {
  try {
    const data = JSON.parse(msg);
    const placer = data.placer || "Unknown";
    const mineType = data.mine_type || data.item_name || "Unknown";
    const qty = data.quantity_used || data.quantity || 1;
    const outcome = data.clear_outcome || "recovered";
    
    const placerColor = `<span class="ansi-red ansi-bright">${placer}</span>`;
    const mineColor = `<span class="ansi-yellow">${mineType}</span>`;
    const outcomeColor = outcome === "recovered" 
      ? `<span class="ansi-green">${outcome}</span>` 
      : `<span class="ansi-yellow">${outcome}</span>`;
    
    ctx.log("mine_sweeper", `⛏ ${outcomeColor} ${qty}x ${mineColor} placed by ${placerColor}`);
  } catch {
    ctx.log("mine_sweeper", `✅ ${msg}`);
  }
}

async function ensureConsumables(ctx: RoutineContext, settings: MineSweeperSettings): Promise<void> {
  const { bot } = ctx;
  
  if (!bot.docked) return;
  
  await bot.refreshCargo();
  
  const countItem = (name: string) => {
    const item = bot.inventory?.find(i => i.itemId.toLowerCase() === name.toLowerCase());
    return item?.quantity || 0;
  };
  
  const shieldCharges = countItem("shield_charge");
  if (shieldCharges < settings.desiredShieldCharges) {
    const needed = settings.desiredShieldCharges - shieldCharges;
    ctx.log("mine_sweeper", `Withdrawing ${needed} shield_charge from storage`);
    await bot.exec("storage", { action: "withdraw", target: "faction", item_id: "shield_charge", quantity: needed });
  }
  
  const repairKits = countItem("advanced_repair_kit") + countItem("repair_kit");
  if (repairKits < settings.desiredRepairKits) {
    const needed = settings.desiredRepairKits - repairKits;
    ctx.log("mine_sweeper", `Withdrawing ${needed} repair kits from storage`);
    await bot.exec("storage", { action: "withdraw", target: "faction", item_id: "advanced_repair_kit", quantity: needed });
  }
  
  if (settings.desiredFuelCells > 0) {
    let fuelCells = 0;
    for (const item of bot.inventory || []) {
      const id = item.itemId.toLowerCase();
      if (id === "fuel_cell" || id === "premium_fuel_cell" || id === "military_fuel_cell") {
        fuelCells += item.quantity;
      }
    }
    if (fuelCells < settings.desiredFuelCells) {
      const needed = settings.desiredFuelCells - fuelCells;
      ctx.log("mine_sweeper", `Withdrawing ${needed} fuel cells from storage`);
      await bot.exec("storage", { action: "withdraw", target: "faction", item_id: "military_fuel_cell", quantity: needed });
    }
  }
  
  if (settings.desiredMFCs > 0) {
    const mfcs = countItem("military_fuel_cell");
    if (mfcs < settings.desiredMFCs) {
      const needed = settings.desiredMFCs - mfcs;
      ctx.log("mine_sweeper", `Withdrawing ${needed} MFCs from storage`);
      await bot.exec("storage", { action: "withdraw", target: "faction", item_id: "military_fuel_cell", quantity: needed });
    }
  }
}

async function returnHomeAndResupply(ctx: RoutineContext, settings: MineSweeperSettings): Promise<void> {
  const { bot } = ctx;
  
  const homeStation = settings.homeStation || "";
  
  if (!homeStation) {
    ctx.log("error", "No home base configured — cannot return to resupply");
    await ctx.sleep(30000);
    return;
  }
  
  ctx.log("system", `Returning to home base ${homeStation} — depositing loot + restocking...`);
  
  const safetyOpts = {
    fuelThresholdPct: 10,
    hullThresholdPct: settings.repairThreshold,
    autoCloak: settings.autoCloak,
    skipBlacklist: true,
    isCombatBot: true,
    joinBattles: true,
  };
  
  const parts = splitHomeStation(homeStation);
  const effHomeSystem = parts.system;
  
  if (effHomeSystem) {
    const arrived = await navigateToSystem(ctx, effHomeSystem, safetyOpts);
    await bot.refreshLocation();
    if (!arrived || (bot.system || "").toLowerCase() !== effHomeSystem.toLowerCase()) {
      ctx.log("error", `Could not reach home system ${effHomeSystem}`);
      await ctx.sleep(30000);
      return;
    }
  }
  
  const docked = parts.poi
    ? await ensureDocked(ctx, true, 0, { targetStationId: parts.poi, strictTarget: true })
    : await ensureDocked(ctx, true, 0, { strictTarget: true });
  
  if (!docked) {
    ctx.log("error", `Could not dock at home base`);
    await ctx.sleep(30000);
    return;
  }
  
  await depositNonFuelCargo(ctx);
  await collectFromStorage(ctx);
  await ensureConsumables(ctx, settings);
  await ensureAmmoLoaded(ctx, settings.ammoThreshold, settings.maxReloadAttempts, settings.ammoReloadAbsoluteThreshold, settings.ammoReloadPercentThreshold);
  await ensureInsured(ctx);
  await bot.checkSkills();
  // Refuel at home station (free faction fuel)
  await tryRefuel(ctx);
  await ensureUndocked(ctx);
  
  ctx.log("info", "Resupplied at home base — resuming mine sweeping");
}

function splitHomeStation(homeStation: string): { system: string; poi: string } {
  if (!homeStation) return { system: "", poi: "" };
  if (homeStation.includes("|")) {
    const [sys, poi] = homeStation.split("|");
    return { system: (sys || "").trim(), poi: (poi || "").trim() };
  }
  return { system: "", poi: homeStation.trim() };
}

export const mineSweeperRoutine: Routine = async function* (ctx: RoutineContext) {
  const { bot } = ctx;
  const username = bot.username;
  
  ctx.log("system", `🧹 Mine Sweeper routine started for ${username}`);
  yield "start";
  
  let settings = getMineSweeperSettings(username);
  
  if (settings.cloakOnStart) {
    ctx.log("mine_sweeper", "Enabling cloak on start...");
    yield "cloak";
    await bot.exec("cloak", { enable: true });
  }
  
  yield "detect_module";
  const module = await detectMineClearerModule(ctx);
  if (!module) {
    ctx.log("error", "No mine clearer module (I, II, or III) found on ship — cannot sweep mines");
    return;
  }
  
  yield "fit_mods";
  await ensureModsFitted(ctx, getModProfile("mine_sweeper"));
  
  yield "death_check";
  await detectAndRecoverFromDeath(ctx);
  
  let poiIndex = 0;
  let pois: string[] = [];
  let sweepStartIndex = 0;
  let currentSystemIndex = 0;
  let currentPatrolSystems: string[] = [];
  
  // Initialize patrol systems from settings (which already includes assigned profile's systems)
  if (settings.usePatrolProfiles && settings._patrolSystems.length > 0) {
    currentPatrolSystems = settings._patrolSystems;
    ctx.log("mine_sweeper", `Using patrol profile "${settings.activePatrolProfile}" with ${currentPatrolSystems.length} systems`);
  }
  
  while (bot.state === "running") {
    settings = getMineSweeperSettings(username);
    
    // Re-check patrol profile in case it changed
    if (settings.usePatrolProfiles && settings._patrolSystems.length > 0) {
      if (currentPatrolSystems.length === 0 || currentPatrolSystems.join(",") !== settings._patrolSystems.join(",")) {
        currentPatrolSystems = settings._patrolSystems;
        currentSystemIndex = 0;
        pois = [];
        poiIndex = 0;
        sweepStartIndex = 0;
        ctx.log("mine_sweeper", `Patrol profile updated: "${settings.activePatrolProfile}" with ${currentPatrolSystems.length} systems`);
      }
    } else {
      // Not using patrol profiles
      currentPatrolSystems = [];
    }
    
    if (await checkAndHandleBattle(ctx, settings)) {
      yield "battle_handled";
      await ctx.sleep(5000);
      continue;
    }
    
    await bot.refreshShip();
    await bot.refreshCargo();
    
    const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    if (hullPct <= settings.repairThreshold) {
      ctx.log("warn", `Hull at ${hullPct}% — returning home for repairs`);
      yield "return_home";
      await returnHomeAndResupply(ctx, settings);
      poiIndex = 0;
      sweepStartIndex = 0;
      continue;
    }
    
    const cargoPct = bot.cargoMax > 0 ? Math.round((bot.cargo / bot.cargoMax) * 100) : 0;
    if (cargoPct >= settings.cargoFullThreshold) {
      ctx.log("mine_sweeper", `Cargo at ${cargoPct}% — returning home to deposit`);
      yield "return_home";
      await returnHomeAndResupply(ctx, settings);
      poiIndex = 0;
      sweepStartIndex = 0;
      continue;
    }
    
    // Determine target system
    let targetSystem: string;
    if (currentPatrolSystems.length > 0) {
      if (currentSystemIndex >= currentPatrolSystems.length) {
        ctx.log("mine_sweeper", `Completed patrol profile — restarting from first system`);
        currentSystemIndex = 0;
        pois = [];
        poiIndex = 0;
      }
      targetSystem = currentPatrolSystems[currentSystemIndex];
    } else {
      targetSystem = settings.targetSystem;
    }
    
    if (!targetSystem) {
      ctx.log("error", "No target system configured for Mine Sweeper");
      await ctx.sleep(30000);
      continue;
    }
    
    yield "navigate";
    const atTargetSystem = await navigateToTargetSystemWithTarget(ctx, settings, targetSystem);
    if (!atTargetSystem) {
      ctx.log("error", `Failed to reach target system: ${targetSystem}`);
      await ctx.sleep(30000);
      continue;
    }
    
if (pois.length === 0) {
      const { pois: systemPois } = await getSystemInfo(ctx);
      pois = systemPois
        .filter(p => !p.hidden)
        .map(p => p.id);
    
      if (pois.length === 0) {
        ctx.log("warn", `No POIs found in ${targetSystem}`);
        if (currentPatrolSystems.length > 0) {
          currentSystemIndex++;
          pois = [];
          poiIndex = 0;
          await ctx.sleep(5000);
          continue;
        } else {
          await ctx.sleep(60000);
          continue;
        }
      }
    
      // Start scanning from the POI we landed on, wrapping around to cover all POIs
      await bot.refreshLocation();
      const currentPoi = bot.poi;
      sweepStartIndex = 0;
      if (currentPoi) {
        const idx = pois.indexOf(currentPoi);
        if (idx >= 0) {
          sweepStartIndex = idx;
          poiIndex = idx;
          ctx.log("mine_sweeper", `Landed at ${currentPoi} — starting scan from POI ${poiIndex + 1}/${pois.length}`);
        }
      }
    
      ctx.log("mine_sweeper", `Found ${pois.length} POIs to scan in ${targetSystem}`);
    }
    
    if (poiIndex >= pois.length) {
      if (sweepStartIndex > 0) {
        // Wrapped past the end — scan the POIs before the one we landed on
        pois = pois.slice(0, sweepStartIndex);
        poiIndex = 0;
        sweepStartIndex = 0;
        ctx.log("mine_sweeper", `Wrapped in ${targetSystem} — ${pois.length} unscanned POI(s) remaining`);
        await ctx.sleep(settings.scanIntervalMs);
        continue;
      }
      ctx.log("mine_sweeper", `Completed full POI sweep in ${targetSystem} — moving to next system`);
      poiIndex = 0;
      pois = [];
      if (currentPatrolSystems.length > 0) {
        currentSystemIndex++;
      }
      await ctx.sleep(settings.scanIntervalMs);
      continue;
    }
    
    const currentPoi = pois[poiIndex];
    
    await bot.refreshLocation();
    if (bot.poi !== currentPoi) {
      ctx.log("mine_sweeper", `Moving to POI: ${currentPoi}`);
      yield "move_poi";
      const moveResp = await bot.exec("travel", { target_poi: currentPoi });
      if (moveResp.error) {
        ctx.log("error", `Failed to move to ${currentPoi}: ${moveResp.error.message}`);
        poiIndex++;
        await ctx.sleep(5000);
        continue;
      }
      await ctx.sleep(3000);
    }
    
    yield "scan";
    const poiData = await scanAndGetPOI(ctx, currentPoi);
    if (!poiData) {
      poiIndex++;
      await ctx.sleep(settings.scanIntervalMs);
        continue;
    }
    
    const mines = poiData.mines || [];
    const visibleMines = mines.filter((m: any) => m.visible !== false);
    
    if (visibleMines.length === 0) {
      ctx.log("mine_sweeper", `No visible mines at ${currentPoi} — moving to next POI`);
      poiIndex++;
      await ctx.sleep(settings.scanIntervalMs);
        continue;
    }
    
    ctx.log("mine_sweeper", `Found ${visibleMines.length} mine(s) at ${currentPoi} — starting recovery`);
    yield "recover_mines";
    
    const shouldContinue = await recoverMinesAtPOI(ctx, currentPoi, settings, module);
    
    if (!shouldContinue) {
      yield "return_home";
      await returnHomeAndResupply(ctx, settings);
      poiIndex = 0;
      sweepStartIndex = 0;
        continue;
    }
    
    poiIndex++;
    await ctx.sleep(settings.scanIntervalMs);
  }
  
  ctx.log("system", "Mine Sweeper routine stopped");
  yield "stop";
};

export function setMineSweeperTargetSystem(username: string, system: string): void {
  writeSettings({ [username]: { targetSystem: system } });
}

export function setMineSweeperHomeStation(username: string, homeStation: string): void {
  writeSettings({ [username]: { mineSweeperHomeStation: homeStation } });
}