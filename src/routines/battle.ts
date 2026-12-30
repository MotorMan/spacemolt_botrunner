import type { RoutineContext } from "../bot.js";
import type { BotStatus } from "../bot.js";
import type { BattleStatus, BattleParticipant } from "../types/game.js";
import { catalogStore } from "../catalogstore.js";
import { mapStore } from "../mapstore.js";
import { wildlifeStore } from "../wildlivestore.js";
import { getBattleStatus, topUpShields, useRepairKits } from "./common.js";
import { combatDebugLog } from "../debug.js";
import { isBoardingClaimedByOther, releaseExpiredBoardingClaims, boardingClaims } from "../boardingCooperation.js";
import { getHunterSettings } from "./hunter.js";
import { fleetStatus, fleetLeave, fleetDock, isFleetLeader } from "./fleet.js";

async function waitForBattleUpdate(ctx: RoutineContext, beforeUpdate: number): Promise<void> {
  for (let i = 0; i < 15; i++) {
    await ctx.sleep(1000);
    if (ctx.bot.currentBattle.lastUpdate > beforeUpdate) {
      return;
    }
  }
}

/**
 * Wait for the next real server tick during a battle, using the tick number
 * pushed by the battle_update subscription (bot.currentBattle.lastTick) when
 * available, falling back to a 10-second wall-clock wait when no push event
 * arrives. This keeps command timing aligned to actual tick edges instead of
 * an arbitrary fixed delay.
 */
export async function waitForNextBattleTick(ctx: RoutineContext, lastTick: number | undefined): Promise<number | undefined> {
  const { bot } = ctx;
  const start = Date.now();
  while (bot.state === "running" && Date.now() - start < 10000) {
    const current = bot.currentBattle.lastTick;
    if (lastTick === undefined) {
      if (current !== undefined) return current;
    } else if (current !== undefined && current > lastTick) {
      return current;
    }
    await ctx.sleep(500);
  }
  return bot.currentBattle.lastTick;
}

/**
 * Returns true if the given display name belongs to a known creature (wildlife).
 * Creatures are NOT players — even with onlyNPCs=true the hunter should fight
 * (or at least not flee from) a creature that attacks it.
 *
 * Uses the store's name index (a Set lookup): this runs for every battle
 * participant on every combat tick, so it must never walk the creature data.
 */
export function isCreatureName(name: string | undefined): boolean {
  if (!name) return false;
  return wildlifeStore.hasCreatureName(name);
}

function isCreatureNameOrSpecies(entity: NearbyEntity | null | undefined): boolean {
  if (!entity) return false;
  return isCreatureName(entity.name) || isCreatureName(entity.species);
}

function isCreatureFightTarget(target: NearbyEntity | null | undefined): boolean {
  if (!target) return false;
  // Repeaters are stationary NPC relays like creatures: closing to engaged and
  // staying there is correct (moving between rings just wastes damage ticks).
  if (target.isRepeater || target.type === "repeater" || isRepeaterName(target.name)) return true;
  return !!target.isCreature || target.type === "creature" || target.id?.startsWith("crt_") || isCreatureNameOrSpecies(target);
}

// ── Types ─────────────────────────────────────────────

export type PirateTier = "small" | "medium" | "large" | "capitol" | "boss";

/**
 * Battle commands (advance, retreat, stance, target, flee) LOCK until the server
 * processes them at the next tick (every ~10 seconds).
 *
 * IMPORTANT: bot.exec("battle", ...) may not fully block in practice, so we add
 * manual sleeps to ensure tick timing is respected.
 *
 * This function is kept for backward compatibility but simply waits 10s.
 * The real "wait" happens inside bot.exec() when it awaits the server response.
 *
 * Combat stance for hunter bots:
 *   - FIRE (default): 100% damage dealt - ALWAYS use this stance
 *   - NO BRACE: Never blocks firing to recover shields (missile ships would use this)
 *   - NO RETREAT: Stay at engaged range, never move to inner/mid/outer
 */
export async function waitForServerTick(
  ctx: RoutineContext,
  _lastTick: number | undefined,
  timeoutMs: number = 15000,
): Promise<void> {
  // Wait for server tick (~10s) as safety net.
  ctx.log("combat", `Waiting for server response (max ${timeoutMs}ms)...`);
  await ctx.sleep(Math.min(timeoutMs, 10000));
}

/**
 * Check if any OTHER bot (in this client or a connected client) is running
 * hunter mode with boarding enabled AND is a participant in the given battle.
 * Used so non-boarding hunters don't destroy a boarding hunter's prize target.
 *
 * Stances are private per the API (battle_update only publishes your own
 * stance), so we cannot read another player's "board" stance directly.
 * Instead we detect boarding hunters via their settings: any bot running
 * hunter mode with `boardingEnabled === true` who is also in this battle
 * means we should brace to avoid destroying their boarding target.
 */
async function anyCrossClientBoardingHunterInBattle(
  ctx: RoutineContext,
  status: BattleStatus,
): Promise<boolean> {
  const getFleet = ctx.getFleetStatusAsync || ctx.getFleetStatus;
  if (!getFleet) return false;

  let statuses: BotStatus[];
  try {
    if (typeof getFleet === "function") {
      statuses = await getFleet();
    } else {
      statuses = getFleet as unknown as BotStatus[];
    }
  } catch {
    return false;
  }

  const participantNames = new Set<string>();
  for (const p of status.participants || []) {
    if (p.username) participantNames.add(p.username);
    if (p.player_id) participantNames.add(p.player_id);
  }

  const self = ctx.bot.username;

  for (const s of statuses) {
    if (!s.username || s.username === self) continue;
    if (!participantNames.has(s.username)) continue;
    if (s.routine !== "hunter") continue;

    try {
      const settings = getHunterSettings(s.username);
      if (settings.boardingEnabled === true) {
        return true;
      }
    } catch {
      // Best effort — skip bots whose settings we can't read
    }
  }

  return false;
}

/**
 * True when any OTHER connected bot running hunter mode with boarding enabled
 * is a participant in the given battle.
 *
 * Detection is automatic: it reads the client connect list
 * (getFleetStatus / getFleetStatusAsync — every connected bot across all
 * clients) and checks each bot's routine ("hunter"/"boarding") plus its
 * hunter.boardingEnabled setting. No chat channel and no CSV name list is
 * required.
 */
export async function detectBoardingHunterInBattle(
  ctx: RoutineContext,
  status: BattleStatus,
): Promise<boolean> {
  return anyCrossClientBoardingHunterInBattle(ctx, status);
}

/**
 * Check if our current target is claimed by another hunter for boarding.
 * If so, and there are other unclaimed enemies, switch to one of them.
 * If there are no other enemies, switch to brace stance to avoid damaging
 * the prize.
 *
 * Also checks cross-client bots: if any other bot in this battle is running
 * hunter mode with boarding enabled, we brace to avoid destroying their
 * boarding target (stances are private, so we detect via settings).
 *
 * Returns the (possibly new) target and whether we should brace.
 */
async function cooperateWithBoardingClaim(
  ctx: RoutineContext,
  status: BattleStatus,
  currentTarget: NearbyEntity | null,
): Promise<{ target: NearbyEntity | null; brace: boolean }> {
  const { bot } = ctx;
  releaseExpiredBoardingClaims();

  if (!currentTarget) return { target: null, brace: false };

  if (!isBoardingClaimedByOther(currentTarget.id, bot.username)) {
    // No in-process claim on this target. Check cross-client: is any
    // boarding hunter in this battle? If so, brace to avoid destroying
    // their prize target (stances are private, detected via settings).
    if (await anyCrossClientBoardingHunterInBattle(ctx, status)) {
      ctx.log("combat", `🤝 Boarding cooperation: cross-client boarding hunter in battle with ${currentTarget.name} — switching to brace stance`);
      await bot.exec("battle", { action: "stance", stance: "brace" });
      return { target: currentTarget, brace: true };
    }
    return { target: currentTarget, brace: false };
  }

  const ourSideId = status!.your_side_id;
  const enemies = status.participants.filter(p => {
    if (p.side_id === ourSideId || p.is_destroyed) return false;
    const pid = p.player_id || p.username || "";
    if (!pid) return false;
    if (!isBoardingClaimedByOther(pid, bot.username)) return false;
    const shipClass = (p.ship_class || "").toLowerCase();
    const kind = (p as any).kind || "";
    if (shipClass === "station" || kind.toLowerCase() === "station") return false;
    return true;
  });

  if (enemies.length > 0) {
    const newTarget = enemies[0];
    ctx.log("combat", `🤝 Boarding cooperation: ${currentTarget.name} claimed by ally — switching to ${newTarget.username || newTarget.player_id}`);
    await bot.exec("battle", { action: "target", target_id: newTarget.player_id || newTarget.username });
    return {
      target: { id: newTarget.player_id || newTarget.username, name: newTarget.username || newTarget.player_id } as NearbyEntity,
      brace: false,
    };
  }

  ctx.log("combat", `🤝 Boarding cooperation: ${currentTarget.name} claimed by ally — switching to brace stance (no other targets)`);
  await bot.exec("battle", { action: "stance", stance: "brace" });
  return { target: currentTarget, brace: true };
}

/**
 * Check if we're being boarded by an enemy.
 * Returns the boarder participant if we're being boarded (phase: latching or assault),
 * null otherwise.
 */
export function checkForBoardingAttempt(
  status: BattleStatus | null | undefined,
  botUsername: string
): BattleParticipant | null {
  if (!status?.boarding || status.boarding.length === 0) return null;
  if (!status.participants || status.participants.length === 0) return null;

  // Find our participant to get our player_id
  const ourParticipant = status.participants.find(p => p.username === botUsername);
  if (!ourParticipant) return null;
  const ourPlayerId = ourParticipant.player_id;

  // Check for boarding operations where we're the target
  for (const boarding of status.boarding) {
    if (boarding.target_id === ourPlayerId && (boarding.phase === "latching" || boarding.phase === "assault")) {
      // Find the boarder (attacker)
      if (boarding.attacker_id) {
        const boarder = status.participants.find(p => p.player_id === boarding.attacker_id);
        if (boarder && !boarder.is_destroyed) {
          return boarder;
        }
      }
    }
  }
  return null;
}

export const TIER_ORDER: Record<PirateTier, number> = {
  "small": 1,
  "medium": 2,
  "large": 3,
  "capitol": 4,
  "boss": 5,
};

export function getTierLevel(tier: PirateTier | undefined | null): number {
  if (!tier) return 1;
  return TIER_ORDER[tier] ?? 1;
}

export function isTierTooHigh(pirateTier: PirateTier | undefined, maxTier: PirateTier): boolean {
  if (!pirateTier) return false;
  return getTierLevel(pirateTier) > getTierLevel(maxTier);
}

export interface NearbyEntity {
  id: string;
  name: string;
  type: string;
  faction: string;
  isNPC: boolean;
  isPirate: boolean;
  isCreature?: boolean;
  creatureId?: string;
  species?: string;
  tier?: PirateTier;
  isBoss?: boolean;
  hull?: number;
  maxHull?: number;
  inCombat?: boolean;
  shield?: number;
  maxShield?: number;
  status?: string;
  branded?: boolean;
  brand_faction?: string;
  brand_ranch?: string;
  /** Repeater NPCs are signal relays: they have their own `repeaters` section in
   *  get_nearby, are attacked like creatures, and shoot back once one of them
   *  dies. */
  isRepeater?: boolean;
  repeaterId?: string;
  shipClass?: string;
}

export function parsePvpTargetPlayers(value: string | null | undefined): string[] {
  if (!value) return [];
  return String(value).split(",").map(s => s.trim()).filter(s => s.length > 0);
}
export const parseWarTargets = parsePvpTargetPlayers;
export const parseTargetPlayers = parsePvpTargetPlayers;
export const getPvpTargetPlayers = parsePvpTargetPlayers;
export const getWarTargets = parsePvpTargetPlayers;

export function findWarTargetsInNearby(nearbyResult: unknown, targets: string | string[] | null | undefined): NearbyEntity[] {
  const list = Array.isArray(targets) ? targets : parsePvpTargetPlayers(targets as string);
  const entities = parseNearby(nearbyResult);
  const needles = list.map(t => t.toLowerCase());
  if (needles.length === 0) return [];
  return entities.filter(e => needles.includes((e.name || "").toLowerCase()) || needles.includes((e.id || "").toLowerCase()));
}
export const findWarPlayers = findWarTargetsInNearby;
export const findWarPlayersInNearby = findWarTargetsInNearby;
export const getWarTargetsFromNearby = findWarTargetsInNearby;
export const checkWarTargets = findWarTargetsInNearby;

export interface WeaponModule {
  instanceId: string;
  moduleId: string;
  name: string;
  currentAmmo: number;
  maxAmmo: number;
  ammoType?: string;
  loadedAmmoId?: string;   // specific ammo item currently loaded (e.g. "corrosive_plasma_cell_pack")
}

// ── Constants ──────────────────────────────────────────────

export const PIRATE_KEYWORDS = ["drifter", "pirate", "raider", "outlaw", "bandit", "corsair", "marauder", "hostile"];

// ── Nearby Entity Parsing ─────────────────────────────────────

export function parseNearby(result: unknown): NearbyEntity[] {
  if (!result || typeof result !== "object") return [];
  const r = result as Record<string, unknown>;
  const entities: NearbyEntity[] = [];

let rawEntities: Array<Record<string, unknown>> = [];
    if (Array.isArray(r)) {
      rawEntities = r;
    } else if (Array.isArray(r.entities)) {
      rawEntities = r.entities as Array<Record<string, unknown>>;
    } else if (Array.isArray(r.players) && r.players.length > 0) {
      rawEntities = r.players as Array<Record<string, unknown>>;
    } else if (Array.isArray(r.nearby)) {
      rawEntities = r.nearby as Array<Record<string, unknown>>;
    } else if (Array.isArray(r.objects)) {
      rawEntities = r.objects as Array<Record<string, unknown>>;
    } else if (Array.isArray(r.pirates)) {
      rawEntities = r.pirates as Array<Record<string, unknown>>;
    } else if (Array.isArray(r.creatures)) {
      rawEntities = r.creatures as Array<Record<string, unknown>>;
    }

  for (const e of rawEntities) {
    const id = (e.id as string) || (e.player_id as string) || (e.entity_id as string) || (e.pirate_id as string) || "";
    let faction = "";
    if (typeof e.faction === "string") {
      faction = e.faction.toLowerCase();
    } else if (typeof e.faction_id === "string") {
      faction = e.faction_id.toLowerCase();
    }

    let type = "";
    if (typeof e.type === "string") {
      type = e.type.toLowerCase();
    } else if (typeof e.entity_type === "string") {
      type = e.entity_type.toLowerCase();
    }

    const isPirate = !!(e.pirate_id) || type.includes("pirate") || faction.includes("pirate");
    const isNPC = isPirate || !!(e.is_npc) || type === "npc" || type === "enemy" || (typeof e.name === "string" && e.name.toLowerCase().includes("drifter"));

    entities.push({
      id,
      name: (e.name as string) || (e.username as string) || (e.pirate_name as string) || (e.pirate_id as string) || id,
      type,
      faction,
      isNPC,
      isPirate,
    });
  }

  if (Array.isArray(r.pirates)) {
    const rawPirates = r.pirates as Array<Record<string, unknown>>;
    for (const p of rawPirates) {
      const id = (p.pirate_id as string) || "";
      if (!id) continue;

      const tier = (p.tier as string) || "small";
      const isBoss = !!(p.is_boss as boolean);

      entities.push({
        id,
        name: (p.name as string) || (p.pirate_name as string) || id,
        type: "pirate",
        faction: "pirate",
        isNPC: true,
        isPirate: true,
        tier: tier as PirateTier,
        isBoss,
        hull: p.hull as number,
        maxHull: p.max_hull as number,
        shield: p.shield as number,
        maxShield: p.max_shield as number,
        status: p.status as string,
      });
    }
  }

  if (Array.isArray(r.creatures)) {
    const rawCreatures = r.creatures as Array<Record<string, unknown>>;
    for (const c of rawCreatures) {
      const creatureId = (c.creature_id as string) || "";
      if (!creatureId) continue;

      const branded = !!(c.branded as boolean) || /branded/i.test((c.name as string) || "");
      entities.push({
        id: creatureId,
        name: (c.name as string) || "",
        type: "creature",
        species: (c.species as string) || "",
        faction: (c.brand_faction as string) || "",
        isNPC: true,
        isPirate: false,
        isCreature: true,
        creatureId: creatureId,
        hull: c.hull as number,
        maxHull: c.max_hull as number,
        inCombat: c.in_combat as boolean,
        branded,
        brand_faction: (c.brand_faction as string) || "",
        brand_ranch: (c.brand_ranch as string) || "",
      });
    }
  }

  if (Array.isArray(r.repeaters)) {
    const rawRepeaters = r.repeaters as Array<Record<string, unknown>>;
    for (const rep of rawRepeaters) {
      const repeaterId = (rep.repeater_id as string) || (rep.id as string) || "";
      if (!repeaterId) continue;

      const name = (rep.name as string) || (rep.ship_name as string) || "";
      entities.push({
        id: repeaterId,
        name: name || repeaterId,
        type: "repeater",
        faction: (rep.faction as string) || "",
        isNPC: true,
        isPirate: false,
        isRepeater: true,
        repeaterId,
        shipClass: (rep.ship_class as string) || "",
        hull: rep.hull as number,
        maxHull: rep.max_hull as number,
        shield: rep.shield as number,
        maxShield: rep.max_shield as number,
        inCombat: rep.in_battle as boolean,
      });
    }
  }

  // De-duplicate by id, keeping the LAST entry: the dedicated pirate / creature /
  // repeater blocks run after the generic pass and carry the richer data (tier,
  // hull, repeater_id, ...).
  const byId = new Map<string, NearbyEntity>();
  for (const e of entities) {
    if (!e.id) continue;
    byId.set(e.id, e);
  }
  return [...byId.values()];
}

