import type { RoutineContext } from "../bot.js";
import { mapStore } from "../mapstore.js";
import { navigateToSystem, ensureUndocked, ensureFueled } from "./common.js";
import {
  planFrontierRoute,
  type FrontierTravelConfig,
  type FrontierRoutePlan,
} from "./frontierPlanner.js";
import { executePathfinderJumpToBearing } from "./pathfinder.js";

export {
  planFrontierRoute,
  buildFrontierTravelConfig,
  type FrontierTravelConfig,
  type FrontierRoutePlan,
} from "./frontierPlanner.js";

export interface FrontierNavOpts {
  fuelThresholdPct: number;
  hullThresholdPct: number;
  skipBlacklist?: boolean;
  ignoreBlacklistWhenCloaked?: boolean;
  /** Systems that must not be transited (frontier already removed when unlocked). */
  blacklist?: string[];
  [key: string]: unknown;
}

/** One hop across a frontier wormhole: jump the entrance POI in `fromSystem` to reach `toSystem`. */
export interface WormholeHop {
  poiId: string;
  fromSystem: string;
  toSystem: string;
}

/**
 * Find a directed chain of frontier wormholes from `from` to `to` using the
 * wormhole records explorers persist in the map.
 *
 * Each stored record lives on the system the wormhole POI is in
 * (`exit_system_id`) and points at the far side (`destination_system_id`); the
 * POI to jump is `exit_poi_id`. Records are directed, so a two-way wormhole
 * only yields a path in a given direction when a record exists for that side.
 * Returns null when no chain is known.
 */
export function findWormholePath(from: string, to: string): WormholeHop[] | null {
  const fromKey = (from || "").toLowerCase();
  const toKey = (to || "").toLowerCase();
  if (!fromKey || !toKey || fromKey === toKey) return null;

  // Build adjacency: fromSystem -> list of hops.
  const adjacency = new Map<string, WormholeHop[]>();
  for (const wh of mapStore.getActiveWormholes()) {
    const fromSys = (wh.exit_system_id || "").toLowerCase();
    const toSys = (wh.destination_system_id || "").toLowerCase();
    const poiId = wh.exit_poi_id;
    if (!fromSys || !toSys || !poiId) continue;
    if (fromSys === toSys) continue;
    const list = adjacency.get(fromSys) || [];
    list.push({ poiId, fromSystem: wh.exit_system_id, toSystem: wh.destination_system_id });
    adjacency.set(fromSys, list);
  }

  const visited = new Set<string>([fromKey]);
  const queue: Array<{ system: string; path: WormholeHop[] }> = [{ system: fromKey, path: [] }];
  while (queue.length > 0) {
    const { system, path } = queue.shift()!;
    for (const hop of adjacency.get(system) || []) {
      const nextKey = hop.toSystem.toLowerCase();
      if (visited.has(nextKey)) continue;
      const nextPath = [...path, hop];
      if (nextKey === toKey) return nextPath;
      visited.add(nextKey);
      queue.push({ system: nextKey, path: nextPath });
    }
  }
  return null;
}

/**
 * Traverse a chain of frontier wormholes (travel to each `wh_` POI, then jump it).
 * Returns true when the ship ends up in `target`.
 */
async function hopWormholePath(
  ctx: RoutineContext,
  path: WormholeHop[],
  opts: FrontierNavOpts,
): Promise<boolean> {
  const { bot } = ctx;
  for (const hop of path) {
    if (bot.state !== "running") return false;
    await bot.refreshLocation();
    if ((bot.system || "").toLowerCase() === hop.toSystem.toLowerCase()) continue;

    const fueled = await ensureFueled(ctx, opts.fuelThresholdPct, { skipBlacklist: opts.skipBlacklist });
    if (!fueled) {
      ctx.log("error", `[frontier] Cannot secure fuel for wormhole jump to ${hop.toSystem}`);
      return false;
    }

    await ensureUndocked(ctx);
    ctx.log("travel", `[frontier] Wormhole ${hop.fromSystem} -> ${hop.toSystem} via ${hop.poiId}`);
    const travelResp = await bot.exec("travel", { target_poi: hop.poiId });
    if (travelResp.error && !travelResp.error.message.toLowerCase().includes("already")) {
      ctx.log("error", `[frontier] Failed to reach wormhole ${hop.poiId}: ${travelResp.error.message}`);
      return false;
    }
    const jumpResp = await bot.exec("jump", { target_poi: hop.poiId });
    if (jumpResp.error) {
      ctx.log("error", `[frontier] Wormhole jump ${hop.poiId} failed: ${jumpResp.error.message}`);
      return false;
    }
    await bot.refreshLocation();
    if ((bot.system || "").toLowerCase() !== hop.toSystem.toLowerCase()) {
      ctx.log(
        "error",
        `[frontier] Wormhole jump landed in ${bot.system || "unknown"}, expected ${hop.toSystem}`,
      );
      return false;
    }
  }
  return true;
}

