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
import { recordActiveContract, clearActiveContract } from "../shippingStateStore.js";
import { handleStart } from "../botmanager.js";

const LIST_ALL_PER_PAGE = 100;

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
  await tryRefuel(ctx);
  let need = settings.fuelCellsOnBoard - fuelCellCount(bot);
  if (need > 0) {
    try { await bot.refreshFactionStorage(false, undefined, true); } catch { /* faction storage unavailable */ }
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

export const packageHaulerRoutine: Routine = async function* (ctx: RoutineContext) {
  const { bot } = ctx;
  let settings = getSettings(bot);
  ctx.log("hauler", `Package Hauler starting (home=${settings.homeSystem}, minTier=${settings.minTier}, maxPackages/trip=${settings.maxPackagesPerTrip})`);

  // Readiness wait: wait until connected and running before doing anything.
  while (bot.state === "running") {
    if (bot.isConnected()) break;
    ctx.log("hauler", `Package Hauler: waiting for connection (state=${bot.state})`);
    yield "waiting_for_connection";
    await ctx.sleep(2000);
  }
  ctx.log("hauler", `Package Hauler: connected, starting routine loop`);

  while (bot.state === "running") {
    try {
      // Reset per-iteration state so recovery only affects one delivery cycle.
      let skipOrigin = false;
      settings = getSettings(bot);
      let selectedContracts: ShippingContract[] = [];

      // ── 1. Active contract check FIRST ──
      // shipping/active is the word of god. If there's an active contract,
      // drop everything else and finish it. Reputation hits for late delivery
      // are massive. One contract per bot.
      let contract: ShippingContract | null = null;
      let activeContracts: Array<{ contract: Record<string, unknown>; role?: string }> = [];
      let alreadyAccepted = false;

      ctx.log("hauler", `Package Hauler: calling shipping/active API...`);
      try {
        const start = Date.now();
        activeContracts = await shippingStore.fetchActiveContracts(bot);
        const elapsed = Date.now() - start;
        ctx.log("hauler", `Package Hauler: shipping/active returned ${activeContracts.length} contract(s) in ${elapsed}ms`);
      } catch (err) {
        ctx.log("error", `Package Hauler: shipping/active call FAILED: ${err instanceof Error ? err.message : String(err)}`);
        activeContracts = [];
      }

      if (activeContracts.length > 0) {
        // Resume the active contract from the server API
        const ac = activeContracts[0];
        const raw = ac.contract as Record<string, unknown>;
        const shipmentId = ((raw.shipment_id as string | undefined) ?? (raw.id as string | undefined)) ?? "";
        const packageId = (raw.package_id as string | undefined) ?? "";
        const originBaseId = (raw.origin_base_id as string | undefined) ?? "";
        const destBaseId = (raw.destination_base_id as string | undefined) ?? "";

        ctx.log("hauler", `Package Hauler: active contract ${shipmentId} from shipping/active — resuming delivery`);
        recordActiveContract(bot.username || "", {
          shipment_id: shipmentId,
          package_id: packageId,
          origin_base_id: originBaseId,
          destination_base_id: destBaseId,
          status: "in_transit",
          saved_at: Date.now(),
        });
        contract = {
          shipment_id: shipmentId,
          package_id: packageId,
          origin_base_id: originBaseId,
          destination_base_id: destBaseId,
          base_reward: 0,
          service_level: "standard",
          risk_band: "probationary",
          status: "in_transit",
          listing_expires_at: "",
        } as ShippingContract;

        // Check if package is already in cargo. If not, we need to go to origin
        // to withdraw it from station storage.
        await bot.refreshCargo();
        const packageItemId = `package:${packageId}`;
        const hasInCargo = bot.inventory.find((i: CargoItem) => i.itemId === packageItemId)?.quantity || 0;
        if (hasInCargo === 0) {
          skipOrigin = false;
          ctx.log("hauler", `Package Hauler: package ${packageId} not in cargo — will withdraw from origin storage`);
        } else {
          skipOrigin = true;
          ctx.log("hauler", `Package Hauler: package ${packageId} already in cargo — proceeding directly to destination`);
        }

        alreadyAccepted = true;
        selectedContracts = [contract];
        ctx.log("hauler", `Package Hauler: will resume delivery of contract ${shipmentId} to ${destBaseId}`);
      }

      // ── 2. Fuel / resupply check ──
      // Only check fuel if we don't have an active contract to deliver.
      if (!contract && fuelCellCount(bot) <= settings.fuelResupplyMin) {
        ctx.log("hauler", `Package Hauler: fuel cells low (${fuelCellCount(bot)} <= ${settings.fuelResupplyMin}), going home to resupply`);
        yield "resupplying";
        await goHomeAndResupply(ctx, settings);
        continue;
      }

      if (!contract) {
        // Ensure the tank has enough reserve to move; if not, detour to refuel.
        await ensureFueled(ctx, 25);
        if (bot.state !== "running") break;
      }

      // ── 3. Discover + filter ──
      if (!contract) {
        yield "discovering";
        ctx.log("hauler", `Package Hauler: discovering contracts from live board...`);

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
          const start = Date.now();
          const fresh = await shippingStore.fetchFreshBoard(bot, { page, per_page: LIST_ALL_PER_PAGE });
          const usable = fresh
            .map((s) => s.contract)
            .filter((c): c is ShippingContract => !!c && c.status === "posted" && isUsable(c));
          candidates.push(...usable);
          const elapsed = Date.now() - start;
          ctx.log("hauler", `Package Hauler: list_all page ${page} returned ${fresh.length} contracts (${usable.length} usable) in ${elapsed}ms`);
          // Anti-hammering: if page 1 already yielded usable contracts, stop paging.
          if (page === 1 && usable.length > 0) break;
          if (fresh.length < LIST_ALL_PER_PAGE) break;
        }

        if (candidates.length === 0) {
          ctx.log("hauler", `Package Hauler: no usable contracts found on board, idling...`);
          yield "idle";
          await ctx.sleep(10000);
          continue;
        }

        // ── 3b. Group by origin→destination, pick the group with most packages ────
        // This lets us haul multiple packages to the same destination in one trip.
        const groups = new Map<string, ShippingContract[]>();
        for (const c of candidates) {
          const key = `${c.origin_base_id}→${c.destination_base_id}`;
          const existing = groups.get(key) || [];
          existing.push(c);
          groups.set(key, existing);
        }

        // Sort groups by count desc, then by best reward desc
        const groupList = Array.from(groups.entries()).sort((a, b) => {
          const countDiff = b[1].length - a[1].length;
          if (countDiff !== 0) return countDiff;
          const bestA = Math.max(...a[1].map((c) => c.base_reward || 0));
          const bestB = Math.max(...b[1].map((c) => c.base_reward || 0));
          return bestB - bestA;
        });

        const [routeKey, groupContracts] = groupList[0];

        // Take up to maxPackagesPerTrip from this group
        selectedContracts = groupContracts.slice(0, settings.maxPackagesPerTrip);

        ctx.log("hauler", `Package Hauler: selected route ${routeKey}: ${selectedContracts.length} package(s)`);
        for (const c of selectedContracts) {
          ctx.log("hauler", `  ${c.shipment_id}: ${c.base_reward}cr tier=${contractTier(c)}`);
        }

        contract = selectedContracts[0]; // primary contract for logging

        ctx.log("hauler", `Package Hauler: primary contract ${contract.shipment_id}: ${contract.origin_base_id}→${contract.destination_base_id} ${contract.base_reward}cr tier=${contractTier(contract)} ${contract.service_level}`);
      } // close if (!contract) discovery

      // ── 4. One-trip gate ──
      // Skip when recovering from cargo (package already aboard).
      if (!skipOrigin) {
        const freeWeight = (bot.cargoMax || 0) - cargoUsedFromInventory(bot);
        // Each package is PACKAGE_CARGO_SIZE (100) cargo; reserve space for the
        // target fuel cells on board (getItemSize("fuel_cell") = 3 cargo each).
        const fuelCellSize = getItemSize("fuel_cell");
        const reserveSpace = settings.fuelCellsOnBoard * fuelCellSize;
        const packagesSpace = Math.max(0, freeWeight - reserveSpace);
        const maxPackagesThatFit = Math.floor(packagesSpace / PACKAGE_CARGO_SIZE);
        const packageCount = Math.min(selectedContracts.length, maxPackagesThatFit);
        if (packageCount <= 0) {
          ctx.log("warn", `Package Hauler: route cannot fit (free=${freeWeight}, fuelCellReserve=${reserveSpace} for ${settings.fuelCellsOnBoard} cells, fit=${maxPackagesThatFit}, limit=${settings.maxPackagesPerTrip}) — skipping`);
          for (const c of selectedContracts) shippingStore.remove(c.shipment_id);
          continue;
        }
        // Trim selectedContracts to what fits
        selectedContracts.length = packageCount;
        ctx.log("hauler", `Package Hauler: cargo gate: ${packageCount} package(s) will fit (free=${freeWeight}, reserve=${reserveSpace})`);
      }

      // ── 5. Travel to origin (skipped when resuming an interrupted contract) ─
      if (!skipOrigin) {
        const originSystem = resolveStationSystem(contract.origin_base_id);
        if (!originSystem) {
          ctx.log("error", `Package Hauler: cannot resolve system for origin ${contract.origin_base_id} — skipping`);
          shippingStore.remove(contract.shipment_id);
          continue;
        }
        yield "traveling_to_origin";
        ctx.log("hauler", `Package Hauler: traveling to origin ${contract.origin_base_id} (system ${originSystem})`);
        const originArrived = await navigateToSystem(ctx, originSystem, {
          fuelThresholdPct: 25,
          hullThresholdPct: 40,
          preferServerRoute: true,
          allowWormholes: true,
        });
        if (!originArrived || bot.state !== "running") continue;

        // ── 6. Dock at origin ──
        yield "docking_at_origin";
        ctx.log("hauler", `Package Hauler: docking at origin ${contract.origin_base_id}`);
        const originDocked = await ensureDocked(ctx, true, 0, { targetStationId: contract.origin_base_id });
        if (!originDocked || bot.state !== "running") continue;

        // ── 7. Accept ──
        // Skip accept when resuming from shipping/active (contract already accepted).
        if (!alreadyAccepted) {
          yield "accepting";
          for (const c of selectedContracts) {
            const acceptResp = await bot.exec("spacemolt_shipping.accept", { shipment_id: c.shipment_id });
            if (acceptResp.error) {
              ctx.log("error", `Package Hauler: accept failed for ${c.shipment_id}: ${acceptResp.error.message}`);
              shippingStore.remove(c.shipment_id);
              continue;
            }
            ctx.log("trade", `Package Hauler: accepted ${c.shipment_id}`);

            // Persist active contract state for crash/interruption recovery.
            recordActiveContract(bot.username || "", {
              shipment_id: c.shipment_id,
              package_id: c.package_id,
              origin_base_id: c.origin_base_id,
              destination_base_id: c.destination_base_id,
              status: "accepted",
              saved_at: Date.now(),
              deadline_tick: c.deadline_tick,
            });

            // Wait for the accept action to settle on the server before withdrawing.
            // Server mutations need ~10s (1 tick) to settle — otherwise we get
            // "Another action is already pending (shipping)" or "insufficient_storage".
            ctx.log("hauler", `Package Hauler: waiting 12s for accept to settle...`);
            await ctx.sleep(12000);
            await bot.refreshCargo();
          }
        }

        // ── 8. Withdraw package(s) ──
        yield "withdrawing";
        await bot.refreshCargo();
        for (const c of selectedContracts) {
          const packageItemId = `package:${c.package_id}`;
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
      }
      skipOrigin = false;

      // ── 9. Travel to destination ──
      // Deliver to the contract's official destination — Santa already sets it
      // to the recipient's home station (if public) or nearest empire capital.
      // Never divert: that would be stealing presents.
      const destSystem = resolveStationSystem(contract.destination_base_id);
      if (!destSystem) {
        ctx.log("error", `Package Hauler: cannot resolve system for destination ${contract.destination_base_id} — skipping`);
        continue;
      }
      const destStation = contract.destination_base_id;

      // Mobile capital (frontier_station) moves between systems — travel
      // directly to its POI which travels with it.
      if (destStation === "frontier_station") {
        ctx.log("travel", `Destination ${destStation} is a mobile capital — traveling to mobile_capital POI...`);
        const travelResp = await bot.exec("travel", { target_poi: "mobile_capital" });
        if (travelResp.error) {
          ctx.log("error", `Failed to travel to mobile_capital: ${travelResp.error.message}`);
          continue;
        }
        bot.poi = "mobile_capital";
        await bot.refreshLocation();
      } else {
        yield "traveling_to_destination";
        ctx.log("hauler", `Package Hauler: traveling to destination ${contract.destination_base_id} (system ${destSystem})`);
        const destArrived = await navigateToSystem(ctx, destSystem, {
          fuelThresholdPct: 25,
          hullThresholdPct: 40,
          preferServerRoute: true,
          allowWormholes: true,
        });
        if (!destArrived || bot.state !== "running") continue;
      }

      // ── 10. Dock at destination ──
      yield "docking_at_destination";
      ctx.log("hauler", `Package Hauler: docking at destination ${contract.destination_base_id}`);
      const destDocked = await ensureDocked(ctx, true, 0, { targetStationId: destStation });
      if (!destDocked || bot.state !== "running") continue;

      // ── 11. Deliver all packages ──
      yield "delivering";
      for (const c of selectedContracts) {
        const packageItemId = `package:${c.package_id}`;
        const deliverResp = await bot.exec("spacemolt_shipping.deliver", { package_id: c.package_id });
        if (deliverResp.error) {
          ctx.log("error", `Package Hauler: deliver failed for ${c.package_id}: ${deliverResp.error.message}`);
          continue;
        }
        // Wait for delivery mutation to settle, then verify the package is actually gone from cargo.
        // Don't notify the recipient until we confirm the package left our hold — otherwise we might
        // send them a message for a package we still have.
        ctx.log("hauler", `Package Hauler: waiting 12s for delivery to settle...`);
        await ctx.sleep(12000);
        await bot.refreshCargo();
        const stillHasPackage = bot.inventory.find((i: CargoItem) => i.itemId === packageItemId)?.quantity || 0;
        if (stillHasPackage > 0) {
          ctx.log("error", `Package Hauler: deliver reported success for ${c.package_id} but package still in cargo — delivery not confirmed`);
          continue;
        }
        ctx.log("trade", `Package Hauler: delivered ${c.package_id} — paid ${c.base_reward}cr`);

        // Santa mode: notify the recipient their present has been delivered (only after confirming cargo is clear).
        if (settings.santaMode) {
          const rcpt = recipientName(c);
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

        // Santa mode: check if "Santa's Little Helper" achievement is complete.
        // shipping/active is the word of god — if the achievement is earned,
        // stop the routine and return home so others get a chance at presents.
        if (settings.santaMode) {
          try {
            const achResp = await bot.exec("get_achievements");
            if (!achResp.error && achResp.result) {
              const result = achResp.result as { achievements?: Array<{ id: string; unlocked?: boolean; earned?: boolean; progress?: { current?: number; target?: number } }> };
              const achievements = result.achievements || [];
              const santaAch = achievements.find((a) => a.id === "santas_little_helper");
              if (santaAch && (santaAch.unlocked === true || santaAch.earned === true || (santaAch.progress?.current ?? 0) >= (santaAch.progress?.target ?? 0))) {
                ctx.log("hauler", "Santa's Little Helper achievement complete — stopping Package Hauler and returning home");
                ctx.bot.stop();
                await handleStart({ type: "start", bot: ctx.bot.username, routine: "return_home" });
                return;
              }
            }
          } catch (err) {
            ctx.log("warn", `Package Hauler: failed to check achievements: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

      // ── 12. Post-delivery fuel check ──
      // Resupply when fuel cells remaining is at or below fuelResupplyPct of the
      // target fuelCellsOnBoard (e.g. 50% of 20 cells = resupply at 10 or fewer).
      const cellsLeft = fuelCellCount(bot);
      const cellsPct = settings.fuelCellsOnBoard > 0 ? Math.round((cellsLeft / settings.fuelCellsOnBoard) * 100) : 100;
      if (cellsPct <= settings.fuelResupplyPct) {
        ctx.log("hauler", `Package Hauler: fuel cells low (${cellsPct}% <= ${settings.fuelResupplyPct}%), going home to resupply`);
        yield "resupplying";
        await goHomeAndResupply(ctx, settings);
      }

      // Clear all completed contracts from tracking
      for (const c of selectedContracts) {
        shippingStore.remove(c.shipment_id);
        clearActiveContract(bot.username || "");
      }
      ctx.log("hauler", `Package Hauler: route complete — looping`);
    } catch (err) {
      ctx.log("error", `Package Hauler: unexpected error: ${err instanceof Error ? err.message : String(err)}`);
      await ctx.sleep(5000);
    }
  }
};
