import type { Routine, RoutineContext } from "../bot.js";
import { isConnectionError } from "../connection.js";
import { getEffectiveSystemBlacklist } from "../web/server.js";
import {
  getSystemInfo,
  ensureDocked,
  navigateToSystem,
  findStation,
  isStationPoi,
  isUsableFuelStation,
  ensureFueled,
  readSettings,
  checkAndFleeFromBattle,
  repairShip,
  waitForTransitCompletion,
  relearnLocation,
  findNearestSystemWithRouteToTarget,
} from "./common.js";
import { fleetStatus, isFleetLeader } from "./fleet.js";

async function hasCloakingModule(ctx: RoutineContext, cachedModules?: unknown[]): Promise<boolean> {
  const { bot } = ctx;
  let modules: unknown[];

  if (cachedModules && cachedModules.length > 0) {
    modules = cachedModules;
  } else {
    const shipResp = await bot.exec("get_ship");
    if (shipResp.error || !shipResp.result) return false;
    const shipData = shipResp.result as Record<string, unknown>;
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
    ctx.log("travel", "Bot is already cloaked - no action needed");
    // Cloaking always undocks the ship — keep the local flag in sync.
    bot.docked = false;
    return true;
  }

  const hasCloak = await hasCloakingModule(ctx, cachedModules);
  if (!hasCloak) {
    ctx.log("travel", "No cloaking module detected - cannot enable cloak");
    return false;
  }

  ctx.log("travel", "Enabling cloaking module for return journey...");
  const resp = await bot.exec("cloak", { enable: true });
  if (resp.error) {
    const msg = resp.error.message.toLowerCase();
    if (!msg.includes("already cloaked") && !msg.includes("already_cloaked")) {
      ctx.log("warn", `Failed to enable cloak: ${resp.error.message}`);
      return false;
    }
    // Server reports we're already cloaked — treat as success and sync state.
    bot.isCloaked = true;
    bot.docked = false;
    return true;
  }

  // Cloaking always undocks the ship — clear the stale docked flag so a later
  // ensureDocked() actually re-docks instead of believing we're still docked.
  bot.isCloaked = true;
  bot.docked = false;
  ctx.log("travel", "Cloaking enabled successfully");
  return true;
}

/**
 * Decloak (if currently cloaked) and wait for the cloak mutation to fully
 * resolve before returning. Cloaking/decloaking is a server mutation that takes
 * one tick to apply; issuing `dock` immediately after `decloak` is rejected with
 * "action is already pending", and the local `docked` flag is stale (decloaking
 * undocks the ship). We refresh status and poll until the cloak state settles so
 * the caller's subsequent dock decision / dock command is accurate.
 */
async function decloakAndSettle(ctx: RoutineContext): Promise<boolean> {
  const { bot } = ctx;
  if (!bot.isCloaked) return true;

  ctx.log("travel", "Decloaking before docking at home station...");
  const resp = await bot.exec("cloak", { enable: false });
  if (resp.error) {
    const msg = resp.error.message.toLowerCase();
    if (!msg.includes("already") && !msg.includes("cloaked")) {
      ctx.log("warn", `Failed to decloak: ${resp.error.message}`);
      return false;
    }
  }

  // Wait for the 1-tick decloak mutation to resolve, refreshing so the local
  // isCloaked/docked flags reflect reality before the caller issues dock.
  for (let attempt = 0; attempt < 3; attempt++) {
    await ctx.sleep(2000);
    await bot.refreshStatus();
    if (!bot.isCloaked) break;
  }
  // Decloaking undocks the ship — clear the stale flag so ensureDocked() re-docks.
  bot.docked = false;
  return true;
}

// ── Settings ─────────────────────────────────────────────────

/**
 * Get return_home settings for a bot.
 * Per-bot homeSystem/homeStation override global defaults.
 */
