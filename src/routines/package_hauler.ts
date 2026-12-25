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
import { shippingStore, contractTier, type ShippingContract, shipperId, recipientName } from "../shippingStore.js";
import { recordActiveContract, getActiveContract, clearActiveContract, type PackageHaulerActiveContract } from "../shippingStateStore.js";

const LIST_ALL_PER_PAGE = 50;

const DEFAULT_SETTINGS: PackageHaulerSettings = {
  homeBase: "",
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
  homeBase: string;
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
  const ph = (settings.package_hauler as Record<string, unknown>) || {};
  const global = (ph.default as Record<string, unknown>) || {};
  const perBotMap = (ph.perBot as Record<string, Record<string, unknown>>) || {};
  const botHauler = bot.username ? perBotMap[bot.username] || {} : {};
  // Default home base to the pre-set general home base (system|poiId) so
  // hundreds of bots don't each need their own station entered.
  // Per-bot > global > general.homeSystem/homeStation >
  // general.factionStorageSystem/factionStorageStation > last resort.
  const generalHomeSystem = (general.homeSystem ?? general.factionStorageSystem ?? "") as string;
  const generalHomeStation = (general.homeStation ?? general.factionStorageStation ?? "") as string;
  const homeBaseRaw =
    (botHauler.homeBase || global.homeBase || `${generalHomeSystem}|${generalHomeStation}`) as string;
  const [homeBaseSystem, homeBaseStation] = homeBaseRaw.split("|", 2);
  return {
    homeBase: homeBaseRaw,
    homeSystem: homeBaseSystem ?? "",
    homeStation: homeBaseStation ?? "",
    fuelCellsOnBoard: Number(botHauler.fuelCellsOnBoard ?? global.fuelCellsOnBoard ?? DEFAULT_SETTINGS.fuelCellsOnBoard),
    fuelResupplyMin: Number(botHauler.fuelResupplyMin ?? global.fuelResupplyMin ?? DEFAULT_SETTINGS.fuelResupplyMin),
    fuelResupplyPct: Number(botHauler.fuelResupplyPct ?? global.fuelResupplyPct ?? DEFAULT_SETTINGS.fuelResupplyPct),
    maxPackagesPerTrip: Number(botHauler.maxPackagesPerTrip ?? global.maxPackagesPerTrip ?? DEFAULT_SETTINGS.maxPackagesPerTrip),
    minTier: Number(botHauler.minTier ?? global.minTier ?? DEFAULT_SETTINGS.minTier),
    serviceLevel: (botHauler.serviceLevel ?? global.serviceLevel ?? DEFAULT_SETTINGS.serviceLevel) as PackageHaulerSettings["serviceLevel"],
    requirePositiveRep: botHauler.requirePositiveRep ?? global.requirePositiveRep ?? DEFAULT_SETTINGS.requirePositiveRep,
    santaMode: botHauler.santaMode ?? global.santaMode ?? DEFAULT_SETTINGS.santaMode,
  } as unknown as PackageHaulerSettings;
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
    // Pick ONE fuel cell type only (best available), withdraw direct to cargo.
    // Verified working command: storage action=withdraw item_id=X quantity=Y target=faction
    for (const id of ["military_fuel_cell", "premium_fuel_cell", "fuel_cell"]) {
      if (need <= 0) break;
      const stock = bot.factionStorage.find((i: CargoItem) => i.itemId === id)?.quantity || 0;
      const qty = Math.min(stock, need);
      if (qty <= 0) continue;
      const resp = await bot.exec("storage", {
        action: "withdraw",
        item_id: id,
        quantity: qty,
        target: "faction",
      });
      if (!resp.error) {
        need -= qty;
        await bot.refreshCargo();
        ctx.log("system", `Package Hauler: withdrew ${qty}x ${id} from faction storage to cargo`);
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
        ctx.log("system", `Package Hauler: pulled ${qty}x ${id} from station storage to cargo`);
      }
    }
  }
  ctx.log("system", `Package Hauler: home resupply complete (fuel cells aboard: ${fuelCellCount(bot)}/${settings.fuelCellsOnBoard})`);
}

/** Recover from an interrupted delivery: check cargo then origin station storage.
 * Returns the contract to resume with, or null if nothing recoverable. */