/** Rough seconds charged per frontier-wormhole hop when comparing route times. */
const WORMHOLE_HOP_SECONDS = 120;

/** Estimated travel time (seconds) for a {@link FrontierRoutePlan}. */
function planSeconds(
  plan: FrontierRoutePlan,
  from: string,
  to: string,
  blacklist: string[],
  jumpSeconds: number = 60,
): number {
  if (plan.kind === "pathfinder") {
    return plan.mainJumps * jumpSeconds + plan.jumpSeconds + plan.frontierJumps * jumpSeconds;
  }
  if (plan.kind === "wormhole") {
    return Math.max(1, plan.route.length - 1) * WORMHOLE_HOP_SECONDS;
  }
  if (plan.kind === "normal") {
    const route = mapStore.findRoute(from, to, blacklist);
    return route && route.length > 1 ? (route.length - 1) * jumpSeconds : 0;
  }
  return Number.POSITIVE_INFINITY;
}

/**
 * Navigate to `target` across the frontier gap, picking the lowest-time option
 * between a known frontier-wormhole chain and the Pathfinder/gate route, with
 * automatic fallback to the other when the chosen one fails (e.g. a wormhole
 * that collapsed mid-trip). Same-side travel is delegated straight to
 * {@link travelToSystemSmart}. Use this when the caller has opted into frontier
 * travel.
 */
export async function travelToFrontierSmart(
  ctx: RoutineContext,
  target: string,
  opts: FrontierNavOpts,
  cfg: FrontierTravelConfig,
): Promise<boolean> {
  const { bot } = ctx;
  if (!target) return false;

  await bot.refreshLocation();
  if ((bot.system || "").toLowerCase() === target.toLowerCase()) return true;

  const blacklist = Array.isArray(opts.blacklist) ? opts.blacklist : [];
  const from = bot.system || "";

  // Same side of the main/frontier gap — no crossing needed.
  if (mapStore.isFrontierSystem(from) === mapStore.isFrontierSystem(target)) {
    return travelToSystemSmart(ctx, target, opts, cfg);
  }

  const wormholePath = findWormholePath(from, target);
  const pfPlan = planFrontierRoute(from, target, blacklist, cfg);
  const jumpSeconds = cfg.jumpSeconds ?? 60;
  const pfSeconds = planSeconds(pfPlan, from, target, blacklist, jumpSeconds);
  const whSeconds =
    wormholePath && wormholePath.length > 0
      ? wormholePath.length * WORMHOLE_HOP_SECONDS
      : Number.POSITIVE_INFINITY;

  const preferWormhole =
    !!wormholePath && wormholePath.length > 0 && whSeconds <= pfSeconds;

  if (preferWormhole) {
    ctx.log(
      "travel",
      `[frontier] Wormhole chain (~${whSeconds}s) beats pathfinder/gate (~${Number.isFinite(pfSeconds) ? pfSeconds + "s" : "n/a"}) — using wormhole`,
    );
    if (await hopWormholePath(ctx, wormholePath, opts)) return true;
    ctx.log("warn", "[frontier] Wormhole chain failed (collapsed?) — falling back to pathfinder/gate route");
    await bot.refreshLocation();
    if ((bot.system || "").toLowerCase() === target.toLowerCase()) return true;
    return travelToSystemSmart(ctx, target, opts, cfg);
  }

  ctx.log(
    "travel",
    `[frontier] Pathfinder/gate route (~${Number.isFinite(pfSeconds) ? pfSeconds + "s" : "n/a"}) beats wormhole (~${Number.isFinite(whSeconds) ? whSeconds + "s" : "n/a"})`,
  );
  if (await travelToSystemSmart(ctx, target, opts, cfg)) return true;

  // Escape hatch: the wormhole may still be open even though the Pathfinder
  // plan could not be flown (e.g. no drive, or the crossing exceeded limits).
  if (wormholePath && wormholePath.length > 0) {
    ctx.log("warn", "[frontier] Smart route failed — trying frontier wormhole chain as a fallback");
    await bot.refreshLocation();
    if ((bot.system || "").toLowerCase() === target.toLowerCase()) return true;
    if (await hopWormholePath(ctx, wormholePath, opts)) return true;
  }
  return false;
}

