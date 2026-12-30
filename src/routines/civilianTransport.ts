import type { Bot, Routine, RoutineContext } from "../bot.js";
import { mapStore } from "../mapstore.js";
import type { StationRef } from "../stationRef.js";
import { join, dirname } from "path";
import { existsSync, mkdirSync } from "fs";
import { safeWriteFileSync } from "../diskSpaceGuard.js";
import {
  ensureDocked,
  ensureUndocked,
  tryRefuel,
  repairShip,
  ensureFueled,
  navigateToSystem,
  detectAndRecoverFromDeath,
  buildDeniedStationSet,
  markStationDenied,
  readSettings,
  checkAndFleeFromBattle,
  checkBattleAfterCommand,
  getBattleStatus,
  fleeFromBattle,
  getShipTier,
  type BattleState,
  isPirateSystem,
  getItemSize,
  getCargoFuelCells,
} from "./common.js";
import { logTransportProfit } from "./transportProfitDebug.js";
import { getEffectiveSystemBlacklist, getStationBlacklist } from "../web/server.js";
import { civilianStore, CivilianPassenger } from "../civilianstore.js";
import { catalogStore } from "../catalogstore.js";
import { extractShipModules, moduleHaystack } from "../shipmodules.js";
import { onCivilianTransportUpdate, queryRemotePassengers } from "../client_sync_hooks.js";
import { passengersLounge, LoungePassenger, PassengersLoungeStore } from "../passengersLounge.js";
import { livePassengers } from "../livePassengers.js";
import { executePathfinderJumpToBearing } from "./pathfinder.js";
import { GAME_TICK_MS } from "../readRepeatGate.js";

// HTML markup for log lines rendered in the web UI.
const HTML_RESET = "</span>";
const HTML_BOLD_RED = '<span class="ansi-red ansi-bright">';
const HTML_RED = '<span class="ansi-red">';
const HTML_GREEN = '<span class="ansi-green">';
const HTML_YELLOW = '<span class="ansi-yellow">';
const HTML_CYAN = '<span class="ansi-cyan">';

function span(value: string, cls: string): string {
  return `<span class="${cls}">${value}</span>`;
}

// ── Cloaking module detection and enablement ────────────────────────────────

async function hasCloakingModule(ctx: RoutineContext, cachedModules?: unknown[]): Promise<boolean> {
  const { bot } = ctx;
  let modules: Array<Record<string, unknown>>;

  if (cachedModules && cachedModules.length > 0) {
    modules = extractShipModules(cachedModules).modules;
  } else {
    const shipResp = await bot.exec("get_ship");
    if (shipResp.error || !shipResp.result) return false;
    modules = extractShipModules(shipResp.result).modules;
  }

  for (const mod of modules) {
    const haystack = moduleHaystack(mod);
    if (haystack.includes("cloak") || haystack.includes("lensing_veil")) return true;
  }
  return false;
}

async function enableCloakingIfPossible(ctx: RoutineContext, cachedModules?: unknown[]): Promise<boolean> {
  const { bot } = ctx;

  if (bot.isCloaked) {
    ctx.log("transport", "Bot is already cloaked - no action needed");
    return true;
  }

  const hasCloak = await hasCloakingModule(ctx, cachedModules);
  if (!hasCloak) {
    ctx.log("transport", "No cloaking module detected - cannot enable cloak");
    return false;
  }

  // Cloaking requires being undocked - handle state explicitly
  const wasDocked = bot.docked;
  if (wasDocked) {
    ctx.log("transport", "Undocking before enabling cloak...");
    const undockResp = await bot.exec("undock");
    if (undockResp.error && !undockResp.error.message.includes("already")) {
      ctx.log("error", `Undock failed before cloak: ${undockResp.error.message}`);
      return false;
    }
    bot.docked = false;
    // Wait a tick for state to settle
    await ctx.sleep(2000);
    await bot.refreshLocation();
  }

  ctx.log("transport", "Enabling cloaking module...");
  const resp = await bot.exec("cloak", { enable: true });
  if (resp.error) {
    ctx.log("error", `Failed to enable cloak: ${resp.error.message}`);
    return false;
  }

  bot.isCloaked = true;
  ctx.log("transport", "Cloaking enabled successfully");

  // Redock if we were initially docked
  if (wasDocked) {
    ctx.log("transport", "Redocking after enabling cloak...");
    const dockResp = await bot.exec("dock");
    if (dockResp.error && !dockResp.error.message.includes("already")) {
      ctx.log("error", `Redock failed after cloak: ${dockResp.error.message}`);
      return false;
    }
    bot.docked = true;
    await bot.refreshLocation();
  }

  return true;
}

async function checkAndRecloak(ctx: RoutineContext, settings: CivilianTransportSettings): Promise<void> {
  const { bot } = ctx;

  if (!settings.enableCloak) {
    return;
  }

  if (bot.isCloaked) {
    return;
  }

  if (bot.fuel <= 0) {
    ctx.log("transport", "Cannot recloak - no fuel available");
    return;
  }

  ctx.log("transport", "Bot is decloaked, attempting to recloak...");
  await enableCloakingIfPossible(ctx);
}

async function depositExcessCredits(ctx: RoutineContext, settings: CivilianTransportSettings): Promise<void> {
  const { bot } = ctx;
  
  if (!bot.docked) {
    return;
  }
  
  if (bot.credits <= settings.factionDepositThreshold) {
    return;
  }
  
  const excessToDeposit = bot.credits - settings.factionDepositThreshold;
  ctx.log("transport", `Depositing ${excessToDeposit.toLocaleString()} credits to faction storage (above threshold of ${settings.factionDepositThreshold.toLocaleString()})`);
  
  const resp = await bot.exec("faction_deposit_credits", { amount: excessToDeposit });
  
  if (resp.error) {
    ctx.log("error", `Failed to deposit credits: ${resp.error.message}`);
  } else {
    ctx.log("transport", `Successfully deposited ${excessToDeposit.toLocaleString()} credits`);
  }
}

let stationRefCache: StationRef | null = null;

function loadStationRef(): StationRef {
  if (stationRefCache) return stationRefCache;
  try {
    const fs = require("fs");
    const path = require("path");
    const stationRefPath = path.join(process.cwd(), "data/stationRef.json");
    if (fs.existsSync(stationRefPath)) {
      const raw = fs.readFileSync(stationRefPath, "utf-8");
      stationRefCache = JSON.parse(raw) as StationRef;
      console.log(`Loaded stationRef.json: ${Object.keys(stationRefCache.by_underline_name).length} stations`);
      return stationRefCache;
    }
    console.error("stationRef.json not found at:", stationRefPath);
  } catch (err) {
    console.error("Failed to load stationRef.json:", err);
  }
  return { stations: [], by_station_id: {}, by_system_id: {}, by_underline_name: {} };
}

function isPirateStation(stationId: string): boolean {
  const stationRef = loadStationRef();
  const lowerId = stationId.toLowerCase();
  const info = stationRef.by_station_id[lowerId];
  return info?.is_pirate === true;
}

function isPirateDestination(stationId: string, systemId: string | undefined): boolean {
  if (isPirateStation(stationId)) return true;
  if (systemId && isPirateSystem(systemId)) return true;
  return false;
}

interface PoiRef {
  id: string;
  baseId: string;
  name: string;
  system: string;
}

// Passenger destinations are usually the station's BASE id (the docked base /
// Transit Lounge) while the blacklist stores the POI station id (or vice
// versa). Without this index isBlockedStation() cannot tell that a passenger
// bound for base 13f00057... is really bound for blacklisted station
// 3257e391... (DF Beta), which is exactly how banned-destination passengers
// kept getting loaded.
let poiRefIndex: Map<string, PoiRef> | null = null;

function getPoiRefIndex(): Map<string, PoiRef> {
  if (poiRefIndex && poiRefIndex.size > 0) return poiRefIndex;
  const index = new Map<string, PoiRef>();
  try {
    const allSystems = mapStore.getAllSystems() as unknown as Record<string, { pois?: Array<{ id?: string; base_id?: string | null; name?: string }> }>;
    for (const [sysId, sysData] of Object.entries(allSystems)) {
      for (const poi of (sysData?.pois || [])) {
        const id = String(poi.id || "");
        if (!id) continue;
        const ref: PoiRef = {
          id,
          baseId: String(poi.base_id || ""),
          name: String(poi.name || ""),
          system: sysId,
        };
        index.set(id.toLowerCase(), ref);
        if (ref.baseId) index.set(ref.baseId.toLowerCase(), ref);
      }
    }
  } catch {
    /* map not ready — fall back to no extra candidates */
  }
  poiRefIndex = index;
  return index;
}

function isBlockedStation(poiId: string, stationName?: string): boolean {
  const settings = getCivilianTransportSettings();
  // Mirror travel avoidance: a station is "blocked" if it is in the configured
  // blacklist, the civilian-transport blockedStationIds list, OR it has
  // explicitly denied us docking this session (the "docking restricted" case).
  // Dropping any of these from the pickup filter is what previously let us load
  // passengers bound for a station we can never deliver to — and eat the
  // reputation penalty when their timer expired.
  const blocked = [
    ...settings.blockedStationIds,
    ...getStationBlacklist(),
    ...Array.from(buildDeniedStationSet()),
  ];
  if (blocked.length === 0) return false;

  const norm = (s: string): string =>
    s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

  const candidates = new Set<string>();
  const add = (s?: string) => {
    if (!s) return;
    const l = s.toLowerCase();
    candidates.add(l);
    const bar = l.lastIndexOf("|");
    if (bar >= 0) candidates.add(l.slice(bar + 1));
  };

  // The passenger `destination` and the blacklist may use different identifier
  // spaces for the same station (e.g. station_id vs underline_station_name, or
  // a human-readable name). Resolve the destination through stationRef and check
  // the blacklist against every identifier the station has.
  add(poiId);
  add(stationName);

  const stationRef = loadStationRef();
  const lower = (poiId || "").toLowerCase();
  const info =
    (lower && (stationRef.by_underline_name[lower] || stationRef.by_station_id[lower])) ||
    undefined;
  if (info) {
    add(info.station_id);
    add(info.underline_station_name);
    add(info.regular_station_name);
    add(info.official_name);
    if (info.system_id) {
      add(`${info.system_id}|${info.station_id}`);
      add(`${info.system_id}|${info.underline_station_name}`);
    }
  }

  // The identifier spaces differ: passenger destinations are base ids, the
  // blacklist holds POI station ids. Pull in every identifier the map knows for
  // this POI so either direction matches.
  const poiRef = lower ? getPoiRefIndex().get(lower) : undefined;
  if (poiRef) {
    add(poiRef.id);
    add(poiRef.baseId);
    add(poiRef.name);
    if (poiRef.system) {
      add(`${poiRef.system}|${poiRef.id}`);
      if (poiRef.baseId) add(`${poiRef.system}|${poiRef.baseId}`);
    }
    if (!info && poiRef.name) add(poiRef.name);
  }

  for (const entry of blocked) {
    if (!entry) continue;
    const e = entry.toLowerCase();
    const en = norm(e);
    // Blocked entries may be stored as "system|poiId" (e.g. from
    // buildDeniedStationSet). Compare the full key as well as its poi suffix.
    const eSuffix = e.includes("|") ? e.slice(e.lastIndexOf("|") + 1) : e;
    const enSuffix = norm(eSuffix);
    for (const c of candidates) {
      if (c === e || c === eSuffix) return true;
      const cn = norm(c);
      if (cn === en || cn === enSuffix) return true;
    }
  }
  return false;
}

/**
 * Drop any passengers currently aboard whose destination is on the blacklist.
 * Passengers can only be unloaded while docked, so this is a no-op unless the
 * bot is currently docked — in which case they are dropped at the current
 * station. Runs independently of routine status so a passenger whose
 * destination was blacklisted after they boarded is always removed at the
 * first opportunity.
 */
async function dropBlacklistedAboardPassengers(ctx: RoutineContext): Promise<void> {
  const { bot } = ctx;
  if (!bot.docked) return;
  const listResp = await bot.exec("list_passengers");
  if (listResp.error || !listResp.result) return;
  const parsed = parseListPassengers(listResp.result);
  if (!parsed) return;
  // Cross-reference waiting data at the current station so we can also catch
  // passengers whose destination_access_denied flag was set by the gameserver
  // (list_passengers for aboard passengers may not include that field).
  const stationLookup = await fetchStationPassengers(ctx, bot.system || "", bot.poi || "");
  const deniedDestinations = new Set<string>();
  if (stationLookup) {
    for (const p of stationLookup.waiting) {
      if (p.destination_access_denied === true) {
        deniedDestinations.add(p.destination.toLowerCase());
      }
    }
  }
  for (const p of parsed.passengers) {
    const denied = isBlockedStation(p.destination, p.destination_name) ||
                   deniedDestinations.has(p.destination.toLowerCase());
    if (denied) {
      ctx.log("transport", `Passenger ${p.name} aboard but bound for inaccessible station ${p.destination_name} - dropping at current station`);
      const unloadResp = await bot.exec("unload_passenger", { id: p.citizen_id || p.name });
      if (unloadResp.error) {
        ctx.log("error", `Could not drop passenger ${p.name}: ${unloadResp.error.message}`);
      } else {
        ctx.log("transport", `Dropped passenger ${p.name} (${p.destination_name})`);
      }
    }
  }
}

const fs = require("fs");
const path = require("path");

const MOBILE_STATIONS = new Set(["mobile_capital", "frontier_station"]);

function isMobileStation(poiId: string): boolean {
  return MOBILE_STATIONS.has(poiId.toLowerCase());
}

interface RouteResult {
  system: string;
  poi: string;
  poiName: string;
  origDest?: string;
}

  async function resolveDestination(ctx: RoutineContext, bot: Bot, destinationId: string, destinationName: string, destinationSystem?: string): Promise<RouteResult | null> {
    const settings = getCivilianTransportSettings();
    if (settings.blockPirateStations && isPirateStation(destinationId)) {
      ctx.log("transport", `resolveDestination: REJECTING pirate destination ${destinationId}`);
      return null;
    }
    if (isBlockedStation(destinationId, destinationName)) {
      ctx.log("transport", `resolveDestination: REJECTING blacklisted station ${destinationId} (${destinationName})`);
      return null;
    }

    const emit = (r: RouteResult): RouteResult | null => {
      if (isBlockedStation(r.poi, r.poiName)) {
        ctx.log("transport", `resolveDestination: REJECTING blacklisted station ${r.poi} (${r.poiName})`);
        return null;
      }
      return r;
    };
    if (isMobileStation(destinationId)) {
      const routeResp = await bot.exec("find_route", { target: destinationId });
      if (!routeResp.error && routeResp.result) {
        const result = routeResp.result as Record<string, unknown>;
        const isFound = result.found || result.target_system || (result.route && (result.route as Array<{system_id: string}>).length > 0);
        if (isFound) {
          const resolvedSystem = (result.target_system as string) || "";
          const resolvedPoi = (result.target_poi as string) || destinationId;
          const resolvedPoiName = (result.target_poi_name as string) || destinationName || destinationId;
          if (destinationId === "mobile_capital" && resolvedSystem && resolvedPoi) {
            mapStore.updateMobileCapitolLocation(resolvedSystem, resolvedSystem, resolvedPoi);
          }
          return emit({
            system: resolvedSystem,
            poi: resolvedPoi,
            poiName: resolvedPoiName,
            origDest: destinationId,
          });
        }
      }
      return null;
    }
    
    const stationRef = loadStationRef();
    const allSystems = mapStore.getAllSystems();
    
    const byUnderline = stationRef.by_underline_name[destinationId.toLowerCase()];
    if (byUnderline) {
      if (isPirateDestination(byUnderline.station_id, byUnderline.system_id)) {
        ctx.log("transport", `resolveDestination: REJECTING pirate destination ${byUnderline.station_id}`);
        return null;
      }
      const result = { system: byUnderline.system_id, poi: byUnderline.station_id, poiName: byUnderline.regular_station_name || byUnderline.station_id, origDest: destinationId };
      return emit(result);
    }

    const byStationId = stationRef.by_station_id[destinationId.toLowerCase()];
    if (byStationId) {
      if (isPirateDestination(byStationId.station_id, byStationId.system_id)) {
        ctx.log("transport", `resolveDestination: REJECTING pirate destination ${byStationId.station_id}`);
        return null;
      }
      const result = { system: byStationId.system_id, poi: byStationId.station_id, poiName: byStationId.official_name || byStationId.station_id, origDest: destinationId };
      return emit(result);
    }

    for (const st of stationRef.stations) {
      const destLower = destinationId.toLowerCase();
      const stIdLower = st.station_id.toLowerCase();
      const underlineLower = st.underline_station_name.toLowerCase();
      const regularNameLower = st.regular_station_name?.toLowerCase() || "";
      
      const stationIdMatch = stIdLower === destLower;
      const underlineMatch = underlineLower === destLower;
      const regularNameMatch = regularNameLower === destLower;
      const nameMatch = destinationName && regularNameLower === destinationName.toLowerCase();
      const partialMatch = stIdLower.includes(destLower) || destLower.includes(stIdLower) ||
        underlineLower.includes(destLower) || destLower.includes(underlineLower) ||
        regularNameLower.includes(destLower) || destLower.includes(regularNameLower);
      
      if (stationIdMatch || underlineMatch || regularNameMatch || nameMatch || partialMatch) {
        if (isPirateDestination(st.station_id, st.system_id)) {
          ctx.log("transport", `resolveDestination: REJECTING pirate destination ${st.station_id}`);
          return null;
        }
        const result = { system: st.system_id, poi: st.station_id, poiName: st.regular_station_name || st.station_id, origDest: destinationId };
        return emit(result);
      }
    }
    
    for (const [, sysData] of Object.entries(allSystems)) {
      const found = sysData.pois.find(
        (pp: { id: string; name: string }) => pp.id === destinationId || pp.name.toLowerCase() === destinationName.toLowerCase(),
      );
      if (found) {
        if (isPirateDestination(found.id, sysData.id)) {
          ctx.log("transport", `resolveDestination: REJECTING pirate destination ${found.id} in system ${sysData.id}`);
          return null;
        }
        const result = { system: sysData.id, poi: found.id, poiName: found.name || found.id, origDest: destinationId };
        return emit(result);
      }
    }

    let bestStationMatch: { station_id: string; system_id: string; regular_station_name: string } | null = null;
    let bestMatchScore = 0;
    
    for (const st of stationRef.stations) {
      const destLower = destinationId.toLowerCase();
      const stIdLower = st.station_id.toLowerCase();
      const underlineLower = st.underline_station_name.toLowerCase();
      const regularNameLower = st.regular_station_name?.toLowerCase() || "";
      
      let score = 0;
      if (stIdLower === destLower) score = 10;
      else if (underlineLower === destLower) score = 10;
      else if (regularNameLower === destLower) score = 10;
      else if (stIdLower.includes(destLower) || destLower.includes(stIdLower)) score = 5;
      else if (underlineLower.includes(destLower) || destLower.includes(underlineLower)) score = 5;
      else if (regularNameLower.includes(destLower) || destLower.includes(regularNameLower)) score = 5;
      
      if (score > bestMatchScore) {
        bestMatchScore = score;
        bestStationMatch = st;
      }
    }

    if (bestStationMatch && bestMatchScore >= 5) {
      const routeResp = await bot.exec("find_route", { target_system: bestStationMatch.system_id });
      if (!routeResp.error && routeResp.result) {
        const result = routeResp.result as Record<string, unknown>;
        const isFound = result.found || result.target_system || (result.route && (result.route as Array<{system_id: string}>).length > 0);
        if (isFound) {
          const targetSystem = (result.target_system as string) || "";
          const targetPoi = (result.target_poi as string) || bestStationMatch.station_id;
          if (!isPirateDestination(targetPoi, targetSystem)) {
            const ret = {
              system: targetSystem,
              poi: targetPoi,
              poiName: ((result.target_poi_name as string) || bestStationMatch.regular_station_name || bestStationMatch.station_id) as string,
              origDest: destinationId,
            };
            return emit(ret);
          }
          ctx.log("transport", `resolveDestination: REJECTING pirate destination from find_route fallback: ${targetPoi}`);
        }
      }
    }
    
    let targetSystemId: string | null = null;
    
    if (destinationSystem) {
      const directKey = Object.keys(allSystems).find(k => k === destinationSystem || k.toLowerCase() === destinationSystem.toLowerCase());
      if (directKey) {
        targetSystemId = directKey;
      } else {
        const entry = Object.entries(allSystems).find(([, s]) => {
          const sysName = s.name || s.id || "";
          return sysName.toLowerCase() === destinationSystem.toLowerCase();
        });
        if (entry) {
          targetSystemId = entry[0];
        }
      }
    }

  if (!targetSystemId) {
      if (destinationSystem) {
        const routeResp = await bot.exec("find_route", { target_system: destinationSystem });
        if (!routeResp.error && routeResp.result) {
          const result = routeResp.result as Record<string, unknown>;
          const isFound = result.found || result.target_system || (result.route && (result.route as Array<{system_id: string}>).length > 0);
          if (isFound) {
            const targetSystem = (result.target_system as string) || "";
            const targetPoi = (result.target_poi as string) || destinationId;
            if (!isPirateDestination(targetPoi, targetSystem)) {
              const ret = {
                system: targetSystem,
                poi: targetPoi,
                poiName: ((result.target_poi_name as string) || destinationName || targetPoi) as string,
                origDest: destinationId,
              };
              return emit(ret);
            }
            ctx.log("transport", `resolveDestination: REJECTING pirate destination from destinationSystem fallback: ${targetPoi}`);
          }
        }
      }
      return null;
    }
    
    ctx.log("transport", `resolveDestination: using find_route for ${destinationId} in system ${targetSystemId}`);
    const routeResp = await bot.exec("find_route", { target_system: targetSystemId });
    if (routeResp.error || !routeResp.result) {
      ctx.log("transport", `resolveDestination: find_route error for ${destinationId}: ${routeResp.error?.message || "no result"}`);
      return null;
    }
    const result = routeResp.result as Record<string, unknown>;
    const isFound = result.found || result.target_system || (result.route && (result.route as Array<{system_id: string}>).length > 0);
    if (!isFound) {
      ctx.log("transport", `resolveDestination: find_route not found for ${destinationId}`);
      return null;
    }
    const targetSystem = (result.target_system as string) || "";
    const targetPoi = (result.target_poi as string) || destinationId;
    if (isPirateDestination(targetPoi, targetSystem)) {
      ctx.log("transport", `resolveDestination: REJECTING pirate destination ${targetPoi} in system ${targetSystem}`);
      return null;
    }
    const ret = {
      system: targetSystem,
      poi: targetPoi,
      poiName: ((result.target_poi_name as string) || destinationName || targetPoi) as string,
      origDest: destinationId,
    };
    return emit(ret);
  }

interface CatalogShip {
  id: string;
  name: string;
  special?: string;
  inherent_capabilities?: Array<{ type: string; value: number }>;
}

let catalogCache: Record<string, CatalogShip> | null = null;

function loadCatalog(): Record<string, CatalogShip> {
  if (catalogCache) return catalogCache;
  try {
    const catalogPath = path.join(process.cwd(), "data/catalog.json");
    if (fs.existsSync(catalogPath)) {
      const raw = fs.readFileSync(catalogPath, "utf-8");
      const data = JSON.parse(raw) as Record<string, unknown>;
      const ships: Record<string, CatalogShip> = {};
      
      const shipsData = data.ships as Record<string, unknown> | unknown[] | undefined;
      if (Array.isArray(shipsData)) {
        for (const ship of shipsData) {
          const id = (ship as { id?: unknown })?.id;
          if (typeof id === "string") ships[id] = ship as CatalogShip;
        }
      } else if (shipsData && typeof shipsData === "object") {
        for (const [, ship] of Object.entries(shipsData)) {
          const id = (ship as { id?: unknown })?.id;
          if (typeof id === "string") ships[id] = ship as CatalogShip;
        }
      }
      
      catalogCache = ships;
      return ships;
    }
  } catch {
    // silent fail
  }
  return {};
}

// ── Types ────────────────────────────────────────────────────

interface TransportPassenger {
  citizenId: string;
  name: string;
  accommodationClass: "economy" | "business" | "first";
  citizenship?: string;
  destination: string;
  destinationName: string;
  destinationSystem?: string;
  fare?: number;
  bio: string;
  routeData: unknown;
  loadedAt: string;
  status: "boarded" | "delivered" | "stranded";
  ticksRemaining?: number;
  /** True when the passenger was picked up from the Transit Lounge (needs lounge-store cleanup on delivery). */
  fromLounge?: boolean;
}

interface TransportState {
  botUsername: string;
  status: "idle" | "traveling_to_ship" | "loading" | "in_transit" | "unloading" | "completed" | "returning_to_lounge" | "delivering_lounge_passenger" | "isolated_transit" | "isolated_unloading";
  shipId: string;
  shipName: string;
  customName?: string;
  tier: number | null;
  berths: { economy: number; business: number; first: number };
  berths_used: { economy: number; business: number; first: number };
  onboardPassengers: TransportPassenger[];
  pickupStation: string | null;
  pickupSystem: string | null;
  route: Array<{ system: string; poi: string; poiName: string; origDest?: string }>;
  currentRouteIndex: number;
  revenue: number;
  totalFaresEarned: number;
  currentDestination: string | null;
  lastUpdated: string;
  routeRebuildAttempts: number;
  roundsWithoutPassengers: number;
  awayPickupAttempts: number;
  needsTravel: boolean;
  recentlyVisitedStations: string[];
  /** Isolated-transport only: current index into settings.isolatedRoute. */
  isolatedStepIndex?: number;
  /** Isolated-transport only: sub-phase within a step. */
  isolatedPhase?: "transit" | "jump" | "to_station" | "docked" | "pickup" | "done";
}

interface FleetShip {
  shipId: string;
  shipName: string;
  customName?: string;
  type: string;
  tier: number | null;
  berths: { economy: number; business: number; first: number };
  storedAtStationId: string;
  storedAtSystemId: string;
  hasShipyard: boolean;
  cargoCapacity: number;
  cargoUsed: number;
}

interface FleetData {
  version: number;
  bots: Record<string, { ships: FleetShip[]; lastUpdated: string }>;
}

interface StationPassenger {
  citizen_id: string;
  name: string;
  class: string;
  citizenship: string;
  destination: string;
  destination_name: string;
  destination_system?: string;
  bio?: string;
  estimated_fare?: number;
  /** True when the destination station has closed doors and the passenger
   *  can never be delivered there. Such passengers must never board. */
  destination_access_denied?: boolean;
}

interface StationPassengersResponse {
  station: string;
  waiting: StationPassenger[];
  count: number;
  transitLounge?: LoungePassenger[];
}

interface AboardPassenger {
  citizen_id: string;
  name: string;
  class: string;
  citizenship?: string;
  destination: string;
  destination_name: string;
  destination_system?: string;
  fare?: number;
  bio: string;
  ticks_remaining: number;
  route_data?: unknown;
  /** True when the destination station has closed doors and the passenger
   *  can never be delivered there. */
  destination_access_denied?: boolean;
}

interface ListPassengersResponse {
  passengers: AboardPassenger[];
  berths: { economy: number; business: number; first: number };
  berths_used: { economy: number; business: number; first: number };
}

type CivilianTransportMode = "normal" | "lounge_transport" | "achievement" | "isolated_transport";