function getReturnHomeSettings(username?: string): {
  homeSystem: string;
  homeStation: string;
  refuelThreshold: number;
  enableCloak: boolean;
  decloakBeforeDock: boolean;
  ignoreBlacklist: boolean;
} {
  const all = readSettings();
  const globalDefaults = all.return_home || {};
  const botOverrides = username ? (all[username] || {}) : {};

  return {
    homeSystem: (botOverrides.homeSystem as string) || (globalDefaults.homeSystem as string) || "sol",
    homeStation: (botOverrides.homeStation as string) || (globalDefaults.homeStation as string) || "",
    refuelThreshold: (botOverrides.refuelThreshold as number) ?? (globalDefaults.refuelThreshold as number) ?? 50,
    enableCloak: (botOverrides.enableCloak as boolean) ?? (globalDefaults.enableCloak as boolean) ?? true,
    decloakBeforeDock: (botOverrides.decloakBeforeDock as boolean) ?? (globalDefaults.decloakBeforeDock as boolean) ?? false,
    ignoreBlacklist: (botOverrides.ignoreBlacklist as boolean) ?? (globalDefaults.ignoreBlacklist as boolean) ?? false,
  };
}

// ── Return Home routine ──────────────────────────────────────

/**
 * Return Home routine — navigates the bot back to its configured home base.
 * 
 * Flow:
 * 1. Read home system/station from settings (per-bot override > global default)
 * 2. If already at home station, log and exit
 * 3. Ensure fueled for the journey
 * 4. Navigate to home system via jump chain
 * 5. Travel to home station POI and dock
 * 6. Cancel the routine (return, don't loop)
 */
