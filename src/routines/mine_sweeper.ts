import type { Routine, RoutineContext } from "../bot.js";
import { mapStore } from "../mapstore.js";
import { getEffectiveSystemBlacklist } from "../web/server.js";
import { writeSettings, readSettings } from "./common.js";
import {
  findStation,
  isStationPoi,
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
  homeSystem: string;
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
  useItems: string[];
  scanIntervalMs: number;
  maxDamageBeforeRepair: number;
}

function getMineSweeperSettings(username?: string): MineSweeperSettings {
  const all = readSettings();
  const ms = all.mine_sweeper || {};
  const botOverrides = username ? (all[username] || {}) : {};

  return {
    targetSystem: (botOverrides.targetSystem as string) || (ms.targetSystem as string) || "",
    homeSystem: (botOverrides.homeSystem as string) || (botOverrides.mineSweeperHomeSystem as string) || (ms.homeSystem as string) || (all.return_home?.homeSystem as string) || "",
    homeStation: (botOverrides.homeStation as string) || (botOverrides.mineSweeperHomeStation as string) || (ms.homeStation as string) || (all.return_home?.homeStation as string) || "",
    refuelThreshold: (ms.refuelThreshold as number) || 40,
    repairThreshold: (ms.repairThreshold as number) || 30,
    cargoFullThreshold: (ms.cargoFullThreshold as number) || 90,
    shieldRechargePct: (ms.shieldRechargePct as number) || 80,
    desiredShieldCharges: (ms.desiredShieldCharges as number) || 20,
    desiredRepairKits: (ms.desiredRepairKits as number) || 12,
    desiredFuelCells: (ms.desiredFuelCells as number) || -1,
    desiredAmmoBoxes: (ms.desiredAmmoBoxes as number) || -1,
    desiredMFCs: (ms.desiredMFCs as number) || 10,
    autoCloak: (ms.autoCloak as boolean) ?? false,
    cloakOnStart: (ms.cloakOnStart as boolean) ?? false,
    stopOnDeath: (ms.stopOnDeath as boolean) ?? false,
    useItems: Array.isArray(ms.useItems) ? ms.useItems : ["mine_clearer_1", "mine_clearer_2", "mine_clearer_3"],
    scanIntervalMs: (ms.scanIntervalMs as number) || 5000,
    maxDamageBeforeRepair: (ms.maxDamageBeforeRepair as number) || 100,
  };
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
  const { bot } = ctx;
  if (!settings.targetSystem) {
    ctx.log("error", "No target system configured for Mine Sweeper");
    return false;
  }

  await bot.refreshLocation();
  const currentSystem = (bot.system || "").toLowerCase();
  const targetSystem = settings.targetSystem.toLowerCase();

  if (currentSystem === targetSystem) {
    return true;
  }

  ctx.log("system", `Navigating to target system: ${settings.targetSystem}`);
  const blacklist = getEffectiveSystemBlacklist(bot);
  const arrived = await navigateToSystem(ctx, settings.targetSystem, {
    fuelThresholdPct: settings.refuelThreshold,
    hullThresholdPct: settings.repairThreshold,
    autoCloak: settings.autoCloak,
    skipBlacklist: false,
    isCombatBot: true,
    joinBattles: true,
  });

  await bot.refreshLocation();
  return arrived && (bot.system || "").toLowerCase() === targetSystem;
}