/**
 * One step of an isolated-transport fixed route.
 *
 * A step is executed as: normal-jump to `system` (auto-routed via find_route
 * from wherever we currently are), then — if `degree` is set — perform a
 * Pathfinder Drive jump at that absolute bearing FROM that system (the drift
 * lands us in a new, usually uncharted system). Finally, if `station` is set
 * we travel to that POI, docking when `dock` is true, refueling when `refuel`
 * is true, and load passengers when `pickup` is true. When `waitForPassengers`
 * is true and nobody is waiting we poll until at least one passenger appears
 * (or the bot is stopped).
 */
interface IsolatedRouteStep {
  system: string;
  degree: number | null;
  station: string;
  dock: boolean;
  refuel?: boolean;
  pickup?: boolean;
  waitForPassengers?: boolean;
}

interface CivilianTransportSettings {
  maxJumps: number;
  roundsBeforeMoving: number;
  maxAwayPickupAttempts: number;
  refuelThreshold: number;
  repairThreshold: number;
  homeSystem: string;
  homeStation: string;
  maxPassengers: number;
  maxEconomy: number;
  maxBusiness: number;
  maxFirst: number;
  blockPirateStations: boolean;
  blockedStationIds: string[];
  passengerPriority: "first" | "business" | "economy" | "off";
  allowFirstClass: boolean;
  allowBusinessClass: boolean;
  allowEconomyClass: boolean;
  allowParkInLounge: boolean;
  allowRepeatPassengers: boolean;
  announceDestination: boolean;
  useLivePassengers: boolean;
  disableFactionMessage: boolean;
  enableCloak: boolean;
  factionDepositThreshold: number;
  buyFuelCells: boolean;
  minFuelCellsToDepart: number;
  mode: CivilianTransportMode;
  isolatedRoute: IsolatedRouteStep[];
}

// ── Settings ─────────────────────────────────────────────────

/**
 * The web UI stores station references as "system|poiId". Travel/dock commands
 * only accept the POI id, so strip any "system|" prefix. A bare value is
 * returned unchanged.
 */
function normalizeStationRef(value: string): string {
  if (!value) return "";
  const bar = value.lastIndexOf("|");
  return bar >= 0 ? value.slice(bar + 1) : value;
}

function getCivilianTransportSettings(username?: string): CivilianTransportSettings {
  const all = readSettings();
  const t = (all as any).civilian_transport || {};
  const botOverrides = username ? ((all as any)[username] || {}) : {};
  return {
    maxJumps: Number((t.maxJumps as number) ?? 5),
    roundsBeforeMoving: Number((t.roundsBeforeMoving as number) ?? 5),
    maxAwayPickupAttempts: Number((t.maxAwayPickupAttempts as number) ?? 3),
    refuelThreshold: Number((t.refuelThreshold as number) ?? 50),
    repairThreshold: Number((t.repairThreshold as number) ?? 40),
    homeSystem: (botOverrides.homeSystem as string) || (t.homeSystem as string) || "",
    homeStation: normalizeStationRef((botOverrides.homeStation as string) || (t.homeStation as string) || ""),
    maxPassengers: Number((t.maxPassengers as number) ?? 0),
    maxEconomy: Number((t.maxEconomy as number) ?? 0),
    maxBusiness: Number((t.maxBusiness as number) ?? 0),
    maxFirst: Number((t.maxFirst as number) ?? 0),
    blockPirateStations: (t.blockPirateStations as boolean) ?? true,
    blockedStationIds: Array.isArray((t.blockedStationIds as any)) ? (t.blockedStationIds as string[]) : [],
    passengerPriority: ((t.passengerPriority as string) === "first" || (t.passengerPriority as string) === "business" || (t.passengerPriority as string) === "economy")
      ? (t.passengerPriority as "first" | "business" | "economy" | "off")
      : "off",
    allowFirstClass: (t.allowFirstClass as boolean) !== false,
    allowBusinessClass: (t.allowBusinessClass as boolean) !== false,
    allowEconomyClass: (t.allowEconomyClass as boolean) !== false,
    allowParkInLounge: (t.allowParkInLounge as boolean) ?? false,
    allowRepeatPassengers: (botOverrides.allowRepeatPassengers as boolean | undefined) ?? (t.allowRepeatPassengers as boolean | undefined) ?? false,
    announceDestination: (t.announceDestination as boolean) !== false,
    useLivePassengers: (t.useLivePassengers as boolean) !== false,
    disableFactionMessage: (t.disableFactionMessage as boolean) ?? false,
    enableCloak: (t.enableCloak as boolean) ?? false,
    factionDepositThreshold: Number((t.factionDepositThreshold as number) ?? 1000000),
    buyFuelCells: (t.buyFuelCells as boolean) ?? false,
    minFuelCellsToDepart: Number((t.minFuelCellsToDepart as number) ?? 6),
    mode: (botOverrides.mode as CivilianTransportMode) || (t.mode as CivilianTransportMode) || "normal",
    isolatedRoute: Array.isArray((t.isolatedRoute as any))
      ? (t.isolatedRoute as any[])
          .filter((s) => s && typeof s === "object")
          .map((s) => ({
            system: String((s.system as string) || ""),
            degree: typeof (s.degree as number) === "number" && !isNaN(s.degree as number) ? (s.degree as number) : null,
            // The web UI stores stations as "system|poiId"; travel only needs
            // the POI id, so strip any "system|" prefix here.
            station: normalizeStationRef(String((s.station as string) || "")),
            dock: (s.dock as boolean) === true,
            refuel: (s.refuel as boolean) === true,
            pickup: (s.pickup as boolean) === true,
            waitForPassengers: (s.waitForPassengers as boolean) === true,
          }))
      : [],
  };
}

// ── Persistent helpers ───────────────────────────────────────

const DATA_FILE = "data/civilianTransport.json";

function loadAllData(): { runs: Record<string, TransportState>; fleet: FleetData } {
  try {
    const fs = require("fs");
    const path = require("path");
    const full = path.join(process.cwd(), DATA_FILE);
    if (!fs.existsSync(full)) {
      return { runs: {}, fleet: { version: 1, bots: {} } };
    }
    const raw = fs.readFileSync(full, "utf-8");
    return JSON.parse(raw);
  } catch {
    return { runs: {}, fleet: { version: 1, bots: {} } };
  }
}

function saveAllData(data: { runs: Record<string, TransportState>; fleet: FleetData }): void {
  try {
    const full = join(process.cwd(), DATA_FILE);
    const dir = dirname(full);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const payload = JSON.stringify(data, null, 2) + "\n";
    safeWriteFileSync(full, payload, Buffer.byteLength(payload, "utf-8"));
    void onCivilianTransportUpdate({ manifest: data });
  } catch (err) {
    console.error("Failed to save civilianTransport state:", err);
  }
}

function loadTransportState(botUsername: string): TransportState | null {
  try {
    const data = loadAllData();
    const raw = data.runs[botUsername];
    if (!raw || typeof raw !== "object") return null;
    return raw as TransportState;
  } catch {
    return null;
  }
}

function isValidTransportState(state: unknown): state is TransportState {
  if (!state || typeof state !== "object") return false;
  const s = state as Record<string, unknown>;
  if (typeof s.shipId !== "string" || s.shipId.length === 0) return false;
  const berths = s.berths as Record<string, number> | undefined;
  if (!berths || (berths.economy + berths.business + berths.first) <= 0) return false;
  const validStatuses = new Set(["idle", "loading", "unloading", "in_transit", "traveling_to_ship", "returning_to_lounge", "delivering_lounge_passenger", "isolated_transit", "isolated_unloading"]);
  if (typeof s.status !== "string" || !validStatuses.has(s.status)) return false;
  return true;
}

function saveTransportState(state: TransportState): void {
  const data = loadAllData();
  state.lastUpdated = new Date().toISOString();
  data.runs[state.botUsername] = state;
  saveAllData(data);
}

function clearTransportState(botUsername: string): void {
  const data = loadAllData();
  delete data.runs[botUsername];
  saveAllData(data);
}

function loadFleetData(botUsername: string): FleetShip[] {
  const data = loadAllData();
  return data.fleet.bots[botUsername]?.ships || [];
}

function saveFleetData(botUsername: string, ships: FleetShip[]): void {
  const data = loadAllData();
  data.fleet.bots[botUsername] = { ships, lastUpdated: new Date().toISOString() };
  saveAllData(data);
}

// ── Per-bot civilian transport log (achievement tracking) ──────────
//
// We keep a permanent, per-bot record of every passenger a bot has ever
// completed a transport with. File: data/CivTransportLogs/<bot>_CT.log
// Each line: "<first-time-transported date> <passenger underline name>"
// e.g. "2026-07-10 bob_hope"
// This lets us cross-reference which bot has never transported a given
// passenger so we can hand off connecting flights between faction bots.

const CIV_LOG_DIR = "data/CivTransportLogs";

function civLogPathForBot(botName: string): string {
  const safe = botName.replace(/[^a-zA-Z0-9_\-]/g, "_");
  return path.join(process.cwd(), CIV_LOG_DIR, `${safe}_CT.log`);
}

function toUnderlineName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function todayDateStr(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function hasTransportedPassenger(botName: string, passengerName: string): boolean {
  try {
    const file = civLogPathForBot(botName);
    if (!fs.existsSync(file)) return false;
    const underline = toUnderlineName(passengerName);
    const lines = fs.readFileSync(file, "utf-8").split("\n");
    return lines.some((line: string) => {
      const parts = line.trim().split(/\s+/);
      const name = parts[parts.length - 1] || "";
      return name === underline;
    });
  } catch {
    return false;
  }
}

export function recordTransportedPassenger(botName: string, passengerName: string): void {
  try {
    const underline = toUnderlineName(passengerName);
    const file = civLogPathForBot(botName);
    if (!fs.existsSync(CIV_LOG_DIR)) {
      fs.mkdirSync(CIV_LOG_DIR, { recursive: true });
    }
    if (hasTransportedPassenger(botName, passengerName)) {
      return; // keep the original first-time date
    }
    fs.appendFileSync(file, `${todayDateStr()} ${underline}\n`, "utf-8");
  } catch (err) {
    console.error(`Failed to record transported passenger for ${botName}:`, err);
  }
}

// ── Manual command: unload passengers into faction Transit Lounge ──
//
// Runs the `unload_passenger target=lounge` handoff. We gather passengers
// from another station with the civilian transport routine, then check them
// into the faction Transit Lounge at the home base so another faction bot
// can board them onward later (picking them up is handled in a later session).

export async function unloadPassengersToLounge(
  bot: Bot,
  opts: { id?: string } = {},
): Promise<{ ok: boolean; message?: string; error?: string }> {
  const ctx: RoutineContext = {
    bot,
    log: (cat, msg) => bot.log(cat, msg),
    sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
  };

  const settings = getCivilianTransportSettings(bot.username);
   const homeStation = settings.homeStation;
   const homeSystem = systemForStation(homeStation) || settings.homeSystem;

  // The lounge lives at the faction's home base. Navigate there if configured.
  if (homeSystem && bot.system && bot.system.toLowerCase() !== homeSystem.toLowerCase()) {
    ctx.log("transport", `unload-to-lounge: navigating to home system ${homeSystem}...`);
    const ok = await navigateToSystem(ctx, homeSystem, {
      fuelThresholdPct: settings.refuelThreshold,
      hullThresholdPct: settings.repairThreshold,
      skipBlacklist: true,
    });
    if (!ok) {
      return { ok: false, error: `Failed to navigate to home system ${homeSystem}` };
    }
    // Verify we actually arrived at the home system
    await bot.refreshLocation();
    if (homeSystem.toLowerCase() !== (bot.system || "").toLowerCase()) {
      return { ok: false, error: `Navigation reported success but bot is still in ${bot.system}, not ${homeSystem}` };
    }
  }

   if (homeStation && bot.poi && bot.poi.toLowerCase() !== homeStation.toLowerCase()) {
     ctx.log("transport", `unload-to-lounge: traveling to home station ${homeStation}...`);
     const tr = await bot.exec("travel", { target_poi: homeStation });
     if (tr.error) {
       const errMsg = tr.error.message || "";
       const m = errMsg.match(/in the [^()]* system \(([^)]+)\)/i);
       const targetSys = m ? m[1].trim() : null;
        const curM = errMsg.match(/you are in ([^.]+)\./i);
        if (curM) invalidateCachedPosition(bot, curM[1].trim());
        if (targetSys && (!bot.system || bot.system.toLowerCase() !== targetSys.toLowerCase())) {
          const ok = await navigateToSystem(ctx, targetSys, { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: settings.repairThreshold, skipBlacklist: true });
          if (ok) {
            invalidateCachedPosition(bot, targetSys);
            await bot.refreshStatus(true);
            const tr2 = await bot.exec("travel", { target_poi: homeStation });
            if (tr2.error) return { ok: false, error: `Travel to home station failed: ${tr2.error.message}` };
          } else {
            return { ok: false, error: `Failed to navigate to ${targetSys}` };
          }
        } else {
         return { ok: false, error: `Travel to home station failed: ${errMsg}` };
       }
     }
   }

  await bot.refreshStatus();

  if (!bot.docked) {
    const dockResp = await bot.exec("dock");
    if (dockResp.error && !dockResp.error.message.toLowerCase().includes("already")) {
      return { ok: false, error: `Dock failed: ${dockResp.error.message}` };
    }
  }

  const listResp = await bot.exec("list_passengers");
  let aboardCount = 0;
  if (!listResp.error && listResp.result) {
    const parsed = parseListPassengers(listResp.result);
    aboardCount = parsed ? parsed.passengers.length : 0;
  }

  if (aboardCount === 0) {
    return { ok: true, message: "No passengers aboard to check into the Transit Lounge." };
  }

  const id = opts.id && opts.id.trim().length > 0 ? opts.id.trim() : "all";
  ctx.log("transport", `unload-to-lounge: handing off ${id === "all" ? aboardCount + " passengers" : id} to Transit Lounge...`);
  const resp = await bot.exec("unload_passenger", { id, target: "lounge" });
  if (resp.error) {
    return { ok: false, error: `unload_passenger failed: ${resp.error.message}` };
  }

  return {
    ok: true,
    message: `Checked ${id === "all" ? aboardCount : id} passenger(s) into the faction Transit Lounge. They can be boarded onward by any faction bot with load_passenger.`,
  };
}

/**
 * Stock the cargo with fuel cells for the upcoming run.
 *
 * Fuel cells are ONLY ever sourced from faction storage (the home stockpile) by
 * default. Buying them on the open market is disabled unless
 * `settings.buyFuelCells` is explicitly enabled — current market prices are so
 * high that a single fuel_cell purchase can wipe out an entire multi-station
 * run's profit. When the reserve runs low mid-run the routine routes *home* to
 * restock from faction storage rather than paying market rates.
 *
 * Passengers occupy berths, not cargo, so the entire free cargo hold is fair
 * game for fuel cells. We fill it densest-first (military 100 fuel / 3 space,
 * premium 50 / 2, regular 20 / 1) regardless of current tank level — the cells
 * are the ship's fuel reserve for the whole tour, not just an immediate refill.
 */
async function collectFuelCells(ctx: RoutineContext, settings: CivilianTransportSettings): Promise<void> {
  const { bot } = ctx;
  await bot.refreshCargo();
  await bot.refreshShip();

  const cargoFree = (bot.cargoMax || 0) - (bot.cargo || 0);
  if (cargoFree <= 0) {
    return;
  }

  const milSize = catalogStore.getItem("military_fuel_cell")?.size as number || 3;
  const premSize = catalogStore.getItem("premium_fuel_cell")?.size as number || 2;
  const regSize = catalogStore.getItem("fuel_cell")?.size as number || 1;

  let remainingSpace = cargoFree;
  const milCap = Math.floor(remainingSpace / milSize);
  remainingSpace -= milCap * milSize;

  const premCap = Math.floor(remainingSpace / premSize);
  remainingSpace -= premCap * premSize;

  const regCap = Math.floor(remainingSpace / regSize);

  const tryAcquire = async (fuelId: string, qty: number) => {
    if (qty <= 0) return true;
    // Preferred: pull free cells from faction storage (the home stockpile).
    const resp = await bot.exec("storage", {
      action: "withdraw",
      target: "faction",
      item_id: fuelId,
      quantity: qty,
    });
    if (!resp.error) {
      return true;
    }
    // Last resort (and OFF by default): buy on the open market. Market fuel-cell
    // prices are currently ruinous, so this must be an explicit opt-in.
    if (settings.buyFuelCells) {
      const buyResp = await bot.exec("buy", { item_id: fuelId, quantity: qty });
      return !buyResp.error;
    }
    return false;
  };

  await tryAcquire("military_fuel_cell", milCap);
  await tryAcquire("premium_fuel_cell", premCap);
  await tryAcquire("fuel_cell", regCap);
}

/** Number of fuel cells currently in cargo. */
function countFuelCells(ctx: RoutineContext): number {
  return getCargoFuelCells(ctx.bot).cells;
}

/** Resolve the system a station POI belongs to using the local map data. */
function systemForStation(poiId: string): string | null {
  if (!poiId) return null;
  const needle = poiId.toLowerCase();
  const systems = mapStore.getAllSystems();
  for (const [sysId, sys] of Object.entries(systems)) {
    const pois = (sys as any).pois || [];
    if (pois.some((p: any) => (p.id || "").toLowerCase() === needle)) {
      return sysId;
    }
  }
  try {
    const ref = loadStationRef();
    for (const st of ref.stations || []) {
      if ((st.station_id || "").toLowerCase() === needle) {
        return st.system_id || null;
      }
    }
  } catch { /* ignore */ }
  return null;
}

/** Invalidate the bot's cached get_status/location result so a stale position
 *  (common after a socket drop) cannot clobber a position we just corrected
 *  from a server error message. */
function invalidateCachedPosition(bot: any, systemId: string): void {
  try { bot.system = systemId; } catch { /* ignore */ }
  try { (bot as any)._lastStatusResult = null; } catch { /* ignore */ }
  try {
    const acc = (bot as any).account;
    if (acc && acc.state && typeof acc.state === "object") {
      acc.state.current_system = systemId;
      if (acc.state.location && typeof acc.state.location === "object") {
        acc.state.location.system_id = systemId;
      }
    }
  } catch { /* ignore */ }
}
function isAtHomeBase(ctx: RoutineContext, settings: CivilianTransportSettings): boolean {
  if (!settings.homeSystem || !settings.homeStation) return false;
  const sys = (ctx.bot.system || "").toLowerCase();
  const poi = (ctx.bot.poi || "").toLowerCase();
  return sys === settings.homeSystem.toLowerCase() && poi === settings.homeStation.toLowerCase();
}

/**
 * Return to the home base to replenish the fuel-cell reserve from faction
 * storage. Used when the reserve runs low mid-tour instead of buying cells.
 * Passengers stay aboard and the route is preserved, so the routine simply
 * resumes the tour after restocking.
 */
async function returnHomeForFuelCells(ctx: RoutineContext, settings: CivilianTransportSettings): Promise<void> {
  const homeSystem = systemForStation(settings.homeStation) || settings.homeSystem;
  if (!homeSystem) return;
  const { bot } = ctx;

  if (homeSystem.toLowerCase() !== (bot.system || "").toLowerCase()) {
    await ensureUndocked(ctx);
    const ok = await navigateToSystem(ctx, homeSystem, {
      fuelThresholdPct: settings.refuelThreshold,
      hullThresholdPct: settings.repairThreshold,
      skipBlacklist: true,
    });
    if (!ok) {
      ctx.log("transport", "Could not navigate home to restock fuel cells — will retry next cycle");
      return;
    }
    // Verify we actually arrived at the home system
    await bot.refreshLocation();
    if (homeSystem.toLowerCase() !== (bot.system || "").toLowerCase()) {
      ctx.log("error", `Navigation reported success but bot is still in ${bot.system}, not ${homeSystem}`);
      return;
    }
  }

   if (settings.homeStation && (bot.poi || "").toLowerCase() !== settings.homeStation.toLowerCase()) {
     const tr = await bot.exec("travel", { target_poi: settings.homeStation });
     if (tr.error) {
       const errMsg = tr.error.message || "";
       const m = errMsg.match(/in the [^()]* system \(([^)]+)\)/i);
       const targetSys = m ? m[1].trim() : null;
       const curM = errMsg.match(/you are in ([^.]+)\./i);
        if (curM) invalidateCachedPosition(bot, curM[1].trim());
        if (targetSys && (!bot.system || bot.system.toLowerCase() !== targetSys.toLowerCase())) {
          const ok = await navigateToSystem(ctx, targetSys, { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: settings.repairThreshold, skipBlacklist: true });
          if (ok) {
            invalidateCachedPosition(bot, targetSys);
            await bot.refreshStatus(true);
            const tr2 = await bot.exec("travel", { target_poi: settings.homeStation });
            if (tr2.error) ctx.log("error", `Travel to home station failed: ${tr2.error.message}`);
          } else {
            ctx.log("error", `Travel to home station failed: ${errMsg}`);
          }
        } else {
         ctx.log("error", `Travel to home station failed: ${errMsg}`);
       }
     }
   }

  await ensureDocked(ctx);
  await collectFuelCells(ctx, settings);
}

// ── Parsers ──────────────────────────────────────────────────

function parseStationPassengers(result: unknown): StationPassengersResponse | null {
  if (!result || typeof result !== "object") return null;
  const r = result as Record<string, unknown>;
  // Handles both {station, waiting, count} and {structuredContent: {...}}
  let inner = r.structuredContent && typeof r.structuredContent === "object"
    ? r.structuredContent as Record<string, unknown>
    : r;
  const waiting = Array.isArray(inner.waiting) ? (inner.waiting as Array<Record<string, unknown>>) : [];
  const parsedWaiting = waiting.map(p => ({
    citizen_id: (p.citizen_id as string) || "",
    name: (p.name as string) || "",
    class: (p.class as string) || "economy",
    citizenship: (p.citizenship as string) || "",
    destination: (p.destination as string) || "",
    destination_name: (p.destination_name as string) || "",
    destination_system: (p.destination_system as string) || undefined,
    bio: (p.bio as string) || undefined,
    estimated_fare: typeof p.estimated_fare === "number" ? p.estimated_fare as number : undefined,
    destination_access_denied: typeof p.destination_access_denied === "boolean"
      ? p.destination_access_denied as boolean
      : false,
  }));
  const response: StationPassengersResponse = {
    station: (inner.station as string) || "",
    waiting: parsedWaiting,
    count: (inner.count as number) || parsedWaiting.length,
  };

  // Extract transit lounge passengers from the API response so the lounge store
  // stays in sync with the actual station lounge contents.
  const transitLoungeRaw = inner.transit_lounge || inner.transitLounge;
  if (transitLoungeRaw && typeof transitLoungeRaw === "object") {
    const tl = transitLoungeRaw as Record<string, unknown>;
    const loungePassengers = Array.isArray(tl.passengers) ? tl.passengers : [];
    const nowISO = new Date().toISOString();
    const checkedInAt = nowISO;
    const expiresAt = new Date(Date.now() + 360 * 1000).toISOString();
    response.transitLounge = loungePassengers
      .filter((p): p is Record<string, unknown> => typeof p === "object" && p !== null)
      .map((po) => ({
        citizenId: ((po.citizen_id || po.citizenId || "") as string),
        name: ((po.name || "") as string),
        accommodationClass: ((po.class || po.accommodationClass || "economy") as "economy" | "business" | "first"),
        citizenship: ((po.citizenship || "") as string),
        destination: ((po.destination || "") as string),
        destinationName: ((po.destination_name || po.destinationName || "") as string),
        destinationSystem: ((po.destination_system || po.destinationSystem || "") as string) || undefined,
        fare: (typeof po.base_fare === "number" ? po.base_fare : typeof po.fare === "number" ? po.fare : 0),
        bio: ((po.bio || "") as string),
        loadedAt: checkedInAt,
        checkedInAt,
        expiresAt,
        status: "waiting",
      }));
  }

  return response;
}

/** Trust livePassengers data for this long before falling back to a live API query. */
const LIVE_PASSENGER_TTL_MS = 10 * 60 * 1000;

interface StationPassengerLookup {
  station: string;
  waiting: StationPassenger[];
  count: number;
}

/**
 * Resolve the passengers waiting at a station, preferring the livePassengers
 * roster (populated by the market routine) so the CT routine avoids slow,
 * rate-limited `list_station_passengers` calls. Falls back to the live API
 * when no fresh roster data exists for the station.
 *
 * When `baseId` is supplied, query that station directly via
 * `list_station_passengers { base_id }` instead of relying on another
 * client's passenger-sync link (queryRemotePassengers). This lets the CT
 * routine find passengers at any station it knows the base_id of, without
 * docking there first or depending on a remote client.
 */
async function fetchStationPassengers(
  ctx: RoutineContext,
  systemId: string,
  stationId: string,
  baseId?: string,
): Promise<StationPassengerLookup | null> {
  const { bot } = ctx;
  const snap = livePassengers.getStationSnapshot(systemId, stationId);
  const now = Date.now();
  const isFresh = snap && snap.updatedAt && now - new Date(snap.updatedAt).getTime() < LIVE_PASSENGER_TTL_MS;
  if (isFresh && snap.count > 0) {
    const live = livePassengers.getAtStation(systemId, stationId);
    if (live.length > 0) {
      ctx.log("transport", `Live passengers: ${live.length} waiting at ${stationId} (roster)`);
      return {
        station: snap.stationName || stationId,
        waiting: live.map(p => ({
          citizen_id: p.citizenId,
          name: p.name,
          class: p.accommodationClass,
          citizenship: p.citizenship,
          destination: p.destination,
          destination_name: p.destinationName,
          destination_system: p.destinationSystem,
          bio: p.bio,
          estimated_fare: p.fare,
        })),
        count: live.length,
      };
    }
  }

  // Direct remote-station query: ask the gameserver for this station's
  // waiting passengers by base_id, bypassing the client-connect link that
  // depends on another connected client.
  if (baseId) {
    const resp = await bot.exec("list_station_passengers", { base_id: baseId });
    if (resp.error || !resp.result) {
      ctx.log("transport", `list_station_passengers base_id=${baseId} failed: ${resp.error?.message || "no result"}`);
      return null;
    }
    const parsed = parseStationPassengers(resp.result);
    if (!parsed) return null;
    return registerStationPassengerLookup(ctx, systemId, stationId, parsed);
  }

  // Try the client-connect link: ask other connected clients' market routines
  // for their live-passenger roster at this station. This lets the CT routine
  // find passengers at stations it hasn't visited itself, without docking at
  // each one to call list_station_passengers.
  const remote = await queryRemotePassengers({ systemId, stationId });
  if (remote.ok && remote.results && remote.results.length > 0) {
    const waiting: StationPassenger[] = remote.results.map(p => ({
      citizen_id: p.citizenId,
      name: p.name,
      class: p.accommodationClass,
      citizenship: p.citizenship,
      destination: p.destination,
      destination_name: p.destinationName,
      destination_system: p.destinationSystem,
      bio: p.bio,
      estimated_fare: p.fare,
      destination_access_denied: p.destination_access_denied === true,
    }));
    ctx.log("transport", `Live passengers: ${waiting.length} waiting at ${stationId} (remote sync)`);
    return { station: stationId, waiting, count: waiting.length };
  }
  if (!remote.ok && remote.error !== "Passenger sync not configured") {
    ctx.log("transport", `Remote passenger query for ${stationId} failed: ${remote.error}`);
  }

  const resp = await bot.exec("list_station_passengers");
  if (resp.error || !resp.result) return null;
  const parsed = parseStationPassengers(resp.result);
  if (!parsed) return null;
  return registerStationPassengerLookup(ctx, systemId, stationId, parsed);
}

