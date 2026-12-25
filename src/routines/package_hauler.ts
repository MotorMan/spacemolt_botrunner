import type { Bot, CargoItem, Routine, RoutineContext } from "../bot.js";
import {
  ensureDocked,
  ensureFueled,
  navigateToSystem,
  verifyCargoDelta,
  cargoUsedFromInventory,
  PACKAGE_CARGO_SIZE,
  getItemSize,
  tryRefuel,
  isFuelCellItem,
  readSettings,
} from "./common.js";
import { mapStore } from "../mapstore.js";
import { shippingStore, contractTier, type ShippingContract } from "../shippingStore.js";
import { EMPIRE_STATIONS } from "../empireStations.js";

const DEFAULT_SETTINGS: PackageHaulerSettings = {
  homeSystem: "",
  homeStation: "",
  fuelCellsOnBoard: 20,
  fuelResupplyMin: 2,
  fuelResupplyPct: 50,
  maxPackagesPerTrip: 6,
  minTier: 1,
  serviceLevel: "any",
  requirePositiveRep: true,
  santaMode: false,
};

export interface PackageHaulerSettings {
  homeSystem: string;
  homeStation: string;
  fuelCellsOnBoard: number;
  fuelResupplyMin: number;
  fuelResupplyPct: number;
  maxPackagesPerTrip: number;
  minTier: number;
  serviceLevel: "standard" | "priority" | "any";
  requirePositiveRep: boolean;
  santaMode: boolean;
}

function getSettings(bot: Bot): PackageHaulerSettings {
  const settings = readSettings();
  const general = (settings.general as Record<string, unknown>) || {};
  const global = (settings.package_hauler as Record<string, unknown>) || {};
  const perBot = bot.username ? (settings[bot.username] as Record<string, unknown>) || {} : {};
  const botHauler = (perBot.package_hauler as Record<string, unknown>) || {};
  // Default home base to the pre-set global home base so hundreds of bots don't
  // each need their own home system/station entered. Per-bot > global > general > last resort.
  return {
    homeSystem: (botHauler.homeSystem ?? global.homeSystem ?? general.homeSystem ?? DEFAULT_SETTINGS.homeSystem) as string,
    homeStation: (botHauler.homeStation ?? global.homeStation ?? general.homeStation ?? DEFAULT_SETTINGS.homeStation) as string,
    fuelCellsOnBoard: Number(botHauler.fuelCellsOnBoard ?? global.fuelCellsOnBoard ?? DEFAULT_SETTINGS.fuelCellsOnBoard),
    fuelResupplyMin: Number(botHauler.fuelResupplyMin ?? global.fuelResupplyMin ?? DEFAULT_SETTINGS.fuelResupplyMin),
    fuelResupplyPct: Number(botHauler.fuelResupplyPct ?? global.fuelResupplyPct ?? DEFAULT_SETTINGS.fuelResupplyPct),
    maxPackagesPerTrip: Number(botHauler.maxPackagesPerTrip ?? global.maxPackagesPerTrip ?? DEFAULT_SETTINGS.maxPackagesPerTrip),
    minTier: Number(botHauler.minTier ?? global.minTier ?? DEFAULT_SETTINGS.minTier),
    serviceLevel: (botHauler.serviceLevel ?? global.serviceLevel ?? DEFAULT_SETTINGS.serviceLevel) as PackageHaulerSettings["serviceLevel"],
    requirePositiveRep: botHauler.requirePositiveRep ?? global.requirePositiveRep ?? DEFAULT_SETTINGS.requirePositiveRep,
    santaMode: botHauler.santaMode ?? global.santaMode ?? DEFAULT_SETTINGS.santaMode,
  } as PackageHaulerSettings;
}

function fuelCellCount(bot: Bot): number {
  let sum = 0;
  for (const item of bot.inventory) {
    if (isFuelCellItem(item.itemId)) sum += item.quantity || 0;
  }
  return sum;
}

function resolveStationSystem(stationId: string): string | null {
  return mapStore.resolveStationIdentity(stationId).systemId || null;
}