/** Jump along a pre-computed list of systems (skipping the first, assumed current). */
async function hopAlongPath(
  ctx: RoutineContext,
  path: string[],
  opts: FrontierNavOpts,
): Promise<boolean> {
  const { bot } = ctx;
  for (let i = 1; i < path.length; i++) {
    if (bot.state !== "running") return false;
    const hop = path[i];
    await bot.refreshLocation();
    if ((bot.system || "").toLowerCase() === hop.toLowerCase()) continue;
    const ok = await navigateToSystem(ctx, hop, { ...opts, allowWormholes: false });
    if (!ok) {
      ctx.log("error", `[frontier] Failed to jump within frontier to ${hop}`);
      return false;
    }
    await bot.refreshLocation();
  }
  return true;
}

/** Toggle the ship's cloak. Returns true on success (or if already in that state). */
async function setCloak(ctx: RoutineContext, enable: boolean): Promise<boolean> {
  const { bot } = ctx;
  if (!!bot.isCloaked === enable) return true;
  try {
    const resp = await bot.exec("cloak", { enable });
    if (resp.error) {
      ctx.log("warn", `[frontier] Failed to ${enable ? "enable" : "disable"} cloak: ${resp.error.message}`);
      return false;
    }
    bot.isCloaked = enable;
    ctx.log("travel", `[frontier] Cloak ${enable ? "enabled" : "disabled"}`);
    return true;
  } catch (e) {
    ctx.log("warn", `[frontier] Cloak toggle failed: ${e}`);
    return false;
  }
}

/** Top up fuel before a pathfinder crossing when a station is reachable (main network only). */
async function ensurePathfinderFuel(
  ctx: RoutineContext,
  opts: FrontierNavOpts,
): Promise<void> {
  const { bot } = ctx;
  const fuelFloor = Math.max(opts.fuelThresholdPct, 60);
  await bot.refreshLocation();
  const sys = bot.system || "";
  const pct = bot.maxFuel > 0 ? (bot.fuel / bot.maxFuel) * 100 : 100;
  // No fuel stations in the Frontier — a crossing must be fuelled from the main side.
  if (mapStore.isFrontierSystem(sys)) {
    if (pct < fuelFloor) {
      ctx.log("warn", `[frontier] Low fuel (${Math.round(pct)}%) for a pathfinder crossing — attempting anyway`);
    }
    return;
  }
  if (pct < fuelFloor) {
    await ensureFueled(ctx, fuelFloor, { skipBlacklist: opts.skipBlacklist });
  }
}