// ── Target Validation ─────────────────────────────────────────

export function isPirateTarget(entity: NearbyEntity, onlyNPCs: boolean, maxAttackTier: PirateTier = "large"): boolean {
  if (entity.isPirate) {
    return true;
  }
  if (onlyNPCs && !entity.isNPC) return false;

  const factionMatch = entity.faction ? PIRATE_KEYWORDS.some(kw => entity.faction.includes(kw)) : false;
  const typeMatch = entity.type ? PIRATE_KEYWORDS.some(kw => entity.type.includes(kw)) : false;
  const nameMatch = entity.name ? PIRATE_KEYWORDS.some(kw => entity.name.toLowerCase().includes(kw)) : false;

  return factionMatch || typeMatch || (entity.isNPC && nameMatch);
}

export function isCreatureTarget(entity: NearbyEntity, huntCreatures: boolean): boolean {
  if (!huntCreatures) return false;
  return !!(entity.isCreature || entity.type === "creature" || (entity.id && entity.id.startsWith("crt_")) || isCreatureName(entity.name) || isCreatureName(entity.species));
}

/**
 * True when a display name belongs to a repeater NPC ("Silver Repeater",
 * "Spire Repeater", ...). Battle rosters only carry usernames, so the combat
 * analysis uses this name check to classify repeaters as hostile NPCs.
 */
export function isRepeaterName(name: string | undefined): boolean {
  if (!name) return false;
  return /repeater/i.test(name);
}

/**
 * True when a display name belongs to a "Repeater Spool" — a high-value repealer
 * NPC that can join repeater fights and flee. Hunters must switch to it
 * immediately when it appears in a battle, before it can escape.
 */
export function isRepeaterSpoolName(name: string | undefined): boolean {
  if (!name) return false;
  return /spool/i.test(name);
}

/**
 * True when an entity is a repeater NPC. Repeaters are parsed from their own
 * `repeaters` section in get_nearby, but the name check keeps older/partial
 * payloads (and battle rosters) working.
 */
export function isRepeaterTarget(entity: NearbyEntity): boolean {
  if (!entity) return false;
  if (entity.isRepeater || entity.type === "repeater" || entity.repeaterId) return true;
  return entity.isNPC === true && isRepeaterName(entity.name);
}

// ── Weapon & Ammo Management ─────────────────────────────────

export async function getWeaponModules(ctx: RoutineContext): Promise<WeaponModule[]> {
  const { bot } = ctx;
  const shipResp = await bot.exec("get_ship");
  if (shipResp.error || !shipResp.result) {
    ctx.log("error", `get_ship failed for weapon info: ${shipResp.error?.message}`);
    return [];
  }

  const result = shipResp.result as Record<string, unknown>;
  // V2 API: modules are at top level, not inside ship
  const modulesArray = Array.isArray(result.modules) ? result.modules : [];

  const weapons: WeaponModule[] = [];
  for (const mod of modulesArray) {
    if (!mod || typeof mod !== "object") continue;

    const modCategory = ((mod.category as string) || "").toLowerCase();
    const modType = ((mod.type as string) || (mod.module_type as string) || "").toLowerCase();
    const modId = ((mod.module_id as string) || (mod.mod_id as string) || (mod.id as string) || "").toLowerCase();
    const isWeapon =
      modCategory === "weapon" ||
      modCategory.includes("weapon") ||
      modCategory.includes("cannon") ||
      modCategory.includes("gun") ||
      modCategory.includes("laser") ||
      modType.includes("weapon") ||
      modType.includes("missile") ||
      modType.includes("launcher") ||
      modType.includes("torpedo") ||
      modId.includes("weapon") ||
      modId.includes("missile") ||
      modId.includes("launcher");
    if (!isWeapon) continue;

    // V2 API provides ammo_type directly, fall back to catalog lookup
    let ammoType = (mod.ammo_type as string) || "";
    if (!ammoType && modId) {
      const catalogModule = catalogStore.getItem(modId);
      if (catalogModule) {
        ammoType = (catalogModule as Record<string, unknown>).ammo_type as string;
      }
    }

    const instanceId = (mod.module_id as string) ||
                       (mod.instance_id as string) ||
                       (mod.weapon_instance_id as string) ||
                       (mod.module_instance_id as string) ||
                       (mod.id as string) || "";
    const moduleId = (mod.module_id as string) || (mod.mod_id as string) || (mod.id as string) || "";
    // V2 API now provides current_ammo and magazine_size directly
    const currentAmmo = (mod.current_ammo as number) ?? 0;
    const maxAmmo = (mod.magazine_size as number) ?? 0;

    if (instanceId) {
      weapons.push({
        instanceId,
        moduleId,
        name: (mod.name as string) || moduleId,
        currentAmmo,
        maxAmmo,
        ammoType,
        loadedAmmoId: (mod.loaded_ammo_id as string) || (mod.current_ammo_item as string) || undefined,
      });
    }
  }

  return weapons;
}

interface BulkReloadEntryResult {
  index: number;
  weapon_id: string;
  success: boolean;
  error?: string;
  error_code?: string;
  result?: unknown;
}

function extractBulkReloadResults(raw: unknown): BulkReloadEntryResult[] | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const candidates: unknown[] = [r, r.details, r.result];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    const results = (candidate as Record<string, unknown>).results;
    if (Array.isArray(results)) return results as BulkReloadEntryResult[];
  }
  return null;
}

/**
 * Ensure the hunter has ammo loaded.
 * Uses absolute threshold for low-capacity weapons (≤50 ammo), percent threshold for high-capacity weapons (>50 ammo).
 * Reloads all eligible weapons in a single bulk reload action (one tick).
 * Returns false if out of ammo and needs to dock for resupply.
 * 
 * Handles both traditional weapons (with reported ammo) and missile launchers
 * (which may not report ammo state but still need cargo ammo).
 *
 * Ammo checks are cached for 60s when NOT in battle so idle routines don't
 * hammer the server with refreshShip/getWeaponModules/refreshCargo every loop.
 * During battle, or when out of ammo, a full check is always performed.
 */
const AMMO_CHECK_IDLE_CACHE_MS = 60_000;
let lastAmmoCheckMs = 0;
let lastAmmoHasAmmo = true;

export async function ensureAmmoLoaded(
  ctx: RoutineContext,
  _threshold: number,
  maxAttempts: number,
  absoluteThreshold: number = 1,
  percentThreshold: number = 25,
): Promise<boolean> {
  const { bot } = ctx;

  // When idle (not in battle) and we recently confirmed ammo is available,
  // skip the server round-trips and return the cached result.
  if (!bot.isInBattle()) {
    const now = Date.now();
    if (now - lastAmmoCheckMs < AMMO_CHECK_IDLE_CACHE_MS && lastAmmoHasAmmo) {
      return true;
    }
  }

  await bot.refreshShip();
  const weapons = await getWeaponModules(ctx);
  if (weapons.length === 0) {
    ctx.log("warn", "No weapon modules found — skipping reload");
    lastAmmoCheckMs = Date.now();
    lastAmmoHasAmmo = true;
    return true;
  }

  await bot.refreshCargo();
  const cargoItems = bot.inventory.map(item => ({
    itemId: item.itemId,
    quantity: item.quantity,
  }));

  const remainingAmmo = new Map<string, number>();
  for (const item of cargoItems) {
    remainingAmmo.set(item.itemId, (remainingAmmo.get(item.itemId) || 0) + item.quantity);
  }

  const reloadEntries: Array<{ weapon_instance_id: string; ammo_item_id: string }> = [];
  let needsResupply = false;

  for (const weapon of weapons) {
    ctx.log("debug", `Weapon "${weapon.name}": currentAmmo=${weapon.currentAmmo}, maxAmmo=${weapon.maxAmmo}, ammoType="${weapon.ammoType || 'empty'}"`);
    
    let effectiveAmmoType = weapon.ammoType;
    if (!effectiveAmmoType && weapon.loadedAmmoId) {
      const ammoIndex = catalogStore.getAmmoTypeIndex();
      for (const [ammoType, ammoIds] of Object.entries(ammoIndex)) {
        if (ammoIds.includes(weapon.loadedAmmoId)) {
          effectiveAmmoType = ammoType;
          break;
        }
      }
    }
    
    if (!effectiveAmmoType) {
      ctx.log("combat", `Weapon "${weapon.name}" does not use ammo — skipping reload check`);
      continue;
    }

    let needsReload = false;
    if (weapon.maxAmmo > 0) {
      const lowCapacity = weapon.maxAmmo <= 50;
      const absThreshold = lowCapacity ? Math.max(0, absoluteThreshold) : 0;
      const pctThreshold = lowCapacity ? 0 : percentThreshold;
      const absCheck = lowCapacity ? weapon.currentAmmo <= absThreshold : false;
      const pctCheck = !lowCapacity && pctThreshold > 0
        ? weapon.currentAmmo <= Math.floor(weapon.maxAmmo * pctThreshold / 100)
        : false;
      needsReload = absCheck || pctCheck;
      if (needsReload) {
        ctx.log("combat", `Weapon "${weapon.name}" ammo low: ${weapon.currentAmmo}/${weapon.maxAmmo} (abs:${absThreshold}, pct:${pctThreshold}%)`);
      }
    } else {
      const matchingAmmo = catalogStore.findMatchingAmmoInCargo(cargoItems, effectiveAmmoType);
      if (matchingAmmo.length > 0) {
        ctx.log("combat", `Weapon "${weapon.name}" ammo state unknown - attempting reload with ${effectiveAmmoType}`);
        needsReload = true;
      } else {
        ctx.log("warn", `Weapon "${weapon.name}" needs ${effectiveAmmoType} but none in cargo`);
      }
    }

    if (!needsReload) continue;

    const matchingAmmo = catalogStore.findMatchingAmmoInCargo(cargoItems, effectiveAmmoType);
    const ammoItem = matchingAmmo.find(a => (remainingAmmo.get(a.itemId) || 0) > 0);
    if (!ammoItem) {
      ctx.log("combat", `⚠️ No ${effectiveAmmoType} ammo in cargo for "${weapon.name}" — need to resupply`);
      needsResupply = true;
      continue;
    }

    remainingAmmo.set(ammoItem.itemId, (remainingAmmo.get(ammoItem.itemId) || 0) - 1);
    ctx.log("combat", `Queuing reload for "${weapon.name}" with ${ammoItem.itemId} (${effectiveAmmoType})`);
    reloadEntries.push({ weapon_instance_id: weapon.instanceId, ammo_item_id: ammoItem.itemId });
  }

  const BULK_MAX_ENTRIES = 50;
  const maxRounds = Math.max(1, maxAttempts);
  let pending = reloadEntries;
  let anyReloaded = false;

  for (let round = 0; round < maxRounds && pending.length > 0; round++) {
    const stillPending: Array<{ weapon_instance_id: string; ammo_item_id: string }> = [];

    for (let offset = 0; offset < pending.length; offset += BULK_MAX_ENTRIES) {
      const chunk = pending.slice(offset, offset + BULK_MAX_ENTRIES);
      ctx.log("combat", `Bulk reloading ${chunk.length} weapon(s) (round ${round + 1}/${maxRounds})...`);

      const resp = await bot.exec("reload", { weapons: chunk });

      if (resp.error) {
        const msg = resp.error.message.toLowerCase();
        if (msg.includes("no ammo") || msg.includes("no_ammo") || msg.includes("empty")) {
          ctx.log("combat", `No ammo available — need to resupply at station`);
          return false;
        }
        ctx.log("combat", `Bulk reload attempt ${round + 1} failed: ${resp.error.message}`);
        stillPending.push(...chunk);
        continue;
      }

      const results = extractBulkReloadResults(resp.result);
      if (!results) {
        ctx.log("combat", `Bulk reload returned no per-weapon results — verifying via ship state`);
        continue;
      }

      for (const entry of results) {
        const source = chunk[entry.index] || reloadEntries.find(e => e.weapon_instance_id === entry.weapon_id);
        const weaponName = weapons.find(w => w.instanceId === entry.weapon_id)?.name || entry.weapon_id;

        if (entry.success) {
          const detail = entry.result && typeof entry.result === "object"
            ? entry.result as Record<string, unknown>
            : undefined;
          const discarded = typeof detail?.rounds_discarded === "number" ? detail.rounds_discarded : 0;
          if (discarded > 0) {
            ctx.log("combat", `⚠️ Reloaded "${weaponName}" but discarded ${discarded} round(s)`);
          } else {
            ctx.log("combat", `✅ Reloaded "${weaponName}"`);
          }
          anyReloaded = true;
          continue;
        }

        const errMsg = `${entry.error || ""} ${entry.error_code || ""}`.toLowerCase();
        if (errMsg.includes("no ammo") || errMsg.includes("no_ammo") || errMsg.includes("empty")) {
          ctx.log("combat", `No ammo for "${weaponName}" — need to resupply`);
          needsResupply = true;
        } else if (errMsg.includes("full") || errMsg.includes("already")) {
          ctx.log("combat", `Weapon "${weaponName}" already full or reload skipped`);
          anyReloaded = true;
        } else if (errMsg.includes("missing_weapon") || errMsg.includes("must specify")) {
          ctx.log("error", `Reload failed for "${weaponName}": ${entry.error || entry.error_code}`);
        } else {
          ctx.log("combat", `Reload failed for "${weaponName}": ${entry.error || entry.error_code || "unknown error"}`);
          if (source) stillPending.push(source);
        }
      }
    }

    pending = stillPending;
  }

  if (needsResupply) {
    ctx.log("combat", `⚠️ Ammo resupply needed`);
    lastAmmoCheckMs = Date.now();
    lastAmmoHasAmmo = false;
    return false;
  }

  await bot.refreshShip();
  const updatedWeapons = await getWeaponModules(ctx);
  let updatedTotalAmmo = 0;
  let updatedTotalMaxAmmo = 0;
  let hasAmmoWeapons = false;

  for (const weapon of updatedWeapons) {
    if (weapon.ammoType) {
      hasAmmoWeapons = true;
      updatedTotalAmmo += weapon.currentAmmo;
      updatedTotalMaxAmmo += weapon.maxAmmo;
    }
  }

  if (hasAmmoWeapons && updatedTotalMaxAmmo > 0) {
    const updatedPct = (updatedTotalAmmo / updatedTotalMaxAmmo) * 100;
    ctx.log("combat", `Post-reload ammo: ${updatedTotalAmmo}/${updatedTotalMaxAmmo} (${updatedPct.toFixed(0)}%)`);
    lastAmmoCheckMs = Date.now();
    lastAmmoHasAmmo = updatedTotalAmmo > 0 || anyReloaded;
    return updatedTotalAmmo > 0 || anyReloaded;
  }

  if (hasAmmoWeapons) {
    ctx.log("combat", `Post-reload ammo: ${updatedTotalAmmo} rounds available`);
    lastAmmoCheckMs = Date.now();
    lastAmmoHasAmmo = updatedTotalAmmo > 0 || anyReloaded;
    return updatedTotalAmmo > 0 || anyReloaded;
  }

  lastAmmoCheckMs = Date.now();
  lastAmmoHasAmmo = true;
  return true;
}

// ── Emergency Flee ────────────────────────────────────────────

export async function emergencyFleeSpam(ctx: RoutineContext, reason: string): Promise<boolean> {
  const { bot } = ctx;
  ctx.log("combat", `🚨 EMERGENCY FLEE — ${reason}`);

  let status = await getBattleStatus(ctx);
  if (!status) {
    ctx.log("combat", `✅ Not in battle - no need to flee`);
    return true;
  }

  // Check if in a fleet and handle fleet leave before fleeing
  try {
    const fleet = await fleetStatus(ctx);
    if (fleet?.in_fleet) {
      const amILeader = isFleetLeader(fleet, bot.username);
      if (amILeader) {
        ctx.log("system", `⚠️ ${bot.username} is FLEET LEADER during emergency flee. Docking fleet...`);
        await fleetDock(ctx);
      } else {
        ctx.log("system", `⚠️ ${bot.username} is a fleet follower during emergency flee. Leaving fleet...`);
        await fleetLeave(ctx);
      }
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    ctx.log("warn", `Fleet status check failed during emergency flee (${msg}) — proceeding with flee`);
  }

  // Send flee stance - wait for tick completion
  ctx.log("combat", `Setting flee stance (waiting for server tick)...`);
  const fleeResp = await bot.exec("battle", { action: "stance", stance: "flee" });
  await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);

  if (fleeResp.error) {
    const errMsg = fleeResp.error.message.toLowerCase();
    if (errMsg.includes("in_battle") || errMsg.includes("in combat")) {
      ctx.log("combat", `⚠️ Flee stance blocked - waiting for current action to complete...`);
      await ctx.sleep(2000);

      // Retry flee after tick
      status = await getBattleStatus(ctx);
      if (!status) {
        ctx.log("combat", `✅ Battle ended during flee attempt`);
        return true;
      }

      ctx.log("combat", `Retrying flee stance...`);
      await bot.exec("battle", { action: "stance", stance: "flee" });
      await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
    } else {
      ctx.log("error", `Flee stance failed: ${fleeResp.error.message}`);
    }
  }

  // Wait for disengagement - poll using bot.isInBattle() which is updated by
  // push notifications (battle_ended / battle_left). This is the authoritative
  // source of truth for whether we're still in battle.
  // Keep re-issuing flee stance periodically to ensure it sticks (server can
  // silently drop a stance on a tick).
  ctx.log("combat", `Flee stance set - waiting for battle to end (push notification confirmation)...`);
  
  const startTime = Date.now();
  const MAX_FLEE_WAIT_MS = 180000; // 3 minutes max (18 ticks at 10s each, enough for slow ships)
  let reissues = 0;
  const MAX_REISSUES = 20;

  while (bot.isInBattle() && Date.now() - startTime < MAX_FLEE_WAIT_MS) {
    // Check battle status via API as backup
    status = await getBattleStatus(ctx);
    if (!status) {
      ctx.log("combat", `✅ Battle status cleared via API - successfully disengaged!`);
      return true;
    }

    // Check if we're still in the same battle by ID
    if (status.battle_id !== bot.currentBattle.battleId) {
      ctx.log("combat", `✅ Battle ID changed - successfully disengaged!`);
      return true;
    }

    const ourZone = status.your_zone;
    if (ourZone && ourZone !== "engaged") {
      ctx.log("combat", `Retreating from ${ourZone} zone...`);
    }

    // Re-issue flee stance periodically to keep it active
    if (reissues < MAX_REISSUES) {
      reissues++;
      const elapsed = Math.floor((Date.now() - startTime) / 1000);
      ctx.log("combat", `Still in battle after ${elapsed}s — re-issuing flee stance (${reissues}/${MAX_REISSUES})`);
      const re = await bot.exec("battle", { action: "stance", stance: "flee" });
      if (re.error) {
        ctx.log("error", `Flee re-issue failed: ${re.error.message}`);
      }
    }

    // Wait for next server tick (10 seconds) before checking again
    await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
  }

  if (!bot.isInBattle()) {
    ctx.log("combat", `✅ Successfully disengaged from battle (push notification confirmed)`);
    return true;
  }

  ctx.log("warn", `⚠️ Flee timeout after ${MAX_FLEE_WAIT_MS / 1000}s - battle may still be active`);
  return false;
}

