import type { Routine, RoutineContext } from "../bot.js";
import { detectAndRecoverFromDeath } from "./common.js";
import {
  getCrafterSettings,
  runCrafterCycle,
  type CrafterProfile,
} from "./crafter.js";

// ── Settings ─────────────────────────────────────────────────

export interface StationKeepingWatchItem {
  itemId: string;
  itemName: string;
  /** Keep this much of the item in faction storage; anything above is sold. */
  targetQuantity: number;
  /** Price per unit used for the sell order. */
  priceEach: number;
}

export interface StationKeepingSettings {
  /** Crafter loadout names to run, in order, looping at the end (like crafter). */
  craftQueue: string[];
  /** Delay (seconds) between each loadout / storage-monitor pass. */
  cycleDelaySec: number;
  /** Bot whose faction storage should be monitored (informational / source). */
  factionStorageBot: string;
  /** Station id ("system|poi" or hex) whose faction storage is monitored.
   *  Empty = the station the bot is currently docked at. */
  factionStorageStation: string;
  /** Items to watch in faction storage and auto-sell the excess. */
  watchItems: StationKeepingWatchItem[];
}

const DEFAULTS: StationKeepingSettings = {
  craftQueue: [],
  cycleDelaySec: 30,
  factionStorageBot: "",
  factionStorageStation: "",
  watchItems: [],
};

/** Read settings.station_keeping from data/settings.json, normalized. */
export async function getStationKeepingSettings(): Promise<StationKeepingSettings> {
  const { join } = require("path");
  const { readFileSync, existsSync } = require("fs");
  const file = join(process.cwd(), "data", "settings.json");
  const text = existsSync(file) ? readFileSync(file, "utf-8") : "";
  const raw = JSON.parse(text || "{}");
  const sk = (raw.station_keeping as Record<string, unknown>) || {};

  const craftQueue = Array.isArray(sk.craftQueue)
    ? (sk.craftQueue as unknown[]).filter((n): n is string => typeof n === "string" && !!n)
    : [];

  const cycleDelaySec = typeof sk.cycleDelaySec === "number" && sk.cycleDelaySec >= 0
    ? sk.cycleDelaySec
    : DEFAULTS.cycleDelaySec;

  const factionStorageBot = (sk.factionStorageBot as string) || "";
  const factionStorageStation = (sk.factionStorageStation as string) || "";

  const watchItems: StationKeepingWatchItem[] = [];
  if (Array.isArray(sk.watchItems)) {
    for (const it of sk.watchItems as Array<Record<string, unknown>>) {
      if (!it || typeof it !== "object") continue;
      const itemId = (it.itemId as string) || "";
      if (!itemId) continue;
      const itemName = (it.itemName as string) || itemId;
      const targetQuantity = typeof it.targetQuantity === "number" && it.targetQuantity >= 0
        ? it.targetQuantity
        : 0;
      const priceEach = typeof it.priceEach === "number" && it.priceEach >= 0
        ? it.priceEach
        : 0;
      watchItems.push({ itemId, itemName, targetQuantity, priceEach });
    }
  }

  return { craftQueue, cycleDelaySec, factionStorageBot, factionStorageStation, watchItems };
}

// ── Faction storage monitor ──────────────────────────────────

/**
 * Read the configured station's faction storage and, for every watched item
 * whose quantity exceeds its target, withdraw the excess into the ship's cargo
 * and post a sell order for it.
 *
 * Withdrawing requires the bot to be docked at that station (the normal case:
 * a station-keeping bot is stationed at its faction base). A remote station
 * read still works for monitoring, but the withdraw/sell only succeeds when the
 * bot is actually docked there — failures are logged and skipped.
 */