async function executePathfinderRoute(
  ctx: RoutineContext,
  target: string,
  opts: FrontierNavOpts,
  plan: Extract<FrontierRoutePlan, { kind: "pathfinder" }>,
): Promise<boolean> {
  const { bot } = ctx;
  // Main-network legs may use permanent main-to-main wormholes (fast shortcuts
  // the explorers keep updated). Frontier wormholes are excluded inside routing.
  const mainOpts: FrontierNavOpts = { ...opts, allowWormholes: true };

  if (plan.outbound) {
    // main -> hub (normal jumps)
    await bot.refreshLocation();
    if ((bot.system || "").toLowerCase() !== plan.hub.toLowerCase()) {
      ctx.log("travel", `[frontier] Staging via main hub ${plan.hubName} (${plan.hub}) — ${plan.mainJumps} jump(s)`);
      const okHub = await navigateToSystem(ctx, plan.hub, mainOpts);
      if (!okHub) {
        ctx.log("error", `[frontier] Failed to reach staging hub ${plan.hubName}`);
        return false;
      }
    }

    // hub -> frontier entry (pathfinder jump)
    await ensurePathfinderFuel(ctx, opts);
    // Nothing in the void can see or attack us — drop the cloak for the flight
    // (it only burns fuel out here) and restore it once we land.
    const wasCloaked = bot.isCloaked;
    if (wasCloaked) await setCloak(ctx, false);
    await ensureUndocked(ctx);
    ctx.log(
      "travel",
      `[frontier] Pathfinder jump ${plan.hubName} -> ${plan.entryName} (${plan.entry}) at ${plan.bearing.toFixed(2)}°`,
    );
    const jump = await bot.performPathfinderJump(plan.entry);
    if (wasCloaked) await setCloak(ctx, true);
    await bot.refreshLocation();
    if (!jump.success || (bot.system || "").toLowerCase() !== plan.entry.toLowerCase()) {
      ctx.log(
        "error",
        `[frontier] Pathfinder jump to ${plan.entryName} failed (now at ${bot.system || "unknown"})`,
      );
      return false;
    }

    // entry -> target through the frontier group (regular jumps, reversed path)
    const inbound = plan.frontierPath.slice().reverse();
    return hopAlongPath(ctx, inbound, opts);
  }

  // return: frontier -> entry (regular jumps), entry -> hub (pathfinder), hub -> target (normal)
  const okEntry = await hopAlongPath(ctx, plan.frontierPath, opts);
  if (!okEntry) {
    ctx.log("error", `[frontier] Failed to reach frontier entry ${plan.entryName} for return`);
    return false;
  }

  await ensurePathfinderFuel(ctx, opts);
  // Drop the cloak for the void crossing, restore it after landing.
  const wasCloaked = bot.isCloaked;
  if (wasCloaked) await setCloak(ctx, false);
  await ensureUndocked(ctx);
  ctx.log(
    "travel",
    `[frontier] Return pathfinder jump ${plan.entryName} -> ${plan.hubName} (${plan.hub}) at ${plan.bearing.toFixed(2)}°`,
  );
  const jump = await bot.performPathfinderJump(plan.hub);
  if (wasCloaked) await setCloak(ctx, true);
  await bot.refreshLocation();
  if (!jump.success || (bot.system || "").toLowerCase() !== plan.hub.toLowerCase()) {
    ctx.log(
      "error",
      `[frontier] Return pathfinder jump to ${plan.hubName} failed (now at ${bot.system || "unknown"})`,
    );
    return false;
  }

  await bot.refreshLocation();
  if ((bot.system || "").toLowerCase() === target.toLowerCase()) return true;
  return navigateToSystem(ctx, target, mainOpts);
}

/**
 * Ask the live server whether a normal jump-gate route to `target` exists.
 *
 * The local map can lag behind the game world: a faction jump gate may be
 * active in-game before the connection is recorded in map.json. `find_route`
 * knows about active gates, so consulting it prevents an unnecessary
 * Pathfinder crossing (5x fuel, multi-minute flight) when a free gate route is
 * available. Temporary wormholes are rejected — the bot cannot traverse them
 * without unlocking the wormhole POI.
 */
async function serverHasJumpGateRoute(
  ctx: RoutineContext,
  target: string,
  blacklist: string[],
  maxJumps: number,
): Promise<boolean> {
  const { bot } = ctx;
  try {
    const resp = await bot.exec("find_route", { target_system: target });
    if (resp.error) {
      ctx.log("debug", `[frontier] Server route check for ${target} failed: ${resp.error.message}`);
      return false;
    }
    const data = resp.result as {
      found?: boolean;
      route?: Array<{ system_id: string; via_wormhole?: boolean }>;
      total_jumps?: number;
    } | null;
    if (!data?.found || !Array.isArray(data.route) || data.route.length <= 1) {
      ctx.log("debug", `[frontier] Server has no jump-gate route to ${target}`);
      return false;
    }
    if (data.route.some((seg) => seg.via_wormhole === true)) {
      ctx.log("debug", `[frontier] Server route to ${target} uses a wormhole — not usable`);
      return false;
    }
    const bl = new Set(blacklist.map((s) => s.toLowerCase()));
    const blocked = data.route.slice(1).find((seg) => bl.has((seg.system_id || "").toLowerCase()));
    if (blocked) {
      ctx.log("debug", `[frontier] Server route to ${target} passes through blacklisted ${blocked.system_id}`);
      return false;
    }
    const jumps = typeof data.total_jumps === "number" ? data.total_jumps : data.route.length - 1;
    if (jumps > maxJumps) {
      ctx.log("debug", `[frontier] Server route to ${target} is ${jumps} jumps (limit ${maxJumps})`);
      return false;
    }
    return true;
  } catch (e) {
    ctx.log("debug", `[frontier] Server route check for ${target} threw: ${e}`);
    return false;
  }
}