// ── Multi-side Battle Flee ──────────────────────────────────────────────

/**
 * If the current battle has 3 or more active sides (a 3rd faction joined
 * mid-fight, or it started with 3), immediately switch to flee stance and
 * HOLD it until the battle ends. This prevents us from slaughtering friendlies
 * that attacked a player 1 tick after we did, creating a 3rd side.
 *
 * Returns true when the bot fled (battle is over), false when fewer than 3
 * sides are active (keep fighting normally).
 */
export async function checkAndFleeFromMultiSideBattle(
  ctx: RoutineContext,
  status: BattleStatus,
): Promise<boolean> {
  const { bot } = ctx;

  const activeSides = new Set<number>();
  for (const p of status.participants || []) {
    if (!p.is_destroyed && p.side_id !== undefined) {
      activeSides.add(p.side_id);
    }
  }
  if (activeSides.size < 3) return false;

  ctx.log(
    "combat",
    `🚨 ${activeSides.size} sides in battle ${status.battle_id} — switching to flee stance and holding until battle ends (no friendly fire on friendlies)`,
  );

  await bot.exec("battle", { action: "stance", stance: "flee" });

  const start = Date.now();
  const MAX_HOLD_MS = 900000; // 15-minute safety cap so a stuck battle can't strand the bot

  while (bot.state === "running" && Date.now() - start < MAX_HOLD_MS) {
    await ctx.sleep(5000);
    const current = await getBattleStatus(ctx);
    if (!current) {
      ctx.log("combat", "Battle ended — releasing flee stance");
      return true;
    }
    // Re-issue flee each poll so it sticks across server ticks.
    await bot.exec("battle", { action: "stance", stance: "flee" });
  }

  ctx.log("warn", `Flee hold ended (time cap reached) for battle ${status.battle_id}`);
  return true;
}

// ── Battle Analysis ────────────────────────────────────────────

export async function analyzeExistingBattle(
  ctx: RoutineContext,
  maxAttackTier: PirateTier,
  minPiratesToFlee: number,
): Promise<{ shouldJoin: boolean; sideId?: number; reason: string }> {
  const { bot } = ctx;
  const battleStatus = await getBattleStatus(ctx);
  if (!battleStatus) {
    return { shouldJoin: false, reason: "No active battle detected" };
  }

  ctx.log("combat", `📊 Battle detected: ${battleStatus.battle_id}`);
  ctx.log("combat", `   Sides: ${battleStatus.sides.length} | Participants: ${battleStatus.participants.length}`);

  const sides = battleStatus.sides;
  const participants = battleStatus.participants;

  interface SideAnalysis {
    sideId: number;
    playerCount: number;
    pirateCount: number;
    creatureCount: number;
    repeaterCount: number;
    pirateTiers: string[];
    playerNames: string[];
    pirateNames: string[];
    creatureNames: string[];
    repeaterNames: string[];
  }

  const sideAnalysis: SideAnalysis[] = sides.map(side => {
    const sideParticipants = participants.filter(p => p.side_id === side.side_id);

    // Classify each participant as pirate / creature / repeater / real player.
    const repeaters = sideParticipants.filter(p => isRepeaterName(p.username || ""));

    const pirates = sideParticipants.filter(p => {
      const username = p.username || "";
      if (isRepeaterName(username)) return false;
      return username.toLowerCase().includes("pirate") ||
             username.toLowerCase().includes("drifter") ||
             username.toLowerCase().includes("executioner") ||
             username.toLowerCase().includes("sentinel") ||
             username.toLowerCase().includes("prowler") ||
             username.toLowerCase().includes("apex") ||
             username.toLowerCase().includes("razor") ||
             username.toLowerCase().includes("striker") ||
             username.toLowerCase().includes("rampart") ||
             username.toLowerCase().includes("stalwart") ||
             username.toLowerCase().includes("bastion") ||
             username.toLowerCase().includes("onslaught") ||
             username.toLowerCase().includes("iron") ||
             username.toLowerCase().includes("strike");
    });

    const creatures = sideParticipants.filter(p => isCreatureName(p.username || ""));

    const players = sideParticipants.filter(p => {
      const username = p.username || "";
      // Real players: not a pirate keyword, not a known creature, not a repeater.
      if (isCreatureName(username)) return false;
      if (isRepeaterName(username)) return false;
      return !pirates.some(pir => pir === p) && !p.username?.startsWith("[POLICE]");
    });

    return {
      sideId: side.side_id,
      playerCount: players.length,
      pirateCount: pirates.length,
      creatureCount: creatures.length,
      repeaterCount: repeaters.length,
      pirateTiers: pirates.map(p => "unknown"),
      playerNames: players.map(p => p.username || p.player_id),
      pirateNames: pirates.map(p => p.username || p.player_id),
      creatureNames: creatures.map(p => p.username || p.player_id),
      repeaterNames: repeaters.map(p => p.username || p.player_id),
    };
  });

  ctx.log("combat", `   Side analysis: ${sideAnalysis.map(s =>
    `Side ${s.sideId}: ${s.playerCount} player(s) [${s.playerNames.join(",")}] vs ${s.pirateCount} pirate(s) [${s.pirateNames.join(",")}] + ${s.creatureCount} creature(s) [${s.creatureNames.join(",")}] + ${s.repeaterCount} repeater(s) [${s.repeaterNames.join(",")}]`
  ).join(" | ")}`);

  // A "player side" is any side with real players; a "hostile side" is any side
  // with pirates, creatures OR repeaters. We join a player side that is fighting a
  // hostile side (they may be on the same side, or on opposite sides — e.g. one
  // player vs one creature). This lets allied hunters pull in to help a faction
  // member who got attacked by a creature (or a repeater that shot back).
  const playerSides = sideAnalysis.filter(s => s.playerCount > 0);
  const hostileSides = sideAnalysis.filter(s => s.pirateCount > 0 || s.creatureCount > 0 || s.repeaterCount > 0);

  if (playerSides.length === 0 || hostileSides.length === 0) {
    // If our bot (or our drones/faction) is in the battle, we are already fighting — do NOT re-engage
    const ourName = bot.username;
    const weAreInBattle = participants.some(p => p.username === ourName || (ourName && p.username?.includes(ourName.split(" ")[0])));
    if (weAreInBattle || battleStatus.is_participant) {
      const ourSide = battleStatus.your_side_id ?? sides.find(s => participants.some(p => p.side_id === s.side_id && (p.username === ourName || p.username?.includes(ourName?.split(" ")[0] || ""))))?.side_id ?? sides[0]?.side_id ?? 1;
      return { shouldJoin: true, sideId: ourSide, reason: "Already in battle — fighting" };
    }

    const allPlayers = participants.filter(p => {
      const username = p.username || "";
      if (isCreatureName(username)) return false;
      if (isRepeaterName(username)) return false;
      return !username.startsWith("[POLICE]") &&
             !username.toLowerCase().includes("pirate") &&
             !username.toLowerCase().includes("drifter");
    });

    if (allPlayers.length >= 2 && sides.length >= 2) {
      return { shouldJoin: false, reason: "PvP battle detected — staying out" };
    }
    return { shouldJoin: false, reason: "Hostile vs hostile battle — not engaging" };
  }

  // Join the player side to help against the hostile side.
  const sideToJoin = playerSides[0];
  const hostileSide = hostileSides[0];

  // NOTE: Combat routines (like fleet hunter) NEVER flee based on pirate count or police.
  // They ONLY flee when hull <= fleeThreshold.
  // This is intentional — they are combat bots designed to fight.

  const hostileDesc = `${hostileSide.pirateCount} pirate(s)` +
    (hostileSide.creatureCount > 0 ? ` + ${hostileSide.creatureCount} creature(s)` : "") +
    (hostileSide.repeaterCount > 0 ? ` + ${hostileSide.repeaterCount} repeater(s)` : "");
  return {
    shouldJoin: true,
    sideId: sideToJoin.sideId,
    reason: `Joining side ${sideToJoin.sideId} (${sideToJoin.playerCount} player(s)) vs ${hostileDesc}`,
  };
}

// ── Core Engagement ────────────────────────────────────────────

export async function engageTarget(
  ctx: RoutineContext,
  target: NearbyEntity,
  fleeThreshold: number,
  fleeFromTier: PirateTier,
  minPiratesToFlee: number,
  maxAttackTier: PirateTier,
  sideId?: number,
  skipScan: boolean = false,
  repairThreshold: number = 0,
  onlyNPCs: boolean = false,
  cloakOnStart: boolean = false,
  shieldRechargePct: number = 80,
  ammoThreshold: number = 5,
  maxReloadAttempts: number = 3,
  ammoReloadAbsoluteThreshold: number = 1,
  ammoReloadPercentThreshold: number = 25,
  stayAtEngaged: boolean = false,
): Promise<boolean> {
  const { bot } = ctx;
  if (!target.id) return false;

  // If sideId is provided (e.g., from fleet commander), directly join that side
  if (sideId !== undefined) {
    ctx.log("combat", `🎯 Direct engage on side ${sideId} (sideId provided)`);
    const engageResp = await bot.exec("battle", { action: "engage", side_id: sideId.toString() }); //human we will need to test this as i wasn't able to get this to workj with the terminal client, but it MAY work here.
    if (engageResp.error) {
      ctx.log("error", `Failed to join battle side ${sideId}: ${engageResp.error.message}`);
      return false;
    }
    return await fightJoinedBattle(ctx, target, fleeThreshold, fleeFromTier, maxAttackTier, repairThreshold, true, 80, onlyNPCs, cloakOnStart, stayAtEngaged, ammoThreshold, maxReloadAttempts, ammoReloadAbsoluteThreshold, ammoReloadPercentThreshold);
  }

  const battleStatus = await getBattleStatus(ctx);
  if (battleStatus) {
    ctx.log("combat", `⚔️ Existing battle detected — analyzing...`);

    // 3+ sides = flee immediately — do not join a multi-side battle (prevents
    // friendly fire on friendlies / killing innocents).
    if (await checkAndFleeFromMultiSideBattle(ctx, battleStatus)) {
      return false;
    }

    const analysis = await analyzeExistingBattle(ctx, maxAttackTier, minPiratesToFlee);
    if (!analysis.shouldJoin) {
      ctx.log("combat", `⏭️ Skipping battle: ${analysis.reason}`);
      return false;
    }

    if (analysis.reason.includes("Already in battle")) {
      ctx.log("combat", `Already participating on side ${analysis.sideId} — continuing fight`);
    } else {
      ctx.log("combat", `✅ Joining battle on side ${analysis.sideId}: ${analysis.reason}`);
      const engageResp = await bot.exec("battle", { action: "engage", side_id: analysis.sideId!.toString() });
      if (engageResp.error) {
        ctx.log("error", `Failed to join battle: ${engageResp.error.message}`);
        return false;
      }
    }

    const betterTarget = pickRealBattleTarget(battleStatus, analysis.sideId) ?? target;
    return await fightJoinedBattle(ctx, betterTarget, fleeThreshold, fleeFromTier, maxAttackTier, repairThreshold, true, 80, onlyNPCs, cloakOnStart, stayAtEngaged, ammoThreshold, maxReloadAttempts, ammoReloadAbsoluteThreshold, ammoReloadPercentThreshold);
  }

  ctx.log("combat", `🎯 Engaging ${target.name}...`);

  if (!skipScan) {
    let scanResp = await bot.exec("scan", { target_id: target.id });
    if (scanResp.error) {
      const errMsg = scanResp.error.message.toLowerCase();
      if (errMsg.includes("in_battle") || errMsg.includes("in combat")) {
        ctx.log("combat", `Scan skipped - already in battle with ${target.name}`);
      } else if (errMsg.includes("invalid_target")) {
        ctx.log("combat", `Scan with pirate_id failed - trying name instead...`);
        scanResp = await bot.exec("scan", { target_id: target.name });
      }
    }

    if (!scanResp.error && scanResp.result) {
      const s = scanResp.result as Record<string, unknown>;
      const shipType = (s.ship_type as string) || (s.ship as string) || "unknown";
      const faction = (s.faction as string) || target.faction || "unknown";
      ctx.log("combat", `   Scan: ${target.name} — ${shipType} | Faction: ${faction}`);
    }
  }

  let attackResp = await bot.exec("attack", { target_id: target.id });
  if (attackResp.error) {
    const msg = attackResp.error.message.toLowerCase();
    if (msg.includes("not found") || msg.includes("invalid") || msg.includes("not in")) {
      ctx.log("combat", `Attack with pirate_id failed - trying name "${target.name}" instead...`);
      attackResp = await bot.exec("attack", { target_id: target.name });
    }
  }

  if (attackResp.error) {
    const msg = attackResp.error.message.toLowerCase();
    if (msg.includes("not found") || msg.includes("invalid") ||
        msg.includes("no target") || msg.includes("already") || msg.includes("not in")) {
      ctx.log("combat", `${target.name} is no longer available or already fighting`);
      return false;
    }
    ctx.log("error", `Attack failed on ${target.name}: ${attackResp.error.message}`);

    // If the attack was interrupted by combat (or we are now in a battle), jump straight into battle handling
    const battleStatus = await getBattleStatus(ctx);
    if (battleStatus) {
      ctx.log("combat", `⚔️ Attack interrupted by combat — entering battle immediately`);
      const analysis = await analyzeExistingBattle(ctx, maxAttackTier, 3);
      if (analysis.shouldJoin) {
        // Prefer a real participant from the battle we just detected.
        // This is the key fix for "boss jumped us while we were attacking something else".
        const betterTarget = pickRealBattleTarget(battleStatus, analysis.sideId) ?? target;
    return await fightJoinedBattle(ctx, betterTarget, fleeThreshold, fleeFromTier, maxAttackTier, repairThreshold, true, 80, onlyNPCs, cloakOnStart, stayAtEngaged, ammoThreshold, maxReloadAttempts, ammoReloadAbsoluteThreshold, ammoReloadPercentThreshold);
      }
    }
    return false;
  }

   ctx.log("combat", `🎯 Battle started with ${target.name} — advancing to engage`);
  return await fightFreshBattle(ctx, target, fleeThreshold, fleeFromTier, maxAttackTier, repairThreshold, cloakOnStart, shieldRechargePct, ammoThreshold, maxReloadAttempts, ammoReloadAbsoluteThreshold, ammoReloadPercentThreshold, stayAtEngaged);
}

// ── Combat Loops ──────────────────────────────────────────────

/**
 * Re-cloak after battle if cloakOnStart is enabled and bot has a cloak module.
 *
 * ⚠️  CRITICAL FEATURE — DO NOT DISABLE OR MOVE THIS CALL ⚠️
 *
 * This function is called immediately after every battle victory/exit path.
 * Re-cloaking RIGHT AFTER battle is essential for pirate stronghold fights:
 *   • Keeps the bot hidden from nearby pirates between fights
 *   • Prevents being targeted while looting/scavenging
 *   • Required for the cloakOnStart combat protocol
 *
 * Any code path that exits a battle MUST call this before doing anything else.
 * Do not add delays, navigation, or other logic between battle end and re-cloak.
 */
export async function recloakAfterBattle(ctx: RoutineContext, cloakOnStart: boolean): Promise<void> {
  const { bot } = ctx;
  if (!cloakOnStart) return;

  const resp = await bot.exec("cloak", { enable: true });
  if (!resp.error) {
    bot.isCloaked = true;
    ctx.log("combat", "Re-cloaked after battle victory");
  } else {
    const msg = resp.error.message.toLowerCase();
    if (msg.includes("already cloaked") || msg.includes("already_cloaked")) {
      bot.isCloaked = true;
    } else if (!msg.includes("already cloaked") && !msg.includes("already_cloaked")) {
      ctx.log("warn", `Failed to re-cloak after battle: ${resp.error.message}`);
    }
  }
}