/** Resolve Santa delivery destination: home station if public, else nearest empire capital. */
async function resolveSantaDestination(ctx: RoutineContext, settings: PackageHaulerSettings): Promise<{ systemId: string; stationId: string } | null> {
  const { bot } = ctx;

  // 1. Try home station if public.
  if (settings.homeStation) {
    try {
      const baseResp = await bot.exec("get_base", { base_id: settings.homeStation });
      if (!baseResp.error && baseResp.result) {
        const base = baseResp.result as { public_access?: boolean; system_id?: string };
        if (base.public_access) {
          const systemId = base.system_id || resolveStationSystem(settings.homeStation);
          if (systemId) return { systemId, stationId: settings.homeStation };
        }
      }
    } catch { /* get_base failed — fall through to empire capital */ }
  }

  // 2. Fall back to nearest empire capital by system distance.
  const candidates: Array<{ systemId: string; stationId: string; empire: string }> = [];
  for (const [empire, stations] of Object.entries(EMPIRE_STATIONS)) {
    for (const s of stations) {
      candidates.push({ systemId: s.systemId, stationId: s.poiId, empire });
    }
  }

  // Sort by route distance from current system.
  const currentSystem = bot.system;
  candidates.sort((a, b) => {
    const da = currentSystem && mapStore.findRoute ? mapStore.findRoute(currentSystem, a.systemId)?.length ?? 999 : 999;
    const db = currentSystem && mapStore.findRoute ? mapStore.findRoute(currentSystem, b.systemId)?.length ?? 999 : 999;
    return da - db;
  });

  return candidates[0] ?? null;
}

async function goHomeAndResupply(ctx: RoutineContext, settings: PackageHaulerSettings): Promise<void> {
  const { bot } = ctx;
  if (!settings.homeSystem) {
    ctx.log("error", "Package Hauler: no homeSystem configured — cannot resupply");
    return;
  }
  ctx.log("system", `Package Hauler: returning home to ${settings.homeSystem} to resupply...`);
  const navigated = await navigateToSystem(ctx, settings.homeSystem, {
    fuelThresholdPct: 25,
    hullThresholdPct: 40,
    preferServerRoute: true,
    allowWormholes: true,
  });
  if (!navigated) {
    ctx.log("error", `Package Hauler: failed to navigate home to ${settings.homeSystem}`);
    return;
  }
  const docked = await ensureDocked(
    ctx,
    true,
    0,
    settings.homeStation ? { targetStationId: settings.homeStation } : undefined,
  );
  if (!docked) {
    ctx.log("error", `Package Hauler: failed to dock at home${settings.homeStation ? ` (${settings.homeStation})` : ""}`);
    return;
  }
  // Top off the tank.
  await tryRefuel(ctx);
  // Restock cargo fuel cells up to fuelCellsOnBoard.
  let need = settings.fuelCellsOnBoard - fuelCellCount(bot);
  if (need > 0) {
    try { await bot.refreshFactionStorage(false, undefined, true); } catch { /* faction storage unavailable */ }
    for (const id of ["military_fuel_cell", "premium_fuel_cell", "fuel_cell"]) {
      if (need <= 0) break;
      const stock = bot.factionStorage.find((i: CargoItem) => i.itemId === id)?.quantity || 0;
      const qty = Math.min(stock, need);
      if (qty <= 0) continue;
      const resp = await bot.exec("storage", {
        action: "deposit",
        target: "self",
        item_id: id,
        quantity: qty,
        source: "faction",
      });
      if (!resp.error) {
        need -= qty;
        await bot.refreshCargo();
        ctx.log("system", `Package Hauler: pulled ${qty}x ${id} from faction storage`);
      }
    }
  }
  if (need > 0 && bot.docked) {
    try { await bot.refreshStorage(); } catch { /* no station storage */ }
    for (const id of ["military_fuel_cell", "premium_fuel_cell", "fuel_cell"]) {
      if (need <= 0) break;
      const stock = bot.storage.find((i: CargoItem) => i.itemId === id)?.quantity || 0;
      const qty = Math.min(stock, need);
      if (qty <= 0) continue;
      const resp = await bot.exec("withdraw_items", { item_id: id, quantity: qty });
      if (!resp.error) {
        need -= qty;
        await bot.refreshCargo();
        ctx.log("system", `Package Hauler: pulled ${qty}x ${id} from station storage`);
      }
    }
  }
  ctx.log("system", `Package Hauler: home resupply complete (fuel cells aboard: ${fuelCellCount(bot)}/${settings.fuelCellsOnBoard})`);
}