/**
 * Navigate to `target`, transparently bridging the frontier gap with a
 * Pathfinder Drive when needed. Falls back to plain navigation for same-side
 * travel or when no frontier route is available.
 */
export async function travelToSystemSmart(
  ctx: RoutineContext,
  target: string,
  opts: FrontierNavOpts,
  cfg: FrontierTravelConfig,
): Promise<boolean> {
  const { bot } = ctx;
  if (!target) return false;

  await bot.refreshLocation();
  if ((bot.system || "").toLowerCase() === target.toLowerCase()) {
    await bot.refreshLocation();
    return true;
  }

  const blacklist = Array.isArray(opts.blacklist) ? opts.blacklist : [];
  const from = bot.system;
  if (!from) return navigateToSystem(ctx, target, opts);

  const plan = planFrontierRoute(from, target, blacklist, cfg);

  if (plan.kind === "normal") {
    const ok = await navigateToSystem(ctx, target, opts);
    if (ok) return true;
    // Normal navigation failed — no jump-gate route exists between these
    // same-side systems. Fall through to the Pathfinder fallback below so a
    // crossing can be attempted instead of returning failure.
    ctx.log("warn", `[frontier] No normal route to ${target} — falling through to Pathfinder fallback`);
  }

  if (plan.kind === "wormhole") {
    ctx.log(
      "travel",
      `[frontier] Using wormhole shortcut to ${target} (${plan.route.length - 1} jump(s), <= ${cfg.jumpThreshold})`,
    );
    const ok = await navigateToSystem(ctx, target, { ...opts, allowWormholes: true });
    if (ok) return true;
    if (!cfg.enabled) return false;
    ctx.log("warn", "[frontier] Wormhole route failed — falling back to a Pathfinder crossing");
    await bot.refreshLocation();
  }

  // Pathfinder fallback (also covers the initial "unreachable" case). Ignore the
  // wormhole option here — otherwise a failed wormhole route would just be
  // re-selected forever ("route changed — aborting").
  const current = bot.system || from;
  const pfCfg: FrontierTravelConfig = { ...cfg, jumpThreshold: -1 };
  let pfPlan = planFrontierRoute(current, target, blacklist, pfCfg);

  // If nothing is reachable within the configured limits, relax them so we can
  // always find a crossing home instead of getting stranded in the frontier.
  // Also relax when crossing TO a frontier system (e.g. POI ambush) if the
  // initial plan failed due to limits — the map may not be fully loaded yet.
  const fromFrontier = mapStore.isFrontierSystem(from);
  const toFrontier = mapStore.isFrontierSystem(target);
  const crossingFrontierGap = fromFrontier !== toFrontier;
  if (pfPlan.kind === "unreachable" && cfg.enabled && (crossingFrontierGap || !toFrontier)) {
    const relaxed = planFrontierRoute(current, target, blacklist, {
      ...pfCfg,
      maxJumps: Number.MAX_SAFE_INTEGER,
      maxJumpMinutes: Number.MAX_SAFE_INTEGER,
    });
    if (relaxed.kind === "pathfinder") {
      ctx.log("warn", "[frontier] No route within limits — using a relaxed (longer) crossing to avoid being stranded");
      pfPlan = relaxed;
    }
  }

  // The local map may not yet know about an active faction jump gate. Ask the
  // server before committing to a slow Pathfinder crossing.
  if (pfPlan.kind === "pathfinder" || pfPlan.kind === "unreachable") {
    if (await serverHasJumpGateRoute(ctx, target, blacklist, cfg.maxJumps)) {
      ctx.log(
        "travel",
        `[frontier] Server reports a jump-gate route to ${target} — using it instead of a Pathfinder crossing`,
      );
      return navigateToSystem(ctx, target, opts);
    }
  }

  if (pfPlan.kind === "pathfinder") {
    ctx.log(
      "travel",
      `[frontier] Pathfinder route to ${target}: hub=${pfPlan.hubName}, entry=${pfPlan.entryName}, main=${pfPlan.mainJumps}j, frontier=${pfPlan.frontierJumps}j, total=${pfPlan.totalJumps}j (limit ${cfg.maxJumps}), jump=${Math.round(pfPlan.jumpSeconds / 60)}min (limit ${cfg.maxJumpMinutes}min), outbound=${pfPlan.outbound}`,
    );
    return executePathfinderRoute(ctx, target, opts, pfPlan);
  }

  if (pfPlan.kind === "normal") {
    // Same-side systems with no normal route between them (e.g. two Frontier
    // systems in different pockets). Chain two independent Pathfinder crossings
    // via the main network: current -> exit hub (return mode), then entry hub
    // -> target (outbound mode). Each leg uses planFrontierRoute's own safe
    // bearing selection so the exit hub and entry hub are chosen independently
    // based on what is actually safe and cheap — never a raw "nearest by
    // distance" pick that could strand the ship.
    if (cfg.enabled && fromFrontier && toFrontier) {
      ctx.log("warn", `[frontier] Same-side frontier systems with no normal route — chaining Pathfinder crossings via main network`);

      await bot.refreshLocation();
      const currentSysId = bot.system || from;
      const currentSys = mapStore.getSystem(currentSysId);
      if (!currentSys?.position) {
        ctx.log("error", `[frontier] Cannot determine current position — cannot chain Pathfinder crossings`);
        return false;
      }

      // ── Crossing 1: exit current's frontier pocket → main hub ──
      const exit = findBestPathfinderExit(currentSysId, blacklist);
      if (!exit) {
        ctx.log("error", `[frontier] No safe Pathfinder exit from ${currentSysId} — cannot reach ${target}`);
        return false;
      }

      const exitReached = await navigateToSystem(ctx, exit.entry, opts);
      if (!exitReached) {
        ctx.log("error", `[frontier] Could not reach exit POI ${exit.entry} — cannot reach ${target}`);
        return false;
      }

      await bot.refreshLocation();
      await bot.refreshShipMods();
      if (!bot.hasPathfinderDrive) {
        ctx.log("error", `[frontier] Pathfinder Drive no longer fitted`);
        return false;
      }
      const exitSys = mapStore.getSystem(exit.entry);
      const exitJump = await executePathfinderJumpToBearing(ctx, exit.bearing, exitSys?.position ?? null, {
        waitForCompletion: true,
        targetSystemId: exit.hub,
      });
      if (!exitJump.success) {
        ctx.log("error", `[frontier] Pathfinder exit jump from ${exit.entry} to ${exit.hub} failed`);
        return false;
      }
      await bot.refreshLocation();
      if ((bot.system || "").toLowerCase() === target.toLowerCase()) return true;

      // ── Crossing 2: main hub → enter target's frontier pocket ──
      const entry = findBestPathfinderEntry(target, blacklist);
      if (!entry) {
        ctx.log("error", `[frontier] No safe Pathfinder entry to ${target} — cannot reach`);
        return false;
      }

      if ((bot.system || "").toLowerCase() !== entry.hub.toLowerCase()) {
        const hubReached = await navigateToSystem(ctx, entry.hub, { ...opts, allowWormholes: true });
        if (!hubReached) {
          ctx.log("error", `[frontier] Could not reach entry hub ${entry.hub} — cannot reach ${target}`);
          return false;
        }
      }

      await bot.refreshLocation();
      await bot.refreshShipMods();
      if (!bot.hasPathfinderDrive) {
        ctx.log("error", `[frontier] Pathfinder Drive no longer fitted`);
        return false;
      }
      const entryHubSys = mapStore.getSystem(entry.hub);
      const entryJump = await executePathfinderJumpToBearing(ctx, entry.bearing, entryHubSys?.position ?? null, {
        waitForCompletion: true,
        targetSystemId: entry.entry,
      });
      if (!entryJump.success) {
        ctx.log("error", `[frontier] Pathfinder entry jump from ${entry.hub} to ${entry.entry} failed`);
        return false;
      }
      await bot.refreshLocation();

      // Navigate normally within frontier from entry POI to target.
      return navigateToSystem(ctx, target, opts);
    }
    return navigateToSystem(ctx, target, opts);
  }

  // No Pathfinder Drive — fall back to normal navigation (may still work for
  // non-frontier edge cases).
  if (!cfg.enabled) {
    return navigateToSystem(ctx, target, opts);
  }

  ctx.log("error", `[frontier] ${pfPlan.kind === "unreachable" ? pfPlan.reason : "route changed"} — aborting frontier travel`);
  return false;
}