/**
 * Reconcile a freshly-parsed station passenger lookup into the live roster and
 * lounge store. Shared by the base_id direct-query path and the local-station
 * list_station_passengers path.
 */
async function registerStationPassengerLookup(
  ctx: RoutineContext,
  systemId: string,
  stationId: string,
  parsed: StationPassengersResponse,
): Promise<StationPassengerLookup> {
  // Authoritative live scan: reconcile the roster so passengers who were
  // picked up / left no longer count as waiting at this station.
  livePassengers.pruneStation(
    systemId,
    stationId,
    parsed.waiting.map(p => p.citizen_id),
  );

  // Register the waiting passengers in the live roster so the CT routine's
  // live-passenger pickup check (selectNextPickupStation) can find them
  // without repeated list_station_passengers API calls, and so the roster
  // self-populates as the bot visits stations instead of staying empty.
  const ctSettings = getCivilianTransportSettings(ctx.bot.username);
  const isHomeStation = !!ctSettings.homeStation && stationId.toLowerCase() === ctSettings.homeStation.toLowerCase();
  for (const p of parsed.waiting) {
    livePassengers.registerSeen(
      {
        citizenId: p.citizen_id,
        name: p.name,
        accommodationClass: (p.class || "economy") as "economy" | "business" | "first",
        citizenship: p.citizenship,
        destination: p.destination,
        destinationName: p.destination_name,
        destinationSystem: p.destination_system,
        fare: typeof p.estimated_fare === "number" ? p.estimated_fare : 0,
        bio: p.bio,
        destination_access_denied: p.destination_access_denied === true,
      },
      {
        systemId,
        stationId,
        stationName: parsed.station || stationId,
      },
    );
  }

  // Populate the lounge store with transit_lounge passengers from the API
  // response so achievement-mode bots can pick them up from home base. Only
  // reconcile against actual lounge contents when at the home station, so an
  // empty remote lounge cannot wipe the home roster.
  if (isHomeStation) {
    if (parsed.transitLounge && parsed.transitLounge.length > 0) {
      passengersLounge.syncWithActual(parsed.transitLounge);
      ctx.log("transport", `Lounge store synced: ${parsed.transitLounge.length} passengers from transit lounge at ${parsed.station}`);
    } else if (parsed.transitLounge) {
      passengersLounge.syncWithActual([]);
    }
  } else if (parsed.transitLounge && parsed.transitLounge.length > 0) {
    for (const p of parsed.transitLounge) {
      passengersLounge.addOrUpdatePassenger(p);
    }
  }

  return { station: parsed.station || stationId, waiting: parsed.waiting, count: parsed.count };
}

function parseListPassengers(result: unknown): ListPassengersResponse | null {
  if (!result || typeof result !== "object") return null;
  const r = result as Record<string, unknown>;
  let inner = r.structuredContent && typeof r.structuredContent === "object"
    ? r.structuredContent as Record<string, unknown>
    : r;
  
  let passengers: AboardPassenger[] = [];
  const passengerSources = [inner.passengers, r.passengers, inner.passenger_list, r.passenger_list];
  for (const source of passengerSources) {
    if (Array.isArray(source)) {
      passengers = source as AboardPassenger[];
      break;
    }
  }
  
  if (passengers.length === 0 && typeof inner.passengers === "object" && inner.passengers !== null) {
    const p = inner.passengers as Record<string, unknown>;
    if (Array.isArray(p.data)) passengers = p.data as AboardPassenger[];
    else if (Array.isArray(p.items)) passengers = p.items as AboardPassenger[];
  }
  
  const num = (v: unknown): number | undefined => {
    if (typeof v === "number") return v;
    if (typeof v === "string") {
      const match = v.match(/(\d+)/);
      return match ? parseInt(match[1], 10) : undefined;
    }
    return undefined;
  };
  const berthsRaw = inner.berths && typeof inner.berths === "object" ? (inner.berths as Record<string, unknown>) : null;
  // Berths come back as either a plain number or an object like {total, free}.
  // Extract both total and free so we can report how many are actually in use;
  // without this the isolated loader cannot tell when the ship is full.
  const extractBerth = (val: unknown): { total: number; free: number } => {
    if (typeof val === "number") return { total: val, free: val };
    if (val && typeof val === "object") {
      const obj = val as Record<string, unknown>;
      const total = num(obj.total) ?? num(obj.free) ?? 0;
      const free = num(obj.free) ?? total;
      return { total, free };
    }
    return { total: 0, free: 0 };
  };
  const berthClass = (key: string): { total: number; free: number } =>
    berthsRaw ? extractBerth(berthsRaw[key]) : { total: 0, free: 0 };
  const eco = berthClass("economy");
  const bus = berthClass("business");
  const fst = berthClass("first");
  const economy = eco.total;
  const business = bus.total;
  const first = fst.total;
  const berths_used = {
    economy: Math.max(0, eco.total - eco.free),
    business: Math.max(0, bus.total - bus.free),
    first: Math.max(0, fst.total - fst.free),
  };
  for (let i = 0; i < passengers.length; i++) {
    const p = passengers[i];
    if (typeof p === "object" && p !== null) {
      const po = p as unknown as Record<string, unknown>;
      if (po.destination_system === undefined && po.destinationSystem !== undefined) {
        po.destination_system = po.destinationSystem;
      }
      if (po.fare === undefined && po.base_fare !== undefined) {
        po.fare = po.base_fare;
      }
    }
  }
  return {
    passengers,
    berths: { economy, business, first },
    berths_used,
  };
}

function extractBerthsFromCapabilities(capabilities: unknown): { economy: number; business: number; first: number } | null {
  if (!Array.isArray(capabilities)) return null;
  let economy = 0, business = 0, first = 0;
  for (const cap of capabilities) {
    if (!cap || typeof cap !== "object") continue;
    const c = cap as Record<string, unknown>;
    const type = (c.type as string) || "";
    const value = (c.value as number) || 0;
    if (type === "passenger_economy_berths") economy = value;
    else if (type === "passenger_business_berths") business = value;
    else if (type === "passenger_first_berths") first = value;
  }
  if (economy === 0 && business === 0 && first === 0) return null;
  return { economy, business, first };
}

function countPassengerModules(modules: unknown): { economy: number; business: number; first: number } {
  if (!Array.isArray(modules)) return { economy: 0, business: 0, first: 0 };
  let economy = 0, business = 0, first = 0;
  for (const m of modules) {
    if (!m || typeof m !== "object") continue;
    const mod = m as Record<string, unknown>;
    const typeId = ((mod.type_id as string) || (mod.type as string) || "") as string;
    const typeName = ((mod.name as string) || (mod.type_name as string) || "") as string;
    const allText = (typeId + " " + typeName).toLowerCase();
    
    const firstBerths = (mod.passenger_first_berths as number) || 0;
    const businessBerths = (mod.passenger_business_berths as number) || 0;
    const economyBerths = (mod.passenger_economy_berths as number) || 0;
    
    if (firstBerths > 0 || businessBerths > 0 || economyBerths > 0) {
      first += firstBerths;
      business += businessBerths;
      economy += economyBerths;
    } else if (allText.includes("passenger") || allText.includes("berth") || allText.includes("cabin")) {
      if (allText.includes("first")) first += 1;
      else if (allText.includes("business")) business += 1;
      else if (allText.includes("economy")) economy += 1;
    }
  }
  return { economy, business, first };
}

function parseListShips(result: unknown): FleetShip[] {
  if (!result || typeof result !== "object") return [];
  const r = result as Record<string, unknown>;
  const ships = Array.isArray(r.ships) ? r.ships : Array.isArray(r.fleet) ? r.fleet : [];
  const catalog = loadCatalog();
  
  return ships.map((s: Record<string, unknown>) => {
    let berths: { economy: number; business: number; first: number } = { economy: 0, business: 0, first: 0 };
    
    const directBerths = (s.passenger_berths || s.berths || {}) as Record<string, number>;
    if (directBerths.economy || directBerths.business || directBerths.first) {
      berths = {
        economy: directBerths.economy || 0,
        business: directBerths.business || 0,
        first: directBerths.first || 0,
      };
    } else {
      const classId = ((s.type || s.class_id || (s.class as Record<string, unknown>)?.id || s.ship_type || "") as string);
      const classData = catalog[classId];
      const caps = classData?.inherent_capabilities;
      const fromCaps = extractBerthsFromCapabilities(caps);
      if (fromCaps) {
        berths = fromCaps;
      }
    }
    
    const typeId = (s.type || s.class_id || (s.class as Record<string, unknown>)?.id || s.ship_type || "") as string;
    const customName = (s.custom_name || s.customName || "") as string;
    return {
      shipId: (s.ship_id || s.id || "") as string,
      shipName: (s.name || s.ship_name || s.class_name || "") as string,
      customName: customName || undefined,
      type: typeId,
      tier: (s.tier as number) ?? null,
      berths,
      storedAtStationId: (s.stored_at_station_id || s.station_id || s.current_station || s.location_base_id || "") as string,
      storedAtSystemId: (s.stored_at_system_id || s.system_id || s.system || "") as string,
      hasShipyard: (s.has_shipyard as boolean) || false,
      cargoCapacity: (s.cargo_capacity || s.max_cargo || 0) as number,
      cargoUsed: (s.cargo_used || 0) as number,
    };
  });
}

// ── Ship info ─────────────────────────────────────────────────

function totalBerths(b: { economy: number; business: number; first: number }): number {
  return b.economy + b.business + b.first;
}

async function getCurrentShipInfo(ctx: RoutineContext, shipId: string): Promise<{ shipId: string; shipName: string; customName: string | undefined; tier: number | null; berths: { economy: number; business: number; first: number } } | null> {
  const { bot } = ctx;
  const resp = await bot.exec("get_ship", { ship_id: shipId });
  if (resp.error || !resp.result) {
    return null;
  }
  const result = resp.result as Record<string, unknown>;
  const shipData = (result.ship as Record<string, unknown>) || result;
  const cls = (result.class as Record<string, unknown>) || (shipData.class as Record<string, unknown>);
  
  const customName = (shipData.custom_name || shipData.customName) as string | undefined;
  const classId = (shipData.class_id || cls?.id || "") as string;
  const name = (shipData.name || shipData.ship_name || shipData.class_name || classId || "Unknown") as string;
  const typeId = (shipData.type || shipData.class_id || cls?.id || "") as string;
  const tier = (shipData.tier as number) ?? null;
  const cargoCapacity = (shipData.cargo_capacity || shipData.max_cargo || 0) as number;
  
  let berths = { economy: 0, business: 0, first: 0 };
  const directBerths = (shipData.passenger_berths || shipData.berths || {}) as Record<string, unknown>;
  const berthCount = (val: unknown): number => {
    if (typeof val === "number") return val;
    if (val && typeof val === "object") {
      const obj = val as Record<string, unknown>;
      if (typeof obj.total === "number") return obj.total;
      if (typeof obj.free === "number") return obj.free;
    }
    return 0;
  };
  if (directBerths.economy || directBerths.business || directBerths.first) {
    berths = {
      economy: berthCount(directBerths.economy),
      business: berthCount(directBerths.business),
      first: berthCount(directBerths.first),
    };
  } else {
    const catalog = loadCatalog();
    const classData = catalog[typeId];
    if (classData) {
      const caps = classData.inherent_capabilities;
      const fromCaps = extractBerthsFromCapabilities(caps);
      if (fromCaps) {
        berths = fromCaps;
      }
      if (totalBerths(berths) === 0 && classData.special === "passenger_liner") {
        berths = { economy: 1, business: 0, first: 0 };
      }
    }
    if (totalBerths(berths) === 0 && cls) {
      const caps = cls.inherent_capabilities;
      const fromCaps = extractBerthsFromCapabilities(caps);
      if (fromCaps) {
        berths = fromCaps;
      }
    }
    if (totalBerths(berths) === 0 && typeId === "midas") {
      berths = { economy: 0, business: 0, first: 6 };
    }
  }
  
  const shipModuleIds = (shipData.modules as unknown[]) || [];
  const allModules = (result.modules as unknown[]) || [];
  if (totalBerths(berths) === 0 && shipModuleIds.length > 0 && allModules.length > 0) {
    const instanceIdToModule = new Map<string, Record<string, unknown>>();
    for (const m of allModules) {
      if (typeof m === "object" && m !== null) {
        const modObj = m as Record<string, unknown>;
        const instanceId = ((modObj.id as string) || "").toLowerCase();
        if (instanceId) instanceIdToModule.set(instanceId, modObj);
      }
    }
    const moduleObjects: unknown[] = [];
    for (const id of shipModuleIds) {
      const idStr = (typeof id === "string") ? id.toLowerCase() : "";
      if (idStr && instanceIdToModule.has(idStr)) {
        moduleObjects.push(instanceIdToModule.get(idStr));
      } else if (typeof id === "object" && id !== null) {
        moduleObjects.push(id);
      }
    }
    if (moduleObjects.length > 0) {
      const fromMods = countPassengerModules(moduleObjects);
      if (totalBerths(fromMods) > 0) {
        berths = fromMods;
      }
    }
  }
  
  if (totalBerths(berths) === 0 && shipModuleIds.length > 0 && allModules.length > 0) {
    const instanceIdToType = new Map<string, string>();
    for (const m of allModules) {
      if (typeof m === "object" && m !== null) {
        const modObj = m as Record<string, unknown>;
        const instanceId = ((modObj.id as string) || "").toLowerCase();
        const typeId = ((modObj.type_id as string) || "").toLowerCase();
        if (instanceId && typeId) instanceIdToType.set(instanceId, typeId);
      }
    }
    const moduleObjects: unknown[] = [];
    for (const id of shipModuleIds) {
      const idStr = (typeof id === "string") ? id.toLowerCase() : "";
      const typeId = instanceIdToType.get(idStr);
      if (typeId) {
        const modItem = catalogStore.getItem(typeId);
        if (modItem) moduleObjects.push(modItem);
      } else if (idStr) {
        const modItem = catalogStore.getItem(idStr);
        if (modItem) moduleObjects.push(modItem);
      }
    }
    if (moduleObjects.length > 0) {
      const fromMods = countPassengerModules(moduleObjects);
      if (totalBerths(fromMods) > 0) {
        berths = fromMods;
      }
    }
  }
  
  return {
    shipId: (shipData.id || shipId) as string,
    shipName: name,
    customName: customName || undefined,
    tier,
    berths,
  };
}

// ── Passenger / station selection ────────────────────────────

async function selectPickupStation(
  ctx: RoutineContext,
  berths: { economy: number; business: number; first: number },
  maxJumps: number,
  blockPirateStations: boolean,
  excludeCurrentStation: boolean = false,
): Promise<{ system: string; poi: string; poiName: string; count: number } | null> {
  const { bot } = ctx;
  const stations: Array<{ system: string; poi: string; poiName: string; count: number; hops: number }> = [];
  const currentPoi = bot.poi || "";
  const currentSystem = bot.system || "";

  // Check current station first if docked (unless excluded)
  if (!excludeCurrentStation && bot.docked && currentPoi && currentSystem) {
    if (!blockPirateStations || !isPirateStation(currentPoi)) {
      const lookup = await fetchStationPassengers(ctx, currentSystem, currentPoi);
      if (lookup && lookup.count > 0) {
        stations.push({
          system: currentSystem,
          poi: currentPoi,
          poiName: lookup.station,
          count: lookup.count,
          hops: 0,
        });
      }
    }
  }

  // Scan nearby known systems via mapStore
  const blacklist = getEffectiveSystemBlacklist(bot);
  const knownSystems = mapStore.getAllSystems();

  // Collect candidate systems within maxJumps
  const candidates = new Map<string, { hops: number; systemId: string }>();
  if (currentSystem) {
    candidates.set(currentSystem.toLowerCase(), { hops: 0, systemId: currentSystem });
    const conns = knownSystems[currentSystem]?.connections || [];
    let frontier = [currentSystem];
    for (let depth = 1; depth <= maxJumps; depth++) {
      const nextFrontier: string[] = [];
      for (const sys of frontier) {
        const systemConns = knownSystems[sys]?.connections || [];
        for (const c of systemConns) {
          const cid = c.system_id.toLowerCase();
          if (!candidates.has(cid) && !blacklist.includes(c.system_id)) {
            candidates.set(cid, { hops: depth, systemId: c.system_id });
            nextFrontier.push(c.system_id);
          }
        }
      }
      frontier = nextFrontier;
      if (frontier.length === 0) break;
    }
  }

// Query candidate systems sequentially with rate limiting to avoid flooding the API
  const SYSTEM_DELAY_MS = 1000;
  const MAX_SYSTEMS_TO_CHECK = 10;
   
   const validCandidates = Array.from(candidates.values()).filter(
     (info) => info.hops <= maxJumps && !(blockPirateStations && isPirateSystem(info.systemId))
   );
   
   // Sort by hops to prioritize closer systems
   validCandidates.sort((a, b) => a.hops - b.hops);
   
   // Limit total systems checked to prevent excessive requests
   const candidatesToCheck = validCandidates.slice(0, MAX_SYSTEMS_TO_CHECK);
   
   for (let i = 0; i < candidatesToCheck.length; i++) {
     const info = candidatesToCheck[i];
     
     try {
       const sysResp = await bot.exec("get_system", { system_id: info.systemId });
       if (sysResp.error || !sysResp.result) {
         if (i < candidatesToCheck.length - 1) await ctx.sleep(SYSTEM_DELAY_MS);
         continue;
       }
       const sysResult = sysResp.result as Record<string, unknown>;
       const sysObj = sysResult.system as Record<string, unknown> || sysResult;
       const pois = (sysObj.pois || []) as Array<Record<string, unknown>>;
for (const p of pois) {
          const hasBase = p.has_base || p.base_id || p.base;
          if (!hasBase) continue;
          const poiId = (p.id || p.poi_id || p.name || "") as string;
          if (!poiId) continue;
          if (blockPirateStations && isPirateStation(poiId)) continue;
          const lookup = await fetchStationPassengers(ctx, info.systemId, poiId, poiId);
          if (lookup && lookup.count > 0) {
            stations.push({
              system: info.systemId,
              poi: poiId,
              poiName: lookup.station,
              count: lookup.count,
              hops: info.hops,
            });
          }
       }
     } catch {
       // skip system query errors
     }
     
     // Delay between system queries to avoid rate limiting
     if (i < candidatesToCheck.length - 1) await ctx.sleep(SYSTEM_DELAY_MS);
   }

   if (stations.length === 0) return null;

   // Filter to stations within maxJumps, then sort by count (descending)
   const validStations = stations.filter(s => s.hops <= maxJumps);
   if (validStations.length === 0) return null;
   
validStations.sort((a, b) => b.count - a.count || a.hops - b.hops);
    return { system: validStations[0].system, poi: validStations[0].poi, poiName: validStations[0].poiName, count: validStations[0].count };
  }

async function selectNextPickupStation(
  ctx: RoutineContext,
  state: TransportState,
  settings: CivilianTransportSettings,
  avoidCurrentSystem: boolean = false,
): Promise<{ system: string; poi: string; poiName: string } | null> {
  const { bot } = ctx;

  const currentSystem = bot.system || "";
  const currentPoi = bot.poi || "";

  if (!currentSystem) return null;

  const stationKey = (system: string, poi: string): string =>
    `${system.toLowerCase()}:${poi.toLowerCase()}`;
  const currentKey = stationKey(currentSystem, currentPoi);

  const recentSet = new Set<string>();
  for (const key of state.recentlyVisitedStations || []) recentSet.add(key.toLowerCase());

  // We're leaving the current station because it had nothing to load — remember it
  // so we don't immediately ping-pong back to it on the next selection.
  if (currentSystem && currentPoi) {
    addRecentStation(state, currentSystem, currentPoi);
    saveTransportState(state);
  }

  // BFS over known systems from the current location, nearest first, capped at maxJumps.
  const blacklist = getEffectiveSystemBlacklist(bot);
  const knownSystems = mapStore.getAllSystems();

  const candidates = new Map<string, { hops: number; systemId: string }>();
  candidates.set(currentSystem.toLowerCase(), { hops: 0, systemId: currentSystem });
  let frontier = [currentSystem];
  for (let depth = 1; depth <= settings.maxJumps; depth++) {
    const nextFrontier: string[] = [];
    for (const sys of frontier) {
      const systemConns = knownSystems[sys]?.connections || [];
      for (const c of systemConns) {
        const cid = c.system_id.toLowerCase();
        if (!candidates.has(cid) && !blacklist.includes(c.system_id)) {
          candidates.set(cid, { hops: depth, systemId: c.system_id });
          nextFrontier.push(c.system_id);
        }
      }
    }
    frontier = nextFrontier;
    if (frontier.length === 0) break;
  }

  // ── Live-passenger-first selection ─────────────────────────────────
  // If enabled, use livePassengers.json to find stations that actually have
  // waiting passengers, rather than bouncing to the nearest empty station.
  if (settings.useLivePassengers) {
    const liveCandidates: Array<{ system: string; poi: string; poiName: string; count: number; hops: number }> = [];

    for (const info of Array.from(candidates.values())) {
      if (info.hops > settings.maxJumps) continue;
      if (settings.blockPirateStations && isPirateSystem(info.systemId)) continue;

      const sysData = knownSystems[info.systemId];
      if (!sysData) continue;

      for (const p of sysData.pois || []) {
        const hasBase = p.has_base || p.base_id !== null;
        if (!hasBase) continue;
        const poiId = p.id;
        if (!poiId) continue;
        const key = stationKey(info.systemId, poiId);
        if (key === currentKey) continue;
        if (recentSet.has(key)) continue;
        if (settings.blockPirateStations && isPirateStation(poiId)) continue;
        if (isBlockedStation(poiId)) continue;

        const count = livePassengers.getStationCount(info.systemId, poiId);
        const poiName = (p.name || poiId) as string;
        if (count > 0) {
          liveCandidates.push({
            system: info.systemId,
            poi: poiId,
            poiName,
            count,
            hops: info.hops,
          });
        } else {
          // Local roster is empty for this station — query the station
          // directly via list_station_passengers base_id=<poiId>. This finds
          // passengers at stations another client's market routine has scanned
          // but this bot hasn't visited yet, without relying on the
          // client-connect passenger-sync link.
          const lookup = await fetchStationPassengers(ctx, info.systemId, poiId, poiId);
          if (lookup && lookup.waiting.length > 0) {
            ctx.log("transport", `Remote station query: ${lookup.waiting.length} passengers at ${poiName} (${info.systemId}:${poiId})`);
            liveCandidates.push({
              system: info.systemId,
              poi: poiId,
              poiName: (p.name || poiId) as string,
              count: lookup.waiting.length,
              hops: info.hops,
            });
          }
        }
      }
    }

    if (liveCandidates.length > 0) {
      // Sort by passenger count (desc), then hops (asc) — same as selectPickupStation
      liveCandidates.sort((a, b) => b.count - a.count || a.hops - b.hops);
      const best = liveCandidates[0];
      ctx.log("transport", `Live passengers: moving to ${best.poiName} (${best.count} waiting, ${best.hops} hops)`);
      return { system: best.system, poi: best.poi, poiName: best.poiName };
    }

    ctx.log("transport", "No stations with live waiting passengers within maxJumps; falling back to nearest-station scan");
  }

  // ── Fallback: nearest station scan ─────────────────────────────────
  const sorted = Array.from(candidates.values()).sort((a, b) => a.hops - b.hops);
  let skippedDueToRecency = false;
  for (const info of sorted) {
    if (info.hops > settings.maxJumps) continue;
    if (avoidCurrentSystem && info.systemId.toLowerCase() === currentSystem.toLowerCase()) continue;
    if (settings.blockPirateStations && isPirateSystem(info.systemId)) continue;

    const sysData = knownSystems[info.systemId];
    if (!sysData) continue;

    for (const p of sysData.pois || []) {
      const hasBase = p.has_base || p.base_id !== null;
      if (!hasBase) continue;
      const poiId = p.id;
      if (!poiId) continue;
      const key = stationKey(info.systemId, poiId);
      if (key === currentKey) continue;
      if (recentSet.has(key)) {
        skippedDueToRecency = true;
        continue;
      }
      if (settings.blockPirateStations && isPirateStation(poiId)) continue;
      if (isBlockedStation(poiId)) continue;

      const poiName = (p.name || poiId) as string;
      ctx.log("transport", `Moving to nearest station: ${poiName} (${info.hops} hops)`);
      return { system: info.systemId, poi: poiId, poiName };
    }
  }

  // Every reachable station was recently visited — clear the short-term memory
  // and allow revisiting so the tour can continue instead of stalling. Keep the
  // current station blocked to prevent immediate ping-pong between two stations.
  // When avoidCurrentSystem is set we keep skipping the current system on retry.
  if (skippedDueToRecency) {
    ctx.log("transport", "All reachable stations recently visited, clearing recent history and retrying");
    state.recentlyVisitedStations = [currentKey];
    saveTransportState(state);
    return selectNextPickupStation(ctx, state, settings, true);
  }

  ctx.log("transport", "No reachable non-blacklisted station found within maxJumps");
  return null;
}

function addRecentStation(state: TransportState, system: string, poi: string): void {
  const key = `${system.toLowerCase()}:${poi.toLowerCase()}`;
  const recent = state.recentlyVisitedStations || [];
  if (recent.includes(key)) return;
  recent.push(key);
  const RECENT_STATION_LIMIT = 12;
  if (recent.length > RECENT_STATION_LIMIT) recent.splice(0, recent.length - RECENT_STATION_LIMIT);
  state.recentlyVisitedStations = recent;
}

// ── Route planning ───────────────────────────────────────────

async function hopsBetween(a: string, b: string, bot: Bot): Promise<number> {
  if (a.toLowerCase() === b.toLowerCase()) return 0;
  const route = mapStore.findRoute(a, b, getEffectiveSystemBlacklist(bot));
  if (route) return route.length - 1;
  
  const routeResp = await bot.exec("find_route", { target_system: b });
  if (!routeResp.error && routeResp.result) {
    const result = routeResp.result as Record<string, unknown>;
    // Check for valid route in multiple formats
    if (result.found || result.target_system) {
      const jumps = (result.total_jumps as number) || (result.route && (result.route as Array<{system_id: string}>).length - 1) || 1;
      return Math.max(0, typeof jumps === 'number' ? jumps : 1);
    }
    // Also check if route array exists (server may not set 'found' but still return valid route)
    const serverRoute = result.route as Array<{ system_id: string }> | undefined;
    if (serverRoute && serverRoute.length > 0) {
      const jumps = serverRoute.length - 1;
      return Math.max(0, jumps);
    }
  } else if (routeResp.error) {
    // Error already handled
  }
  console.log(`hopsBetween: no route found from ${a} to ${b}`);
  return 9999;
}