export async function ensureCloakedIfNeeded(ctx: RoutineContext, cloakOnStart: boolean): Promise<void> {
  const { bot } = ctx;
  if (!cloakOnStart) return;
  if (bot.isCloaked) return;

  const resp = await bot.exec("cloak", { enable: true });
  if (!resp.error) {
    bot.isCloaked = true;
    ctx.log("travel", "Re-cloaked before travel (cloakOnStart backup)");
  } else {
    const msg = resp.error.message.toLowerCase();
    if (msg.includes("already cloaked") || msg.includes("already_cloaked")) {
      bot.isCloaked = true;
    } else if (!msg.includes("already cloaked") && !msg.includes("already_cloaked")) {
      ctx.log("warn", `Failed to re-cloak before travel: ${resp.error.message}`);
    }
  }
}

export async function fightFreshBattle(
  ctx: RoutineContext,
  target: NearbyEntity,
  fleeThreshold: number,
  fleeFromTier: PirateTier,
  maxAttackTier: PirateTier,
  repairThreshold: number = 0,
  cloakOnStart: boolean = false,
  shieldRechargePct: number = 80,
  ammoThreshold: number = 5,
  maxReloadAttempts: number = 3,
  ammoReloadAbsoluteThreshold: number = 1,
  ammoReloadPercentThreshold: number = 25,
  stayAtEngaged: boolean = false,
): Promise<boolean> {
  const { bot } = ctx;
  const MAX_BATTLE_TICKS = 60;
  let tickCount = 0;
  let lastHull = bot.hull;
  let lastBattleTick: number | undefined;
let lastBattleTickTime = 0;
  const zoneDirMap: Record<string, number> = { outer: 0, mid: 1, inner: 2, engaged: 3 };
const originalTarget = target;
  const bracedTargets = new Set<string>();
  let lastDamageDealt = 0;
  let damageBaseline = 0;
  let currentTargetId = target?.id || "";
  let lastEnemyCount = 0;
  let lastOurHullPct = -1;
  const fightAtEngaged = (): boolean =>
    stayAtEngaged || isCreatureFightTarget(originalTarget) || isCreatureFightTarget(target);

  ctx.log("combat", `🎯 Fighting fresh battle against ${target.name}...`);

  // A battle may already be active by the time we get here: engageTarget already
  // issued the attack, or the server pulled us in (COMBAT WARNING). Re-issuing the
  // attack command is redundant AND, under the newer server combat code, can hang /
  // time out for ~60s while we sit idle in the outer ring. If we're already in a
  // battle, skip the scan and attack and go straight into the combat loop (advance/engage).
  const preAttackStatus = await getBattleStatus(ctx);
  let battleActive = !!preAttackStatus;
  let attackErrMsg: string | null = null;

  // Only scan and attack if we're not already in a battle
  if (!battleActive) {
    // Initial setup - scan and attack
    let scanResp = await bot.exec("scan", { target_id: target.id });
    if (scanResp.error) {
      const errMsg = scanResp.error.message.toLowerCase();
      if (errMsg.includes("in_battle") || errMsg.includes("in combat")) {
        ctx.log("combat", `⚔️ Scan revealed battle already active with ${target.name} — entering combat loop directly`);
        battleActive = true;
      } else if (errMsg.includes("invalid_target")) {
        ctx.log("combat", `Scan with pirate_id failed - trying name instead...`);
        scanResp = await bot.exec("scan", { target_id: target.name });
      }
    }

    if (!scanResp.error && scanResp.result) {
      const s = scanResp.result as Record<string, unknown>;
      const shipType = (s.ship_type as string) || (s.ship as string) || "unknown";
      const faction = (s.faction as string) || target.faction || "unknown";
      ctx.log("combat", `   Scan: ${target.name} — ${shipType} | Faction: ${faction}`);
    }

    if (!battleActive) {
      const atk = await bot.exec("attack", { target_id: target.id });
      if (atk.error) {
        const msg = atk.error.message.toLowerCase();
        if (msg.includes("not found") || msg.includes("invalid") || msg.includes("not in")) {
          ctx.log("combat", `${target.name} is no longer available`);
          return false;
        }
        attackErrMsg = atk.error.message;
      } else {
        battleActive = true;
      }
    }
  }

  if (!battleActive) {
    ctx.log("error", `Attack failed on ${target.name}: ${attackErrMsg ?? "unknown error"}`);
    return false;
  }

  if (attackErrMsg) {
    // The attack command errored/timed out, but a live battle exists — don't bail.
    // Enter the combat loop so we can advance and close the distance.
    ctx.log("combat", `⚠️ Attack command errored ("${attackErrMsg}") but battle ${preAttackStatus?.battle_id} is active — entering combat loop to advance/engage`);
  } else if (preAttackStatus) {
    ctx.log("combat", `⚔️ Battle already active with ${target.name} — closing to engaged`);
  } else {
    ctx.log("combat", `⚔️ Battle started with ${target.name} — closing to engaged`);
  }

  // 3+ sides = flee immediately before advancing into the fight (prevents killing
  // friendlies / innocents in a multi-side battle that already existed).
  const freshStatus = await getBattleStatus(ctx);
  if (freshStatus && await checkAndFleeFromMultiSideBattle(ctx, freshStatus)) {
    await recloakAfterBattle(ctx, cloakOnStart);
    return true;
  }

  await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);

  // Ensure we're at engaged zone before entering combat loop
  // (especially important when battle was already active and no advance was done)
  const zoneOrder: Record<string, number> = { outer: 0, mid: 1, inner: 2, engaged: 3 };
  let ourZone = "outer";
  for (let attempt = 0; attempt < 3; attempt++) {
    const initStatus = await getBattleStatus(ctx);
    if (!initStatus) {
      ctx.log("combat", `✅ Battle ended during setup — ${target.name} eliminated!`);
      await recloakAfterBattle(ctx, cloakOnStart);
      return true;
    }
    ourZone = initStatus.your_zone || "outer";
    if (ourZone === "engaged") {
      ctx.log("combat", `✅ Already at engaged zone`);
      break;
    }
    const ourZoneNum = zoneOrder[ourZone] ?? 0;
    const targetZoneNum = zoneOrder["engaged"];
    if (ourZoneNum < targetZoneNum) {
      ctx.log("combat", `↩️ Advancing from ${ourZone} to ${Object.keys(zoneOrder).find(k => zoneOrder[k] === ourZoneNum + 1) || "engaged"}...`);
      const beforeUpdate = bot.currentBattle.lastUpdate;
      const advResp = await bot.exec("battle", { action: "advance" });
      if (!advResp.error) {
        await waitForBattleUpdate(ctx, beforeUpdate);
      }
      if (advResp.error) {
        const msg = advResp.error.message.toLowerCase();
        if (msg.includes("no active battle") || msg.includes("not in battle")) {
          // Bot not registered as engaged - need to attack target first
          ctx.log("combat", `⚠️ Advance failed - not registered as engaged, attacking ${target.name}...`);
          await attackTarget(ctx, target);
          await ctx.sleep(2000);
          // Check if battle ended after attack
          const postAttackStatus = await getBattleStatus(ctx);
          if (!postAttackStatus) {
            ctx.log("combat", `✅ Battle ended after re-engaging - ${target.name} eliminated!`);
            await checkAndPraiseMorgThar(ctx, true);
            await recloakAfterBattle(ctx, cloakOnStart);
            return true;
          }
          // Continue to next advance attempt
          continue;
        }
        ctx.log("combat", `⚠️ Advance note: ${advResp.error.message}`);
      }
      await ctx.sleep(5000);
    } else {
      break;
    }
  }

  // Get initial battle status
  let status = await getBattleStatus(ctx);
  if (!status) {
    ctx.log("combat", `✅ Battle ended during setup — ${target.name} eliminated!`);
    await recloakAfterBattle(ctx, cloakOnStart);
    return true;
  }

  let ourCurrentZone = status.your_zone || "outer";
  let lastKnownEnemyZone = "outer";

  while (true) {
    if (bot.state !== "running") return false;

    status = await getBattleStatus(ctx);
    if (!status) {
      ctx.log("combat", `✅ ${target.name} eliminated — battle complete (${tickCount} ticks, victory!)`);
      await checkAndPraiseMorgThar(ctx, true);
      await recloakAfterBattle(ctx, cloakOnStart);
      return true;
    }

    // 3+ sides = flee immediately and hold until battle ends (prevent friendly fire on friendlies)
    const multiSideFled = await checkAndFleeFromMultiSideBattle(ctx, status);
    if (multiSideFled) return true;

    // Check if we're being boarded — if so, immediately switch target to the boarder
    const boarder = checkForBoardingAttempt(status, bot.username);
    if (boarder) {
      ctx.log("combat", `🏴‍☠️ BOARDING ATTEMPT DETECTED! ${boarder.username} (${boarder.player_id}) is boarding us (phase: ${status.boarding?.find(b => b.attacker_id === boarder.player_id)?.phase}) — SWITCHING TARGET!`);
      target = { id: boarder.player_id, name: boarder.username } as NearbyEntity;
      await bot.exec("battle", { action: "target", target_id: target.id });
      // Reset brace detection for new target
      bracedTargets.delete(target.id);
      damageBaseline = 0;
      currentTargetId = target.id;
      // Continue to next iteration to engage the boarder
      continue;
    }

    // Repeater Spool is a high-value NPC that can flee — switch to it immediately
    // if it shows up in this battle and we're not already targeting it.
    const spoolTarget = await switchTargetToRepeaterSpoolIfPresent(ctx, status, target);
    if (spoolTarget && spoolTarget !== target) {
      target = spoolTarget;
      currentTargetId = target.id;
      bracedTargets.delete(target.id);
      damageBaseline = 0;
      continue;
    }

    if (status?.tick !== undefined && lastBattleTick !== undefined && status.tick === lastBattleTick) {
      // Only treat an unchanged server tick as "frozen" once a full real-world
      // tick (10 seconds) has elapsed since we last saw it advance. Polls that
      // land inside the same 10-second tick must NOT be mistaken for a frozen
      // battle — otherwise we falsely declare victory and rejoin.
      if (Date.now() - lastBattleTickTime < 10000) {
        await ctx.sleep(10000 - (Date.now() - lastBattleTickTime));
        continue;
      }
      ctx.log("combat", `⚡ Battle tick frozen at ${status.tick} for 2 consecutive polls — treating as victory`);
      bot.currentBattle.inBattle = false;
      bot.currentBattle.battleId = null;
      bot.currentBattle.participants = [];
      await checkAndPraiseMorgThar(ctx, true);
      await recloakAfterBattle(ctx, cloakOnStart);
      return true;
    }
    // Count real 10-second server ticks instead of arbitrary loop iterations.
    let tickAdvanced = false;
    if (status?.tick !== undefined) {
      if (lastBattleTick === undefined) {
        tickCount += 1;
        tickAdvanced = true;
      } else if (status.tick > lastBattleTick) {
        tickCount += status.tick - lastBattleTick;
        tickAdvanced = true;
      }
    } else {
      const now = Date.now();
      if (!lastBattleTickTime || now - lastBattleTickTime >= 10000) {
        tickCount += 1;
        tickAdvanced = true;
      }
    }
    if (tickAdvanced) {
      lastBattleTick = status?.tick;
      lastBattleTickTime = Date.now();
    }

    if (tickCount > MAX_BATTLE_TICKS) {
      ctx.log("combat", `⚠️ Battle timeout after ${MAX_BATTLE_TICKS} ticks — assuming victory or server issue`);
      await checkAndPraiseMorgThar(ctx, true);
      await recloakAfterBattle(ctx, cloakOnStart);
      return true;
    }

    // Brace detection: track our own damage output. If a hit lands at ~25% of
    // our baseline, the target is likely in brace stance -> switch targets.
    const ourPartFresh = status.participants?.find((p: any) => p.username === bot.username);
    const damageDealtFresh = (ourPartFresh as any)?.damage_dealt ?? 0;
    const damageDeltaFresh = Math.max(0, damageDealtFresh - lastDamageDealt);
    const ourHullPctFresh = (ourPartFresh as any)?.hull_pct ?? -1;
    const tookDamageFresh = lastOurHullPct >= 0 && ourHullPctFresh >= 0 && ourHullPctFresh < lastOurHullPct;
    if (ourHullPctFresh >= 0) lastOurHullPct = ourHullPctFresh;
    if (currentTargetId !== target.id) { damageBaseline = 0; currentTargetId = target.id; }
    if (damageDeltaFresh > damageBaseline) damageBaseline = damageDeltaFresh;
    lastDamageDealt = damageDealtFresh;

    const enemyCountFresh = (status.participants || []).filter((p: any) => p.side_id !== status!.your_side_id && !p.is_destroyed).length;
    if (enemyCountFresh > lastEnemyCount) bracedTargets.clear();
    // If everyone was marked braced but we took damage, someone left brace (can't attack while braced).
    if (tookDamageFresh && enemyCountFresh > 0 && bracedTargets.size >= enemyCountFresh) bracedTargets.clear();
    lastEnemyCount = enemyCountFresh;
    if (bracedTargets.has(target.id) && damageDeltaFresh > 0 && damageBaseline > 0 && damageDeltaFresh >= damageBaseline * 0.5) {
      bracedTargets.delete(target.id);
    }

    if (damageBaseline > 0 && damageDeltaFresh > 0 && damageDeltaFresh <= damageBaseline * 0.4 && target.id && !bracedTargets.has(target.id) && (bot.maxHull <= 0 || (bot.hull / bot.maxHull) * 100 > fleeThreshold)) {
      const selfBoardingFresh = boardingClaims.get(target.id)?.claimer === bot.username;
      if (selfBoardingFresh) {
        ctx.log("combat", `🛡️ ${target.name} appears braced but we are boarding it — staying`);
      } else {
        bracedTargets.add(target.id);
        ctx.log("combat", `🛡️ ${target.name} appears to be in BRACE stance (damage ${damageDeltaFresh} vs baseline ${damageBaseline}) — switching targets`);
      const rosterEnemiesFresh = (status.participants || []).filter((p: any) => p.side_id !== status!.your_side_id && !p.is_destroyed && !(p.ship_class === "station" || (p as any).kind === "station"));
      const nonBracedFresh = rosterEnemiesFresh.filter((p: any) => !bracedTargets.has(p.player_id || p.username || ""));
      if (nonBracedFresh.length > 0) {
        const next = nonBracedFresh[0];
        target = { id: next.player_id || next.username, name: next.username || next.player_id } as NearbyEntity;
        await bot.exec("battle", { action: "target", target_id: target.id });
        damageBaseline = 0;
        currentTargetId = target.id;
        await ctx.sleep(300);
        continue;
      }
      if (rosterEnemiesFresh.length === 0) {
        const nearbyBrace = await acquireEnemyFromNearby(ctx, undefined, maxAttackTier, true);
        if (nearbyBrace && nearbyBrace.id !== target.id) {
          target = nearbyBrace;
          await bot.exec("battle", { action: "target", target_id: target.id });
          damageBaseline = 0;
          currentTargetId = target.id;
          await ctx.sleep(300);
          continue;
        }
      }
      }
      }

    let targetParticipant = status.participants.find(
      p => p.player_id === target.id || p.username === target.name
    );

    if (targetParticipant && target && !targetParticipant.is_destroyed) {
      const coop = await cooperateWithBoardingClaim(ctx, status, target);
      if (coop.brace) {
        await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
        continue;
      }
      if (coop.target && (coop.target.id !== target.id || coop.target.name !== target.name)) {
        target = coop.target;
        await bot.exec("battle", { action: "target", target_id: target.id });
        targetParticipant = status.participants.find(
          p => p.player_id === target.id || p.username === target.name
        );
        await ctx.sleep(300);
      }
    }

    if (targetParticipant && targetParticipant.is_destroyed) {
      ctx.log("combat", `⚠️ ${target.name} marked destroyed but battle still active — finding new target...`);
      const better = pickRealBattleTarget(status, status!.your_side_id);
      if (better) {
        ctx.log("combat", `🎯 Switching to ${better.name} (previous target destroyed)`);
        target = better;
        await bot.exec("battle", { action: "target", target_id: better.id });
        await ctx.sleep(300);
      } else {
        if (hasAnyBattleEnemies(status, status!.your_side_id)) {
          ctx.log("combat", `🚨 Only station/creature enemies remain in battle roster — fleeing battle to unlock prize claim`);
          const fled = await emergencyFleeSpam(ctx, `only station/creature enemies remain`);
          if (fled) await recloakAfterBattle(ctx, cloakOnStart);
          return fled;
        }
        const nearbyEnemy = await acquireEnemyFromNearby(ctx, target.name, maxAttackTier, true);
        if (nearbyEnemy) {
          ctx.log("combat", `🎯 Re-acquired ${nearbyEnemy.name} from nearby scan after target destroyed`);
          target = nearbyEnemy;
          const attackOk = await attackTarget(ctx, target);
          if (!attackOk) {
            const afterAttack = await getBattleStatus(ctx);
            if (!afterAttack) {
              ctx.log("combat", `✅ Battle ended after destroyed target — victory!`);
              await checkAndPraiseMorgThar(ctx, true);
              await recloakAfterBattle(ctx, cloakOnStart);
              return true;
            }
            ctx.log("combat", `⚠️ Re-engagement failed after destroyed target — exiting combat loop`);
            return false;
          }
          await bot.exec("battle", { action: "target", target_id: target.id });
          await ctx.sleep(300);
        } else {
          ctx.log("combat", `✅ No valid targets remaining — battle complete (${tickCount} ticks, victory!)`);
          await checkAndPraiseMorgThar(ctx, true);
          await recloakAfterBattle(ctx, cloakOnStart);
          return true;
        }
      }
      continue;
    }

    if (!targetParticipant && target) {
      const coop = await cooperateWithBoardingClaim(ctx, status, target);
      if (coop.brace) {
        await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
        continue;
      }
      if (coop.target && (coop.target.id !== target.id || coop.target.name !== target.name)) {
        target = coop.target;
        await bot.exec("battle", { action: "target", target_id: target.id });
        await ctx.sleep(300);
        continue;
      }

      const better = pickRealBattleTarget(status, status!.your_side_id);
      if (better && better.name !== target.name) {
        ctx.log("combat", `🎯 Switching target to ${better.name} (previous target left the battle)`);
        target = better;
        await bot.exec("battle", { action: "target", target_id: better.id });
        await ctx.sleep(300);
      } else if (!better) {
        if (hasAnyBattleEnemies(status, status!.your_side_id)) {
          ctx.log("combat", `🚨 Only station/creature enemies remain in battle roster — fleeing battle to unlock prize claim`);
          const fled = await emergencyFleeSpam(ctx, `only station/creature enemies remain`);
          if (fled) await recloakAfterBattle(ctx, cloakOnStart);
          return fled;
        }
        // Newer server combat code omits the enemy from participants, so pickRealBattleTarget
        // is almost always null. Re-acquire the attacker from the nearby scan and keep
        // fighting instead of falsely declaring victory while we're still being shot.
        const nearbyEnemy = await acquireEnemyFromNearby(ctx, target.name, maxAttackTier, true);
        if (nearbyEnemy) {
          ctx.log("combat", `🎯 Re-acquired live enemy ${nearbyEnemy.name} from nearby scan — engaging`);
          target = nearbyEnemy;
          const attackOk = await attackTarget(ctx, target);
          if (!attackOk) {
            const afterAttack = await getBattleStatus(ctx);
            if (!afterAttack) {
              ctx.log("combat", `✅ Battle ended after failed re-engagement — victory!`);
              await checkAndPraiseMorgThar(ctx, true);
              await recloakAfterBattle(ctx, cloakOnStart);
              return true;
            }
            ctx.log("combat", `⚠️ Re-engagement failed but battle still active — exiting combat loop`);
            return false;
          }
          await bot.exec("battle", { action: "target", target_id: target.id });
          await ctx.sleep(300);
          targetParticipant = undefined as any;
        } else {
          ctx.log("combat", `🚨 Only station/creature enemies remain — fleeing battle to unlock prize claim`);
          const fled = await emergencyFleeSpam(ctx, `only station/creature enemies remain`);
          if (fled) await recloakAfterBattle(ctx, cloakOnStart);
          return fled;
        }
      }
    }

    await bot.refreshShip();
    const hullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    const shieldPct = bot.maxShield > 0 ? Math.round((bot.shield / bot.maxShield) * 100) : 100;
    const damageThisTick = Math.max(0, lastHull - bot.hull);
    lastHull = bot.hull;

    const hasAmmo = await ensureAmmoLoaded(ctx, ammoThreshold, maxReloadAttempts, ammoReloadAbsoluteThreshold, ammoReloadPercentThreshold);
    if (!hasAmmo) {
      ctx.log("combat", `⚠️ No ammo reloaded — continuing fight (meat-shield if cargo empty)`);
    }

    // In-combat emergency field repair / shield top-up (hunter style)
    if (repairThreshold > 0) {
      let didAction = false;
      if (hullPct <= repairThreshold) {
        ctx.log("combat", `🛠️ Hull ${hullPct}% ≤ repairThreshold — using repair kits in combat!`);
        if (await useRepairKits(ctx)) didAction = true;
      }
      if (shieldPct <= repairThreshold) {
        ctx.log("combat", `🛡️ Shields ${shieldPct}% ≤ repairThreshold — topping up shields in combat!`);
        if (await topUpShields(ctx, shieldRechargePct / 100)) didAction = true;
      }
      if (didAction) {
        await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
        continue;
      }
    }

    const enemyStance = targetParticipant?.stance || "unknown";
    const enemyZone = targetParticipant?.zone || "unknown";

    // Enemy isn't in the participants roster (newer server combat code). We still know
    // who we're fighting via `target` (re-acquired from the nearby scan), so keep
    // attacking, hold fire stance, and close to engaged range.
    if (!targetParticipant && target) {
      ctx.log("combat", `Tick ${tickCount}: Enemy not in roster — keeping ${target.name} targeted/engaged | Hull=${hullPct}% | Shields=${shieldPct}% | Dmg=${damageThisTick}`);
      await attackTarget(ctx, target);
      await bot.exec("battle", { action: "target", target_id: target.id });

      // Refresh status to get current zone after targeting
      const currentStatus = await getBattleStatus(ctx);
      if (!currentStatus) {
        ctx.log("combat", `✅ Battle ended during enemy tracking - ${target.name} eliminated!`);
        await checkAndPraiseMorgThar(ctx, true);
        await recloakAfterBattle(ctx, cloakOnStart);
        return true;
      }
      
      const ourZoneNow = currentStatus.your_zone || "outer";
      if (ourZoneNow !== "engaged") {
        ctx.log("combat", `↩️ Advancing from ${ourZoneNow} to engaged (enemy not in roster)`);
        const beforeUpdate = bot.currentBattle.lastUpdate;
        const adv = await bot.exec("battle", { action: "advance" });
        if (!adv.error) {
          await waitForBattleUpdate(ctx, beforeUpdate);
        }
        if (adv.error) {
          const errMsg = adv.error.message.toLowerCase();
          if (errMsg.includes("not in battle") || errMsg.includes("no active battle")) {
            // Bot not registered as engaged - re-acquire enemy and attack
            ctx.log("combat", `⚠️ Advance failed - not registered as engaged, re-acquiring enemy...`);
            if (hasAnyBattleEnemies(currentStatus, currentStatus.your_side_id)) {
              ctx.log("combat", `🚨 Only station/creature enemies remain in battle roster — fleeing battle to unlock prize claim`);
              const fled = await emergencyFleeSpam(ctx, `only station/creature enemies remain`);
              if (fled) await recloakAfterBattle(ctx, cloakOnStart);
              return fled;
            }
            const nearbyEnemy = await acquireEnemyFromNearby(ctx, target.name, maxAttackTier, true);
            if (nearbyEnemy) {
              ctx.log("combat", `🎯 Re-acquired live enemy ${nearbyEnemy.name} - attacking...`);
              target = nearbyEnemy;
              const attackOk = await attackTarget(ctx, target);
              if (!attackOk) {
                const afterAttack = await getBattleStatus(ctx);
                if (!afterAttack) {
                  ctx.log("combat", `✅ Battle ended after failed re-engagement — victory!`);
                  await checkAndPraiseMorgThar(ctx, true);
                  await recloakAfterBattle(ctx, cloakOnStart);
                  return true;
                }
                ctx.log("combat", `⚠️ Re-engagement failed but battle still active — exiting combat loop`);
                return false;
              }
              await bot.exec("battle", { action: "target", target_id: target.id });
              await ctx.sleep(2000);
        } else {
          ctx.log("combat", `🚨 Only station/creature enemies remain — fleeing battle to unlock prize claim`);
          const fled = await emergencyFleeSpam(ctx, `only station/creature enemies remain`);
          if (fled) await recloakAfterBattle(ctx, cloakOnStart);
          return fled;
        }
          } else {
            // Log other advance errors but continue trying
            ctx.log("combat", `⚠️ Advance note: ${adv.error.message}`);
          }
        }
        // Give server time to process advance, then check zone
        await ctx.sleep(5000);
        const postAdvStatus = await getBattleStatus(ctx);
        if (!postAdvStatus) {
          ctx.log("combat", `✅ Battle ended after advance - ${target.name} eliminated!`);
          await checkAndPraiseMorgThar(ctx, true);
          await recloakAfterBattle(ctx, cloakOnStart);
          return true;
        }
        // If still not at engaged, we need multiple advances - log and continue
        if (postAdvStatus.your_zone !== "engaged") {
          ctx.log("combat", `Still at ${postAdvStatus.your_zone} after advance - will try again next tick`);
        }
      } else {
        ctx.log("combat", `✅ Already at engaged zone - battle should be progressing`);
      }
      await ctx.sleep(5000);
      continue;
    }

    ctx.log("combat", `Tick ${tickCount}: Enemy=${enemyStance}/${enemyZone} | Hull=${hullPct}% | Shields=${shieldPct}% | Dmg=${damageThisTick}`);

    const enemyZoneNum = zoneDirMap[enemyZone] ?? 0;
    ourCurrentZone = status.your_zone || ourCurrentZone;
    const ourZoneNum = zoneDirMap[ourCurrentZone] ?? 0;

    if (targetParticipant && targetParticipant.zone) {
      if (targetParticipant.zone !== lastKnownEnemyZone) {
        const prevDir = zoneDirMap[lastKnownEnemyZone] ?? 0;
        const newDir = zoneDirMap[targetParticipant.zone] ?? 0;
        if (newDir > prevDir) {
          ctx.log("combat", `⚠️ ${target.name} advancing: ${lastKnownEnemyZone} → ${targetParticipant.zone}`);
        } else if (newDir < prevDir) {
          ctx.log("combat", `${target.name} retreating: ${lastKnownEnemyZone} → ${targetParticipant.zone}`);
        }
        lastKnownEnemyZone = targetParticipant.zone;
      }
    }

    // Range-based target switching: if current target is fleeing (out of range)
    // and there's a closer hostile in the battle, switch to it instead of
    // endlessly chasing while other enemies pound on us.
    if (targetParticipant && target && status) {
      const liveStatus = status;
      const targetZoneNum = zoneDirMap[targetParticipant.zone || "outer"] ?? 0;
      const ourZoneNum = zoneDirMap[ourCurrentZone] ?? 0;
      if (targetZoneNum <= ourZoneNum - 2 && ourCurrentZone !== "engaged") {
        const closerEnemy = liveStatus.participants.find(p => {
          if (p.side_id === liveStatus.your_side_id || p.is_destroyed) return false;
          if (p.player_id === target.id || p.username === target.name) return false;
          const pZone = p.zone || "outer";
          const pZoneNum = zoneDirMap[pZone] ?? 0;
          return pZoneNum > targetZoneNum;
        });
        if (closerEnemy) {
          ctx.log("combat", `🎯 Switching to ${closerEnemy.username || closerEnemy.player_id} (closer than fleeing ${target.name})`);
          target = { id: closerEnemy.player_id || closerEnemy.username, name: closerEnemy.username || closerEnemy.player_id } as NearbyEntity;
          await bot.exec("battle", { action: "target", target_id: target.id });
          targetParticipant = closerEnemy;
          await ctx.sleep(300);
        }
      }
    }

    if (hullPct <= fleeThreshold) {
      ctx.log("combat", `💀 Hull critical (${hullPct}%) — FLEEING!`);
      const fled = await emergencyFleeSpam(ctx, "hull critical during combat");
      return fled;
    }

    // Stay within 1 zone of enemy to maintain firing range
    const zoneDiff = ourZoneNum - enemyZoneNum;

    if (fightAtEngaged()) {
      const ourZoneNow = status.your_zone || "outer";
      const enemyZone = targetParticipant?.zone || "outer";
      const ourZoneNum = zoneDirMap[ourZoneNow] ?? 0;
      const enemyZoneNum = zoneDirMap[enemyZone] ?? 0;

      if (ourZoneNow !== "engaged") {
        ctx.log("combat", `⚔️ Advancing from ${ourZoneNow} to engaged (stay-at-engaged)`);
        const beforeUpdate = bot.currentBattle.lastUpdate;
        const advResp = await bot.exec("battle", { action: "advance" });
        if (!advResp.error) {
          await waitForBattleUpdate(ctx, beforeUpdate);
        }
        if (advResp.error) {
          const errMsg = advResp.error.message.toLowerCase();
          if (errMsg.includes("no active battle") || errMsg.includes("not in battle")) {
            const stillInBattle = await getBattleStatus(ctx);
            if (stillInBattle) {
              ctx.log("combat", `⚠️ Advance failed but battle still active — not registered as engaged, attacking ${target.name}...`);
              await attackTarget(ctx, target);
              await bot.exec("battle", { action: "target", target_id: target.id });
              await ctx.sleep(5000);
              continue;
            }
            ctx.log("combat", "✅ Battle ended (advance failed: not in battle) - victory!");
            await checkAndPraiseMorgThar(ctx, true);
            await recloakAfterBattle(ctx, cloakOnStart);
            return true;
          }
          ctx.log("error", "Advance to engaged failed: " + advResp.error.message);
        }
        await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
      } else {
        ctx.log("combat", `⚔️ Already at engaged zone (stay-at-engaged)`);
      }

      if (targetParticipant && status) {
        const targetZoneNum = zoneDirMap[targetParticipant.zone || "outer"] ?? 0;
        const ourNum = zoneDirMap[status.your_zone || "outer"] ?? 0;
        if (targetZoneNum <= ourNum - 2) {
          const ourSideId = status!.your_side_id;
          const currentTargetId = target.id;
          const currentTargetName = target.name;
          const closerEnemy = status.participants.find(p => {
            if ((ourSideId != null && p.side_id === ourSideId) || p.is_destroyed) return false;
            if (p.player_id === currentTargetId || p.username === currentTargetName) return false;
            const pZone = p.zone || "outer";
            const pZoneNum = zoneDirMap[pZone] ?? 0;
            return pZoneNum > targetZoneNum;
          });
          if (closerEnemy) {
            ctx.log("combat", `🎯 Switching to ${closerEnemy.username || closerEnemy.player_id} (current target fled out of range)`);
            target = { id: closerEnemy.player_id || closerEnemy.username, name: closerEnemy.username || closerEnemy.player_id } as NearbyEntity;
            await bot.exec("battle", { action: "target", target_id: target.id });
            targetParticipant = closerEnemy;
            await ctx.sleep(300);
          }
        }
      }

      await attackTarget(ctx, target);
      await bot.exec("battle", { action: "target", target_id: target.id });
      await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
      continue;
    }

    // Hunters brawl: close to engaged and hold ground. Never retreat to match a
    // kiting enemy — that just runs us out of the fight. The server auto-fires
    // from our current zone; we only advance when the enemy is 2+ zones ahead.
    if (zoneDiff < -1) {
      ctx.log("combat", `⚔️ Advancing from ${ourCurrentZone} to close distance to enemy at ${enemyZone}`);
      const beforeUpdate = bot.currentBattle.lastUpdate;
      const advResp = await bot.exec("battle", { action: "advance" });
      if (!advResp.error) {
        await waitForBattleUpdate(ctx, beforeUpdate);
      }
      if (advResp.error) {
        const errMsg = advResp.error.message.toLowerCase();
        if (errMsg.includes("no active battle") || errMsg.includes("not in battle")) {
          ctx.log("combat", `✅ Battle ended (advance failed: not in battle) - victory!`);
          return true;
        }
        ctx.log("error", `Advance failed: ${advResp.error.message}`);
      }
      await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
    } else {
      await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
    }
  }
}