/** Best (entry POI, main hub, bearing) for pathfinder-exiting a frontier system's pocket. */
function findBestPathfinderExit(
  systemId: string,
  blacklist: string[],
): { entry: string; hub: string; bearing: number; cost: number } | null {
  const component = getFrontierComponent(systemId);
  let best: { entry: string; hub: string; bearing: number; cost: number } | null = null;
  for (const entryId of component) {
    const entrySys = mapStore.getSystem(entryId);
    if (!entrySys?.position) continue;
    const frontierPath = mapStore.findRoute(systemId, entryId, blacklist);
    if (!frontierPath) continue;
    const frontierJumps = Math.max(0, frontierPath.length - 1);
    const hubs = getNearestMainHubs(entrySys.position.x, entrySys.position.y, blacklist, 80);
    for (const hub of hubs) {
      const safe = mapStore.computeSafePathfinderBearing(entryId, hub.id);
      if (!safe || !safe.safe) continue;
      const jumpTicks = safe.landing?.ticks ?? Math.ceil(hub.distance / 10);
      const cost = frontierJumps * 60 + jumpTicks * 10;
      if (!best || cost < best.cost) {
        best = { entry: entryId, hub: hub.id, bearing: safe.bearing, cost };
      }
    }
  }
  return best;
}

/** Best (main hub, entry POI, bearing) for pathfinder-entering a frontier system's pocket. */
function findBestPathfinderEntry(
  targetSystemId: string,
  blacklist: string[],
): { entry: string; hub: string; bearing: number; cost: number } | null {
  const component = getFrontierComponent(targetSystemId);
  let best: { entry: string; hub: string; bearing: number; cost: number } | null = null;
  for (const entryId of component) {
    const entrySys = mapStore.getSystem(entryId);
    if (!entrySys?.position) continue;
    const frontierPath = mapStore.findRoute(entryId, targetSystemId, blacklist);
    if (!frontierPath) continue;
    const frontierJumps = Math.max(0, frontierPath.length - 1);
    const hubs = getNearestMainHubs(entrySys.position.x, entrySys.position.y, blacklist, 80);
    for (const hub of hubs) {
      const safe = mapStore.computeSafePathfinderBearing(hub.id, entryId);
      if (!safe || !safe.safe) continue;
      const jumpTicks = safe.landing?.ticks ?? Math.ceil(hub.distance / 10);
      const cost = frontierJumps * 60 + jumpTicks * 10;
      if (!best || cost < best.cost) {
        best = { entry: entryId, hub: hub.id, bearing: safe.bearing, cost };
      }
    }
  }
  return best;
}