async function planTourRoute(
  currentSystem: string,
  destinations: Array<{ system: string; poi: string; poiName: string; origDest?: string }>,
  maxJumps: number,
  bot: Bot,
): Promise<Array<{ system: string; poi: string; poiName: string; origDest?: string }>> {
  const validDests = destinations.filter(d => d.system);
  if (validDests.length === 0) {
    console.log(`planTourRoute: no valid destinations (total=${destinations.length})`);
    return [];
  }
  if (!currentSystem) {
    console.log(`planTourRoute: no current system, returning ${validDests.length} destinations`);
    return validDests;
  }
  if (validDests.length === 1) return validDests;

  const remaining = [...validDests];
  const planned: typeof destinations = [];
  let cur = currentSystem;
  let totalJumps = 0;

  while (remaining.length > 0) {
    let bestIndex = -1;
    let bestHops = maxJumps + 1;
    for (let i = 0; i < remaining.length; i++) {
      const hops = await hopsBetween(cur, remaining[i].system, bot);
      if (hops <= maxJumps && hops < bestHops) {
        bestHops = hops;
        bestIndex = i;
      }
    }

    if (bestIndex === -1) {
      console.log(`planTourRoute: no reachable destination from ${cur}, remaining=${remaining.length}`);
      // Fallback: return all remaining destinations anyway
      console.log(`planTourRoute: fallback - returning all ${remaining.length} remaining destinations`);
      return [...planned, ...remaining];
    }

    const next = remaining.splice(bestIndex, 1)[0]!;
    if (totalJumps + bestHops > maxJumps) {
      break;
    }
    totalJumps += bestHops;
    planned.push(next);
    cur = next.system;
  }
  return planned;
}

function makeNewState(bot: Bot, shipId: string, shipName: string, customName: string | undefined, tier: number | null, berths: { economy: number; business: number; first: number }): TransportState {
  return {
    botUsername: bot.username,
    status: "idle",
    shipId,
    shipName,
    customName,
    tier,
    berths,
    berths_used: { economy: 0, business: 0, first: 0 },
    onboardPassengers: [],
    pickupStation: null,
    pickupSystem: null,
    route: [],
    currentRouteIndex: 0,
    revenue: 0,
    totalFaresEarned: 0,
    currentDestination: null,
    lastUpdated: new Date().toISOString(),
    routeRebuildAttempts: 0,
    roundsWithoutPassengers: 0,
    awayPickupAttempts: 0,
    needsTravel: false,
    recentlyVisitedStations: [],
    isolatedStepIndex: 0,
    isolatedPhase: "transit",
  };
}

// ── Lounge delivery helper (achievement primary source) ────────────────────
//
// Picks up expired Transit Lounge passengers and fills all available berths,
// respecting class hierarchy: lower class may ride UP (economy→business→first),
// but higher class cannot ride down (first→first only, business→business/first).
// Returns true when it took action so the caller can `continue` the loop.
// When `botUsername` is null (lounge_transport mode) all expired lounge
// passengers are delivered. When `botUsername` is set (achievement mode) only
// passengers this bot has not yet delivered are considered.
async function tryDeliverExpiredLoungePassenger(
  ctx: RoutineContext,
  bot: Bot,
  state: TransportState,
  settings: CivilianTransportSettings,
  botUsername: string | null,
): Promise<boolean> {
  // If we're at the home station POI but the docked flag is stale, refresh and
  // re-dock so lounge pickup isn't skipped after a home return.
  if (settings.homeStation && bot.poi && bot.poi.toLowerCase() === settings.homeStation.toLowerCase()) {
    try { await bot.refreshStatus(true); } catch { /* ignore */ }
    if (!bot.docked) {
      try {
        const dr = await bot.exec("dock");
        if (!dr.error || (dr.error?.message || "").toLowerCase().includes("already")) {
          bot.docked = true;
        }
      } catch { /* ignore */ }
    }
  }

  // When docked at home in achievement mode, sync lounge store from the station
  // API so we can see transit_lounge passengers before checking candidates.
  if (botUsername !== null && bot.docked && bot.poi && bot.system && settings.homeStation && bot.poi.toLowerCase() === settings.homeStation.toLowerCase()) {
    await fetchStationPassengers(ctx, bot.system, bot.poi);
  }

  // Refresh berth availability from the ship so stale full berths don't block
  // lounge pickup after a prior delivery run.
  if (bot.docked) {
    const lr = await bot.exec("list_passengers");
    if (!lr.error && lr.result) {
      const parsed = parseListPassengers(lr.result);
      if (parsed) {
        const hasBerths = (parsed.berths.economy + parsed.berths.business + parsed.berths.first) > 0;
        if (hasBerths) state.berths = parsed.berths;
        state.berths_used = parsed.berths_used;
      }
    }
  }

  const expiredLoungePassengers = passengersLounge.checkExpiredPassengers();

  let candidates: LoungePassenger[];
  if (botUsername === null) {
    // lounge_transport mode: deliver expired AND ready-for-delivery passengers
    const readyLoungePassengers = passengersLounge.getReadyForDeliveryPassengers();
    const allExpired = [...expiredLoungePassengers];
    for (const p of readyLoungePassengers) {
      if (!allExpired.some((e) => e.citizenId === p.citizenId)) allExpired.push(p);
    }
    candidates = allExpired;
  } else {
    // achievement mode: pick up ALL lounge passengers not yet transported by
    // this bot. The Transit Lounge at home base is the primary source of
    // civilians for achievement mode. Includes passengers that are still
    // "waiting", passengers already marked "ready_for_delivery" (expired in a
    // prior cycle but never picked up), and newly expired passengers.
    const waitingLoungePassengers = passengersLounge.getWaitingPassengers();
    const readyLoungePassengers = passengersLounge.getReadyForDeliveryPassengers();
    const allCandidates = [...expiredLoungePassengers];
    for (const p of waitingLoungePassengers) {
      if (!allCandidates.some(existing => existing.citizenId === p.citizenId)) {
        allCandidates.push(p);
      }
    }
    for (const p of readyLoungePassengers) {
      if (!allCandidates.some(existing => existing.citizenId === p.citizenId)) {
        allCandidates.push(p);
      }
    }
    candidates = allCandidates.filter((p) => settings.allowRepeatPassengers || !civilianStore.hasBeenTransportedByBot(p.citizenId, botUsername));
    ctx.log("transport", `Lounge check: expired=${expiredLoungePassengers.length} waiting=${waitingLoungePassengers.length} ready=${readyLoungePassengers.length} candidates=${candidates.length}`);
  }

  // Never load lounge passengers whose destination is blacklisted: they can
  // never be delivered, so loading them just burns berths (and reputation when
  // their timer expires). The lounge itself is the pickup point here, so the
  // station waiting-list "park in lounge" exception does not apply.
  const candidatesBeforeBlock = candidates.length;
  candidates = candidates.filter((p) => !isBlockedStation(p.destination, p.destinationName));
  if (candidates.length !== candidatesBeforeBlock) {
    ctx.log("transport", `Lounge check: skipping ${candidatesBeforeBlock - candidates.length} passenger(s) bound for blacklisted stations`);
  }

  // Lounge passengers live at the faction home base Transit Lounge. Only
  // attempt to load them when docked there; loading from the wrong station
  // fails or loads passengers that were never actually present.
  if (candidates.length > 0 && settings.homeStation &&
      (!bot.docked || !bot.poi || bot.poi.toLowerCase() !== settings.homeStation.toLowerCase())) {
    ctx.log("transport", `Lounge check: not docked at home base ${settings.homeStation} - skipping lounge pickup`);
    return false;
  }

  // Passengers whose destination is the current station are already where
  // they want to go; the API refuses to load them (invalid_destination:
  // "That is your current station."). Mark them delivered so they don't
  // block future cycles, then remove them from the candidate set.
  if (candidates.length > 0 && bot.docked && bot.poi) {
    const currentPoi = bot.poi.toLowerCase();
    for (const p of candidates) {
      if (p.destination.toLowerCase() === currentPoi) {
        passengersLounge.markDelivered(p.citizenId);
        ctx.log("transport", `Lounge: ${p.name} already at destination ${p.destinationName} - marking delivered`);
      }
    }
    candidates = candidates.filter((p) => p.destination.toLowerCase() !== currentPoi);
  }

  if (candidates.length === 0) {
    ctx.log("transport", `Lounge check: no candidates to load (expired=${expiredLoungePassengers.length} waiting=${passengersLounge.getWaitingPassengers().length} ready=${passengersLounge.getReadyForDeliveryPassengers().length})`);
    return false;
  }

  // Sort by class restrictiveness: first → business → economy (most restrictive first)
  const classOrder: Record<string, number> = { first: 0, business: 1, economy: 2 };
  const sorted = [...candidates].sort((a, b) => classOrder[a.accommodationClass] - classOrder[b.accommodationClass]);

  // Berth capacities (respect existing usage)
  let usedFirst = state.berths_used.first;
  let usedBusiness = state.berths_used.business;
  let usedEconomy = state.berths_used.economy;
  const maxFirst = state.berths.first;
  const maxBusiness = state.berths.business;
  const maxEconomy = state.berths.economy;

  const onboard: TransportPassenger[] = [];

  for (const p of sorted) {
    const cls = p.accommodationClass;
    let canLoad = false;

    if (cls === "first" && usedFirst < maxFirst) {
      usedFirst++;
      canLoad = true;
    } else if (cls === "business") {
      if (usedBusiness < maxBusiness) {
        usedBusiness++;
        canLoad = true;
      } else if (usedFirst < maxFirst) {
        usedFirst++;
        canLoad = true;
      }
    } else if (cls === "economy") {
      if (usedEconomy < maxEconomy) {
        usedEconomy++;
        canLoad = true;
      } else if (usedBusiness < maxBusiness) {
        usedBusiness++;
        canLoad = true;
      } else if (usedFirst < maxFirst) {
        usedFirst++;
        canLoad = true;
      }
    }

    if (!canLoad) continue;

    onboard.push({
      citizenId: p.citizenId,
      name: p.name,
      accommodationClass: cls,
      citizenship: p.citizenship,
      destination: p.destination,
      destinationName: p.destinationName,
      destinationSystem: p.destinationSystem,
      fare: p.fare,
      bio: p.bio,
      routeData: null,
      loadedAt: p.checkedInAt,
      status: "boarded",
      fromLounge: true,
    });
  }

  if (onboard.length === 0) return false;

  // Actually load lounge passengers onto the ship, grouped by destination.
  // `load_passenger` pulls from the Transit Lounge at the current station.
  const loungeByDest = new Map<string, TransportPassenger[]>();
  for (const p of onboard) {
    const arr = loungeByDest.get(p.destination) || [];
    arr.push(p);
    loungeByDest.set(p.destination, arr);
  }

  for (const [destId, passengers] of loungeByDest) {
    const loadResp = await bot.exec("load_passenger", { id: destId });
    if (loadResp.error) {
      ctx.log("error", `load_passenger from lounge failed for ${destId}: ${loadResp.error.message}`);
    } else {
      ctx.log("transport", `Loaded ${passengers.length} lounge passengers for ${destId}`);
    }
    await ctx.sleep(11000);
  }

  // Verify what actually loaded
  const verifyResp = await bot.exec("list_passengers");
  let actuallyAboard: TransportPassenger[] = [];
  if (!verifyResp.error && verifyResp.result) {
    const parsed = parseListPassengers(verifyResp.result);
    if (parsed) {
      const aboardIds = new Set(parsed.passengers.map(p => p.citizen_id || p.name));
      actuallyAboard = onboard.filter(p => aboardIds.has(p.citizenId));
      if (actuallyAboard.length === 0) {
        ctx.log("transport", "Lounge delivery: API confirmed 0 passengers aboard after load — aborting");
        return false;
      }
      // Update berths_used from actual API data
      state.berths_used = parsed.berths_used || { economy: 0, business: 0, first: 0 };
    }
  }

  if (actuallyAboard.length === 0) return false;

  // Build destination map and plan a route to all destinations
  const destMap = new Map<string, { system: string; poi: string; poiName: string; count: number }>();
  for (const p of actuallyAboard) {
    const existing = destMap.get(p.destination);
    if (existing) { existing.count++; continue; }
    const resolved = await resolveDestination(ctx, bot, p.destination, p.destinationName, p.destinationSystem);
    destMap.set(p.destination, {
      system: resolved?.system || "",
      poi: resolved?.poi || p.destination,
      poiName: resolved?.poiName || p.destinationName,
      count: 1,
    });
  }

  const routeDests = Array.from(destMap.values()).filter(d => d.system);
  const planned = await planTourRoute(bot.system || "", routeDests, settings.maxJumps, bot);

  state.onboardPassengers = actuallyAboard;
  state.route = planned;
  state.currentRouteIndex = 0;
  state.currentDestination = planned.length > 0 ? planned[0].poiName : null;
  state.status = "in_transit";
  state.routeRebuildAttempts = 0;
  state.roundsWithoutPassengers = 0;
  saveTransportState(state);

  ctx.log("transport", `Lounge delivery: loaded ${actuallyAboard.length} passengers from Transit Lounge (berths used: ${usedEconomy}e/${usedBusiness}b/${usedFirst}f)`);
  return true;
}

// ── Achievement-mode lounge candidate check ────────────────────────────────
// True when the Transit Lounge still holds passengers this bot has not yet
// transported. Used to decide whether an achievement-mode bot should head home
// instead of wandering to remote stations.
function hasUndeliveredLoungeCandidates(botUsername: string): boolean {
  if (!botUsername) return false;
  try {
    const settings = getCivilianTransportSettings(botUsername);
    const expired = passengersLounge.checkExpiredPassengers();
    const waiting = passengersLounge.getWaitingPassengers();
    const ready = passengersLounge.getReadyForDeliveryPassengers();
    const all: LoungePassenger[] = [...expired];
    for (const p of waiting) {
      if (!all.some((e) => e.citizenId === p.citizenId)) all.push(p);
    }
    for (const p of ready) {
      if (!all.some((e) => e.citizenId === p.citizenId)) all.push(p);
    }
    if (settings.allowRepeatPassengers) {
      return all.length > 0;
    }
    return all.some((p) => !civilianStore.hasBeenTransportedByBot(p.citizenId, botUsername));
  } catch {
    return false;
  }
}

// ── Main routine ─────────────────────────────────────────────

// ── Isolated Transport (fixed-route) engine ─────────────────────────────────
//
// Isolated transport is a 100% separate code path. It NEVER runs the normal
// passenger-scanning / lounge-delivery / achievement logic. It simply walks the
// ordered `isolatedRoute` array:
//
//   for each step:
//     1. normal-jump to step.system (auto-routed via find_route)
//     2. if step.degree != null: Pathfinder jump at that absolute bearing FROM
//        step.system, then wait for the drift to land in a new system
//     3. if step.station: travel to that POI, dock when step.dock
//     4. if step.pickup: load passengers (optionally waiting for them first)
//     5. advance to the next step
//
// When the last step is reached and we are docked at the home station, all
// aboard passengers are checked into the faction Transit Lounge and the route
// restarts from step 0. The route is assumed to be a complete round trip
// (out AND back) as configured in the web UI.

/** Returns true when the ship has at least one free passenger berth. */
function hasFreeBerth(berthsUsed: { economy: number; business: number; first: number }, berths: { economy: number; business: number; first: number }): boolean {
  return (berthsUsed.economy < berths.economy) || (berthsUsed.business < berths.business) || (berthsUsed.first < berths.first);
}

/** Refresh berth capacity + usage from the ship. Returns true on success. */
async function refreshBerths(ctx: RoutineContext, state: TransportState): Promise<boolean> {
  const { bot } = ctx;
  const resp = await bot.exec("list_passengers");
  if (resp.error || !resp.result) return false;
  const parsed = parseListPassengers(resp.result);
  if (!parsed) return false;
  if (parsed.berths.economy + parsed.berths.business + parsed.berths.first > 0) {
    state.berths = parsed.berths;
  }
  state.berths_used = parsed.berths_used;
  return true;
}

/** Verify how many passengers are actually aboard and refresh local state. */
async function verifyAboard(
  ctx: RoutineContext,
  state: TransportState,
): Promise<{ count: number; full: boolean }> {
  const { bot } = ctx;
  const resp = await bot.exec("list_passengers");
  if (resp.error || !resp.result) {
    return { count: state.onboardPassengers.length, full: false };
  }
  const parsed = parseListPassengers(resp.result);
  if (!parsed) {
    return { count: state.onboardPassengers.length, full: false };
  }
  if (parsed.berths.economy + parsed.berths.business + parsed.berths.first > 0) {
    state.berths = parsed.berths;
  }
  state.berths_used = parsed.berths_used;
  state.onboardPassengers = parsed.passengers.map(p => ({
    citizenId: p.citizen_id || p.name,
    name: p.name,
    accommodationClass: (p.class || "economy").toLowerCase() as "economy" | "business" | "first",
    citizenship: p.citizenship || "",
    destination: p.destination,
    destinationName: p.destination_name,
    destinationSystem: (p as any).destinationSystem || p.destination_system,
    fare: p.fare || 0,
    bio: p.bio || "",
    routeData: p.route_data || null,
    loadedAt: new Date().toISOString(),
    status: "boarded",
    ticksRemaining: p.ticks_remaining,
  }));
  return {
    count: state.onboardPassengers.length,
    full: !hasFreeBerth(state.berths_used, state.berths),
  };
}

/**
 * Load waiting passengers at the current docked station, grouped by
 * destination, stopping as soon as the ship's berths are full. Returns the
 * number of passengers actually aboard after the attempt.
 */
async function isolatedLoadWaitingPassengers(
  ctx: RoutineContext,
  state: TransportState,
  settings: CivilianTransportSettings,
): Promise<number> {
  const { bot } = ctx;
  if (!bot.docked) return state.onboardPassengers.length;

  // Reconcile berth capacity/usage from the ship first.
  if (!await refreshBerths(ctx, state)) {
    ctx.log("transport", "Isolated: could not read berths via list_passengers");
  }

  // Already full? Nothing to load.
  if (!hasFreeBerth(state.berths_used, state.berths)) {
    ctx.log("transport", "Isolated: berths already full — skipping passenger load");
    return state.onboardPassengers.length;
  }

  const stationResp = await bot.exec("list_station_passengers");
  let waiting: StationPassenger[] = [];
  if (!stationResp.error && stationResp.result) {
    const parsed = parseStationPassengers(stationResp.result);
    if (parsed) waiting = parsed.waiting;
  }

  if (waiting.length === 0) {
    // No new passengers, but we may already be carrying some.
    return state.onboardPassengers.length;
  }

  // Group waiting passengers by destination (load_passenger loads by dest id).
  const byDest = new Map<string, StationPassenger[]>();
  for (const p of waiting) {
    const cls = p.class.toLowerCase();
    if (cls === "first" && !settings.allowFirstClass) continue;
    if (cls === "business" && !settings.allowBusinessClass) continue;
    if (cls === "economy" && !settings.allowEconomyClass) continue;
    if (isBlockedStation(p.destination, p.destination_name)) {
      ctx.log("transport", `Isolated: skipping passenger to blacklisted station: ${p.name} -> ${p.destination_name}`);
      continue;
    }
    if (p.destination_access_denied === true) {
      ctx.log("transport", `Isolated: skipping passenger with denied destination access: ${p.name} -> ${p.destination_name} (${p.destination})`);
      continue;
    }
    const arr = byDest.get(p.destination) || [];
    arr.push(p);
    byDest.set(p.destination, arr);
  }

  let loadedAny = false;
  for (const [destId, ps] of byDest) {
    // Stop loading once berths are full.
    if (!hasFreeBerth(state.berths_used, state.berths)) {
      ctx.log("transport", "Isolated: berths full — no more passengers to load");
      break;
    }
    const loadResp = await bot.exec("load_passenger", { id: destId });
    if (loadResp.error) {
      ctx.log("error", `Isolated: load_passenger failed for ${destId}: ${loadResp.error.message}`);
    } else {
      loadedAny = true;
      ctx.log("transport", `Isolated: loaded passengers for ${ps[0]?.destination_name || destId} (${ps.length} waiting)`);
    }
    // Rate-limit between destination loads.
    await ctx.sleep(11000);
    if (!await refreshBerths(ctx, state)) break;
    if (!hasFreeBerth(state.berths_used, state.berths)) {
      ctx.log("transport", "Isolated: ship is now full — stopping passenger load");
      break;
    }
  }

  const { count } = await verifyAboard(ctx, state);
  if (!loadedAny && count === 0) {
    ctx.log("transport", "Isolated: no passengers were loaded at this station");
  }
  return count;
}

/**
 * Wait (poll) until at least one passenger is aboard at the current docked
 * station, loading them as soon as they appear. Returns as soon as the ship
 * holds at least one passenger (either already aboard or freshly loaded), or
 * when the bot is stopped.
 */
async function isolatedWaitForAndLoadPassengers(
  ctx: RoutineContext,
  state: TransportState,
  settings: CivilianTransportSettings,
): Promise<number> {
  const { bot } = ctx;
  const POLL_INTERVAL_MS = 30000;
  ctx.log("transport", "Isolated: waiting for passengers to appear at this station...");

  while (bot.state === "running") {
    const aboard = await isolatedLoadWaitingPassengers(ctx, state, settings);
    if (aboard > 0) {
      ctx.log("transport", `Isolated: ${aboard} passenger(s) aboard`);
      return aboard;
    }
    ctx.log("transport", "Isolated: still no passengers — polling again shortly");
    await ctx.sleep(POLL_INTERVAL_MS);
  }

  return 0;
}

/**
 * Reconcile the persisted route index with the bot's actual location.
 *
 * A mid-route restart can leave `isolatedStepIndex` pointing at a step whose
 * system we have already left (e.g. the bot restarted at mile_mark while the
 * saved index still pointed at the tiaki jump origin). Trying to navigate back
 * to that origin can be impossible (there is no direct route), so instead we
 * resume at the step that matches where we actually are.
 *
 * Strategy: keep the current step if its system matches; otherwise search
 * forward for the next step whose system matches, then backward.
 */
function resyncIsolatedStepIndex(
  route: IsolatedRouteStep[],
  currentSystem: string,
  currentIndex: number,
): number {
  if (!currentSystem || route.length === 0) return currentIndex;
  const cur = currentSystem.toLowerCase();
  const stepSystem = (s: IsolatedRouteStep | undefined): string =>
    (s?.system || "").toLowerCase();

  if (stepSystem(route[currentIndex]) === cur) return currentIndex;

  for (let i = currentIndex + 1; i < route.length; i++) {
    if (stepSystem(route[i]) === cur) return i;
  }
  for (let i = currentIndex - 1; i >= 0; i--) {
    if (stepSystem(route[i]) === cur) return i;
  }
  return currentIndex;
}

/**
 * Execute a single isolated-route step. Returns:
 *   "advance"  — step complete, move to the next one
 *   "stopped"  — bot was stopped mid-step
 */
async function executeIsolatedStep(
  ctx: RoutineContext,
  state: TransportState,
  settings: CivilianTransportSettings,
  step: IsolatedRouteStep,
  stepIndex: number,
): Promise<"advance" | "stopped"> {
  const { bot } = ctx;
  const label = `step ${stepIndex + 1}`;
  // Defensive: the station may be stored as "system|poiId" — travel needs POI.
  const stationPoi = normalizeStationRef(step.station);

  // ── 1. Normal-jump to step.system (auto-routed) ────────────────────────
  if (step.system) {
    await bot.refreshLocation();
    await bot.refreshStatus();
    const sysNow = (bot.system || "").toLowerCase();
    const sysTarget = step.system.toLowerCase();
    if (sysNow !== sysTarget) {
      ctx.log("transport", `Isolated ${label}: navigating to ${step.system}`);
      const ok = await navigateToSystem(ctx, step.system, {
        fuelThresholdPct: settings.refuelThreshold,
        hullThresholdPct: settings.repairThreshold,
        skipBlacklist: true,
      });
      if (!ok) {
        ctx.log("error", `Isolated ${label}: failed to navigate to ${step.system}`);
        return "stopped";
      }
      await bot.refreshLocation();
      await bot.refreshStatus();
      if ((bot.system || "").toLowerCase() !== sysTarget) {
        ctx.log("error", `Isolated ${label}: still not at ${step.system} (at ${bot.system}) — aborting`);
        return "stopped";
      }
    }
  }

  // ── 2. Optional Pathfinder jump at the configured bearing ──────────────
  if (step.degree !== null && step.degree !== undefined) {
    ctx.log("transport", `Isolated ${label}: pathfinder jump at bearing ${step.degree}° from ${bot.system}`);
    const originSys = mapStore.getSystem(bot.system || "");
    const originPos = originSys?.position ? { x: originSys.position.x, y: originSys.position.y } : null;
    const jump = await executePathfinderJumpToBearing(ctx, step.degree, originPos, { waitForCompletion: true });
    if (!jump.success) {
      ctx.log("error", `Isolated ${label}: pathfinder jump at ${step.degree}° failed`);
      return "stopped";
    }
    await bot.refreshLocation();
    await bot.refreshStatus();
    ctx.log("transport", `Isolated ${label}: landed in ${bot.system} after pathfinder jump`);
  }

  // ── 3. Travel to step.station (if set) and dock if requested ───────────
  // When step.station is empty but the step wants to dock and/or pick up
  // passengers, we still need to be docked somewhere in the current system —
  // ensureDocked() finds a suitable station in the current system.
  if (stationPoi && (bot.poi || "") !== stationPoi) {
    ctx.log("transport", `Isolated ${label}: traveling to station ${stationPoi}`);
    const tr = await bot.exec("travel", { target_poi: stationPoi });
    if (tr.error) {
      const errMsg = tr.error.message || "";
      // If the station is actually in another system, jump there first.
      const m = errMsg.match(/in the [^()]* system \(([^)]+)\)/i);
      const targetSys = m ? m[1].trim() : null;
      const curM = errMsg.match(/you are in ([^.]+)\./i);
      if (curM) invalidateCachedPosition(bot, curM[1].trim());
      if (targetSys && (!bot.system || bot.system.toLowerCase() !== targetSys.toLowerCase())) {
        ctx.log("transport", `Isolated ${label}: station is in ${targetSys}, navigating there first`);
        const ok = await navigateToSystem(ctx, targetSys, {
          fuelThresholdPct: settings.refuelThreshold,
          hullThresholdPct: settings.repairThreshold,
          skipBlacklist: true,
        });
        if (!ok) {
          ctx.log("error", `Isolated ${label}: failed to navigate to ${targetSys}`);
          return "stopped";
        }
        invalidateCachedPosition(bot, targetSys);
        await bot.refreshStatus(true);
        // Retry the travel on the next loop iteration.
        return "advance";
      }
      ctx.log("error", `Isolated ${label}: travel to ${stationPoi} failed: ${errMsg}`);
      return "stopped";
    }
    await bot.refreshStatus();
  }

  // Dock when requested, or when we need to pick up passengers (pickup requires
  // being docked). With no explicit station, ensureDocked() picks one in the
  // current system; with an explicit station we honor it.
  const needsDock = (step.dock || step.pickup) && !bot.docked;
  if (needsDock) {
    if (stationPoi) {
      ctx.log("transport", `Isolated ${label}: docking at ${stationPoi}`);
      const dockResp = await bot.exec("dock");
      if (dockResp.error) {
        const msg = dockResp.error.message || "";
        if (msg.toLowerCase().includes("already")) {
          bot.docked = true;
        } else if (/access denied/i.test(msg)) {
          ctx.log("error", `Isolated ${label}: dock denied at ${stationPoi} — marking restricted`);
          markStationDenied(stationPoi);
          return "advance";
        } else {
          // Fall back to ensureDocked so we can still pick up passengers.
          ctx.log("warn", `Isolated ${label}: dock at ${stationPoi} failed (${msg}) — trying another station in system`);
          const ok = await ensureDocked(ctx);
          if (!ok) {
            ctx.log("error", `Isolated ${label}: could not dock at any station in ${bot.system}`);
            return "stopped";
          }
        }
      }
      await bot.refreshStatus();
      if (!bot.docked) {
        ctx.log("transport", `Isolated ${label}: dock issued but not yet docked — waiting`);
        await ctx.sleep(5000);
        return "advance";
      }
    } else {
      // No explicit station: find and dock at a station in the current system.
      ctx.log("transport", `Isolated ${label}: docking at a station in ${bot.system}`);
      const ok = await ensureDocked(ctx);
      if (!ok) {
        ctx.log("error", `Isolated ${label}: could not dock at any station in ${bot.system}`);
        return "stopped";
      }
      await bot.refreshStatus();
    }
  }

  // ── 3b. Optional refuel at this stop ─────────────────────────────────
  // A step can force a refuel (e.g. at a friendly station that produces fuel,
  // or as a backup before a costly pathfinder leg). Requires being docked.
  if (step.refuel) {
    if (!bot.docked) {
      ctx.log("transport", `Isolated ${label}: refuel requested but not docked — docking first`);
      const docked = await ensureDocked(ctx);
      if (!docked) {
        ctx.log("warn", `Isolated ${label}: could not dock to refuel — skipping refuel`);
      } else {
        await bot.refreshStatus();
      }
    }
    if (bot.docked) {
      await bot.refreshShip();
      const beforePct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 0;
      ctx.log("transport", `Isolated ${label}: refueling (fuel at ${beforePct}%)`);
      await tryRefuel(ctx, { homeSystem: settings.homeSystem, skipApprovedCheck: true });
      await bot.refreshShip();
      const afterPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 0;
      ctx.log("transport", `Isolated ${label}: fuel after refuel: ${afterPct}%`);
    }
  }

  // ── 4. Pickup ────────────────────────────────────────────────────────
  if (step.pickup) {
    if (!bot.docked) {
      // Pickup requires docking; try once more to dock at a local station.
      ctx.log("transport", `Isolated ${label}: pickup requested but not docked — docking first`);
      const ok = await ensureDocked(ctx);
      if (!ok) {
        ctx.log("error", `Isolated ${label}: dock failed before pickup`);
        return "stopped";
      }
      await bot.refreshStatus();
    }

    if (step.waitForPassengers) {
      const aboard = await isolatedWaitForAndLoadPassengers(ctx, state, settings);
      if (bot.state !== "running") return "stopped";
      if (aboard === 0) {
        ctx.log("transport", `Isolated ${label}: waitForPassengers set but no passengers loaded before stop`);
        return "stopped";
      }
    } else {
      await isolatedLoadWaitingPassengers(ctx, state, settings);
    }
    saveTransportState(state);
  }

  return "advance";
}