async function scanAndGetPOI(ctx: RoutineContext, poiId: string): Promise<any> {
  const { bot } = ctx;
  
  ctx.log("mine_sweeper", `Scanning POI: ${poiId}`);
  const scanResp = await bot.exec("scan", { poi_id: poiId });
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

function findMineClearer(ctx: RoutineContext): { itemId: string; name: string } | null {
  const { bot } = ctx;
  const settings = getMineSweeperSettings(bot.username);
  
  for (const itemName of settings.useItems) {
    const item = bot.inventory?.find(i => i.itemId.toLowerCase() === itemName.toLowerCase());
    if (item && item.quantity > 0) {
      return { itemId: item.itemId, name: item.itemId };
    }
  }
  
  return null;
}

async function recoverMinesAtPOI(ctx: RoutineContext, poiId: string, settings: MineSweeperSettings): Promise<boolean> {
  const { bot } = ctx;
  let consecutiveFailures = 0;
  const maxConsecutiveFailures = 5;
  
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
    
    const clearer = findMineClearer(ctx);
    if (!clearer) {
      ctx.log("error", "No mine clearer items available — returning home to restock");
      return false;
    }
    
    ctx.log("mine_sweeper", `Using ${clearer.name} (${clearer.itemId}) to recover mine at ${poiId}`);
    const resp = await bot.exec("use_item", { id: clearer.itemId });
    
    if (resp.error) {
      const errorMsg = resp.error.message;
      ctx.log("mine_sweeper", `Mine recovery error: ${errorMsg}`);
      
      if (errorMsg.includes("no_visible_mines")) {
        ctx.log("mine_sweeper", "No visible mines at this POI — moving to next POI");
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
      
      if (errorMsg.includes("Recovered")) {
        ctx.log("mine_sweeper", `✅ ${errorMsg}`);
        consecutiveFailures = 0;
        await ctx.sleep(2000);
        continue;
      }
      
      consecutiveFailures++;
      await ctx.sleep(3000);
      continue;
    }
    
    const resultMsg = resp.result ? JSON.stringify(resp.result) : "success";
    ctx.log("mine_sweeper", `Mine recovery result: ${resultMsg}`);
    
    if (typeof resultMsg === "string") {
      if (resultMsg.includes("no_visible_mines")) {
        ctx.log("mine_sweeper", "No visible mines at this POI — moving to next POI");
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
        consecutiveFailures = 0;
      } else if (resultMsg.includes("detonated on your ship")) {
        const dmgMatch = resultMsg.match(/(\d+)\s*damage/i);
        const dmg = dmgMatch ? parseInt(dmgMatch[1], 10) : 0;
        if (dmg > settings.maxDamageBeforeRepair) {
          await useRepairKits(ctx);
          await topUpShields(ctx, settings.shieldRechargePct);
        }
        consecutiveFailures = 0;
      } else if (resultMsg.includes("Recovered")) {
        consecutiveFailures = 0;
      }
    }
    
    await ctx.sleep(settings.scanIntervalMs);
  }
  
  return true;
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
  
  if (settings.desiredAmmoBoxes > 0) {
    const ammoBoxes = countItem("ammo_box");
    if (ammoBoxes < settings.desiredAmmoBoxes) {
      const needed = settings.desiredAmmoBoxes - ammoBoxes;
      ctx.log("mine_sweeper", `Withdrawing ${needed} ammo boxes from storage`);
      await bot.exec("storage", { action: "withdraw", target: "faction", item_id: "ammo_box", quantity: needed });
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
  
  for (const itemName of settings.useItems) {
    const count = countItem(itemName);
    if (count === 0) {
      ctx.log("warn", `No ${itemName} in cargo — withdrawing from storage`);
      await bot.exec("storage", { action: "withdraw", target: "faction", item_id: itemName, quantity: 5 });
    }
  }
}

async function returnHomeAndResupply(ctx: RoutineContext, settings: MineSweeperSettings): Promise<void> {
  const { bot } = ctx;
  
  const homeSystem = settings.homeSystem || "";
  const homeStation = settings.homeStation || "";
  
  if (!homeSystem && !homeStation) {
    ctx.log("error", "No home base configured — cannot return to resupply");
    await ctx.sleep(30000);
    return;
  }
  
  ctx.log("system", `Returning to home base ${homeStation || homeSystem} — depositing loot + restocking...`);
  
  const safetyOpts = {
    fuelThresholdPct: 10,
    hullThresholdPct: settings.repairThreshold,
    autoCloak: settings.autoCloak,
    skipBlacklist: true,
    isCombatBot: true,
    joinBattles: true,
  };
  
  const parts = splitHomeStation(homeStation);
  const effHomeSystem = parts.system || homeSystem;
  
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
  await ensureAmmoLoaded(ctx, 5, 3, 1, 25);
  await ensureInsured(ctx);
  await bot.checkSkills();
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
  
  yield "fit_mods";
  await ensureModsFitted(ctx, getModProfile("mine_sweeper"));
  
  yield "death_check";
  await detectAndRecoverFromDeath(ctx);
  
  let poiIndex = 0;
  let pois: string[] = [];
  
  while (bot.state === "running") {
    settings = getMineSweeperSettings(username);
    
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
      continue;
    }
    
    const cargoPct = bot.cargoMax > 0 ? Math.round((bot.cargo / bot.cargoMax) * 100) : 0;
    if (cargoPct >= settings.cargoFullThreshold) {
      ctx.log("mine_sweeper", `Cargo at ${cargoPct}% — returning home to deposit`);
      yield "return_home";
      await returnHomeAndResupply(ctx, settings);
      poiIndex = 0;
      continue;
    }
    
    const clearer = findMineClearer(ctx);
    if (!clearer) {
      ctx.log("warn", "No mine clearer items — returning home to restock");
      yield "return_home";
      await returnHomeAndResupply(ctx, settings);
      poiIndex = 0;
      continue;
    }
    
    yield "navigate";
    const atTargetSystem = await navigateToTargetSystem(ctx, settings);
    if (!atTargetSystem) {
      ctx.log("error", "Failed to reach target system");
      await ctx.sleep(30000);
      continue;
    }
    
    if (pois.length === 0) {
      const { pois: systemPois } = await getSystemInfo(ctx);
      pois = systemPois
        .filter(p => !isStationPoi(p) && !p.hidden)
        .map(p => p.id);
      
      if (pois.length === 0) {
        ctx.log("warn", "No POIs found in target system");
        await ctx.sleep(60000);
        continue;
      }
      
      ctx.log("mine_sweeper", `Found ${pois.length} POIs to scan`);
    }
    
    if (poiIndex >= pois.length) {
      ctx.log("mine_sweeper", "Completed full POI sweep — restarting from first POI");
      poiIndex = 0;
      
      const { pois: systemPois } = await getSystemInfo(ctx);
      pois = systemPois
        .filter(p => !isStationPoi(p) && !p.hidden)
        .map(p => p.id);
    }
    
    const currentPoi = pois[poiIndex];
    
    await bot.refreshLocation();
    if (bot.poi !== currentPoi) {
      ctx.log("mine_sweeper", `Moving to POI: ${currentPoi}`);
      yield "move_poi";
      const moveResp = await bot.exec("move", { poi_id: currentPoi });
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
    
    const shouldContinue = await recoverMinesAtPOI(ctx, currentPoi, settings);
    
    if (!shouldContinue) {
      yield "return_home";
      await returnHomeAndResupply(ctx, settings);
      poiIndex = 0;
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

export function setMineSweeperHomeBase(username: string, homeSystem: string, homeStation: string): void {
  writeSettings({ [username]: { mineSweeperHomeSystem: homeSystem, mineSweeperHomeStation: homeStation } });
}

export function setMineSweeperUseItems(username: string, items: string[]): void {
  writeSettings({ mine_sweeper: { useItems: items } });
}