/** Collect the frontier component (regular-connection reachable) containing `start`. */
function getFrontierComponent(start: string): string[] {
  const startKey = start.toLowerCase();
  const seen = new Set<string>([startKey]);
  const queue: string[] = [startKey];
  const out: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    out.push(cur);
    for (const conn of mapStore.getConnections(cur)) {
      const id = (conn.system_id || "").toLowerCase();
      if (!id || seen.has(id)) continue;
      if (!mapStore.isFrontierSystem(id)) continue;
      seen.add(id);
      queue.push(id);
    }
  }
  return out;
}

/** Nearest main-network systems to a point, closest first. */
function getNearestMainHubs(
  x: number,
  y: number,
  blacklist: string[],
  limit: number,
): { id: string; name: string; x: number; y: number; distance: number }[] {
  const bl = new Set(blacklist.map((s) => s.toLowerCase()));
  const out: { id: string; name: string; x: number; y: number; distance: number }[] = [];
  for (const sys of mapStore.getSystems()) {
    if (!sys.position || typeof sys.position.x !== "number" || typeof sys.position.y !== "number") continue;
    if (mapStore.isFrontierSystem(sys.id) && !mapStore.isFrontierSystemJumpGateReachable?.(sys.id)) continue;
    if (bl.has(sys.id.toLowerCase())) continue;
    const dx = sys.position.x - x;
    const dy = sys.position.y - y;
    out.push({ id: sys.id, name: sys.name || sys.id, x: sys.position.x, y: sys.position.y, distance: Math.sqrt(dx * dx + dy * dy) });
  }
  out.sort((a, b) => a.distance - b.distance);
  return out.slice(0, limit);
}