/**
 * Run the full isolated-transport route as a loop. Walks settings.isolatedRoute
 * in order; after the final step (expected to be the home station) it unloads
 * all passengers into the faction Transit Lounge, then restarts from step 0.
 * This function never returns unless the bot is stopped.
 */
async function isolatedTransportLoop(
  ctx: RoutineContext,
  state: TransportState,
  settings: CivilianTransportSettings,
): Promise<void> {
  const { bot } = ctx;
  const route = settings.isolatedRoute;

  if (route.length === 0) {
    ctx.log("error", "Isolated transport mode: isolatedRoute is empty — nothing to do");
    return;
  }

  const homeStation = settings.homeStation;
  const homeSystem = systemForStation(homeStation) || settings.homeSystem;

  ctx.log("transport", `Isolated transport started: ${route.length} step(s). Home lounge: ${homeStation || "(unconfigured)"}`);

  // Validate we have a home lounge to unload into.
  if (!homeStation) {
    ctx.log("error", "Isolated transport mode requires homeStation to be configured (faction Transit Lounge)");
    return;
  }

  state.isolatedStepIndex = state.isolatedStepIndex ?? 0;
  state.isolatedPhase = state.isolatedPhase ?? "transit";

  // If we are starting (or resuming) docked at home, top up fuel cells and the
  // tank before heading out — pathfinder jumps are expensive and we never want
  // to begin a leg on a low tank.
  try {
    await bot.refreshStatus();
    await bot.refreshLocation();
  } catch { /* ignore */ }
  if (bot.docked && homeStation && (bot.poi || "").toLowerCase() === homeStation.toLowerCase()) {
    await collectFuelCells(ctx, settings);
    await bot.refreshShip();
    await tryRefuel(ctx, { homeSystem, skipApprovedCheck: true });
    await bot.refreshShip();
    const startFuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 0;
    ctx.log("transport", `Isolated: starting at home with fuel at ${startFuelPct}%`);
  }

  // Reconcile the restored step index with our real position. A restart between
  // systems can leave the saved index pointing at a step we have already passed.
  {
    await bot.refreshLocation();
    const before = state.isolatedStepIndex ?? 0;
    const after = resyncIsolatedStepIndex(route, bot.system || "", before);
    if (after !== before) {
      ctx.log("transport", `Isolated: resuming at step ${after + 1}/${route.length} (matched current system ${bot.system}); was step ${before + 1}`);
      state.isolatedStepIndex = after;
      saveTransportState(state);
    }
  }

  // Consecutive failures for the current step (used to recover instead of
  // retrying an unreachable step forever).
  let failedStepIdx = -1;
  let stepFailures = 0;

  while (bot.state === "running") {
    const stepIdx: number = state.isolatedStepIndex ?? 0;

    // ── Route complete → unload to lounge and restart ──────────────────
    if (stepIdx >= route.length) {
      // Ensure we are docked at the home station to hand off to the lounge.
      if (!homeSystem || (bot.system || "").toLowerCase() !== homeSystem.toLowerCase()) {
        ctx.log("transport", `Isolated: route complete but not at home system ${homeSystem} — navigating home`);
        const ok = await navigateToSystem(ctx, homeSystem, {
          fuelThresholdPct: settings.refuelThreshold,
          hullThresholdPct: settings.repairThreshold,
          skipBlacklist: true,
        });
        if (!ok) {
          ctx.log("error", `Isolated: failed to navigate home to ${homeSystem} — retrying`);
          await ctx.sleep(30000);
          continue;
        }
        await bot.refreshLocation();
        await bot.refreshStatus();
        continue;
      }

      if ((bot.poi || "") !== homeStation) {
        ctx.log("transport", `Isolated: traveling to home station ${homeStation} for lounge unload`);
        const tr = await bot.exec("travel", { target_poi: homeStation });
        if (tr.error) {
          ctx.log("error", `Isolated: travel to home station failed: ${tr.error.message}`);
          await ctx.sleep(30000);
          continue;
        }
        await bot.refreshStatus();
        continue;
      }

      if (!bot.docked) {
        ctx.log("transport", `Isolated: docking at home station ${homeStation}`);
        const dockResp = await bot.exec("dock");
        if (dockResp.error && !dockResp.error.message.toLowerCase().includes("already")) {
          ctx.log("error", `Isolated: dock at home failed: ${dockResp.error.message}`);
          await ctx.sleep(30000);
          continue;
        }
        bot.docked = true;
        await bot.refreshStatus();
        if (!bot.docked) {
          await ctx.sleep(5000);
          continue;
        }
      }

      // Unload all passengers into the faction Transit Lounge.
      const verifyResp = await bot.exec("list_passengers");
      const verified = verifyResp.error || !verifyResp.result ? null : parseListPassengers(verifyResp.result);
      if (!verified || verified.passengers.length === 0) {
        ctx.log("transport", "Isolated: no passengers aboard to check into the Transit Lounge — restarting route");
      } else {
        ctx.log("transport", `Isolated: unloading ${verified.passengers.length} passenger(s) into the Transit Lounge at ${homeStation}`);
        const unloadResp = await bot.exec("unload_passenger", { id: "all", target: "lounge" });
        if (unloadResp.error) {
          ctx.log("error", `Isolated: unload to lounge failed: ${unloadResp.error.message}`);
          await ctx.sleep(30000);
          continue;
        }

        // Track each checked-in passenger in the lounge store for onward delivery.
        for (const p of verified.passengers) {
          const loungeEntry = PassengersLoungeStore.createLoungePassenger({
            citizenId: p.citizen_id || p.name,
            name: p.name,
            accommodationClass: (p.class || "economy").toLowerCase() as "economy" | "business" | "first",
            citizenship: p.citizenship || "",
            destination: p.destination,
            destinationName: p.destination_name,
            destinationSystem: (p as any).destinationSystem || p.destination_system || "",
            fare: p.fare || 0,
            bio: p.bio || "",
            loadedAt: new Date().toISOString(),
          });
          passengersLounge.addOrUpdatePassenger(loungeEntry);
          civilianStore.addOrUpdate({
            citizenId: p.citizen_id || p.name,
            name: p.name,
            accommodationClass: (p.class || "economy").toLowerCase() as "economy" | "business" | "first",
            citizenship: p.citizenship || "",
            destination: p.destination,
            destinationName: p.destination_name,
            destinationSystem: (p as any).destinationSystem || p.destination_system,
            fare: p.fare || 0,
            bio: p.bio || "",
            loadedAt: new Date().toISOString(),
            status: "boarded",
          }, bot.username);
        }
        ctx.log("transport", `Isolated: successfully checked ${verified.passengers.length} passenger(s) into the Transit Lounge`);
      }

      // Reset for the next round.
      state.onboardPassengers = [];
      state.berths_used = { economy: 0, business: 0, first: 0 };
      state.isolatedStepIndex = 0;
      state.isolatedPhase = "transit";
      state.status = "isolated_transit";
      saveTransportState(state);

      // Collect fuel cells at home between rounds, then top the tank up before
      // departing. Pathfinder jumps burn ~5x a normal jump, so leaving home on a
      // near-empty tank risks getting stranded mid-route.
      await collectFuelCells(ctx, settings);
      await bot.refreshShip();
      await bot.refreshCargo();
      const homeFuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 0;
      ctx.log("transport", `Isolated: at home with fuel at ${homeFuelPct}% — refueling before departure`);
      await tryRefuel(ctx, { homeSystem, skipApprovedCheck: true });
      await bot.refreshShip();
      const afterFuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 0;
      ctx.log("transport", `Isolated: fuel after refuel: ${afterFuelPct}%`);

      ctx.log("transport", "Isolated: route complete — restarting from step 1");
      await ctx.sleep(5000);
      continue;
    }

    const step = route[stepIdx];
    ctx.log("transport", `Isolated: executing step ${stepIdx + 1}/${route.length} (system=${step.system || "—"}, degree=${step.degree ?? "—"}, station=${step.station || "—"}, dock=${step.dock}, refuel=${step.refuel === true}, pickup=${step.pickup === true})`);

    state.status = "isolated_transit";
    saveTransportState(state);

    const result = await executeIsolatedStep(ctx, state, settings, step, stepIdx);
    if (result === "stopped") {
      // Bot was stopped, or a hard error occurred. If the bot is still running
      // it was a recoverable error.
      if (bot.state !== "running") return;

      if (failedStepIdx !== stepIdx) {
        failedStepIdx = stepIdx;
        stepFailures = 0;
      }
      stepFailures++;

      if (stepFailures >= 3) {
        // Repeatedly failing to reach/execute this step. Try to resync to where
        // we actually are; if that fails, bail out to home and restart the route
        // rather than looping forever.
        await bot.refreshLocation();
        const resynced = resyncIsolatedStepIndex(route, bot.system || "", stepIdx);
        if (resynced !== stepIdx) {
          ctx.log("warn", `Isolated: step ${stepIdx + 1} unreachable — resuming at step ${resynced + 1} (current system ${bot.system})`);
          state.isolatedStepIndex = resynced;
          state.isolatedPhase = "transit";
          saveTransportState(state);
          stepFailures = 0;
          failedStepIdx = -1;
          await ctx.sleep(5000);
          continue;
        }
        ctx.log("error", `Isolated: step ${stepIdx + 1} failed ${stepFailures}x and cannot be resynced — returning home to restart the route`);
        state.isolatedStepIndex = route.length;
        state.isolatedPhase = "transit";
        saveTransportState(state);
        stepFailures = 0;
        failedStepIdx = -1;
        await ctx.sleep(5000);
        continue;
      }

      ctx.log("warn", `Isolated: step ${stepIdx + 1} did not complete cleanly (${stepFailures}/3) — retrying in 30s`);
      await ctx.sleep(30000);
      continue;
    }

    // Step succeeded — reset the failure tracker.
    stepFailures = 0;
    failedStepIdx = -1;

    // Advance to the next step.
    state.isolatedStepIndex = stepIdx + 1;
    state.isolatedPhase = "transit";
    saveTransportState(state);
    await ctx.sleep(2000);
  }
}

// ── Main routine ─────────────────────────────────────────────