const PLAYER_KEYWORDS = ["pirate", "drifter", "raider", "outlaw", "bandit", "corsair", "marauder", "hostile", "executioner", "sentinel", "prowler", "apex", "razor", "striker", "rampart", "stalwart", "bastion", "onslaught", "iron", "strike"];

/**
 * Like isPlayerParticipant, but also probes the live get_nearby to disambiguate
 * a "player-looking" battle participant that is actually a creature or pirate we
 * should be fighting (e.g. a creature that attacked us from outside scan range and
 * isn't yet in the wildlife store). Returns true only for genuine human/player foes.
 */
async function isGenuinePlayer(ctx: RoutineContext, name: string | undefined): Promise<boolean> {
  if (!name) return false;
  if (isCreatureName(name)) return false;
  const lower = name.toLowerCase();
  if (PLAYER_KEYWORDS.some(kw => lower.includes(kw))) return false;
  try {
    const resp = await ctx.bot.exec("get_nearby");
    if (!resp.error && resp.result) {
      const entities = parseNearby(resp.result);
      const match = entities.find(e =>
        e.name === name || e.name.toLowerCase() === lower || e.name.toLowerCase().includes(lower)
      );
      if (match) {
        if (match.isCreature) return false;
        if (match.isNPC) return false;
        if (match.isPirate) return false;
        return true;
      }
    }
  } catch {
    /* non-fatal */
  }
  return false;
}

/** Pick a real enemy participant from the current battle (opposite side of ourSideId).
 *  Prefers boss-like names when present. Stations are excluded — they cannot be
 *  attacked. Returns null if no valid enemy is listed yet. */