export const returnHomeRoutine: Routine = async function* (ctx: RoutineContext) {
  const { bot } = ctx;

  const routineParams = (bot as unknown as Record<string, unknown>).routineParams as Record<string, unknown> | undefined;

  // ── Fleet membership guard ───────────────────────────────────────────────
  // A non-leader member of a multi-bot fleet cannot move the ship — only the
  // leader's jump/travel commands move the fleet. Attempting to navigate from a
  // follower just fails (and can spam). Being in a fleet by yourself is fine
  // (you are the leader); we only stop when we're a follower in a fleet that
  // has other members.
  try {
    const status = await fleetStatus(ctx);
    if (status?.in_fleet && !isFleetLeader(status, bot.username)) {
      const leader = status.leader || "another member";
      const memberCount = Array.isArray(status.members) ? status.members.length : 0;
      ctx.log("system", `⛔ Return Home stopped — ${bot.username} is a follower in fleet "${status.fleet_id || "?"}" (${memberCount} member${memberCount !== 1 ? "s" : ""}) led by ${leader}. Only the fleet leader can move the ship, so this bot cannot return home on its own.`);
      return; // Cancel routine
    }
  } catch (err: unknown) {
    // Fleet status is best-effort — if it can't be read, don't block the routine.
    const msg = err instanceof Error ? err.message : String(err);
    ctx.log("debug", `Fleet status check failed (${msg}) — proceeding with return home`);
  }

  // Wait for any pending action from previous routine to clear
  // This is especially important for emergency return home scenarios
  yield "wait_idle";
  let waitAttempts = 0;
  while (waitAttempts < 5) {
    ctx.log("system", "Checking if ready to start (attempt " + (waitAttempts + 1) + "/5)...");
    try {
      await bot.refreshLocation();
      break; // Success — no pending action
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("action is already pending") || msg.includes("action_pending")) {
        ctx.log("system", "Previous action still pending — waiting 2s...");
        await new Promise(r => setTimeout(r, 2000));
        waitAttempts++;
      } else {
        // Other error — break and try to continue
        break;
      }
    }
  }

  // Check for ongoing transit (jump/travel) before starting
  yield "check_transit";
  await bot.refreshPOI();
  if (bot.inTransit) {
    ctx.log("travel", `Bot is already in transit (${bot.transitType}) - waiting for completion before return home`);
    const transitCompleted = await waitForTransitCompletion(ctx, 180);
    if (!transitCompleted) {
      ctx.log("error", "Transit did not complete within timeout - cannot start return home");
      return; // Cancel routine
    }
    // Refresh location after transit completes
    await bot.refreshLocation();
  }

  // Read settings
  const settings = getReturnHomeSettings(bot.username);
  const homeSystem = settings.homeSystem;
  const homeStation = settings.homeStation;
  const refuelThreshold = settings.refuelThreshold;
  const enableCloak = settings.enableCloak;
  const decloakBeforeDock = settings.decloakBeforeDock;
  const ignoreBlacklist = routineParams?.ignoreBlacklist === true || settings.ignoreBlacklist === true;

  if (!homeSystem) {
    ctx.log("error", "No home system configured — cannot return home");
    return; // Cancel routine
  }

  ctx.log("travel", `Return Home initiated — destination: ${homeStation || "any station"} in ${homeSystem}`);

  // If already at the destination, handle cloak/dock BEFORE re-enabling cloak
  await bot.refreshStatus();
  if (bot.system === homeSystem) {
    if (homeStation && bot.poi === homeStation) {
      if (bot.isCloaked && decloakBeforeDock) {
        await decloakAndSettle(ctx);
      }
      if (!bot.docked) {
        ctx.log("travel", "At home station but not docked — docking now...");
        const docked = await ensureDocked(ctx, true, 0, { targetStationId: homeStation, strictTarget: true });
        if (!docked) {
          ctx.log("error", "Failed to dock at home station — routine cancelled");
          return;
        }
      }
      ctx.log("travel", "Already at home station — routine complete");
      return;
    }
    if (!homeStation && bot.docked) {
      ctx.log("travel", "Already docked in home system — routine complete");
      return;
    }
  }

  // Enable cloaking if configured and module is available
  let isCloaked = bot.isCloaked;
  if (enableCloak && !isCloaked) {
    isCloaked = await enableCloakingIfPossible(ctx);
  }

  // Battle check before starting return home
  if (await checkAndFleeFromBattle(ctx, "return_home")) {
    ctx.log("combat", "Cannot return home while in battle — fleeing first");
    if (ctx.bot.isInBattle()) {
      ctx.log("error", "Still in battle after flee attempt — cannot return home now");
      return; // Cancel routine
    }
    ctx.log("combat", "Disengaged from battle — continuing return home");
  }

  // Check if already at home
  await bot.refreshStatus();
  if (bot.system === homeSystem) {
    if (homeStation && bot.poi === homeStation) {
      ctx.log("travel", "Already at home station — checking dock/repair status...");
      // The bot can be at the station POI but not docked (idle in orbit).
      // If so, dock it before treating the routine as complete.
      if (!bot.docked) {
        ctx.log("travel", "At home station but not docked — docking now...");
        const docked = await ensureDocked(ctx, true, 0, { targetStationId: homeStation, strictTarget: true });
        if (!docked) {
          ctx.log("error", "Failed to dock at home station — routine cancelled");
          return; // Cancel routine
        }
      }
      // Check and repair if needed before leaving
      const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
      if (hullPct < 95) {
        ctx.log("system", `Hull at ${hullPct}% — repairing before departure...`);
        await repairShip(ctx);
      }
      // Refuel if needed before journey
      const fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
      if (fuelPct < refuelThreshold) {
        ctx.log("system", `Fuel at ${fuelPct}% — refueling before departure...`);
        const { pois } = await getSystemInfo(ctx);
        const currentStation = pois.find(p => isStationPoi(p) && p.id === bot.poi && isUsableFuelStation(p.id, readSettings(), bot.system));
        if (currentStation) {
          await ensureFueled(ctx, refuelThreshold);
          await ensureDocked(ctx, true, 0, { strictTarget: true });
        } else {
          await ensureFueled(ctx, refuelThreshold);
        }
      }
      ctx.log("travel", "Already at home station — routine complete");
      return; // Cancel routine
    }
    if (!homeStation && bot.docked) {
      ctx.log("travel", "Already docked in home system — checking repair status...");
      // Check and repair if needed before leaving
      const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
      if (hullPct < 95) {
        ctx.log("system", `Hull at ${hullPct}% — repairing before departure...`);
        await repairShip(ctx);
      }
      // Refuel if needed before journey
      const fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
      if (fuelPct < refuelThreshold) {
        ctx.log("system", `Fuel at ${fuelPct}% — refueling before departure...`);
        const { pois } = await getSystemInfo(ctx);
        const currentStation = pois.find(p => isStationPoi(p) && p.id === bot.poi && isUsableFuelStation(p.id, readSettings(), bot.system));
        if (currentStation) {
          await ensureFueled(ctx, refuelThreshold);
          await ensureDocked(ctx, true, 0, { strictTarget: true });
        } else {
          await ensureFueled(ctx, refuelThreshold);
        }
      }
      ctx.log("travel", "Already docked in home system — routine complete");
      return; // Cancel routine
    }
  }

  // Check if at any station (not necessarily home) - repair and refuel before long journey
  if (bot.docked) {
    const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    if (hullPct < 95) {
      ctx.log("system", `Hull at ${hullPct}% — repairing before return journey...`);
      await repairShip(ctx);
    }
    const fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
    if (fuelPct < refuelThreshold) {
      ctx.log("system", `Fuel at ${fuelPct}% — refueling before return journey...`);
      const { pois } = await getSystemInfo(ctx);
      const currentStation = pois.find(p => isStationPoi(p) && p.id === bot.poi && isUsableFuelStation(p.id, readSettings(), bot.system));
      if (currentStation) {
       await ensureFueled(ctx, refuelThreshold);
       await ensureDocked(ctx, true, 0, { targetStationId: homeStation, strictTarget: true });
     } else {
       await ensureFueled(ctx, refuelThreshold);
     }
  }
  }

  // Ensure fueled before journey — use exact route fuel estimate
  yield "fuel_check";
  const fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
  let needsRefuel = fuelPct < refuelThreshold;
  try {
    const routeResp = await bot.exec("find_route", { target_system: homeSystem });
    if (!routeResp.error && routeResp.result && typeof routeResp.result === "object") {
      const r = routeResp.result as any;
      const est = r.estimated_fuel ?? 0;
      const avail = r.fuel_available ?? bot.fuel;
      // 0 fuel means no movement is possible at all — every jump and POI
      // travel costs at least 1 fuel. Even when the route estimate is 0
      // (e.g. same-system destination), the bot still needs ≥1 fuel to travel
      // to the station POI. Require max(est, 1) so 0 fuel always triggers refuel.
      const minFuel = Math.max(est, 1);
      if (avail >= minFuel) {
        needsRefuel = false;
        ctx.log("system", `Route fuel check: ${avail} available >= ${minFuel} needed — no refuel required`);
      } else {
        ctx.log("system", `Route needs ${minFuel - avail} more fuel — will refuel`);
      }
    }
  } catch {}
  if (needsRefuel) {
    ctx.log("system", `Fuel low (${fuelPct}%) — refueling before journey...`);
    
    // Try to refuel at current location if docked
    if (bot.docked) {
      const { pois } = await getSystemInfo(ctx);
      const currentStation = pois.find(p => isStationPoi(p) && p.id === bot.poi && isUsableFuelStation(p.id, readSettings(), bot.system));
      if (currentStation) {
        const ok = await ensureFueled(ctx, refuelThreshold);
        if (!ok) {
          ctx.log("warn", "Refuel failed (station empty?) — proceeding with current fuel for return trip");
        } else {
          await ensureDocked(ctx, true, 0, { strictTarget: true });
        }
      } else {
        // Not at approved station — use cargo cells directly
        await ensureFueled(ctx, refuelThreshold);
      }
    } else {
      // Dock only at approved fuel station or use cargo cells
      await ensureFueled(ctx, refuelThreshold);
    }
  }

  // Navigate to home system with retry logic for API timeouts
  yield "navigate";
  // Re-learn where we actually are before routing. After an EWS warp the cached
  // `bot.system` can be stale (library-backed bots only update it from push
  // events / a throttled get_status), which made find_route return routes that
  // do not start from the real system and the loop spammed "no route from
  // <old system>" thousands of times. get_status + get_poi + get_system give
  // the authoritative current system so we route from there.
  await relearnLocation(ctx);
  if (bot.system !== homeSystem) {
    ctx.log("travel", `Navigating to ${homeSystem}...`);

    // Pre-navigation battle check
    if (await checkAndFleeFromBattle(ctx, "return_home")) {
      ctx.log("error", "Battle detected before navigation - fleeing first");
      if (ctx.bot.isInBattle()) {
        ctx.log("error", "Still in battle after flee attempt — cannot continue");
        return; // Cancel routine
      }
      ctx.log("combat", "Disengaged from battle — continuing navigation");
    }

    // Bounded attempts with backoff. The old 9999-attempt tight loop could
    // hammer find_route thousands of times per minute when routing from a
    // stale system; a small cap + growing delay keeps the server safe while
    // still allowing plenty of retries for transient timeouts.
    const MAX_NAV_ATTEMPTS = 60;
    let navAttempts = 0;
    // Final battle check before navigation
    if (await checkAndFleeFromBattle(ctx, "return_home")) {
      ctx.log("combat", "Cannot navigate while in battle — fleeing first");
      if (ctx.bot.isInBattle()) {
        ctx.log("error", "Still in battle after flee attempt — cannot navigate");
        return; // Cancel routine
      }
      ctx.log("combat", "Disengaged from battle — continuing navigation");
    }

    let arrived = false;

    while (navAttempts < MAX_NAV_ATTEMPTS && bot.state === "running") {
      navAttempts++;
      // Re-learn position every attempt so an EWS warp / relocation mid-loop is
      // picked up immediately instead of routing from the old system.
      await relearnLocation(ctx);
      if (bot.system === homeSystem) {
        ctx.log("travel", `Position re-learned: already in ${homeSystem}`);
        arrived = true;
        break;
      }
      try {
        arrived = await navigateToSystem(ctx, homeSystem, {
          fuelThresholdPct: refuelThreshold,
          hullThresholdPct: 40,
          skipBlacklist: ignoreBlacklist,
          // Return Home is a manually-initiated "go to my home" routine: the home
          // system may be a frontier system reachable only via a wormhole. Always
          // use the server's find_route (which knows wormhole shortcuts the local
          // BFS can't follow) and accept wormhole hops (jump({target_system})
          // handles them per the API spec). The frontier blanket blacklist is
          // already exempted for this routine in getEffectiveSystemBlacklist.
          preferServerRoute: true,
          allowWormholes: true,
        });

        if (arrived) {
          ctx.log("travel", `Arrived in ${homeSystem}`);
          break;
        }

        // Navigation returned false - check if it was a timeout error
        ctx.log("warn", `Navigation attempt ${navAttempts}/${MAX_NAV_ATTEMPTS} failed`);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        const isTimeout = msg.includes("524") || msg.includes("timeout") || msg.includes("Timeout");
        // A dropped socket (server restart / network blip) is never fatal — the
        // dispatch layer pauses and resends, but if a connection error still
        // surfaces here we retry the same as a timeout instead of cancelling.
        const isConnectionLoss = isConnectionError(msg);

        ctx.log("error", `Navigation error (attempt ${navAttempts}/${MAX_NAV_ATTEMPTS}): ${msg}`);

        if (!isTimeout && !isConnectionLoss) {
          // Non-timeout, non-connection error - don't retry
          ctx.log("error", `Failed to reach ${homeSystem} — routine cancelled`);
          return;
        }
      }

      if (!arrived && navAttempts < MAX_NAV_ATTEMPTS) {
        // Backoff (2s, 4s, 6s ... capped at 30s) so a persistent failure can
        // never turn into a tight spam loop against the server.
        const waitTime = Math.min(30000, 2000 * navAttempts);
        ctx.log("travel", `Waiting ${waitTime / 1000}s before retry...`);
        await ctx.sleep(waitTime);
      }
    }

    if (!arrived) {
      // ── FALLBACK: Find nearest system with a route to target via galactic coordinates ──
      // Server route and local BFS both failed. Use our map's position data to find
      // the closest system that CAN reach the target, then navigate there first.
      ctx.log("travel", `Direct navigation to ${homeSystem} failed — searching for nearest system with a valid route via galactic coordinates...`);
      
      const blacklist = ignoreBlacklist ? [] : getEffectiveSystemBlacklist(bot);
      const fallback = await findNearestSystemWithRouteToTarget(bot.system, homeSystem, blacklist, true);
      
      if (fallback) {
        ctx.log("travel", `Found intermediate target: ${fallback.systemId} (${fallback.distance.toFixed(1)} GU away) — has ${fallback.route.length - 1} jump(s) to ${homeSystem}`);
        
        // Navigate to the intermediate system first
        const intermediateArrived = await navigateToSystem(ctx, fallback.systemId, {
          fuelThresholdPct: refuelThreshold,
          hullThresholdPct: 40,
          skipBlacklist: ignoreBlacklist,
          preferServerRoute: true,
          allowWormholes: true,
        });
        
        if (intermediateArrived) {
          ctx.log("travel", `Reached intermediate system ${fallback.systemId} — now navigating to ${homeSystem}...`);
          
          // Now try to navigate from intermediate to actual target
          const finalArrived = await navigateToSystem(ctx, homeSystem, {
            fuelThresholdPct: refuelThreshold,
            hullThresholdPct: 40,
            skipBlacklist: ignoreBlacklist,
            preferServerRoute: true,
            allowWormholes: true,
          });
          
          if (finalArrived) {
            ctx.log("travel", `Successfully reached ${homeSystem} via intermediate ${fallback.systemId}`);
            arrived = true;
          } else {
            ctx.log("error", `Failed to reach ${homeSystem} from intermediate ${fallback.systemId}`);
          }
        } else {
          ctx.log("error", `Failed to reach intermediate system ${fallback.systemId}`);
        }
      } else {
        ctx.log("error", `No intermediate system found with a route to ${homeSystem} — cannot navigate`);
      }
      
      if (!arrived) {
        ctx.log("error", `Failed to reach ${homeSystem} after ${MAX_NAV_ATTEMPTS} attempts — routine cancelled`);
        return; // Cancel routine
      }
    }
  }

  // Find and travel to home station
  yield "find_station";
  const { pois } = await getSystemInfo(ctx);
  
  let targetStation = null;
  
  if (homeStation) {
    // Look for specific home station — match by POI id OR base id (mobile
    // stations like mobile_capital/frontier_station are known by base_id).
    targetStation = pois.find(p =>
      isStationPoi(p) && (p.id === homeStation || p.base_id === homeStation)
    );
    if (!targetStation) {
      ctx.log("error", `Home station "${homeStation}" not found in ${homeSystem} — refusing to dock at an alternate`);
      return; // Cancel routine — do NOT fall back to a random station
    }
  } else {
    // Fallback: any station in the system (only when no specific home station configured)
    targetStation = findStation(pois);
  }

  if (!targetStation) {
    ctx.log("error", `No station found in ${homeSystem} — routine cancelled`);
    return; // Cancel routine
  }

  // Travel to station
  yield "travel_to_station";
  if (bot.poi !== targetStation.id) {
    ctx.log("travel", `Traveling to ${targetStation.name}...`);
    const travelResp = await bot.exec("travel", { target_poi: targetStation.id });
    if (travelResp.error && !travelResp.error.message.includes("already")) {
      ctx.log("error", `Travel to station failed: ${travelResp.error.message}`);
      return; // Cancel routine
    }
    // Verify travel succeeded by checking position
    await bot.refreshLocation();
    if (bot.poi !== targetStation.id) {
      ctx.log("error", `Travel to station failed: not at target ${targetStation.id} (currently at ${bot.poi})`);
      return; // Cancel routine
    }
  }

  // A ship cannot be both cloaked and docked, and `cloak` is a 1-tick mutation.
  // Decloak (if cloaked) and wait for the mutation to settle BEFORE docking so the
  // dock command isn't rejected with "action pending" and the docked flag is accurate.
  // Only do this when decloakBeforeDock is enabled; otherwise leave the cloak on
  // (e.g. to avoid fuel burn while docked, per the in-game patch).
  if (bot.isCloaked && decloakBeforeDock) {
    await decloakAndSettle(ctx);
  }

  // Dock at station (skip storage collection - return home doesn't need to manage items)
  // Refresh status first to ensure bot.docked is current before calling ensureDocked
  yield "dock";
  await bot.refreshStatus();
  const docked = await ensureDocked(ctx, true, 0, { targetStationId: homeStation, strictTarget: true });
  if (!docked) {
    ctx.log("error", "Failed to dock at home station — routine cancelled");
    return; // Cancel routine
  }

  // After docking at home, repair and refuel if needed
  await bot.refreshShip();
  const dockedHullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
  if (dockedHullPct < 95) {
    ctx.log("system", `Hull at ${dockedHullPct}% — repairing at home station...`);
    await repairShip(ctx);
  }
    const dockedFuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
  if (dockedFuelPct < refuelThreshold) {
    ctx.log("system", `Fuel at ${dockedFuelPct}% — refueling at home station...`);
    const { pois } = await getSystemInfo(ctx);
    const currentStation = pois.find(p => isStationPoi(p) && p.id === bot.poi && isUsableFuelStation(p.id, readSettings(), bot.system));
    if (currentStation) {
      await ensureFueled(ctx, refuelThreshold);
      await ensureDocked(ctx, true, 0, { strictTarget: true });
    } else {
      await ensureFueled(ctx, refuelThreshold);
    }
  }

  // Double-check: verify the bot is actually docked before ending the routine.
  // If not docked (e.g. dock call silently failed or bot got undocked), actually dock.
  await bot.refreshLocation();
  if (!bot.docked) {
    ctx.log("warn", "Double-check: bot is not docked after routine — re-attempting dock...");
    const MAX_DOCK_CHECK_ATTEMPTS = 3;
    let docked = false;
    for (let dockAttempt = 1; dockAttempt <= MAX_DOCK_CHECK_ATTEMPTS && !docked; dockAttempt++) {
      ctx.log("system", `Dock double-check attempt ${dockAttempt}/${MAX_DOCK_CHECK_ATTEMPTS}...`);
      docked = await ensureDocked(ctx, true, 0, { targetStationId: homeStation, strictTarget: true });
      if (!docked) {
        await bot.refreshLocation();
        if (bot.docked) {
          docked = true;
          break;
        }
        if (dockAttempt < MAX_DOCK_CHECK_ATTEMPTS) {
          await ctx.sleep(3000);
        }
      }
    }
    if (!docked) {
      ctx.log("error", "Double-check failed: bot could not be docked at home station — routine cancelled");
      return; // Cancel routine
    }

    // After successful re-dock, ensure repair/refuel completed
    await bot.refreshShip();
    const reDockedHullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    if (reDockedHullPct < 95) {
      ctx.log("system", `Hull at ${reDockedHullPct}% — repairing after re-dock...`);
      await repairShip(ctx);
    }
    const reDockedFuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
      if (reDockedFuelPct < refuelThreshold) {
       ctx.log("system", `Fuel at ${reDockedFuelPct}% — refueling after re-dock...`);
       await ensureFueled(ctx, refuelThreshold);
       await ensureDocked(ctx, true, 0, { targetStationId: homeStation, strictTarget: true });
     }
  }

  // Final status
  await bot.refreshLocation();
  ctx.log("travel", `Return Home complete — docked at ${bot.poi} in ${homeSystem}`);
  ctx.log("info", `Bot status: ${bot.credits} credits, ${bot.fuel}/${bot.maxFuel} fuel, ${bot.hull}/${bot.maxHull} hull`);

  // Routine complete — return to cancel it (no loop)
  return;
};