async function recoverFromInterruption(
  ctx: RoutineContext,
  bot: Bot,
  settings: PackageHaulerSettings,
  saved: PackageHaulerActiveContract,
): Promise<PackageHaulerActiveContract | null> {
  const { package_id, origin_base_id, destination_base_id } = saved;
  const packageItemId = `package:${package_id}`;

  // 1. Check if we still have the package in cargo.
  await bot.refreshCargo();
  const inCargo = bot.inventory.find((i: CargoItem) => i.itemId === packageItemId)?.quantity || 0;
  if (inCargo > 0) {
    ctx.log("hauler", `Package Hauler: recovered package ${package_id} in cargo — resuming delivery to ${destination_base_id}`);
    recordActiveContract(bot.username || "", saved);
    return saved;
  }

  // 2. Package not in cargo — check origin station storage remotely.
  ctx.log("hauler", `Package Hauler: package not in cargo — checking origin storage at ${origin_base_id}`);
  try {
    // Wait for any pending accept mutation to settle before checking storage.
    await ctx.sleep(12000);
    const storage = await bot.viewStorage(origin_base_id);
    const rawItems = (storage as Record<string, unknown>).items;
    const items = Array.isArray(rawItems) ? (rawItems as Record<string, unknown>[]) : [];
    const atOrigin = items.find((it: Record<string, unknown>) => it.item_id === packageItemId);
    if (atOrigin) {
      ctx.log("hauler", `Package Hauler: package ${package_id} found in origin station storage — returning to origin to retrieve`);
      recordActiveContract(bot.username || "", saved);
      // Travel to origin, dock, withdraw, then continue to destination.
      const originSystem = resolveStationSystem(origin_base_id);
      if (!originSystem) {
        ctx.log("error", `Package Hauler: cannot resolve origin system ${origin_base_id} — clearing contract`);
        clearActiveContract(bot.username || "");
        return null;
      }
      const arrived = await navigateToSystem(ctx, originSystem, { fuelThresholdPct: 25, hullThresholdPct: 40, preferServerRoute: true, allowWormholes: true });
      if (!arrived || bot.state !== "running") return null;
      const docked = await ensureDocked(ctx, true, 0, { targetStationId: origin_base_id });
      if (!docked || bot.state !== "running") return null;
      const beforeQty = bot.inventory.find((i: CargoItem) => i.itemId === packageItemId)?.quantity || 0;
      // Packages are unique instances — withdraw exactly 1 per contract.
      // Retry up to 3 times — mutations can take a full tick to settle.
      let withdrawResp = await bot.exec("withdraw_items", { item_id: packageItemId, quantity: 1 });
      let withdrawAttempts = 0;
      while (withdrawResp.error && withdrawAttempts < 2) {
        withdrawAttempts++;
        ctx.log("warn", `Package Hauler: withdraw attempt ${withdrawAttempts} failed for ${package_id}: ${withdrawResp.error.message} — retrying...`);
        await ctx.sleep(5000);
        await bot.refreshCargo();
        withdrawResp = await bot.exec("withdraw_items", { item_id: packageItemId, quantity: 1 });
      }
      if (withdrawResp.error) {
        ctx.log("error", `Package Hauler: failed to withdraw package ${package_id} from origin storage: ${withdrawResp.error.message}`);
        clearActiveContract(bot.username || "");
        return null;
      }
      await ctx.sleep(12000);
      await bot.refreshCargo();
      const afterQty = bot.inventory.find((i: CargoItem) => i.itemId === packageItemId)?.quantity || 0;
      if (afterQty <= beforeQty) {
        ctx.log("error", `Package Hauler: did not receive package ${package_id} after withdraw — clearing contract`);
        clearActiveContract(bot.username || "");
        return null;
      }
      ctx.log("trade", `Package Hauler: recovered package ${package_id} from origin storage`);
      return saved;
    }
  } catch (err) {
    ctx.log("warn", `Package Hauler: failed to check origin storage: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 3. Package nowhere to be found — clear the saved contract.
  ctx.log("warn", `Package Hauler: package ${package_id} not in cargo or origin storage — clearing interrupted contract`);
  clearActiveContract(bot.username || "");
  return null;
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
      // Reset per-iteration state so recovery only affects one delivery cycle.
      let skipOrigin = false;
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
      // Always check active contracts first — if one exists, resume it
      // instead of picking up a new package. One contract per bot.
      let contract: ShippingContract | null = null;
      const saved = getActiveContract(bot.username || "");
      if (saved) {
        yield "recovering";
        const recovered = await recoverFromInterruption(ctx, bot, settings, saved);
        if (recovered) {
          contract = {
            shipment_id: recovered.shipment_id,
            package_id: recovered.package_id,
            origin_base_id: recovered.origin_base_id,
            destination_base_id: recovered.destination_base_id,
            base_reward: 0,
            service_level: "standard",
            risk_band: "probationary",
            status: "accepted",
            listing_expires_at: "",
          } as ShippingContract;
          skipOrigin = true;
          ctx.log("hauler", "Package Hauler: recovered interrupted contract — resuming delivery");
        } else {
          clearActiveContract(bot.username || "");
          ctx.log("hauler", "Package Hauler: no recoverable contract — starting fresh");
        }
      }
      if (!contract) {
        yield "discovering";

      // Anti-hammering: fetch pages from the live board until we find a usable contract,
      // then stop. Page 1 is sorted by reward desc, so if it has anything usable we take it
      // and don't hammer 300+ pages of board noise. Every call bypasses the read gate
      // cache so we always see live data.
      const isUsable = (c: ShippingContract) => {
        if (settings.santaMode && shipperId(c) !== "santas_logistics_network") return false;
        if (contractTier(c) < settings.minTier) return false;
        if (settings.serviceLevel !== "any" && c.service_level !== settings.serviceLevel) return false;
        if (settings.requirePositiveRep) {
          const block = shippingStore.reputationBlocks(bot.reputation, c);
          if (block.blocked) return false;
        }
        return true;
      };

      let candidates: ShippingContract[] = [];
      for (let page = 1; ; page++) {
        if (bot.state !== "running") break;
        const fresh = await shippingStore.fetchFreshBoard(bot, { page, per_page: LIST_ALL_PER_PAGE });
        const usable = fresh
          .map((s) => s.contract)
          .filter((c): c is ShippingContract => !!c && c.status === "posted" && isUsable(c));
        candidates.push(...usable);
        // Anti-hammering: if page 1 already yielded usable contracts, stop paging.
        if (page === 1 && usable.length > 0) break;
        if (fresh.length < LIST_ALL_PER_PAGE) break;
      }

      if (candidates.length === 0) {
        yield "idle";
        await ctx.sleep(10000);
        continue;
      }

      // ── 3. Pick best: highest tier, then highest base_reward ────
      candidates.sort((a, b) => contractTier(b) - contractTier(a) || (b.base_reward || 0) - (a.base_reward || 0));
      contract = candidates[0];

      // Pre-flight availability check: make sure the contract is still posted
      // before wasting travel time to origin. Other bots steal contracts fast.
      const stillPosted = await shippingStore.contractStillPosted(bot, contract.shipment_id);
      if (!stillPosted) {
        ctx.log("warn", `Package Hauler: contract ${contract.shipment_id} no longer posted — picked up by another bot`);
        continue;
      }

      ctx.log("hauler", `Selected contract ${contract.shipment_id}: ${contract.origin_base_id}→${contract.destination_base_id} ${contract.base_reward}cr tier=${contractTier(contract)} ${contract.service_level}`);
      } // close else (discovery)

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

      const packageItemId = `package:${contract.package_id}`;

      // ── 5. Travel to origin (skipped when resuming an interrupted contract) ─
      if (!skipOrigin) {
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

        // Verify the contract is still posted — another bot may have taken it
        // while we were traveling. Only proceed if still available.
        const stillPosted = await shippingStore.contractStillPosted(bot, contract.shipment_id);
        if (!stillPosted) {
          ctx.log("warn", `Package Hauler: contract ${contract.shipment_id} no longer posted — picked up by another bot`);
          shippingStore.remove(contract.shipment_id);
          continue;
        }

        // ── 7. Accept ─────────────────────────────────────────────
        yield "accepting";
        const acceptResp = await bot.exec("spacemolt_shipping.accept", { shipment_id: contract.shipment_id });
        if (acceptResp.error) {
          ctx.log("error", `Package Hauler: accept failed for ${contract.shipment_id}: ${acceptResp.error.message}`);
          shippingStore.remove(contract.shipment_id);
          continue;
        }
        ctx.log("trade", `Package Hauler: accepted ${contract.shipment_id}`);

        // Persist active contract state for crash/interruption recovery.
        recordActiveContract(bot.username || "", {
          shipment_id: contract.shipment_id,
          package_id: contract.package_id,
          origin_base_id: contract.origin_base_id,
          destination_base_id: contract.destination_base_id,
          status: "accepted",
          saved_at: Date.now(),
          deadline_tick: contract.deadline_tick,
        });

        // Wait for the accept action to settle on the server before withdrawing.
        // Server mutations need ~10s (1 tick) to settle — otherwise we get
        // "Another action is already pending (shipping)" or "insufficient_storage".
        await ctx.sleep(12000);
        await bot.refreshCargo();

        // ── 8. Withdraw package(s) ────────────────────────────────
        yield "withdrawing";
        await bot.refreshCargo();
        const beforeQty = bot.inventory.find((i: CargoItem) => i.itemId === packageItemId)?.quantity || 0;
        // Packages are unique instances — withdraw exactly 1 per contract.
        // Retry up to 3 times — mutations can take a full tick to settle.
        let withdrawResp = await bot.exec("withdraw_items", { item_id: packageItemId, quantity: 1 });
        let withdrawAttempts = 0;
        while (withdrawResp.error && withdrawAttempts < 2) {
          withdrawAttempts++;
          ctx.log("warn", `Package Hauler: withdraw attempt ${withdrawAttempts} failed for ${packageItemId}: ${withdrawResp.error.message} — retrying...`);
          await ctx.sleep(5000);
          await bot.refreshCargo();
          withdrawResp = await bot.exec("withdraw_items", { item_id: packageItemId, quantity: 1 });
        }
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
      }
      skipOrigin = false;

      // ── 9. Travel to destination ──────────────────────────────
      // Deliver to the contract's official destination — Santa already sets it
      // to the recipient's home station (if public) or nearest empire capital.
      // Never divert: that would be stealing presents.
      const destSystem = resolveStationSystem(contract.destination_base_id);
      if (!destSystem) {
        ctx.log("error", `Package Hauler: cannot resolve system for destination ${contract.destination_base_id} — skipping`);
        continue;
      }
      const destStation = contract.destination_base_id;

      yield "traveling_to_destination";
      const destArrived = await navigateToSystem(ctx, destSystem, {
        fuelThresholdPct: 25,
        hullThresholdPct: 40,
        preferServerRoute: true,
        allowWormholes: true,
      });
      if (!destArrived || bot.state !== "running") continue;

      // ── 10. Dock at destination ───────────────────────────────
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
      // Wait for delivery mutation to settle, then verify the package is actually gone.
      await ctx.sleep(12000);
      await bot.refreshCargo();
      const stillHasPackage = bot.inventory.find((i: CargoItem) => i.itemId === packageItemId)?.quantity || 0;
      if (stillHasPackage > 0) {
        ctx.log("error", `Package Hauler: deliver reported success for ${contract.package_id} but package still in cargo — server did not complete delivery`);
        continue;
      }
      ctx.log("trade", `Package Hauler: delivered ${contract.package_id} — paid ${contract.base_reward}cr`);

      // Santa mode: notify the recipient their present has been delivered.
      if (settings.santaMode) {
        const rcpt = recipientName(contract);
        if (rcpt) {
          try {
            const msgResp = await bot.exec("chat", {
              channel: "private",
              target_id: rcpt,
              content: `Your Santa's Logistics Network present has been delivered to ${destStation}! It is waiting for you to open with the unpack_package recipe.`,
            });
            if (msgResp.error) {
              ctx.log("warn", `Package Hauler: failed to notify ${rcpt}: ${msgResp.error.message}`);
            } else {
              ctx.log("trade", `Package Hauler: notified ${rcpt} of present delivery at ${destStation}`);
            }
          } catch (err) {
            ctx.log("error", `Package Hauler: error notifying ${rcpt}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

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
      clearActiveContract(bot.username || "");
      ctx.log("hauler", `Package Hauler: contract ${contract.shipment_id} complete — looping`);
    } catch (err) {
      ctx.log("error", `Package Hauler: unexpected error: ${err instanceof Error ? err.message : String(err)}`);
      await ctx.sleep(5000);
    }
  }
};