function pickRealBattleTarget(
  status: BattleStatus | null | undefined,
  ourSideId?: number,
): NearbyEntity | null {
  if (!status?.participants || status.participants.length === 0) return null;

  // Validate ourSideId - must be a valid number from the sides present
  const validSides = status.sides?.map(s => s.side_id) || [];
  const ourSide = (ourSideId !== undefined && validSides.includes(ourSideId))
    ? ourSideId
    : status!.your_side_id;

  // If we still don't have a valid side, we can't determine enemies
  if (ourSide === undefined || ourSide === null) return null;

  const enemies = status.participants.filter(p =>
    p.side_id !== ourSide &&
    !p.is_destroyed &&
    (p.player_id || p.username)
  );
  if (enemies.length === 0) return null;

  const nonStation = enemies.filter(p => {
    const shipClass = (p.ship_class || "").toLowerCase();
    const kind = (p as any).kind || "";
    return shipClass !== "station" && kind.toLowerCase() !== "station";
  });
  if (nonStation.length === 0) return null;
  const source = nonStation;

  // A Repeater Spool is a high-value NPC that can flee — destroy it first,
  // ahead of any pirate, boss, or shield-sorted enemy.
  const spool = source.find((p: any) => isRepeaterSpoolName(p.username || p.player_id || ""));
  if (spool) {
    return {
      id: spool.player_id || spool.username || "",
      name: spool.username || spool.player_id || "Repeater Spool",
    } as NearbyEntity;
  }

  // Prefer serious threats / bosses by name (covers Overlord, Grand Marshal, etc.)
  const bossish = source.find(p => {
    const name = (p.username || p.player_id || "").toLowerCase();
    return /overlord|grand marshal|warlord|admiral|nyx|korr|boss|alpha|omega|prime|executioner|sentinel|apex|razor|striker/.test(name);
  });
  const sortedByShields = source.sort(
    (a, b) =>
      (a.shield_pct ?? a.shield_percent ?? 100) -
      (b.shield_pct ?? b.shield_percent ?? 100),
  );
  const chosen = bossish || sortedByShields[0];

  return {
    id: chosen.player_id || chosen.username || "",
    name: chosen.username || chosen.player_id || "enemy",
  } as NearbyEntity;
}

/**
 * Returns true when the battle roster has at least one enemy (opposite side, not destroyed).
 * Used to distinguish "server omitted enemies from participants" (roster empty → safe to
 * fall back to get_nearby) from "only non-targetable enemies remain" (roster has stations/
 * creatures → do NOT fall back to get_nearby, flee instead).
 */
function hasAnyBattleEnemies(status: BattleStatus | null | undefined, ourSideId?: number): boolean {
  if (!status?.participants || status.participants.length === 0) return false;
  const side = ourSideId !== undefined && status.sides?.some(s => s.side_id === ourSideId)
    ? ourSideId
    : status.your_side_id;
  if (side === undefined || side === null) return false;
  return status.participants.some(p => p.side_id !== side && !p.is_destroyed);
}

/**
 * Pick a station enemy from the battle roster (non-destroyed, opposite side).
 * Used by fleet/arena mode to keep attacking a pirate station until it is
 * destroyed, instead of fleeing when it is the only enemy left.
 */
function pickStationTargetFromBattle(
  status: BattleStatus | null | undefined,
  ourSideId?: number,
): NearbyEntity | null {
  if (!status?.participants || status.participants.length === 0) return null;
  const side = ourSideId !== undefined && status.sides?.some(s => s.side_id === ourSideId)
    ? ourSideId
    : status.your_side_id;
  if (side === undefined || side === null) return null;
  const station = status.participants.find(p =>
    p.side_id !== side &&
    !p.is_destroyed &&
    (p.player_id || p.username) &&
    ((p.ship_class || "").toLowerCase() === "station" || ((p as any).kind || "").toLowerCase() === "station")
  );
  if (!station) return null;
  return {
    id: station.player_id || station.username || "",
    name: station.username || station.player_id || "station",
  } as NearbyEntity;
}

/**
 * If a Repeater Spool (high-value NPC that can flee) is present as an enemy in
 * the current battle and we are not already targeting it, switch targets to it
 * immediately — before it can escape. Returns the (possibly new) target.
 */
export async function switchTargetToRepeaterSpoolIfPresent(
  ctx: RoutineContext,
  status: BattleStatus | null | undefined,
  currentTarget: NearbyEntity | null,
): Promise<NearbyEntity | null> {
  if (!status?.participants || status.participants.length === 0) return null;
  const ourSide = status.your_side_id;
  if (ourSide === undefined || ourSide === null) return null;
  const spool = status.participants.find(
    (p: any) => p.side_id !== ourSide && !p.is_destroyed && isRepeaterSpoolName(p.username || p.player_id || ""),
  );
  if (!spool) return null;
  const spoolId = spool.player_id || spool.username || "";
  const spoolName = spool.username || spool.player_id || "Repeater Spool";
  if (
    currentTarget &&
    (currentTarget.id === spoolId || currentTarget.name === spoolName)
  ) {
    return currentTarget; // already targeting it
  }
  const target = { id: spoolId, name: spoolName } as NearbyEntity;
  ctx.log("combat", `🪤 Repeater Spool detected in battle — switching target immediately: ${spoolName}`);
  await ctx.bot.exec("battle", { action: "target", target_id: target.id });
  return target;
}

/**
 * Re-acquire a live enemy from get_nearby.
 *
 * NOTE: The newer server combat code OMITS the attacking enemy from
 * get_battle_status().participants — every battle reports only our own bot as a
 * participant. We therefore can't trust the battle roster to tell us who is shooting
 * us. get_nearby still lists pirate (and optionally creature) targets, so we fall back
 * to it. `preferName` biases the pick toward the known attacker (e.g. from a COMBAT
 * WARNING) when several pirates are visible.
 */
async function acquireEnemyFromNearby(
  ctx: RoutineContext,
  preferName?: string,
  maxAttackTier: PirateTier = "large",
  onlyNPCs = true,
  huntCreatures = false,
): Promise<NearbyEntity | null> {
  const { bot } = ctx;
  const resp = await bot.exec("get_nearby");
  if (resp.error || !resp.result) return null;
  const entities = parseNearby(resp.result);
  const pirates = entities.filter(e => isPirateTarget(e, onlyNPCs, maxAttackTier) && (e.shipClass || "").toLowerCase() !== "station" && ((e as any).kind || "").toLowerCase() !== "station");
  if (pirates.length > 0) {
    if (preferName) {
      const hit = pirates.find(p =>
        p.name === preferName || p.name.toLowerCase().includes(preferName.toLowerCase())
      );
      if (hit) return hit;
    }
    return pirates[0];
  }
  // Re-acquire creatures too. This is both for huntCreatures mode AND for
  // self-defense: a creature that pulls us into battle must be fought back even
  // if huntCreatures is disabled (a creature is not a player).
  const creatures = entities.filter(e => isCreatureTarget(e, true));
  if (creatures.length > 0) {
    if (preferName && isCreatureName(preferName)) {
      const hit = creatures.find(c =>
        c.name === preferName || c.name.toLowerCase().includes(preferName.toLowerCase())
      );
      if (hit) return hit;
    }
    if (huntCreatures || (preferName && isCreatureName(preferName))) {
      return creatures[0];
    }
  }
  // Re-acquire repeaters too: like creatures, the battle roster's id is not the
  // id the `attack` command accepts — only get_nearby's repeater_id is. Without
  // this the hunter sits in the battle without ever being registered as engaged.
  // Only take a repeater when it is the named enemy, otherwise a repeater that
  // happens to share the POI would hijack a creature/pirate fight.
  const repeaters = entities.filter(e => isRepeaterTarget(e));
  if (repeaters.length > 0 && (!preferName || isRepeaterName(preferName))) {
    if (preferName) {
      const hit = repeaters.find(r =>
        r.name === preferName || r.name.toLowerCase().includes(preferName.toLowerCase())
      );
      if (hit) return hit;
    }
    return repeaters[0];
  }
  return null;
}

/** Issue attack on a target, falling back to the name if the id is rejected. */
async function attackTarget(ctx: RoutineContext, target: NearbyEntity): Promise<boolean> {
  const { bot } = ctx;
  // Never issue a fresh `attack` while already in battle — the server treats us as
  // already engaged and the mutation never resolves (hangs ~180s awaiting
  // action_result, freezing the routine until stop). Re-targeting is handled via
  // `battle { action: "target" }` by the caller.
  if (bot.isInBattle()) {
    ctx.log("combat", `Already in battle — retargeting ${target.name} instead of re-attacking`);
    await bot.exec("battle", { action: "target", target_id: target.id });
    return true;
  }
  let resp = await bot.exec("attack", { target_id: target.id });
  if (resp.error) {
    const msg = resp.error.message.toLowerCase();
    if (msg.includes("not found") || msg.includes("invalid") || msg.includes("not in") || msg.includes("at your location")) {
      ctx.log("combat", `Attack with id failed for ${target.name} — trying name...`);
      resp = await bot.exec("attack", { target_id: target.name });
    }
  }
  if (resp.error) {
    // "already in a battle" / "already engaged" are fine — it just means we're in.
    if (!/already/.test(resp.error.message.toLowerCase())) {
      ctx.log("combat", `Attack on ${target.name} failed: ${resp.error.message}`);
    }
    return false;
  }
  return true;
}

const MORG_THAR_NAME = "Morg'Thar";

/**
 * Check if we just battled alongside Morg'Thar and send a Klingon praise message.
 * This is called after a battle ends successfully.
 */
export async function checkAndPraiseMorgThar(
  ctx: RoutineContext,
  battleJustEnded: boolean,
): Promise<void> {
  if (!battleJustEnded) return;

  const { bot } = ctx;
  const aiChatService = (globalThis as any).aiChatService;
  if (!aiChatService || typeof aiChatService.translateToKlingon !== "function") {
    ctx.log("combat", "AI Chat service not available for Morg'Thar praise");
    return;
  }

  const battleStatus = await getBattleStatus(ctx);
  if (!battleStatus) return;

  const wasWithMorgThar = battleStatus.participants.some(p => 
    p.username?.toLowerCase() === MORG_THAR_NAME.toLowerCase() ||
    p.player_id?.toLowerCase() === MORG_THAR_NAME.toLowerCase()
  );

  if (!wasWithMorgThar) {
    ctx.log("combat", "Did not fight alongside Morg'Thar this battle");
    return;
  }

  const ourPlayerName = bot.username;
  const praiseMessage = `${ourPlayerName} and I have defeated our enemies together. A victory worthy of the Empire!`;

  ctx.log("combat", `Translating praise for Morg'Thar to Klingon...`);
  const translation = await aiChatService.translateToKlingon(
    praiseMessage,
    "battle",
    ourPlayerName
  );

  if (!translation.ok) {
    ctx.log("combat", `Klingon translation failed: ${translation.error}`);
    return;
  }

  const klingonMessage = translation.message || praiseMessage;
  ctx.log("combat", `Sending Klingon praise to system chat: ${klingonMessage}`);

  const chatResp = await bot.exec("chat", {
    channel: "system",
    content: klingonMessage,
  });

  if (chatResp.error) {
    ctx.log("error", `Failed to send Klingon praise: ${chatResp.error.message}`);
  }
}

export async function fightJoinedBattle(
  ctx: RoutineContext,
  target: NearbyEntity | null,
  fleeThreshold: number,
  fleeFromTier: PirateTier,
  maxAttackTier: PirateTier,
  repairThreshold: number = 0,
  canFlee: boolean = true,
  shieldRechargePct: number = 80,
  onlyNPCs: boolean = false,
  cloakOnStart: boolean = false,
  stayAtEngaged: boolean = false,
  ammoThreshold: number = 5,
  maxReloadAttempts: number = 3,
  ammoReloadAbsoluteThreshold: number = 1,
  ammoReloadPercentThreshold: number = 25,
  nullCannonBraceCycle: boolean = false,
  fightRemainingStations: boolean = false,
): Promise<boolean> {
  const { bot } = ctx;
  const MAX_BATTLE_TICKS = 60;

  let currentTarget = target;

  // Brace-stance detection via damage output.
  const bracedTargetsJoined = new Set<string>();
  let lastDamageDealtJoined = 0;
  let damageBaselineJoined = 0;
  let currentTargetIdJoined = target?.id || "";
  let lastEnemyCountJoined = 0;
  let lastOurHullPctJoined = -1;

  let lastNullCannonTick: number | undefined;
  let nullCannonPhase = 0;

  // If the caller passed a stale or unrelated target (common after attack timeout
  // when a boss jumped us), pick a real participant from the actual battle.
  let status = await getBattleStatus(ctx);
  if (status) {
    const isValid = currentTarget && status.participants.some(
      p => p.player_id === currentTarget!.id || p.username === currentTarget!.name
    );
    if (!isValid) {
      const better = pickRealBattleTarget(status, status!.your_side_id);
      if (better) {
        ctx.log("combat", `Original target ${currentTarget?.name ?? "none"} not in this battle — auto-targeting real enemy ${better.name}`);
        currentTarget = better;
      } else {
        currentTarget = null;
      }
    }
  }

  // When joining an EXISTING battle (the only path into fightJoinedBattle — fresh
  // battles go through fightFreshBattle), the caller's target is often a synthetic
  // `fakeTarget` built from the battle roster. For creatures the roster's id is NOT
  // the id the `attack` command accepts (only get_nearby's `creature_id` is), so
  // attacking with it silently fails: the bot ends up "in" the battle but never
  // registered as engaged, the server never auto-fires, and the hunter just sits in
  // the outer ring and dies (most visible after a client restart mid-battle).
  //
  // Only re-acquire from get_nearby when the roster has NO enemies at all — the
  // newer server combat code sometimes omits enemies from participants. NEVER pull
  // a target from outside the battle when the roster already lists enemies: that
  // target is not an enemy in this battle and the server rejects it with
  // "Target is not an enemy in this battle."
  if (!currentTarget) {
    const hasAnyEnemies = hasAnyBattleEnemies(status, status!.your_side_id);
    if (!hasAnyEnemies) {
      const nearbyEnemy = await acquireEnemyFromNearby(ctx, undefined, maxAttackTier, onlyNPCs);
      if (nearbyEnemy) {
        ctx.log("combat", `Re-acquired enemy from nearby scan: ${nearbyEnemy.name} (id ${nearbyEnemy.id})`);
        currentTarget = nearbyEnemy;
      }
    }
  }

  // How we "engage" depends on whether we're already a battle participant:
  //  - If we are NOT yet a participant (freshly pulled in), we must `attack` to register.
  //  - If we ARE already a participant (e.g. a battle that survived a client restart),
  //    `attack` HANGS for ~180s and the server still rejects `advance`, so we must NOT
  //    attack. Instead we (re)target the enemy and set fire stance; the server auto-fires
  //    at our targeted enemy and we advance. A hunter NEVER flees a one-shot creature it
  //    can crush — it fights it.
  let alreadyEngaged = !!status?.is_participant;
  const doEngage = async (t: NearbyEntity): Promise<boolean> => {
    if (alreadyEngaged) {
      await bot.exec("battle", { action: "target", target_id: t.id });
      await bot.exec("battle", { action: "stance", stance: "fire" });
      return true;
    }
    const ok = await attackTarget(ctx, t);
    if (ok) {
      alreadyEngaged = true;
    } else {
      // Attack rejected (e.g. "already in a battle") — we're engaged, just retarget.
      await bot.exec("battle", { action: "target", target_id: t.id });
      await bot.exec("battle", { action: "stance", stance: "fire" });
      alreadyEngaged = true;
    }
    return ok;
  };

  ctx.log("combat", `🎯 Fighting in joined battle${currentTarget ? ` — targeting ${currentTarget.name}` : ''}`);

  if (currentTarget) {
    await doEngage(currentTarget);
  }
  await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);

  // 3+ sides = flee immediately before advancing into the fight (prevents killing
  // friendlies / innocents in a multi-side battle that already existed).
  const joinedStatus = await getBattleStatus(ctx);
  if (joinedStatus && await checkAndFleeFromMultiSideBattle(ctx, joinedStatus)) {
    await recloakAfterBattle(ctx, cloakOnStart);
    return true;
  }

  // Immediate readiness check after engaging — do not blindly advance if we're
  // already critically wounded or can top-up shields before moving into range.
  await bot.refreshShip();
  const startHullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
  const startShieldPct = bot.maxShield > 0 ? Math.round((bot.shield / bot.maxShield) * 100) : 100;
  if (startHullPct <= fleeThreshold && canFlee) {
    ctx.log("combat", `🚨 Hull ${startHullPct}% ≤ fleeThreshold (${fleeThreshold}%) on battle start — emergency flee!`);
    const fled = await emergencyFleeSpam(ctx, `critical hull ${startHullPct}% on battle start`);
    return fled;
  }
  if (repairThreshold > 0 && startShieldPct <= repairThreshold && shieldRechargePct > 0) {
    ctx.log("combat", `🛡️ Shields ${startShieldPct}% ≤ repairThreshold (${repairThreshold}%) — recharging before advancing`);
    await topUpShields(ctx, shieldRechargePct / 100);
    await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
  }
  if (repairThreshold > 0 && startHullPct <= repairThreshold) {
    ctx.log("combat", `🛠️ Hull ${startHullPct}% ≤ repairThreshold (${repairThreshold}%) — repairing before advancing`);
    if (await useRepairKits(ctx)) {
      await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
    }
  }

  // Ensure we're at engaged zone before entering combat loop
  const postSetupStatus = await getBattleStatus(ctx);
  let ourZone = postSetupStatus?.your_zone || "outer";
  if (ourZone !== "engaged") {
    ctx.log("combat", `Current zone: ${ourZone} — advancing to engaged...`);
    const zoneOrder: Record<string, number> = { outer: 0, mid: 1, inner: 2, engaged: 3 };
    const ourZoneNum = zoneOrder[ourZone] ?? 0;
    const targetZoneNum = zoneOrder["engaged"];
    for (let z = ourZoneNum + 1; z <= targetZoneNum; z++) {
      const zoneName = Object.keys(zoneOrder).find(k => zoneOrder[k] === z) || "engaged";
      ctx.log("combat", `Advancing to ${zoneName}...`);
      const beforeUpdate = bot.currentBattle.lastUpdate;
      const advResp = await bot.exec("battle", { action: "advance" });
      if (!advResp.error) {
        await waitForBattleUpdate(ctx, beforeUpdate);
      }
      if (advResp.error) {
        const msg = advResp.error.message.toLowerCase();
        if (msg.includes("no active battle") || msg.includes("not in battle")) {
          // Bot not registered as engaged - need to ensure we're attacking the target
          if (currentTarget) {
            ctx.log("combat", `⚠️ Advance failed - not registered as engaged, ensuring attack on ${currentTarget.name}...`);
            // Never re-issue `attack` if we're already a participant — it hangs.
            if (status?.is_participant) {
              await bot.exec("battle", { action: "target", target_id: currentTarget.id });
            } else {
              await attackTarget(ctx, currentTarget);
              await bot.exec("battle", { action: "target", target_id: currentTarget.id });
            }
            await ctx.sleep(5000);
            // Check if battle is still active
            const afterAttackStatus = await getBattleStatus(ctx);
            if (!afterAttackStatus) {
              ctx.log("combat", `✅ Battle ended after re-engaging - victory!`);
              await checkAndPraiseMorgThar(ctx, true);
              await recloakAfterBattle(ctx, cloakOnStart);
              return true;
            }
            // If still in battle, re-check zone and try advance again
            const recheckZone = afterAttackStatus.your_zone || "outer";
            if (recheckZone === "engaged") {
              ctx.log("combat", `✅ Now at engaged zone after re-engaging`);
              break;
            }
            // Continue to next advance attempt
            continue;
          }
          ctx.log("combat", `✅ Battle ended (advance failed: not in battle, no target) - victory!`);
          await checkAndPraiseMorgThar(ctx, true);
          await recloakAfterBattle(ctx, cloakOnStart);
          return true;
        }
        ctx.log("error", `Advance to ${zoneName} failed: ${advResp.error.message}`);
      }
      await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
      
      // Check hull/shield after each advance step — we may be taking fire while closing distance
      await bot.refreshShip();
      const advHullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
      const advShieldPct = bot.maxShield > 0 ? Math.round((bot.shield / bot.maxShield) * 100) : 100;
      if (advHullPct <= fleeThreshold && canFlee) {
        ctx.log("combat", `🚨 Hull ${advHullPct}% ≤ fleeThreshold (${fleeThreshold}%) during advance — emergency flee!`);
        const fled = await emergencyFleeSpam(ctx, `critical hull ${advHullPct}% during advance`);
        return fled;
      }
      if (repairThreshold > 0 && advShieldPct <= repairThreshold && shieldRechargePct > 0) {
        ctx.log("combat", `🛡️ Shields ${advShieldPct}% ≤ repairThreshold (${repairThreshold}%) — recharging during advance`);
        await topUpShields(ctx, shieldRechargePct / 100);
        await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
      }
      if (repairThreshold > 0 && advHullPct <= repairThreshold) {
        ctx.log("combat", `🛠️ Hull ${advHullPct}% ≤ repairThreshold (${repairThreshold}%) — repairing during advance`);
        if (await useRepairKits(ctx)) {
          await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
        }
      }
    }
  }

  let lastKnownEnemyZone = "outer";
  let tickCount = 0;
  let lastBattleTick: number | undefined;