export const packageHaulerRoutine: Routine = async function* (ctx: RoutineContext) {
  const { bot } = ctx;
  let settings = getSettings(bot);
  ctx.log("hauler", `Package Hauler starting (home=${settings.homeSystem}, minTier=${settings.minTier}, maxPackages/trip=${settings.maxPackagesPerTrip})`);

  // Readiness wait: wait until connected and running before doing anything.
  while (bot.state === "running") {
    if (bot.isConnected()) break;
    yield "waiting_for_connection";
    await ctx.sleep(2000);
  }

  while (bot.state === "running") {
    try {
      settings = getSettings(bot);

      // ── 1. Fuel / resupply check ──────────────────────────────
      if (fuelCellCount(bot) <= settings.fuelResupplyMin) {
        yield "resupplying";
        await goHomeAndResupply(ctx, settings);
        continue;
      }

      // Ensure the tank has enough reserve to move; if not, detour to refuel.
      await ensureFueled(ctx, 25);
      if (bot.state !== "running") break;

      // ── 2. Discover + filter ──────────────────────────────────
      yield "discovering";

      // A contract is "usable" if it passes all of the routine's filters.
      // This is used both for early-termination anti-hammering (stop paging
      // once page 1 already has a usable contract) and for the final candidate
      // selection below.
      const isUsable = (c: ShippingContract) => {
        if (settings.santaMode && c.shipper !== "Santa's Logistics Network") return false;
        if (contractTier(c) < settings.minTier) return false;
        if (settings.serviceLevel !== "any" && c.service_level !== settings.serviceLevel) return false;
        if (settings.requirePositiveRep) {
          const block = shippingStore.reputationBlocks(bot.reputation, c);
          if (block.blocked) return false;
        }
        return true;
      };

      // Anti-hammering: fetch pages until we find a usable contract, then stop.
      // Page 1 is sorted by reward desc, so if it has anything usable we take it
      // and don't hammer 300+ pages of board noise.
      const refreshOpts = { isUsable, stopAfterUsablePage: true };
      if (settings.santaMode) {
        await shippingStore.refreshSantaContracts(bot, refreshOpts);
      } else {
        await shippingStore.refreshFromBot(bot, refreshOpts);
      }

      const candidates = shippingStore.getAvailable().filter(isUsable);

      if (candidates.length === 0) {
        yield "idle";
        await ctx.sleep(10000);
        continue;
      }

      // ── 3. Pick best: highest tier, then highest base_reward ────
      candidates.sort((a, b) => contractTier(b) - contractTier(a) || (b.base_reward || 0) - (a.base_reward || 0));
      const contract = candidates[0];
      ctx.log("hauler", `Selected contract ${contract.shipment_id}: ${contract.origin_base_id}→${contract.destination_base_id} ${contract.base_reward}cr tier=${contractTier(contract)} ${contract.service_level}`);

      // ── 4. One-trip gate ──────────────────────────────────────
      const freeWeight = (bot.cargoMax || 0) - cargoUsedFromInventory(bot);
      // Each package is PACKAGE_CARGO_SIZE (100) cargo; reserve space for the
      // target fuel cells on board (getItemSize("fuel_cell") = 3 cargo each).
      const fuelCellSize = getItemSize("fuel_cell");
      const reserveSpace = settings.fuelCellsOnBoard * fuelCellSize;
      const packagesSpace = Math.max(0, freeWeight - reserveSpace);
      const maxPackagesThatFit = Math.floor(packagesSpace / PACKAGE_CARGO_SIZE);
      const packageCount = Math.min(settings.maxPackagesPerTrip, maxPackagesThatFit);
      if (packageCount <= 0) {
        ctx.log("warn", `Package Hauler: contract ${contract.shipment_id} cannot fit (free=${freeWeight}, fuelCellReserve=${reserveSpace} for ${settings.fuelCellsOnBoard} cells, fit=${maxPackagesThatFit}, limit=${settings.maxPackagesPerTrip}) — skipping`);
        shippingStore.remove(contract.shipment_id);
        continue;
      }

      const packageItemId = `package_${contract.package_id}`;

      // ── 5. Travel to origin ───────────────────────────────────
      const originSystem = resolveStationSystem(contract.origin_base_id);
      if (!originSystem) {
        ctx.log("error", `Package Hauler: cannot resolve system for origin ${contract.origin_base_id} — skipping`);
        shippingStore.remove(contract.shipment_id);
        continue;
      }
      yield "traveling_to_origin";
      const originArrived = await navigateToSystem(ctx, originSystem, {
        fuelThresholdPct: 25,
        hullThresholdPct: 40,
        preferServerRoute: true,
        allowWormholes: true,
      });
      if (!originArrived || bot.state !== "running") continue;

      // ── 6. Dock at origin ─────────────────────────────────────
      yield "docking_at_origin";
      const originDocked = await ensureDocked(ctx, true, 0, { targetStationId: contract.origin_base_id });
      if (!originDocked || bot.state !== "running") continue;

      // ── 7. Accept ─────────────────────────────────────────────
      yield "accepting";
      const acceptResp = await bot.exec("spacemolt_shipping.accept", { shipment_id: contract.shipment_id });
      if (acceptResp.error) {
        ctx.log("error", `Package Hauler: accept failed for ${contract.shipment_id}: ${acceptResp.error.message}`);
        shippingStore.remove(contract.shipment_id);
        continue;
      }
      ctx.log("trade", `Package Hauler: accepted ${contract.shipment_id}`);

      // ── 8. Withdraw package(s) ────────────────────────────────
      yield "withdrawing";
      await bot.refreshCargo();
      const beforeQty = bot.inventory.find((i: CargoItem) => i.itemId === packageItemId)?.quantity || 0;
      const withdrawResp = await bot.exec("withdraw_items", { item_id: packageItemId, quantity: packageCount });
      if (withdrawResp.error) {
        ctx.log("error", `Package Hauler: withdraw failed for ${packageItemId}: ${withdrawResp.error.message}`);
        continue;
      }
      const settled = await verifyCargoDelta(ctx, bot, packageItemId, beforeQty, { maxTicks: 2 });
      await bot.refreshCargo();
      const afterQty = bot.inventory.find((i: CargoItem) => i.itemId === packageItemId)?.quantity || 0;
      const actualCount = afterQty - beforeQty;
      if (!settled.ok || actualCount <= 0) {
        ctx.log("error", `Package Hauler: did not receive ${packageItemId} after withdraw (delta=${actualCount}) — skipping`);
        continue;
      }
      ctx.log("trade", `Package Hauler: withdrew ${actualCount}x ${packageItemId}`);

      // ── 9. Resolve destination (Santa mode overrides contract destination) ─────
      let destSystem: string | null;
      let destStation: string;
      if (settings.santaMode) {
        const santaDest = await resolveSantaDestination(ctx, settings);
        if (!santaDest || bot.state !== "running") continue;
        destSystem = santaDest.systemId;
        destStation = santaDest.stationId;
        ctx.log("hauler", `Santa mode: delivering to ${destStation} (${destSystem})`);
      } else {
        destSystem = resolveStationSystem(contract.destination_base_id);
        destStation = contract.destination_base_id;
        if (!destSystem) {
          ctx.log("error", `Package Hauler: cannot resolve system for destination ${contract.destination_base_id} — skipping`);
          continue;
        }
      }

      // ── 10. Travel to destination ──────────────────────────────
      yield "traveling_to_destination";
      const destArrived = await navigateToSystem(ctx, destSystem, {
        fuelThresholdPct: 25,
        hullThresholdPct: 40,
        preferServerRoute: true,
        allowWormholes: true,
      });
      if (!destArrived || bot.state !== "running") continue;

      // ── 11. Dock at destination ───────────────────────────────
      yield "docking_at_destination";
      const destDocked = await ensureDocked(ctx, true, 0, { targetStationId: destStation });
      if (!destDocked || bot.state !== "running") continue;

      // ── 11. Deliver ───────────────────────────────────────────
      yield "delivering";
      const deliverResp = await bot.exec("spacemolt_shipping.deliver", { package_id: contract.package_id });
      if (deliverResp.error) {
        ctx.log("error", `Package Hauler: deliver failed for ${contract.package_id}: ${deliverResp.error.message}`);
        continue;
      }
      ctx.log("trade", `Package Hauler: delivered ${contract.package_id} — paid ${contract.base_reward}cr`);

      // ── 12. Post-delivery fuel check ──────────────────────────
      // Resupply when fuel cells remaining is at or below fuelResupplyPct of the
      // target fuelCellsOnBoard (e.g. 50% of 20 cells = resupply at 10 or fewer).
      const cellsLeft = fuelCellCount(bot);
      const cellsPct = settings.fuelCellsOnBoard > 0 ? Math.round((cellsLeft / settings.fuelCellsOnBoard) * 100) : 100;
      if (cellsPct <= settings.fuelResupplyPct) {
        yield "resupplying";
        await goHomeAndResupply(ctx, settings);
      }

      shippingStore.remove(contract.shipment_id);
      ctx.log("hauler", `Package Hauler: contract ${contract.shipment_id} complete — looping`);
    } catch (err) {
      ctx.log("error", `Package Hauler: unexpected error: ${err instanceof Error ? err.message : String(err)}`);
      await ctx.sleep(5000);
    }
  }
};