export const civilianTransportRoutine: Routine = async function* (ctx: RoutineContext) {
  const { bot } = ctx;
  const settings = getCivilianTransportSettings(bot.username);
  let state = loadTransportState(bot.username);
  let idleStartTime = 0;
  const IDLE_RETURN_THRESHOLD_MS = 60 * 60 * 1000; // Return home after 1 hour of idle time

  // Get current ship info via get_ship (with retry on client restart).
  //
  // Ship state only becomes available/refreshes on the game's 10-second
  // tick, and get_ship is a per-tick-limited read: Bot's ReadGate caches it
  // for ~one tick, so retrying sooner than a tick just re-reads the same
  // cached (incomplete) result. Wait at least one full tick (+ a small
  // buffer for the cache TTL / tick boundary) between attempts — the old
  // 3s retry burned all 5 attempts inside ~1-2 ticks and gave up.
  const MAX_SHIP_ATTEMPTS = 5;
  const SHIP_RETRY_DELAY_MS = GAME_TICK_MS + 1000;
  if (!bot.shipId) {
    try { await bot.refreshShip(); } catch { /* fall through to the retry loop */ }
  }
  let currentShipInfo = bot.shipId ? await getCurrentShipInfo(ctx, bot.shipId) : null;
  let shipAttempts = 0;

  while ((!currentShipInfo || totalBerths(currentShipInfo.berths) === 0) && shipAttempts < MAX_SHIP_ATTEMPTS) {
    shipAttempts++;
    ctx.log("transport", `Ship info unavailable (attempt ${shipAttempts}/${MAX_SHIP_ATTEMPTS}), retrying in ${SHIP_RETRY_DELAY_MS}ms (waiting for the next game tick)...`);
    await ctx.sleep(SHIP_RETRY_DELAY_MS);
    if (bot.state !== "running") return;
    // bot.shipId may not be populated yet on a fresh start; re-read it each
    // attempt (and refresh if still missing) instead of using a stale
    // empty id captured before the loop.
    if (!bot.shipId) {
      try { await bot.refreshShip(); } catch { /* retry next tick */ }
    }
    currentShipInfo = bot.shipId ? await getCurrentShipInfo(ctx, bot.shipId) : null;
  }

  if (!currentShipInfo || totalBerths(currentShipInfo.berths) === 0) {
    ctx.log("error", "Current ship has no passenger berths or cannot be verified after retries. Routine cannot run.");
    return;
  }

  // ── Special handling for Midas yacht ───────────────────────────
  const isMidas = currentShipInfo.shipName.toLowerCase() === "midas" || 
                   currentShipInfo.customName?.toLowerCase() === "midas" ||
                   currentShipInfo.berths.first > 0 && 
                   currentShipInfo.berths.economy === 0 && 
                   currentShipInfo.berths.business === 0;
  if (isMidas) {
    ctx.log("transport", "★ MIDAS YACHT DETECTED ★");
    ctx.log("transport", "This is a unique, rare vessel - the Nebula billionaire's flagship.");
    ctx.log("transport", `Only ${currentShipInfo.berths.first} first-class berth(s) available.`);
    ctx.log("transport", "Unarmed luxury yacht built for status, not combat.");
    ctx.log("transport", "NOTE: Economy and business passengers ride up in first-class berths; first-class passengers require first-class berths.");
    ctx.log("transport", "RECOMMENDATION: Set allowFirstClass=true, allowBusinessClass=true, allowEconomyClass=true (economy/business ride up in first-class berths)");
  }
  
  // Initialize state if none or invalid
  if (!state || !isValidTransportState(state)) {
    ctx.log("transport", "State invalid or missing, creating new state");
    clearTransportState(bot.username);
    state = makeNewState(bot, currentShipInfo.shipId, currentShipInfo.shipName, currentShipInfo.customName, currentShipInfo.tier, currentShipInfo.berths);
    saveTransportState(state);
  } else if (state.status === "in_transit" && state.route.length === 0) {
    ctx.log("transport", "State is in_transit but route is empty, resetting to idle");
    state.status = "idle";
    state.route = [];
    state.currentRouteIndex = 0;
    state.currentDestination = null;
    saveTransportState(state);
  } else if (state.status === "idle" && state.onboardPassengers.length > 0) {
    const allStranded = state.onboardPassengers.every(p => p.status === "stranded");
    if (allStranded) {
      ctx.log("transport", "All passengers stranded, clearing state");
      state.onboardPassengers = [];
      state.route = [];
      state.currentRouteIndex = 0;
      state.currentDestination = null;
      saveTransportState(state);
    }
  }
  
  if (state) {
    ctx.log("transport", `Loaded state: status=${state.status}, route.length=${state.route.length}`);
    // Verify state against current ship
    state.shipId = currentShipInfo.shipId;
    state.shipName = currentShipInfo.shipName;
    state.customName = currentShipInfo.customName;
    state.tier = currentShipInfo.tier;
    state.berths = currentShipInfo.berths;
    saveTransportState(state);
  }

ctx.log("transport", `Civilian transport started. Ship: ${state.customName || state.shipName}. Status: ${state.status}`);
  if (settings.mode === "achievement") {
    ctx.log("transport", `★ ACHIEVEMENT MODE ★ Only picking up civilians ${bot.username} has not delivered yet, to transport every civilian once for this bot.`);
  }

  // Enable cloaking if configured and module is available
  if (settings.enableCloak) {
    await enableCloakingIfPossible(ctx);
  }

  // Collect fuel cells at home base on startup
  if (settings.homeStation && bot.docked && bot.poi && bot.poi.toLowerCase() === settings.homeStation.toLowerCase()) {
    ctx.log("transport", "At home station - collecting fuel cells");
    await collectFuelCells(ctx, settings);
    await bot.refreshShip();
    const fuelPct = bot.maxFuel > 0 ? (bot.fuel / bot.maxFuel) * 100 : 0;
    ctx.log("transport", `Fuel after collection: ${Math.round(fuelPct)}%`);
  }

if (state && state.status !== "idle" && settings.mode !== "isolated_transport") {
    const verifyResp = await bot.exec("list_passengers");
    if (verifyResp.error || !verifyResp.result) {
      state.status = "idle";
      state.onboardPassengers = [];
      state.route = [];
      state.currentRouteIndex = 0;
      state.currentDestination = null;
      state.berths_used = { economy: 0, business: 0, first: 0 };
      state.pickupStation = bot.docked && bot.poi ? bot.poi : settings.homeStation || null;
      state.pickupSystem = bot.docked && bot.poi ? bot.system : settings.homeSystem || null;
      saveTransportState(state);
    } else {
      const vParsed = parseListPassengers(verifyResp.result);
      const verifiedCount = vParsed ? vParsed.passengers.length : 0;
      if (verifiedCount === 0) {
        state.status = "idle";
        state.onboardPassengers = [];
        state.route = [];
        state.currentRouteIndex = 0;
        state.currentDestination = null;
        state.berths_used = { economy: 0, business: 0, first: 0 };
        state.pickupStation = bot.docked && bot.poi ? bot.poi : settings.homeStation || null;
        state.pickupSystem = bot.docked && bot.poi ? bot.system : settings.homeSystem || null;
        saveTransportState(state);
      } else {
        const destMap = new Map<string, { system: string; poi: string; poiName: string; count: number }>();
        for (const p of vParsed!.passengers) {
          const existing = destMap.get(p.destination);
          if (existing) {
            existing.count++;
            continue;
          }
          const resolved = await resolveDestination(ctx, bot, p.destination, p.destination_name, p.destination_system);
          destMap.set(p.destination, { system: resolved?.system || "", poi: resolved?.poi || p.destination, poiName: p.destination_name, count: 1 });
        }
        const routeDests = Array.from(destMap.values()).filter(d => d.system);
        const planned = await planTourRoute(bot.system || "", routeDests, 6, bot);
        state.onboardPassengers = vParsed!.passengers.map(p => ({
          citizenId: p.citizen_id || p.name,
          name: p.name,
          accommodationClass: (p.class || "economy").toLowerCase() as "economy" | "business" | "first",
          citizenship: p.citizenship,
          destination: p.destination,
          destinationName: p.destination_name,
          destinationSystem: (p as any).destinationSystem || p.destination_system,
          fare: p.fare,
          bio: p.bio,
          routeData: p.route_data || null,
          loadedAt: new Date().toISOString(),
          status: "boarded",
          ticksRemaining: p.ticks_remaining,
        }));
        // In lounge transport mode, passengers aboard must be returned to the
        // home base Transit Lounge — never delivered to their final destination.
        // This overrides the destination-based route rebuild below so a restart
        // mid-run cannot resume delivering passengers to their final stop.
        if (settings.mode === "lounge_transport") {
          const homeSys = systemForStation(settings.homeStation) || settings.homeSystem;
          ctx.log("transport", `Lounge transport mode: ${state.onboardPassengers.length} passenger(s) aboard after restart — returning to home base ${settings.homeStation || "unconfigured"} for Transit Lounge unload`);
          state.route = settings.homeStation && homeSys
            ? [{ system: homeSys, poi: settings.homeStation, poiName: settings.homeStation }]
            : [];
          state.currentRouteIndex = 0;
          state.currentDestination = settings.homeStation || null;
          state.status = "returning_to_lounge";
        } else {
          state.route = planned;
          state.currentRouteIndex = 0;
          state.currentDestination = planned.length > 0 ? planned[0].poiName : null;
          state.status = "in_transit";
        }
        const recoveredBerths = vParsed!.berths;
        const recoveredBerthsUsed = vParsed!.berths_used;
        const hasRecoveredBerths = (recoveredBerths.economy + recoveredBerths.business + recoveredBerths.first) > 0;
        if (hasRecoveredBerths) {
          state.berths = recoveredBerths;
          state.berths_used = recoveredBerthsUsed;
        }
        saveTransportState(state);
      }
    }
  } else if (state && state.status === "idle" && settings.mode !== "isolated_transport") {
    const verifyResp = await bot.exec("list_passengers");
    if (!verifyResp.error && verifyResp.result) {
      const vParsed = parseListPassengers(verifyResp.result);
      const verifiedCount = vParsed ? vParsed.passengers.length : 0;
      if (verifiedCount > 0) {
        const destMap = new Map<string, { system: string; poi: string; poiName: string; count: number }>();
        for (const p of vParsed!.passengers) {
          const existing = destMap.get(p.destination);
          if (existing) {
            existing.count++;
            continue;
          }
          const resolved = await resolveDestination(ctx, bot, p.destination, p.destination_name, p.destination_system);
          destMap.set(p.destination, { system: resolved?.system || "", poi: resolved?.poi || p.destination, poiName: p.destination_name, count: 1 });
        }
        const routeDests = Array.from(destMap.values()).filter(d => d.system);
        const planned = await planTourRoute(bot.system || "", routeDests, 6, bot);
        state.onboardPassengers = vParsed!.passengers.map(p => ({
          citizenId: p.citizen_id || p.name,
          name: p.name,
          accommodationClass: (p.class || "economy").toLowerCase() as "economy" | "business" | "first",
          citizenship: p.citizenship,
          destination: p.destination,
          destinationName: p.destination_name,
          destinationSystem: (p as any).destinationSystem || p.destination_system,
          fare: p.fare,
          bio: p.bio,
          routeData: p.route_data || null,
          loadedAt: new Date().toISOString(),
          status: "boarded",
          ticksRemaining: p.ticks_remaining,
        }));
        // In lounge transport mode, passengers aboard must be returned to the
        // home base Transit Lounge, never delivered to their final destination.
        if (settings.mode === "lounge_transport") {
          const homeSys = systemForStation(settings.homeStation) || settings.homeSystem;
          ctx.log("transport", `Lounge transport mode: ${state.onboardPassengers.length} passenger(s) aboard after restart — returning to home base ${settings.homeStation || "unconfigured"} for Transit Lounge unload`);
          state.route = settings.homeStation && homeSys
            ? [{ system: homeSys, poi: settings.homeStation, poiName: settings.homeStation }]
            : [];
          state.currentRouteIndex = 0;
          state.currentDestination = settings.homeStation || null;
          state.status = "returning_to_lounge";
        } else {
          state.route = planned;
          state.currentRouteIndex = 0;
          state.currentDestination = planned.length > 0 ? planned[0].poiName : null;
          state.status = "in_transit";
        }
        saveTransportState(state);
      }
    }
  }

  // Battle state tracking
  const battleState: BattleState = {
    inBattle: false,
    battleId: null,
    battleStartTick: null,
    lastHitTick: null,
    isFleeing: false,
    lastFleeTime: undefined,
  };

  while (bot.state === "running") {
    yield state.status;
    ctx.log("transport", `Loop: status=${span(state.status, "ansi-cyan")}, route=${state.route.length > 0 ? span(`${state.route.length} waypoints`, "ansi-green") : span("none", "ansi-red")}, onboard=${state.onboardPassengers.length}`);

    // ── Death recovery ──
    const alive = await detectAndRecoverFromDeath(ctx);
    if (!alive) { await ctx.sleep(30000); continue; }

    // ── Battle check ──
    if (battleState.inBattle) {
      const now = Date.now();
      if (!battleState.lastFleeTime || now - battleState.lastFleeTime > 10000) {
        ctx.log("combat", "Re-issuing flee stance during civilian transport...");
        const fleeResp = await bot.exec("battle", { action: "stance", stance: "flee" });
        if (fleeResp.error) {
          ctx.log("error", `Flee re-issue failed: ${fleeResp.error.message}`);
        } else {
          battleState.lastFleeTime = now;
        }
      }
      let battleCleared = !bot.isInBattle();
      if (!battleCleared) {
        const current = await getBattleStatus(ctx);
        battleCleared = !current || !current.is_participant;
      }
      if (battleCleared) {
        ctx.log("combat", "Battle cleared — resuming civilian transport");
        battleState.inBattle = false;
        battleState.battleId = null;
        battleState.isFleeing = false;
        battleState.lastFleeTime = undefined;
      } else {
        await ctx.sleep(2000);
        continue;
      }
    } else {
      if (await checkAndFleeFromBattle(ctx, "civilian_transport")) {
        battleState.inBattle = true;
        battleState.isFleeing = false;
        battleState.lastFleeTime = Date.now();
        await ctx.sleep(2000);
        continue;
      }
    }

    if (bot.isInBattle()) {
      const now = Date.now();
      if (!battleState.lastFleeTime || now - battleState.lastFleeTime > 10000) {
        ctx.log("combat", "PERIODIC CHECK: IN BATTLE during civilian transport!");
        battleState.inBattle = true;
        await bot.exec("battle", { action: "stance", stance: "flee" });
        battleState.lastFleeTime = now;
      }
    }

    // ── Isolated Transport mode (exclusive) ────────────────────────────────
    // This mode NEVER runs the normal passenger-scanning / lounge-delivery /
    // achievement logic. It walks the fixed isolatedRoute array (out and back)
    // and only ever unloads into the faction Transit Lounge at the home station.
    // The loop below does not return unless the bot is stopped.
    if (settings.mode === "isolated_transport") {
      await isolatedTransportLoop(ctx, state, settings);
      // If the isolated loop returned, the bot was stopped.
      return;
    }

    // Drop any aboard passengers whose destination was blacklisted (only
    // possible while docked). Runs every cycle so they're removed at the first
    // docked opportunity regardless of routine status.
    await dropBlacklistedAboardPassengers(ctx);

    // ── Fuel-cell logistics ─────────────────────────────────────
    // The routine NEVER pays market prices for fuel cells (a single purchase can
    // erase a whole tour's profit). Cells come from faction storage only, and
    // when the reserve runs low the bot returns HOME to restock rather than buy.
    // It is also forbidden from leaving the home base unless it is carrying more
    // than `minFuelCellsToDepart` cells. With no home configured this is a no-op
    // and behaviour falls back to the old (storage-only) collection.
    if (settings.homeSystem && settings.homeStation) {
      await bot.refreshCargo();
      await bot.refreshShip();
      const fuelCellCount = countFuelCells(ctx);
      const tankPct = bot.maxFuel > 0 ? (bot.fuel / bot.maxFuel) * 100 : 0;
      // Refuel the tank from cargo cells / station reserve when it runs low,
      // so we don't attempt travel with an empty tank.
      if (tankPct < settings.refuelThreshold) {
        if (bot.docked) {
          await tryRefuel(ctx, { homeSystem: settings.homeSystem, skipApprovedCheck: true });
          await bot.refreshShip();
        } else {
          await tryRefuel(ctx, { homeSystem: settings.homeSystem, skipApprovedCheck: true });
          await bot.refreshShip();
        }
      }
      const tankPctAfter = bot.maxFuel > 0 ? (bot.fuel / bot.maxFuel) * 100 : 0;
      if (isAtHomeBase(ctx, settings)) {
        if (fuelCellCount <= settings.minFuelCellsToDepart) {
          ctx.log("transport", `Home base: only ${fuelCellCount} fuel cells (need >${settings.minFuelCellsToDepart}) — topping up from faction storage before departing`);
          await collectFuelCells(ctx, settings);
          await bot.refreshCargo();
          const after = countFuelCells(ctx);
          if (after <= settings.minFuelCellsToDepart) {
            ctx.log("transport", `Home stockpile still insufficient (${after} cells) — waiting for it to refill before departing`);
            await ctx.sleep(30000);
            continue;
          }
        }
        if (tankPctAfter < settings.refuelThreshold && fuelCellCount === 0) {
          ctx.log("transport", `Home base: tank low (${Math.round(tankPctAfter)}%) and no cargo fuel cells — waiting for stockpile`);
          await ctx.sleep(30000);
          continue;
        }
      } else if (fuelCellCount <= settings.minFuelCellsToDepart && tankPctAfter < settings.refuelThreshold) {
        ctx.log("transport", `Low on fuel cells (${fuelCellCount} <= ${settings.minFuelCellsToDepart}) and tank low away from home — returning to base to restock`);
        await returnHomeForFuelCells(ctx, settings);
        await ctx.sleep(2000);
        continue;
      }
    }

    // ── Lounge transport guard ─────────────────────────────────────────
    // In lounge_transport mode, passengers picked up from remote stations
    // (fromLounge !== true) must be returned to the home base Transit Lounge,
    // never delivered to their final destination. This catches restarts that
    // reload a saved in_transit/traveling_to_ship route pointing at a
    // passenger's destination, and any other stray state. Passengers already
    // being delivered FROM the lounge (fromLounge === true) are left to the
    // normal delivery path.
    if (settings.mode === "lounge_transport" && state.status !== "returning_to_lounge") {
      const remoteAboard = state.onboardPassengers.filter(
        (p) => p.status === "boarded" && p.fromLounge !== true,
      );
      if (remoteAboard.length > 0) {
        const homeSys = systemForStation(settings.homeStation) || settings.homeSystem;
        ctx.log("transport", `Lounge transport mode: ${remoteAboard.length} passenger(s) aboard bound for remote destinations — returning to home base ${settings.homeStation || "unconfigured"} to unload into the Transit Lounge`);
        state.route = settings.homeStation && homeSys
          ? [{ system: homeSys, poi: settings.homeStation, poiName: settings.homeStation }]
          : [];
        state.currentRouteIndex = 0;
        state.currentDestination = settings.homeStation || null;
        state.status = "returning_to_lounge";
        state.routeRebuildAttempts = 0;
        saveTransportState(state);
        continue;
      }
    }

    // --- State machine ---
    if (state.status === "idle") {
      if (bot.shouldStopAfterCycle()) {
        bot.clearStopAfterCycle();
        bot.initiateStop();
        await ctx.sleep(5000);
        return;
      }

      // ── Achievement mode: primary source is the home Transit Lounge ──
      // Other CT bots park passengers here. Deliver any not-yet-transported
      // expired lounge passenger first; only fall back to remote station
      // pickup when the lounge has nothing new to deliver.
      if (settings.mode === "achievement") {
        const loungeActed = await tryDeliverExpiredLoungePassenger(ctx, bot, state, settings, bot.username);
        if (loungeActed) continue;
      }

      // Check idle timeout - return home if stuck idle for too long
      const isAwayFromHome = settings.homeSystem && bot.system && bot.system.toLowerCase() !== settings.homeSystem.toLowerCase();
      if (isAwayFromHome && !bot.docked) {
        if (idleStartTime === 0) {
          idleStartTime = Date.now();
        }
        const elapsedMs = Date.now() - idleStartTime;
        if (elapsedMs >= IDLE_RETURN_THRESHOLD_MS) {
          ctx.log("transport", `⏱️ Idle for ${Math.round(elapsedMs / 1000)}s away from home - returning home...`);
          state.status = "idle";
          state.route = [];
          state.currentRouteIndex = 0;
          state.currentDestination = null;
          state.pickupStation = settings.homeStation || null;
          state.pickupSystem = settings.homeSystem || null;
          state.roundsWithoutPassengers = 0;
          state.awayPickupAttempts = 0;
          saveTransportState(state);
          idleStartTime = 0;
          await ctx.sleep(5000);
          continue;
        }
      } else if (idleStartTime !== 0) {
        idleStartTime = 0;
      }

       // Achievement-mode: return home when lounge has undelivered passengers (handled below)


       const isAwayFromHomeIdle = settings.homeSystem && bot.system && bot.system.toLowerCase() !== settings.homeSystem.toLowerCase();
       const isAtHomeStation = !!settings.homeStation && !!bot.poi && bot.poi.toLowerCase() === settings.homeStation.toLowerCase();
       const forceHomeForLounge = settings.mode === "achievement" && !!hasUndeliveredLoungeCandidates(bot.username) && !isAtHomeStation;
       if (forceHomeForLounge) {
         ctx.log("transport", "Achievement mode: undelivered lounge passengers waiting — heading home instead of scanning");
       }

       // Need to find passengers and load up
      // If already docked at a station, check for passengers to loaf
       if (bot.docked && bot.poi && bot.system) {
         if (state.needsTravel || forceHomeForLounge) {
           if (forceHomeForLounge && !state.needsTravel) {
             state.pickupStation = settings.homeStation || null;
             state.pickupSystem = settings.homeSystem || null;
             state.needsTravel = true;
             state.roundsWithoutPassengers = 0;
             state.awayPickupAttempts = 0;
             saveTransportState(state);
           }
           // We already have a new pickup station set, proceed to travel
         } else {
          // Collect fuel cells at any station when idle
          await collectFuelCells(ctx, settings);
          const lookup = await fetchStationPassengers(ctx, bot.system, bot.poi);
          if (lookup && lookup.count > 0) {
            state.pickupStation = bot.poi;
            state.pickupSystem = bot.system;
            ctx.log("transport", `Found ${lookup.count} passengers at ${bot.poi}`);
          } else if (lookup === null) {
            // API error / no data — back off before retrying
            await ctx.sleep(60000);
            continue;
          } else {
            state.roundsWithoutPassengers = (state.roundsWithoutPassengers || 0) + 1;
            const isAwayFromHome = settings.homeSystem && bot.system && bot.system.toLowerCase() !== settings.homeSystem.toLowerCase();
            if (isAwayFromHome) {
              state.awayPickupAttempts = (state.awayPickupAttempts || 0) + 1;
            }
            ctx.log("transport", `No passengers at ${bot.poi}. Round ${state.roundsWithoutPassengers}/${settings.roundsBeforeMoving}`);
              if (state.roundsWithoutPassengers >= settings.roundsBeforeMoving) {
                ctx.log("transport", `Threshold reached (${settings.roundsBeforeMoving} rounds without passengers). Moving to next station.`);
                 if (isAwayFromHome && (state.awayPickupAttempts >= settings.maxAwayPickupAttempts || (settings.mode === "achievement" && hasUndeliveredLoungeCandidates(bot.username))) || (settings.mode === "achievement" && hasUndeliveredLoungeCandidates(bot.username) && !(bot.poi && settings.homeStation && bot.poi.toLowerCase() === settings.homeStation.toLowerCase()))) {
                  ctx.log("transport", `Max away pickup attempts (${settings.maxAwayPickupAttempts}) reached without passengers — returning home to check lounge`);
                  state.pickupStation = settings.homeStation || null;
                  state.pickupSystem = settings.homeSystem || null;
                  state.roundsWithoutPassengers = 0;
                  state.awayPickupAttempts = 0;
                } else {
                  const nextPickup = await selectNextPickupStation(ctx, state, settings);
                  if (!nextPickup) {
                    // No next pickup available - try to return home
                    if (settings.homeSystem) {
                      ctx.log("transport", `No next pickup found, returning home to ${settings.homeSystem}`);
                      state.pickupStation = settings.homeStation || null;
                      state.pickupSystem = settings.homeSystem || null;
                      state.roundsWithoutPassengers = 0;
                      state.awayPickupAttempts = 0;
                    } else {
                      await ctx.sleep(60000);
                      continue;
                    }
                  } else {
                    const isSameStation = nextPickup.poi.toLowerCase() === bot.poi.toLowerCase() && nextPickup.system.toLowerCase() === bot.system.toLowerCase();
                    if (isSameStation) {
                      ctx.log("transport", `Next pickup is same station, resetting counter and checking for different passengers`);
                      state.roundsWithoutPassengers = 0;
                      state.awayPickupAttempts = 0;
                      state.pickupStation = nextPickup.poi;
                      state.pickupSystem = nextPickup.system;
                      await ctx.sleep(5000);
                      continue;
                    }
                    state.roundsWithoutPassengers = 0;
                    state.awayPickupAttempts = 0;
                    state.pickupStation = nextPickup.poi;
                    state.pickupSystem = nextPickup.system;
                    state.needsTravel = true;
                  }
                }
              } else {
                await ctx.sleep(60000);
                continue;
              }
            }
          }
       } else {
         if (forceHomeForLounge) {
           state.pickupStation = settings.homeStation || null;
           state.pickupSystem = settings.homeSystem || null;
           state.needsTravel = true;
           state.roundsWithoutPassengers = 0;
           state.awayPickupAttempts = 0;
           saveTransportState(state);
         } else {
           const pickup = await selectPickupStation(ctx, state.berths, settings.maxJumps, settings.blockPirateStations);
           if (!pickup) {
          // No passengers found anywhere - check if we should return home
          if (settings.homeSystem && bot.system && bot.system.toLowerCase() !== settings.homeSystem.toLowerCase()) {
            ctx.log("transport", `No passengers found, returning home from ${bot.system}`);
            state.pickupStation = settings.homeStation || null;
            state.pickupSystem = settings.homeSystem || null;
          } else {
            // No pickup found - dock at nearest station
            ctx.log("transport", "No passengers anywhere - docking at nearest station");
            const dockOk = await ensureDocked(ctx);
            if (!dockOk) {
              ctx.log("error", "Cannot find any station to dock - waiting 60s");
              await ctx.sleep(60000);
              continue;
            }
            // After docking, set current station as pickup and increment counter
            state.pickupStation = bot.poi || null;
            state.pickupSystem = bot.system || null;
            state.roundsWithoutPassengers = (state.roundsWithoutPassengers || 0) + 1;
            ctx.log("transport", `Docked at ${state.pickupStation}. Round ${state.roundsWithoutPassengers}/${settings.roundsBeforeMoving}`);
            saveTransportState(state);
            continue;
          }
        } else {
          state.pickupStation = pickup.poi;
          state.pickupSystem = pickup.system;
          state.needsTravel = true;
          }
          }
          }

       // Check if already at pickup station before any travel
      const poiMatch = String(bot.poi || "").toLowerCase() === String(state.pickupStation || "").toLowerCase();
      const sysMatch = String(bot.system || "").toLowerCase() === String(state.pickupSystem || "").toLowerCase();
      const alreadyAtPickup = bot.docked && poiMatch && sysMatch;
      
      if (!alreadyAtPickup || state.needsTravel) {
        state.needsTravel = false;
        // Travel to pickup station and dock
        if (!state.pickupStation || !state.pickupSystem) {
          state.status = "idle";
          saveTransportState(state);
          await ctx.sleep(30000);
          continue;
        }
        state.status = "traveling_to_ship";
        saveTransportState(state);
        // Refuel tank before traveling (from cargo cells / station reserve).
        // Without this the bot sits with fuel in cargo and 0 in tank, failing
        // every travel attempt with "Insufficient fuel for travel".
        await bot.refreshShip();
        const idleTankPct = bot.maxFuel > 0 ? (bot.fuel / bot.maxFuel) * 100 : 0;
        if (idleTankPct < settings.refuelThreshold) {
          if (bot.docked) {
            await tryRefuel(ctx, { homeSystem: settings.homeSystem, skipApprovedCheck: true });
          } else {
            await tryRefuel(ctx, { homeSystem: settings.homeSystem, skipApprovedCheck: true });
          }
          await bot.refreshShip();
        }
        const idleTankPctAfter = bot.maxFuel > 0 ? (bot.fuel / bot.maxFuel) * 100 : 0;
        if (idleTankPctAfter <= 0) {
          ctx.log("error", `No fuel in tank and could not refuel at ${bot.poi} — cannot travel`);
          state.status = "idle";
          saveTransportState(state);
          await ctx.sleep(30000);
          continue;
        }
         if (state.pickupSystem !== bot.system) {
           try { await bot.refreshStatus(true); } catch { /* ignore */ }
           await bot.refreshLocation();
           if (state.pickupSystem !== bot.system) {
             const ok = await navigateToSystem(ctx, state.pickupSystem, { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: settings.repairThreshold, skipBlacklist: true });
             if (!ok) {
               state.status = "idle";
               saveTransportState(state);
               await ctx.sleep(30000);
               continue;
             }
           }
         }
         if (bot.poi !== state.pickupStation) {
           const tr = await bot.exec("travel", { target_poi: state.pickupStation });
           if (tr.error) {
             const errMsg = tr.error.message || "";
             const m = errMsg.match(/in the [^()]* system \(([^)]+)\)/i);
             const targetSys = m ? m[1].trim() : null;
              const curM = errMsg.match(/you are in ([^.]+)\./i);
              if (curM) invalidateCachedPosition(bot, curM[1].trim());
              if (targetSys && (!bot.system || bot.system.toLowerCase() !== targetSys.toLowerCase())) {
                const ok = await navigateToSystem(ctx, targetSys, { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: settings.repairThreshold, skipBlacklist: true });
                if (ok) {
                  invalidateCachedPosition(bot, targetSys);
                  await bot.refreshStatus(true);
                  // retry handled next loop
                }
              }
             state.status = "idle";
             saveTransportState(state);
             await ctx.sleep(30000);
             continue;
           }
         }
        const dOk = await ensureDocked(ctx);
        if (!dOk) {
          state.status = "idle";
          saveTransportState(state);
          await ctx.sleep(30000);
          continue;
        }
        state.roundsWithoutPassengers = 0;
        await collectFuelCells(ctx, settings);
      } else {
        ctx.log("transport", `Ready at ${state.pickupStation}`);
        await collectFuelCells(ctx, settings);
      }
       state.status = "loading";
       saveTransportState(state);
       if (settings.mode === "achievement" && bot.docked && bot.poi && settings.homeStation && bot.poi.toLowerCase() === settings.homeStation.toLowerCase()) {
         const loungeActed = await tryDeliverExpiredLoungePassenger(ctx, bot, state, settings, bot.username);
         if (loungeActed) continue;
       }
       if (bot.state !== "running") {
        await ctx.sleep(10000);
        continue;
      }

// Count berth availability BEFORE issuing any load commands
      const preListResp = await bot.exec("list_passengers");
      let preListParsed: ListPassengersResponse | null = null;
      if (!preListResp.error && preListResp.result) {
        preListParsed = parseListPassengers(preListResp.result);
      }
      state.berths = preListParsed && (preListParsed.berths.economy + preListParsed.berths.business + preListParsed.berths.first) > 0
        ? preListParsed.berths
        : state.berths;
      state.berths_used = preListParsed
        ? preListParsed.berths_used
        : { economy: 0, business: 0, first: 0 };
      const freeEconomy = state.berths.economy - state.berths_used.economy;
      const freeBusiness = state.berths.business - state.berths_used.business;
      const freeFirst = state.berths.first - state.berths_used.first;
      if (state.berths.economy + state.berths.business + state.berths.first === 0) {
        state.status = "idle";
        saveTransportState(state);
        await ctx.sleep(10000);
        continue;
      }

      // Determine destination groups
      const stationResp = await bot.exec("list_station_passengers");
      let waiting: StationPassenger[] = [];
      if (!stationResp.error && stationResp.result) {
        const parsed = parseStationPassengers(stationResp.result);
        if (parsed) waiting = parsed.waiting;
      }

      for (const p of waiting) {
        civilianStore.registerSeen({
          citizenId: p.citizen_id,
          name: p.name,
          accommodationClass: p.class.toLowerCase() as "economy" | "business" | "first",
          destination: p.destination,
          destinationName: p.destination_name,
          destinationSystem: (p as any).destinationSystem || p.destination_system,
          fare: 0,
          bio: p.bio || "",
        });
      }

      // Group passengers by destination
      const byDest = new Map<string, StationPassenger[]>();
      const midasFilterLog = isMidas;
      const skipped: Array<{ name: string; reason: string }> = [];
      for (const p of waiting) {
        const cls = p.class.toLowerCase();
        // Achievement mode: only pick up civilians no bot has successfully
        // delivered yet, so we make progress toward transporting every single
        // civilian. Anyone already transported by this bot is skipped here.
         if (settings.mode === "achievement" && !settings.allowRepeatPassengers && civilianStore.hasBeenTransportedByBot(p.citizen_id, bot.username)) {
          skipped.push({ name: p.name, reason: "already transported by this bot (achievement mode)" });
          continue;
        }
        if (settings.blockPirateStations && isPirateStation(p.destination)) {
          if (midasFilterLog) ctx.log("transport", `Skipping pirate passenger: ${p.name}`);
          skipped.push({ name: p.name, reason: `pirate destination ${p.destination_name}` });
          continue;
        }
        if (isBlockedStation(p.destination, p.destination_name)) {
          // In lounge_transport mode with allowParkInLounge, pick up passengers
          // bound for blacklisted destinations to park them in the Transit Lounge
          // instead of skipping them entirely. Delivery to blacklisted destinations
          // remains blocked by the delivery blacklist check below.
          if (!(settings.mode === "lounge_transport" && settings.allowParkInLounge)) {
            ctx.log("transport", `Skipping passenger to blacklisted station: ${p.name} -> ${p.destination_name}`);
            skipped.push({ name: p.name, reason: `blacklisted station ${p.destination_name}` });
            continue;
          }
          // Fall through: include this passenger for lounge parking
        }
        if (p.destination_access_denied === true) {
          // The gameserver explicitly reports that access to this destination
          // is denied (closed doors). We must never carry such a passenger —
          // they can never be delivered and would force a reputation penalty
          // when their timer expires. No exceptions, not even for lounge parking.
          ctx.log("transport", `Skipping passenger with denied destination access: ${p.name} -> ${p.destination_name} (${p.destination})`);
          skipped.push({ name: p.name, reason: `destination access denied ${p.destination_name}` });
          continue;
        }
        if (cls === "first" && !settings.allowFirstClass) {
          if (midasFilterLog) ctx.log("transport", `Skipping non-first passenger (first disabled): ${p.name}`);
          skipped.push({ name: p.name, reason: `first class disabled` });
          continue;
        }
        if (cls === "business" && !settings.allowBusinessClass) {
          if (midasFilterLog) ctx.log("transport", `Skipping non-first passenger (business disabled): ${p.name}`);
          skipped.push({ name: p.name, reason: `business class disabled` });
          continue;
        }
        if (cls === "economy" && !settings.allowEconomyClass) {
          if (midasFilterLog) ctx.log("transport", `Skipping non-first passenger (economy disabled): ${p.name}`);
          skipped.push({ name: p.name, reason: `economy class disabled` });
          continue;
        }
        const arr = byDest.get(p.destination.toLowerCase()) || [];
        arr.push(p);
        byDest.set(p.destination.toLowerCase(), arr);
      }

      if (skipped.length > 0) {
        ctx.log("transport", `${span("Skipped", "ansi-yellow")} ${skipped.length} passengers: ${skipped.map(s => `${s.name} (${span(s.reason, "ansi-yellow")})`).join(", ")}`);
      }

      const destDrafts: Array<{ system: string; poi: string; poiName: string; count: number; origDest: string }> = [];
      const unresolvedWaiting: string[] = [];
      for (const [destId, ps] of byDest.entries()) {
        const resolved = await resolveDestination(ctx, bot, destId, ps[0]?.destination_name || destId, ps[0]?.destination_system);
        if (!resolved) {
          unresolvedWaiting.push(ps[0]?.destination_name || destId);
        }
        destDrafts.push({ system: resolved?.system || "", poi: resolved?.poi || destId, poiName: ps[0]?.destination_name || destId, count: ps.length, origDest: destId });
      }

      const currentPoi = bot.poi || "";
      const filteredDrafts = destDrafts.filter(d => {
        if (d.system.toLowerCase() === bot.system.toLowerCase() && d.poi.toLowerCase() === currentPoi.toLowerCase()) {
          return false;
        }
        return true;
      });
      const plannedRoute = await planTourRoute(bot.system || "", filteredDrafts.filter(d => d.system), settings.maxJumps, bot);
      if (unresolvedWaiting.length > 0) {
        ctx.log("transport", `${span("Unresolved", "ansi-red")} ${unresolvedWaiting.length} destinations: ${unresolvedWaiting.join(", ")}`);
      }
      const atDestinationCount = destDrafts.length - filteredDrafts.length;
      if (atDestinationCount > 0) {
        ctx.log("transport", `${atDestinationCount} passengers already at their destination - considering delivered`);
      }

      if (waiting.length > 0 && filteredDrafts.length === 0) {
        const allSkipped = skipped.length === waiting.length;
        const allAtDestination = atDestinationCount === waiting.length;
        if (allSkipped) {
          ctx.log("transport", `All ${waiting.length} passengers skipped (no valid destinations). Moving to next station.`);
          state.roundsWithoutPassengers = (state.roundsWithoutPassengers || 0) + 1;
        } else if (allAtDestination) {
          ctx.log("transport", `All ${waiting.length} passengers have destinations at current station. Moving to next station.`);
          state.roundsWithoutPassengers = 0;
        } else {
          ctx.log("transport", `No loadable passengers at ${bot.poi || "current station"}. Moving to next station.`);
          state.roundsWithoutPassengers = (state.roundsWithoutPassengers || 0) + 1;
        }
        const isAwayFromHome = settings.homeSystem && bot.system && bot.system.toLowerCase() !== settings.homeSystem.toLowerCase();
        if (isAwayFromHome) {
          state.awayPickupAttempts = (state.awayPickupAttempts || 0) + 1;
        }
        if (isAwayFromHome && (state.awayPickupAttempts >= settings.maxAwayPickupAttempts || (settings.mode === "achievement" && hasUndeliveredLoungeCandidates(bot.username))) || (settings.mode === "achievement" && hasUndeliveredLoungeCandidates(bot.username) && !(bot.poi && settings.homeStation && bot.poi.toLowerCase() === settings.homeStation.toLowerCase()))) {
          ctx.log("transport", `Max away pickup attempts (${settings.maxAwayPickupAttempts}) reached — returning home to check lounge`);
          state.pickupStation = settings.homeStation || null;
          state.pickupSystem = settings.homeSystem || null;
          state.awayPickupAttempts = 0;
          state.status = "idle";
          saveTransportState(state);
          await ctx.sleep(5000);
          continue;
        }
        const nextPickup = await selectNextPickupStation(ctx, state, settings);
        if (nextPickup) {
          const isSameStation = nextPickup.poi.toLowerCase() === bot.poi.toLowerCase() && nextPickup.system.toLowerCase() === bot.system.toLowerCase();
          if (!isSameStation) {
            state.pickupStation = nextPickup.poi;
            state.pickupSystem = nextPickup.system;
            state.needsTravel = true;
            state.status = "idle";
            saveTransportState(state);
            await ctx.sleep(5000);
          } else {
            ctx.log("transport", `Next pickup is same station, continuing`);
            state.status = "idle";
            saveTransportState(state);
            await ctx.sleep(60000);
          }
        } else if (settings.homeSystem) {
          ctx.log("transport", `No next pickup found, returning home to ${settings.homeSystem}`);
          state.pickupStation = settings.homeStation || null;
          state.pickupSystem = settings.homeSystem || null;
        }
        state.status = "idle";
        saveTransportState(state);
        await ctx.sleep(5000);
        continue;
      }

      // Now load in route order, one destination per loop, berth tally.
      // For lounge_transport mode, load ALL passengers regardless of destination
      const loadedNames = new Set<string>();
      let usedEconomy = 0;
      let usedBusiness = 0;
      let usedFirst = 0;

      const capAvailable = (used: number, max: number, free: number) => {
        if (max > 0) return Math.min(free, max - used);
        return free;
      };

      const priority = settings.passengerPriority;
      const classOrder: Record<string, number> = { first: 0, business: 0, economy: 0 };
      if (priority === "first") {
        classOrder.first = 0;
        classOrder.business = 1;
        classOrder.economy = 2;
      } else if (priority === "business") {
        classOrder.business = 0;
        classOrder.first = 1;
        classOrder.economy = 2;
      } else if (priority === "economy") {
        classOrder.economy = 0;
        classOrder.first = 1;
        classOrder.business = 2;
      }

      const loungeFull = settings.mode === "lounge_transport" && passengersLounge.getAvailableSlots() <= 0;
      if (loungeFull) {
        ctx.log("transport", `Transit Lounge is full (150/150) — doing normal passenger deliveries instead of lounge pickup`);
      }
      if (settings.mode === "lounge_transport" && !loungeFull) {
        ctx.log("transport", `Lounge transport mode: loading all ${waiting.length} passengers at ${bot.poi} for transport to Transit Lounge`);

        // load_passenger loads by destination station id, so group waiting
        // passengers by destination and issue one load per destination.
        interface LoungeDestGroup { id: string; passengers: StationPassenger[] }
        const loungeByDest = new Map<string, LoungeDestGroup>();
        for (const p of waiting) {
          const cls = p.class.toLowerCase();
          if (cls === "first" && !settings.allowFirstClass) continue;
          if (cls === "business" && !settings.allowBusinessClass) continue;
          if (cls === "economy" && !settings.allowEconomyClass) continue;
          if (p.destination_access_denied === true) continue;
          const key = p.destination.toLowerCase();
          let group = loungeByDest.get(key);
          if (!group) {
            group = { id: p.destination, passengers: [] };
            loungeByDest.set(key, group);
          }
          group.passengers.push(p);
        }

        let loadedThisLeg = 0;
        for (const group of loungeByDest.values()) {
          const totalLoaded = usedEconomy + usedBusiness + usedFirst;
          if (settings.maxPassengers > 0 && totalLoaded >= settings.maxPassengers) break;

          const destId = group.id;
          const ps = group.passengers;

          const sortedPassengers = [...ps].sort((a, b) => {
            if (priority === "off") return 0;
            return classOrder[a.class.toLowerCase()] - classOrder[b.class.toLowerCase()];
          });

          let canLoadAny = false;
          for (const p of sortedPassengers) {
            if (loadedNames.has(p.citizen_id)) continue;
            const cls = p.class.toLowerCase() as "economy" | "business" | "first";
            const capFirst = capAvailable(usedFirst, settings.maxFirst, freeFirst);
            const capBusiness = capAvailable(usedBusiness, settings.maxBusiness, freeBusiness);
            const capEconomy = capAvailable(usedEconomy, settings.maxEconomy, freeEconomy);

            let canLoad = false;
            if (cls === "first" && usedFirst < capFirst) {
              canLoad = true;
              usedFirst++;
            } else if (cls === "business" && usedBusiness < capBusiness) {
              canLoad = true;
              usedBusiness++;
            } else if (cls === "economy") {
              if (usedEconomy < capEconomy) {
                canLoad = true;
                usedEconomy++;
              } else if (usedBusiness < capBusiness) {
                canLoad = true;
                usedBusiness++;
              } else if (usedFirst < capFirst) {
                canLoad = true;
                usedFirst++;
              }
            }

            if (!canLoad) continue;
            loadedNames.add(p.citizen_id);
            loadedThisLeg++;
            canLoadAny = true;
          }

          if (!canLoadAny) continue;

          const loadResp = await bot.exec("load_passenger", { id: destId });
          if (loadResp.error) {
            ctx.log("error", `load_passenger failed for ${destId} (lounge mode): ${loadResp.error.message}`);
          } else {
            ctx.log("transport", `Loaded passengers for ${destId} (lounge mode)`);
          }
          await ctx.sleep(11000);
        }
      } else {
        // Normal mode: load by destination groups
        for (const leg of plannedRoute) {
        const legPoiLower = leg.poi.toLowerCase();
        const legSysLower = leg.system.toLowerCase();
        const currentPoiLower = (bot.poi || "").toLowerCase();
        const currentSysLower = (bot.system || "").toLowerCase();
        
        if (legSysLower === currentSysLower && legPoiLower === currentPoiLower) {
          ctx.log("transport", `Skipping leg - destination ${leg.poiName} is current station`);
          continue;
        }
        
        const passengers = byDest.get(leg.poi) || byDest.get(legPoiLower) || [];
        const passengersByOrigDest = leg.origDest ? (byDest.get(leg.origDest) || byDest.get(leg.origDest.toLowerCase()) || []) : passengers;
        const passengersFinal = passengersByOrigDest.length > 0 ? passengersByOrigDest : passengers;
        if (passengersFinal.length === 0) continue;

        const totalLoaded = usedEconomy + usedBusiness + usedFirst;
        if (settings.maxPassengers > 0 && totalLoaded >= settings.maxPassengers) {
          break;
        }

        const sortedPassengers = [...passengersFinal].sort((a, b) => {
          if (priority === "off") return 0;
          return classOrder[a.class.toLowerCase()] - classOrder[b.class.toLowerCase()];
        });

        let loadedThisLeg = 0;
        for (const p of sortedPassengers) {
          if (loadedNames.has(p.citizen_id)) continue;
          const cls = p.class.toLowerCase() as "economy" | "business" | "first";
          const capFirst = capAvailable(usedFirst, settings.maxFirst, freeFirst);
          const capBusiness = capAvailable(usedBusiness, settings.maxBusiness, freeBusiness);
          const capEconomy = capAvailable(usedEconomy, settings.maxEconomy, freeEconomy);
          
          let canLoad = false;
          if (cls === "first" && usedFirst < capFirst) {
            canLoad = true;
            usedFirst++;
          } else if (cls === "business" && usedBusiness < capBusiness) {
            canLoad = true;
            usedBusiness++;
          } else if (cls === "economy") {
            if (usedEconomy < capEconomy) {
              canLoad = true;
              usedEconomy++;
            } else if (usedBusiness < capBusiness) {
              canLoad = true;
              usedBusiness++;
            } else if (usedFirst < capFirst) {
              canLoad = true;
              usedFirst++;
            }
          }
          
          if (!canLoad) continue;
          
          loadedNames.add(p.citizen_id);
          loadedThisLeg++;
        }
        
        if (loadedThisLeg > 0) {
          const loadResp = await bot.exec("load_passenger", { id: leg.poi });
          if (loadResp.error) {
            ctx.log("error", `load_passenger failed: ${loadResp.error.message}`);
          }
          await ctx.sleep(11000);
        }

        if (bot.state !== "running") {
          break;
        }
        const verifyResp = await bot.exec("list_passengers");
        if (!verifyResp.error && verifyResp.result) {
          const verifyParsed = parseListPassengers(verifyResp.result);
          const currentCount = verifyParsed?.passengers.length || 0;
          if (currentCount > 0 && verifyParsed) {
            const aboardIds = new Set(verifyParsed.passengers.map(p => p.citizen_id || p.name));
            state.onboardPassengers = state.onboardPassengers.filter(op => aboardIds.has(op.citizenId));
            for (const p of verifyParsed.passengers) {
              const existing = state.onboardPassengers.find(op => op.citizenId === (p.citizen_id || p.name));
              if (!existing) {
                state.onboardPassengers.push({
                  citizenId: p.citizen_id || p.name,
                  name: p.name,
                  accommodationClass: p.class.toLowerCase() as "economy" | "business" | "first",
          citizenship: p.citizenship || "",
                  destination: p.destination,
                  destinationName: p.destination_name,
                  destinationSystem: (p as any).destinationSystem || p.destination_system,
                  fare: p.fare,
                  bio: p.bio || "",
                  routeData: p.route_data || null,
                  loadedAt: new Date().toISOString(),
                  status: "boarded",
                  ticksRemaining: p.ticks_remaining,
                });
              }
            }
            const destMap = new Map<string, { system: string; poi: string; poiName: string; count: number }>();
            for (const p of verifyParsed.passengers) {
              const existing = destMap.get(p.destination);
              if (existing) { existing.count++; continue; }
              const resolved = await resolveDestination(ctx, bot, p.destination, p.destination_name, p.destination_system);
              if (resolved) {
                destMap.set(p.destination, { ...resolved, count: 1 });
              } else {
                destMap.set(p.destination, { system: "", poi: p.destination, poiName: p.destination_name || p.destination, count: 1 });
              }
            }
            const routeDests = Array.from(destMap.values()).filter(d => {
              if (d.system && d.system.toLowerCase() === bot.system.toLowerCase() && d.poi.toLowerCase() === bot.poi.toLowerCase()) {
                return false;
              }
              return d.system;
            });
            state.route = await planTourRoute(bot.system || "", routeDests, 6, bot);
            state.currentRouteIndex = 0;
            state.currentDestination = state.route.length > 0 ? state.route[0].poiName : null;
            ctx.log("transport", `Route: ${span(state.route.map(d => d.poiName).join(" → "), "ansi-cyan")}`);
            usedEconomy = verifyParsed.berths_used.economy;
            usedBusiness = verifyParsed.berths_used.business;
            usedFirst = verifyParsed.berths_used.first;
          }
        }
        bot.refreshStatus().catch(() => {});
        await checkAndRecloak(ctx, settings);
        await depositExcessCredits(ctx, settings);
      }
      }

      const listResp = await bot.exec("list_passengers");
      let aboard: AboardPassenger[] = [];
      if (!listResp.error && listResp.result) {
        const parsed = parseListPassengers(listResp.result);
        if (parsed) {
          aboard = parsed.passengers;
        }
      }

      // Refuse to board passengers bound for blacklisted stations BEFORE they
      // step on the ship. We must never carry a passenger to a station with
      // closed doors — doing so forces a reputation penalty when their timer
      // expires. Blacklist filtering happens here (at load time) and again in
      // the drop check below (for passengers added to the blacklist mid-trip).
      const refusedAboard: string[] = [];
      aboard = aboard.filter(p => {
        if (isBlockedStation(p.destination, p.destination_name)) {
          refusedAboard.push(`${p.name} -> ${p.destination_name || p.destination}`);
          return false;
        }
        return true;
      });
      if (refusedAboard.length > 0) {
        ctx.log("transport", `Refused to board ${refusedAboard.length} passenger(s) bound for blacklisted station(s): ${refusedAboard.join(", ")}`);
      }

      if (aboard.length === 0) {
        state.roundsWithoutPassengers = (state.roundsWithoutPassengers || 0) + 1;
        const isAwayFromHome = settings.homeSystem && bot.system && bot.system.toLowerCase() !== settings.homeSystem.toLowerCase();
        if (isAwayFromHome) {
          state.awayPickupAttempts = (state.awayPickupAttempts || 0) + 1;
        }
        ctx.log("transport", `No passengers loaded, round ${state.roundsWithoutPassengers}/${settings.roundsBeforeMoving}`);
        if (state.roundsWithoutPassengers >= settings.roundsBeforeMoving) {
          ctx.log("transport", `Threshold reached (${settings.roundsBeforeMoving} rounds without passengers). Moving to next station.`);
          if (isAwayFromHome && (state.awayPickupAttempts >= settings.maxAwayPickupAttempts || (settings.mode === "achievement" && hasUndeliveredLoungeCandidates(bot.username))) || (settings.mode === "achievement" && hasUndeliveredLoungeCandidates(bot.username) && !(bot.poi && settings.homeStation && bot.poi.toLowerCase() === settings.homeStation.toLowerCase()))) {
            ctx.log("transport", `Max away pickup attempts (${settings.maxAwayPickupAttempts}) reached without passengers — returning home to check lounge`);
            state.pickupStation = settings.homeStation || null;
            state.pickupSystem = settings.homeSystem || null;
            state.roundsWithoutPassengers = 0;
            state.awayPickupAttempts = 0;
          } else {
            const nextPickup = await selectNextPickupStation(ctx, state, settings);
            if (nextPickup) {
              const isSameStation = nextPickup.poi.toLowerCase() === bot.poi.toLowerCase() && nextPickup.system.toLowerCase() === bot.system.toLowerCase();
              if (!isSameStation) {
                state.pickupStation = nextPickup.poi;
                state.pickupSystem = nextPickup.system;
                state.roundsWithoutPassengers = 0;
                state.awayPickupAttempts = 0;
                state.needsTravel = true;
                state.status = "idle";
                saveTransportState(state);
                await ctx.sleep(5000);
                continue;
              }
              ctx.log("transport", `Next pickup is same station, resetting counter`);
              state.roundsWithoutPassengers = 0;
              state.awayPickupAttempts = 0;
              state.pickupStation = nextPickup.poi;
              state.pickupSystem = nextPickup.system;
            } else if (settings.homeSystem) {
              ctx.log("transport", `No next pickup found, returning home to ${settings.homeSystem}`);
              state.pickupStation = settings.homeStation || null;
              state.pickupSystem = settings.homeSystem || null;
              state.roundsWithoutPassengers = 0;
              state.awayPickupAttempts = 0;
            }
          }
        }
        state.status = "idle";
        saveTransportState(state);
        await ctx.sleep(10000);
        continue;
      }

      if (skipped.length > 0) {
        ctx.log("transport", `${span("Skipped", "ansi-yellow")} ${skipped.length} passengers: ${skipped.map(s => `${s.name} (${span(s.reason, "ansi-yellow")})`).join(", ")}`);
      }
      ctx.log("transport", `${span("Loaded", "ansi-green")} ${aboard.length} passengers this round:`);
      for (const p of aboard) {
        ctx.log("transport", `  - ${p.name} | class=${span(p.class, "ansi-cyan")} | destination=${p.destination_name} (${p.destination_system || 'unknown system'})`);
      }

      const destMap = new Map<string, { system: string; poi: string; poiName: string; count: number }>();
      const unresolvedAboard: string[] = [];
      for (const p of aboard) {
        const existing = destMap.get(p.destination);
        if (existing) { existing.count++; continue; }
        const resolved = await resolveDestination(ctx, bot, p.destination, p.destination_name, p.destination_system);
        if (resolved) {
          destMap.set(p.destination, { ...resolved, count: 1 });
        } else {
          destMap.set(p.destination, { system: "", poi: p.destination, poiName: p.destination_name || p.destination, count: 1 });
          unresolvedAboard.push(p.destination_name || p.destination);
        }
      }

      const routeDests = Array.from(destMap.values()).filter(d => {
        if (d.system && d.system.toLowerCase() === bot.system.toLowerCase() && d.poi.toLowerCase() === bot.poi.toLowerCase()) {
          return false;
        }
        return d.system;
      });
      const planned = await planTourRoute(bot.system || "", routeDests, 6, bot);
      if (unresolvedAboard.length > 0) {
        ctx.log("transport", `${span("Unresolved", "ansi-red")} ${unresolvedAboard.length} aboard destinations: ${unresolvedAboard.join(", ")}`);
      }
      ctx.log("transport", `Route: ${span(planned.map(d => d.poiName).join(" → "), "ansi-cyan") || span("none", "ansi-red")}`);

      const aboardIds = new Set(aboard.map(p => p.citizen_id || p.name));
      state.onboardPassengers = state.onboardPassengers.filter(op => aboardIds.has(op.citizenId));

      if (planned.length === 0) {
        ctx.log("transport", `planned.length === 0 but ${state.onboardPassengers.length} passengers remain`);
        const stranded = state.onboardPassengers.filter(p => !routeDests.some(d => d.poi === p.destination));
        ctx.log("transport", `${stranded.length} passengers stranded`);
        if (stranded.length > 0) {
          state.onboardPassengers = state.onboardPassengers.filter(p => routeDests.some(d => d.poi === p.destination));
        }
        if (state.onboardPassengers.length === 0) {
          state.route = [];
          state.currentRouteIndex = 0;
          state.currentDestination = null;
          state.status = "idle";
          saveTransportState(state);
          await ctx.sleep(10000);
          continue;
        }
        state.roundsWithoutPassengers = (state.roundsWithoutPassengers || 0) + 1;
        const isAwayFromHome = settings.homeSystem && bot.system && bot.system.toLowerCase() !== settings.homeSystem.toLowerCase();
        if (isAwayFromHome) {
          state.awayPickupAttempts = (state.awayPickupAttempts || 0) + 1;
        }
        ctx.log("transport", `No route planned for passengers, round ${state.roundsWithoutPassengers}/${settings.roundsBeforeMoving}`);
        if (state.roundsWithoutPassengers >= settings.roundsBeforeMoving) {
          ctx.log("transport", `Threshold reached (${settings.roundsBeforeMoving} rounds without passengers). Moving to next station.`);
          if (isAwayFromHome && (state.awayPickupAttempts >= settings.maxAwayPickupAttempts || (settings.mode === "achievement" && hasUndeliveredLoungeCandidates(bot.username))) || (settings.mode === "achievement" && hasUndeliveredLoungeCandidates(bot.username) && !(bot.poi && settings.homeStation && bot.poi.toLowerCase() === settings.homeStation.toLowerCase()))) {
            ctx.log("transport", `Max away pickup attempts (${settings.maxAwayPickupAttempts}) reached without passengers — returning home to check lounge`);
            state.pickupStation = settings.homeStation || null;
            state.pickupSystem = settings.homeSystem || null;
            state.roundsWithoutPassengers = 0;
            state.awayPickupAttempts = 0;
            state.onboardPassengers = [];
            state.route = [];
            state.status = "idle";
            saveTransportState(state);
            await ctx.sleep(5000);
            continue;
          }
          const nextPickup = await selectNextPickupStation(ctx, state, settings);
          if (nextPickup) {
            const isSameStation = nextPickup.poi.toLowerCase() === bot.poi.toLowerCase() && nextPickup.system.toLowerCase() === bot.system.toLowerCase();
            if (isSameStation) {
              ctx.log("transport", `Next pickup is same station, resetting counter and checking for different passengers`);
              state.roundsWithoutPassengers = 0;
              state.awayPickupAttempts = 0;
              state.pickupStation = nextPickup.poi;
              state.pickupSystem = nextPickup.system;
              state.onboardPassengers = [];
              state.route = [];
              state.status = "idle";
              saveTransportState(state);
              await ctx.sleep(5000);
              continue;
            }
            state.pickupStation = nextPickup.poi;
            state.pickupSystem = nextPickup.system;
            state.roundsWithoutPassengers = 0;
            state.awayPickupAttempts = 0;
            state.onboardPassengers = [];
            state.route = [];
            state.status = "idle";
            state.needsTravel = true;
            saveTransportState(state);
            await ctx.sleep(5000);
            continue;
          } else if (settings.homeSystem) {
            ctx.log("transport", `No next pickup found, returning home to ${settings.homeSystem}`);
            state.pickupStation = settings.homeStation || null;
            state.pickupSystem = settings.homeSystem || null;
            state.roundsWithoutPassengers = 0;
            state.awayPickupAttempts = 0;
            state.onboardPassengers = [];
            state.route = [];
            state.status = "idle";
            saveTransportState(state);
            await ctx.sleep(5000);
            continue;
          }
        }
        state.status = "idle";
        saveTransportState(state);
        await ctx.sleep(10000);
        continue;
      }

      for (const p of aboard) {
        civilianStore.addOrUpdate({
          citizenId: p.citizen_id || p.name,
          name: p.name,
          accommodationClass: p.class.toLowerCase() as "economy" | "business" | "first",
          citizenship: p.citizenship || "",
          destination: p.destination,
          destinationName: p.destination_name,
          destinationSystem: (p as any).destinationSystem || p.destination_system,
          fare: p.fare || 0,
          bio: p.bio,
          loadedAt: new Date().toISOString(),
          status: "boarded",
          ticksRemaining: p.ticks_remaining,
        }, bot.username);
      }

      // Build onboard passenger records
      // Drop any passengers already aboard whose destination is blacklisted
      // (e.g. added to the blacklist after they boarded). This prevents the
      // bot from carrying them to a station it must never visit. We can only
      // unload while docked, so this runs in the loading phase (bot is docked
      // here) and simply drops them at the current station.
      const dropBlacklisted: AboardPassenger[] = [];
      if (bot.docked) {
        for (const p of aboard) {
          const denied = p.destination_access_denied === true || isBlockedStation(p.destination, p.destination_name);
          if (denied) {
            ctx.log("transport", `Passenger ${p.name} aboard but bound for inaccessible station ${p.destination_name} - dropping at current station`);
            const unloadResp = await bot.exec("unload_passenger", { id: p.citizen_id || p.name });
            if (unloadResp.error) {
              ctx.log("error", `Could not drop passenger ${p.name}: ${unloadResp.error.message}`);
            } else {
              ctx.log("transport", `Dropped passenger ${p.name} (${p.destination_name})`);
              dropBlacklisted.push(p);
            }
          }
        }
      }
      const aboardFiltered = aboard.filter(p => !dropBlacklisted.includes(p));

      const onboard: TransportPassenger[] = aboardFiltered.map(p => ({
        citizenId: p.citizen_id || p.name,
        name: p.name,
        accommodationClass: p.class.toLowerCase() as "economy" | "business" | "first",
        citizenship: p.citizenship || "",
        destination: p.destination,
        destinationName: p.destination_name,
        destinationSystem: (p as any).destinationSystem || p.destination_system,
        fare: p.fare || 0,
        bio: p.bio || "",
        routeData: p.route_data || null,
        loadedAt: new Date().toISOString(),
        status: "boarded",
        ticksRemaining: p.ticks_remaining,
      }));

      state.onboardPassengers = onboard;
      state.route = planned;
      state.currentRouteIndex = 0;
      state.currentDestination = planned.length > 0 ? planned[0].poiName : null;
      state.status = onboard.length > 0 ? "in_transit" : "idle";
      state.routeRebuildAttempts = 0;
      state.roundsWithoutPassengers = 0;
      state.awayPickupAttempts = 0;
      const listParsed = listResp.result ? parseListPassengers(listResp.result) : null;
      state.berths = listParsed && (listParsed.berths.economy + listParsed.berths.business + listParsed.berths.first) > 0
        ? listParsed.berths
        : state.berths;
      saveTransportState(state);

      if (onboard.length === 0) {
        await ctx.sleep(10000);
        continue;
      }

      if (bot.state !== "running") {
        state.onboardPassengers = [];
        state.route = [];
        state.status = "idle";
        saveTransportState(state);
        await ctx.sleep(10000);
        continue;
      }

      ctx.log("transport", `${span(`${onboard.length} passengers`, "ansi-green")}. Route: ${span(planned.map(d => d.poiName).join(" → "), "ansi-cyan")}`);
      if (isMidas && onboard.length > 0) {
        ctx.log("transport", `${span("MIDAS", "ansi-yellow")}: Carrying ${onboard.filter(p => p.accommodationClass === "first").length} first-class passengers.`);
      }
      if (planned.length === 0 && onboard.length > 0) {
        ctx.log("transport", `${span("WARNING", "ansi-red")}: ${onboard.length} passengers but empty route!`);
        for (const p of onboard) {
          ctx.log("transport", `  - Passenger ${p.name} -> ${p.destination} (system: ${p.destinationSystem || 'none'})`);
        }
      }

      if (!settings.disableFactionMessage) {
        const announceService = (globalThis as any).aiChatService;
        const pickupIsHome = state.pickupStation === settings.homeStation || state.pickupSystem === settings.homeSystem;
        if (
          announceService &&
          typeof announceService.sendTransportAnnouncement === "function"
        ) {
          const routeNames = settings.announceDestination
            ? planned.map(d => d.poiName).filter(name => name && name.trim().length > 0)
            : [];
          const passengerInfos = onboard.map(p => ({
            name: p.name,
            bio: p.bio || "",
            destinationName: p.destinationName,
          }));
          const shipDisplayName = state.customName || state.shipName;
          announceService.sendTransportAnnouncement(bot, {
            shipName: shipDisplayName,
            route: routeNames,
            totalPassengers: onboard.length,
            currentSystem: bot.system || "",
            cycleType: "pickup",
            onboardPassengers: passengerInfos,
          }).then((result: { ok: boolean; message?: string; error?: string }) => {
            if (!result.ok) {
              ctx.log("error", `Transport announcement failed: ${result.error}`);
            }
          }).catch((err: Error) => {
            ctx.log("error", `Transport announcement error: ${err.message}`);
          });
        }
      }

      // Handle lounge_transport mode: instead of delivering to destinations, return to home base
      if (settings.mode === "lounge_transport") {
         if ((!settings.homeSystem && !systemForStation(settings.homeStation)) || !settings.homeStation) {
          ctx.log("error", "Lounge transport mode requires homeSystem and homeStation to be configured");
          state.status = "idle";
          state.onboardPassengers = [];
          state.route = [];
          saveTransportState(state);
          await ctx.sleep(30000);
          continue;
        }
        ctx.log("transport", `Lounge transport mode: loaded ${onboard.length} passengers, returning to home base ${settings.homeStation} in ${settings.homeSystem}`);
        state.route = [{
          system: settings.homeSystem,
          poi: settings.homeStation,
          poiName: settings.homeStation,
        }];
        state.currentRouteIndex = 0;
        state.currentDestination = settings.homeStation;
        state.status = "returning_to_lounge";
        saveTransportState(state);
        await ensureUndocked(ctx);
        continue;
      }

      // Undock and continue to transit handling below
      await ensureUndocked(ctx);
      state.status = "in_transit";
      saveTransportState(state);
    }

    if (state.status === "returning_to_lounge") {
       if ((!settings.homeSystem && !systemForStation(settings.homeStation)) || !settings.homeStation) {
        ctx.log("error", "Lounge transport mode requires homeSystem and homeStation");
        state.status = "idle";
        state.onboardPassengers = [];
        state.route = [];
        saveTransportState(state);
        await ctx.sleep(30000);
        continue;
      }

         const homeStation = settings.homeStation;
         const homeSystem = systemForStation(homeStation) || settings.homeSystem;

       // Force an authoritative status refresh so bot.system/poi reflect the
       // server's view of our position (library-backed bots otherwise rely on
       // a stale cached account.state and can believe we are already home).
       try { await bot.refreshStatus(true); } catch { /* ignore */ }
       await bot.refreshLocation();

       // Navigate to home system if not there
       if (bot.system && bot.system.toLowerCase() !== homeSystem.toLowerCase()) {
         ctx.log("transport", `Lounge transport: navigating to home system ${homeSystem}`);
         const ok = await navigateToSystem(ctx, homeSystem, { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: settings.repairThreshold, skipBlacklist: true });
         if (!ok) {
           ctx.log("transport", `Failed to navigate to home system ${homeSystem}`);
           await ctx.sleep(30000);
           continue;
         }
          await bot.refreshStatus(true);
          await checkAndRecloak(ctx, settings);
          await depositExcessCredits(ctx, settings);
          continue;
        }

        // Travel to home station if not there
       if (bot.poi && bot.poi.toLowerCase() !== homeStation.toLowerCase()) {
         ctx.log("transport", `Lounge transport: traveling to home station ${homeStation}`);
         const tr = await bot.exec("travel", { target_poi: homeStation });
         if (tr.error) {
           const errMsg = tr.error.message || "";
           ctx.log("error", `Travel to home station failed: ${errMsg}`);
           // If the server says the station is in another system, jump there
           // first instead of retrying the same doomed travel command.
           const m = errMsg.match(/in the [^()]* system \(([^)]+)\)/i);
           const targetSys = m ? m[1].trim() : null;
            const curM = errMsg.match(/you are in ([^.]+)\./i);
            if (curM) {
              invalidateCachedPosition(bot, curM[1].trim());
            }
            if (targetSys && (!bot.system || bot.system.toLowerCase() !== targetSys.toLowerCase())) {
              ctx.log("transport", `Lounge transport: station is in ${targetSys}, navigating there first`);
              const ok = await navigateToSystem(ctx, targetSys, { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: settings.repairThreshold, skipBlacklist: true });
              if (ok) {
                invalidateCachedPosition(bot, targetSys);
                await bot.refreshStatus(true);
                continue;
              }
            }
            await ctx.sleep(30000);
            continue;
          }
          await bot.refreshStatus(true);
         await checkAndRecloak(ctx, settings);
         await depositExcessCredits(ctx, settings);
         continue;
       }

      // Dock at home station
      if (!bot.docked) {
        ctx.log("transport", `Lounge transport: docking at home station ${homeStation}`);
        const dockResp = await bot.exec("dock");
        if (dockResp.error) {
          const msg = dockResp.error.message || "";
          if (msg.toLowerCase().includes("already")) {
            // Game already considers us docked; sync the flag and proceed.
            bot.docked = true;
          } else {
            ctx.log("error", `Dock failed: ${msg}`);
            await ctx.sleep(30000);
            continue;
          }
        }
        await bot.refreshStatus();
        if (!bot.docked) {
          // Still not docked after the dock command — wait for state to settle
          // before retrying, to avoid a tight dock loop.
          ctx.log("transport", `Dock issued but not yet docked at ${homeStation}, waiting...`);
          await ctx.sleep(5000);
          continue;
        }
        // Fall through to unload now that we're confirmed docked.
      }

      // Unload all passengers to lounge
      const verifyResp = await bot.exec("list_passengers");
      const verified = verifyResp.error || !verifyResp.result ? null : parseListPassengers(verifyResp.result);
      if (!verified || verified.passengers.length === 0) {
        ctx.log("transport", "Lounge transport: no passengers actually aboard, clearing state and returning to idle");
         state.status = "idle";
         state.onboardPassengers = [];
         state.route = [];
         state.currentRouteIndex = 0;
         state.currentDestination = null;
         state.berths_used = { economy: 0, business: 0, first: 0 };
         saveTransportState(state);
        await ctx.sleep(5000);
        continue;
      }
      state.onboardPassengers = verified.passengers.map(p => ({
        citizenId: p.citizen_id || p.name,
        name: p.name,
        accommodationClass: (p.class || "economy").toLowerCase() as "economy" | "business" | "first",
        citizenship: p.citizenship,
        destination: p.destination,
        destinationName: p.destination_name,
        destinationSystem: (p as any).destinationSystem || p.destination_system,
        fare: p.fare,
        bio: p.bio,
        routeData: p.route_data || null,
        loadedAt: new Date().toISOString(),
        status: "boarded",
        ticksRemaining: p.ticks_remaining,
      }));
      saveTransportState(state);
      ctx.log("transport", `Lounge transport: unloading ${state.onboardPassengers.length} passengers to Transit Lounge at ${homeStation}`);
      const unloadResp = await bot.exec("unload_passenger", { id: "all", target: "lounge" });
      if (unloadResp.error) {
        ctx.log("error", `Unload to lounge failed: ${unloadResp.error.message}`);
        await ctx.sleep(30000);
        continue;
      }

      // Track each passenger in the lounge store for future delivery
      for (const p of state.onboardPassengers) {
        const loungeEntry = PassengersLoungeStore.createLoungePassenger({
          citizenId: p.citizenId,
          name: p.name,
          accommodationClass: p.accommodationClass,
          citizenship: p.citizenship || "",
          destination: p.destination,
          destinationName: p.destinationName,
          destinationSystem: p.destinationSystem || "",
          fare: p.fare || 0,
          bio: p.bio || "",
          loadedAt: p.loadedAt,
        });
        passengersLounge.addOrUpdatePassenger(loungeEntry);
        civilianStore.addOrUpdate({
          citizenId: p.citizenId,
          name: p.name,
          accommodationClass: p.accommodationClass,
          citizenship: p.citizenship || "",
          destination: p.destination,
          destinationName: p.destinationName,
          destinationSystem: p.destinationSystem,
          fare: p.fare || 0,
          bio: p.bio || "",
          loadedAt: p.loadedAt,
          status: "boarded",
        }, bot.username);
        ctx.log("transport", `Lounge transport: checked ${p.name} into Transit Lounge (expires ${loungeEntry.expiresAt})`);
      }

      ctx.log("transport", `Lounge transport: successfully unloaded ${state.onboardPassengers.length} passengers to Transit Lounge`);
      state.onboardPassengers = [];
      state.route = [];
      state.currentRouteIndex = 0;
      state.currentDestination = null;
      state.status = "idle";
      state.roundsWithoutPassengers = 0;
      saveTransportState(state);

      // Collect fuel cells at home base
      await collectFuelCells(ctx, settings);

      await ctx.sleep(5000);
      continue;
    }

    // ── Lounge Delivery Mode ──
    // ── Lounge Delivery ──
    // Deliver expired Transit Lounge passengers to their destinations.
    // (In achievement mode this runs first as the primary source, above.)
    if (settings.mode === "lounge_transport") {
      const loungeActed = await tryDeliverExpiredLoungePassenger(ctx, bot, state, settings, null);
      if (loungeActed) continue;
    }

    if (state.status === "delivering_lounge_passenger") {
      if (state.route.length === 0 || state.currentRouteIndex >= state.route.length) {
        // Route complete, clean up
        const p = state.onboardPassengers[0];
        if (p) {
          passengersLounge.markDelivered(p.citizenId);
          civilianStore.addOrUpdate({
            citizenId: p.citizenId,
            name: p.name,
            accommodationClass: p.accommodationClass,
            citizenship: p.citizenship || "",
            destination: p.destination,
            destinationName: p.destinationName,
            destinationSystem: p.destinationSystem,
            fare: p.fare || 0,
            bio: p.bio || "",
            loadedAt: p.loadedAt,
            status: "delivered",
          }, bot.username);
          logTransportProfit(bot.username, p.name, p.fare || 0, state.pickupStation || "", state.currentDestination || "");
          recordTransportedPassenger(bot.username, p.name);
          ctx.log("transport", `Lounge delivery: delivered ${p.name} to ${state.currentDestination}`);
        }
         state.status = "idle";
         state.onboardPassengers = [];
         state.route = [];
         state.currentRouteIndex = 0;
         state.currentDestination = null;
         state.berths_used = { economy: 0, business: 0, first: 0 };
         // Same stale-pickup fix as the completed handler: point the pickup
         // back at home and require a travel decision so the next idle cycle
         // checks the home Transit Lounge rather than scanning remote stations.
         state.pickupStation = settings.homeStation || null;
         state.pickupSystem = settings.homeSystem || null;
         state.needsTravel = true;
         state.roundsWithoutPassengers = 0;
         state.awayPickupAttempts = 0;
         saveTransportState(state);
        await ctx.sleep(5000);
        continue;
      }

      const waypoint = state.route[state.currentRouteIndex];
      ctx.log("transport", `Lounge delivery: waypoint ${state.currentRouteIndex + 1}/${state.route.length}: ${waypoint.system} / ${waypoint.poiName}`);

        if (waypoint.system !== bot.system) {
          try { await bot.refreshStatus(true); } catch { /* ignore */ }
          await bot.refreshLocation();
          if (waypoint.system !== bot.system) {
            ctx.log("transport", `Lounge delivery: navigating to system ${waypoint.system}`);
            const ok = await navigateToSystem(ctx, waypoint.system, { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: settings.repairThreshold, skipBlacklist: true });
            if (!ok) {
              ctx.log("transport", `Lounge delivery: FAILED to navigate to system ${waypoint.system}`);
              await ctx.sleep(30000);
              continue;
            }
            await bot.refreshStatus();
            await checkAndRecloak(ctx, settings);
            await depositExcessCredits(ctx, settings);
            continue;
          }
        }

      if (bot.poi !== waypoint.poi) {
        ctx.log("transport", `Lounge delivery: traveling to poi ${waypoint.poi}`);
         const tr = await bot.exec("travel", { target_poi: waypoint.poi });
         if (tr.error) {
           const errMsg = tr.error.message || "";
           const m = errMsg.match(/in the [^()]* system \(([^)]+)\)/i);
           const targetSys = m ? m[1].trim() : null;
            const curM = errMsg.match(/you are in ([^.]+)\./i);
            if (curM) invalidateCachedPosition(bot, curM[1].trim());
            if (targetSys && (!bot.system || bot.system.toLowerCase() !== targetSys.toLowerCase())) {
              ctx.log("transport", `Lounge delivery: target in ${targetSys}, navigating there first`);
              const ok = await navigateToSystem(ctx, targetSys, { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: settings.repairThreshold, skipBlacklist: true });
              if (ok) { invalidateCachedPosition(bot, targetSys); await bot.refreshStatus(true); continue; }
            }
           ctx.log("transport", `Lounge delivery: Travel to ${waypoint.poi} failed: ${errMsg}`);
           await ctx.sleep(30000);
           continue;
         }
        await bot.refreshStatus();
        await checkAndRecloak(ctx, settings);
        await depositExcessCredits(ctx, settings);
        continue;
      }

      // Dock at destination
       if (!bot.docked) {
         ctx.log("transport", `Lounge delivery: docking at ${waypoint.poiName}`);
         const dockResp = await bot.exec("dock");
         if (dockResp.error && !dockResp.error.message.toLowerCase().includes("already")) {
           const msg = dockResp.error.message || "";
           if (/access denied/i.test(msg)) {
             ctx.log("error", `Lounge delivery: Dock denied at ${waypoint.poiName} — marking restricted and skipping waypoint`);
             markStationDenied(waypoint.poi);
             state.currentRouteIndex += 1;
             saveTransportState(state);
             await ctx.sleep(5000);
             continue;
           }
           ctx.log("error", `Lounge delivery: Dock failed: ${msg}`);
           await ctx.sleep(30000);
           continue;
         }
         await bot.refreshStatus();
         continue;
       }

      // Unload the lounge passenger at their destination
      const p = state.onboardPassengers[0];
      if (p) {
        ctx.log("transport", `Lounge delivery: unloading ${p.name} at ${waypoint.poiName}`);
        const unloadResp = await bot.exec("unload_passenger", { id: p.citizenId || p.name });
         if (unloadResp.error) {
           const msg = unloadResp.error.message || "";
           if (msg.toLowerCase().includes("passenger_not_found") || msg.toLowerCase().includes("no passenger")) {
             ctx.log("transport", `Lounge delivery: passenger ${p.name} not aboard (${msg}) — marking delivered and continuing`);
             passengersLounge.markDelivered(p.citizenId);
           } else {
             ctx.log("error", `Lounge delivery: Unload failed: ${msg}`);
           }
         } else {
          passengersLounge.markDelivered(p.citizenId);
          civilianStore.addOrUpdate({
            citizenId: p.citizenId,
            name: p.name,
            accommodationClass: p.accommodationClass,
            citizenship: p.citizenship || "",
            destination: p.destination,
            destinationName: p.destinationName,
            destinationSystem: p.destinationSystem,
            fare: p.fare || 0,
            bio: p.bio || "",
            loadedAt: p.loadedAt,
            status: "delivered",
          }, bot.username);
          recordTransportedPassenger(bot.username, p.name);
          logTransportProfit(bot.username, p.name, p.fare || 0, state.pickupStation || "", waypoint.poi);
          ctx.log("transport", `Lounge delivery: delivered ${p.name} to ${waypoint.poiName}`);
        }
      }

      state.currentRouteIndex += 1;
      saveTransportState(state);
      continue;
    }

    if (state.status === "in_transit" || state.status === "traveling_to_ship") {
      if (bot.shouldStopAfterCycle()) {
        bot.clearStopAfterCycle();
        bot.initiateStop();
        await ctx.sleep(5000);
        return;
      }
      if (state.route.length === 0 || state.currentRouteIndex >= state.route.length) {
        if (state.onboardPassengers.length > 0) {
          ctx.log("transport", `Route empty but ${state.onboardPassengers.length} passengers onboard, rebuilding route`);
          const retryCount = (state.routeRebuildAttempts || 0) + 1;
          if (retryCount > 3) {
            ctx.log("transport", `Route rebuild failed ${retryCount} times, stranding passengers`);
            state.onboardPassengers = state.onboardPassengers.map(p => ({ ...p, status: "stranded" }));
            state.status = "idle";
            state.routeRebuildAttempts = 0;
            saveTransportState(state);
            await ctx.sleep(60000);
            continue;
          }
          state.routeRebuildAttempts = retryCount;
          const destMap = new Map<string, { system: string; poi: string; poiName: string; count: number }>();
          for (const p of state.onboardPassengers) {
            ctx.log("transport", `resolveDestination for onboard passenger: ${p.destination} (system: ${p.destinationSystem || 'none'})`);
            const resolved = await resolveDestination(ctx, bot, p.destination, p.destinationName, p.destinationSystem);
            if (resolved) {
              destMap.set(p.destination, { ...resolved, count: 1 });
              ctx.log("transport", `Resolved ${p.destination} -> system=${resolved.system}, poi=${resolved.poi}`);
            } else {
              destMap.set(p.destination, { system: "", poi: p.destination, poiName: p.destinationName, count: 1 });
              ctx.log("transport", `FAILED to resolve ${p.destination}`);
            }
          }
          const validDests = Array.from(destMap.values()).filter(d => {
            if (d.system.toLowerCase() === bot.system.toLowerCase() && d.poi.toLowerCase() === bot.poi.toLowerCase()) {
              ctx.log("transport", `Filtering out rebuild destination same as current station: ${d.poi}`);
              return false;
            }
            return d.system;
          });
          ctx.log("transport", `Route rebuild: ${validDests.length} valid destinations out of ${destMap.size}`);
          // Every aboard passenger bound for a blacklisted station can never be
          // delivered. Unload them right now (we are docked when this runs) so
          // they don't block berths forever, then head home.
          if (validDests.length === 0 && state.onboardPassengers.length > 0 &&
              state.onboardPassengers.every(p => isBlockedStation(p.destination, p.destinationName))) {
            ctx.log("transport", `All ${state.onboardPassengers.length} aboard passenger(s) are bound for blacklisted stations — unloading at current station`);
            if (bot.docked) {
              for (const p of state.onboardPassengers) {
                const unloadResp = await bot.exec("unload_passenger", { id: p.citizenId || p.name });
                if (unloadResp.error) {
                  ctx.log("error", `Could not drop passenger ${p.name}: ${unloadResp.error.message}`);
                } else {
                  ctx.log("transport", `Dropped passenger ${p.name} (${p.destinationName})`);
                }
              }
            }
            state.status = "idle";
            state.route = [];
            state.currentRouteIndex = 0;
            state.currentDestination = null;
            state.routeRebuildAttempts = 0;
            state.pickupStation = settings.homeStation || null;
            state.pickupSystem = settings.homeSystem || null;
            state.needsTravel = true;
            state.roundsWithoutPassengers = 0;
            state.awayPickupAttempts = 0;
            state.onboardPassengers = [];
            saveTransportState(state);
            await ctx.sleep(5000);
            continue;
          }
          if (validDests.length > 0) {
            const newRoute = await planTourRoute(bot.system || "", validDests, 6, bot);
            ctx.log("transport", `Route rebuild result: ${newRoute.length} waypoints, route: ${newRoute.map(d => d.poiName).join(' -> ')}`);
            if (newRoute.length > 0) {
              state.route = newRoute;
              state.currentRouteIndex = 0;
              state.currentDestination = newRoute[0].poiName;
              state.status = "in_transit";
              state.routeRebuildAttempts = 0;
              saveTransportState(state);
              continue;
            }
          }
          ctx.log("transport", `Route rebuild failed: validDests=${validDests.length}, would strand passengers`);
          saveTransportState(state);
          await ctx.sleep(30000);
          continue;
        }
        state.status = "idle";
        state.routeRebuildAttempts = 0;
        // Point pickup back at home (not the current station) so the next
        // idle cycle does not treat the delivery station as home and skip
        // the Transit Lounge check.
        state.pickupStation = settings.homeStation || null;
        state.pickupSystem = settings.homeSystem || null;
        state.needsTravel = true;
        state.roundsWithoutPassengers = 0;
        state.awayPickupAttempts = 0;
        saveTransportState(state);
        continue;
      }

      const waypoint = state.route[state.currentRouteIndex];
      ctx.log("transport", `Waypoint ${span(`${state.currentRouteIndex + 1}/${state.route.length}`, "ansi-cyan")}: ${span(waypoint.system, "ansi-yellow")} / ${waypoint.poiName}`);

       if (waypoint.system !== bot.system) {
         try { await bot.refreshStatus(true); } catch { /* ignore */ }
         await bot.refreshLocation();
         if (waypoint.system !== bot.system) {
           ctx.log("transport", `Navigating to system ${waypoint.system}`);
           const ok = await navigateToSystem(ctx, waypoint.system, { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: settings.repairThreshold, skipBlacklist: true });
           if (!ok) {
             ctx.log("transport", `FAILED to navigate to system ${waypoint.system}`);
             await ctx.sleep(30000);
             continue;
           }
           await bot.refreshStatus();
           await checkAndRecloak(ctx, settings);
           await depositExcessCredits(ctx, settings);
           ctx.log("transport", `Arrived at system ${waypoint.system}`);
         }
       }
      if (bot.poi !== waypoint.poi) {
        // Refuel tank from cargo fuel cells before traveling. Cargo cells are
        // not usable by `travel` until burned into the tank via `refuel`.
        // Without this the bot sits with 3900 fuel in cargo and 0 in tank,
        // failing every travel attempt with "Insufficient fuel for travel".
         if (!bot.docked) {
           const dockResp = await bot.exec("dock");
           if (dockResp.error && !dockResp.error.message.toLowerCase().includes("already")) {
             const msg = dockResp.error.message || "";
             if (/access denied/i.test(msg) && bot.poi) {
               ctx.log("error", `Dock denied at ${bot.poi} — marking station restricted`);
               markStationDenied(bot.poi);
             }
             ctx.log("error", `Dock failed before travel: ${msg} — skipping pre-travel refuel at non-station POI`);
             // Cannot dock here (e.g. current POI is not a station). Skip refuel and attempt travel directly instead of looping.
           } else {
            bot.docked = true;
            await bot.refreshStatus();
            await tryRefuel(ctx, { homeSystem: settings.homeSystem, skipApprovedCheck: true });
            await bot.refreshShip();
          }
        } else {
          await tryRefuel(ctx, { homeSystem: settings.homeSystem, skipApprovedCheck: true });
          await bot.refreshShip();
        }
        const fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 0;
        if (fuelPct <= 0) {
          ctx.log("error", `No fuel in tank and could not refuel from cargo at ${bot.poi} — cannot travel to ${waypoint.poi}`);
          await ctx.sleep(30000);
          continue;
        }
        ctx.log("transport", `Traveling to poi ${waypoint.poi} (fuel: ${fuelPct}%)`);
        const tr = await bot.exec("travel", { target_poi: waypoint.poi });
         if (tr.error) {
           const errMsg = tr.error.message || "";
           // If the target POI is actually in another system, jump there first.
           const sysM = errMsg.match(/in the [^()]* system \(([^)]+)\)/i);
           const targetSys = sysM ? sysM[1].trim() : null;
            const curM = errMsg.match(/you are in ([^.]+)\./i);
            if (curM) invalidateCachedPosition(bot, curM[1].trim());
            if (targetSys && (!bot.system || bot.system.toLowerCase() !== targetSys.toLowerCase())) {
              ctx.log("transport", `Travel target ${waypoint.poi} is in ${targetSys}; navigating there first`);
              const ok = await navigateToSystem(ctx, targetSys, { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: settings.repairThreshold, skipBlacklist: true });
              if (ok) {
                invalidateCachedPosition(bot, targetSys);
                await bot.refreshStatus(true);
                continue;
              }
            }
           if (isMobileStation(waypoint.poi) && state.routeRebuildAttempts < 3) {
            const suggestedMatch = errMsg.match(/jump to (.+?) to find it/i);
            if (suggestedMatch) {
              const suggestedSystemName = suggestedMatch[1].trim();
              ctx.log("transport", `Travel to mobile station ${waypoint.poi} failed: ${errMsg}. Suggested system: ${suggestedSystemName}`);
              const resolved = await resolveDestination(ctx, bot, waypoint.poi, waypoint.poiName);
              if (resolved && resolved.system && resolved.poi) {
                mapStore.updateMobileCapitolLocation(resolved.system, suggestedSystemName, resolved.poi);
                const newRoute = await planTourRoute(bot.system || "", [resolved], 6, bot);
                if (newRoute.length > 0) {
                  state.route = newRoute;
                  state.currentRouteIndex = 0;
                  state.currentDestination = newRoute[0].poiName;
                  state.routeRebuildAttempts = (state.routeRebuildAttempts || 0) + 1;
                  ctx.log("transport", `Updated route to ${resolved.poi} in ${resolved.system}`);
                  continue;
                }
              }
            } else {
              ctx.log("transport", `Travel to mobile station ${waypoint.poi} failed: ${errMsg}. Re-resolving destination.`);
              const resolved = await resolveDestination(ctx, bot, waypoint.poi, waypoint.poiName);
              if (resolved && resolved.system && resolved.poi) {
                const newRoute = await planTourRoute(bot.system || "", [resolved], 6, bot);
                if (newRoute.length > 0) {
                  state.route = newRoute;
                  state.currentRouteIndex = 0;
                  state.currentDestination = newRoute[0].poiName;
                  state.routeRebuildAttempts = (state.routeRebuildAttempts || 0) + 1;
                  ctx.log("transport", `Updated route to ${resolved.poi} in ${resolved.system}`);
                  continue;
                }
              }
            }
          }
          ctx.log("transport", `Travel to ${waypoint.poi} failed: ${errMsg}`);
          await ctx.sleep(30000);
          continue;
        }
        await bot.refreshStatus();
        await checkAndRecloak(ctx, settings);
        await depositExcessCredits(ctx, settings);
      }

      const alreadyDocked = bot.docked && bot.poi === waypoint.poi;
      
      const creditsBefore = bot.credits || 0;
      
       if (!alreadyDocked) {
         const dockResp = await bot.exec("dock");
         if (dockResp.error && !dockResp.error.message.includes("already")) {
           const msg = dockResp.error.message || "";
           if (/access denied/i.test(msg)) {
             ctx.log("error", `Dock denied at ${waypoint.poiName} (${waypoint.poi}) — marking station restricted and skipping waypoint`);
             markStationDenied(waypoint.poi);
           }
           const blockedHere = isBlockedStation(waypoint.poi) || isBlockedStation(waypoint.poiName);
           if (blockedHere) {
             // We're not docked here, so we cannot unload the passenger (unload
             // requires being docked). Skip this waypoint and re-plan without it;
             // the passenger stays aboard and will be dropped at the next station
             // the bot docks at via dropBlacklistedAboardPassengers().
             ctx.log("transport", `Dock failed at ${waypoint.poiName} (${waypoint.poi}) which is now on the blacklist. Skipping waypoint and re-planning.`);
             state.route = [];
             state.currentRouteIndex = 0;
             state.status = "in_transit";
             saveTransportState(state);
             await ctx.sleep(5000);
             continue;
           }
           ctx.log("error", `Dock failed: ${msg}`);
           await ctx.sleep(30000);
           continue;
         }
       }

      if (isMobileStation(waypoint.poi)) {
        state.routeRebuildAttempts = 0;
      }

      await collectFuelCells(ctx, settings);

      await bot.refreshStatus();
      await checkAndRecloak(ctx, settings);
      await depositExcessCredits(ctx, settings);
      const creditsAfter = bot.credits || 0;
      const fareEarned = creditsAfter - creditsBefore;

      // Unload passengers for this station
      state.status = "unloading";
      saveTransportState(state);

      const boundHere = state.onboardPassengers.filter(
        p => p.status === "boarded" && (p.destination.toLowerCase() === waypoint.poi.toLowerCase() || p.destinationName.toLowerCase() === waypoint.poiName.toLowerCase()),
      );

      // Calculate fare per passenger (distribute evenly if multiple passengers)
      const farePerPassenger = boundHere.length > 0 ? Math.round(fareEarned / boundHere.length) : 0;

      for (const p of boundHere) {
        const citizenId = p.citizenId || p.name;
        state.revenue += farePerPassenger;
        state.totalFaresEarned += farePerPassenger;
        state.onboardPassengers = state.onboardPassengers.map(op =>
          op.citizenId === citizenId ? { ...op, status: "delivered" as const } : op,
        );
        civilianStore.addOrUpdate({
          citizenId,
          name: p.name,
          accommodationClass: p.accommodationClass,
          citizenship: p.citizenship || "",
          destination: p.destination,
          destinationName: p.destinationName,
          destinationSystem: p.destinationSystem,
          fare: farePerPassenger,
          bio: p.bio,
          loadedAt: p.loadedAt,
          status: "delivered",
        }, bot.username);
        recordTransportedPassenger(bot.username, p.name);
        if (p.fromLounge) {
          passengersLounge.markDelivered(p.citizenId);
        }
        logTransportProfit(bot.username, p.name, farePerPassenger, state.pickupStation || "", waypoint.poi);
      }

      state.currentRouteIndex += 1;
      if (state.currentRouteIndex >= state.route.length) {
        state.status = "completed";
        state.currentDestination = null;
        ctx.log("transport", `${span("Run complete", "ansi-green")}. Revenue: ${span(`${state.totalFaresEarned}cr`, "ansi-yellow")}, Delivered: ${boundHere.length}`);
      } else {
        const next = state.route[state.currentRouteIndex];
        state.currentDestination = next.poiName;
        state.status = "in_transit";
        if (state.currentRouteIndex > 0) {
          // Quick refuel/repair at intermediate stops if needed
          await tryRefuel(ctx, { homeSystem: settings.homeSystem });
          await repairShip(ctx);
        }
      }
      saveTransportState(state);

      if (state.status === "completed") {
        const completedPassengers = [...state.onboardPassengers];
        clearTransportState(bot.username);
        
        if (settings.homeStation) {
          await ensureDocked(ctx);
          await collectFuelCells(ctx, settings);
        }
        
          state.status = "idle";
         state.onboardPassengers = [];
         state.route = [];
         state.revenue = 0;
         state.currentRouteIndex = 0;
         state.currentDestination = null;
         state.berths_used = { economy: 0, business: 0, first: 0 };
         // Reset the pickup target so the next idle iteration does not treat
         // "already at pickup" as home and scan remote stations. In achievement
         // mode the lounge at home must be checked first; the lounge
         // candidate check (tryDeliverExpiredLoungePassenger) will also
         // refresh lounge data, but only when we are not claiming to be at
         // home. Force a travel decision on the next cycle.
         state.pickupStation = settings.homeStation || null;
         state.pickupSystem = settings.homeSystem || null;
         state.needsTravel = true;
         state.roundsWithoutPassengers = 0;
         state.awayPickupAttempts = 0;
         state.routeRebuildAttempts = 0;
         state.recentlyVisitedStations = state.recentlyVisitedStations || [];
         saveTransportState(state);
        
        if (!settings.disableFactionMessage) {
          const announceService = (globalThis as any).aiChatService;
          if (
            announceService &&
            typeof announceService.sendTransportAnnouncement === "function"
          ) {
            const routeNames = settings.announceDestination
              ? completedPassengers.map(p => p.destinationName).filter(name => name && name.trim().length > 0)
              : [];
            const passengerInfos = completedPassengers.map(p => ({
              name: p.name,
              bio: p.bio || "",
              destinationName: p.destinationName,
            }));
            const shipDisplayName = state.customName || state.shipName;
            announceService.sendTransportAnnouncement(bot, {
              shipName: shipDisplayName,
              route: routeNames,
              totalPassengers: completedPassengers.length,
              currentSystem: bot.system || "",
              cycleType: "cycle_complete",
              onboardPassengers: passengerInfos,
            }).then((result: { ok: boolean; message?: string; error?: string }) => {
              if (!result.ok) {
                ctx.log("error", `Transport cycle_complete announcement failed: ${result.error}`);
              }
            }).catch((err: Error) => {
              ctx.log("error", `Transport cycle_complete announcement error: ${err.message}`);
            });
          }
        }
        
        if (bot.shouldStopAfterCycle()) {
          bot.clearStopAfterCycle();
          bot.initiateStop();
          await ctx.sleep(5000);
          return;
        }
        
        await ctx.sleep(15000);
        continue;
      }

      await ensureUndocked(ctx);
      state.status = "in_transit";
      saveTransportState(state);
    }

     // Safety / upkeep
     await tryRefuel(ctx, { homeSystem: settings.homeSystem });
     await repairShip(ctx);
    ctx.log("transport", `Loop iteration complete, sleeping 5s`);
    await ctx.sleep(5000);
  }
};