let lastBattleTickTime = 0;

  while (true) {
    if (bot.state !== "running") return false;

    const status = await getBattleStatus(ctx);
    if (!status) {
      ctx.log("combat", `✅ Battle complete — victory! (${tickCount} ticks)`);
      await checkAndPraiseMorgThar(ctx, true);
      await recloakAfterBattle(ctx, cloakOnStart);
      return true;
    }

    // 3+ sides = flee immediately and hold until battle ends (prevent friendly fire on friendlies)
    const multiSideFled = await checkAndFleeFromMultiSideBattle(ctx, status);
    if (multiSideFled) return true;

    // Check if we're being boarded — if so, immediately switch target to the boarder
    const boarder = checkForBoardingAttempt(status, bot.username);
    if (boarder) {
      ctx.log("combat", `🏴‍☠️ BOARDING ATTEMPT DETECTED! ${boarder.username} (${boarder.player_id}) is boarding us (phase: ${status.boarding?.find(b => b.attacker_id === boarder.player_id)?.phase}) — SWITCHING TARGET!`);
      currentTarget = { id: boarder.player_id, name: boarder.username } as NearbyEntity;
      await bot.exec("battle", { action: "target", target_id: currentTarget.id });
      // Reset brace detection for new target
      bracedTargetsJoined.delete(currentTarget.id);
      damageBaselineJoined = 0;
      currentTargetIdJoined = currentTarget.id;
      // Continue to next iteration to engage the boarder
      continue;
    }

    // Repeater Spool is a high-value NPC that can flee — switch to it immediately
    // if it shows up in this battle and we're not already targeting it.
    const spoolTarget = await switchTargetToRepeaterSpoolIfPresent(ctx, status, currentTarget);
    if (spoolTarget && spoolTarget !== currentTarget) {
      currentTarget = spoolTarget;
      currentTargetIdJoined = currentTarget.id;
      bracedTargetsJoined.delete(currentTarget.id);
      damageBaselineJoined = 0;
      continue;
    }

    if (status?.tick !== undefined && lastBattleTick !== undefined && status.tick === lastBattleTick) {
      // Only treat an unchanged server tick as "frozen" once a full real-world
      // tick (10 seconds) has elapsed since we last saw it advance. Polls that
      // land inside the same 10-second tick must NOT be mistaken for a frozen
      // battle — otherwise we falsely declare victory and rejoin.
      if (Date.now() - lastBattleTickTime < 10000) {
        await ctx.sleep(10000 - (Date.now() - lastBattleTickTime));
        continue;
      }
      ctx.log("combat", `⚡ Battle tick frozen at ${status.tick} for 2 consecutive polls — treating as victory`);
      bot.currentBattle.inBattle = false;
      bot.currentBattle.battleId = null;
      bot.currentBattle.participants = [];
      await checkAndPraiseMorgThar(ctx, true);
      await recloakAfterBattle(ctx, cloakOnStart);
      return true;
    }
    // Count real 10-second server ticks instead of arbitrary loop iterations.
    let tickAdvanced2 = false;
    if (status?.tick !== undefined) {
      if (lastBattleTick === undefined) {
        tickCount += 1;
        tickAdvanced2 = true;
      } else if (status.tick > lastBattleTick) {
        tickCount += status.tick - lastBattleTick;
        tickAdvanced2 = true;
      }
    } else {
      const now = Date.now();
      if (!lastBattleTickTime || now - lastBattleTickTime >= 10000) {
        tickCount += 1;
        tickAdvanced2 = true;
      }
    }
    if (tickAdvanced2) {
      lastBattleTick = status?.tick;
      lastBattleTickTime = Date.now();
    }

    if (tickCount > MAX_BATTLE_TICKS) {
      ctx.log("combat", `⚠️ Battle timeout after ${MAX_BATTLE_TICKS} ticks — assuming victory or server issue`);
      await checkAndPraiseMorgThar(ctx, true);
      await recloakAfterBattle(ctx, cloakOnStart);
      return true;
    }

    // Immediate hull/shield check at the start of every combat tick — do not
    // wait for target-switching logic to decide whether we're in danger.
    // wait for target-switching logic to decide whether we're in danger.
    await bot.refreshShip();
    const tickHullPct = bot.maxHull > 0 ? Math.round((bot.hull / bot.maxHull) * 100) : 100;
    const tickShieldPct = bot.maxShield > 0 ? Math.round((bot.shield / bot.maxShield) * 100) : 100;
    if (tickHullPct <= fleeThreshold && canFlee) {
      ctx.log("combat", `🚨 Hull ${tickHullPct}% ≤ fleeThreshold (${fleeThreshold}%) — emergency flee!`);
      const fled = await emergencyFleeSpam(ctx, `critical hull ${tickHullPct}%`);
      // If flee succeeded, battle is over - return true (victory/successful disengage)
      // If flee failed, return false (battle may still be active)
      return fled;
    }
    if (repairThreshold > 0 && tickShieldPct <= repairThreshold && shieldRechargePct > 0) {
      ctx.log("combat", `🛡️ Shields ${tickShieldPct}% ≤ repairThreshold (${repairThreshold}%) — recharging in combat`);
      await topUpShields(ctx, shieldRechargePct / 100);
      await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
      continue;
    }
    if (repairThreshold > 0 && tickHullPct <= repairThreshold) {
      ctx.log("combat", `🛠️ Hull ${tickHullPct}% ≤ repairThreshold (${repairThreshold}%) — repairing in combat`);
      if (await useRepairKits(ctx)) {
        await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
        continue;
      }
    }

    // Brace detection: track our own damage output.
    const ourPartJoined2 = status.participants?.find((p: any) => p.username === bot.username);
    const damageDealtJoined2 = (ourPartJoined2 as any)?.damage_dealt ?? 0;
    const damageDeltaJoined2 = Math.max(0, damageDealtJoined2 - lastDamageDealtJoined);
    const ourHullPctJoined2 = (ourPartJoined2 as any)?.hull_pct ?? -1;
    const tookDamageJoined2 = lastOurHullPctJoined >= 0 && ourHullPctJoined2 >= 0 && ourHullPctJoined2 < lastOurHullPctJoined;
    if (ourHullPctJoined2 >= 0) lastOurHullPctJoined = ourHullPctJoined2;
    if (currentTargetIdJoined !== currentTarget?.id) { damageBaselineJoined = 0; currentTargetIdJoined = currentTarget?.id || ""; }
    if (damageDeltaJoined2 > damageBaselineJoined) damageBaselineJoined = damageDeltaJoined2;
    lastDamageDealtJoined = damageDealtJoined2;

    const enemyCountJoined = (status.participants || []).filter((p: any) => p.side_id !== status!.your_side_id && !p.is_destroyed).length;
    if (enemyCountJoined > lastEnemyCountJoined) bracedTargetsJoined.clear();
    if (tookDamageJoined2 && enemyCountJoined > 0 && bracedTargetsJoined.size >= enemyCountJoined) bracedTargetsJoined.clear();
    lastEnemyCountJoined = enemyCountJoined;
    if (currentTarget?.id && bracedTargetsJoined.has(currentTarget.id) && damageDeltaJoined2 > 0 && damageBaselineJoined > 0 && damageDeltaJoined2 >= damageBaselineJoined * 0.5) {
      bracedTargetsJoined.delete(currentTarget.id);
    }

    if (damageBaselineJoined > 0 && damageDeltaJoined2 > 0 && damageDeltaJoined2 <= damageBaselineJoined * 0.4 && currentTarget?.id && !bracedTargetsJoined.has(currentTarget.id)) {
      const selfBoardingJoined = boardingClaims.get(currentTarget.id)?.claimer === bot.username;
      if (selfBoardingJoined) {
        ctx.log("combat", `🛡️ ${currentTarget.name} appears braced but we are boarding it — staying`);
      } else {
        bracedTargetsJoined.add(currentTarget.id);
        ctx.log("combat", `🛡️ ${currentTarget.name} appears to be in BRACE stance (damage ${damageDeltaJoined2} vs baseline ${damageBaselineJoined}) — switching targets`);
        const rosterEnemiesJoined = (status.participants || []).filter((p: any) => p.side_id !== status!.your_side_id && !p.is_destroyed && !(p.ship_class === "station" || (p as any).kind === "station"));
        const nonBracedJoined = rosterEnemiesJoined.filter((p: any) => !bracedTargetsJoined.has(p.player_id || p.username || ""));
        if (nonBracedJoined.length > 0) {
          const next = nonBracedJoined[0];
          currentTarget = { id: next.player_id || next.username, name: next.username || next.player_id } as NearbyEntity;
          await bot.exec("battle", { action: "target", target_id: currentTarget.id });
          damageBaselineJoined = 0;
          currentTargetIdJoined = currentTarget.id;
          await ctx.sleep(300);
          continue;
        }
        if (rosterEnemiesJoined.length === 0) {
          // rosterEnemiesJoined excludes stations, so length 0 could mean only stations
          // remain. In fleet/arena mode we stay and destroy the station instead of fleeing.
          if (fightRemainingStations) {
            const stationTarget = pickStationTargetFromBattle(status, status!.your_side_id);
            if (stationTarget) {
              ctx.log("combat", `🚢 Station remains in battle ${status.battle_id} — staying to destroy it instead of fleeing`);
              currentTarget = stationTarget;
              await bot.exec("battle", { action: "target", target_id: stationTarget.id });
              await ctx.sleep(300);
              continue;
            }
          }
          // Do NOT fall back to get_nearby for an out-of-battle target — flee instead.
          if (hasAnyBattleEnemies(status, status!.your_side_id)) {
            ctx.log("combat", `🚨 Only station/creature enemies remain in battle roster — fleeing battle to unlock prize claim`);
            const fled = await emergencyFleeSpam(ctx, `only station/creature enemies remain`);
            if (fled) await recloakAfterBattle(ctx, cloakOnStart);
            return fled;
          }
          const nearbyBraceJoined2 = await acquireEnemyFromNearby(ctx, undefined, maxAttackTier, onlyNPCs);
          if (nearbyBraceJoined2 && nearbyBraceJoined2.id !== currentTarget.id) {
            currentTarget = nearbyBraceJoined2;
            await bot.exec("battle", { action: "target", target_id: currentTarget.id });
            damageBaselineJoined = 0;
            currentTargetIdJoined = currentTarget.id;
            await ctx.sleep(300);
            continue;
          }
        }
      }
    }

  const hullPct = tickHullPct;
  const shieldPct = tickShieldPct;

  // If our current target is no longer in the battle (destroyed, fled, or was wrong to begin with),
    // pick a fresh real enemy from the actual participants. This fixes the "targeting Frazzlebite
    // while Overlord Nyx is the one hitting us" case after an attack timeout.
    let targetParticipant = status.participants.find(
      p => currentTarget && (p.player_id === currentTarget.id || p.username === currentTarget.name)
    );

    if (targetParticipant && currentTarget && !targetParticipant.is_destroyed) {
      const coop = await cooperateWithBoardingClaim(ctx, status, currentTarget);
      if (coop.brace) {
        await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
        continue;
      }
      if (coop.target && currentTarget && (coop.target.id !== currentTarget.id || coop.target.name !== currentTarget.name)) {
        const newTarget = coop.target;
        currentTarget = newTarget;
        await bot.exec("battle", { action: "target", target_id: newTarget.id });
        targetParticipant = status.participants.find(
          p => p.player_id === newTarget.id || p.username === newTarget.name
        );
        await ctx.sleep(300);
      }
    }

    if (!targetParticipant) {
      const coop = await cooperateWithBoardingClaim(ctx, status, currentTarget);
      if (coop.brace) {
        await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
        continue;
      }
      if (coop.target && currentTarget && (coop.target.id !== currentTarget.id || coop.target.name !== currentTarget.name)) {
        const newTarget = coop.target;
        currentTarget = newTarget;
        await bot.exec("battle", { action: "target", target_id: newTarget.id });
        await ctx.sleep(300);
        targetParticipant = status.participants.find(
          p => p.player_id === newTarget.id || p.username === newTarget.name
        );
        continue;
      }

      const better = pickRealBattleTarget(status, status!.your_side_id);
      if (better && (!currentTarget || better.id !== currentTarget.id)) {
        ctx.log("combat", `🎯 Switching target to ${better.name} (previous target invalid or left the battle)`);
        currentTarget = better;
        await bot.exec("battle", { action: "target", target_id: better.id });
        // Small delay so the target command registers before the next stance/tick logic
        await ctx.sleep(300);
        targetParticipant = status.participants.find(
          p => p.player_id === better.id || p.username === better.name
        );
        if (onlyNPCs && targetParticipant) {
          const participantRaw = targetParticipant as unknown as Record<string, unknown>;
          if (!participantRaw.is_npc && await isGenuinePlayer(ctx, targetParticipant.username)) {
            ctx.log("combat", `🚨 ${currentTarget?.name ?? "Enemy"} is a PLAYER — fleeing (onlyNPCs=true)!`);
            const fled = await emergencyFleeSpam(ctx, `target switched to player`);
            return fled;
          }
        }
      } else if (!better) {
        // The roster has enemies but they're all non-targetable (stations/creatures).
        // In fleet/arena mode we stay and destroy the station instead of fleeing.
        if (fightRemainingStations) {
          const stationTarget = pickStationTargetFromBattle(status, status!.your_side_id);
          if (stationTarget) {
            ctx.log("combat", `🚢 Station remains in battle ${status.battle_id} — staying to destroy it instead of fleeing`);
            currentTarget = stationTarget;
            await bot.exec("battle", { action: "target", target_id: stationTarget.id });
            await ctx.sleep(300);
            continue;
          }
        }
        // Do NOT fall back to get_nearby to find a target outside this battle — that
        // target is not an enemy in this battle and the server rejects it. Flee instead.
        // Only fall back to get_nearby when the roster is truly empty (server omitted
        // enemies from participants).
        if (hasAnyBattleEnemies(status, status!.your_side_id)) {
          ctx.log("combat", `🚨 Only station/creature enemies remain in battle roster — fleeing battle to unlock prize claim`);
          const fled = await emergencyFleeSpam(ctx, `only station/creature enemies remain`);
          if (fled) await recloakAfterBattle(ctx, cloakOnStart);
          return fled;
        }
        // Newer server combat code omits enemies from participants, so pickRealBattleTarget
        // is almost always null. Re-acquire the attacker from the nearby scan and actually
        // attack it instead of falsely declaring victory while we're still being shot.
        const nearbyEnemy = await acquireEnemyFromNearby(ctx, currentTarget?.name, maxAttackTier, onlyNPCs);
        if (nearbyEnemy) {
          ctx.log("combat", `🎯 Re-acquired live enemy ${nearbyEnemy.name} from nearby scan — engaging`);
          currentTarget = nearbyEnemy;
          const attackOk = await doEngage(currentTarget);
          if (!attackOk) {
            const afterAttack = await getBattleStatus(ctx);
            if (!afterAttack) {
              ctx.log("combat", `✅ Battle ended after failed re-engagement — victory!`);
              await checkAndPraiseMorgThar(ctx, true);
              await recloakAfterBattle(ctx, cloakOnStart);
              return true;
            }
            ctx.log("combat", `⚠️ Re-engagement failed but battle still active — exiting combat loop`);
            return false;
          }
          await bot.exec("battle", { action: "target", target_id: currentTarget.id });
          await ctx.sleep(300);
          targetParticipant = undefined;
        } else {
          if (fightRemainingStations) {
            const stationTarget = pickStationTargetFromBattle(status, status!.your_side_id);
            if (stationTarget) {
              ctx.log("combat", `🚢 Station remains in battle ${status.battle_id} — staying to destroy it instead of fleeing`);
              currentTarget = stationTarget;
              await bot.exec("battle", { action: "target", target_id: stationTarget.id });
              await ctx.sleep(300);
              continue;
            }
          }
          ctx.log("combat", `🚨 Only station/creature enemies remain — fleeing battle to unlock prize claim`);
          const fled = await emergencyFleeSpam(ctx, `only station/creature enemies remain`);
          if (fled) await recloakAfterBattle(ctx, cloakOnStart);
          return fled;
        }
    }
  }

    if (targetParticipant && targetParticipant.is_destroyed && currentTarget) {
      ctx.log("combat", `⚠️ ${currentTarget.name} marked destroyed but battle still active — finding new target...`);
      const better = pickRealBattleTarget(status, status!.your_side_id);
      if (better) {
        ctx.log("combat", `🎯 Switching to ${better.name} (previous target destroyed)`);
        currentTarget = better;
        await bot.exec("battle", { action: "target", target_id: better.id });
        await ctx.sleep(300);
      } else {
        if (fightRemainingStations) {
          const stationTarget = pickStationTargetFromBattle(status, status!.your_side_id);
          if (stationTarget) {
            ctx.log("combat", `🚢 Station remains in battle ${status.battle_id} — staying to destroy it instead of fleeing`);
            currentTarget = stationTarget;
            await bot.exec("battle", { action: "target", target_id: stationTarget.id });
            await ctx.sleep(300);
            continue;
          }
        }
        if (hasAnyBattleEnemies(status, status!.your_side_id)) {
          ctx.log("combat", `🚨 Only station/creature enemies remain in battle roster — fleeing battle to unlock prize claim`);
          const fled = await emergencyFleeSpam(ctx, `only station/creature enemies remain`);
          if (fled) await recloakAfterBattle(ctx, cloakOnStart);
          return fled;
        }
        const nearbyEnemy = await acquireEnemyFromNearby(ctx, currentTarget?.name, maxAttackTier, onlyNPCs);
        if (nearbyEnemy) {
          ctx.log("combat", `🎯 Re-acquired ${nearbyEnemy.name} from nearby scan after target destroyed`);
          currentTarget = nearbyEnemy;
          const attackOk = await doEngage(currentTarget);
          if (!attackOk) {
            const afterAttack = await getBattleStatus(ctx);
            if (!afterAttack) {
              ctx.log("combat", `✅ Battle ended after destroyed target — victory!`);
              await checkAndPraiseMorgThar(ctx, true);
              await recloakAfterBattle(ctx, cloakOnStart);
              return true;
            }
            ctx.log("combat", `⚠️ Re-engagement failed after destroyed target — exiting combat loop`);
            return false;
          }
          await bot.exec("battle", { action: "target", target_id: currentTarget.id });
          await ctx.sleep(300);
        } else {
          if (fightRemainingStations) {
            const stationTarget = pickStationTargetFromBattle(status, status!.your_side_id);
            if (stationTarget) {
              ctx.log("combat", `🚢 Station remains in battle ${status.battle_id} — staying to destroy it instead of fleeing`);
              currentTarget = stationTarget;
              await bot.exec("battle", { action: "target", target_id: stationTarget.id });
              await ctx.sleep(300);
              continue;
            }
          }
          ctx.log("combat", `🚨 Only station/creature enemies remain — fleeing battle to unlock prize claim`);
          const fled = await emergencyFleeSpam(ctx, `only station/creature enemies remain`);
          if (fled) await recloakAfterBattle(ctx, cloakOnStart);
          return fled;
        }
      }
      continue;
    }

    if (onlyNPCs && targetParticipant) {
      const participantRaw = targetParticipant as unknown as Record<string, unknown>;
      if (!participantRaw.is_npc && await isGenuinePlayer(ctx, targetParticipant.username)) {
        ctx.log("combat", `🚨 ${currentTarget?.name ?? "Enemy"} is a PLAYER — fleeing (onlyNPCs=true)!`);
        const fled = await emergencyFleeSpam(ctx, `target is a player`);
        return fled;
      }
    }

    const hasAmmo = await ensureAmmoLoaded(ctx, ammoThreshold, maxReloadAttempts, ammoReloadAbsoluteThreshold, ammoReloadPercentThreshold);
    if (!hasAmmo) {
      ctx.log("combat", `⚠️ No ammo reloaded — continuing fight (meat-shield if cargo empty)`);
    }

    // Shield recharge for escorts (even when repairThreshold is 0)
    // shieldRechargePct is passed as percentage (e.g., 80 for 80%), convert to decimal for topUpShields
    const shieldTargetPct = shieldRechargePct / 100;
    if (shieldTargetPct > 0 && shieldPct < shieldTargetPct * 100) {
      ctx.log("combat", `🛡️ Shields ${shieldPct}% < ${shieldTargetPct * 100}% — recharging...`);
      if (await topUpShields(ctx, shieldTargetPct)) {
        await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
        continue;
      }
    }

    const zoneDirMap: Record<string, number> = { outer: 0, mid: 1, inner: 2, engaged: 3 };
const originalTarget = target;
  const fightAtEngaged = (): boolean =>
      stayAtEngaged || isCreatureFightTarget(originalTarget) || isCreatureFightTarget(currentTarget);

    // If the enemy isn't in the participants roster (newer server combat code omits
    // them), we have no zone info for them. We still know who we're fighting via
    // currentTarget (re-acquired from the nearby scan), so keep attacking, hold fire
    // stance, and close to engaged range — exactly what the server's
    // "advance to close the distance" directive wants.
    if (!targetParticipant && currentTarget) {
      ctx.log("combat", `Tick ${tickCount}: Enemy not in roster — keeping ${currentTarget.name} targeted/engaged | Hull=${hullPct}% | Shields=${shieldPct}%`);
      const attackOk = await doEngage(currentTarget);
      if (!attackOk) {
        const afterAttack = await getBattleStatus(ctx);
        if (!afterAttack) {
          ctx.log("combat", `✅ Battle ended during enemy tracking - ${currentTarget.name} eliminated!`);
          await checkAndPraiseMorgThar(ctx, true);
          await recloakAfterBattle(ctx, cloakOnStart);
          return true;
        }
        ctx.log("combat", `⚠️ Attack failed but battle still active — exiting combat loop`);
        return false;
      }
      await bot.exec("battle", { action: "target", target_id: currentTarget.id });
      const ourZoneNow = status.your_zone || "outer";
      if (ourZoneNow !== "engaged") {
        const beforeUpdate = bot.currentBattle.lastUpdate;
        const adv = await bot.exec("battle", { action: "advance" });
        if (!adv.error) {
          await waitForBattleUpdate(ctx, beforeUpdate);
        }
        if (adv.error && /not in battle/.test(adv.error.message.toLowerCase())) {
          ctx.log("combat", `✅ Battle ended (advance failed: not in battle) - victory!`);
          await checkAndPraiseMorgThar(ctx, true);
          await recloakAfterBattle(ctx, cloakOnStart);
          return true;
        }
      }
      await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
      continue;
    }

    const enemyZone = targetParticipant?.zone || "outer";
    const enemyZoneNum = zoneDirMap[enemyZone] ?? 0;
    const ourZone = status.your_zone || "outer";
    const ourZoneNum = zoneDirMap[ourZone] ?? 0;

    if (targetParticipant && targetParticipant.zone) {
      if (targetParticipant.zone !== lastKnownEnemyZone) {
        const prevDir = zoneDirMap[lastKnownEnemyZone] ?? 0;
        const newDir = zoneDirMap[targetParticipant.zone] ?? 0;
        if (newDir > prevDir) {
          if (currentTarget) ctx.log("combat", `⚠️ ${currentTarget.name} advancing: ${lastKnownEnemyZone} → ${targetParticipant.zone}`);
        } else if (newDir < prevDir) {
          if (currentTarget) ctx.log("combat", `${currentTarget.name} retreating: ${lastKnownEnemyZone} → ${targetParticipant.zone}`);
        }
        lastKnownEnemyZone = targetParticipant.zone;
      }
    }

    // Range-based target switching: if current target is fleeing (out of range)
    // and there's a closer hostile in the battle, switch to it instead of
    // endlessly chasing while other enemies pound on us.
    if (targetParticipant && currentTarget && status) {
      const liveStatus = status;
      const targetZoneNum = zoneDirMap[targetParticipant.zone || "outer"] ?? 0;
      const ourZoneNum = zoneDirMap[ourZone] ?? 0;
      if (targetZoneNum <= ourZoneNum - 2 && ourZone !== "engaged") {
        const closerEnemy = liveStatus.participants.find(p => {
          if (p.side_id === liveStatus.your_side_id || p.is_destroyed) return false;
          if (p.player_id === currentTarget!.id || p.username === currentTarget!.name) return false;
          // NEVER switch to a station — boarding hunters must never attack stations
          const shipClass = (p.ship_class || "").toLowerCase();
          const kind = ((p as any).kind || "").toLowerCase();
          if (shipClass === "station" || kind.toLowerCase() === "station") return false;
          const pZone = p.zone || "outer";
          const pZoneNum = zoneDirMap[pZone] ?? 0;
          return pZoneNum > targetZoneNum;
        });
        if (closerEnemy) {
          ctx.log("combat", `🎯 Switching to ${closerEnemy.username || closerEnemy.player_id} (closer than fleeing ${currentTarget.name})`);
          currentTarget = { id: closerEnemy.player_id || closerEnemy.username, name: closerEnemy.username || closerEnemy.player_id } as NearbyEntity;
          await bot.exec("battle", { action: "target", target_id: currentTarget.id });
          targetParticipant = closerEnemy;
          await ctx.sleep(300);
        }
      }
    }

    if (canFlee && hullPct <= fleeThreshold) {
      ctx.log("combat", `💀 Hull critical (${hullPct}%) — FLEEING!`);
      const fled = await emergencyFleeSpam(ctx, `hull at ${hullPct}%`);
      return fled;
    }

    const enemyStance = targetParticipant?.stance || "unknown";
    ctx.log("combat", `Tick ${tickCount}: Enemy=${enemyStance}/${enemyZone} | Hull=${hullPct}% | Shields=${shieldPct}%`);

    // Stay within 1 zone of enemy to maintain firing range
    // Zones: outer(0) ↔ mid(1) ↔ inner(2) ↔ engaged(3)
    // We can hit if |enemyZoneNum - ourZoneNum| <= 1
    const zoneDiff = ourZoneNum - enemyZoneNum;

    if (fightAtEngaged()) {
      const ourZoneNow = status.your_zone || "outer";
      const enemyZone = targetParticipant?.zone || "outer";
      const ourZoneNum = zoneDirMap[ourZoneNow] ?? 0;
      const enemyZoneNum = zoneDirMap[enemyZone] ?? 0;

      if (ourZoneNow !== "engaged") {
        ctx.log("combat", `⚔️ Advancing from ${ourZoneNow} to engaged (stay-at-engaged)`);
        const beforeUpdate = bot.currentBattle.lastUpdate;
        const advResp = await bot.exec("battle", { action: "advance" });
        if (!advResp.error) {
          await waitForBattleUpdate(ctx, beforeUpdate);
        }
        if (advResp.error) {
          const errMsg = advResp.error.message.toLowerCase();
          if (errMsg.includes("no active battle") || errMsg.includes("not in battle")) {
            const stillInBattle = await getBattleStatus(ctx);
            if (stillInBattle) {
              ctx.log("combat", `⚠️ Advance failed but battle still active — not registered as engaged, re-acquiring target...`);
              if (status?.is_participant) {
                if (currentTarget) await bot.exec("battle", { action: "target", target_id: currentTarget.id });
              } else {
                if (currentTarget) await attackTarget(ctx, currentTarget);
                if (currentTarget) await bot.exec("battle", { action: "target", target_id: currentTarget.id });
              }
              await ctx.sleep(5000);
              continue;
            }
            ctx.log("combat", "Battle ended (advance failed: not in battle) - victory!");
            await checkAndPraiseMorgThar(ctx, true);
            await recloakAfterBattle(ctx, cloakOnStart);
            return true;
          }
          ctx.log("error", "Advance to engaged failed: " + advResp.error.message);
        }
        await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
      } else {
        ctx.log("combat", `⚔️ Already at engaged zone (stay-at-engaged)`);
      }

      if (targetParticipant && currentTarget && status) {
        const targetZoneNum = zoneDirMap[targetParticipant.zone || "outer"] ?? 0;
        const ourNum = zoneDirMap[status.your_zone || "outer"] ?? 0;
        if (targetZoneNum <= ourNum - 2) {
          const ourSideId = status!.your_side_id;
          const currentTargetId = currentTarget.id;
          const currentTargetName = currentTarget.name;
          const closerEnemy = status.participants.find(p => {
            if ((ourSideId != null && p.side_id === ourSideId) || p.is_destroyed) return false;
            if (p.player_id === currentTargetId || p.username === currentTargetName) return false;
            const pZone = p.zone || "outer";
            const pZoneNum = zoneDirMap[pZone] ?? 0;
            return pZoneNum > targetZoneNum;
          });
          if (closerEnemy) {
            ctx.log("combat", `🎯 Creature: switching to ${closerEnemy.username || closerEnemy.player_id} (current target fled)`);
            currentTarget = { id: closerEnemy.player_id || closerEnemy.username, name: closerEnemy.username || closerEnemy.player_id } as NearbyEntity;
            await bot.exec("battle", { action: "target", target_id: currentTarget.id });
            targetParticipant = closerEnemy;
            await ctx.sleep(300);
          }
        }
      }

      if (nullCannonBraceCycle && status.tick !== undefined) {
        if (status.tick !== lastNullCannonTick) {
          lastNullCannonTick = status.tick;
          nullCannonPhase = (nullCannonPhase + 1) % 4;

          if (nullCannonPhase === 0) {
            ctx.log("combat", `Tick ${status.tick}: Null Cannon fire stance (phase 0/4)`);
            await bot.exec("battle", { action: "stance", stance: "fire" });
            if (currentTarget) {
              await bot.exec("battle", { action: "target", target_id: currentTarget.id });
            }
          } else {
            ctx.log("combat", `Tick ${status.tick}: Null Cannon brace stance (phase ${nullCannonPhase}/4)`);
            await bot.exec("battle", { action: "stance", stance: "brace" });
          }
        }
        await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
      } else {
        if (currentTarget) await doEngage(currentTarget);
        await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
      }
      continue;
    }

    // Hunters brawl: close to engaged and hold ground. Never retreat to match a
    // kiting enemy — that just runs us out of the fight. The server auto-fires
    // from our current zone; we only advance when the enemy is 2+ zones ahead.
    if (zoneDiff < -1) {
      ctx.log("combat", `⚔️ Advancing from ${ourZone} to close distance to enemy at ${enemyZone}`);
      const beforeUpdate = bot.currentBattle.lastUpdate;
      const advResp = await bot.exec("battle", { action: "advance" });
      if (!advResp.error) {
        await waitForBattleUpdate(ctx, beforeUpdate);
      }
      if (advResp.error) {
        const errMsg = advResp.error.message.toLowerCase();
        if (errMsg.includes("no active battle") || errMsg.includes("not in battle")) {
          ctx.log("combat", `✅ Battle ended (advance failed: not in battle) - victory!`);
          await checkAndPraiseMorgThar(ctx, true);
          await recloakAfterBattle(ctx, cloakOnStart);
          return true;
        }
        ctx.log("error", `Advance failed: ${advResp.error.message}`);
      }
      await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
    } else if (nullCannonBraceCycle && status.tick !== undefined) {
      if (status.tick !== lastNullCannonTick) {
        lastNullCannonTick = status.tick;
        nullCannonPhase = (nullCannonPhase + 1) % 4;

        if (nullCannonPhase === 0) {
          ctx.log("combat", `Tick ${status.tick}: Null Cannon fire stance (phase 0/4)`);
          await bot.exec("battle", { action: "stance", stance: "fire" });
          if (currentTarget) {
            await bot.exec("battle", { action: "target", target_id: currentTarget.id });
          }
        } else {
          ctx.log("combat", `Tick ${status.tick}: Null Cannon brace stance (phase ${nullCannonPhase}/4)`);
          await bot.exec("battle", { action: "stance", stance: "brace" });
        }
      }
      await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
    } else {
      if (currentTarget) await doEngage(currentTarget);
      await waitForNextBattleTick(ctx, ctx.bot.currentBattle.lastTick);
    }
  }
}
