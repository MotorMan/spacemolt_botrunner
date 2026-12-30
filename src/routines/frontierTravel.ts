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
  const mainOpts: FrontierNavOpts = { ...opts, allowWormholes: true, preferServerRoute: true };

  if (plan.outbound) {
    // main -> hub (normal jumps)
    await bot.refreshLocation();
    if ((bot.system || "").toLowerCase() !== plan.hub.toLowerCase()) {
      // Verify the staging hub is reachable via normal jump gates before
      // committing to a Pathfinder crossing. A stale wormhole record can
      // fabricate a non-existent edge (e.g. fumalsamakah -> redmarsh) that
      // the local BFS follows partway before failing with a permanent error.
      const hubRoute = await bot.exec("find_route", { target_system: plan.hub });
      const hubData = hubRoute.result as { found?: boolean; route?: Array<{ system_id: string }>; total_jumps?: number } | null;
      if (!hubData?.found || !Array.isArray(hubData.route) || hubData.route.length <= 1) {
        ctx.log(
          "warn",
          `[frontier] Server has no jump-gate route to staging hub ${plan.hubName} (${plan.hub}) — falling back to normal navigation`,
        );
        return navigateToSystem(ctx, target, opts);
      }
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

  // If nothing is reachable within the configured limits, relax jump count so
  // we can still find a crossing home — but keep a hard jump-time ceiling so we
  // never accept a 30+ minute Pathfinder hop that will strand the ship mid-void.
  const fromFrontier = mapStore.isFrontierSystem(from);
  const toFrontier = mapStore.isFrontierSystem(target);
  const crossingFrontierGap = fromFrontier !== toFrontier;
  if (pfPlan.kind === "unreachable" && cfg.enabled && (crossingFrontierGap || !toFrontier)) {
    const relaxed = planFrontierRoute(current, target, blacklist, {
      ...pfCfg,
      maxJumps: Number.MAX_SAFE_INTEGER,
      maxJumpMinutes: 45, // hard ceiling: no Pathfinder hop over 45 minutes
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

  // Before committing to a main-hub Pathfinder crossing (main -> frontier),
  // check whether a frontier system near the target is reachable via normal
  // jump gates from here. The local map may not yet record faction gates that
  // reach frontier systems (e.g. dim_hearth), so consult the server for the
  // first leg. If we can reach a frontier system near the target via normal
  // gates, navigate there, Pathfinder-jump into the target's frontier
  // component, then finish with normal gates — avoiding a longer main-hub
  // crossing that can route through stale wormhole edges.
  if (
    pfPlan.kind === "pathfinder" &&
    pfPlan.outbound &&
    !fromFrontier &&
    toFrontier &&
    cfg.enabled
  ) {
    const targetSys = mapStore.getSystem(target);
    if (targetSys?.position) {
      // Build the target's frontier component (frontier systems reachable via
      // normal gates from the target).
      const targetComponent = new Set<string>([target.toLowerCase()]);
      const tq: string[] = [target.toLowerCase()];
      while (tq.length > 0) {
        const cur = tq.shift()!;
        for (const conn of mapStore.getConnections(cur)) {
          const id = (conn.system_id || "").toLowerCase();
          if (!id || targetComponent.has(id) || !mapStore.isFrontierSystem(id)) continue;
          targetComponent.add(id);
          tq.push(id);
        }
      }

      const currentSysId = bot.system || from;

      // ── 1. Can we reach any system in the target's frontier component via
      //     normal gates? If so, just navigate there and finish with normal
      //     gates — no Pathfinder needed. The local map may not record the
      //     faction gate that reaches the component, so consult the server. ──
      for (const sysId of targetComponent) {
        if (sysId === currentSysId.toLowerCase()) continue;
        const routeResp = await bot.exec("find_route", { target_system: sysId });
        const routeData = routeResp.result as {
          found?: boolean;
          route?: Array<{ system_id: string; via_wormhole?: boolean }>;
          total_jumps?: number;
        } | null;
        if (!routeData?.found || !Array.isArray(routeData.route) || routeData.route.length <= 1) continue;
        if (routeData.route.some((seg) => seg.via_wormhole === true)) continue;
        const blacklisted = routeData.route.slice(1).find((seg) =>
          blacklist.some((b) => b.toLowerCase() === (seg.system_id || "").toLowerCase())
        );
        if (blacklisted) continue;
        const arrived = await navigateToSystem(ctx, sysId, { ...opts, preferServerRoute: true });
        if (!arrived) continue;
        await bot.refreshLocation();
        if ((bot.system || "").toLowerCase() === target.toLowerCase()) return true;
        const finalArrived = await navigateToSystem(ctx, target, opts);
        if (finalArrived) return true;
      }

      // ── 2. Otherwise, Pathfinder-jump from a gate-reachable frontier system
      //     into the target's frontier component. ──
      const MAX_PF_DISTANCE = 1500;
      const candidates: { systemId: string; distance: number }[] = [];
      for (const sys of mapStore.getSystems()) {
        if (!sys.position || typeof sys.position.x !== "number" || typeof sys.position.y !== "number") continue;
        if (!mapStore.isFrontierSystem(sys.id)) continue;
        if (targetComponent.has(sys.id.toLowerCase())) continue;
        const d = Math.hypot(sys.position.x - targetSys.position.x, sys.position.y - targetSys.position.y);
        if (d > MAX_PF_DISTANCE) continue;
        candidates.push({ systemId: sys.id, distance: d });
      }
      candidates.sort((a, b) => a.distance - b.distance);

      for (const cand of candidates) {
        const routeResp = await bot.exec("find_route", { target_system: cand.systemId });
        const routeData = routeResp.result as {
          found?: boolean;
          route?: Array<{ system_id: string; via_wormhole?: boolean }>;
          total_jumps?: number;
        } | null;
        if (!routeData?.found || !Array.isArray(routeData.route) || routeData.route.length <= 1) continue;
        const serverRouteSystemIds = routeData.route.map((r) => r.system_id);
        if (
          serverRouteSystemIds[0] &&
          serverRouteSystemIds[0].toLowerCase() !== currentSysId.toLowerCase()
        )
          continue;
        if (routeData.route.some((seg) => seg.via_wormhole === true)) continue;
        const blacklisted = routeData.route.slice(1).find((seg) =>
          blacklist.some((b) => b.toLowerCase() === (seg.system_id || "").toLowerCase())
        );
        if (blacklisted) continue;

        const arrived = await navigateToSystem(ctx, cand.systemId, { ...opts, preferServerRoute: true });
        if (!arrived) continue;
        await bot.refreshLocation();
        if ((bot.system || "").toLowerCase() === target.toLowerCase()) return true;

        await bot.refreshShipMods();
        if (!bot.hasPathfinderDrive) continue;
        const candSys = mapStore.getSystem(cand.systemId);
        if (!candSys?.position) continue;

        let bestEntry: string | null = null;
        let bestDist = Infinity;
        for (const entryId of targetComponent) {
          const entrySys = mapStore.getSystem(entryId);
          if (!entrySys?.position) continue;
          const d = Math.hypot(
            candSys.position.x - entrySys.position.x,
            candSys.position.y - entrySys.position.y
          );
          if (d < bestDist) {
            bestDist = d;
            bestEntry = entryId;
          }
        }
        const dToTarget = Math.hypot(
          candSys.position.x - targetSys.position.x,
          candSys.position.y - targetSys.position.y
        );
        if (dToTarget < bestDist) {
          bestDist = dToTarget;
          bestEntry = target;
        }
        if (!bestEntry) continue;

        const bearing = mapStore.calculatePathfinderBearing(cand.systemId, bestEntry);
        if (bearing === null) continue;
        const jump = await executePathfinderJumpToBearing(ctx, bearing, candSys.position, {
          waitForCompletion: true,
          targetSystemId: bestEntry,
        });
        if (!jump.success) continue;
        await bot.refreshLocation();
        if ((bot.system || "").toLowerCase() === target.toLowerCase()) return true;
        return navigateToSystem(ctx, target, opts);
      }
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
    // systems in different pockets). Follow the exact pathfinder procedure:
    //
    // Outbound (current -> target):
    //   1. Look up target system position from map.json.
    //   2. Find all systems within ~150 tick pathfinder range of the target.
    //   3. Sort by distance to target (closest first).
    //   4. For each candidate, check if reachable by normal jumps (find_route).
    //   5. Navigate to the first reachable candidate, then pathfinder-jump to target.
    //
    // Return home (target -> current, reversed):
    //   1. Look up current system position from map.json.
    //   2. Find all systems within ~150 tick pathfinder range of current.
    //   3. Sort by distance to current (closest first).
    //   4. For each candidate, check if it can reach target by normal jumps.
    //   5. Pathfinder-jump from current to candidate, then navigate to target.
    if (cfg.enabled && fromFrontier && toFrontier) {
      ctx.log("warn", `[frontier] Same-side frontier systems with no normal route — finding Pathfinder jump point`);

      await bot.refreshLocation();
      const currentSysId = bot.system || from;
      const currentSys = mapStore.getSystem(currentSysId);
      if (!currentSys?.position) {
        ctx.log("error", `[frontier] Cannot determine current position`);
        return false;
      }

      const targetSys = mapStore.getSystem(target);
      if (!targetSys?.position) {
        ctx.log("error", `[frontier] Target ${target} has no position`);
        return false;
      }

      // Max pathfinder distance: ~150 ticks * 10 GU/tick = ~1500 GU.
      const MAX_PF_DISTANCE = 1500;

      // ── Helper: collect systems within pathfinder range of an anchor ──
      const collectCandidates = (anchorSysId: string): { systemId: string; distance: number }[] => {
        const anchor = mapStore.getSystem(anchorSysId);
        if (!anchor?.position) return [];
        const out: { systemId: string; distance: number }[] = [];
        for (const sys of mapStore.getSystems()) {
          if (!sys.position || typeof sys.position.x !== "number" || typeof sys.position.y !== "number") continue;
          if (sys.id.toLowerCase() === anchorSysId.toLowerCase()) continue;
          const dist = Math.hypot(sys.position.x - anchor.position.x, sys.position.y - anchor.position.y);
          if (dist > MAX_PF_DISTANCE) continue;
          out.push({ systemId: sys.id, distance: dist });
        }
        out.sort((a, b) => a.distance - b.distance);
        return out;
      };

      // ── Helper: try a single candidate — navigate to it, then pathfinder jump ──
      const tryCandidate = async (
        candidate: string,
        fromSysId: string,
        toSysId: string,
      ): Promise<boolean> => {
        const route = mapStore.findRoute(fromSysId, candidate, blacklist);
        if (!route || route.length < 2) return false;
        const reached = await navigateToSystem(ctx, candidate, opts);
        if (!reached) return false;
        await bot.refreshLocation();
        await bot.refreshShipMods();
        if (!bot.hasPathfinderDrive) return false;

        // Never burn a slow 5x-fuel Pathfinder hop when a free jump-gate lane
        // exists. The local map can lag the server (faction gates not yet in
        // map.json), so preferServerRoute asks the server directly before we
        // commit to a Pathfinder crossing.
        const normalOpts = { ...opts, preferServerRoute: true, allowWormholes: false };
        const normalReached = await navigateToSystem(ctx, toSysId, normalOpts);
        if (normalReached) {
          await bot.refreshLocation();
          if ((bot.system || "").toLowerCase() === toSysId.toLowerCase()) {
            ctx.log("travel", `[frontier] Normal jump-gate route from ${candidate} to ${toSysId} — using it instead of a Pathfinder jump`);
            return true;
          }
        }

        const candSys = mapStore.getSystem(candidate);
        const bearing = mapStore.calculatePathfinderBearing(candidate, toSysId);
        if (bearing === null) return false;
        ctx.log("travel", `[frontier] Pathfinder jump at bearing ${bearing.toFixed(2)}° from ${candidate} toward ${toSysId}`);
        const jump = await executePathfinderJumpToBearing(ctx, bearing, candSys?.position ?? null, {
          waitForCompletion: true,
          targetSystemId: toSysId,
        });
        if (!jump.success) return false;
        await bot.refreshLocation();
        if ((bot.system || "").toLowerCase() === toSysId.toLowerCase()) return true;
        return navigateToSystem(ctx, toSysId, opts);
      };

      // ── Pattern 1 (outbound): exit point near target ──
      // Navigate current → exit point (near target), then pathfinder jump exit point → target.
      const targetCandidates = collectCandidates(target);
      for (const cand of targetCandidates) {
        const ok = await tryCandidate(cand.systemId, currentSysId, target);
        if (ok) return true;
      }

      // ── Pattern 2 (return): entry point near current ──
      // Pathfinder jump current → entry point (near current), then navigate entry point → target.
      const currentCandidates = collectCandidates(currentSysId);
      for (const cand of currentCandidates) {
        const route = mapStore.findRoute(cand.systemId, target, blacklist);
        if (!route || route.length < 2) continue;
        await bot.refreshLocation();
        await bot.refreshShipMods();
        if (!bot.hasPathfinderDrive) return false;
        const bearing = mapStore.calculatePathfinderBearing(currentSysId, cand.systemId);
        if (bearing === null) continue;
        ctx.log("travel", `[frontier] Pathfinder jump at bearing ${bearing.toFixed(2)}° from ${currentSysId} toward ${cand.systemId}`);
        const jump = await executePathfinderJumpToBearing(ctx, bearing, currentSys?.position ?? null, {
          waitForCompletion: true,
          targetSystemId: cand.systemId,
        });
        if (!jump.success) continue;
        await bot.refreshLocation();
        if ((bot.system || "").toLowerCase() === target.toLowerCase()) return true;
        return navigateToSystem(ctx, target, opts);
      }

      ctx.log("error", `[frontier] No Pathfinder jump point found between ${currentSysId} and ${target}`);
      return false;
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