async function monitorFactionStorage(
  ctx: RoutineContext,
  settings: StationKeepingSettings,
): Promise<void> {
  const { bot } = ctx;
  if (settings.watchItems.length === 0) return;

  // Read the configured station (or the current docked station when unset).
  const station = settings.factionStorageStation || "";
  await bot.refreshFactionStorage(true, station || undefined, !station);

  const storage = bot.factionStorage || [];
  const qtyOf = (itemId: string): number => {
    const lower = itemId.toLowerCase();
    let total = 0;
    for (const i of storage) {
      if (i.itemId.toLowerCase() === lower) total += i.quantity;
    }
    return total;
  };

  for (const w of settings.watchItems) {
    if (bot.state !== "running") return;
    const have = qtyOf(w.itemId);
    if (have <= w.targetQuantity) continue;

    const excess = have - w.targetQuantity;
    const label = w.itemName || w.itemId;
    ctx.log("trade", `Station Keeping: ${label} at ${have} > target ${w.targetQuantity} - withdrawing ${excess} to sell`);

    // Withdraw the excess from faction storage into the ship's cargo hold.
    const wResp = await bot.exec("storage", {
      action: "withdraw",
      target: "faction",
      item_id: w.itemId,
      quantity: excess,
    });
    if (wResp.error) {
      const msg = wResp.error.message || "";
      // "must be docked" style errors are expected if the bot isn't at the
      // monitored station; surface them but keep going.
      ctx.log("warn", `Station Keeping: withdraw ${excess}x ${label} failed: ${msg}`);
      continue;
    }

    await bot.refreshCargo();
    const aboard = (bot.inventory.find(i => i.itemId.toLowerCase() === w.itemId.toLowerCase())?.quantity) ?? 0;
    const toSell = Math.min(excess, aboard);
    if (toSell <= 0) {
      ctx.log("warn", `Station Keeping: withdrew ${label} but none aboard to sell`);
      continue;
    }

    const sResp = await bot.exec("create_sell_order", {
      item_id: w.itemId,
      quantity: toSell,
      price_each: w.priceEach,
    });
    if (sResp.error) {
      ctx.log("error", `Station Keeping: create_sell_order ${label} failed: ${sResp.error.message}`);
      continue;
    }
    ctx.log("trade", `Station Keeping: listed ${toSell}x ${label} @ ${w.priceEach}cr`);
    bot.stats.totalTrades++;
  }
}

// ── Main routine ─────────────────────────────────────────────

export const stationKeepingRoutine: Routine = async function* (ctx: RoutineContext) {
  const { bot } = ctx;

  await bot.refreshLocation();

  // The crafting cycles drive the shared craft queue tracker.
  await bot.initCraftQueueTracker();

  while (bot.state === "running") {
    bot.notifiedMissingFacilities.clear();
    await detectAndRecoverFromDeath(ctx);
    if (bot.state !== "running") break;

    const settings = await getStationKeepingSettings();
    const crafterSettings = await getCrafterSettings();
    const delayMs = (settings.cycleDelaySec || 30) * 1000;

    const queue = settings.craftQueue.length > 0
      ? settings.craftQueue
      : [];

    if (queue.length === 0) {
      ctx.log("craft", "Station Keeping: no crafter loadouts queued - skipping crafting, monitoring storage only");
    }

    for (const loadoutName of queue) {
      if (bot.state !== "running") break;

      const profile: CrafterProfile | undefined =
        crafterSettings.crafters.find(c => c.name === loadoutName) ||
        (crafterSettings.crafters.length === 1 ? crafterSettings.crafters[0] : undefined);

      if (!profile) {
        ctx.log("warn", `Station Keeping: loadout "${loadoutName}" not found - skipping`);
        continue;
      }

      ctx.log("craft", `Station Keeping: running loadout "${profile.name}"`);
      yield* runCrafterCycle(ctx, crafterSettings, profile);

      // Monitor faction storage between crafting passes.
      yield "monitor_storage";
      await monitorFactionStorage(ctx, settings);

      ctx.log("info", `Station Keeping: waiting ${settings.cycleDelaySec}s before next loadout...`);
      await ctx.sleep(delayMs);
    }

    // If the queue was empty we still want to honor the delay before looping.
    if (queue.length === 0) {
      await ctx.sleep(delayMs);
    }
  }
};