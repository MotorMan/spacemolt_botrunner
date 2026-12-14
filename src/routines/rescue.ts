import type { Routine, RoutineContext, BotStatus } from "../bot.js";
import type { BotChatMessage } from "../bot_chat_channel.js";
import { getLastFleetRoster, getLastFleetPullError, getBotStatuses } from "../botmanager.js";
import {
  findStation,
  getSystemInfo,
  collectFromStorage,
  ensureDocked,
  ensureUndocked,
  tryRefuel,
  ensureFueled,
  navigateToSystem,
  scavengeWrecks,
  detectAndRecoverFromDeath,
  readSettings,
  enableCloakingIfPossible,
  logStatus,
  checkAndFleeFromBattle,
  checkBattleAfterCommand,
  fleeFromBattle,
  type BattleState,
  getBattleStatus,
  PIRATE_SYSTEMS,
  isPirateSystem,
  checkAndFleeFromPirates,
  parseNearbyForPirates,
  type PirateDetectionResult,
  type NearbyEntity,
} from "./common.js";
import { getNextMayday, markMaydayHandled, clearMaydayQueue, getPendingMaydayCount, type MaydayRequest } from "../mayday.js";
import { getNextManualRescue, markManualRescueHandled, type ManualRescueRequest } from "../manualrescue.js";
import { tryClaimMayday, getMaydayLockHolder, releaseMayday } from "../maydayLock.js";
import {
  isRescueHandled,
  parseRescueAnnouncement,
  recordRescueAnnouncement,
  cleanupExpiredAnnouncements,
} from "../rescuecoordination.js";
import {
  getActiveRescueSession,
  startRescueSession,
  updateRescueSession,
  completeRescueSession,
  failRescueSession,
  isMaydayDuplicate,
  markMaydayReceived,
  isMaydayDeclined,
  markMaydayDeclined,
  type RescueSession,
} from "./rescueActivity.js";
import { isKnownPlayer } from "../playernames.js";
import { mapStore } from "../mapstore.js";
import {
  shouldRescuePlayer,
  recordRescueRequest,
  recordGhost,
  recordSuccessfulRescue,
  getPlayerRecord,
  markAsOwnBot,
  isOwnBot,
} from "../rescueBlackBook.js";
import {
  addToRescueQueue,
  getNextRescue,
  markRescueCompleted,
  incrementRescueAttempt,
  optimizeRescueRoute,
  setCurrentRoute,
  getCurrentRoute,
  advanceRoute,
  getCurrentRouteSystem,
  getRescuesInSystem,
  getQueueStats,
  cleanupStaleQueue,
  getRescueQueue,
  claimRescue,
  releaseRescueClaim,
  isRescueClaimed,
  cleanupStaleClaims,
  getUnclaimedRescuesInSystem,
  removeRescuesByUsernames,
} from "../rescueQueue.js";
import {
  getCooperationSettings,
  isCooperationEnabled,
  broadcastRescueClaim,
  processBotChatClaim,
  sendRescueClaim,
  processBotChatMessage,
  shouldProceedOrYield,
  calculateJumpsToTarget,
  isRescueClaimedByPartner,
  decideMaydayHandler,
  registerCooperationHandler,
  unregisterCooperationHandler,
  recordRoundRobinComplete,
  getOtherClaimsForMayday,
  type RescueClaim,
} from "../cooperation/rescueCooperation.js";

// ── Settings ─────────────────────────────────────────────────

function getRescueSettings(): {
  fuelThreshold: number;
  ghostThreshold: number;
  rescueFuelCells: number;
  rescueCredits: number;
  scanIntervalSec: number;
  refuelThreshold: number;
  maydayMaxJumps: number;
  maydayFuelThreshold: number;
  homeSystem?: string;
  homeStation?: string;
  costPerJump: number;
  costPerFuel: number;
  creditTopOffAmount: number;
  creditTopOffMinThreshold: number;
  maydayPirateProximityThreshold: number;
  maydayPirateLockoutMinutes: number;
  creditTopOffBot: string;
  fleetRescueBot: string;
  maydayRescueBot: string;
  creditTopOffEnabled: boolean;
  fleetRescueEnabled: boolean;
  maydayRescueEnabled: boolean;
  premiumFuelReserve: number;
  maxFuelDelivery: number;
  creditTopOffHomeSystem?: string;
  creditTopOffHomeStation?: string;
  fleetRescueHomeSystem?: string;
  fleetRescueHomeStation?: string;
  maydayRescueHomeSystem?: string;
  maydayRescueHomeStation?: string;
  ignoreBlacklist: boolean;
    ignorePirateFleeWhenCloaked: boolean;
    enableCloak: boolean;
    dontRejectMaydaysInBlacklistSystems: boolean;
    disableFactionAnnouncements: boolean;
    disablePrivateMessages: boolean;
} {
    const all = readSettings();
    const r = all.rescue || {};
    const ft = all.fuel_transfer || {};
    const general = all.general || {};
    const parseBool = (value: unknown): boolean => {
      if (typeof value === "boolean") return value;
      if (typeof value === "string") {
        return value.toLowerCase() === "true";
      }
      return false;
    };
    return {
      fuelThreshold: (r.fuelThreshold as number) || 10,
      rescueFuelCells: (r.rescueFuelCells as number) || 10,
      rescueCredits: (r.rescueCredits as number) || 500,
      scanIntervalSec: (r.scanIntervalSec as number) || 30,
      refuelThreshold: (r.refuelThreshold as number) || 60,
      maydayMaxJumps: (r.maydayMaxJumps as number) || 12,
      maydayFuelThreshold: (r.maydayFuelThreshold as number) || 15,
      ghostThreshold: (r.ghostThreshold as number) || 3,
      homeSystem: (r.homeSystem as string) || (ft.homeSystem as string) || (general.homeSystem as string),
      homeStation: (r.homeStation as string) || '',
      costPerJump: (r.costPerJump as number) || 50,
      costPerFuel: (r.costPerFuel as number) || 2,
      creditTopOffAmount: (r.creditTopOffAmount as number) || 10000,
      creditTopOffMinThreshold: (r.creditTopOffMinThreshold as number) || 10000,
      maydayPirateProximityThreshold: (r.maydayPirateProximityThreshold as number) || 5,
      maydayPirateLockoutMinutes: (r.maydayPirateLockoutMinutes as number) || 30,
      creditTopOffBot: (r.creditTopOffBot as string) || '',
      fleetRescueBot: (r.fleetRescueBot as string) || '',
      maydayRescueBot: (r.maydayRescueBot as string) || '',
      premiumFuelReserve: (r.premiumFuelReserve as number) || 1,
      maxFuelDelivery: (r.maxFuelDelivery as number) || 1000,
      creditTopOffHomeSystem: (r.creditTopOffHomeSystem as string) || (r.homeSystem as string) || '',
      creditTopOffHomeStation: (r.creditTopOffHomeStation as string) || (r.homeStation as string) || '',
      fleetRescueHomeSystem: (r.fleetRescueHomeSystem as string) || (r.homeSystem as string) || '',
      fleetRescueHomeStation: (r.fleetRescueHomeStation as string) || (r.homeStation as string) || '',
      maydayRescueHomeSystem: (r.maydayRescueHomeSystem as string) || (r.homeSystem as string) || '',
      maydayRescueHomeStation: (r.maydayRescueHomeStation as string) || (r.homeStation as string) || '',
      ignoreBlacklist: (r.ignoreBlacklist as boolean) ?? false,
      ignorePirateFleeWhenCloaked: (r.ignorePirateFleeWhenCloaked as boolean) ?? true,
      enableCloak: (r.enableCloak as boolean) ?? false,
      dontRejectMaydaysInBlacklistSystems: (r.dontRejectMaydaysInBlacklistSystems as boolean) ?? false,
      creditTopOffEnabled: (r.creditTopOffEnabled as boolean) ?? true,
      fleetRescueEnabled: (r.fleetRescueEnabled as boolean) ?? true,
      maydayRescueEnabled: (r.maydayRescueEnabled as boolean) ?? true,
      disableFactionAnnouncements: parseBool(r.disableFactionAnnouncements),
      disablePrivateMessages: parseBool(r.disablePrivateMessages),
    };
  }

/**
 * Resolve the home system and station for a given rescue type.
 * Falls back to the global homeSystem/homeStation when no type-specific
 * override is configured.
 */
function getHomeBaseForRescueType(
  type: 'creditTopOff' | 'fleetRescue' | 'maydayRescue',
  fallbackSystem: string,
): { homeSystem: string; homeStation: string } {
  const settings = getRescueSettings();
  let homeSystem: string;
  let homeStation: string;

  switch (type) {
    case 'creditTopOff':
      homeSystem = settings.creditTopOffHomeSystem || settings.homeSystem || fallbackSystem;
      homeStation = settings.creditTopOffHomeStation || settings.homeStation || '';
      break;
    case 'fleetRescue':
      homeSystem = settings.fleetRescueHomeSystem || settings.homeSystem || fallbackSystem;
      homeStation = settings.fleetRescueHomeStation || settings.homeStation || '';
      break;
    case 'maydayRescue':
      homeSystem = settings.maydayRescueHomeSystem || settings.homeSystem || fallbackSystem;
      homeStation = settings.maydayRescueHomeStation || settings.homeStation || '';
      break;
  }

  return { homeSystem, homeStation };
}

/**
 * Enable cloaking on this bot if the rescue settings request it (enableCloak).
 * A cloaked rescue ship is immune to pirate ambushes, allowing it to safely
 * enter blacklisted/pirate systems when the corresponding setting is enabled.
 */
async function enableRescueCloak(ctx: RoutineContext, settings: ReturnType<typeof getRescueSettings>): Promise<void> {
  if (!settings.enableCloak) return;
  const cloaked = await enableCloakingIfPossible(ctx);
  if (cloaked) {
    ctx.log("rescue", "🛡️ Cloaking enabled (enableCloak setting) — pirates can't ambush us");
  } else {
    ctx.log("rescue", "⚠️ enableCloak is set but no cloaking module is available on this ship");
    return;
  }

  // A credit top-off bot must stay docked to send gifts / read faction storage.
  // Cloaking un-docks the ship, so re-dock here. The server no longer drains
  // fuel for a cloaked ship sitting at a station, so the ship ends up
  // docked + cloaked, which is exactly what we want. Skip this for bots that
  // don't run credit top-off (they're about to fly out anyway).
  if (isCreditTopOffEnabledFor(ctx.bot.username)) {
    await ensureDocked(ctx);
  }
}

/**
 * Check if this bot is the primary assigned for credit top-off operations.
 * Returns true if this bot is the primary credit top-off bot, or if no assignment exists (legacy behavior).
 */
function isPrimaryCreditTopOffBot(botUsername: string): boolean {
  // Prefer the cross-process election (see refreshCreditTopOffPrimary). It picks
  // exactly ONE primary across all connected clients (and within a single client)
  // so the credit top-off loop never runs twice and double-tops bots.
  if (crossClientCreditTopOffPrimary) {
    return botUsername === crossClientCreditTopOffPrimary;
  }
  const settings = getRescueSettings();
  if (!settings.creditTopOffBot) {
    return true;
  }
  return botUsername === settings.creditTopOffBot;
}

/**
 * Check if this bot should ONLY run credit top-off (no rescue operations).
 * Returns true if credit top-off is enabled for this bot AND neither fleet nor
 * MAYDAY rescue is enabled for this bot. This lets a bot be dedicated to a
 * single task. Respects both the explicit enable flags and the per-bot
 * assignment fields.
 */
function shouldOnlyCreditTopOff(botUsername: string): boolean {
  const settings = getRescueSettings();

  // Credit top-off must be enabled and this bot must be the assigned primary.
  if (!isCreditTopOffEnabledFor(botUsername)) {
    return false;
  }

  // A bot is "fleet for this bot" only if it is the assigned fleet primary.
  // We deliberately do NOT fall back to "the primary is busy" here — otherwise a
  // pure credit-top-off bot would be pulled into the main rescue loop whenever
  // the fleet bot was occupied, even though it was configured to do nothing but
  // credit top-off. The same applies to MAYDAY below.
  const fleetForThisBot =
    !!settings.fleetRescueEnabled &&
    isPrimaryFleetRescueBot(botUsername);

  const maydayForThisBot =
    !!settings.maydayRescueEnabled &&
    isPrimaryMaydayRescueBot(botUsername);

  // Only credit top-off when neither fleet nor MAYDAY is owned by this bot.
  return !fleetForThisBot && !maydayForThisBot;
}

/**
 * Whether THIS bot should handle fleet rescues this cycle.
 *
 * - The assigned fleet-primary bot always handles fleet rescues.
 * - A NON-primary bot (e.g. the credit-top-off or MAYDAY bot) must NOT piggyback
 *   on fleet rescues just because the primary happens to be busy with one. It
 *   only steps in when there is a genuine surge: 2+ stranded fleet members that
 *   the single primary cannot service alone.
 * - A bot that is exclusively assigned to MAYDAY rescue must NOT handle fleet
 *   rescues, even as overflow.
 */
function shouldHandleFleetRescue(botUsername: string, strandedCount: number): boolean {
  const settings = getRescueSettings();
  if (!settings.fleetRescueEnabled) return false;
  if (isPrimaryFleetRescueBot(botUsername)) return true;
  if (isPrimaryMaydayRescueBot(botUsername)) return false;
  return strandedCount >= 2;
}

/**
 * Whether THIS bot should handle a MAYDAY this cycle.
 *
 * - The assigned MAYDAY-primary bot always handles MAYDAYs.
 * - A NON-primary bot (e.g. the credit-top-off or fleet bot) must NOT respond to
 *   a MAYDAY just because the MAYDAY-primary is busy with one. It only steps in
 *   when there is a genuine surge: 2+ pending MAYDAYs, so the two bots can cover
 *   DIFFERENT calls (the per-MAYDAY claim lock prevents both taking the same one).
 * - A bot that is exclusively assigned to fleet rescue must NOT handle MAYDAYs,
 *   even as overflow.
 */
function shouldHandleMaydayRescue(botUsername: string, pendingMaydayCount: number): boolean {
  const settings = getRescueSettings();
  if (!settings.maydayRescueEnabled) return false;
  if (isPrimaryMaydayRescueBot(botUsername)) return true;
  if (isPrimaryFleetRescueBot(botUsername)) return false;
  return pendingMaydayCount >= 2;
}

/**
 * Check if this bot is the primary assigned for fleet rescue operations.
 * Returns true only if this bot is explicitly assigned as the fleet rescue bot.
 * If no assignment exists, no bot is primary (explicit assignment required).
 */
function isPrimaryFleetRescueBot(botUsername: string): boolean {
  const settings = getRescueSettings();
  if (!settings.fleetRescueBot) {
    return false;
  }
  return botUsername === settings.fleetRescueBot;
}

// ── Cross-client MAYDAY primary election ───────────────────────────────
// Elects exactly ONE mayday-primary across EVERY connected client using the
// master's combined fleet (not just this client's local settings). This is the
// real fix for "all 3 rescue bots on 3 separate clients answered the same
// MAYDAY": with a single elected primary, the other bots only step in on a
// surge (2+ pending MAYDAYs = "go on a 2nd MAYDAY only if the first bot is
// busy"). The election is deterministic from the master's fleet list, so every
// connected client computes the SAME primary — no real-time handshake needed
// (the poll-based bot-chat relay can't guarantee sub-second delivery anyway).
//
// A user-set `maydayRescueBot` is honored as the primary provided that bot is
// actually present in the combined fleet — this finally lets you nominate a bot
// that lives in ANOTHER client. Set `maydayRescueBot` to the SAME username on
// every connected client, or leave it blank and let the deterministic fallback
// pick one automatically.
let crossClientMaydayPrimary: string | null = null;
let crossClientMaydayPrimaryAt = 0;
/** True only when the combined fleet includes bots from OTHER clients. The
 *  cross-client election + handshake are only active then — single-client
 *  setups keep their legacy "any bot may answer a MAYDAY" behavior. */
let crossClientMaydayActive = false;
const PRIMARY_ELECTION_TTL_MS = 5 * 60 * 1000;

// ── Cross-client credit top-off primary election ─────────────────────────────
// Elects exactly ONE credit-top-off primary across EVERY connected client using
// the master's combined fleet, so multiple rescue bots / clients no longer run
// the credit top-off loop concurrently and double-top bots. A user-set
// `creditTopOffBot` is honored when that bot is present in the combined fleet;
// otherwise we fall back to a deterministic lexicographic-first pick, so leaving
// the assignment blank still yields exactly one global primary.
let crossClientCreditTopOffPrimary: string | null = null;
let crossClientCreditTopOffPrimaryAt = 0;
let crossClientCreditTopOffActive = false;

async function refreshMaydayPrimary(ctx: RoutineContext): Promise<void> {
  const now = Date.now();
  if (crossClientMaydayPrimary && now - crossClientMaydayPrimaryAt < PRIMARY_ELECTION_TTL_MS) {
    return;
  }
  const settings = getRescueSettings();
  const configured = (settings.maydayRescueBot || "").trim();
  try {
    const fleet = (await ctx.getFleetStatusAsync?.()) || ctx.getFleetStatus?.() || [];
    const eligible = fleet.filter(
      (b) => !!b.username && (b.state === "running" || b.state === "idle"),
    );

    // Detect remote bots (a client other than this one contributes to the
    // combined fleet). Only then do we override the legacy local primary logic.
    const localNames = new Set((getBotStatuses() || []).map((b) => b.username));
    const hasRemote = eligible.some((b) => !localNames.has(b.username));
    crossClientMaydayActive = hasRemote;

    if (!hasRemote) {
      // Single-client: keep the legacy behavior (unset `maydayRescueBot` means
      // every local bot may answer; a set value is honored locally). Don't
      // elect a single primary that could be a bot not running mayday rescue.
      crossClientMaydayPrimary = null;
      crossClientMaydayPrimaryAt = now;
      return;
    }

    // Preference order for the single cross-client primary:
    //   1. The SHARED designation stored on the master — one UI selection on ANY
    //      client is authoritative for every connected client, so all clients
    //      agree on the same primary even with only-local settings.
    //   2. This client's local `maydayRescueBot` setting, if it's in the fleet.
    //   3. Deterministic lexicographic-first over the combined fleet (so leaving
    //      the assignment blank still yields exactly one global primary).
    const designated = await getSharedMaydayPrimary();
    if (designated && eligible.some((b) => b.username === designated)) {
      crossClientMaydayPrimary = designated;
    } else if (configured && eligible.some((b) => b.username === configured)) {
      // User-selected primary, validated to be in the connected fleet — this
      // finally lets you nominate a bot that lives in ANOTHER client.
      crossClientMaydayPrimary = configured;
    } else if (eligible.length > 0) {
      crossClientMaydayPrimary = [...eligible]
        .sort((a, b) => a.username.localeCompare(b.username))[0].username;
    } else {
      crossClientMaydayPrimary = null;
    }
    crossClientMaydayPrimaryAt = now;
  } catch {
    // Keep the last elected primary (or null). Never throw out of a scan loop.
  }
}

/**
 * Elect a single credit top-off primary across connected clients.
 *
 * Unlike MAYDAY (where single-client setups keep "any bot may answer"), credit
 * top-off must never run on more than one bot: concurrent loops withdraw and
 * deposit the same amounts and double-top the target. So even in a single
 * client we elect exactly one primary (lexicographic-first among eligible bots)
 * instead of letting every bot run the loop.
 */
async function refreshCreditTopOffPrimary(ctx: RoutineContext): Promise<void> {
  const now = Date.now();
  if (crossClientCreditTopOffPrimary && now - crossClientCreditTopOffPrimaryAt < PRIMARY_ELECTION_TTL_MS) {
    ctx.log("rescue", `💰 Credit top-off primary unchanged: ${crossClientCreditTopOffPrimary} (TTL: ${Math.ceil((PRIMARY_ELECTION_TTL_MS - (now - crossClientCreditTopOffPrimaryAt)) / 1000)}s)`);
    return;
  }
  const settings = getRescueSettings();
  const configured = (settings.creditTopOffBot || "").trim();
  try {
    const fleet = (await ctx.getFleetStatusAsync?.()) || ctx.getFleetStatus?.() || [];
    const eligible = fleet.filter(
      (b) => !!b.username && (b.state === "running" || b.state === "idle"),
    );

    const designated = await getSharedCreditTopOffPrimary();
    if (designated && eligible.some((b) => b.username === designated)) {
      crossClientCreditTopOffPrimary = designated;
      ctx.log("rescue", `💰 Credit top-off primary elected from master: ${designated}`);
    } else if (configured && eligible.some((b) => b.username === configured)) {
      crossClientCreditTopOffPrimary = configured;
      ctx.log("rescue", `💰 Credit top-off primary elected from settings: ${configured}`);
    } else if (eligible.length > 0) {
      crossClientCreditTopOffPrimary = [...eligible]
        .sort((a, b) => a.username.localeCompare(b.username))[0].username;
      ctx.log("rescue", `💰 Credit top-off primary elected (lexicographic): ${crossClientCreditTopOffPrimary} from ${eligible.length} eligible bots`);
    } else {
      // No fleet info available — fall back to configured or null (legacy).
      crossClientCreditTopOffPrimary = configured || null;
      ctx.log("rescue", `💰 Credit top-off primary fallback: ${crossClientCreditTopOffPrimary ?? 'none'}`);
    }
    crossClientCreditTopOffPrimaryAt = now;
  } catch (e) {
    ctx.log("rescue", `💰 Credit top-off primary election error: ${e}`);
    // Keep last elected primary (or null). Never throw out of a scan loop.
  }
}

/**
 * Read the MAYDAY primary designated on the master (shared across all clients).
 * On the master process this is read directly; on a slave/light client we fetch
 * it from the master's `/api/client-sync/mayday-primary` endpoint. Returns null
 * if none is designated or the master is unreachable.
 */
async function getSharedMaydayPrimary(): Promise<string | null> {
  try {
    const masterGlobal = (globalThis as { syncMaster?: { getDesignatedMaydayPrimary?: () => string | null } }).syncMaster;
    if (masterGlobal?.getDesignatedMaydayPrimary) {
      return masterGlobal.getDesignatedMaydayPrimary() || null;
    }
    const sync = (globalThis as { syncLight?: any; syncSlave?: any }).syncLight
      || (globalThis as { syncLight?: any; syncSlave?: any }).syncSlave;
    const masterUrl: string =
      (sync?.settings?.masterUrl as string)
      || (sync?.settings?.selfUrl as string)
      || (globalThis as { clientSyncMasterUrl?: string }).clientSyncMasterUrl
      || "";
    if (!masterUrl) return null;
    const url = masterUrl.replace(/\/+$/, "") + "/api/client-sync/mayday-primary";
    const r = await fetch(url);
    if (!r.ok) return null;
    const j = (await r.json()) as { username?: string };
    return (j.username || "").trim() || null;
  } catch {
    return null;
  }
}

/**
 * Read the credit top-off primary designated on the master (shared across all clients).
 * On the master process this is read directly; on a slave/light client we fetch
 * it from the master's `/api/client-sync/credit-topoff-primary` endpoint. Returns
 * null if none is designated or the master is unreachable.
 */
async function getSharedCreditTopOffPrimary(): Promise<string | null> {
  try {
    const masterGlobal = (globalThis as { syncMaster?: { getDesignatedCreditTopOffPrimary?: () => string | null } }).syncMaster;
    if (masterGlobal?.getDesignatedCreditTopOffPrimary) {
      const primary = masterGlobal.getDesignatedCreditTopOffPrimary() || null;
      console.log(`[rescue] 💰 getSharedCreditTopOffPrimary (master): ${primary ?? 'none'}`);
      return primary;
    }
    const sync = (globalThis as { syncLight?: any; syncSlave?: any }).syncLight
      || (globalThis as { syncLight?: any; syncSlave?: any }).syncSlave;
    const masterUrl: string =
      (sync?.settings?.masterUrl as string)
      || (sync?.settings?.selfUrl as string)
      || (globalThis as { clientSyncMasterUrl?: string }).clientSyncMasterUrl
      || "";
    if (!masterUrl) {
      console.log(`[rescue] 💰 getSharedCreditTopOffPrimary: no masterUrl`);
      return null;
    }
    const url = masterUrl.replace(/\/+$/, "") + "/api/client-sync/credit-topoff-primary";
    const r = await fetch(url);
    if (!r.ok) {
      console.log(`[rescue] 💰 getSharedCreditTopOffPrimary: HTTP ${r.status} from ${url}`);
      return null;
    }
    const j = (await r.json()) as { username?: string };
    const primary = (j.username || "").trim() || null;
    console.log(`[rescue] 💰 getSharedCreditTopOffPrimary (slave): ${primary ?? 'none'} from ${url}`);
    return primary;
  } catch (e) {
    console.log(`[rescue] 💰 getSharedCreditTopOffPrimary error: ${e}`);
    return null;
  }
}
/**
 * Check if this bot is the primary assigned for MAYDAY rescue operations.
 * Returns true if this bot is the elected cross-client primary, or if explicitly
 * assigned via settings. If no assignment exists and cross-client election is
 * not active, no bot is primary (explicit assignment required).
 */
function isPrimaryMaydayRescueBot(botUsername: string): boolean {
  // Prefer the cross-client election (see refreshMaydayPrimary). It is aware of
  // bots running in OTHER connected clients, so a bot in a different client can
  // legitimately be the mayday primary and this bot yields to it — this is what
  // stops N rescue bots on N separate clients all answering the same MAYDAY.
  if (crossClientMaydayActive && crossClientMaydayPrimary) {
    return botUsername === crossClientMaydayPrimary;
  }
  const settings = getRescueSettings();
  if (!settings.maydayRescueBot) {
    return false;
  }
  return botUsername === settings.maydayRescueBot;
}

/**
 * Whether credit top-off is ENABLED for this bot.
 * Combines the global enable flag with the primary-credit-bot assignment.
 */
function isCreditTopOffEnabledFor(botUsername: string): boolean {
  const settings = getRescueSettings();
  return !!settings.creditTopOffEnabled && isPrimaryCreditTopOffBot(botUsername);
}

/**
 * Whether FLEET rescue is globally enabled in settings.
 */
function isFleetRescueEnabledSetting(): boolean {
  return !!getRescueSettings().fleetRescueEnabled;
}

/**
 * Whether MAYDAY rescue is globally enabled in settings.
 */
function isMaydayRescueEnabledSetting(): boolean {
  return !!getRescueSettings().maydayRescueEnabled;
}

/**
 * Get the backup bot username for a given rescue type.
 * Returns the other rescue bot if there's one assigned, otherwise returns empty string.
 */
function getBackupBotForRescue(botUsername: string, rescueType: 'fleet' | 'mayday' | 'creditTopOff'): string {
  const settings = getRescueSettings();
  const fleet = (globalThis as any).getFleetStatus?.() || [];
  
  let primaryBot: string;
  if (rescueType === 'fleet') {
    primaryBot = settings.fleetRescueBot;
  } else if (rescueType === 'mayday') {
    primaryBot = settings.maydayRescueBot;
  } else {
    primaryBot = settings.creditTopOffBot;
  }
  
  // If this bot is the primary, find the other bot
  if (botUsername === primaryBot || !primaryBot) {
    for (const b of fleet) {
      if (b.username !== botUsername && b.state === 'running') {
        return b.username;
      }
    }
  }
  
  return '';
}

// ── Pirate Base Proximity & MAYDAY Lockout ──────────────────────────────────────────────────

/** Track MAYDAY lockouts for players near pirate bases */
const maydayPirateLockouts = new Map<string, number>(); // playerName -> expiresAt timestamp

/**
 * Check if a system is within N jumps of any pirate base.
 * Returns the closest pirate system and jump count, or null if not within range.
 */
async function checkPirateBaseProximity(
  ctx: RoutineContext,
  system: string,
  maxJumps: number
): Promise<{ pirateSystem: string; jumps: number } | null> {
  const { bot } = ctx;

  // If the system itself is a pirate system, return 0 jumps
  if (isPirateSystem(system)) {
    ctx.log("mayday", `⚠️ Target system ${system} IS a pirate system`);
    return { pirateSystem: system, jumps: 0 };
  }

  let closestPirate: { pirateSystem: string; jumps: number } | null = null;

  // Check distance to each pirate system
  for (const pirateSystem of PIRATE_SYSTEMS) {
    try {
      const routeResp = await bot.exec("find_route", { target_system: pirateSystem });
      if (!routeResp.error && routeResp.result) {
        const route = routeResp.result as Record<string, unknown>;
        const jumps = (route.total_jumps as number) || 999;

        if (jumps <= maxJumps) {
          if (!closestPirate || jumps < closestPirate.jumps) {
            closestPirate = { pirateSystem, jumps };
          }
        }
      }
    } catch (e) {
      // Ignore errors for individual route calculations
      ctx.log("warn", `Could not calculate route to pirate system ${pirateSystem}: ${e}`);
    }
  }

  return closestPirate;
}

/**
 * Check if a player's MAYDAY is currently locked out due to pirate base proximity.
 */
function isMaydayPirateLocked(playerName: string): boolean {
  const expiresAt = maydayPirateLockouts.get(playerName);
  if (!expiresAt) return false;

  const now = Date.now();
  if (now >= expiresAt) {
    // Lockout expired - remove it
    maydayPirateLockouts.delete(playerName);
    return false;
  }

  return true;
}

/**
 * Add a MAYDAY lockout for a player due to pirate base proximity.
 */
function addMaydayPirateLockout(playerName: string, durationMinutes: number): void {
  const expiresAt = Date.now() + (durationMinutes * 60 * 1000);
  maydayPirateLockouts.set(playerName, expiresAt);
  console.log(`[mayday] 🔒 Locked MAYDAY from ${playerName} for ${durationMinutes} minutes (pirate base proximity)`);
}

/**
 * Clean up expired MAYDAY lockouts (call periodically).
 */
function cleanupExpiredPirateLockouts(): void {
  const now = Date.now();
  for (const [playerName, expiresAt] of maydayPirateLockouts.entries()) {
    if (now >= expiresAt) {
      maydayPirateLockouts.delete(playerName);
      console.log(`[mayday] 🔓 Expired MAYDAY lockout for ${playerName}`);
    }
  }
}

/**
 * Check if a rescue target is a potential pirate trap by validating
 * co-op claims against our fleet membership and bot status.
 * 
 * This detects false flag operations where pirates use our own bot names
 * to lure rescuers into traps.
 * 
 * Returns { isTrap: boolean, reason: string } with trap detection details.
 */
async function checkForPirateTrap(
  ctx: RoutineContext,
  targetUsername: string,
  targetSystem: string,
  isMaydayTarget: boolean,
  settings: { maydayMaxJumps: number }
): Promise<{ isTrap: boolean; reason: string; details: Record<string, unknown> }> {
  const { bot } = ctx;
  const fleet = ctx.getFleetStatus?.() || [];
  
  // Get all our bot names from fleet
  const ourBotNames = new Set(fleet.map(b => b.username.toLowerCase()));
  
  // Check if the target username matches one of our own bot names
  const targetIsOurBot = ourBotNames.has(targetUsername.toLowerCase());
  
  if (targetIsOurBot) {
    ctx.log("rescue", `🚨 PIRATE TRAP DETECTION: Target "${targetUsername}" is one of OUR bots!`);
    
    // Find this bot in our fleet to check its actual status
    const ourBot = fleet.find(b => b.username.toLowerCase() === targetUsername.toLowerCase());
    
    if (ourBot) {
      // Check if our bot actually needs rescue
      const actualFuelPct = ourBot.maxFuel > 0 ? Math.round((ourBot.fuel / ourBot.maxFuel) * 100) : 100;
      const actualSystem = ourBot.system;
      const actualDocked = ourBot.docked;
      
      ctx.log("rescue", `🔍 Our bot "${targetUsername}" actual status:`);
      ctx.log("rescue", `   - Fuel: ${actualFuelPct}% (reported: varies)`);
      ctx.log("rescue", `   - System: ${actualSystem} (reported: ${targetSystem})`);
      ctx.log("rescue", `   - Docked: ${actualDocked}`);
      
      // If our bot is docked or has good fuel, this is definitely a false flag
      if (actualDocked) {
        return {
          isTrap: true,
          reason: `Our bot "${targetUsername}" is DOCKED - this is a FALSE FLAG pirate trap using our bot's name`,
          details: {
            botName: targetUsername,
            actualFuel: actualFuelPct,
            actualSystem,
            actualDocked: true,
            reportedSystem: targetSystem,
          }
        };
      }
      
      if (actualFuelPct > 25) {
        return {
          isTrap: true,
          reason: `Our bot "${targetUsername}" has ${actualFuelPct}% fuel (>25%) - this is a FALSE FLAG pirate trap`,
          details: {
            botName: targetUsername,
            actualFuel: actualFuelPct,
            actualSystem,
            actualDocked: actualDocked,
            reportedSystem: targetSystem,
          }
        };
      }
      
      // If our bot is in a different system than reported, this is suspicious
      if (actualSystem && normalizeSystemName(actualSystem) !== normalizeSystemName(targetSystem)) {
        ctx.log("rescue", `⚠️ Our bot "${targetUsername}" is in ${actualSystem}, but MAYDAY claims ${targetSystem}`);
        // This could be a trap OR just stale data - warn but don't block
        ctx.log("rescue", `⚠️ SYSTEM MISMATCH - could be pirate trap or stale fleet data`);
      }
    } else {
      // Bot not in our fleet - very suspicious if using our naming pattern
      return {
        isTrap: true,
        reason: `Target "${targetUsername}" matches our bot naming pattern but is not in our fleet - potential impersonation`,
        details: {
          botName: targetUsername,
          notInFleet: true,
        }
      };
    }
  }
  
  // Check if we received a co-op claim from our partner about this rescue
  // If our partner (who IS in the fleet with the target) says they're handling it or can't reach it,
  // we should trust their judgment
  const { isRescueClaimedByPartner } = await import("../cooperation/rescueCooperation.js");
  const partnerClaim = isRescueClaimedByPartner(targetUsername, targetSystem, undefined, bot.username);
  
  if (partnerClaim) {
    ctx.log("coop", `🤝 Partner claim detected: ${partnerClaim.botName} claimed ${partnerClaim.player} at ${partnerClaim.system} (${partnerClaim.jumps} jumps)`);
    
    // Check if partner is in our fleet (would have access to accurate fleet status)
    const partnerInOurFleet = fleet.some(b => 
      b.username.toLowerCase() === partnerClaim.botName.toLowerCase()
    );
    
    if (partnerInOurFleet) {
      // Partner is in our fleet and has made a claim about this rescue
      // Check if target is also in our fleet
      const targetInOurFleet = fleet.some(b => 
        b.username.toLowerCase() === targetUsername.toLowerCase()
      );
      
      // If partner is in our fleet but target is NOT, and partner has high jump count,
      // this suggests partner evaluated but determined it's unreachable or a trap
      if (!targetInOurFleet && partnerClaim.jumps > settings.maydayMaxJumps) {
        ctx.log("rescue", `🚨 PIRATE TRAP INDICATOR: Partner ${partnerClaim.botName} (in our fleet) claimed ${targetUsername} (NOT in our fleet) with ${partnerClaim.jumps} jumps`);
        ctx.log("rescue", `🚨 Target not in our fleet - partner cannot verify legitimacy`);
        ctx.log("rescue", `🚨 This matches pirate false flag pattern - ABORTING`);
        
        return {
          isTrap: true,
          reason: `Partner ${partnerClaim.botName} claimed rescue but target ${targetUsername} is not in our fleet and requires ${partnerClaim.jumps} jumps (>${settings.maydayMaxJumps} max) - likely pirate false flag`,
          details: {
            partnerBot: partnerClaim.botName,
            partnerInFleet: true,
            targetInFleet: false,
            partnerJumps: partnerClaim.jumps,
            maxJumps: settings.maydayMaxJumps,
          }
        };
      }
      
      // If target IS in our fleet and partner claimed it, verify target actually needs rescue
      if (targetInOurFleet) {
        const targetBot = fleet.find(b => 
          b.username.toLowerCase() === targetUsername.toLowerCase()
        );
        
        if (targetBot) {
          const actualFuelPct = targetBot.maxFuel > 0 ? Math.round((targetBot.fuel / targetBot.maxFuel) * 100) : 100;
          
          // If partner claimed but target has good fuel, something is wrong
          if (actualFuelPct > 25) {
            ctx.log("rescue", `⚠️ INCONSISTENT: Partner claimed ${targetUsername} needs rescue but they have ${actualFuelPct}% fuel`);
          }
          
          // If target is docked and partner claimed rescue, suspicious
          if (targetBot.docked) {
            ctx.log("rescue", `⚠️ INCONSISTENT: Partner claimed ${targetUsername} needs rescue but they are DOCKED`);
          }
        }
      }
    }
  }
  
  return {
    isTrap: false,
    reason: "",
    details: {}
  };
}

async function checkOwnBotMaydayPirateTrap(
  ctx: RoutineContext,
  mayday: MaydayRequest,
  settings: ReturnType<typeof getRescueSettings>,
): Promise<{ isTrap: boolean; reason: string }> {
  if (!isOwnBot(mayday.sender)) {
    return { isTrap: false, reason: "" };
  }

  const fleet = await getTrackingFleet(ctx);
  const ourBot = fleet.find(b => b.username === mayday.sender);

  if (!ourBot) {
    return {
      isTrap: true,
      reason: `MAYDAY from our own bot "${mayday.sender}" but they are NOT in our fleet — pirate trap using our bot's name as bait`,
    };
  }

  const actualSystem = ourBot.system;
  const actualPoi = ourBot.poi;
  const actualDocked = ourBot.docked;
  const actualFuelPct = ourBot.maxFuel > 0 ? Math.round((ourBot.fuel / ourBot.maxFuel) * 100) : 100;

  ctx.log("mayday", `🔍 Our own bot "${mayday.sender}" live status:`);
  ctx.log("mayday", `   - System: ${actualSystem} (MAYDAY claims: ${mayday.system})`);
  ctx.log("mayday", `   - POI: ${actualPoi} (MAYDAY claims: ${mayday.poi})`);
  ctx.log("mayday", `   - Docked: ${actualDocked}`);
  ctx.log("mayday", `   - Fuel: ${actualFuelPct}%`);

  if (actualDocked) {
    return {
      isTrap: true,
      reason: `Our bot "${mayday.sender}" is DOCKED at ${actualSystem}/${actualPoi} — MAYDAY claims ${mayday.system}/${mayday.poi}. PIRATE TRAP using our bot's name as bait`,
    };
  }

  if (actualFuelPct > 50) {
    return {
      isTrap: true,
      reason: `Our bot "${mayday.sender}" has ${actualFuelPct}% fuel (not stranded) — MAYDAY claims ${mayday.system}/${mayday.poi}. PIRATE TRAP using our bot's name as bait`,
    };
  }

  if (actualSystem && normalizeSystemName(actualSystem) !== normalizeSystemName(mayday.system)) {
    return {
      isTrap: true,
      reason: `Our bot "${mayday.sender}" is actually in ${actualSystem}, but MAYDAY claims ${mayday.system} — PIRATE TRAP using our bot's name as bait`,
    };
  }

  if (actualPoi && mayday.poi && normalizeSystemName(actualPoi) !== normalizeSystemName(mayday.poi)) {
    return {
      isTrap: true,
      reason: `Our bot "${mayday.sender}" is at ${actualPoi} in ${actualSystem}, but MAYDAY claims ${mayday.poi} — PIRATE TRAP using our bot's name as bait`,
    };
  }

  return { isTrap: false, reason: "" };
}

/**
 * Check proximity to pirate strongholds using BFS.
 * This provides early warning when operating near pirate bases.
 * Returns information about nearest pirate stronghold.
 */
async function checkPirateStrongholdProximity(
  ctx: RoutineContext,
  currentSystem: string,
  maxJumps: number,
): Promise<{
  nearStronghold: boolean;
  jumpsToStronghold: number;
  nearestStronghold: string;
}> {
  const { mapStore } = await import("../mapstore.js");

  // BFS from current system to find nearest pirate stronghold
  const visited = new Set<string>();
  const queue: Array<{ systemId: string; distance: number }> = [
    { systemId: currentSystem, distance: 0 }
  ];
  visited.add(currentSystem);

  while (queue.length > 0) {
    const { systemId, distance } = queue.shift()!;

    // Check if this is a pirate system
    if (PIRATE_SYSTEMS.some(ps => systemId.toLowerCase() === ps || systemId.toLowerCase().includes(ps))) {
      return {
        nearStronghold: true,
        jumpsToStronghold: distance,
        nearestStronghold: systemId,
      };
    }

    // Stop if we've gone too far
    if (distance >= maxJumps) continue;

    // Get system from map store
    const sys = mapStore.getSystem(systemId);
    if (!sys) continue;

    // Add connections to queue
    for (const conn of sys.connections) {
      const connId = conn.system_id;
      if (!connId) continue;
      if (visited.has(connId)) continue;

      visited.add(connId);
      queue.push({ systemId: connId, distance: distance + 1 });
    }
  }

  return {
    nearStronghold: false,
    jumpsToStronghold: maxJumps + 1,
    nearestStronghold: "",
  };
}

/**
 * Enhanced pirate awareness for rescue operations near pirate bases.
 * Scans for pirates and triggers immediate flee if detected.
 * Should be called before and after critical operations.
 */
async function checkAndFleeFromPiratesRescue(
  ctx: RoutineContext,
  operation: string = "rescue operation",
): Promise<boolean> {
  const { bot } = ctx;

  try {
    // Scan for nearby entities
    const nearbyResp = await bot.exec("get_nearby", { range: 50000 });
    if (nearbyResp.error || !nearbyResp.result) {
      return false; // Can't scan, assume safe
    }

    const pirateResult = parseNearbyForPirates(nearbyResp.result);

    if (pirateResult.hasPirates) {
      ctx.log("combat", `🚨 PIRATES DETECTED during ${operation}! ${pirateResult.pirateCount} pirate(s) spotted. Fleeing immediately!`);
      
      // Log pirate details for awareness
      for (const pirate of pirateResult.pirates) {
        ctx.log("combat", `  ⚠️ ${pirate.name || "Unknown"} (${pirate.tier || "unknown tier"}) - hull: ${pirate.hull ?? "?"}%, shield: ${pirate.shield ?? "?"}%`);
      }

      // Flee immediately
      await emergencyFleeFromPirates(ctx, pirateResult);
      return true;
    }

    return false;
  } catch (e) {
    ctx.log("warn", `Failed to scan for pirates during ${operation}: ${e}`);
    return false;
  }
}

/**
 * Emergency flee from pirates - optimized for rescue ships.
 * Uses the fastest escape method available.
 * 
 * IMPROVEMENTS:
 * - Verifies actual current system via get_status before selecting jump target
 * - Polls get_battle_status every 5 seconds while jump is pending
 * - Detects silent battle locks and switches to battle stance flee
 * - Validates jump target is actually connected to current system
 * - Checks WebSocket battle state first for fastest detection
 */
async function emergencyFleeFromPirates(
  ctx: RoutineContext,
  pirateResult: PirateDetectionResult,
): Promise<void> {
  const { bot } = ctx;

  ctx.log("combat", `🏃 Emergency flee initiated - ${pirateResult.pirateCount} pirate(s) detected`);

  // CRITICAL: Verify actual current system via get_location before selecting jump target
  await bot.refreshLocation();
  const actualCurrentSystem = bot.system;
  ctx.log("combat", `Verified actual position: system=${actualCurrentSystem}`);

  // Get fresh system info for the ACTUAL current system
  const sys = await import("../mapstore.js").then(m => m.mapStore.getSystem(actualCurrentSystem));

  if (!sys || sys.connections.length === 0) {
    ctx.log("error", "❌ No escape routes available - trapped!");
    return;
  }

  // Filter out pirate systems and blacklisted systems
  const { getEffectiveSystemBlacklist } = await import("../web/server.js");
  const blacklist = getEffectiveSystemBlacklist(bot);

  const safeConnections = sys.connections.filter(c => {
    const connId = c.system_id;
    if (!connId) return false;
    if (PIRATE_SYSTEMS.some(ps => connId.toLowerCase() === ps || connId.toLowerCase().includes(ps))) return false;
    if (blacklist.some(b => b.toLowerCase() === connId.toLowerCase())) return false;
    return true;
  });

  // If all connections are blacklisted, we have no choice but to use any connection
  const candidates = safeConnections.length > 0 ? safeConnections : sys.connections;
  if (candidates.length === 0) {
    ctx.log("error", "❌ All escape routes lead through pirate/blacklisted systems!");
    // Try to flee anyway - better than staying
    const randomConn = sys.connections[Math.floor(Math.random() * sys.connections.length)];
    if (randomConn?.system_id) {
      ctx.log("combat", `🏃 Fleeing to ${randomConn.system_id} (unsafe but only option)`);
      await bot.exec("jump", { target: randomConn.system_id });
    }
    return;
  }

  // Pick random safe connection for unpredictability
  const escapeRoute = candidates[Math.floor(Math.random() * candidates.length)];

  if (escapeRoute?.system_id) {
    ctx.log("combat", `🏃 Fleeing to ${escapeRoute.system_id} (safe route)`);
    
    // Start the jump command
    const jumpPromise = bot.exec("jump", { target: escapeRoute.system_id });
    
    // CRITICAL: Poll battle status while jump is pending to detect silent battle locks
    const { getBattleStatus } = await import("./common.js");
    const battlePollInterval = 5000; // Check every 5 seconds
    const battlePollTimeout = 25000; // Give up after 25 seconds
    let pollTimer: NodeJS.Timeout | null = null;
    let jumpCompleted = false;
    let battleDetectedDuringJump = false;

    const battlePoll = async () => {
      let elapsed = 0;
      while (elapsed < battlePollTimeout && !jumpCompleted) {
        await new Promise(resolve => {
          pollTimer = setTimeout(resolve, battlePollInterval);
        });
        elapsed += battlePollInterval;
        
        if (jumpCompleted) break;
        
        // CRITICAL: Check WebSocket battle state FIRST (fastest, no API call)
        if (bot.isInBattle()) {
          ctx.log("combat", `[EMERGENCY] Battle detected via WebSocket during rescue flee! Issuing flee immediately!`);
          battleDetectedDuringJump = true;
          jumpCompleted = true;
          // Issue flee immediately
          const { fleeFromBattle } = await import("./common.js");
          fleeFromBattle(ctx).catch(err => ctx.log("error", `Emergency flee failed: ${err.message}`));
          return;
        }
        
        // Also check battle status via API (fallback)
        const currentBattleStatus = await getBattleStatus(ctx);
        if (currentBattleStatus && currentBattleStatus.is_participant) {
          ctx.log("combat", `[EMERGENCY] Battle detected via API during rescue flee! Battle ID: ${currentBattleStatus.battle_id} - fleeing!`);
          battleDetectedDuringJump = true;
          jumpCompleted = true;
          const { fleeFromBattle } = await import("./common.js");
          fleeFromBattle(ctx).catch(err => ctx.log("error", `Emergency flee failed: ${err.message}`));
          return;
        }
        
        // Also verify we're still in the same system
        await bot.refreshLocation();
        if (bot.system !== actualCurrentSystem) {
          ctx.log("combat", `[EMERGENCY] System changed during poll - jump succeeded to ${bot.system}`);
          jumpCompleted = true;
          return;
        }
        
        ctx.log("combat", `[EMERGENCY] Rescue flee battle poll ${Math.floor(elapsed / 1000)}s - still in system ${actualCurrentSystem}`);
      }
    };

    // Run both the jump and the battle poll concurrently
    await Promise.all([jumpPromise, battlePoll()]);

    // Clean up timer
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    jumpCompleted = true;

    // If battle was detected during polling, flee was already issued
    if (battleDetectedDuringJump) {
      ctx.log("combat", "Battle detected during rescue flee jump - waiting for flee to complete...");
      await ctx.sleep(3000);
      return;
    }

    // After fleeing, scan again to ensure we're safe
    await ctx.sleep(2000);
    const fled = await checkAndFleeFromPiratesRescue(ctx, "post-flee scan");
    if (fled) {
      ctx.log("combat", "⚠️ Pirates followed us! Continuing to flee...");
      // Try another random escape
      await emergencyFleeFromPirates(ctx, pirateResult);
    } else {
      ctx.log("combat", "✓ Successfully escaped pirates!");
    }
  }
}

// ── Helpers ──────────────────────────────────────────────────

interface RescueTarget {
  username: string;
  system: string;
  poi: string;
  fuelPct: number;
  docked: boolean;
}

/** Calculate rescue bill based on jumps and fuel delivered */
function calculateRescueBill(
  jumpsToTarget: number,
  jumpsToHome: number,
  fuelDelivered: number,
  settings: { costPerJump: number; costPerFuel: number }
): { jumpCost: number; fuelCost: number; total: number } {
  const totalJumps = jumpsToTarget + jumpsToHome;
  const jumpCost = totalJumps * settings.costPerJump;
  const fuelCost = fuelDelivered * settings.costPerFuel;
  return {
    jumpCost,
    fuelCost,
    total: jumpCost + fuelCost,
  };
}

/** Send rescue bill via private message */
async function sendRescueBill(
  ctx: RoutineContext,
  targetUsername: string,
  bill: { jumpCost: number; fuelCost: number; total: number },
  jumpsToTarget: number,
  jumpsToHome: number,
  fuelDelivered: number,
  isMayday: boolean,
  settings: { disablePrivateMessages: boolean }
): Promise<void> {
  if (settings.disablePrivateMessages) {
    ctx.log("rescue", `🔇 Private message disabled for rescue bill to ${targetUsername}`);
    return;
  }
  const aiChatService = (globalThis as any).aiChatService;
  ctx.log("rescue", `📧 DEBUG sendRescueBill: target=${targetUsername}, jumps=${jumpsToTarget}+${jumpsToHome}, fuel=${fuelDelivered}, total=${bill.total}, isMayday=${isMayday}`);
  if (aiChatService && typeof aiChatService.sendPrivateMessage === "function") {
    try {
      const result = await aiChatService.sendPrivateMessage(ctx.bot, targetUsername, {
        situation: isMayday
          ? `You ALREADY responded to their MAYDAY distress call, flew to them, and refueled them - the rescue is finished. You are now sending them the invoice for the completed service.`
          : `You ALREADY completed the fuel transfer mission that fixed their low fuel situation - the job is finished. You are now sending them the invoice for the completed service.`,
        currentSystem: ctx.bot.system,
        // They are right where we just refueled them, so co-locate rather than
        // leaving this blank (a blank target used to read as "somewhere N jumps away").
        targetSystem: ctx.bot.system,
        phase: "completed",
        // Billed jumps are ALREADY flown (there + back). Passing them as `jumps`
        // made the LLM announce a bogus ETA like "I'll reach you in six jumps".
        billedJumps: jumpsToTarget + jumpsToHome,
        fuelRefueled: fuelDelivered,
        playerFuelPct: undefined,
        credits: bill.total,
      });
      if (result.ok) {
        ctx.log("rescue", `📧 Sent rescue invoice to ${targetUsername}: ${bill.total} credits (${bill.jumpCost}cr travel + ${bill.fuelCost}cr fuel)`);
      } else {
        ctx.log("warn", `Rescue invoice to ${targetUsername} failed: ${result.error}`);
      }
    } catch (e) {
      ctx.log("warn", `Failed to send rescue bill: ${e}`);
    }
  } else {
    ctx.log("warn", "AI Chat service not available for rescue bill");
  }
}

/** Normalize system name for comparison (handles underscores vs spaces, case) */
const normalizeSystemName = (name: string) => name.toLowerCase().replace(/_/g, ' ').trim();

/**
 * Check if the given POI name (optionally in a system) is a wormhole entrance or exit.
 * Wormhole POIs require an anomaly detector module to discover via survey and are
 * only pathable/travelable by a ship that has personally revealed them. Rescue bots
 * will almost never have done so for a random player's discovery, so we must decline
 * MAYDAYs targeting these locations upfront and inform the player.
 */
function isWormholeEntranceOrExit(poiName: string, systemName?: string): boolean {
  if (!poiName) return false;
  const nameLower = poiName.toLowerCase().replace(/_/g, ' ').trim();

  // Common generic wormhole POI names reported in MAYDAYs
  if (nameLower === "wormhole entrance" || nameLower === "wormhole exit" ||
      nameLower.includes("wormhole entrance") || nameLower.includes("wormhole exit")) {
    return true;
  }

  // If we have map data for this system (from prior surveys by any bot), check the actual POI type
  if (systemName) {
    try {
      const sys = mapStore.getSystem(systemName);
      if (sys?.pois?.length) {
        const matching = sys.pois.find(p => {
          const pName = (p.name || "").toLowerCase().replace(/_/g, ' ').trim();
          const pId = (p.id || "").toLowerCase().replace(/_/g, ' ').trim();
          return pName === nameLower || pId === nameLower ||
                 pName.includes(nameLower) || nameLower.includes(pName);
        });
        if (matching) {
          const t = (matching.type || "").toLowerCase();
          const id = (matching.id || "").toLowerCase();
          if (t.includes("wormhole") || id.startsWith("wh_") || id.includes("wormhole")) {
            return true;
          }
        }
      }
    } catch {
      // map lookup failure - fall through to heuristics
    }
  }

  // Heuristic for wh_ prefixed reported names (rare, but defensive)
  if (nameLower.startsWith("wh_") || /wh_entrance|wh_exit/.test(nameLower)) {
    return true;
  }

  return false;
}

/**
 * Margin above the rescue trigger threshold at which a target counts as
 * "recovered". A bot only qualifies for rescue at/below the threshold, and fuel
 * can only go UP by refueling, so being back above the threshold by this margin
 * means they (or someone else) already solved the problem.
 */
const REFUELED_MARGIN_PCT = 5;

/**
 * Has the target climbed back out of the "stranded" band?
 *
 * `thresholdPct` is the SAME configured threshold that qualified them for
 * rescue (rescue.fuelThreshold for fleet bots, rescue.maydayFuelThreshold for
 * MAYDAYs) — not a hardcoded number — so raising the trigger threshold in
 * settings automatically raises the abort point instead of leaving the rescue
 * bot chasing a bot it would no longer even flag as stranded.
 */
function isNoLongerStranded(currentFuelPct: number, thresholdPct: number): boolean {
  return currentFuelPct >= thresholdPct + REFUELED_MARGIN_PCT;
}

/**
 * Check if a rescue target still needs rescue by verifying their current fuel and position.
 *
 * Called on EVERY jump while en-route, so it must read the same fleet source the
 * target was selected from — see the `getTrackingFleet` note below.
 *
 * Returns an object with:
 *   - needsRescue: whether the target still needs rescue
 *   - currentFuelPct: current fuel percentage (if available)
 *   - currentSystem: current system (if available)
 *   - currentDocked: whether currently docked (if available)
 *   - reason: why rescue is no longer needed (if applicable)
 *
 * @param opts.rescueFuelThresholdPct Threshold this target was flagged at.
 *   Defaults to the fleet rescue threshold; pass `maydayFuelThreshold` for MAYDAYs.
 */
async function checkTargetStillNeedsRescue(
  ctx: RoutineContext,
  targetUsername: string,
  originalFuelPct: number,
  originalSystem: string,
  originalDocked: boolean,
  opts?: { rescueFuelThresholdPct?: number },
): Promise<{
  needsRescue: boolean;
  currentFuelPct: number | null;
  currentSystem: string | null;
  currentDocked: boolean | null;
  reason?: string;
}> {
  // Resolve the target from the CROSS-CLIENT fleet, not the local-only
  // `ctx.getFleetStatus()`. Fleet targets are routinely bots owned by another
  // connected client: they only exist in the combined fleet pulled over the
  // client-sync channel (which is where the rescue scan found them in the first
  // place). Reading the local list here made every en-route check report
  // "not in fleet list" for a remote bot, so `needsRescue` fell back to `true`
  // forever and the rescue bot kept chasing a bot that had already refueled.
  const fleet = await getTrackingFleet(ctx);
  const targetBot = fleet.find(b => b.username === targetUsername);

  if (!targetBot) {
    // Not in the combined fleet. For an external player MAYDAY that's normal
    // (players never appear in fleet status), so only warn for our OWN bots —
    // where it means the cross-client pull actually failed.
    if (isOwnBot(targetUsername)) {
      ctx.log("rescue", `⚠️ Cannot verify ${targetUsername} status - not in cross-client fleet list`);
    }
    return {
      needsRescue: true, // Assume they still need rescue
      currentFuelPct: null,
      currentSystem: null,
      currentDocked: null,
      reason: "Target not in fleet status",
    };
  }

  const currentFuelPct = targetBot.maxFuel > 0 ? Math.round((targetBot.fuel / targetBot.maxFuel) * 100) : 100;
  const currentSystem = targetBot.system;
  const currentDocked = targetBot.docked;
  const rescueThresholdPct = opts?.rescueFuelThresholdPct ?? getRescueSettings().fuelThreshold;

  // If the target carries fuel cells in cargo, it can self-refuel instead of
  // needing a rescue delivery. Skip so we don't waste a trip.
  if (botHasFuelCellReserve(targetBot)) {
    ctx.log("rescue", `✓ ${targetUsername} has fuel cells in cargo — can self-refuel, skipping rescue`);
    return {
      needsRescue: false,
      currentFuelPct,
      currentSystem,
      currentDocked,
      reason: `Target has cargo fuel cell reserve`,
    };
  }

  // Check if target has refueled themselves.
  // Compared against the configured trigger threshold — the previous
  // "fuel > 25% && original <= 10%" test could never fire for a bot flagged at,
  // say, 20%, so a target that topped off to 98% right after the alert still
  // counted as stranded and got followed across the map.
  if (isNoLongerStranded(currentFuelPct, rescueThresholdPct)) {
    // Fuel only increases by refueling
    ctx.log("rescue", `✓ ${targetUsername} no longer needs rescue - fuel increased from ${originalFuelPct}% to ${currentFuelPct}% (self-refueled, threshold ${rescueThresholdPct}%)`);
    return {
      needsRescue: false,
      currentFuelPct,
      currentSystem,
      currentDocked,
      reason: `Target self-refueled: ${originalFuelPct}% → ${currentFuelPct}%`,
    };
  }

  // Check if target has moved to a different system.
  // They're still low on fuel, but the route we're flying is now stale — stop
  // and let the next scan re-plan against their new position instead of
  // arriving somewhere they've already left.
  if (currentSystem && normalizeSystemName(currentSystem) !== normalizeSystemName(originalSystem)) {
    ctx.log("rescue", `↪️ ${targetUsername} moved from ${originalSystem} to ${currentSystem} (fuel ${currentFuelPct}%) - current route is stale, re-planning`);
    return {
      needsRescue: false,
      currentFuelPct,
      currentSystem,
      currentDocked,
      reason: `Target moved: ${originalSystem} → ${currentSystem}`,
    };
  }

  // Check if target is now docked (might be refueling at station)
  if (currentDocked && !originalDocked && currentFuelPct > originalFuelPct) {
    ctx.log("rescue", `✓ ${targetUsername} is now docked and refueling - fuel ${currentFuelPct}% (was ${originalFuelPct}%)`);
    // Don't cancel rescue yet - they might still need fuel after refueling
    // Only cancel once they're back above the configured rescue threshold
    if (isNoLongerStranded(currentFuelPct, rescueThresholdPct)) {
      return {
        needsRescue: false,
        currentFuelPct,
        currentSystem,
        currentDocked,
        reason: `Target docked and refueled: ${currentFuelPct}%`,
      };
    }
  }

  // Target still needs rescue
  return {
    needsRescue: true,
    currentFuelPct,
    currentSystem,
    currentDocked,
  };
}

/**
 * Check whether a queued rescue target has already resolved its fuel situation
 * according to the live cross-client fleet data. Used to prune stale queue
 * entries instead of chasing a bot that is already full.
 */
async function queuedTargetResolvedInFleet(
  ctx: RoutineContext,
  targetUsername: string,
): Promise<{ resolved: boolean; reason: string; fuelPct: number | null; hasFuelCells: boolean }> {
  const fleet = await getTrackingFleet(ctx);
  const targetBot = fleet.find(b => b.username === targetUsername);
  if (!targetBot) {
    return { resolved: false, reason: "not in fleet", fuelPct: null, hasFuelCells: false };
  }
  const fuelPct = targetBot.maxFuel > 0 ? Math.round((targetBot.fuel / targetBot.maxFuel) * 100) : 100;
  const hasFuelCells = botHasFuelCellReserve(targetBot);
  const settings = getRescueSettings();
  const threshold = settings.fuelThreshold;
  if (hasFuelCells) {
    return { resolved: true, reason: "has fuel cell reserve", fuelPct, hasFuelCells };
  }
  if (fuelPct >= threshold + REFUELED_MARGIN_PCT) {
    return { resolved: true, reason: `fuel ${fuelPct}% >= threshold+margin`, fuelPct, hasFuelCells };
  }
  return { resolved: false, reason: `fuel ${fuelPct}% still low`, fuelPct, hasFuelCells };
}

/**
 * Prune queued rescues that the live fleet data shows are no longer stranded.
 * Removes (marks completed) entries for own bots whose fuel is back above the
 * rescue threshold (or that carry a fuel cell reserve). External players are
 * left alone since we have no live fuel data for them.
 */
async function pruneResolvedQueuedRescues(ctx: RoutineContext): Promise<void> {
  const queue = getRescueQueue();
  const pending = queue.pending.filter(r => !r.completed);
  if (pending.length === 0) return;
  const fleet = await getTrackingFleet(ctx);
  for (const r of pending) {
    const targetBot = fleet.find(b => b.username === r.targetUsername);
    if (!targetBot) continue;
    const fuelPct = targetBot.maxFuel > 0 ? Math.round((targetBot.fuel / targetBot.maxFuel) * 100) : 100;
    const hasFuelCells = botHasFuelCellReserve(targetBot);
    const settings = getRescueSettings();
    const threshold = settings.fuelThreshold;
    if (hasFuelCells || fuelPct >= threshold + REFUELED_MARGIN_PCT) {
      markRescueCompleted(r.id);
      ctx.log("rescue", `📋 Pruned queued rescue for ${r.targetUsername} — no longer stranded (fuel ${fuelPct}%, fuelCells=${hasFuelCells})`);
    }
  }
}

/**
 * Parse a `different_location` refuel error into the target's reported location.
 *
 * The server returns messages like:
 *   "You are not at the same location as Wexler V6U-PA (they are at Epsilon Eridani Ice Fields). Travel to their location first."
 *
 * Returns the raw location name the target moved to (e.g. "Epsilon Eridani Ice
 * Fields"), or null if the message doesn't match / isn't a different_location error.
 */
function parseDifferentLocationError(message: string): string | null {
  if (!message) return null;
  const lower = message.toLowerCase();
  if (!lower.includes("different_location") && !lower.includes("not at the same location")) {
    return null;
  }
  // Extract the "(they are at <LOCATION>)" clause
  const m = message.match(/they are at\s+([^)]+)\)/i);
  if (m && m[1]) {
    return m[1].trim();
  }
  return null;
}

/**
 * Resolve a free-text POI/location name (as reported by the server, e.g.
 * "Epsilon Eridani Ice Fields") to the system that contains it.
 *
 * Strategy:
 *  1. Look through every known system's POIs for a matching POI name/id and
 *     return that system's id + the matched POI id/name.
 *  2. Fall back to matching the leading words of the location against a known
 *     system name (e.g. "Epsilon Eridani Ice Fields" -> system "Epsilon Eridani").
 *
 * Returns { systemId, poiId, poiName } when a system can be determined, else null.
 */
function resolveSystemForLocationName(
  locationName: string,
): { systemId: string; poiId: string | null; poiName: string } | null {
  if (!locationName) return null;
  const norm = (s: string) => s.toLowerCase().replace(/_/g, " ").trim();
  const wanted = norm(locationName);

  const systems = mapStore.getSystems();

  // 1. Exact / partial POI name match across all systems
  for (const sys of systems) {
    for (const poi of sys.pois || []) {
      const pName = norm(poi.name || "");
      const pId = norm(poi.id || "");
      if (pName === wanted || pId === wanted || (pName && (pName.includes(wanted) || wanted.includes(pName)))) {
        return { systemId: sys.id, poiId: poi.id || null, poiName: poi.name || locationName };
      }
    }
  }

  // 2. Match the location's leading words against a system name.
  //    Prefer the longest system-name match that is a prefix of the location.
  let best: { systemId: string; poiName: string } | null = null;
  let bestLen = 0;
  for (const sys of systems) {
    const sName = norm(sys.name || sys.id || "");
    if (!sName) continue;
    if (wanted === sName || wanted.startsWith(sName + " ")) {
      if (sName.length > bestLen) {
        bestLen = sName.length;
        best = { systemId: sys.id, poiName: locationName };
      }
    }
  }
  if (best) {
    return { systemId: best.systemId, poiId: null, poiName: best.poiName };
  }

  return null;
}

/**
 * Compute the number of jumps between two systems using the local map store.
 * Returns null when no known route exists.
 */
function jumpsBetweenSystems(fromSystem: string, toSystem: string): number | null {
  const norm = (s: string) => s.toLowerCase().replace(/_/g, " ").trim();
  if (norm(fromSystem) === norm(toSystem)) return 0;
  const route = mapStore.findRoute(fromSystem, toSystem);
  if (!route || route.length < 1) return null;
  return route.length - 1;
}

/** Check if a stranded bot has fuel cells in their cargo and should be skipped
 *  until they run out. Covers the 3 fuel cell variants: `fuel_cell`,
 *  `premium_fuel_cell`, and `military_fuel_cell`.
 */
function botHasFuelCellReserve(bot: BotStatus): boolean {
  const inv = bot.inventory;
  if (!Array.isArray(inv)) return false;
  for (const item of inv) {
    const id = (item.itemId || "").toLowerCase();
    const name = ((item as any).name || (item as any).itemName || "").toLowerCase();
    const qty = typeof item.quantity === "number" ? item.quantity : 0;
    if (qty <= 0) continue;
    if (id.includes("fuel_cell") || name.includes("fuel cell") || id.includes("fuelcell")) {
      return true;
    }
  }
  return false;
}

/** Find bots that need fuel rescue. */
function findStrandedBots(
  fleet: BotStatus[],
  selfName: string,
  fuelThreshold: number,
): RescueTarget[] {
  const targets: RescueTarget[] = [];
  for (const bot of fleet) {
    if (bot.username === selfName) continue;
    if (bot.state !== "running" && bot.state !== "idle") continue;
    const fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
    if (fuelPct <= fuelThreshold) {
      if (botHasFuelCellReserve(bot)) {
        continue;
      }
      targets.push({
        username: bot.username,
        system: bot.system,
        poi: bot.poi,
        fuelPct,
        docked: bot.docked,
      });
    }
  }
  // Sort by most critical first
  targets.sort((a, b) => a.fuelPct - b.fuelPct);
  return targets;
}

/**
 * Resolve the live fleet for target-position tracking.
 *
 * Prefers the cross-client poll (`getFleetStatusAsync`) over the local-only
 * `getFleetStatus`, because a rescue target may live on a *different* connected
 * client (full slave or light connect). The cross-client fleet is a superset of
 * the local fleet (local bots are always included), so it never loses local
 * targets — it just additionally contains remote ones. Using it here is what
 * lets a rescue bot actually follow a stranded bot that isn't in its own client,
 * instead of always hitting "Target not in fleet status - using cached
 * location" and rescuing against stale coordinates. Falls back to the local
 * fleet if the cross-client poll is unavailable or empty (network/mode off).
 */
async function getTrackingFleet(ctx: RoutineContext): Promise<BotStatus[]> {
  try {
    const remote = await ctx.getFleetStatusAsync?.();
    if (remote && remote.length) return remote;
  } catch {
    // best-effort: fall through to local-only fleet
  }
  return ctx.getFleetStatus?.() || [];
}

/**
 * Request a cloaked own-bot target to decloak so the rescue bot can refuel it.
 * Returns true if we believe the target is now decloaked.
 */
async function requestDecloakAndWait(ctx: RoutineContext, username: string, force: boolean = false): Promise<boolean> {
  if (!isOwnBot(username)) return false;
  if (!force) {
    const fleet = await getTrackingFleet(ctx);
    const t = fleet.find(b => b.username === username);
    if (!t?.isCloaked) return false;
  }

  ctx.log("rescue", `🔓 Requesting ${username} to decloak for refuel...`);
  ctx.sendBotChat?.("DECLOAK_FOR_REFUEL", "general", [username], {
    type: "decloak_for_refuel",
    target: username,
    requester: ctx.bot.username,
  });

  // Wait up to ~20s for the target to report decloaked (fleet status or local bot).
  for (let i = 0; i < 20; i++) {
    await ctx.sleep(1000);
    try {
      const f = await getTrackingFleet(ctx);
      const tt = f.find(b => b.username === username);
      if (tt && !tt.isCloaked) return true;
    } catch { /* ignore */ }
    try {
      const { getBot } = await import("../botmanager.js");
      const lb = getBot(username);
      if (lb && !lb.isCloaked) return true;
    } catch { /* ignore */ }
  }
  ctx.log("warn", `Timed out waiting for ${username} to decloak`);
  return false;
}

/** Ask a (previously cloaked) own-bot target to re-cloak after refueling. */
async function requestRecloak(ctx: RoutineContext, username: string): Promise<void> {
  if (!isOwnBot(username)) return;
  ctx.log("rescue", `🔒 Requesting ${username} to re-cloak after refuel...`);
  ctx.sendBotChat?.("RECLOAK", "general", [username], {
    type: "recloak",
    target: username,
    requester: ctx.bot.username,
  });
  await ctx.sleep(2000);
}

/**
 * Wrapper around the refuel command that handles cloaked own-bot targets:
 * asks them to decloak first, retries on player_not_found, and re-cloaks
 * afterwards when we caused the decloak.
 */
async function refuelTargetWithDecloak(
  ctx: RoutineContext,
  username: string,
  playerId: string,
  quantity: number,
): Promise<any> {
  const { bot } = ctx;
  let knownCloaked = false;
  let decloakedByUs = false;

  if (isOwnBot(username)) {
    try {
      const fleet = await getTrackingFleet(ctx);
      const t = fleet.find(b => b.username === username);
      if (t?.isCloaked) {
        knownCloaked = true;
        const ok = await requestDecloakAndWait(ctx, username, false);
        decloakedByUs = ok || true; // we requested it
      }
    } catch { /* ignore */ }
  }

  let resp = await bot.exec("refuel", { target: playerId, quantity });

  // If the target could not be located, it may be cloaked with stale fleet status.
  // Ask it to decloak and retry a few times.
  if (resp?.error && isOwnBot(username)) {
    const errLower = String(resp.error.message || "").toLowerCase();
    if (errLower.includes("player_not_found") || errLower.includes("not found")) {
      ctx.log("rescue", `🔓 ${username} not found — requesting decloak and retrying refuel...`);
      await requestDecloakAndWait(ctx, username, true);
      decloakedByUs = true;
      for (let attempt = 0; attempt < 5; attempt++) {
        await ctx.sleep(3000);
        resp = await bot.exec("refuel", { target: playerId, quantity });
        if (!resp?.error) break;
        const rl = String(resp.error.message || "").toLowerCase();
        if (!(rl.includes("player_not_found") || rl.includes("not found"))) break;
      }
    }
  }

  const success = !resp?.error;
  if (isOwnBot(username) && decloakedByUs) {
    if (success || knownCloaked) {
      await requestRecloak(ctx, username);
    }
  }
  return resp;
}


/**
 * Check if the ship has the refueling_pump module installed.
 */
async function hasRefuelingPump(ctx: RoutineContext): Promise<boolean> {
  const { bot } = ctx;

  try {
    const shipResp = await bot.exec("get_ship");
    if (shipResp.error) {
      ctx.log("warn", `Could not get ship info: ${shipResp.error.message}`);
      return false;
    }

    const shipData = shipResp.result as Record<string, unknown> | undefined;
    if (!shipData) return false;

    const modules = Array.isArray(shipData.modules) ? shipData.modules : [];

    for (const mod of modules) {
      const m = mod as Record<string, unknown>;
      const moduleId = (m.type_id as string) || (m.id as string) || "";
      const moduleName = (m.name as string) || "";

      if (moduleId.includes("refueling_pump") || moduleName.toLowerCase().includes("refueling pump")) {
        ctx.log("rescue", "✓ Refueling Pump module detected");
        return true;
      }
    }

    ctx.log("warn", "Refueling Pump module NOT detected on this ship");
    return false;
  } catch (err) {
    ctx.log("warn", `Error checking for Refueling Pump: ${err}`);
    return false;
  }
}

/**
 * Check if we have sufficient premium fuel cells in cargo for emergency reserves.
 * Returns the quantity of premium fuel cells currently in cargo.
 */
async function getPremiumFuelCellsInCargo(ctx: RoutineContext): Promise<number> {
  const { bot } = ctx;
  await bot.refreshCargo();
  const premiumCell = bot.inventory.find(i => i.itemId === "premium_fuel_cell");
  return premiumCell?.quantity || 0;
}

/**
 * Ensure we have the configured reserve of premium fuel cells in cargo.
 * This is used to maintain emergency reserves for self-rescue scenarios.
 * 
 * @returns true if we have the required reserve (or acquired it), false if unable
 */
async function ensurePremiumFuelReserve(ctx: RoutineContext, reserveCount: number): Promise<boolean> {
  const { bot } = ctx;
  
  if (reserveCount <= 0) {
    return true; // No reserve needed
  }
  
  const settings = getRescueSettings();
  const currentPremium = await getPremiumFuelCellsInCargo(ctx);
  
  if (currentPremium >= reserveCount) {
    ctx.log("rescue", `✓ Premium fuel reserve OK: ${currentPremium}/${reserveCount}`);
    return true;
  }
  
  ctx.log("rescue", `⚠️ Low premium fuel reserve: ${currentPremium}/${reserveCount} — acquiring more...`);
  
  // Must be docked to buy from market
  if (!bot.docked) {
    await ensureDocked(ctx);
  }
  
  // First check faction storage
  await bot.refreshFactionStorage();
  const factionPremium = bot.factionStorage?.find(i => i.itemId === "premium_fuel_cell");
  
  if (factionPremium && factionPremium.quantity >= reserveCount) {
    ctx.log("rescue", `Found ${factionPremium.quantity}x premium fuel cells in faction storage`);
    const { collectFromStorage } = await import("./common.js");
    await collectFromStorage(ctx);
    await bot.refreshCargo();
    const afterCollect = await getPremiumFuelCellsInCargo(ctx);
    if (afterCollect >= reserveCount) {
      ctx.log("rescue", `✓ Acquired premium fuel reserve from faction storage: ${afterCollect}/${reserveCount}`);
      return true;
    }
  }
  
  // Try buying from market
  const needed = reserveCount - currentPremium;
  const marketResp = await bot.exec("view_market");
  
  if (!marketResp.error && marketResp.result) {
    const mData = marketResp.result as Record<string, unknown>;
    const items = (
      Array.isArray(mData) ? mData :
      Array.isArray(mData.items) ? mData.items :
      Array.isArray(mData.market) ? mData.market :
      []
    ) as Array<Record<string, unknown>>;
    
    const premiumItem = items.find(i => 
      ((i.item_id as string) || (i.id as string)) === "premium_fuel_cell"
    );
    
    if (premiumItem) {
      const itemId = (premiumItem.item_id as string) || (premiumItem.id as string) || "";
      const price = (premiumItem.price as number) || (premiumItem.buy_price as number) || 0;
      const available = (premiumItem.quantity as number) || (premiumItem.stock as number) || 0;
      const qty = Math.min(needed, available);
      
      if (qty > 0 && (price * qty) <= bot.credits) {
        ctx.log("rescue", `Buying ${qty}x premium fuel cells (${price}cr each)...`);
        const buyResp = await bot.exec("buy", { item_id: itemId, quantity: qty });
        if (!buyResp.error) {
          await bot.refreshCargo();
          const afterBuy = await getPremiumFuelCellsInCargo(ctx);
          ctx.log("rescue", `✓ Acquired premium fuel reserve from market: ${afterBuy}/${reserveCount}`);
          return afterBuy >= reserveCount;
        } else {
          ctx.log("rescue", `Buy failed: ${buyResp.error.message}`);
        }
      }
    }
  }
  
  // Try regular fuel cells if premium not available
  ctx.log("rescue", `Premium fuel cells not available — trying regular fuel cells as fallback...`);
  await bot.refreshCargo();
  const regularFuel = bot.inventory.find(i => 
    i.itemId.includes("fuel_cell") && i.itemId !== "premium_fuel_cell"
  );
  
  if (regularFuel && regularFuel.quantity >= reserveCount) {
    ctx.log("rescue", `✓ Using regular fuel cells as reserve: ${regularFuel.quantity}/${reserveCount}`);
    return true;
  }
  
  ctx.log("rescue", `⚠️ Could not maintain premium fuel reserve - continuing anyway`);
  return false; // Not critical enough to fail the mission
}

/**
 * Fill cargo with as many premium fuel cells as possible (they take 2x space).
 * This ensures rescue ships carry maximum emergency fuel reserves.
 *
 * @returns true if successfully filled cargo, false if unable
 */
async function fillCargoWithPremiumFuel(ctx: RoutineContext): Promise<boolean> {
  const { bot } = ctx;

  // Must be docked to access storage/market
  if (!bot.docked) {
    await ensureDocked(ctx);
  }

  await bot.refreshCargo();
  const currentPremium = await getPremiumFuelCellsInCargo(ctx);
  const cargoSpace = bot.cargoMax - bot.cargo;
  const maxPremiumInCargo = Math.floor(cargoSpace / 2); // Premium fuel cells take 2 slots each

  ctx.log("rescue", `Cargo status: ${bot.cargo}/${bot.cargoMax} used, ${cargoSpace} free. Can hold ${maxPremiumInCargo} premium fuel cells`);

  if (currentPremium >= maxPremiumInCargo) {
    ctx.log("rescue", `✓ Cargo already full of premium fuel: ${currentPremium}/${maxPremiumInCargo}`);
    return true;
  }

  const needed = maxPremiumInCargo - currentPremium;
  ctx.log("rescue", `⚠️ Need ${needed} more premium fuel cells to fill cargo`);

  // First check faction storage for premium fuel cells
  await bot.refreshFactionStorage();
  const factionPremium = bot.factionStorage?.find(i => i.itemId === "premium_fuel_cell");

  if (factionPremium && factionPremium.quantity > 0) {
    const canTake = Math.min(needed, factionPremium.quantity);
    ctx.log("rescue", `Found ${factionPremium.quantity}x premium fuel cells in faction storage, taking ${canTake}`);

    const { collectFromStorage } = await import("./common.js");
    await collectFromStorage(ctx);

    await bot.refreshCargo();
    const afterCollect = await getPremiumFuelCellsInCargo(ctx);
    ctx.log("rescue", `✓ After faction storage: ${afterCollect}/${maxPremiumInCargo} premium fuel cells`);

    if (afterCollect >= maxPremiumInCargo) {
      return true;
    }
  }

  // Try buying from market to fill remaining space
  const stillNeeded = maxPremiumInCargo - await getPremiumFuelCellsInCargo(ctx);
  if (stillNeeded > 0) {
    const marketResp = await bot.exec("view_market");

    if (!marketResp.error && marketResp.result) {
      const mData = marketResp.result as Record<string, unknown>;
      const items = (
        Array.isArray(mData) ? mData :
        Array.isArray(mData.items) ? mData.items :
        Array.isArray(mData.market) ? mData.market :
        []
      ) as Array<Record<string, unknown>>;

      const premiumItem = items.find(i =>
        ((i.item_id as string) || (i.id as string)) === "premium_fuel_cell"
      );

      if (premiumItem) {
        const itemId = (premiumItem.item_id as string) || (premiumItem.id as string) || "";
        const price = (premiumItem.price as number) || (premiumItem.buy_price as number) || 0;
        const available = (premiumItem.quantity as number) || (premiumItem.stock as number) || 0;
        const canAfford = Math.floor(bot.credits / price);
        const qty = Math.min(stillNeeded, available, canAfford);

        if (qty > 0) {
          ctx.log("rescue", `Buying ${qty}x premium fuel cells (${price}cr each, total ${price * qty}cr)...`);
          const buyResp = await bot.exec("buy", { item_id: itemId, quantity: qty });
          if (!buyResp.error) {
            await bot.refreshCargo();
            const afterBuy = await getPremiumFuelCellsInCargo(ctx);
            ctx.log("rescue", `✓ After market purchase: ${afterBuy}/${maxPremiumInCargo} premium fuel cells`);
            return afterBuy >= maxPremiumInCargo;
          } else {
            ctx.log("rescue", `Buy failed: ${buyResp.error.message}`);
          }
        }
      }
    }
  }

  // If we can't get premium fuel cells, fall back to regular fuel cells as emergency reserve
  const finalPremium = await getPremiumFuelCellsInCargo(ctx);
  if (finalPremium > 0) {
    ctx.log("rescue", `⚠️ Could not fill cargo completely - ${finalPremium}/${maxPremiumInCargo} premium fuel cells. Continuing with what we have.`);
    return true; // We have some premium fuel, better than nothing
  }

  ctx.log("rescue", `⚠️ No premium fuel cells available - cargo remains empty`);
  return false; // No premium fuel at all
}

/**
 * Travel to the configured home station (or, if none is configured, the nearest
 * available station in the home system) and dock there so the bot is "safe"
 * rather than sitting at a random POI where it landed.
 *
 * This mirrors the robust docking behaviour of the return_home routine: when no
 * specific home station is set it falls back to `findStation`, travels to it,
 * docks, refuels, and tops up premium fuel cells.
 *
 * Precondition: the caller has already navigated the bot into `homeSystem`.
 *
 * @returns true if the bot ended up docked at a station, false otherwise.
 */
async function travelToHomeStationOrDockAnywhere(
  ctx: RoutineContext,
  settings: ReturnType<typeof getRescueSettings>,
  homeSystem: string,
  homeStationOverride?: string,
  battleState?: BattleState,
): Promise<boolean> {
  const { bot } = ctx;

  await bot.refreshLocation();
  if (bot.docked && bot.poi) {
    ctx.log("rescue", `✓ Already docked at ${bot.poi} — nothing to do`);
    return true;
  }

  const effectiveHomeStation = homeStationOverride || settings.homeStation;
  let targetStationId: string | null = null;

  if (effectiveHomeStation) {
    const [expectedSystem, stationId] = effectiveHomeStation.split("|");
    if (expectedSystem === homeSystem && stationId) {
      targetStationId = stationId;
    }
  }

  if (!targetStationId) {
    const { pois } = await getSystemInfo(ctx);
    const fallback = findStation(pois);
    if (fallback) {
      targetStationId = fallback.id;
      ctx.log("rescue", `No home station configured — using nearest station ${targetStationId}`);
    }
  }

  if (!targetStationId) {
    ctx.log("error", `No station available in ${homeSystem} — cannot dock at home base`);
    return false;
  }

  if (bot.poi !== targetStationId) {
    ctx.log("rescue", `🚀 Traveling to home station (${targetStationId})...`);
    const travelResp = await bot.exec("travel", { target_poi: targetStationId });
    if (travelResp.error && !travelResp.error.message.toLowerCase().includes("already")) {
      const errMsg = travelResp.error.message.toLowerCase();
      if (travelResp.error.code === "battle_interrupt" || errMsg.includes("interrupted by battle") || errMsg.includes("interrupted by combat")) {
        ctx.log("combat", `Travel interrupted by battle! ${travelResp.error.message} - fleeing!`);
        await fleeFromBattle(ctx);
        await ctx.sleep(5000);
        return false;
      }
      ctx.log("error", `❌ Failed to travel to home station: ${travelResp.error.message}`);
      return false;
    }
    await bot.refreshLocation();
  }

  ctx.log("rescue", `⚓ Docking at home station...`);
  if (battleState) {
    const dockResp = await bot.exec("dock");
    if (await checkBattleAfterCommand(ctx, dockResp.notifications, "dock", battleState)) {
      ctx.log("combat", "Battle detected during docking - fleeing!");
      return false;
    }
    if (dockResp.error && !dockResp.error.message.toLowerCase().includes("already")) {
      ctx.log("error", `❌ Failed to dock at home station: ${dockResp.error.message}`);
      return false;
    }
  } else {
    if (!(await ensureDocked(ctx))) {
      ctx.log("error", `❌ Failed to dock at home station`);
      return false;
    }
  }

  ctx.log("rescue", `✓ Docked at home station`);
  ctx.log("rescue", `⛽ Refueling at home station...`);
  const refuelResp = await bot.exec("refuel");
  if (refuelResp.error) {
    ctx.log("error", `❌ Failed to refuel at home station: ${refuelResp.error.message}`);
    await ensureFueled(ctx, settings.refuelThreshold);
  } else {
    await bot.refreshShip();
    ctx.log("rescue", `✓ Refueled to ${bot.fuel}/${bot.maxFuel} fuel`);
  }

  ctx.log("rescue", `⛽ Filling cargo with premium fuel cells...`);
  await fillCargoWithPremiumFuel(ctx);

  return true;
}

/**
 * Force a fresh status update on a bot that just received a credit top-off.
 *
 * Idle/docked bots never call get_status on their own, so their cached credit
 * balance stays stale (usually 0). Without refreshing right after we deposit
 * credits, the next cycle's fleet-status read would still show the old balance
 * and the rescue routine would keep topping the SAME bot off every 30s —
 * dumping the whole faction treasury into one ship. A real get_status updates
 * the cached credits so the next cycle sees the real balance and skips the bot.
 *
 * A short delay before the refresh gives the game server time to process the
 * credit deposit so the get_status response reflects the updated balance.
 */
async function refreshBotCreditsAfterTopOff(ctx: RoutineContext, username: string): Promise<void> {
  if (!ctx.getBotFreshStatus) return;
  try {
    await ctx.sleep(3000);
    await ctx.getBotFreshStatus(username);
    ctx.log("rescue", `💰 Forced status refresh for ${username} after credit top-off`);
  } catch (e) {
    ctx.log("rescue", `💰 Failed to refresh status for ${username} after top-off: ${e}`);
  }
}

/**
 * Credit top-off function — redistributes credits from faction treasury
 * to ALL connected bots (across all clients) that are running low,
 * including self.
 * This is designed to be called repeatedly in a background loop,
 * processing all bots that need topping off in a single invocation.
 *
 * @returns number of bots that were topped off
 */
async function topOffAllBots(ctx: RoutineContext, targetAmount: number, minThreshold: number): Promise<number> {
  const { bot } = ctx;

  if (targetAmount <= 0) {
    ctx.log("rescue", "💰 topOffAllBots: targetAmount is 0, returning 0");
    return 0;
  }

  // Only top off when docked (can't send gifts while undocked)
  if (!bot.docked) {
    ctx.log("rescue", "💰 topOffAllBots: bot not docked, returning 0");
    return 0;
  }

  // Get combined fleet status from ALL connected clients (cross-client)
  const fleet = (await ctx.getFleetStatusAsync?.()) || ctx.getFleetStatus?.() || [];
  ctx.log("rescue", `💰 topOffAllBots: checking ${fleet.length} fleet members across all clients for credits below ${targetAmount}cr (min threshold: ${minThreshold}cr)`);

  let toppedOffCount = 0;
  const now = Date.now();

  // Process all other bots in the fleet
  for (const member of fleet) {
    if (member.username === bot.username) continue;
    if (member.state !== "running" && member.state !== "idle") continue;

    // Check cooldown before processing
    const cooldownExpiry = recentlyToppedOff.get(member.username);
    if (cooldownExpiry && now < cooldownExpiry) {
      continue;
    }

    if (!shouldContinueCreditTopOff()) {
      return toppedOffCount;
    }

    // Use credits directly from combined fleet status (includes remote bots)
    // For local bots, this may be stale; for remote bots, this is the latest pushed status
    const currentCredits = member.credits;

    // Normal top-off for bots with credits below the min threshold.
    if (currentCredits > 0) {
      if (currentCredits >= minThreshold || currentCredits >= targetAmount) continue;
      const needed = targetAmount - currentCredits;
      ctx.log("rescue", `💰 ${member.username} has ${currentCredits}cr, needs ${needed}cr to reach ${targetAmount}cr`);

      if (!shouldContinueCreditTopOff()) {
        return toppedOffCount;
      }

      const withdrawResp = await bot.exec("storage", { action: 'withdraw', target: 'faction', item_id: 'credits', quantity: needed });
      if (withdrawResp.error) {
        ctx.log("rescue", `💰 Cannot withdraw ${needed}cr for ${member.username}: ${withdrawResp.error.message}`);
        return toppedOffCount;
      }

      if (!shouldContinueCreditTopOff()) {
        await bot.exec("storage", { action: 'deposit', target: 'faction', item_id: 'credits', quantity: needed });
        return toppedOffCount;
      }

      ctx.log("rescue", `💰 Successfully withdrew ${needed}cr, sending to ${member.username}...`);
      const giftResp = await bot.exec("storage", { action: 'deposit', target: member.username, item_id: 'credits', quantity: needed });
      if (giftResp.error) {
        ctx.log("rescue", `💰 Gift to ${member.username} failed: ${giftResp.error.message}`);
        await bot.exec("storage", { action: 'deposit', target: 'faction', item_id: 'credits', quantity: needed });
        continue;
      } else {
        ctx.log("rescue", `💰 Sent ${needed}cr to ${member.username} (topped off to ${targetAmount}cr)`);
        // Set cooldown immediately after the deposit succeeds
        recentlyToppedOff.set(member.username, Date.now() + TOP_OFF_COOLDOWN_MS);
        // For local bots, refresh their status to update cached credits
        if (ctx.getBotFreshStatus) {
          await refreshBotCreditsAfterTopOff(ctx, member.username);
        }
        toppedOffCount++;
      }
      continue;
    }

    // Bot shows 0 credits — send a 1cr probe to verify it's actually active
    ctx.log("rescue", `💰 ${member.username} shows 0 credits, sending 1cr probe...`);

    if (!shouldContinueCreditTopOff()) {
      return toppedOffCount;
    }

    // Withdraw 1cr from faction for the probe
    const probeWithdrawResp = await bot.exec("storage", { action: 'withdraw', target: 'faction', item_id: 'credits', quantity: 1 });
    if (probeWithdrawResp.error) {
      ctx.log("rescue", `💰 Cannot withdraw 1cr probe for ${member.username}: ${probeWithdrawResp.error.message}`);
      continue;
    }

    // Deposit the 1cr probe to the member bot
    const probeDepositResp = await bot.exec("storage", { action: 'deposit', target: member.username, item_id: 'credits', quantity: 1 });
    if (probeDepositResp.error) {
      ctx.log("rescue", `💰 1cr probe deposit to ${member.username} failed: ${probeDepositResp.error.message}`);
      await bot.exec("storage", { action: 'deposit', target: 'faction', item_id: 'credits', quantity: 1 });
      continue;
    }

    ctx.log("rescue", `💰 Sent 1cr probe to ${member.username}, waiting for status update...`);

    // Wait for the target's refreshStatus throttle to expire (5s) so the
    // next get_status returns fresh data reflecting the 1cr deposit.
    await ctx.sleep(6000);

    if (!shouldContinueCreditTopOff()) {
      return toppedOffCount;
    }

    // Try to verify the 1cr registered - only works for local bots
    let verifiedCredits = 0;
    if (ctx.getBotFreshStatus) {
      const verifiedStatus = await ctx.getBotFreshStatus(member.username);
      if (verifiedStatus) {
        verifiedCredits = verifiedStatus.credits;
      }
    }

    if (verifiedCredits > 0) {
      // Bot received the 1cr — confirmed active and was truly at 0 credits
      ctx.log("rescue", `💰 ${member.username} confirmed active with ${verifiedCredits}cr after probe, topping off to ${targetAmount}cr`);

      const needed = targetAmount - verifiedCredits;
      if (needed <= 0) continue;

      if (!shouldContinueCreditTopOff()) {
        continue;
      }

      const withdrawResp = await bot.exec("storage", { action: 'withdraw', target: 'faction', item_id: 'credits', quantity: needed });
      if (withdrawResp.error) {
        ctx.log("rescue", `💰 Cannot withdraw ${needed}cr for ${member.username}: ${withdrawResp.error.message}`);
        continue;
      }

      if (!shouldContinueCreditTopOff()) {
        await bot.exec("storage", { action: 'deposit', target: 'faction', item_id: 'credits', quantity: needed });
        continue;
      }

      ctx.log("rescue", `💰 Successfully withdrew ${needed}cr, sending to ${member.username}...`);
      const giftResp = await bot.exec("storage", { action: 'deposit', target: member.username, item_id: 'credits', quantity: needed });
      if (giftResp.error) {
        ctx.log("rescue", `💰 Gift to ${member.username} failed: ${giftResp.error.message}`);
        await bot.exec("storage", { action: 'deposit', target: 'faction', item_id: 'credits', quantity: needed });
        continue;
      } else {
        ctx.log("rescue", `💰 Sent ${needed}cr to ${member.username} (topped off to ${targetAmount}cr)`);
        recentlyToppedOff.set(member.username, Date.now() + TOP_OFF_COOLDOWN_MS);
        if (ctx.getBotFreshStatus) {
          await refreshBotCreditsAfterTopOff(ctx, member.username);
        }
        toppedOffCount++;
      }
    } else {
      // Bot still shows 0 after 1cr deposit — likely disconnected/broken.
      // Keep probing 1cr each cycle (negligible over-topping risk).
      ctx.log("rescue", `💰 ${member.username} still shows 0cr after 1cr probe — may be disconnected/broken, will retry next cycle`);
      continue;
    }
  }

  // Top off self if needed
  if (!shouldContinueCreditTopOff()) {
    return toppedOffCount;
  }
  ctx.log("rescue", `💰 Checking self for credit top-off...`);
  // bot.credits is already fresh from the background loop's refreshStatus() call

  // Skip self if recently topped off
  const selfCooldownExpiry = recentlyToppedOff.get(bot.username);
  if (selfCooldownExpiry && Date.now() < selfCooldownExpiry) {
    ctx.log("rescue", `💰 Self recently topped off, skipping (cooldown)`);
    return toppedOffCount;
  }

  if (bot.credits >= minThreshold || bot.credits >= targetAmount) {
    ctx.log("rescue", `💰 Self credits OK (${bot.credits}cr >= ${minThreshold}cr min threshold), no action needed`);
    return toppedOffCount;
  }

  // Self has credits but below threshold — normal top-off
  if (bot.credits > 0) {
    const needed = targetAmount - bot.credits;
    ctx.log("rescue", `💰 Self has ${bot.credits}cr, needs ${needed}cr to reach ${targetAmount}cr`);

    if (!shouldContinueCreditTopOff()) {
      return toppedOffCount;
    }

    const withdrawResp = await bot.exec("storage", { action: 'withdraw', target: 'faction', item_id: 'credits', quantity: needed });
    if (withdrawResp.error) {
      ctx.log("rescue", `💰 Cannot withdraw ${needed}cr for self: ${withdrawResp.error.message}`);
      return toppedOffCount;
    }

    ctx.log("rescue", `💰 Withdrew ${needed}cr from faction treasury for self (now at ${bot.credits + needed}cr)`);
    recentlyToppedOff.set(bot.username, Date.now() + TOP_OFF_COOLDOWN_MS);
    toppedOffCount++;
    return toppedOffCount;
  }

  // Self shows 0 credits — send a 1cr probe from faction storage. Self can
  // access the treasury directly, so a 1cr withdrawal is confirmed immediately
  // via syncCargoFromResponse (updates bot.credits from the storage response).
  // If bot.credits is now > 0, self was truly at 0 and is active — top off to
  // the full target. If still 0, keep probing each cycle (negligible
  // over-topping risk with just 1cr).
  ctx.log("rescue", `💰 Self shows 0 credits, sending 1cr probe from faction...`);

  if (!shouldContinueCreditTopOff()) {
    return toppedOffCount;
  }

  const probeWithdrawResp = await bot.exec("storage", { action: 'withdraw', target: 'faction', item_id: 'credits', quantity: 1 });
  if (probeWithdrawResp.error) {
    ctx.log("rescue", `💰 Cannot withdraw 1cr probe for self: ${probeWithdrawResp.error.message}`);
    return toppedOffCount;
  }

  // syncCargoFromResponse already updated bot.credits via the storage response
  if (bot.credits > 0) {
    // Self confirmed active after 1cr probe — top off to full target
    const needed = targetAmount - bot.credits;
    ctx.log("rescue", `💰 Self confirmed active with ${bot.credits}cr after probe, needs ${needed}cr more to reach ${targetAmount}cr`);

    if (!shouldContinueCreditTopOff()) {
      await bot.exec("storage", { action: 'deposit', target: 'faction', item_id: 'credits', quantity: 1 });
      return toppedOffCount;
    }

    const withdrawResp = await bot.exec("storage", { action: 'withdraw', target: 'faction', item_id: 'credits', quantity: needed });
    if (withdrawResp.error) {
      ctx.log("rescue", `💰 Cannot withdraw ${needed}cr for self: ${withdrawResp.error.message}`);
      return toppedOffCount;
    }

    ctx.log("rescue", `💰 Withdrew ${1 + needed}cr total from faction treasury for self (now at ${targetAmount}cr)`);
    recentlyToppedOff.set(bot.username, Date.now() + TOP_OFF_COOLDOWN_MS);
    toppedOffCount++;
    return toppedOffCount;
  } else {
    // Self still shows 0 after withdraw — unusual for self, will retry next cycle
    ctx.log("rescue", `💰 Self still shows 0cr after 1cr probe — will retry next cycle`);
    return toppedOffCount;
  }
}

// ── Background credit top-off state ──────────────────────────────────────────
let creditTopOffIntervalId: NodeJS.Timeout | null = null;
let creditTopOffRoutineActive = false;
let creditTopOffLoopRunning = false;
const TOP_OFF_COOLDOWN_MS = 90_000;
const recentlyToppedOff = new Map<string, number>();
const ownBotRescueCooldown = new Map<string, number>();
// How long a freshly-rescued bot is skipped by the fleet scan after a successful
// rescue. This is essential for cross-client rescue: the remote client only
// pushes its updated (refueled) status every `pollIntervalSec` (often 120s),
// so for a while after we deliver fuel the master's fleet snapshot still shows
// the target at low fuel. Without this cooldown the next scan would immediately
// re-rescue the same bot we just filled up. Covers remote AND local targets.
const rescueCompletionCooldownMs = 10 * 60 * 1000;
const rescueCompletionCooldown = new Map<string, number>(); // botUsername -> cooldown expiry timestamp (ms)

/**
 * Check if credit top-off background loop should continue running.
 * Returns false if the routine was stopped.
 */
function shouldContinueCreditTopOff(): boolean {
  return creditTopOffRoutineActive;
}

/**
 * Background credit top-off loop — runs independently every 30 seconds,
 * only when docked at the home system. Non-blocking to the main rescue loop.
 */
function startCreditTopOffBackground(ctx: RoutineContext, targetAmount: number): void {
  if (targetAmount <= 0) {
    ctx.log("rescue", "💰 Credit top-off disabled (amount is 0)");
    return;
  }

  // Prevent multiple intervals from being created
  if (creditTopOffIntervalId !== null) {
    ctx.log("rescue", "💰 Credit top-off background loop already running, skipping duplicate start");
    return;
  }

   creditTopOffRoutineActive = true;
  const intervalMs = 30 * 1000; // 30 seconds
  ctx.log("rescue", `💰 Credit top-off background loop started (target: ${targetAmount}cr, interval: ${intervalMs / 1000}s)`);

   const loop = async () => {
      // Re-entrancy guard...
      if (creditTopOffLoopRunning) {
        return;
      }
      creditTopOffLoopRunning = true;
      try {
        const { bot } = ctx;

        ctx.log("rescue", `💰 Credit top-off loop tick - checking primary status for ${bot.username}`);

        // Re-elect / verify this bot is still the credit top-off primary. If
        // another bot took over (or settings changed), stop this loop to avoid
        // duplicate top-offs.
        await refreshCreditTopOffPrimary(ctx);
        if (!isCreditTopOffEnabledFor(bot.username)) {
          ctx.log("rescue", `💰 This bot is no longer the credit top-off primary — stopping loop`);
          stopCreditTopOffBackground();
          return;
        }

       // Stop if routine is no longer active
      if (!creditTopOffRoutineActive) {
        ctx.log("rescue", "💰 Stopping credit top-off background loop — routine is no longer active");
        stopCreditTopOffBackground();
        return;
      }

      // Refresh bot status to get current docked state, system, AND credits
      await bot.refreshStatus();

      // Check again after async operation - routine may have been stopped
      if (!creditTopOffRoutineActive) {
        return;
      }

      ctx.log("rescue", `💰 Background credit check - docked: ${bot.docked}, system: ${bot.system}, credits: ${bot.credits}`);

      // Only run when docked
      if (!bot.docked) {
        ctx.log("rescue", `💰 Skipping credit top-off — not docked (docked: ${bot.docked})`);
        return;
      }

      // Check if we're at the credit top-off home system (or home system if configured)
      const settings = getRescueSettings();
      const { homeSystem: creditHomeSystem } = getHomeBaseForRescueType('creditTopOff', bot.system);
      const expectedSystem = creditHomeSystem || "sol_central";

      if (normalizeSystemName(bot.system) !== normalizeSystemName(expectedSystem)) {
        ctx.log("rescue", `💰 Skipping credit top-off — not at ${expectedSystem} (current: ${bot.system})`);
        return;
      }

      ctx.log("rescue", `💰 At ${expectedSystem}, checking fleet credits...`);

      // Check again before the expensive topOffAllBots operation
      if (!creditTopOffRoutineActive) {
        return;
      }

      const minThreshold = settings.creditTopOffMinThreshold;
      const toppedOffCount = await topOffAllBots(ctx, targetAmount, minThreshold);

      // Check again after async operation
      if (!creditTopOffRoutineActive) {
        return;
      }

      if (toppedOffCount > 0) {
        ctx.log("rescue", `💰 Successfully topped off ${toppedOffCount} bot(s) — will check again in ${intervalMs / 1000}s`);
      } else {
        ctx.log("rescue", `💰 No bots need topping off this cycle`);
      }
    } catch (err) {
      if (creditTopOffRoutineActive) {
        ctx.log("rescue", `💰 Credit top-off background loop error: ${err}`);
      }
    } finally {
      // Always release the re-entrancy guard, even on error
      creditTopOffLoopRunning = false;
    }
  };

  // Run immediately on start, then every 30 seconds
  loop();
  creditTopOffIntervalId = setInterval(loop, intervalMs);
}

/**
 * Stop the background credit top-off loop.
 * Sets the active flag BEFORE clearing interval to prevent new iterations.
 */
function stopCreditTopOffBackground(): void {
  creditTopOffRoutineActive = false; // Set flag FIRST to prevent new loop iterations
  creditTopOffLoopRunning = false; // Release re-entrancy guard so interval can fire again
  if (creditTopOffIntervalId !== null) {
    clearInterval(creditTopOffIntervalId);
    creditTopOffIntervalId = null;
  }
  console.log("[rescue] 💰 Credit top-off background loop stopped");
}

// ── Queue cleanup helper ────────────────────────────────────────────────────

/**
 * Clean up the rescue queue entry for a target username.
 *
 * When `markCompleted` is true the entry is moved from `pending` to the
 * completed-history list — used when the target no longer needs rescue
 * (self-refueled, recovered, already rescued by another bot, etc.).
 *
 * When `markCompleted` is false only the bot's claim is released — used when
 * the rescue failed for a transient reason (pirates, couldn't reach, etc.)
 * and the target may still need help on a future retry.
 */
function cleanupQueuedRescue(
  ctx: RoutineContext,
  targetUsername: string,
  botUsername: string,
  markCompleted: boolean,
  reason: string,
): void {
  const queue = getRescueQueue();
  const queuedRescue = queue.pending.find(
    r => r.targetUsername === targetUsername && !r.completed,
  );
  if (!queuedRescue) {
    return;
  }

  if (markCompleted) {
    markRescueCompleted(queuedRescue.id);
    ctx.log("rescue", `📋 Marked ${targetUsername} as completed in rescue queue (${reason})`);
  } else {
    releaseRescueClaim(queuedRescue.id, botUsername);
    ctx.log("rescue", `📋 Released claim on ${targetUsername} in rescue queue (${reason})`);
  }
}

// ── FuelTransfer routine (using refuel command) ─────────────────

/**
 * FuelTransfer routine — uses a dedicated fuel transfer ship to directly
 * refuel stranded ships in the field using the 'refuel' command.
 *
 * 1. Scan fleet status for bots with dangerously low fuel
 * 2. Navigate to stranded bot's system
 * 3. Travel to stranded bot's POI
 * 4. Issue 'refuel target=player_id' command to transfer fuel
 * 5. Return to idle scanning
 */
  export const fuelTransferRoutine: Routine = async function* (ctx: RoutineContext) {
    const { bot } = ctx;

    await bot.refreshLocation();
    const settings = getRescueSettings();
    const { homeSystem, homeStation } = getHomeBaseForRescueType('creditTopOff', bot.system);

     await enableRescueCloak(ctx, settings);

     // Elect a single credit top-off primary across all connected clients before
     // deciding whether this bot should run the credit top-off loop.
     await refreshCreditTopOffPrimary(ctx);

     ctx.log("system", "FuelTransfer bot online — ready to refuel stranded ships...");

    // Check if this bot should ONLY do credit top-off (no rescue operations)
    if (shouldOnlyCreditTopOff(bot.username)) {
      ctx.log("rescue", "💰 CREDIT TOP-OFF ONLY MODE: Fleet and MAYDAY bots are not assigned to this bot");
      ctx.log("rescue", "💰 Will ONLY perform credit top-off operations, skipping all rescue missions");
      
      // Start the credit top-off background loop and idle
      startCreditTopOffBackground(ctx, settings.creditTopOffAmount);
      
      try {
        while (bot.state === "running") {
          await ctx.sleep(30000);
        }
      } finally {
        stopCreditTopOffBackground();
      }
      return;
    }

  if (homeSystem) {
    ctx.log("system", `Home base configured: ${homeSystem}`);
  } else {
    ctx.log("warn", "No home base configured — will use starting system as home");
  }

  // Clear MAYDAY queue on startup (ignore old messages from chat history backlog)
  clearMaydayQueue();
  ctx.log("rescue", `🗑️ Cleared MAYDAY queue - ignoring old chat history`);

  // Check for Refueling Pump module at startup
  const hasPump = await hasRefuelingPump(ctx);
  if (!hasPump) {
    ctx.log("error", "Refueling Pump module not installed! This routine requires the refueling_pump module.");
    ctx.log("info", "Switching to fuel cell delivery fallback mode...");
  }

  // Track idle time when away from home (for auto-return feature)
  let idleStartTime = 0; // Timestamp when we started being idle
  const IDLE_RETURN_THRESHOLD_MS = 30000; // Return home after 30 seconds of idle time when away from home
  let isReturningIdle = false; // Track if we're returning home due to idle

  // Log if starting away from home
  const startedAwayFromHome = homeSystem && normalizeSystemName(bot.system) !== normalizeSystemName(homeSystem);
  if (startedAwayFromHome) {
    ctx.log("rescue", `⚠️ Bot started away from home (${bot.system} vs ${homeSystem}) — will return home after ${IDLE_RETURN_THRESHOLD_MS / 1000}s of idle time`);
  } else if (homeSystem) {
    ctx.log("rescue", `✓ Bot started at home base (${homeSystem})`);
  }

  // ── Mark all our bots in the blackbook to prevent them from being blacklisted ──
  // Get fleet status and mark all bots with our username pattern as "own bots"
  const fleet = ctx.getFleetStatus?.() || [];
  const ourBotNames = fleet.map(b => b.username).filter(name => name !== bot.username);
  for (const botName of ourBotNames) {
    markAsOwnBot(botName);
    ctx.log("rescue", `🤝 Marked ${botName} as our bot (will not blacklist)`);
  }
  ctx.log("rescue", `✓ Marked ${ourBotNames.length} bots as our own (excluded from ghost tracking)`);

  // ── Start background credit top-off loop (non-blocking) ──
  // Only the primary credit top-off bot should run this background loop
   if (isCreditTopOffEnabledFor(bot.username)) {
    startCreditTopOffBackground(ctx, settings.creditTopOffAmount);
  } else {
    ctx.log("rescue", `💰 Credit top-off ${settings.creditTopOffEnabled ? `not assigned to this bot (waiting for ${settings.creditTopOffBot || 'primary bot'})` : 'DISABLED in settings'} - not running credit distribution`);
  }

  // ── Register Bot Chat handler for rescue cooperation ──
  // This enables coordination with other rescue bots via Bot Chat Channel
   const botChatHandler = (message: BotChatMessage) => {
     if (message.sender === bot.username) return; // Ignore own messages

     const result = processBotChatClaim(message);
     if (result.isClaim && result.claim) {
       ctx.log("coop", `📥 Received cross-client claim from ${result.claim.botName}: ${result.claim.player} at ${result.claim.system} (${result.claim.jumps} jumps)`);
     }
   };

  // Always register cooperation handler - Bot Chat Channel handles coordination automatically
  registerCooperationHandler(bot.username, botChatHandler);
  ctx.log("coop", `🤝 Registered Bot Chat handler for rescue cooperation`);

  try {
  while (bot.state === "running") {
    // ── Death recovery ──
    const alive = await detectAndRecoverFromDeath(ctx);
    if (!alive) { await ctx.sleep(30000); continue; }

    // ── Battle check ──
    if (await checkAndFleeFromBattle(ctx, "rescue")) {
      await ctx.sleep(5000);
      continue;
    }

    // ── Battle state tracking (per-cycle initialization) ──
    const battleState: BattleState = {
      inBattle: false,
      battleId: null,
      battleStartTick: null,
      lastHitTick: null,
      isFleeing: false,
    };

    // ── Clean up expired rescue announcements ──
    cleanupExpiredAnnouncements();

    // ── Clean up expired MAYDAY pirate lockouts ──
    cleanupExpiredPirateLockouts();

    // ── Elect the cross-client MAYDAY primary (cached per TTL) ──
    // Resolves a single mayday-primary across every connected client so the
    // other rescue bots only step in on a surge (2+ pending MAYDAYs).
    await refreshMaydayPrimary(ctx);

    // ── Monitor faction chat for rescue announcements from other bots ──
    // This helps coordinate with other rescue bots to avoid duplicate responses
    try {
      const chatResp = await bot.exec("get_chat_history", { channel: "faction", limit: 20 });
      if (!chatResp.error && chatResp.result) {
        const r = chatResp.result as Record<string, unknown>;
        const msgs = (
          Array.isArray(chatResp.result) ? chatResp.result :
          Array.isArray(r.messages) ? r.messages :
          Array.isArray(r.history) ? r.history :
          []
        ) as Array<Record<string, unknown>>;

        for (const msg of msgs) {
          const content = (msg.content as string) || (msg.message as string) || "";
          const sender = (msg.sender as string) || (msg.username as string) || "";
          const ts = (msg.timestamp as number) || (msg.created_at as number) || Date.now();

          // Skip messages from self
          if (sender === bot.username) continue;

          const announcement = parseRescueAnnouncement(content, sender, ts * 1000);
          if (announcement) {
            recordRescueAnnouncement(announcement);
            ctx.log("rescue", `📡 Detected rescue announcement from ${sender}: ${announcement.targetName} at ${announcement.targetSystem}`);
          }
        }
      }
    } catch (e) {
      // Ignore errors - faction chat monitoring is optional
    }

    // ── RESCUE COOPERATION: Monitor private messages from partner bot ──
    // This enables coordination between our two rescue bots
    // Note: We can't poll private chat history (requires target_id), so we rely on real-time messages
    const coopSettings = getCooperationSettings();
    if (isCooperationEnabled() && coopSettings.enabled) {
      ctx.log("coop_debug", `Cooperation monitoring enabled (partner: ${coopSettings.partnerBotName})`);
    }

    // ── Check for MANUAL RESCUE requests (HIGHEST PRIORITY) ──
    const manualRescue = getNextManualRescue();
    let manualRescueTarget: RescueTarget | null = null;
    if (manualRescue) {
      ctx.log("rescue", `🎯 MANUAL RESCUE REQUEST: ${manualRescue.targetPlayer} at ${manualRescue.targetSystem}/${manualRescue.targetPOI}`);
      manualRescueTarget = {
        username: manualRescue.targetPlayer,
        system: manualRescue.targetSystem,
        poi: manualRescue.targetPOI,
        fuelPct: 0, // Unknown fuel level for manual rescue
        docked: false,
      };
      markManualRescueHandled(manualRescue);
      ctx.log("rescue", `✓ Manual rescue request accepted - will rescue ${manualRescue.targetPlayer}`);
      // Reset idle timer since we have a mission
      idleStartTime = 0;
      isReturningIdle = false;
    }

    // ── Rescue session recovery ──
    const activeSession = getActiveRescueSession(bot.username);
    let recoveredSession: RescueSession | null = null;
    if (activeSession && !manualRescueTarget) {
      ctx.log("rescue", `Found incomplete rescue session: ${activeSession.targetUsername} at ${activeSession.targetSystem}/${activeSession.targetPoi} (${activeSession.state})`);
      // Cross-client fleet: a target owned by another connected client is not in
      // the local list, and treating that as "gone" would drop a live session.
      const fleet = await getTrackingFleet(ctx);
      const targetStillStranded = fleet.find(b => b.username === activeSession.targetUsername);

      if (targetStillStranded) {
        const recoverySettings = getRescueSettings();
        const recoveryThresholdPct = activeSession.isMayday ? recoverySettings.maydayFuelThreshold : recoverySettings.fuelThreshold;
        const fuelPct = targetStillStranded.maxFuel > 0 ? Math.round((targetStillStranded.fuel / targetStillStranded.maxFuel) * 100) : 100;
        if (!isNoLongerStranded(fuelPct, recoveryThresholdPct)) {
          recoveredSession = activeSession;
          ctx.log("rescue", `Resuming rescue mission for ${activeSession.targetUsername} (state: ${activeSession.state})`);
          // Reset idle timer since we have a mission
          idleStartTime = 0;
          isReturningIdle = false;
        } else {
          ctx.log("rescue", `${activeSession.targetUsername} has been refueled (${fuelPct}%) - clearing session`);
          await failRescueSession(bot.username, "Target no longer needs rescue");
        }
      } else {
        ctx.log("rescue", `Target ${activeSession.targetUsername} not in fleet - clearing session`);
        await failRescueSession(bot.username, "Target not found in fleet");
      }
    }

    const settings = getRescueSettings();

    // ── Determine log category early (needed for skipToReturnHome case) ──
    let logCategory: string = "rescue";

    // ── Handle recovered session or manual rescue ──
    let target: RescueTarget | null = null;
    let isMaydayTarget = false;
    let isManualRescueTarget = false;
    let skipToReturnHome = false;

    if (manualRescueTarget) {
      // Manual rescue has highest priority
      target = manualRescueTarget;
      isManualRescueTarget = true;
      ctx.log("rescue", `🎯 PRIORITY: Manual rescue mission for ${target.username}`);
    } else if (recoveredSession) {
      target = {
        username: recoveredSession.targetUsername,
        system: recoveredSession.targetSystem,
        poi: recoveredSession.targetPoi,
        fuelPct: 0,
        docked: false,
      };
      isMaydayTarget = recoveredSession.isMayday;
      logCategory = isMaydayTarget ? "mayday" : "rescue";

      // Cross-client fleet so a remote target's live fuel/docked state seeds
      // the en-route checks instead of leaving fuelPct at 0%.
      const fleet = await getTrackingFleet(ctx);
      const targetBot = fleet.find(b => b.username === target!.username);
      if (targetBot) {
        target.fuelPct = targetBot.maxFuel > 0 ? Math.round((targetBot.fuel / targetBot.maxFuel) * 100) : 100;
        target.docked = targetBot.docked;
      }

      ctx.log("rescue", `Continuing rescue for ${target.username} at ${target.system}/${target.poi}`);

      if (recoveredSession.state === "navigating" || recoveredSession.state === "at_system") {
        ctx.log("rescue", `Session state '${recoveredSession.state}' - navigating to ${target.system}...`);
      } else if (recoveredSession.state === "traveling_to_poi" || recoveredSession.state === "at_poi") {
        ctx.log("rescue", `Session state '${recoveredSession.state}' - at system, proceeding to POI...`);
        bot.system = target.system;
      } else if (recoveredSession.state === "delivering_fuel") {
        ctx.log("rescue", `Session state '${recoveredSession.state}' - at POI, proceeding to fuel delivery...`);
        bot.system = target.system;
        bot.poi = target.poi;
       } else if (recoveredSession.state === "returning_home") {
         ctx.log("rescue", `Session state '${recoveredSession.state}' - continuing return to home (${homeSystem})...`);
         bot.system = target.system;
         bot.poi = target.poi;
skipToReturnHome = true;
       }
      }

      // Multi-bot refuel targets collected from fleet scan (declared outside the
      // if-block so the post-refuel loop below can see them regardless of whether
      // we were resuming a session or handling a manual rescue).
      const additionalTargets: RescueTarget[] = [];

      // ── Check fleet status (only if not resuming and no manual rescue) ──
      if (!recoveredSession && !manualRescueTarget) {
       yield "scan_fleet";
       const fleet = ctx.getFleetStatus?.() || [];
       if (fleet.length === 0) {
         ctx.log("info", "No fleet data available — waiting...");
         await ctx.sleep(settings.scanIntervalSec * 1000);
         continue;
       }

        // Check if we're the primary FLEET rescue bot. A non-primary bot only
        // helps when there are 2+ stranded fleet members (a surge the single
        // primary can't service alone) — never just because the primary is busy.
        const isFleetRescuePrimary = isPrimaryFleetRescueBot(bot.username);
        const fleetRescueEnabled = isFleetRescueEnabledSetting();
        const strandedBots = fleetRescueEnabled
          ? findStrandedBots(fleet, bot.username, settings.fuelThreshold)
          : [];
        if (!fleetRescueEnabled) {
          ctx.log("rescue", `📴 FLEET rescue DISABLED in settings - skipping fleet targets`);
        } else if (!isFleetRescuePrimary) {
          if (strandedBots.length >= 2) {
            ctx.log("rescue", `🤝 ${strandedBots.length} stranded fleet bots pending - covering overflow fleet rescues`);
          } else {
            ctx.log("rescue", `📡 Not primary fleet rescue bot - leaving fleet rescues for ${settings.fleetRescueBot || 'primary bot'}`);
          }
        }

        const targets = shouldHandleFleetRescue(bot.username, strandedBots.length) ? strandedBots : [];

        // Clean up stale queue entries (including entries with stale claims)
        cleanupStaleQueue();
        // Also release claims that have been held too long by a bot that
        // presumably crashed or got stuck mid-rescue — without this, orphaned
        // claims block re-claiming and the entries pile up in the queue.
        cleanupStaleClaims();

        // ── Check for MAYDAY requests if no fleet targets ──
        // A non-primary bot only handles MAYDAYs when there are 2+ pending (a
        // surge) — never just because the MAYDAY-primary is busy with one.
        const isMaydayRescuePrimary = isPrimaryMaydayRescueBot(bot.username);
        const maydayRescueEnabled = isMaydayRescueEnabledSetting();
        const pendingMaydays = getPendingMaydayCount();
        if (!maydayRescueEnabled) {
          ctx.log("mayday", `📴 MAYDAY rescue DISABLED in settings - skipping MAYDAYs`);
        } else if (!isMaydayRescuePrimary) {
          if (pendingMaydays >= 2) {
            ctx.log("mayday", `🤝 ${pendingMaydays} MAYDAYs pending - covering overflow MAYDAYs`);
          } else {
            ctx.log("mayday", `📡 Not primary MAYDAY rescue bot (elected primary: ${crossClientMaydayPrimary || settings.maydayRescueBot || 'primary bot'}) - leaving MAYDAYs for it`);
          }
        }

        let maydayTarget: RescueTarget | null = null;
        if (targets.length === 0) {
          const shouldProcessMayday = shouldHandleMaydayRescue(bot.username, pendingMaydays);

         if (!shouldProcessMayday) {
           const ignoredMayday = getNextMayday();
           if (ignoredMayday) {
              ctx.log("mayday", `📡 Not handling MAYDAY from ${ignoredMayday.sender} - leaving for elected primary ${crossClientMaydayPrimary || settings.maydayRescueBot || 'primary bot'}`);
             await ctx.sleep(5000);
             continue;
           }
           // No pending MAYDAY — fall through to idle/return-home check below
         }
        const mayday = getNextMayday();
        if (mayday) {
          ctx.log("mayday", `🚨 MAYDAY received: ${mayday.sender} at ${mayday.system}/${mayday.poi} (${mayday.fuelPct}% fuel)`);

          // ── DECLINED MAYDAY CHECK: Prevent spam for already-declined rescues ──
          if (isMaydayDeclined(mayday.sender, mayday.system, mayday.poi)) {
            ctx.log("mayday", `⚠️ Ignoring MAYDAY from ${mayday.sender} - previously declined (1-hour cooldown)`);
            markMaydayHandled(mayday);
            continue;
          }
          
          // ── IMMEDIATE DUPLICATE CHECK: Prevent rapid-fire spam ──
          if (isMaydayDuplicate(bot.username, mayday.sender, mayday.system, mayday.poi)) {
            ctx.log("mayday", `⚠️ Ignoring MAYDAY from ${mayday.sender} - duplicate detected (1-hour cooldown)`);
            markMaydayHandled(mayday);
            continue;
          }

          // Check if sender is a known player (from playerNames.json)
          const knownPlayer = isKnownPlayer(mayday.sender);

          if (!knownPlayer) {
            // Unknown sender - skip this MAYDAY (possible ambush)
            ctx.log("mayday", `⚠️ Ignoring MAYDAY from ${mayday.sender} - not a known player (possible ambush)`);
            markMaydayDeclined(mayday.sender, mayday.system, mayday.poi);
            markMaydayHandled(mayday);
            continue;
          }

          ctx.log("mayday", `✓ Sender ${mayday.sender} is a KNOWN player — responding to MAYDAY`);

          // ── MAYDAY FUEL CHECK: Verify sender's fuel is below threshold ──
          // Prevents wasting fuel on players who aren't actually in distress (potential ambushes)
          if (mayday.fuelPct > settings.maydayFuelThreshold) {
            ctx.log("mayday", `⚠️ Ignoring MAYDAY from ${mayday.sender} - fuel too high (${mayday.fuelPct}% > ${settings.maydayFuelThreshold}% threshold)`);
            markMaydayDeclined(mayday.sender, mayday.system, mayday.poi);
            markMaydayHandled(mayday);
            continue;
          }
          ctx.log("mayday", `✓ Fuel check passed: ${mayday.fuelPct}% <= ${settings.maydayFuelThreshold}% threshold`);

          // ── WORMHOLE POI CHECK: Decline MAYDAYs at wormhole entrances/exits ──
          // These require an anomaly detector to locate (hidden until surveyed) and
          // the rescue bot will not have discovered THIS particular wormhole, so travel
          // to the POI will fail. Decline early and inform the player we can't reach them.
          if (mayday.poi && isWormholeEntranceOrExit(mayday.poi, mayday.system)) {
            ctx.log("mayday", `⚠️ Declining MAYDAY from ${mayday.sender} - target at wormhole POI "${mayday.poi}" (requires anomaly detector; unreachable by this rescue bot)`);
            if (!settings.disablePrivateMessages) {
              const aiChatService = (globalThis as any).aiChatService;
              if (aiChatService && typeof aiChatService.sendPrivateMessage === "function") {
                try {
                  await aiChatService.sendPrivateMessage(ctx.bot, mayday.sender, {
                    situation: `YOU ARE DECLINING THIS MAYDAY RESCUE REQUEST. You will NOT be responding to their distress call.

REASON FOR DECLINE: Their location (${mayday.system}/${mayday.poi}) is at a wormhole entrance or exit. These POIs are hidden until surveyed with an anomaly detector and are only reliably accessible to ships that personally discovered them. This rescue bot has not surveyed that wormhole, so you physically cannot reach them.

WHAT TO SAY: Send a brief, polite message explaining that you cannot respond to their MAYDAY because their location is at a wormhole entrance or exit that requires a special detector to find, and you have not discovered it yourself. Tell them you're sorry but you cannot get to that location. Do NOT promise to come rescue them. Do NOT mention your own fuel level - their fuel level is what's critical, not yours.

IMPORTANT: This is a HARD DECLINE. You are NOT coming to rescue them. Make this clear in your message.`,
                    currentSystem: ctx.bot.system,
                    targetSystem: mayday.system,
                    phase: "declined",
                    jumps: undefined,
                    fuelRefueled: undefined,
                    playerFuelPct: undefined,
                  });
                  ctx.log("mayday", `📧 Sent MAYDAY decline message to ${mayday.sender} (wormhole POI)`);
                } catch (e) {
                  ctx.log("warn", `Failed to send MAYDAY decline message: ${e}`);
                }
              }
            } else {
              ctx.log("mayday", `🔇 Private message disabled - skipping decline message to ${mayday.sender} (wormhole POI)`);
            }
            markMaydayDeclined(mayday.sender, mayday.system, mayday.poi);
            markMaydayHandled(mayday);
            continue;
          }

          // ── RESCUE BLACKBOOK: Check if we should rescue this player ──
          const ghostThresholdOverride = normalizeSystemName(mayday.system) === normalizeSystemName(bot.system) ? Infinity : settings.ghostThreshold;
          const rescueDecision = shouldRescuePlayer(mayday.sender, ghostThresholdOverride);
          if (!rescueDecision.shouldRescue) {
            ctx.log("mayday", `⚠️ Ignoring MAYDAY from ${mayday.sender} - ${rescueDecision.reason}`);
            markMaydayDeclined(mayday.sender, mayday.system, mayday.poi);
            markMaydayHandled(mayday);
            continue;
          }
          ctx.log("mayday", `✓ BlackBook check passed: ${rescueDecision.reason}`);

          // ── PIRATE BASE PROXIMITY CHECK: Decline MAYDAYs too close to pirate bases ──
          // This prevents the bot from getting stuck in loops trying to rescue players
          // in systems that are blacklisted due to pirate base proximity
          const pirateProximityThreshold = settings.maydayPirateProximityThreshold;
          if (pirateProximityThreshold > 0 && mayday.system) {
            // First check if this player is already locked out
            if (isMaydayPirateLocked(mayday.sender)) {
              ctx.log("mayday", `🔒 Ignoring MAYDAY from ${mayday.sender} - currently locked out (pirate base proximity)`);
              markMaydayDeclined(mayday.sender, mayday.system, mayday.poi);
              markMaydayHandled(mayday);
              continue;
            }

            // Check proximity to pirate bases
            const pirateProximity = await checkPirateBaseProximity(ctx, mayday.system, pirateProximityThreshold);
            if (pirateProximity) {
              ctx.log("mayday", `⚠️ Declining MAYDAY from ${mayday.sender} - too close to pirate base ${pirateProximity.pirateSystem} (${pirateProximity.jumps} jumps away)`);

              // Add lockout to prevent repeated MAYDAY processing
              const lockoutMinutes = settings.maydayPirateLockoutMinutes;
              addMaydayPirateLockout(mayday.sender, lockoutMinutes);
              markMaydayDeclined(mayday.sender, mayday.system, mayday.poi);

              // Send decline message to the player via private message
              if (!settings.disablePrivateMessages) {
                const aiChatService = (globalThis as any).aiChatService;
                if (aiChatService && typeof aiChatService.sendPrivateMessage === "function") {
                  try {
                    await aiChatService.sendPrivateMessage(ctx.bot, mayday.sender, {
                      situation: `YOU ARE DECLINING THIS MAYDAY RESCUE REQUEST. You will NOT be responding to their distress call.

REASON FOR DECLINE: Their location (${mayday.system}/${mayday.poi}) is too close to a pirate base (${pirateProximity.pirateSystem}, only ${pirateProximity.jumps} jumps away). Your ships cannot safely navigate through blacklisted pirate systems due to safety restrictions.

WHAT TO SAY: Send a brief, polite message explaining that you cannot respond to their MAYDAY because their location is in a restricted zone near pirate territory. Tell them you're sorry but you physically cannot reach them. Do NOT promise to come rescue them. Do NOT mention your own fuel level - their fuel level is what's critical, not yours.

IMPORTANT: This is a HARD DECLINE. You are NOT coming to rescue them. Make this clear in your message.`,
                      currentSystem: ctx.bot.system,
                      targetSystem: mayday.system,
                      phase: "declined",
                      // NOTE: pirateProximity.jumps is the pirate base's distance from the
                      // pilot, not ours from the pilot - never feed it in as travel distance.
                      jumps: undefined,
                      fuelRefueled: undefined,
                      playerFuelPct: undefined,
                    });
                    ctx.log("mayday", `📧 Sent MAYDAY decline message to ${mayday.sender}`);
                  } catch (e) {
                    ctx.log("warn", `Failed to send MAYDAY decline message: ${e}`);
                  }
                }
              } else {
                ctx.log("mayday", `🔇 Private message disabled - skipping decline message to ${mayday.sender} (pirate proximity)`);
              }

              markMaydayHandled(mayday);
              continue;
            }
          }

          // Record rescue request for blackbook tracking
          recordRescueRequest(mayday.sender);

          // ── RESCUE COORDINATION: Check if another bot is already handling this ──
          const handledBy = isRescueHandled(mayday.sender, mayday.system, mayday.poi, bot.username);
          if (handledBy) {
            ctx.log("rescue", `🤝 MAYDAY already being handled by ${handledBy.rescuerUsername} - skipping to avoid duplicate rescue`);
            markMaydayHandled(mayday);
            continue;
          }

          // ── RESCUE COOPERATION: Check with partner bot if enabled ──
          let partnerClaim = isRescueClaimedByPartner(mayday.sender, mayday.system, mayday.poi, bot.username);
          
          if (isCooperationEnabled()) {
            ctx.log("coop", `🤝 Bot Chat Channel cooperation active`);
            ctx.log("coop", `🤝 MAYDAY: ${mayday.sender} at ${mayday.system}/${mayday.poi}`);
            
            if (partnerClaim) {
              // Partner has claimed this rescue - will compare distances after calculating jumps
              ctx.log("coop", `🤝 ✓ PARTNER CLAIM FOUND: ${partnerClaim.botName} claimed ${partnerClaim.player} at ${partnerClaim.system} (${partnerClaim.jumps} jumps, ts: ${partnerClaim.timestamp})`);
            } else {
              ctx.log("coop", `🤝 ✗ No partner claim found yet - will proceed and send claim (partner may respond with their claim)`);
            }
          }

// ── BLACKLIST & ROUTE CHECK: Verify target is reachable before accepting ─-
          const { getEffectiveSystemBlacklist } = await import("../web/server.js");
          const { mapStore } = await import("../mapstore.js");
          const runtimeBlacklist = getEffectiveSystemBlacklist(bot);
          const bypassMaydayBlacklist = settings.dontRejectMaydaysInBlacklistSystems && settings.enableCloak && bot.isCloaked;
          const blacklist = (settings.ignoreBlacklist || bypassMaydayBlacklist) ? [] : runtimeBlacklist;
          const normalizeSysName = (name: string) => name.toLowerCase().replace(/_/g, ' ').trim();
          
          const isBlacklisted = blacklist.some(b => normalizeSysName(b) === normalizeSysName(mayday.system));
          if (isBlacklisted) {
            ctx.log("mayday", `⚠️ Declining MAYDAY from ${mayday.sender} - target system ${mayday.system} is BLACKLISTED`);
            const lockoutMinutes = settings.maydayPirateLockoutMinutes;
            addMaydayPirateLockout(mayday.sender, lockoutMinutes);
            markMaydayDeclined(mayday.sender, mayday.system, mayday.poi);
            if (!settings.disablePrivateMessages) {
              const aiChatService = (globalThis as any).aiChatService;
              if (aiChatService && typeof aiChatService.sendPrivateMessage === "function") {
                try {
                  await aiChatService.sendPrivateMessage(ctx.bot, mayday.sender, {
                    situation: `YOU ARE DECLINING THIS MAYDAY RESCUE REQUEST. You will NOT be responding to their distress call.

REASON FOR DECLINE: Their location (${mayday.system}) is in a blacklisted system that your ships cannot navigate to. This is a hard restriction - you physically cannot reach them.

WHAT TO SAY: Send a brief, polite message explaining that you cannot respond to their MAYDAY because their location is in a system you cannot access. Apologize and tell them they'll need to find alternative help. Do NOT promise to come rescue them. Do NOT mention fuel levels at all.

IMPORTANT: This is a HARD DECLINE. You are NOT coming to rescue them. Make this clear in your message.`,
                      currentSystem: ctx.bot.system, targetSystem: mayday.system, phase: "declined", jumps: undefined,
                    fuelRefueled: undefined, playerFuelPct: undefined,
                  });
                } catch (e) { ctx.log("warn", `Failed to send decline message: ${e}`); }
              }
            } else {
              ctx.log("mayday", `🔇 Private message disabled - skipping decline message to ${mayday.sender} (blacklisted system)`);
            }
            markMaydayHandled(mayday);
            continue;
          }
          
          let viableRoute = false;
          try {
            const mappedRoute = mapStore.findRoute(bot.system, mayday.system, blacklist);
            if (mappedRoute && mappedRoute.length >= 1) {
              viableRoute = true;
            } else {
              const routeResp = await bot.exec("find_route", { target_system: mayday.system });
              if (!routeResp.error && routeResp.result) {
                const routeData = routeResp.result as Record<string, unknown>;
                const serverRoute = routeData.route as Array<{ system_id: string; name: string }> | undefined;
                if (routeData.found && serverRoute && serverRoute.length >= 1) {
                  // Validate against the EFFECTIVE blacklist, never the raw settings list.
                  // With ignoreBlacklist (or the cloaked-MAYDAY bypass) every system is fair
                  // game, so `blacklist` is empty and no server route may be vetoed. Checking
                  // runtimeBlacklist here declined perfectly reachable MAYDAYs whenever the
                  // shortest server path happened to clip a blacklisted system — e.g. every
                  // short route to Cargo Lanes runs through fuyue/ross_248/kruger_60.
                  const blacklistedOnRoute = serverRoute.find(r =>
                    blacklist.some(b => normalizeSysName(b) === normalizeSysName(r.system_id))
                  );
                  if (blacklistedOnRoute) {
                    ctx.log("mayday", `Server route to ${mayday.system} crosses blacklisted "${blacklistedOnRoute.system_id}" — not viable`);
                  } else {
                    viableRoute = true;
                  }
                }
              }
            }
          } catch (e) { ctx.log("warn", `Error checking route: ${e}`); }
          
          if (!viableRoute) {
            ctx.log("mayday", `⚠️ Declining MAYDAY from ${mayday.sender} - NO VIABLE ROUTE to ${mayday.system}`);
            const lockoutMinutes = settings.maydayPirateLockoutMinutes;
            addMaydayPirateLockout(mayday.sender, lockoutMinutes);
            markMaydayDeclined(mayday.sender, mayday.system, mayday.poi);
            if (!settings.disablePrivateMessages) {
              const aiChatService = (globalThis as any).aiChatService;
              if (aiChatService && typeof aiChatService.sendPrivateMessage === "function") {
                try {
                  await aiChatService.sendPrivateMessage(ctx.bot, mayday.sender, {
                    situation: `YOU ARE DECLINING THIS MAYDAY RESCUE REQUEST. You will NOT be responding to their distress call.

REASON FOR DECLINE: There is no safe route to their location (${mayday.system}). All possible paths are blocked or too dangerous for your ships to navigate.

WHAT TO SAY: Send a brief, polite message explaining that you cannot respond to their MAYDAY because there's no safe way to reach their location. Apologize and suggest they'll need to find help from someone closer or in a different system. Do NOT promise to come rescue them. Do NOT mention fuel levels at all.

IMPORTANT: This is a HARD DECLINE. You are NOT coming to rescue them. Make this clear in your message.`,
                      currentSystem: ctx.bot.system, targetSystem: mayday.system, phase: "declined", jumps: undefined,
                    fuelRefueled: undefined, playerFuelPct: undefined,
                  });
                } catch (e) { ctx.log("warn", `Failed to send decline message: ${e}`); }
              }
            } else {
              ctx.log("mayday", `🔇 Private message disabled - skipping decline message to ${mayday.sender} (no viable route)`);
            }
            markMaydayHandled(mayday);
            continue;
          }

          // Check jump range
          let jumpsAway = 0;
          if (mayday.system && mayday.system !== bot.system && settings.maydayMaxJumps > 0) {
            try {
              const routeResp = await bot.exec("find_route", { target_system: mayday.system });
              if (!routeResp.error && routeResp.result) {
                const route = routeResp.result as Record<string, unknown>;
                jumpsAway = (route.total_jumps as number) || 0;

                if (jumpsAway > settings.maydayMaxJumps) {
                  ctx.log("mayday", `⚠️ MAYDAY too far: ${jumpsAway} jumps (max: ${settings.maydayMaxJumps}) - ignoring`);
                  markMaydayHandled(mayday);
                  continue;
                }
              }
            } catch (e) {
              ctx.log("warn", `Could not calculate route to ${mayday.system}: ${e}`);
            }
          }

          maydayTarget = {
            username: mayday.sender,
            system: mayday.system,
            poi: mayday.poi,
            fuelPct: mayday.fuelPct,
            docked: false,
          };
          // ── CROSS-PROCESS MAYDAY CLAIM LOCK: only ONE bot may launch a given MAYDAY ──
          // Prevents the dedicated MAYDAY bot and a backup rescue bot from BOTH responding
          // to the same distress call. Whichever bot wins the atomic claim proceeds; the
          // other yields immediately so the two bots cooperate instead of both going out.
          if (!tryClaimMayday(mayday.sender, mayday.system, mayday.poi, bot.username)) {
            const holder = getMaydayLockHolder(mayday.sender, mayday.system, mayday.poi);
            ctx.log("mayday", `🤝 MAYDAY from ${mayday.sender} already claimed by ${holder || 'another bot'} — yielding to avoid both bots going out`);
            markMaydayHandled(mayday);
            continue;
          }
          markMaydayReceived(mayday.sender, mayday.system, mayday.poi);
          markMaydayHandled(mayday);
          ctx.log("mayday", `✓ MAYDAY validated (${jumpsAway} jumps) - launching rescue mission for ${mayday.sender}`);
          
          // ── CROSS-CLIENT MAYDAY CLAIM: coordinate with EVERY connected rescue
          // bot via the non-API bot chat channel (relayed through the master).
          // This is the cross-client mutex: a single MAYDAY must launch from
          // exactly one bot no matter how many clients are connected. The elected
          // primary (see refreshMaydayPrimary) normally handles MAYDAYs alone, so
          // this handshake mainly deconflicts the surge case (2+ pending). It
          // only yields when another bot is STRICTLY closer, so relay latency can
          // never make a bot false-yield and drop the distress call.
          if (crossClientMaydayActive) {
            const myClaim: RescueClaim = {
              type: "RESCUE_CLAIM",
              player: mayday.sender,
              system: mayday.system,
              poi: mayday.poi,
              timestamp: new Date().toISOString(),
              jumps: jumpsAway,
              botName: bot.username,
            };

            // Broadcast my claim to all connected clients, then wait briefly for
            // theirs to arrive via the master relay.
            ctx.log("coop", `📧 Broadcasting MAYDAY claim via Bot Chat Channel (${jumpsAway} jumps)...`);
            const sendResult = await broadcastRescueClaim(bot, myClaim);
            if (sendResult.ok) {
              ctx.log("coop", `📧 Broadcast MAYDAY claim: ${mayday.sender} at ${mayday.system} (${jumpsAway} jumps)`);
            } else {
              ctx.log("coop", `⚠️ Failed to broadcast MAYDAY claim: ${sendResult.error}`);
            }

            const cooperationDelay = 3000;
            ctx.log("coop", `⏱ Waiting ${cooperationDelay / 1000}s for cross-client claims...`);
            await ctx.sleep(cooperationDelay);

            const decision = decideMaydayHandler(myClaim);
            if (decision === "yield") {
              ctx.log("coop", `🤝 Yielding MAYDAY — another connected bot is strictly closer`);
              releaseMayday(mayday.sender, mayday.system, mayday.poi, bot.username);
              maydayTarget = null; // Cancel this rescue
              markMaydayHandled(mayday);
              continue;
            } else {
              ctx.log("coop", `🤝 Proceeding with MAYDAY (no strictly-closer bot claimed it)`);
            }
          }
        }
      }

      if (targets.length === 0 && !maydayTarget) {
        yield "idle";

        // Track idle time when away from home
        const isAwayFromHome = homeSystem && normalizeSystemName(bot.system) !== normalizeSystemName(homeSystem);
        if (isAwayFromHome && !isReturningIdle) {
          // Start idle timer on first idle cycle
          if (idleStartTime === 0) {
            idleStartTime = Date.now();
          }
          const elapsedMs = Date.now() - idleStartTime;

          if (elapsedMs >= IDLE_RETURN_THRESHOLD_MS) {
            ctx.log("rescue", `⏱️ Idle for ${Math.round(elapsedMs / 1000)}s — returning home...`);
            isReturningIdle = true;

            // Immediately execute return home
            ctx.log("rescue", `🏠 Returning home after idle timeout...`);
            yield "return_home";
            await ensureUndocked(ctx);
            const safetyOpts = { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: 30, skipBlacklist: settings.ignoreBlacklist };
            const arrived = await navigateToSystem(ctx, homeSystem, safetyOpts);
            if (!arrived) {
              ctx.log("error", `Failed to return to home system ${homeSystem}`);
            } else {
              // CRITICAL: Refresh status after navigation to ensure bot.system is updated
              await bot.refreshLocation();
              ctx.log("rescue", `✓ Arrived at home system ${homeSystem} (confirmed: ${bot.system})`);

              // Travel to the configured home station (or nearest station if none is
              // configured) and dock so the bot is safe and refueled.
              await travelToHomeStationOrDockAnywhere(ctx, settings, homeSystem, homeStation);
            }
            isReturningIdle = false;
            idleStartTime = 0;
            continue; // Restart loop after returning home
          } else {
            ctx.log("rescue", `⏱️ Idle for ${Math.round(elapsedMs / 1000)}s (away from home)`);
          }
        } else if (isAwayFromHome && idleStartTime === 0) {
          // FIX: When first starting away from home, immediately return home instead of waiting for idle timeout
          ctx.log("rescue", `🏠 Bot activated away from home (${bot.system} vs ${homeSystem}) — returning home immediately to refuel and enable credit top-offs...`);
          isReturningIdle = true;

          yield "return_home";
          await ensureUndocked(ctx);
          const safetyOpts = { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: 30, skipBlacklist: settings.ignoreBlacklist };
          const arrived = await navigateToSystem(ctx, homeSystem, safetyOpts);
          if (!arrived) {
            ctx.log("error", `Failed to return to home system ${homeSystem}`);
          } else {
              // CRITICAL: Refresh status after navigation to ensure bot.system is updated
              await bot.refreshLocation();
              ctx.log("rescue", `✓ Arrived at home system ${homeSystem} (confirmed: ${bot.system})`);

              // Travel to the configured home station (or nearest station if none is
              // configured) and dock so the bot is safe and refueled.
              await travelToHomeStationOrDockAnywhere(ctx, settings, homeSystem, homeStation);
            }
            isReturningIdle = false;
            idleStartTime = 0;
            continue; // Restart loop after returning home
        } else {
          // Reset idle timer if we're not away from home or already returning
          idleStartTime = 0;
        }

        await ctx.sleep(settings.scanIntervalSec * 1000);
        continue;
      }

       // Prune queue entries that the live fleet shows are already resolved.
       await pruneResolvedQueuedRescues(ctx);

       // Check rescue queue for pending rescues (only when no MAYDAY is pending,
       // so a MAYDAY is never starved by a stale queue entry).
       let selectedTarget: RescueTarget | null = null;
       let selectedFromQueue = false;

       const queueStats = getQueueStats();
       if (!maydayTarget && queueStats.pending > 0) {
        ctx.log("rescue", `📋 Rescue queue has ${queueStats.pending} pending rescues — selecting optimal target...`);

        // Optimize route based on current location
        const optimizedRoute = optimizeRescueRoute(bot.system);
        if (optimizedRoute.length > 0) {
          setCurrentRoute(optimizedRoute);
          ctx.log("rescue", `🗺️ Optimized route: ${optimizedRoute.join(" → ")}`);

          // Get the first system in the optimized route
          const firstSystem = optimizedRoute[0];
          const rescuesInSystem = getUnclaimedRescuesInSystem(firstSystem);

          if (rescuesInSystem.length > 0) {
            // Pick the most critical (lowest fuel) rescue in the closest system
            rescuesInSystem.sort((a, b) => a.fuelPct - b.fuelPct);
            const queuedRescue = rescuesInSystem[0];

            // Double-check live fleet data before committing to this rescue.
            const liveCheck = await queuedTargetResolvedInFleet(ctx, queuedRescue.targetUsername);
            if (liveCheck.resolved) {
              ctx.log("rescue", `📋 Skipping queued rescue for ${queuedRescue.targetUsername} — ${liveCheck.reason}`);
              markRescueCompleted(queuedRescue.id);
              continue; // skip claiming; will re-evaluate next iteration
            }

            // Try to claim this rescue
            if (claimRescue(queuedRescue.id, bot.username)) {
              ctx.log("rescue", `🎯 Claimed and selecting queued rescue: ${queuedRescue.targetUsername} at ${queuedRescue.system}/${queuedRescue.poi} (${queuedRescue.fuelPct}%)`);

              selectedTarget = {
                username: queuedRescue.targetUsername,
                system: queuedRescue.system,
                poi: queuedRescue.poi,
                fuelPct: queuedRescue.fuelPct,
                docked: queuedRescue.docked,
              };
              selectedFromQueue = true;
              incrementRescueAttempt(queuedRescue.id);
            } else {
              ctx.log("rescue", `⚠️ Could not claim queued rescue ${queuedRescue.targetUsername} - already claimed by another bot`);
            }
          }
        }
      }

      // If no queued target selected, fall back to MAYDAY or fresh scan
      if (!selectedTarget) {
        if (maydayTarget) {
          selectedTarget = maydayTarget;
          isMaydayTarget = true;
          logCategory = "mayday";
          ctx.log("mayday", `🚨 Selecting MAYDAY target: ${maydayTarget.username}`);
        } else if (targets.length > 0) {
          // Shuffle stranded bots and pick randomly so the rescue fleet spreads out
          // instead of every bot chasing the same most-critical target every cycle.
          // Also coordinate via claim broadcast: other rescue bots that see the
          // claim back out of their own duplicate pick, so the fleet disperses.
          const shuffled = [...targets].sort(() => Math.random() - 0.5);
          let pickedFleetTarget: RescueTarget | null = null;

          for (const candidate of shuffled) {
            // Calculate real distance before broadcasting so partner bots
            // receive an accurate jump count (not a hardcoded 0).
            const myJumps = await calculateJumpsToTarget(bot, candidate.system, settings.ignoreBlacklist);
            // Broadcast claim for candidate so other rescue bots back out
            const myClaim: RescueClaim = {
              type: "RESCUE_CLAIM",
              player: candidate.username,
              system: candidate.system,
              poi: candidate.poi,
              timestamp: new Date().toISOString(),
              jumps: myJumps,
              botName: bot.username,
            };

            const sendResult = await broadcastRescueClaim(bot, myClaim);
            if (sendResult.ok) {
              ctx.log("coop", `📧 Broadcast fleet claim: ${candidate.username} at ${candidate.system}`);
            }

            // Wait briefly for cross-bot claims to arrive (Bot Chat is relay-latent)
            const fleetWaitMs = 2000;
            ctx.log("coop", `⏱ Waiting ${fleetWaitMs / 1000}s for fleet claims...`);
            await ctx.sleep(fleetWaitMs);

            // Check if another bot already claimed this target
            const otherClaims = getOtherClaimsForMayday(
              candidate.username,
              candidate.system,
              candidate.poi,
              bot.username
            );

            if (otherClaims.length > 0) {
              const myDistance = myJumps;
              const othersCloser = otherClaims.some((c) => {
                if (c.jumps >= 0 && myDistance >= 0 && c.jumps < myDistance) return true;
                if (c.jumps < 0 && myDistance >= 0) return true;
                return false;
              });

              if (othersCloser) {
                ctx.log("coop", `🤝 Another bot is closer to ${candidate.username} (${otherClaims[0].jumps} jumps vs ours ${myDistance}) - trying next target`);
                continue;
              }

              // Same distance: deterministic alphabetical tiebreaker so both bots
              // make the same decision and never yield-loop each other
              const othersSameDist = otherClaims.filter((c) => c.jumps === myDistance);
              if (othersSameDist.length > 0) {
                const sortedOthers = [...othersSameDist].sort((a, b) => a.botName.localeCompare(b.botName));
                if (bot.username > sortedOthers[0].botName) {
                  ctx.log("coop", `🤝 Tie on distance to ${candidate.username} - yielding to ${sortedOthers[0].botName} alphabetically`);
                  continue;
                }
              }
            }

            pickedFleetTarget = candidate;
            ctx.log("rescue", `🎯 Fleet rescue selected randomly: ${pickedFleetTarget.username} at ${pickedFleetTarget.fuelPct}% fuel (${targets.length} candidates)`);
            break;
          }

          selectedTarget = pickedFleetTarget;
        }
      }

      target = selectedTarget;
      if (!selectedFromQueue && !isMaydayTarget) {
        logCategory = "rescue";
      }

      // ── Multi-bot refuel: if multiple stranded bots are in the same system,
      // refuel all of them in this trip instead of just one and going home.
      if (target && targets.length > 1) {
        const currentTarget = target;
        const sameSystemBots = targets.filter(t =>
          t.username !== currentTarget.username &&
          normalizeSystemName(t.system || "") === normalizeSystemName(currentTarget.system || "")
        );
        if (sameSystemBots.length > 0) {
          additionalTargets.push(...sameSystemBots);
          ctx.log("rescue", `🛢️ Multi-bot refuel detected: ${sameSystemBots.length + 1} stranded bots in ${currentTarget.system} — will refuel all before returning home`);
          for (const extra of sameSystemBots) {
            ctx.log("rescue", `   • ${extra.username} at ${extra.fuelPct}% fuel`);
          }
        }
      }
    }

    if (!target) {
      await ctx.sleep(5000);
      continue;
    }

    // ── Validate target has a valid system before proceeding ──
    if (!target.system || target.system.trim() === "") {
      ctx.log("rescue", `⚠️ Target ${target.username} has no valid system — refreshing status and skipping...`);
      ctx.log("rescue", `💡 This can happen with stale fleet data or hidden POIs`);
      await ctx.sleep(settings.scanIntervalSec * 1000);
      continue;
    }

    // ── Create rescue session if starting new mission ──
    if (!recoveredSession && target) {
      const session: RescueSession = {
        sessionId: `${bot.username}_${Date.now()}`,
        botUsername: bot.username,
        targetUsername: target.username,
        targetSystem: target.system,
        targetPoi: target.poi || "unknown",
        isMayday: isMaydayTarget,
        jumpsCompleted: 0,
        totalJumps: 0,
        startedAt: new Date().toISOString(),
        lastUpdatedAt: new Date().toISOString(),
        state: "navigating",
      };
      await startRescueSession(session);
      if (isMaydayTarget) {
        // Hand off exclusive ownership to the durable rescue session so the
        // per-MAYDAY lock file is freed for future distress calls.
        releaseMayday(target.username, target.system, target.poi, bot.username);
      }
      ctx.log("rescue", `Created rescue session for ${target.username}`);
    }

    // ── RESCUE COOPERATION: Send en-route notification to stranded player (IMMEDIATELY after verification) ──
    // Only notify if this is a MAYDAY or manual rescue (not fleet rescues)
    // Calculate jumps to target for the notification
    let initialJumpsToTarget = 0;
    if (isMaydayTarget || isManualRescueTarget) {
      try {
        const routeResp = await bot.exec("find_route", { target_system: target.system });
        if (!routeResp.error && routeResp.result) {
          const route = routeResp.result as Record<string, unknown>;
          initialJumpsToTarget = (route.total_jumps as number) || 0;
          ctx.log("rescue", `📍 Route to target: ${initialJumpsToTarget} jump${initialJumpsToTarget !== 1 ? 's' : ''}`);
        }
      } catch (e) {
        ctx.log("warn", `Could not calculate route to ${target.system}: ${e}`);
      }

      const aiChatService = (globalThis as any).aiChatService;
      if (!settings.disablePrivateMessages && aiChatService && typeof aiChatService.sendRescueEnRouteNotification === "function") {
        aiChatService.sendRescueEnRouteNotification(bot, target.username, initialJumpsToTarget).then((result: { ok: boolean; message?: string; error?: string }) => {
          if (!result.ok) {
            ctx.log("warn", `Failed to send en-route notification: ${result.error}`);
          }
        }).catch((err: Error) => {
          ctx.log("warn", `Error sending en-route notification: ${err.message}`);
        });
      } else if (settings.disablePrivateMessages) {
        ctx.log("rescue", `🔇 Private message disabled - skipping en-route notification to ${target.username}`);
      }
    }

    // ── Check for Refueling Pump before each mission ──
    const hasPumpNow = hasPump || await hasRefuelingPump(ctx);

    // ── Ensure we have enough fuel to share ──
    yield "self_check";
    await bot.refreshShip();
    logStatus(ctx);

    if (hasPumpNow) {
      // Calculate distance from home to determine fuel strategy
      let jumpsFromHome = 0;
      if (homeSystem && bot.system.toLowerCase() !== homeSystem.toLowerCase()) {
        try {
          const routeResp = await bot.exec("find_route", { target_system: homeSystem });
          if (!routeResp.error && routeResp.result) {
            const route = routeResp.result as Record<string, unknown>;
            jumpsFromHome = (route.total_jumps as number) || 0;
          }
        } catch (e) {
          ctx.log("warn", `Could not calculate route home: ${e}`);
        }
      }

      // Check current fuel level
      const fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
      
      // Only refuel if below threshold - don't waste time refueling when already well-fueled
      if (fuelPct < settings.refuelThreshold) {
        // If we're on a distant mission (>2 jumps from home), we may need to skip refueling
        const isOnDistantMission = jumpsFromHome > 2;
        
        if (isOnDistantMission) {
          ctx.log(logCategory, 
            `On distant mission (${jumpsFromHome} jumps from home) with ${fuelPct}% fuel — proceeding without refuel (below threshold but urgent)`);
        } else {
          // Need extra fuel beyond our own threshold to have enough to transfer
          const minFuelForTransfer = Math.round(bot.maxFuel * (settings.refuelThreshold / 100)) + 100;
          if (bot.fuel < minFuelForTransfer) {
            ctx.log(logCategory, 
              `Fuel at ${fuelPct}% (below threshold ${settings.refuelThreshold}%) — refueling before rescue...`);
            const fueled = await ensureFueled(ctx, settings.refuelThreshold);
            if (!fueled) {
              ctx.log("error", "Cannot refuel self — waiting before retry...");
              await ctx.sleep(settings.scanIntervalSec * 1000);
              continue;
            }
          } else {
            ctx.log(logCategory, 
              `Fuel at ${fuelPct}% — adequate for transfer, proceeding to target`);
          }
        }
      } else {
        ctx.log(logCategory, 
          `Fuel at ${fuelPct}% — above threshold (${settings.refuelThreshold}%), no need to refuel`);
      }
    } else {
      // Fallback: need fuel cells instead
      ctx.log(logCategory, "No Refueling Pump — will use fuel cell delivery method");
    }

    // ── Navigate to stranded bot's system ──
    // Tracks whether we ACTUALLY delivered fuel this mission. Only when this is
    // true may we bill the player and announce a completed rescue. A failed
    // refuel (target not found / moved away / any error) must NOT be billed or
    // reported as a successful rescue. Declared at routine-loop scope so the
    // post-transfer billing/failure logic can read it.
    let rescueDelivered = false;
    let fuelTransferTargetNotFound = false;
    if (!skipToReturnHome) {
      ctx.log("rescue", `🔍 Navigation debug: target.system=${target?.system}, bot.system=${bot.system}, isMayday=${isMaydayTarget}, isManual=${isManualRescueTarget}, skipToReturnHome=${skipToReturnHome}`);
      yield "navigate_to_target";
      await ensureUndocked(ctx);

    if (target.system && normalizeSystemName(target.system) !== normalizeSystemName(bot.system)) {
        // ── PIRATE TRAP DETECTION: Check if this is a false flag using our bot names (MAYDAY only) ──
        const trapCheck = await checkForPirateTrap(ctx, target.username, target.system, isMaydayTarget, {
          maydayMaxJumps: settings.maydayMaxJumps
        });
       if (trapCheck.isTrap) {
         ctx.log("rescue", `🚨 ABORTING RESCUE - ${trapCheck.reason}`);
         ctx.log("rescue", `🚨 This appears to be a PIRATE TRAP using false flag operation`);
         
         // Fail the rescue session if one exists
         const activeSession = getActiveRescueSession(bot.username);
         if (activeSession) {
           await failRescueSession(bot.username, `Aborted - pirate trap detected: ${trapCheck.reason}`);
         }
         // Target is a trap — don't retry, mark queue entry as completed
         cleanupQueuedRescue(ctx, target.username, bot.username, true, `pirate trap: ${trapCheck.reason}`);
         
         // Mark MAYDAY as handled to prevent re-triggering
          if (isMaydayTarget) {
            const mayday = getNextMayday();
            if (mayday) markMaydayHandled(mayday);
          }
          
          await ctx.sleep(settings.scanIntervalSec * 1000);
          continue;
        }

        // ── PIRATE BASE PROXIMITY CHECK: Block navigation to systems near pirate bases ──
        // This is a HARD BLOCK - do not attempt to navigate to blacklisted systems
        // (unless ignoreBlacklist is enabled)
        const { getEffectiveSystemBlacklist } = await import("../web/server.js");
        const blacklist = settings.ignoreBlacklist ? [] : getEffectiveSystemBlacklist(bot);
        const normalizeSysName = (name: string) => name.toLowerCase().replace(/_/g, ' ').trim();
        
        const isTargetBlacklisted = !settings.ignoreBlacklist && blacklist.some(b => normalizeSysName(b) === normalizeSysName(target.system));
        if (isTargetBlacklisted) {
          ctx.log("rescue", `🚫 BLOCKED: Target system ${target.system} is BLACKLISTED (likely near pirate base)`);
          ctx.log("rescue", `🚫 ABORTING RESCUE - cannot navigate to blacklisted system`);
          
          const activeSession = getActiveRescueSession(bot.username);
          if (activeSession) {
            await failRescueSession(bot.username, "Aborted - target system is blacklisted");
          }
          
          if (isMaydayTarget) {
            const mayday = getNextMayday();
            if (mayday) markMaydayHandled(mayday);
          }
          
          await ctx.sleep(settings.scanIntervalSec * 1000);
          continue;
        }

        // Also check if route to target passes through blacklisted systems
        // Try multiple routes if the first one is blocked
        let routeToTarget: Array<{ system_id: string; name: string }> | null = null;
        let routeAttempts = 0;
        const MAX_ROUTE_ATTEMPTS = 3;
        
        while (routeAttempts < MAX_ROUTE_ATTEMPTS && !routeToTarget) {
          routeAttempts++;
          
          // First try the mapped route (uses blacklist internally)
          if (routeAttempts === 1) {
            const mappedRoute = mapStore.findRoute(bot.system, target.system, blacklist);
            if (mappedRoute && mappedRoute.length > 1) {
              // Convert array of system IDs to route format
              routeToTarget = mappedRoute.map((sysId, idx) => ({
                system_id: sysId,
                name: sysId,
              }));
              ctx.log("rescue", `📍 Route attempt ${routeAttempts}: Found safe mapped route (${routeToTarget.length} systems)`);
            } else {
              ctx.log("rescue", `📍 Route attempt ${routeAttempts}: No mapped route found, trying server...`);
            }
          }
          
          // Second attempt: Query server for route
          if (!routeToTarget && routeAttempts === 2) {
            try {
              const routeResp = await bot.exec("find_route", { target_system: target.system });
              if (!routeResp.error && routeResp.result) {
                const route = routeResp.result as Record<string, unknown>;
                const routeData = route.route as Array<{ system_id: string; name: string }> | undefined;
                
                if (routeData && routeData.length > 0) {
                  // Check if this route passes through blacklisted systems
                  const blacklistedOnRoute = routeData.find(r =>
                    blacklist.some(b => normalizeSysName(b) === normalizeSysName(r.system_id))
                  );
                  
                  if (!blacklistedOnRoute) {
                    routeToTarget = routeData;
                    ctx.log("rescue", `📍 Route attempt ${routeAttempts}: Found safe server route (${routeToTarget.length} systems)`);
                  } else {
                    ctx.log("rescue", `📍 Route attempt ${routeAttempts}: Server route blocked by "${blacklistedOnRoute.system_id}"`);
                  }
                }
              }
            } catch (e) {
              ctx.log("warn", `Route attempt ${routeAttempts} failed: ${e}`);
            }
          }
          
          // Third attempt: Try server route and filter out blacklisted systems manually
          if (!routeToTarget && routeAttempts === 3) {
            try {
              const routeResp = await bot.exec("find_route", { target_system: target.system });
              if (!routeResp.error && routeResp.result) {
                const route = routeResp.result as Record<string, unknown>;
                const routeData = route.route as Array<{ system_id: string; name: string }> | undefined;
                
                if (routeData && routeData.length > 1) {
                  // Find the blacklisted system and try to find alternative path around it
                  const blockedIdx = routeData.findIndex(r =>
                    blacklist.some(b => normalizeSysName(b) === normalizeSysName(r.system_id))
                  );
                  
                  if (blockedIdx > 0) {
                    // Try to find a route from system before the blocked one to the system after
                    const beforeBlocked = routeData[blockedIdx - 1]?.system_id;
                    const afterBlocked = routeData[blockedIdx + 1]?.system_id;
                    
                    if (beforeBlocked && afterBlocked) {
                      ctx.log("rescue", `📍 Route attempt ${routeAttempts}: Trying to bypass blocked system "${routeData[blockedIdx].system_id}"`);
                      
                      // Try to find alternate route from beforeBlocked to afterBlocked
                      const altRoute = mapStore.findRoute(beforeBlocked, afterBlocked, blacklist);
                      if (altRoute && altRoute.length > 1) {
                        // Combine: before blocked portion + alternate route + after blocked portion
                        const beforePortion = routeData.slice(0, blockedIdx);
                        const afterPortion = routeData.slice(blockedIdx + 1);
                        
                        // Insert alternate route (excluding endpoints since they're already in route)
                        const altPortion = altRoute.slice(1, -1).map(sysId => ({
                          system_id: sysId,
                          name: sysId,
                        }));
                        
                        routeToTarget = [...beforePortion, ...altPortion, ...afterPortion];
                        ctx.log("rescue", `📍 Route attempt ${routeAttempts}: Found bypass route! Total ${routeToTarget.length} systems`);
                      }
                    }
                  }
                }
              }
            } catch (e) {
              ctx.log("warn", `Route attempt ${routeAttempts} failed: ${e}`);
            }
          }
          
          // If we still don't have a route, wait a bit and retry
          if (!routeToTarget && routeAttempts < MAX_ROUTE_ATTEMPTS) {
            ctx.log("rescue", `📍 Route attempt ${routeAttempts} failed - retrying in 1s...`);
            await ctx.sleep(1000);
          }
        }
        
        // If no safe route found after all attempts, abort
       if (!routeToTarget) {
         ctx.log("rescue", `🚫 BLOCKED: All routes to ${target.system} pass through blacklisted systems`);
         ctx.log("rescue", `🚫 ABORTING RESCUE - no safe route available after ${MAX_ROUTE_ATTEMPTS} attempts`);
         
         const activeSession = getActiveRescueSession(bot.username);
         if (activeSession) {
           await failRescueSession(bot.username, "Aborted - route passes through blacklisted system");
         }
         // Target is unreachable via safe routes — mark queue entry as completed
         cleanupQueuedRescue(ctx, target.username, bot.username, true, "no safe route available");
         
         if (isMaydayTarget) {
            const mayday = getNextMayday();
            if (mayday) markMaydayHandled(mayday);
          }
          
          await ctx.sleep(settings.scanIntervalSec * 1000);
          continue;
        }

        ctx.log(logCategory, `Navigating to ${target.system}...`);

        // ── PIRATE AWARENESS: Check if target system is near a pirate stronghold ──
        const proximityCheck = await checkPirateStrongholdProximity(ctx, target.system, 3);
        if (proximityCheck.nearStronghold) {
          ctx.log("combat", `⚠️ PIRATE ALERT: Target system ${target.system} is only ${proximityCheck.jumpsToStronghold} jump(s) from pirate base ${proximityCheck.nearestStronghold}!`);
          ctx.log("combat", `🚨 Operating with EXTREME pirate awareness - ready to flee at first sight!`);
        }

        // Track jumps for billing - get route before navigating
        let jumpsToTarget = 0;
        try {
          const routeResp = await bot.exec("find_route", { target_system: target.system });
          if (!routeResp.error && routeResp.result) {
            const route = routeResp.result as Record<string, unknown>;
            jumpsToTarget = (route.total_jumps as number) || 0;
            ctx.log("rescue", `📍 Route to target: ${jumpsToTarget} jump${jumpsToTarget !== 1 ? 's' : ''}`);
          }
        } catch (e) {
          ctx.log("warn", `Could not calculate route to ${target.system}: ${e}`);
        }

        const safetyOpts = {
          fuelThresholdPct: settings.refuelThreshold,
          hullThresholdPct: 30,
          skipBlacklist: settings.ignoreBlacklist,
          onJump: async (jumpNumber: number) => {
            // Check if target still needs rescue on every jump, against the
            // threshold that actually flagged them (MAYDAYs use their own).
            const statusCheck = await checkTargetStillNeedsRescue(
              ctx,
              target!.username,
              target!.fuelPct,
              target!.system,
              target!.docked,
              { rescueFuelThresholdPct: isMaydayTarget ? settings.maydayFuelThreshold : settings.fuelThreshold },
            );

            if (!statusCheck.needsRescue) {
              ctx.log("rescue", `🛑 ABORTING rescue - ${statusCheck.reason}`);
              return false; // Abort navigation
            }

            // Log progress every 5 jumps
            if (jumpNumber % 5 === 0 && statusCheck.currentFuelPct !== null) {
              ctx.log("rescue", `📍 Jump ${jumpNumber}: ${target!.username} fuel at ${statusCheck.currentFuelPct}% in ${statusCheck.currentSystem}`);
            }

            return true; // Continue navigation
          },
        };
        const arrived = await navigateToSystem(ctx, target.system, safetyOpts);
        if (!arrived) {
          // Track consecutive failures to prevent infinite retry loops
          const activeSession = getActiveRescueSession(bot.username);
          const failureReason = `Could not reach ${target.system}`;

          if (activeSession) {
            const failures = (activeSession.consecutiveFailures || 0) + 1;
            await updateRescueSession(bot.username, {
              consecutiveFailures: failures,
              lastFailureReason: failureReason
            });

            if (failures >= 3) {
              ctx.log("error", `❌ ${failureReason} — ABORTING after ${failures} consecutive failures`);
              await failRescueSession(bot.username, `Aborted after ${failures} consecutive navigation failures`);
              await ctx.sleep(settings.scanIntervalSec * 1000);
              continue;
            }

            ctx.log("error", `${failureReason} — failure #${failures}/3, will retry next scan`);
          } else {
            ctx.log("error", `${failureReason} — will retry next scan`);
            if (recoveredSession) {
              await failRescueSession(bot.username, "Could not reach target system");
            }
          }
          await ctx.sleep(settings.scanIntervalSec * 1000);
          continue;
        }
        // CRITICAL: Refresh status to update bot.system after navigation
        await bot.refreshLocation();
        ctx.log("travel", `Arrived in ${bot.system}`);

        // ── PIRATE AWARENESS: Scan for pirates immediately after arrival ──
        const pirateScan = await checkAndFleeFromPiratesRescue(ctx, "arrival scan");
        if (pirateScan) {
          ctx.log("combat", "🚨 Pirates detected on arrival! Rescue mission aborted - will retry after fleeing.");
          if (recoveredSession || getActiveRescueSession(bot.username)) {
            await failRescueSession(bot.username, "Pirates detected on arrival - fleeing");
          }
          await ctx.sleep(5000);
          continue;
        }

        // Update session state and jumps after successful navigation
        if (recoveredSession || getActiveRescueSession(bot.username)) {
          await updateRescueSession(bot.username, { state: "at_system", jumpsCompleted: jumpsToTarget });
        }

        // Send halfway message to let player know we're on the way
        if (target && (isMaydayTarget || isManualRescueTarget)) {
          if (!settings.disablePrivateMessages) {
            const halfwayAiChatService = (globalThis as any).aiChatService;
            if (halfwayAiChatService && typeof halfwayAiChatService.sendPrivateMessage === "function") {
              try {
                const result = await halfwayAiChatService.sendPrivateMessage(bot, target.username, {
                  situation: `You are halfway through the rescue mission. You have reached the target system (${target.system}) and are now traveling to their location. Continue waiting for rescue - help is on the way.`,
                  currentSystem: bot.system,
                  targetSystem: target.system,
                  phase: "arrived",
                  jumps: undefined,
                  playerFuelPct: target.fuelPct,
                  fuelRefueled: undefined,
                });
                if (result.ok) {
                  ctx.log(logCategory, `✓ Sent halfway message to ${target.username}`);
                } else {
                  ctx.log("warn", `Halfway message to ${target.username} failed: ${result.error}`);
                }
              } catch (e) {
                ctx.log("warn", `Halfway message failed: ${e}`);
              }
            }
          } else {
            ctx.log(logCategory, `🔇 Private message disabled - skipping halfway message to ${target.username}`);
          }
        }
      }

      if (bot.state !== "running") break;

       // ── Travel to stranded bot's POI ──
       if (target.poi) {
         yield "travel_to_target";

         // CRITICAL: Refresh target's current position from fleet status after arriving at system
         // (cross-client — a target on another client is not in the local list)
         const fleet = await getTrackingFleet(ctx);
         const targetBot = fleet.find(b => b.username === target.username);
         if (targetBot) {
           const oldSystem = target.system;
           const oldPoi = target.poi;
           target.system = targetBot.system || target.system;
           target.poi = targetBot.poi || target.poi;
           target.docked = targetBot.docked;
           if (oldSystem !== target.system || oldPoi !== target.poi) {
             ctx.log("rescue", `📍 Target position updated after arrival: ${oldSystem}/${oldPoi} -> ${target.system}/${target.poi}`);
           }
         }

         // Resolve POI name to POI ID by querying system info
         let targetPoiId: string | null = null;
         let targetPoiName: string = target.poi;
         
         try {
           const { pois } = await getSystemInfo(ctx);
           // Find POI by name (case-insensitive match)
           const matchedPoi = pois.find(p => p.name.toLowerCase() === target.poi.toLowerCase());
           if (matchedPoi) {
             targetPoiId = matchedPoi.id;
             targetPoiName = matchedPoi.name;
             ctx.log(logCategory, `Resolved POI "${target.poi}" -> ID: ${targetPoiId}`);
           } else {
             // Try partial match as fallback
             const partialMatch = pois.find(p => p.name.toLowerCase().includes(target.poi.toLowerCase()) || target.poi.toLowerCase().includes(p.name.toLowerCase()));
             if (partialMatch) {
               targetPoiId = partialMatch.id;
               targetPoiName = partialMatch.name;
               ctx.log(logCategory, `Partial POI match: "${target.poi}" -> ID: ${targetPoiId}`);
             }
           }
         } catch (e) {
           ctx.log("warn", `Could not query system POIs: ${e}`);
         }
         
         // Use POI ID if resolved, otherwise fall back to name
         const travelTarget = targetPoiId || target.poi;
         
         ctx.log(logCategory, `Traveling to ${target.username}'s location (${targetPoiName})...`);
         const travelResp = await bot.exec("travel", { target_poi: travelTarget });
         
         // Check for battle notifications after travel
         if (await checkBattleAfterCommand(ctx, travelResp.notifications, "travel", battleState)) {
           ctx.log("combat", "Battle detected while traveling to POI - fleeing!");
           continue;
         }
         
         let travelSucceeded = !travelResp.error || travelResp.error.message.toLowerCase().includes("already");
         
         if (travelResp.error && !travelResp.error.message.toLowerCase().includes("already")) {
           ctx.log("error", `Travel failed: ${travelResp.error.message}`);
         }
         
if (travelSucceeded) {
            // Success - update bot.poi with the resolved name
            bot.poi = targetPoiName;
          } else {
            // Travel failed - target may be at an unknown/hidden POI or cloaked
            ctx.log("rescue", `⚠️ Could not travel to ${targetPoiName} - POI may be hidden, unknown, or target may be cloaked`);
            ctx.log("rescue", `📡 Using get_nearby to scan for ${target.username} in the area...`);
            
            // Scan for nearby players to find the target
            const nearbyResp = await bot.exec("get_nearby", { range: 50000 });
            if (await checkBattleAfterCommand(ctx, nearbyResp.notifications, "get_nearby", battleState)) {
              ctx.log("combat", "Battle detected during scan - fleeing!");
              continue;
            }
            
            if (!nearbyResp.error && nearbyResp.result) {
              const data = nearbyResp.result as Record<string, unknown>;
              const players = Array.isArray(data.players) ? data.players :
                              Array.isArray(data.nearby) ? data.nearby :
                              Array.isArray(data.ships) ? data.ships : [];
              
              let foundTarget = false;
              for (const p of players as Array<Record<string, unknown>>) {
                const username = (p.username as string) || (p.name as string);
                if (username && username.toLowerCase() === target.username.toLowerCase()) {
                  ctx.log("rescue", `✓ Found ${target.username} nearby via get_nearby scan`);
                  foundTarget = true;
                  // Update our position to be at the same POI as target
                  bot.poi = (p.poi as string) || target.poi;
                  break;
                }
              }
              
              if (!foundTarget) {
                // Target not found in get_nearby - could be cloaked
                // Proceed with refuel attempt anyway - the refuel command may succeed if target is actually present
                ctx.log("rescue", `${target.username} not found in get_nearby scan - may be cloaked or at hidden POI`);
                ctx.log("rescue", `Proceeding with refuel attempt - target may be present but cloaked`);
              }
            } else {
              ctx.log("warn", `get_nearby scan failed after POI travel failure: ${nearbyResp.error?.message || 'unknown error'}`);
              ctx.log("rescue", `Proceeding with refuel attempt anyway - target may be present but cloaked`);
            }
          }
         
         // Update session state after traveling to POI (or confirming presence via get_nearby)
         if (recoveredSession || getActiveRescueSession(bot.username)) {
           await updateRescueSession(bot.username, { state: "at_poi" });
         }
       }

      // ── Transfer fuel ──
      yield "transfer_fuel";

      // Update session state before fuel delivery
      if (recoveredSession || getActiveRescueSession(bot.username)) {
        await updateRescueSession(bot.username, { state: "delivering_fuel" });
      }

      // ── PIRATE AWARENESS: Final scan before committing to fuel transfer ──
      const preRefuelScan = await checkAndFleeFromPiratesRescue(ctx, "pre-refuel scan");
      if (preRefuelScan) {
        ctx.log("combat", "🚨 Pirates detected before refuel! Aborting fuel transfer and fleeing!");
        if (recoveredSession || getActiveRescueSession(bot.username)) {
          await failRescueSession(bot.username, "Pirates detected before refuel - fleeing");
        }
        await ctx.sleep(5000);
        continue;
      }

      if (hasPumpNow) {
        // Use refuel command with Refueling Pump
        ctx.log(logCategory, `Initiating fuel transfer to ${target.username} using Refueling Pump...`);

        // Need to get the target's player ID for the refuel command
        const targetPlayerId = await findPlayerId(ctx, target.username);

         if (!targetPlayerId) {
           ctx.log("error", `Could not find player ID for ${target.username} — aborting transfer`);
           // Target not locatable (likely cloaked/full/unreachable) — remove from
           // queue so it doesn't block further rescues, and set a cooldown.
           cleanupQueuedRescue(ctx, target.username, bot.username, true, "player ID not found");
           ownBotRescueCooldown.set(target.username, Date.now() + 5 * 60 * 1000);
           await ctx.sleep(settings.scanIntervalSec * 1000);
           continue;
         }

          // Calculate maximum fuel to deliver (capped by setting)
          const rescueSettings = getRescueSettings();
          const maxDeliverable = Math.min(Math.floor(bot.fuel / 3), rescueSettings.maxFuelDelivery);
          ctx.log(logCategory, `Calculated max fuel to deliver: ${maxDeliverable} (1/3 of ${bot.fuel}, capped at ${rescueSettings.maxFuelDelivery})`);

          // Attempt the refuel, with up to a couple of retargets if the player
          // has moved a short distance (1-2 systems) since we cached their
          // location. Each retarget navigates to their new system/POI and
          // retries the transfer.
          const MAX_RETARGETS = 2;
          let retargets = 0;
          let refuelError: string | null = null;

          while (true) {
        const refuelResp = await refuelTargetWithDecloak(ctx, target.username, targetPlayerId, maxDeliverable);
            // Check for battle notifications after refuel
            if (await checkBattleAfterCommand(ctx, refuelResp.notifications, "refuel", battleState)) {
              ctx.log("combat", "Battle detected during fuel transfer - fleeing!");
              refuelError = "battle";
              break;
            }

            if (!refuelResp.error) {
              let fuelDelivered = 0;
              const result = refuelResp.result as Record<string, unknown> | undefined;
              if (result) {
                const fuelDelta = result.fuel as number || result.quantity as number || 0;
                const fuelNow = result.fuel_now as number || result.fuel as number || bot.fuel;
                const targetFuelNow = result.target_fuel_now as number || result.target_fuel as number || 0;
                const targetName = result.target_player_name as string || result.targetName as string || target.username;
                fuelDelivered = Math.abs(fuelDelta);

                ctx.log(logCategory, `✓ Transferred ${fuelDelivered} fuel to ${targetName}`);
                ctx.log(logCategory, `  Our fuel: ${fuelNow}, Their fuel: ${targetFuelNow}`);
              } else {
                ctx.log(logCategory, `✓ Fuel transfer complete for ${target.username}`);
              }
              rescueDelivered = true;
              if (recoveredSession || getActiveRescueSession(bot.username)) {
                await updateRescueSession(bot.username, { fuelDelivered });
              }
              break;
            }

            // Refuel returned an error.
              refuelError = refuelResp.error.message;
              ctx.log("error", `Refuel command failed: ${refuelError}`);

              const errLower = (refuelError as string).toLowerCase();
              if (errLower.includes("player_not_found") || errLower.includes("not found")) {
                fuelTransferTargetNotFound = true;
                cleanupQueuedRescue(ctx, target.username, bot.username, true, "target not found (likely already full/cloaked)");
                ownBotRescueCooldown.set(target.username, Date.now() + 5 * 60 * 1000);
              }

            // ── BONUS: target moved a short distance — retarget and retry ──
            const movedLocation = parseDifferentLocationError(refuelError as string);
            if (movedLocation && retargets < MAX_RETARGETS) {
              const resolved = resolveSystemForLocationName(movedLocation);
              if (!resolved) {
                ctx.log(logCategory, `⚠️ ${target.username} moved to "${movedLocation}" but the system is unknown — cannot retarget`);
                break;
              }

              const jumps = jumpsBetweenSystems(bot.system, resolved.systemId);
              if (jumps === null || jumps > 2) {
                ctx.log(logCategory, `⚠️ ${target.username} moved to ${resolved.systemId} (${jumps ?? "unknown"} jumps away) — too far to retarget, aborting`);
                break;
              }

              retargets++;
              ctx.log(logCategory, `🔄 ${target.username} moved to ${resolved.poiName} (${resolved.systemId}, ${jumps} jump${jumps !== 1 ? "s" : ""} away) — retargeting (attempt ${retargets}/${MAX_RETARGETS})...`);

              // Update our target to the new location and count the extra jumps
              target.system = resolved.systemId;
              target.poi = resolved.poiName;

              // Navigate to the new system if needed
              if (normalizeSystemName(bot.system) !== normalizeSystemName(resolved.systemId)) {
                await ensureUndocked(ctx);
                const safetyOpts = { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: 30, skipBlacklist: settings.ignoreBlacklist };
                const arrived = await navigateToSystem(ctx, resolved.systemId, safetyOpts);
                if (!arrived) {
                  ctx.log("error", `Failed to reach ${target.username}'s new system ${resolved.systemId} — aborting retarget`);
                  break;
                }
                // Track the extra jumps for accurate billing
                if (recoveredSession || getActiveRescueSession(bot.username)) {
                  const s = getActiveRescueSession(bot.username);
                  const prevJumps = s?.jumpsCompleted || 0;
                  await updateRescueSession(bot.username, { jumpsCompleted: prevJumps + jumps });
                }
              }

              // Travel to their POI within the new system when we know the id
              if (resolved.poiId) {
                const travelResp = await bot.exec("travel", { target_poi: resolved.poiId });
                if (await checkBattleAfterCommand(ctx, travelResp.notifications, "travel", battleState)) {
                  ctx.log("combat", "Battle detected while retargeting - fleeing!");
                  refuelError = "battle";
                  break;
                }
                if (!travelResp.error) {
                  bot.poi = resolved.poiName;
                }
              }

              // Loop back around and retry the refuel at the new location
              continue;
            }

            // Not a recoverable "moved" error (or out of retargets) — stop.
            break;
          }
      } else {
        // Fallback: Use fuel cell delivery method (jettison for them to collect)
        ctx.log(logCategory, `Delivering fuel cells to ${target.username} (no Refueling Pump)...`);

        // Dock first to get fuel cells from storage
        await ensureDocked(ctx);
        await collectFromStorage(ctx);

        // Check if we have fuel cells in cargo
        await bot.refreshCargo();
        const fuelItem = bot.inventory.find(i =>
          i.itemId.includes("fuel_cell") || i.itemId.includes("fuel") || i.itemId.includes("energy_cell")
        );

        if (fuelItem && fuelItem.quantity > 0) {
          // Undock and jettison at target location
          await ensureUndocked(ctx);

          ctx.log(logCategory, `Jettisoning ${fuelItem.quantity}x ${fuelItem.name} for ${target.username} to collect...`);
          const jetResp = await bot.exec("jettison", {
            item_id: fuelItem.itemId,
            quantity: fuelItem.quantity,
          });
          // Check for battle notifications after jettison
          if (await checkBattleAfterCommand(ctx, jetResp.notifications, "jettison", battleState)) {
            ctx.log("combat", "Battle detected during jettison - fleeing!");
            continue;
          }

          if (jetResp.error) {
            ctx.log("error", `Jettison failed: ${jetResp.error.message}`);
          } else {
            const jettisonedFuel = fuelItem.quantity * 10;
            ctx.log(logCategory, `✓ Fuel cells jettisoned at ${bot.poi} — ${target.username} should scavenge them (${jettisonedFuel} fuel units)`);
            rescueDelivered = true;
            if (recoveredSession || getActiveRescueSession(bot.username)) {
              await updateRescueSession(bot.username, { fuelDelivered: jettisonedFuel });
            }
          }
        } else {
          // No fuel cells in cargo — try to buy them
          ctx.log(logCategory, "No fuel cells in cargo — attempting to purchase...");

          // Need to dock to buy
          const { pois } = await getSystemInfo(ctx);
          const station = findStation(pois);

          if (station) {
            ctx.log(logCategory, `Traveling to ${station.name} to purchase fuel cells...`);
            const travelResp = await bot.exec("travel", { target_poi: station.id });
            // Check for battle notifications after travel
            if (await checkBattleAfterCommand(ctx, travelResp.notifications, "travel", battleState)) {
              ctx.log("combat", "Battle detected while traveling to station - fleeing!");
              continue;
            }
            const dockResp = await bot.exec("dock");
            // Check for battle notifications after dock (docking ends battle vulnerability)
            if (await checkBattleAfterCommand(ctx, dockResp.notifications, "dock", battleState)) {
              ctx.log("combat", "Battle detected during docking - fleeing!");
              continue;
            }
            bot.docked = true;
            await collectFromStorage(ctx);

            // Try buying fuel cells
            const marketResp = await bot.exec("view_market");
            let boughtCells = false;

            if (marketResp.result && typeof marketResp.result === "object") {
              const mData = marketResp.result as Record<string, unknown>;
              const items = (
                Array.isArray(mData) ? mData :
                Array.isArray(mData.items) ? mData.items :
                Array.isArray(mData.market) ? mData.market :
                []
              ) as Array<Record<string, unknown>>;

              const fuelItem = items.find(i => {
                const id = ((i.item_id as string) || (i.id as string) || "").toLowerCase();
                return id.includes("fuel_cell") || id.includes("fuel") || id.includes("energy_cell");
              });

              if (fuelItem) {
                const fuelId = (fuelItem.item_id as string) || (fuelItem.id as string) || "";
                const price = (fuelItem.price as number) || (fuelItem.buy_price as number) || 0;
                const available = (fuelItem.quantity as number) || (fuelItem.stock as number) || 0;
                const qty = Math.min(settings.rescueFuelCells, available);

                if (qty > 0 && (price * qty) <= bot.credits) {
                  ctx.log(logCategory, `Buying ${qty}x fuel cells (${price}cr each)...`);
                  const buyResp = await bot.exec("buy", { item_id: fuelId, quantity: qty });
                  if (!buyResp.error) {
                    boughtCells = true;
                    ctx.log(logCategory, `Acquired ${qty}x fuel cells`);
                  }
                }
              }
            }

            if (boughtCells) {
              // Return to target and jettison
              await ensureUndocked(ctx);
              if (target.poi) {
                // Resolve POI name to ID
                let targetPoiId: string | null = null;
                try {
                  const { pois } = await getSystemInfo(ctx);
                  const matchedPoi = pois.find(p => p.name.toLowerCase() === target.poi.toLowerCase());
                  if (matchedPoi) {
                    targetPoiId = matchedPoi.id;
                    ctx.log(logCategory, `Resolved POI "${target.poi}" -> ID: ${targetPoiId}`);
                  }
                } catch (e) {
                  ctx.log("warn", `Could not query system POIs: ${e}`);
                }
                const travelTarget = targetPoiId || target.poi;
                const travelResp = await bot.exec("travel", { target_poi: travelTarget });
                // Check for battle notifications after travel
                if (await checkBattleAfterCommand(ctx, travelResp.notifications, "travel", battleState)) {
                  ctx.log("combat", "Battle detected while returning to target - fleeing!");
                  continue;
                }
                bot.poi = targetPoiId ? target.poi : target.poi;
              }

              await bot.refreshCargo();
              const purchasedItem = bot.inventory.find(i =>
                i.itemId.includes("fuel_cell") || i.itemId.includes("fuel") || i.itemId.includes("energy_cell")
              );

              if (purchasedItem) {
                const jetResp = await bot.exec("jettison", {
                  item_id: purchasedItem.itemId,
                  quantity: purchasedItem.quantity,
                });
                // Check for battle notifications after jettison
                if (await checkBattleAfterCommand(ctx, jetResp.notifications, "jettison", battleState)) {
                  ctx.log("combat", "Battle detected during jettison - fleeing!");
                  continue;
                }

                if (jetResp.error) {
                  ctx.log("error", `Jettison failed: ${jetResp.error.message}`);
                } else {
                  const jettisonedFuel = purchasedItem.quantity * 10;
                  ctx.log(logCategory, `✓ Fuel cells jettisoned at ${bot.poi} — ${target.username} should scavenge them (${jettisonedFuel} fuel units)`);
                  rescueDelivered = true;
                  if (recoveredSession || getActiveRescueSession(bot.username)) {
                    await updateRescueSession(bot.username, { fuelDelivered: jettisonedFuel });
                  }
                }
              }
            } else {
              ctx.log("error", "Could not acquire fuel cells — mission failed");
            }
          } else {
            ctx.log("error", "No station found to acquire fuel cells");
          }
        }
      }
    }

    // ── Multi-bot refuel: refuel all additional stranded bots in the same system ──
    if (rescueDelivered && additionalTargets.length > 0) {
      ctx.log("rescue", `🛢️ Refueling ${additionalTargets.length} additional bot(s) in ${target.system}...`);

      for (const extra of additionalTargets) {
        if (bot.state !== "running") break;
        if (bot.fuel <= 0) {
          ctx.log("rescue", `⚠️ Out of fuel — skipping remaining additional targets`);
          break;
        }

        ctx.log("rescue", `🔄 Refueling additional bot: ${extra.username} at ${extra.fuelPct}% fuel`);

        const extraPlayerId = await findPlayerId(ctx, extra.username);
        if (!extraPlayerId) {
          ctx.log("warn", `Could not find player ID for ${extra.username} — skipping`);
          continue;
        }

        const rescueSettings = getRescueSettings();
        const maxDeliverable = Math.min(Math.floor(bot.fuel / 3), rescueSettings.maxFuelDelivery);
        const extraRefuelResp = await refuelTargetWithDecloak(ctx, extra.username, extraPlayerId, maxDeliverable);

        if (extraRefuelResp.error) {
          ctx.log("warn", `Failed to refuel additional bot ${extra.username}: ${extraRefuelResp.error.message}`);
          continue;
        }

        const extraResult = extraRefuelResp.result as Record<string, unknown> | undefined;
        if (extraResult) {
          const extraFuelDelta = Math.abs(extraResult.fuel as number || extraResult.quantity as number || 0);
          ctx.log("rescue", `✓ Transferred ${extraFuelDelta} fuel to ${extra.username}`);
        } else {
          ctx.log("rescue", `✓ Refueled ${extra.username}`);
        }
      }
    }

    // ── Handle a FAILED fuel transfer ──
    // If we never actually delivered fuel (target not found, moved out of reach,
    // any refuel error), we must NOT bill the player or announce a successful
    // rescue. Instead notify the target we couldn't complete it, fail the
    // session, and return home without charging them.
    //
    // Skipped when recovering a session that was already returning home
    // (skipToReturnHome) — in that case fuel was delivered on a prior cycle and
    // we're only finishing the trip back.
    if (!rescueDelivered && !skipToReturnHome) {
      ctx.log(logCategory, `❌ Rescue of ${target.username} was NOT completed — no fuel delivered. Skipping bill and completion message.`);

      if (isMaydayTarget || isManualRescueTarget) {
        if (!settings.disablePrivateMessages) {
          const aiChatService = (globalThis as any).aiChatService;
          if (aiChatService && typeof aiChatService.sendPrivateMessage === "function") {
            try {
              const result = await aiChatService.sendPrivateMessage(bot, target.username, {
                situation: `You attempted to reach them to deliver fuel but could not complete the rescue — they were not at their reported location (they may have moved on, docked, or logged off). Let them know no charge was applied and they can send another distress call if they still need help.`,
                currentSystem: bot.system,
                targetSystem: target.system,
                phase: "cancelled",
                jumps: undefined,
                fuelRefueled: 0,
                playerFuelPct: undefined,
                credits: 0,
              });
              if (result.ok) {
                ctx.log(logCategory, `📧 Notified ${target.username} that the rescue could not be completed (no charge)`);
              } else {
                ctx.log("warn", `Failed-rescue notice to ${target.username} failed: ${result.error}`);
              }
            } catch (e) {
              ctx.log("warn", `Failed to send failed-rescue notice: ${e}`);
            }
          }
        } else {
          ctx.log(logCategory, `🔇 Private message disabled - skipping failed-rescue notice to ${target.username}`);
        }
      }

      if (recoveredSession || getActiveRescueSession(bot.username)) {
        await failRescueSession(bot.username, "Fuel transfer failed - target not reachable at reported location");
      }

       // Clean up the queue entry. If the target could not be located (player_not_found,
       // typical for a cloaked/full bot after a successful refuel) OR the live fleet
       // shows it is no longer stranded, remove it from the queue so it can't block
       // further rescues; otherwise just release the claim.
       const liveCheck = await queuedTargetResolvedInFleet(ctx, target.username);
       const remove = fuelTransferTargetNotFound || liveCheck.resolved;
       cleanupQueuedRescue(ctx, target.username, bot.username, remove, remove ? "target not found / no longer stranded" : "fuel transfer failed - target not reachable");
       if (remove) {
         ownBotRescueCooldown.set(target.username, Date.now() + 5 * 60 * 1000);
       }

       // Record a ghost so repeated no-shows are down-weighted for future rescues.
       if (!remove && !fuelTransferTargetNotFound) {
         try { recordGhost(target.username); } catch { /* best-effort */ }
       }

      // Return home to refuel/idle, then continue the loop (no billing).
      if (homeSystem && normalizeSystemName(bot.system) !== normalizeSystemName(homeSystem)) {
        yield "return_home";
        await ensureUndocked(ctx);
        const safetyOpts = { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: 30, skipBlacklist: settings.ignoreBlacklist };
        const arrived = await navigateToSystem(ctx, homeSystem, safetyOpts);
        if (arrived) {
          await travelToHomeStationOrDockAnywhere(ctx, settings, homeSystem, homeStation, battleState);
        } else {
          ctx.log("error", `Failed to return to home system ${homeSystem} after failed rescue`);
        }
      }

      idleStartTime = 0;
      isReturningIdle = false;
      await ctx.sleep(10000);
      continue;
    }

    // Note: Rescue complete message and bill are sent immediately after fuel delivery
    // (see the "Send rescue complete message and bill IMMEDIATELY" section below)

    // ── Skip to return home if recovering from returning_home state ──
    if (skipToReturnHome) {
      ctx.log("rescue", "Recovered session was returning home - skipping to return home logic...");
      skipToReturnHome = false;
    }

    // ── Return to home system/ station ──
    // Check if we need to return home: either in different system, or at home system but not at home station
    const atHomeSystem = normalizeSystemName(bot.system) === normalizeSystemName(homeSystem);
    const atHomeStation = homeStation && bot.poi === homeStation.split("|")[1];
    const needsToReturnHome = !homeSystem || !atHomeSystem || !atHomeStation;
    
      if (needsToReturnHome && homeSystem) {
        yield "return_home";

        if (!atHomeSystem) {
          ctx.log(logCategory, `Returning to home system ${homeSystem}...`);
          await ensureUndocked(ctx);
          const safetyOpts = { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: 30, skipBlacklist: settings.ignoreBlacklist };
          const arrived = await navigateToSystem(ctx, homeSystem, safetyOpts);
          if (!arrived) {
            ctx.log("error", `Failed to return to home system ${homeSystem}`);
          } else {
            await bot.refreshLocation();
            ctx.log(logCategory, `✓ Arrived at home system ${homeSystem} (confirmed: ${bot.system})`);
          }
        } else {
          ctx.log(logCategory, `At home system ${homeSystem} - going to home station...`);
          await ensureUndocked(ctx);
        }

        // Travel to the configured home station (or nearest station if none is
        // configured) and dock so the bot is safe and refueled.
        await travelToHomeStationOrDockAnywhere(ctx, settings, homeSystem, homeStation, battleState);

        // Update session state for return home
        if (recoveredSession || getActiveRescueSession(bot.username)) {
          await updateRescueSession(bot.username, { state: "returning_home" });
        }
        continue;
      }
    
    if (!homeSystem) {
      ctx.log("warn", "No home system set — skipping return home");
    } else {
      ctx.log(logCategory, `At home station ${settings.homeStation || homeSystem}`);
    }

    // ── Refuel self (fallback if not already refueled at station) ──
    ctx.log("rescue_debug", `=== Starting refuel self section ===`);
    yield "self_refuel";
    await bot.refreshShip();
    const fuelAfterRescue = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
    ctx.log("rescue_debug", `Fuel after rescue: ${fuelAfterRescue}%, threshold: ${settings.refuelThreshold}%`);
    if (fuelAfterRescue < settings.refuelThreshold) {
      ctx.log(logCategory,
        `Fuel at ${fuelAfterRescue}% after rescue — refueling to threshold (${settings.refuelThreshold}%)...`);
      await ensureFueled(ctx, settings.refuelThreshold);
    } else {
      ctx.log(logCategory,
        `Fuel at ${fuelAfterRescue}% — above threshold (${settings.refuelThreshold}%), no need to refuel`);
    }
    await bot.refreshLocation();
    logStatus(ctx);

    // ── Calculate and send rescue bill (after refuel, before returning home) ──
    let activeSessionForBill = getActiveRescueSession(bot.username);
    if (!activeSessionForBill && target) {
      ctx.log("rescue", `⚠️ No active session found - creating fallback for billing`);
      activeSessionForBill = { targetUsername: target.username, targetSystem: target.system, targetPoi: target.poi, isMayday: isMaydayTarget, jumpsCompleted: 0, fuelDelivered: 0 } as any;
    }
    if (activeSessionForBill) {
      const jumpsToTarget = activeSessionForBill.jumpsCompleted || 0;
      const fuelDelivered = activeSessionForBill.fuelDelivered || 0;
      
      // Estimate round trip: jumps to target × 2 (there and back)
      const estimatedTotalJumps = jumpsToTarget * 2;
      const bill = calculateRescueBill(
        jumpsToTarget, // One-way jumps for display
        jumpsToTarget, // Return jumps (estimate)
        fuelDelivered,
        settings
      );
      
      // Log the bill clearly
      ctx.log("rescue", `💰 RESCUE BILL for ${activeSessionForBill.targetUsername}:`);
      ctx.log("rescue", `   • Jumps: ${jumpsToTarget} there + ${jumpsToTarget} back = ${estimatedTotalJumps} × ${settings.costPerJump}cr = ${bill.jumpCost}cr`);
      ctx.log("rescue", `   • Fuel: ${fuelDelivered} units × ${settings.costPerFuel}cr = ${bill.fuelCost}cr`);
      ctx.log("rescue", `   • TOTAL: ${bill.total} credits`);
      
      if (bill.total > 0) {
        ctx.log("rescue", `📋 Billing debug: jumps=${jumpsToTarget}, fuel=${fuelDelivered}, total=${bill.total}`);
        // Send bill via private message FIRST
        await sendRescueBill(
          ctx,
          activeSessionForBill.targetUsername,
          bill,
          jumpsToTarget,
          jumpsToTarget, // Estimate for return
          fuelDelivered,
          activeSessionForBill.isMayday,
          settings
        );
        
        // Update session with billing info
        await updateRescueSession(bot.username, {
          jumpsCompleted: jumpsToTarget,
          totalJumps: estimatedTotalJumps,
          fuelDelivered,
          creditsSent: bill.total,
          notes: `Billed ${bill.total}cr (${bill.jumpCost}cr jumps + ${bill.fuelCost}cr fuel)`,
        });

        // Record successful rescue in BlackBook
        recordSuccessfulRescue(activeSessionForBill.targetUsername, bill.total);

        // ── Send faction announcement (send immediately, not in setTimeout) ──
        if (!settings.disableFactionAnnouncements) {
          const aiChatService = (globalThis as any).aiChatService;
          if (aiChatService && typeof aiChatService.sendFactionMessage === "function") {
            try {
              const result = await aiChatService.sendFactionMessage(bot, {
                messageType: "rescue_complete",
                targetName: activeSessionForBill.targetUsername,
                isMayday: activeSessionForBill.isMayday,
                isBot: !activeSessionForBill.isMayday,
                currentSystem: bot.system,
                targetSystem: activeSessionForBill.targetSystem,
                targetPoi: activeSessionForBill.targetPoi || undefined,
              });
              if (!result.ok) {
                ctx.log("ai_chat_debug", `Faction announcement (complete) skipped: ${result.error}`);
              } else {
                ctx.log("rescue", `📢 Faction announcement sent: ${result.message}`);
              }
            } catch (e) {
              ctx.log("warn", `AI faction message (complete) failed: ${e}`);
            }
          }
        } else {
          ctx.log("rescue", `🔇 Faction announcement disabled for this rescue`);
        }
      } else {
        if (!settings.disableFactionAnnouncements) {
          const aiChatSettings = ((globalThis as any).aiChatService)?.getSettings?.();
          const cooldownSec = aiChatSettings?.conversationCooldownSec || 10;
          ctx.log("rescue", `📢 Faction announcement scheduled for ${cooldownSec}s from now (non-blocking)...`);
          
          const botSystemAtRescue = bot.system;
          const targetUsernameForAnnounce = activeSessionForBill.targetUsername;
          const isMaydayForAnnounce = activeSessionForBill.isMayday;
          const targetSystemForAnnounce = activeSessionForBill.targetSystem;
          const targetPoiForAnnounce = activeSessionForBill.targetPoi;
          
          setTimeout(async () => {
            const freshAiChatService = (globalThis as any).aiChatService;
            if (freshAiChatService && typeof freshAiChatService.sendFactionMessage === "function") {
              try {
                const result = await freshAiChatService.sendFactionMessage(bot, {
                  messageType: "rescue_complete",
                  targetName: targetUsernameForAnnounce,
                  isMayday: isMaydayForAnnounce,
                  isBot: !isMaydayForAnnounce,
                  currentSystem: botSystemAtRescue,
                  targetSystem: targetSystemForAnnounce,
                  targetPoi: targetPoiForAnnounce || undefined,
                });
                if (!result.ok) {
                  ctx.log("ai_chat_debug", `Faction announcement (complete) skipped: ${result.error}`);
                }
              } catch (e) {
                ctx.log("warn", `AI faction message (complete) failed: ${e}`);
              }
            }
          }, cooldownSec * 1000);
        } else {
          ctx.log("rescue", `🔇 Faction announcement disabled for this rescue`);
        }
      }
    }

    // ── Complete the rescue session ──
    if (recoveredSession || getActiveRescueSession(bot.username)) {
      await completeRescueSession(bot.username);

      // Record round-robin completion for same-location coordination
      recordRoundRobinComplete(target.system, bot.username);
      ctx.log("coop", `📝 Recorded round-robin completion for ${target.system} by ${bot.username}`);

      // Mark the queue entry as completed so the rescue is removed from the pending queue.
      const queue = getRescueQueue();
      const queuedRescue = queue.pending.find(r => r.targetUsername === target.username);
      if (queuedRescue) {
        markRescueCompleted(queuedRescue.id);
        releaseRescueClaim(queuedRescue.id, bot.username);
        ctx.log("rescue", `📋 Marked ${target.username} as completed in rescue queue`);
      }
    }

    if (isManualRescueTarget) {
      ctx.log("rescue", `=== Manual rescue mission for ${target.username} complete ===`);
    } else if (isMaydayTarget) {
      ctx.log("mayday", `=== MAYDAY response complete for ${target.username} ===`);
    } else {
      ctx.log("rescue", `=== Fuel transfer mission for ${target.username} complete ===`);
    }

    ctx.log("rescue_debug", `=== Rescue loop iteration complete, sleeping before next scan ===`);

    // Reset idle timer after successful rescue
    idleStartTime = 0;
    isReturningIdle = false;

    // Short cooldown before next scan
    await ctx.sleep(10000);
  }
  } finally {
    // Always stop the background credit top-off loop, even if the routine was
    // force-stopped via generator.return() (which skips code after the loop).
    stopCreditTopOffBackground();
    if (isCooperationEnabled()) {
      unregisterCooperationHandler(bot.username, botChatHandler);
      ctx.log("coop", `🤝 Unregistered Bot Chat handler for cooperation`);
    }
  }
}

// ── Manual Player Rescue routine ────────────────────────────

interface ManualRescueParams {
  targetSystem: string;
  targetPOI: string;
  targetPlayer: string;
}

/**
 * Manual Player Rescue routine — rescues a specific player at a specified location.
 * Parameters are passed via ctx.bot.params or similar mechanism.
 *
 * 1. Navigate to the specified system
 * 2. Travel to the specified POI
 * 3. Use get_nearby to find the target player
 * 4. If player not found (typo), try fuzzy matching or refuel all nearby ships
 * 5. Refuel the target player(s)
 * 6. Return home, dock, and refuel
 */
export const manualPlayerRescueRoutine: Routine = async function* (ctx: RoutineContext, params?: ManualRescueParams) {
   const { bot } = ctx;

   await bot.refreshLocation();
   const homeSystem = bot.system;
   const homeStation = "";

  // Get parameters (passed from botmanager via action.params)
  const rescueParams = params || (bot as unknown as Record<string, unknown>).routineParams as ManualRescueParams | undefined;

  if (!rescueParams) {
    ctx.log("error", "No rescue parameters provided! Need targetSystem, targetPOI, and targetPlayer.");
    await ctx.sleep(5000);
    return;
  }

  const { targetSystem, targetPlayer } = rescueParams;
  let targetPOI = rescueParams.targetPOI;
  
  ctx.log("rescue", `🚀 Manual Player Rescue Mission initiated!`);
  ctx.log("rescue", `Target: ${targetPlayer} at ${targetSystem} / ${targetPOI}`);

  const settings = getRescueSettings();

  await enableRescueCloak(ctx, settings);

  // Persistent battle state across cycles
  const battleState: BattleState = {
    inBattle: false,
    battleId: null,
    battleStartTick: null,
    lastHitTick: null,
    isFleeing: false,
    lastFleeTime: undefined,
  };

  while (bot.state === "running") {
    // ── Death recovery ──
    const alive = await detectAndRecoverFromDeath(ctx);
    if (!alive) { await ctx.sleep(30000); continue; }

    // ── Battle check ──
    if (await checkAndFleeFromBattle(ctx, "rescue")) {
      await ctx.sleep(5000);
      continue;
    }

    // Periodic battle status check (backup detection in case notifications fail)
    // Check every cycle for fast detection
    if (bot.isInBattle()) {
      const now = Date.now();
      const timeSinceLastFlee = battleState.lastFleeTime ? now - battleState.lastFleeTime : Infinity;
      if (timeSinceLastFlee > 10000) { // Only issue if more than 10 seconds since last flee
        ctx.log("combat", `PERIODIC CHECK: IN BATTLE! - initiating IMMEDIATE flee!`);
        battleState.inBattle = true;
        battleState.isFleeing = false;

        await bot.exec("battle", { action: "stance", stance: "flee" });
        battleState.lastFleeTime = now;
        ctx.log("combat", "Flee stance issued - will re-issue every cycle until disengaged!");
      }
    }

    // If we're in battle, re-issue flee command to ensure we stay in flee stance
    if (battleState.inBattle) {
      const now = Date.now();
      const timeSinceLastFlee = battleState.lastFleeTime ? now - battleState.lastFleeTime : Infinity;
      if (timeSinceLastFlee > 10000) { // Only issue if more than 10 seconds since last flee
        ctx.log("combat", "Re-issuing flee stance (ensuring we stay in flee mode)...");
        const fleeResp = await bot.exec("battle", { action: "stance", stance: "flee" });
        if (fleeResp.error) {
          ctx.log("error", `Flee re-issue failed: ${fleeResp.error.message}`);
        } else {
          battleState.lastFleeTime = now;
        }
      }
      // Check if we've successfully disengaged
      const currentBattleStatus = await getBattleStatus(ctx);
      if (!currentBattleStatus || !currentBattleStatus.is_participant) {
        ctx.log("combat", "Battle cleared - no longer in combat!");
        battleState.inBattle = false;
        battleState.battleId = null;
        battleState.isFleeing = false;
        battleState.lastFleeTime = undefined;
        await ctx.sleep(2000); // Brief pause before next check
        continue;
      }
      // Still in battle - continue to next cycle
      await ctx.sleep(2000); // Brief pause before next check
      continue;
    }

    // ── Check for Refueling Pump ──
    const hasPump = await hasRefuelingPump(ctx);
    if (!hasPump) {
      ctx.log("error", "Refueling Pump module not installed! Cannot perform direct fuel transfer.");
      ctx.log("info", "Falling back to fuel cell delivery method...");
    }

    // ── Ensure we have enough fuel ──
    yield "self_check";
    await bot.refreshShip();
    await bot.refreshLocation();
    logStatus(ctx);

    if (hasPump) {
      const minFuelForTransfer = Math.round(bot.maxFuel * (settings.refuelThreshold / 100)) + 100;
      if (bot.fuel < minFuelForTransfer) {
        ctx.log("rescue", "Insufficient fuel for transfer — refueling self first...");
        const fueled = await ensureFueled(ctx, settings.refuelThreshold);
        if (!fueled) {
          ctx.log("error", "Cannot refuel self — aborting mission");
          await ctx.sleep(5000);
          return;
        }
      }
    }

    // ── Navigate to target system ──
    yield "navigate_to_target";
    await ensureUndocked(ctx);

    if (targetSystem && targetSystem !== bot.system) {
      ctx.log("rescue", `Navigating to ${targetSystem}...`);
      const safetyOpts = { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: 30, skipBlacklist: settings.ignoreBlacklist };
      const arrived = await navigateToSystem(ctx, targetSystem, safetyOpts);
      if (!arrived) {
        ctx.log("error", `Could not reach ${targetSystem} — aborting mission`);
        await ctx.sleep(5000);
        return;
      }
    }

    if (bot.state !== "running") break;

    // ── Travel to target POI ──
    yield "travel_to_target";
    
    // CRITICAL: Refresh fleet status to get current target position
    // (cross-client — a target on another client is not in the local list)
    const fleet = await getTrackingFleet(ctx);
    const targetBotCheck = fleet.find(b => b.username === targetPlayer);
    if (targetBotCheck) {
      const currentSystem = targetBotCheck.system;
      const currentPoi = targetBotCheck.poi;
      if (currentSystem && currentSystem !== targetSystem) {
        ctx.log("rescue", `⚠️ Target moved from ${targetSystem} to ${currentSystem} - aborting manual rescue`);
        await ctx.sleep(5000);
        return;
      }
      if (currentPoi && currentPoi !== targetPOI) {
        ctx.log("rescue", `📍 Target POI updated: ${targetPOI} -> ${currentPoi}`);
        targetPOI = currentPoi;
      }
    }
    
    ctx.log("rescue", `Traveling to target location (${targetPOI})...`);
    const travelResp = await bot.exec("travel", { target_poi: targetPOI });
    // Check for battle notifications after travel
    if (await checkBattleAfterCommand(ctx, travelResp.notifications, "travel", battleState)) {
      ctx.log("combat", "Battle detected while traveling to POI - fleeing!");
      continue;
    }
    if (travelResp.error && !travelResp.error.message.includes("already")) {
      ctx.log("error", `Travel failed: ${travelResp.error.message}`);
      // Continue anyway, we might already be there
    }
    bot.poi = targetPOI;

    // ── Find the target player using get_nearby ──
    yield "scan_target";
    ctx.log("rescue", `Scanning for player: ${targetPlayer}...`);

    const nearbyResp = await bot.exec("get_nearby");
    // Check for battle notifications after get_nearby
    if (await checkBattleAfterCommand(ctx, nearbyResp.notifications, "get_nearby", battleState)) {
      ctx.log("combat", "Battle detected during scan - fleeing!");
      continue;
    }
    let nearbyPlayers: Array<{ playerId: string; username: string; shipType?: string }> = [];

    if (!nearbyResp.error && nearbyResp.result) {
      // Track player names from nearby scan
      bot.trackNearbyPlayers(nearbyResp.result);

      // Check for pirates and flee if detected (cloaked ships ignore pirates)
      if (!(getRescueSettings().ignorePirateFleeWhenCloaked !== false && bot.isCloaked)) {
        const { checkAndFleeFromPirates } = await import("./common.js");
        const fled = await checkAndFleeFromPirates(ctx, nearbyResp.result);
        if (fled) {
          ctx.log("error", "Pirates detected - had to flee, rescue aborted");
          return;
        }
      }

      const data = nearbyResp.result as Record<string, unknown>;
      const players = Array.isArray(data.players) ? data.players :
                      Array.isArray(data.nearby) ? data.nearby :
                      Array.isArray(data.ships) ? data.ships : [];

      for (const p of players as Array<Record<string, unknown>>) {
        const playerId = (p.player_id as string) || (p.id as string);
        const username = (p.username as string) || (p.name as string);
        const shipType = p.ship_type as string | undefined;
        if (playerId && username) {
          nearbyPlayers.push({ playerId, username, shipType });
        }
      }

      ctx.log("rescue", `Found ${nearbyPlayers.length} nearby ship(s)`);
    }

    if (nearbyPlayers.length === 0) {
      ctx.log("error", `No ships found at ${targetPOI}. Target may have left or location is wrong.`);
      ctx.log("rescue", `Returning home...`);
      break;
    }

    // ── Find target player (exact match or fuzzy) ──
    let targetEntry: { playerId: string; username: string; shipType?: string } | null = nearbyPlayers.find(p => p.username.toLowerCase() === targetPlayer.toLowerCase()) || null;

    if (!targetEntry) {
      // Fuzzy match - find closest by name similarity
      ctx.log("warn", `Exact match not found for "${targetPlayer}" — trying fuzzy match...`);

      let bestMatch: { playerId: string; username: string; shipType?: string } | null = null;
      let bestScore = 0;

      for (const p of nearbyPlayers) {
        // Simple similarity: check if one name contains the other or has high character overlap
        const name1 = p.username.toLowerCase();
        const name2 = targetPlayer.toLowerCase();

        // Check containment
        if (name1.includes(name2) || name2.includes(name1)) {
          bestMatch = p;
          break;
        }

        // Check character overlap (simple Levenshtein-like heuristic)
        let matches = 0;
        for (const char of name2) {
          if (name1.includes(char)) matches++;
        }
        const score = matches / Math.max(name1.length, name2.length);

        if (score > bestScore && score > 0.6) {
          bestScore = score;
          bestMatch = p;
        }
      }

      if (bestMatch) {
        ctx.log("warn", `Fuzzy match found: "${bestMatch.username}" (confidence: ${(bestScore * 100).toFixed(0)}%)`);
        targetEntry = bestMatch;
      } else {
        ctx.log("error", `Could not find player "${targetPlayer}" or any close match.`);
        ctx.log("rescue", `Will refuel all nearby ships as fallback...`);
      }
    }

    // ── Refuel target(s) ──
    yield "transfer_fuel";

    const playersToRefuel: Array<{ playerId: string; username: string; shipType?: string }> = targetEntry ? [targetEntry] : nearbyPlayers;
    
    for (const player of playersToRefuel) {
      if (hasPump) {
        // Direct refuel using refuel command
        ctx.log("rescue", `Refueling ${player.username}${player.shipType ? ` (${player.shipType})` : ''}...`);

        // Calculate maximum fuel to deliver (capped by setting)
        const rescueSettings = getRescueSettings();
        const maxDeliverable = Math.min(Math.floor(bot.fuel / 3), rescueSettings.maxFuelDelivery);
        ctx.log("rescue", `Calculated max fuel to deliver: ${maxDeliverable} (1/3 of ${bot.fuel}, capped at ${rescueSettings.maxFuelDelivery})`);

        const refuelResp = await refuelTargetWithDecloak(ctx, player.username, player.playerId, maxDeliverable);
        // Check for battle notifications after refuel
        if (await checkBattleAfterCommand(ctx, refuelResp.notifications, "refuel", battleState)) {
          ctx.log("combat", "Battle detected during fuel transfer - fleeing!");
          continue;
        }

        if (refuelResp.error) {
          ctx.log("error", `Refuel failed: ${refuelResp.error.message}`);
        } else {
          const result = refuelResp.result as Record<string, unknown> | undefined;
          if (result) {
            const fuelDelta = result.fuel as number || result.quantity as number || 0;
            const targetFuelNow = result.target_fuel_now as number || result.target_fuel as number || 0;
            ctx.log("rescue", `✓ Transferred ${Math.abs(fuelDelta)} fuel to ${player.username}`);
            ctx.log("rescue", `  Their fuel: ${targetFuelNow}`);
          } else {
            ctx.log("rescue", `✓ Refueled ${player.username}`);
          }
        }
      } else {
        // Fallback: jettison fuel cells
        ctx.log("rescue", `No Refueling Pump — jettisoning fuel cells for ${player.username}...`);
        
        await ensureDocked(ctx);
        await collectFromStorage(ctx);
        
        await bot.refreshCargo();
        const fuelItem = bot.inventory.find(i =>
          i.itemId.includes("fuel_cell") || i.itemId.includes("fuel") || i.itemId.includes("energy_cell")
        );
        
        if (fuelItem && fuelItem.quantity > 0) {
          await ensureUndocked(ctx);

          const jetResp = await bot.exec("jettison", {
            item_id: fuelItem.itemId,
            quantity: fuelItem.quantity,
          });
          // Check for battle notifications after jettison
          if (await checkBattleAfterCommand(ctx, jetResp.notifications, "jettison", battleState)) {
            ctx.log("combat", "Battle detected during jettison - fleeing!");
            continue;
          }

          if (jetResp.error) {
            ctx.log("error", `Jettison failed: ${jetResp.error.message}`);
          } else {
            ctx.log("rescue", `✓ Jettisoned ${fuelItem.quantity}x ${fuelItem.name} for ${player.username}`);
          }
        } else {
          ctx.log("error", "No fuel cells available for delivery");
        }
      }
    }

    // ── Mission complete — return home ──
    ctx.log("rescue", `=== Rescue mission complete ===`);

    // ── Return to home system/ station ──
    // Check if we need to return home: either in different system, or at home system but not at home station
    const atHomeSystem = normalizeSystemName(bot.system) === normalizeSystemName(homeSystem);
    const atHomeStation = settings.homeStation && bot.poi === settings.homeStation.split("|")[1];
    const needsToReturnHome = !homeSystem || !atHomeSystem || !atHomeStation;
    
      if (needsToReturnHome && homeSystem) {
        yield "return_home";

        if (!atHomeSystem) {
          ctx.log("rescue", `Returning to home system ${homeSystem}...`);
          await ensureUndocked(ctx);
          const safetyOpts = { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: 30, skipBlacklist: settings.ignoreBlacklist };
          const arrived = await navigateToSystem(ctx, homeSystem, safetyOpts);
          if (!arrived) {
            ctx.log("error", `Failed to return to home system ${homeSystem}`);
          } else {
            await bot.refreshLocation();
            ctx.log("rescue", `✓ Arrived at home system ${homeSystem} (confirmed: ${bot.system})`);
          }
        } else {
          ctx.log("rescue", `At home system ${homeSystem} - going to home station...`);
          await ensureUndocked(ctx);
        }

        // Travel to the configured home station (or nearest station if none is
        // configured) and dock so the bot is safe and refueled.
        await travelToHomeStationOrDockAnywhere(ctx, settings, homeSystem, homeStation, battleState);

        continue;
      }
    
    if (!homeSystem) {
      ctx.log("warn", "No home system set — skipping return home");
    } else {
      ctx.log("rescue", `At home station ${settings.homeStation || homeSystem}`);
    }

    // ── Dock and refuel self (fallback if not already docked at station) ──
    yield "self_refuel";
    await ensureDocked(ctx);

    // Refuel after mission - but only if below threshold
    await bot.refreshShip();
    const fuelAfterMission = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
    if (fuelAfterMission < settings.refuelThreshold) {
      ctx.log("rescue", `Fuel at ${fuelAfterMission}% — refueling to threshold (${settings.refuelThreshold}%)...`);
      const refuelResp = await bot.exec("refuel");
      if (refuelResp.error) {
        ctx.log("error", `Refuel failed: ${refuelResp.error.message}`);
        await ensureFueled(ctx, settings.refuelThreshold);
      } else {
        await bot.refreshShip();
        const fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
        ctx.log("rescue", `Fuel: ${fuelPct}% (${bot.fuel}/${bot.maxFuel})`);
      }
    } else {
      ctx.log("rescue", `Fuel at ${fuelAfterMission}% — above threshold, no need to refuel`);
    }

    await bot.refreshLocation();
    await bot.refreshShip();
    logStatus(ctx);

    ctx.log("rescue", `✓ Bot is docked and ready for next mission`);

    // Clear routine params after completion
    (bot as unknown as Record<string, unknown>).routineParams = undefined;
    
    // Exit the routine
    return;
  }
};

// ── MaydayRescue routine ────────────────────────────────────

/**
 * MaydayRescue routine — automatically responds to MAYDAY emergency chat messages.
 *
 * 1. Monitor MAYDAY queue for emergency rescue requests
 * 2. Validate request (fuel < 25% to avoid ambushes)
 * 3. Calculate route and send AI-generated "on my way" message
 * 4. Navigate to stranded pilot's location
 * 5. Refuel them using refuel command (if pump installed) or fuel cells
 * 6. Send AI-generated "rescue complete" message
 * 7. Return home and refuel
 * 8. Continue monitoring for next MAYDAY
 */
export const maydayRescueRoutine: Routine = async function* (ctx: RoutineContext) {
  const { bot } = ctx;

  await bot.refreshLocation();
  const settings = getRescueSettings();
  const { homeSystem, homeStation } = getHomeBaseForRescueType('maydayRescue', bot.system);

  await enableRescueCloak(ctx, settings);

  // ── MAYDAY enable gate ──
  // If MAYDAY rescue is disabled in settings, this dedicated routine does
  // nothing (it exists solely to answer distress calls).
  if (!isMaydayRescueEnabledSetting()) {
    ctx.log("mayday", `📴 MAYDAY rescue DISABLED in settings - this routine will idle`);
    while (bot.state === "running") {
      await ctx.sleep(30000);
    }
    return;
  }

  if (homeSystem) {
    ctx.log("system", `Home base configured: ${homeSystem}`);
  } else {
    ctx.log("warn", "No home base configured — will use starting system as home");
  }

  ctx.log("rescue", "🚨 MaydayRescue bot online — monitoring emergency channel for distress calls...");

  // Clear MAYDAY queue on startup (ignore old messages from chat history backlog)
  clearMaydayQueue();
  ctx.log("rescue", `🗑️ Cleared MAYDAY queue - ignoring old chat history`);

  const aiChatService = (globalThis as any).aiChatService;

  // Log category for this routine (always "mayday" since it's MAYDAY-specific)
  const logCategory = "mayday";

  while (bot.state === "running") {
    // ── Death recovery ──
    const alive = await detectAndRecoverFromDeath(ctx);
    if (!alive) { await ctx.sleep(30000); continue; }

    // ── Battle check ──
    if (await checkAndFleeFromBattle(ctx, "mayday_rescue")) {
      await ctx.sleep(5000);
      continue;
    }

    // ── Elect the cross-client MAYDAY primary (cached per TTL) ── it is what
    // stops the 3 separate clients each answering the same MAYDAY.
    await refreshMaydayPrimary(ctx);

    // ── Battle state tracking (per-cycle initialization) ──
    const battleState: BattleState = {
      inBattle: false,
      battleId: null,
      battleStartTick: null,
      lastHitTick: null,
      isFleeing: false,
    };

    // ── Rescue session recovery ──
    const activeSession = getActiveRescueSession(bot.username);
    let recoveredSession: RescueSession | null = null;
    if (activeSession && activeSession.isMayday) {
      ctx.log("mayday", `Found incomplete MAYDAY rescue session: ${activeSession.targetUsername} at ${activeSession.targetSystem}/${activeSession.targetPoi} (${activeSession.state})`);
      recoveredSession = activeSession;
      ctx.log("mayday", `Resuming MAYDAY rescue for ${activeSession.targetUsername} (state: ${activeSession.state})`);
    }

    // ── Handle recovered session ──
    let mayday: MaydayRequest | null = null;
    if (recoveredSession) {
      // Reconstruct mayday from session (cross-client: one of our own bots on
      // another client can be the MAYDAY sender)
      const fleet = await getTrackingFleet(ctx);
      const targetBot = fleet.find(b => b.username === recoveredSession.targetUsername);
      const fuelPct = targetBot ? (targetBot.maxFuel > 0 ? Math.round((targetBot.fuel / targetBot.maxFuel) * 100) : 100) : 0;
      
      mayday = {
        sender: recoveredSession.targetUsername,
        system: recoveredSession.targetSystem,
        poi: recoveredSession.targetPoi,
        fuelPct,
        timestamp: Date.now(),
        currentFuel: targetBot?.fuel || 0,
        maxFuel: targetBot?.maxFuel || 100,
        rawMessage: "",
      };

      // Skip to appropriate phase based on session state
      if (recoveredSession.state === "navigating" || recoveredSession.state === "at_system") {
        ctx.log("mayday", `Session state '${recoveredSession.state}' - navigating to ${recoveredSession.targetSystem}...`);
      } else if (recoveredSession.state === "traveling_to_poi" || recoveredSession.state === "at_poi") {
        ctx.log("mayday", `Session state '${recoveredSession.state}' - at system, proceeding to POI...`);
        bot.system = recoveredSession.targetSystem;
        bot.poi = recoveredSession.targetPoi;
      } else if (recoveredSession.state === "delivering_fuel") {
        ctx.log("mayday", `Session state '${recoveredSession.state}' - at POI, proceeding to fuel delivery...`);
        bot.system = recoveredSession.targetSystem;
        bot.poi = recoveredSession.targetPoi;
      }
      
      ctx.log("mayday", `Resuming MAYDAY rescue for ${mayday.sender} at ${mayday.system}/${mayday.poi}`);
    }

    // ── Check for pending MAYDAY requests (only if not resuming) ──
    if (!recoveredSession) {
      yield "scan_mayday";
      const nextMayday = getNextMayday();

      if (!nextMayday) {
        // No pending MAYDAYs - idle and wait
        ctx.log("mayday", "No pending MAYDAY requests - standing by...");
        yield "idle";
        await ctx.sleep(10000); // Check every 10 seconds
        continue;
      }

      ctx.log("mayday", `🚨 MAYDAY received: ${nextMayday.sender} at ${nextMayday.system}/${nextMayday.poi} (${nextMayday.fuelPct}% fuel)`);

      // ── PRIMARY MAYDAY BOT CHECK ──
      const isMaydayRescuePrimary = isPrimaryMaydayRescueBot(bot.username);
      if (!isMaydayRescuePrimary) {
        ctx.log("mayday", `📡 Not primary MAYDAY rescue bot (elected primary: ${crossClientMaydayPrimary || settings.maydayRescueBot || 'none configured'}) - ignoring this MAYDAY`);
        markMaydayHandled(nextMayday);
        continue;
      }

      // ── IMMEDIATE DUPLICATE CHECK: Prevent rapid-fire spam ──
      // This MUST happen first, before any other processing, to prevent MASS SPAM
      // when multiple MAYDAY messages arrive in quick succession
      if (isMaydayDuplicate(bot.username, nextMayday.sender, nextMayday.system, nextMayday.poi)) {
        ctx.log("mayday", `⚠️ Ignoring MAYDAY from ${nextMayday.sender} - duplicate detected (1-hour cooldown)`);
        markMaydayHandled(nextMayday);
        continue;
      }
      
      // ── DECLINED MAYDAY CHECK: Prevent spam for already-declined rescues ──
      // This prevents the bot from sending multiple decline messages for the same MAYDAY
      if (isMaydayDeclined(nextMayday.sender, nextMayday.system, nextMayday.poi)) {
        ctx.log("mayday", `⚠️ Ignoring MAYDAY from ${nextMayday.sender} - previously declined (1-hour cooldown)`);
        markMaydayHandled(nextMayday);
        continue;
      }
      
      // Mark as received IMMEDIATELY to catch subsequent rapid duplicates
      markMaydayReceived(nextMayday.sender, nextMayday.system, nextMayday.poi);
      ctx.log("mayday_debug", `📝 MAYDAY from ${nextMayday.sender} marked as received (1-hour cooldown active)`);

      // ── Validate MAYDAY ──
      // Check if sender is a known player (from playerNames.json)
      const knownPlayer = isKnownPlayer(nextMayday.sender);
      
      if (!knownPlayer) {
        // Unknown sender - skip this MAYDAY (possible ambush)
        ctx.log("mayday", `⚠️ Ignoring MAYDAY from ${nextMayday.sender} - not a known player (possible ambush)`);
        markMaydayHandled(nextMayday);
        continue;
      }
      
      ctx.log("mayday", `✓ Sender ${nextMayday.sender} is a KNOWN player — responding to MAYDAY`);

      // ── MAYDAY FUEL CHECK: Verify sender's fuel is below threshold ──
      // Prevents wasting fuel on players who aren't actually in distress (potential ambushes)
      if (nextMayday.fuelPct > settings.maydayFuelThreshold) {
        ctx.log("mayday", `⚠️ Ignoring MAYDAY from ${nextMayday.sender} - fuel too high (${nextMayday.fuelPct}% > ${settings.maydayFuelThreshold}% threshold)`);
        markMaydayHandled(nextMayday);
        continue;
      }
      ctx.log("mayday", `✓ Fuel check passed: ${nextMayday.fuelPct}% <= ${settings.maydayFuelThreshold}% threshold`);

      // ── WORMHOLE POI CHECK: Decline MAYDAYs at wormhole entrances/exits ──
      // These require an anomaly detector to locate (hidden until surveyed) and
      // the rescue bot will not have discovered THIS particular wormhole, so travel
      // to the POI will fail. Decline early and inform the player we can't reach them.
      if (nextMayday.poi && isWormholeEntranceOrExit(nextMayday.poi, nextMayday.system)) {
        ctx.log("mayday", `⚠️ Declining MAYDAY from ${nextMayday.sender} - target at wormhole POI "${nextMayday.poi}" (requires anomaly detector; unreachable by this rescue bot)`);
        markMaydayDeclined(nextMayday.sender, nextMayday.system, nextMayday.poi);
        if (!settings.disablePrivateMessages) {
          const aiChatService = (globalThis as any).aiChatService;
          if (aiChatService && typeof aiChatService.sendPrivateMessage === "function") {
            try {
              await aiChatService.sendPrivateMessage(ctx.bot, nextMayday.sender, {
                situation: `YOU ARE DECLINING THIS MAYDAY RESCUE REQUEST. You will NOT be responding to their distress call.

REASON FOR DECLINE: Their location (${nextMayday.system}/${nextMayday.poi}) is at a wormhole entrance or exit. These POIs are hidden until surveyed with an anomaly detector and are only reliably accessible to ships that personally discovered them. This rescue bot has not surveyed that wormhole, so you physically cannot reach them.

WHAT TO SAY: Send a brief, polite message explaining that you cannot respond to their MAYDAY because their location is at a wormhole entrance or exit that requires a special detector to find, and you have not discovered it yourself. Tell them you're sorry but you cannot get to that location. Do NOT promise to come rescue them. Do NOT mention your own fuel level - their fuel level is what's critical, not yours.

IMPORTANT: This is a HARD DECLINE. You are NOT coming to rescue them. Make this clear in your message.`,
                currentSystem: ctx.bot.system,
                targetSystem: nextMayday.system,
                phase: "declined",
                jumps: undefined,
                fuelRefueled: undefined,
                playerFuelPct: undefined,
              });
              ctx.log("mayday", `📧 Sent MAYDAY decline message to ${nextMayday.sender} (wormhole POI)`);
            } catch (e) {
              ctx.log("warn", `Failed to send MAYDAY decline message: ${e}`);
            }
          }
        } else {
          ctx.log("mayday", `🔇 Private message disabled - skipping decline message to ${nextMayday.sender} (wormhole POI)`);
        }
        markMaydayHandled(nextMayday);
        continue;
      }

      // ── RESCUE BLACKBOOK: Check if we should rescue this player ──
      const ghostThresholdOverride = normalizeSystemName(nextMayday.system) === normalizeSystemName(bot.system) ? Infinity : settings.ghostThreshold;
      const rescueDecision = shouldRescuePlayer(nextMayday.sender, ghostThresholdOverride);
      if (!rescueDecision.shouldRescue) {
        ctx.log("mayday", `⚠️ Ignoring MAYDAY from ${nextMayday.sender} - ${rescueDecision.reason}`);
        // Check if decline is due to ghost threshold
        const record = getPlayerRecord(nextMayday.sender);
        if (record.ghostCount >= settings.ghostThreshold) {
          ctx.log("mayday", `🚫 ${nextMayday.sender} is blacklisted due to ${record.ghostCount} ghost incidents (threshold: ${settings.ghostThreshold})`);
          ctx.log("mayday", `📢 "if you wish to have your MAYDAY blacklist reviewed, please ask the BUSY represenative on the SpaceMolt Discord channel. Thank You."`);
        }
        markMaydayHandled(nextMayday);
        continue;
      }
      ctx.log("mayday", `✓ BlackBook check passed: ${rescueDecision.reason}`);

      // Record rescue request for blackbook tracking
      recordRescueRequest(nextMayday.sender);

      mayday = nextMayday;

      // ── PIRATE TRAP CHECK ──
      const trapCheck = await checkOwnBotMaydayPirateTrap(ctx, mayday, settings);
      if (trapCheck.isTrap) {
        ctx.log("mayday", `🚨 PIRATE TRAP DETECTED: ${trapCheck.reason}`);

        // Notify our own bot that their name was used as bait
        if (!settings.disablePrivateMessages && aiChatService && typeof aiChatService.sendPrivateMessage === "function") {
          try {
            await aiChatService.sendPrivateMessage(bot, mayday.sender, {
              situation: `YOUR NAME WAS JUST USED AS BAIT FOR A PIRATE TRAP. Someone sent a MAYDAY distress call using your name "${mayday.sender}", claiming you are stranded at ${mayday.system}/${mayday.poi}. But our live fleet data shows you are at a different location — this is a pirate false-flag operation to lure rescuers into an ambush. Do NOT go to that location. Stay safe!`,
              currentSystem: bot.system,
              targetSystem: mayday.system,
              phase: "trap_detected",
              jumps: undefined,
              playerFuelPct: undefined,
              fuelRefueled: undefined,
            });
            ctx.log("mayday", `📧 Sent pirate trap warning to ${mayday.sender}`);
          } catch (e) {
            ctx.log("warn", `Failed to send pirate trap warning to ${mayday.sender}: ${e}`);
          }
        } else {
          ctx.log("mayday", `🔇 Private message disabled - skipping trap warning to ${mayday.sender}`);
        }

        markMaydayHandled(mayday);

        // Cancel movement — do NOT go to the pirate trap. Return home instead.
        yield "return_home";
        ctx.log("mayday", `🏠 Aborting rescue and returning to home base instead of responding to pirate trap MAYDAY from ${mayday.sender}`);

        const atHomeSystem = homeSystem && normalizeSystemName(bot.system) === normalizeSystemName(homeSystem);
        if (!atHomeSystem && homeSystem) {
          await ensureUndocked(ctx);
          const safetyOpts = { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: 30, skipBlacklist: settings.ignoreBlacklist };
          const arrived = await navigateToSystem(ctx, homeSystem, safetyOpts);
          if (!arrived) {
            ctx.log("error", `Failed to return to home system ${homeSystem} after pirate trap detection`);
          } else {
            await bot.refreshLocation();
            ctx.log("mayday", `✓ Arrived at home system ${homeSystem} (confirmed: ${bot.system})`);
          }
        } else {
          ctx.log("mayday", `At home system ${homeSystem} - going to home station...`);
          await ensureUndocked(ctx);
        }

        await travelToHomeStationOrDockAnywhere(ctx, settings, homeSystem, homeStation, battleState);
        await ctx.sleep(5000);
        continue;
      }

    }

    // mayday is guaranteed to be set at this point (either from recovery or fresh)
    if (!mayday) {
      await ctx.sleep(5000);
      continue;
    }

    ctx.log("mayday", `✓ MAYDAY validated - launching rescue mission for ${mayday.sender}`);

    // ── Check for Refueling Pump ──
    const hasPump = await hasRefuelingPump(ctx);
    if (!hasPump) {
      ctx.log("mayday", "⚠️ Refueling Pump not installed - will use fuel cell delivery method");
    }

    // ── Ensure we have enough fuel ──
    yield "self_check";
    await bot.refreshShip();
    await bot.refreshLocation();
    logStatus(ctx);

    if (hasPump) {
      const minFuelForTransfer = Math.round(bot.maxFuel * (settings.refuelThreshold / 100)) + 100;
      if (bot.fuel < minFuelForTransfer) {
        ctx.log("mayday", "Insufficient fuel for transfer - refueling self first...");
        const fueled = await ensureFueled(ctx, settings.refuelThreshold);
        if (!fueled) {
          ctx.log("error", "Cannot refuel self - cannot respond to MAYDAY");
          await ctx.sleep(30000);
          continue;
        }
      }
    }

    // ── Calculate route and send "on my way" message ──
    let jumpsToTarget = 0;
    let estimatedFuel = 0;

    if (mayday.system && mayday.system !== bot.system) {
      try {
        const routeResp = await bot.exec("find_route", { target_system: mayday.system });
        if (!routeResp.error && routeResp.result) {
          const route = routeResp.result as Record<string, unknown>;
          jumpsToTarget = (route.total_jumps as number) || 0;
          estimatedFuel = (route.estimated_fuel as number) || 0;
          ctx.log("mayday", `Route calculated: ${jumpsToTarget} jumps, ~${estimatedFuel} fuel`);
        }
      } catch (e) {
        ctx.log("warn", `Could not calculate route: ${e}`);
      }
    }

    // ── Check jump limit ──
    let maxJumps = settings.maydayMaxJumps;
    
    if (maxJumps > 0 && jumpsToTarget > maxJumps) {
      ctx.log("mayday", `⚠️ MAYDAY too far: ${jumpsToTarget} jumps (max: ${maxJumps}) - ignoring`);
      markMaydayDeclined(mayday.sender, mayday.system, mayday.poi);
      markMaydayHandled(mayday);
      await ctx.sleep(5000);
      continue;
    }
    
    ctx.log("mayday", `✓ Jump check passed: ${jumpsToTarget} jumps (limit: ${maxJumps})`);

    // ── CROSS-PROCESS MAYDAY CLAIM LOCK: ensure only this bot launches the MAYDAY ──
    // Defers to any other bot that already claimed this distress call, so the
    // dedicated MAYDAY bot and a backup rescue bot cannot both fly out to it.
    if (!tryClaimMayday(mayday.sender, mayday.system, mayday.poi, bot.username)) {
      const holder = getMaydayLockHolder(mayday.sender, mayday.system, mayday.poi);
      ctx.log("mayday", `🤝 MAYDAY from ${mayday.sender} already claimed by ${holder || 'another bot'} — yielding to avoid both bots going out`);
      markMaydayHandled(mayday);
      await ctx.sleep(5000);
      continue;
    }

    // ── Create rescue session if starting new mission ──
    if (!recoveredSession) {
      const session: RescueSession = {
        sessionId: `${bot.username}_${Date.now()}`,
        botUsername: bot.username,
        targetUsername: mayday.sender,
        targetSystem: mayday.system,
        targetPoi: mayday.poi || "unknown",
        isMayday: true,
        jumpsCompleted: 0,
        totalJumps: jumpsToTarget,
        startedAt: new Date().toISOString(),
        lastUpdatedAt: new Date().toISOString(),
        state: "navigating",
      };
      await startRescueSession(session);
      releaseMayday(mayday.sender, mayday.system, mayday.poi, bot.username);
      ctx.log("mayday", `Created MAYDAY rescue session for ${mayday.sender}`);
    }

    // Send AI-generated "on my way" message via private chat
    if (!settings.disablePrivateMessages) {
      if (aiChatService && typeof aiChatService.sendPrivateMessage === "function") {
        try {
          const result = await aiChatService.sendPrivateMessage(bot, mayday.sender, {
            situation: `You are responding to their MAYDAY distress call. You are coming to rescue them with fuel. You have accepted their MAYDAY and are en route to their location.

IMPORTANT: You ARE coming to rescue them. This is a rescue confirmation, not a decline. The player's fuel level is ${mayday.fuelPct}% - they are in critical condition and need immediate help.`,
            currentSystem: bot.system,
            targetSystem: mayday.system,
            phase: "en_route",
            jumps: jumpsToTarget > 0 ? jumpsToTarget : undefined,
            playerFuelPct: mayday.fuelPct,
            fuelRefueled: undefined,
          });
          if (result.ok) {
            ctx.log("mayday", `✓ Sent "on my way" private message to ${mayday.sender}`);
          } else {
            ctx.log("warn", `Private message to ${mayday.sender} failed: ${result.error}`);
          }
        } catch (e) {
          ctx.log("warn", `AI message failed: ${e}`);
        }
      }
    } else {
      ctx.log("mayday", `🔇 Private message disabled - skipping "on my way" message to ${mayday.sender}`);
    }

    // ── Navigate to target system ──
    yield "navigate_to_target";
    await ensureUndocked(ctx);

    if (mayday.system && mayday.system !== bot.system) {
      ctx.log("mayday", `Jumping to ${mayday.system}...`);
      const safetyOpts = { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: 30, skipBlacklist: settings.ignoreBlacklist || settings.dontRejectMaydaysInBlacklistSystems };
      const arrived = await navigateToSystem(ctx, mayday.system, safetyOpts);
      if (!arrived) {
        ctx.log("error", `Could not reach ${mayday.system} - MAYDAY response failed`);
        if (recoveredSession || getActiveRescueSession(bot.username)) {
          await failRescueSession(bot.username, "Could not reach target system");
        }
        markMaydayHandled(mayday);
        await ctx.sleep(5000);
        continue;
      }
      // Update session state after successful navigation
      if (recoveredSession || getActiveRescueSession(bot.username)) {
        await updateRescueSession(bot.username, { state: "at_system" });
      }

      // Send halfway message to let player know we're on the way
      if (!settings.disablePrivateMessages) {
        if (aiChatService && typeof aiChatService.sendPrivateMessage === "function") {
          try {
            const result = await aiChatService.sendPrivateMessage(bot, mayday.sender, {
              situation: `You are halfway through the rescue mission. You have reached the target system (${mayday.system}) and are now traveling to their location. Continue waiting for rescue - help is on the way.`,
              currentSystem: bot.system,
              targetSystem: mayday.system,
              phase: "arrived",
              jumps: undefined,
              playerFuelPct: mayday.fuelPct,
              fuelRefueled: undefined,
            });
            if (result.ok) {
              ctx.log("mayday", `✓ Sent halfway message to ${mayday.sender}`);
            } else {
              ctx.log("warn", `Halfway message to ${mayday.sender} failed: ${result.error}`);
            }
          } catch (e) {
            ctx.log("warn", `Halfway message failed: ${e}`);
          }
        }
      } else {
        ctx.log("mayday", `🔇 Private message disabled - skipping halfway message to ${mayday.sender}`);
      }
    }

    if (bot.state !== "running") break;

    // ── Travel to target POI ──
    yield "travel_to_target";
    
    // CRITICAL: Refresh target's current position from fleet status after arriving at system
    // (cross-client — a fleet bot that sent the MAYDAY may live on another client)
    const fleet = await getTrackingFleet(ctx);
    const targetBot = fleet.find(b => b.username === mayday.sender);
    if (targetBot) {
      const oldSystem = mayday.system;
      const oldPoi = mayday.poi;
      mayday.system = targetBot.system || mayday.system;
      mayday.poi = targetBot.poi || mayday.poi;
      if (oldSystem !== mayday.system || oldPoi !== mayday.poi) {
        ctx.log("mayday", `📍 MAYDAY target position updated after arrival: ${oldSystem}/${oldPoi} -> ${mayday.system}/${mayday.poi}`);
      }
    }
    
    ctx.log("mayday", `Traveling to ${mayday.poi}...`);
    const travelResp = await bot.exec("travel", { target_poi: mayday.poi });
    // Check for battle notifications after travel
    if (await checkBattleAfterCommand(ctx, travelResp.notifications, "travel", battleState)) {
      ctx.log("combat", "Battle detected while traveling to POI - fleeing!");
      continue;
    }
    if (travelResp.error && !travelResp.error.message.includes("already")) {
      ctx.log("error", `Travel failed: ${travelResp.error.message}`);
    }
    bot.poi = mayday.poi;
    // Update session state after traveling to POI
    if (recoveredSession || getActiveRescueSession(bot.username)) {
      await updateRescueSession(bot.username, { state: "at_poi" });
    }

    // ── Find and refuel target ──
    yield "scan_target";
    ctx.log("mayday", `Scanning for ${mayday.sender}...`);

    // Update session state before fuel delivery
    if (recoveredSession || getActiveRescueSession(bot.username)) {
      await updateRescueSession(bot.username, { state: "delivering_fuel" });
    }

    const nearbyResp = await bot.exec("get_nearby");
    // Check for battle notifications after get_nearby
    if (await checkBattleAfterCommand(ctx, nearbyResp.notifications, "get_nearby", battleState)) {
      ctx.log("combat", "Battle detected during scan - fleeing!");
      return;
    }
    let targetPlayerId: string | null = null;
    let targetFuelBefore = 0;

    if (!nearbyResp.error && nearbyResp.result) {
      // Track player names from nearby scan
      bot.trackNearbyPlayers(nearbyResp.result);

      // Check for pirates and flee if detected (cloaked ships ignore pirates)
      if (!(getRescueSettings().ignorePirateFleeWhenCloaked !== false && bot.isCloaked)) {
        const { checkAndFleeFromPirates } = await import("./common.js");
        const fled = await checkAndFleeFromPirates(ctx, nearbyResp.result);
        if (fled) {
          ctx.log("error", "Pirates detected - had to flee, rescue aborted");
          return;
        }
      }

      const data = nearbyResp.result as Record<string, unknown>;
      const players = Array.isArray(data.players) ? data.players :
                      Array.isArray(data.nearby) ? data.nearby :
                      Array.isArray(data.ships) ? data.ships : [];

      for (const p of players as Array<Record<string, unknown>>) {
        const playerId = (p.player_id as string) || (p.id as string);
        const username = (p.username as string) || (p.name as string);
        const fuelNow = (p.fuel_now as number) || (p.fuel as number) || 0;
        if (username && username.toLowerCase() === mayday.sender.toLowerCase()) {
          targetPlayerId = playerId;
          targetFuelBefore = fuelNow;
          break;
        }
      }
    }

    // ── Refuel target ──
    yield "transfer_fuel";
    let fuelTransferred = 0;

    if (targetPlayerId) {
      if (hasPump) {
        // Direct refuel using refuel command
        ctx.log("mayday", `Refueling ${mayday.sender}...`);

        // Calculate maximum fuel to deliver (capped by setting)
        const rescueSettings = getRescueSettings();
        const maxDeliverable = Math.min(Math.floor(bot.fuel / 3), rescueSettings.maxFuelDelivery);
        ctx.log("mayday", `Calculated max fuel to deliver: ${maxDeliverable} (1/3 of ${bot.fuel}, capped at ${rescueSettings.maxFuelDelivery})`);

const refuelResp = await refuelTargetWithDecloak(ctx, mayday.sender, targetPlayerId, maxDeliverable);
        // Check for battle notifications after refuel
        if (await checkBattleAfterCommand(ctx, refuelResp.notifications, "refuel", battleState)) {
          ctx.log("combat", "Battle detected during fuel transfer - fleeing!");
          continue;
        }

if (refuelResp.error) {
          ctx.log("error", `Refuel failed: ${refuelResp.error.message}`);
        } else {
          const result = refuelResp.result as Record<string, unknown> | undefined;
          if (result) {
            const fuelDelta = result.fuel as number || result.quantity as number || 0;
            const targetFuelNow = result.target_fuel_now as number || result.target_fuel as number || 0;
            fuelTransferred = Math.abs(fuelDelta);
            ctx.log("mayday", `✓ Transferred ${fuelTransferred} fuel to ${mayday.sender}`);
            ctx.log("mayday", `  Their fuel: ${targetFuelNow}`);
          }
        }
      } else {
        // Fallback: jettison fuel cells
        ctx.log("mayday", `No Refueling Pump - jettisoning fuel cells for ${mayday.sender}...`);
        await ensureDocked(ctx);
        await collectFromStorage(ctx);
        await bot.refreshCargo();
        const fuelItem = bot.inventory.find(i =>
          i.itemId.includes("fuel_cell") || i.itemId.includes("fuel") || i.itemId.includes("energy_cell")
        );
        if (fuelItem && fuelItem.quantity > 0) {
          await ensureUndocked(ctx);
          const jetResp = await bot.exec("jettison", {
            item_id: fuelItem.itemId,
            quantity: fuelItem.quantity,
          });
          // Check for battle notifications after jettison
          if (await checkBattleAfterCommand(ctx, jetResp.notifications, "jettison", battleState)) {
            ctx.log("combat", "Battle detected during jettison - fleeing!");
            continue;
          }
          if (jetResp.error) {
            ctx.log("error", `Jettison failed: ${jetResp.error.message}`);
          } else {
            fuelTransferred = fuelItem.quantity * 10; // Approximate fuel value
            ctx.log("mayday", `✓ Jettisoned ${fuelItem.quantity}x ${fuelItem.name} for ${mayday.sender}`);
          }
        }
      }
    } else {
      ctx.log("warn", `Could not find ${mayday.sender} at location - they may have left or it was a false MAYDAY`);
    }

    // Send AI-generated "rescue complete" message
    if (!settings.disablePrivateMessages) {
      if (aiChatService && typeof aiChatService.sendPrivateMessage === "function") {
        try {
          const result = await aiChatService.sendPrivateMessage(bot, mayday.sender, {
            situation: fuelTransferred > 0
              ? `You have ALREADY successfully refueled the stranded pilot - the rescue is finished. They are now safe and can continue their journey. You transferred ${fuelTransferred} fuel units to them.`
              : `You arrived to help but couldn't provide fuel. You did your best to assist and the attempt is over.`,
            currentSystem: mayday.system,
            targetSystem: mayday.system,
            phase: fuelTransferred > 0 ? "completed" : "cancelled",
            fuelRefueled: fuelTransferred > 0 ? fuelTransferred : undefined,
            playerFuelPct: undefined, // Don't pass player fuel - confuses LLM about whose fuel it is
          });
          if (result.ok) {
            ctx.log("mayday", `✓ Sent "rescue complete" private message to ${mayday.sender}`);
          } else {
            ctx.log("warn", `Private message to ${mayday.sender} failed: ${result.error}`);
          }
        } catch (e) {
          ctx.log("warn", `AI completion message failed: ${e}`);
        }
      }
    } else {
      ctx.log("mayday", `🔇 Private message disabled - skipping rescue complete message to ${mayday.sender}`);
    }

    // Mark MAYDAY as handled
    markMaydayHandled(mayday);
    ctx.log("mayday", `=== MAYDAY response complete for ${mayday.sender} ===`);

    // Refresh status before returning home
    await bot.refreshLocation();
    ctx.log("mayday", `Current location: ${bot.system}, Home: ${homeSystem || "not set"}`);

    // ── Return home ──
    // Check if we need to return home: either in different system, or at home system but not at home station
    const atHomeSystem = normalizeSystemName(bot.system) === normalizeSystemName(homeSystem);
    const atHomeStation = homeStation && bot.poi === homeStation.split("|")[1];
    const needsToReturnHome = !homeSystem || !atHomeSystem || !atHomeStation;
    
      if (needsToReturnHome && homeSystem) {
        yield "return_home";

        if (!atHomeSystem) {
          ctx.log("mayday", `Returning to home system ${homeSystem}...`);
          await ensureUndocked(ctx);
          const safetyOpts = { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: 30, skipBlacklist: settings.ignoreBlacklist };
          const arrived = await navigateToSystem(ctx, homeSystem, safetyOpts);
          if (!arrived) {
            ctx.log("error", `Failed to return to home system ${homeSystem}`);
          } else {
            await bot.refreshLocation();
            ctx.log("mayday", `✓ Arrived at home system ${homeSystem} (confirmed: ${bot.system})`);
          }
        } else {
          ctx.log("mayday", `At home system ${homeSystem} - going to home station...`);
          await ensureUndocked(ctx);
        }

        // Travel to the configured home station (or nearest station if none is
        // configured) and dock so the bot is safe and refueled.
        await travelToHomeStationOrDockAnywhere(ctx, settings, homeSystem, homeStation, battleState);

        // Update session state for return home
        if (recoveredSession || getActiveRescueSession(bot.username)) {
          await updateRescueSession(bot.username, { state: "returning_home" });
        }
        continue;
      }
    
    if (!homeSystem) {
      ctx.log("warn", "No home system set — skipping return home");
    } else {
      ctx.log("mayday", `At home station ${settings.homeStation || homeSystem}`);
    }

    // ── Dock and refuel self (fallback if not already docked at station) ──
    yield "self_refuel";
    await ensureDocked(ctx);

    // ── Complete the rescue session ──
    if (recoveredSession || getActiveRescueSession(bot.username)) {
      await completeRescueSession(bot.username);

      // Mark the queue entry as completed so the rescue is removed from the pending queue.
      const queue = getRescueQueue();
      const queuedRescue = queue.pending.find(r => r.targetUsername === mayday.sender);
      if (queuedRescue) {
        markRescueCompleted(queuedRescue.id);
        releaseRescueClaim(queuedRescue.id, bot.username);
        ctx.log("rescue", `📋 Marked ${mayday.sender} as completed in rescue queue`);
      }
    }

    await bot.refreshShip();
    const fuelAfterMission = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
    if (fuelAfterMission < settings.refuelThreshold) {
      ctx.log("mayday", `Fuel at ${fuelAfterMission}% — refueling to threshold (${settings.refuelThreshold}%)...`);
      const refuelResp = await bot.exec("refuel");
      if (refuelResp.error) {
        ctx.log("error", `Refuel failed: ${refuelResp.error.message}`);
        await ensureFueled(ctx, settings.refuelThreshold);
      } else {
        await bot.refreshShip();
        const fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
        ctx.log("mayday", `Fuel: ${fuelPct}% (${bot.fuel}/${bot.maxFuel})`);
      }
    } else {
      ctx.log("mayday", `Fuel at ${fuelAfterMission}% — above threshold, no need to refuel`);
    }

    await bot.refreshLocation();
    await bot.refreshShip();
    logStatus(ctx);
    ctx.log("mayday", "✓ Bot is docked and ready for next MAYDAY");

    // ── Ensure premium fuel reserve for emergency self-rescue ──
    // This prevents the endless rescue loop by keeping fuel cells for when WE run out
    yield "check_reserve";
    await ensurePremiumFuelReserve(ctx, settings.premiumFuelReserve);

    // Short cooldown before next scan
    await ctx.sleep(10000);
  }
};

/**
 * Look up a player's ID from their username.
 * Uses get_nearby to find players at the current location.
 */
async function findPlayerId(ctx: RoutineContext, username: string): Promise<string | null> {
  const { bot } = ctx;
  
  // First, check if we can get it from fleet status (extended fields)
  const fleet = ctx.getFleetStatus?.() || [];
  for (const member of fleet) {
    if (member.username === username) {
      // Check for player_id in extended fields
      const memberRecord = member as unknown as Record<string, unknown>;
      if (memberRecord.player_id && typeof memberRecord.player_id === 'string') {
        return memberRecord.player_id;
      }
    }
  }
  
  // Use get_nearby to find the player at current location
  try {
    const resp = await bot.exec("get_nearby");
    // Check for battle notifications after get_nearby
    if (await checkBattleAfterCommand(ctx, resp.notifications, "get_nearby")) {
      ctx.log("combat", "Battle detected during scan - fleeing!");
      return null;
    }
    if (!resp.error && resp.result) {
      // Check for pirates and flee if detected (cloaked ships ignore pirates)
      if (!(getRescueSettings().ignorePirateFleeWhenCloaked !== false && bot.isCloaked)) {
        const { checkAndFleeFromPirates } = await import("./common.js");
        const fled = await checkAndFleeFromPirates(ctx, resp.result);
        if (fled) {
          ctx.log("error", "Pirates detected - had to flee");
          return null;
        }
      }

      const data = resp.result as Record<string, unknown>;
      const players = Array.isArray(data.players) ? data.players :
                      Array.isArray(data.nearby) ? data.nearby :
                      Array.isArray(data.ships) ? data.ships :
                      [];

      for (const p of players as Array<Record<string, unknown>>) {
        const playerId = (p.player_id as string) || (p.id as string);
        const pUsername = (p.username as string) || (p.name as string);

        if (pUsername && pUsername.toLowerCase() === username.toLowerCase()) {
          ctx.log("rescue", `Found player ID for ${username}: ${playerId}`);
          return playerId;
        }
      }

      // If exact match not found, try fuzzy match
      ctx.log("warn", `Exact match not found for "${username}" — trying fuzzy match...`);
      for (const p of players as Array<Record<string, unknown>>) {
        const playerId = (p.player_id as string) || (p.id as string);
        const pUsername = ((p.username as string) || (p.name as string) || "").toLowerCase();

        if (pUsername.includes(username.toLowerCase()) || username.toLowerCase().includes(pUsername)) {
          ctx.log("rescue", `Fuzzy match found: ${pUsername} -> ${playerId}`);
          return playerId;
        }
      }

      // Fallback: return username when player ID cannot be found via get_nearby
      // This handles cloaked players who won't appear in nearby scans
      // The refuel command may accept username as target
      ctx.log("rescue", `Player ${username} not found in get_nearby scan (possibly cloaked) - using username as fallback target`);
      return username;
      }
  } catch (e) {
    ctx.log("warn", `Error getting nearby players: ${e}`);
  }

  ctx.log("warn", `Could not resolve player ID for ${username}`);
  return null;
}

// ── FuelRescue routine ──────────────────────────────────────

/**
 * FuelRescue routine — monitors fleet and rescues stranded bots:
 *
 * 1. Scan fleet status for bots with dangerously low fuel
 * 2. Buy fuel cells at nearest station (or use existing stock)
 * 3. Navigate to stranded bot's system
 * 4. Travel to stranded bot's POI
 * 5. If same station: send_gift credits. If in space: jettison fuel cells
 * 6. Scavenge loop on the stranded bot picks up the fuel cells
 * 7. Return to idle scanning
 */
  export const rescueRoutine: Routine = async function* (ctx: RoutineContext) {
    const { bot } = ctx;

    await bot.refreshLocation();

    // Determine this bot's primary rescue role so we can resolve the correct
    // per-type home base. We check the explicit bot-assignment fields directly
    // so a multi-role bot (e.g. credit+fleet) resolves to fleetRescue, and a
    // single-role bot (e.g. mayday-only) resolves to maydayRescue.
    const settings = getRescueSettings();
    const creditPrimary = settings.creditTopOffBot
      ? bot.username === settings.creditTopOffBot
      : false;
    const fleetPrimary = settings.fleetRescueBot
      ? bot.username === settings.fleetRescueBot
      : false;
    const maydayPrimary = settings.maydayRescueBot
      ? bot.username === settings.maydayRescueBot
      : false;

    ctx.log("rescue", `Role detection: creditPrimary=${creditPrimary} fleetPrimary=${fleetPrimary} maydayPrimary=${maydayPrimary} | creditBot=${settings.creditTopOffBot} fleetBot=${settings.fleetRescueBot} maydayBot=${settings.maydayRescueBot} | self=${bot.username}`);

    let homeBaseType: 'creditTopOff' | 'fleetRescue' | 'maydayRescue';
    if (maydayPrimary && !fleetPrimary) {
      homeBaseType = 'maydayRescue';
    } else if (fleetPrimary && !maydayPrimary) {
      homeBaseType = 'fleetRescue';
    } else if (creditPrimary && !fleetPrimary && !maydayPrimary) {
      homeBaseType = 'creditTopOff';
    } else {
      // Multi-role bot or no explicit assignment: default to fleetRescue home
      // for backward compatibility (the generic rescueRoutine handles all types).
      homeBaseType = 'fleetRescue';
    }
    const { homeSystem, homeStation } = getHomeBaseForRescueType(homeBaseType, bot.system);
    ctx.log("rescue", `Rescue role: ${homeBaseType} | home: ${homeSystem || bot.system}${homeStation ? '/' + homeStation.split('|')[1] : ''}`);

    // Enable cloaking if configured (always on when set). Cloaking un-docks the
    // ship; enableRescueCloak re-docks afterward when this bot runs credit
    // top-off so the background loop stays docked+cloaked (the server no longer
    // drains fuel for cloaked ships at a station).
     await enableRescueCloak(ctx, settings);

     // Elect a single credit top-off primary across all connected clients before
     // deciding whether this bot should run the credit top-off loop. Prevents
     // multiple bots/clients from running it concurrently (which double-tops).
     await refreshCreditTopOffPrimary(ctx);

     // Check if this bot should ONLY do credit top-off (no rescue operations)
    if (shouldOnlyCreditTopOff(bot.username)) {
      ctx.log("rescue", "💰 CREDIT TOP-OFF ONLY MODE: Fleet and MAYDAY bots are not assigned to this bot");
      ctx.log("rescue", "💰 Will ONLY perform credit top-off operations, skipping all rescue missions");
      
      // Start the credit top-off background loop and idle
      startCreditTopOffBackground(ctx, settings.creditTopOffAmount);
      
      try {
        while (bot.state === "running") {
          await ctx.sleep(30000);
        }
      } finally {
        stopCreditTopOffBackground();
      }
      return;
    }

  // ── Register cooperation handler for Bot Chat Channel coordination ──
  if (isCooperationEnabled()) {
    const cooperationHandler = (message: BotChatMessage) => {
      const result = processBotChatClaim(message);
      if (result.isClaim && result.claim) {
        // The claim is already recorded by processBotChatClaim via recordRescueClaim
        ctx.log("coop", `📥 Processed incoming rescue claim: ${result.claim.player} at ${result.claim.system} (${result.claim.jumps} jumps) by ${result.claim.botName}`);
      }
    };
    registerCooperationHandler(bot.username, cooperationHandler);
    ctx.log("coop", `📡 Registered cooperation handler for Bot Chat Channel coordination`);
  }
  
  if (homeSystem) {
    ctx.log("system", `Home base configured: ${homeSystem}`);
  } else {
    ctx.log("warn", "No home base configured — will use starting system as home");
  }

  ctx.log("system", "FuelRescue bot online — monitoring fleet and MAYDAY channel for stranded ships...");

  // Clear MAYDAY queue on startup (ignore old messages from chat history backlog)
  clearMaydayQueue();
  ctx.log("rescue", `🗑️ Cleared MAYDAY queue - ignoring old chat history`);

  // Track idle time when away from home (for auto-return feature)
  let idleStartTime = 0; // Timestamp when we started being idle
  const IDLE_RETURN_THRESHOLD_MS = 30000; // Return home after 30 seconds of idle time when away from home
  let isReturningIdle = false; // Track if we're returning home due to idle

  // Log if starting away from home
  const startedAwayFromHome = homeSystem && normalizeSystemName(bot.system) !== normalizeSystemName(homeSystem);
  if (startedAwayFromHome) {
    ctx.log("rescue", `⚠️ Bot started away from home (${bot.system} vs ${homeSystem}) — will return home after ${IDLE_RETURN_THRESHOLD_MS / 1000}s of idle time`);
  } else if (homeSystem) {
    ctx.log("rescue", `✓ Bot started at home base (${homeSystem})`);
  }

// ── Start background credit top-off loop (non-blocking) ──
    // Only the primary credit top-off bot should run this background loop
    if (isCreditTopOffEnabledFor(bot.username)) {
      startCreditTopOffBackground(ctx, settings.creditTopOffAmount);
    } else {
      ctx.log("rescue", `💰 Credit top-off ${settings.creditTopOffEnabled ? `not assigned to this bot (waiting for ${settings.creditTopOffBot || 'primary bot'})` : 'DISABLED in settings'} - not running credit distribution`);
    }

    // Log category - determined when target is selected
    let logCategory: string = "rescue";

  try {
  while (bot.state === "running") {
    // ── Death recovery ──
    const alive = await detectAndRecoverFromDeath(ctx);
    if (!alive) { await ctx.sleep(30000); continue; }

    // ── Battle check ──
    if (await checkAndFleeFromBattle(ctx, "rescue")) {
      await ctx.sleep(5000);
      continue;
    }

    // ── Battle state tracking (per-cycle initialization) ──
    const battleState: BattleState = {
      inBattle: false,
      battleId: null,
      battleStartTick: null,
      lastHitTick: null,
      isFleeing: false,
    };

    // ── Clean up expired rescue announcements ──
    cleanupExpiredAnnouncements();

    // ── Clean up expired MAYDAY pirate lockouts ──
    cleanupExpiredPirateLockouts();

    // ── Elect the cross-client MAYDAY primary (cached per TTL) ──
    // Resolves a single mayday-primary across every connected client so the
    // other rescue bots only step in on a surge (2+ pending MAYDAYs).
    await refreshMaydayPrimary(ctx);

    // ── Monitor faction chat for rescue announcements from other bots ──
    // This helps coordinate with other rescue bots to avoid duplicate responses
    try {
      const chatResp = await bot.exec("get_chat_history", { channel: "faction", limit: 20 });
      if (!chatResp.error && chatResp.result) {
        const r = chatResp.result as Record<string, unknown>;
        const msgs = (
          Array.isArray(chatResp.result) ? chatResp.result :
          Array.isArray(r.messages) ? r.messages :
          Array.isArray(r.history) ? r.history :
          []
        ) as Array<Record<string, unknown>>;

        for (const msg of msgs) {
          const content = (msg.content as string) || (msg.message as string) || "";
          const sender = (msg.sender as string) || (msg.username as string) || "";
          const ts = (msg.timestamp as number) || (msg.created_at as number) || Date.now();

          // Skip messages from self
          if (sender === bot.username) continue;

          const announcement = parseRescueAnnouncement(content, sender, ts * 1000);
          if (announcement) {
            recordRescueAnnouncement(announcement);
            ctx.log("rescue", `📡 Detected rescue announcement from ${sender}: ${announcement.targetName} at ${announcement.targetSystem}`);
          }
        }
      }
    } catch (e) {
      // Ignore errors - faction chat monitoring is optional
    }

    // ── RESCUE COOPERATION: Monitor private messages from partner bot ──
    // This enables coordination between our two rescue bots
    // Note: We can't poll private chat history (requires target_id), so we rely on real-time messages
    const coopSettings = getCooperationSettings();
    if (isCooperationEnabled() && coopSettings.enabled) {
      ctx.log("coop_debug", `Cooperation monitoring enabled (partner: ${coopSettings.partnerBotName})`);
    }

    // ── Check for MANUAL RESCUE requests (HIGHEST PRIORITY) ──
    const manualRescue = getNextManualRescue();
    let manualRescueTarget: RescueTarget | null = null;
    if (manualRescue) {
      ctx.log("rescue", `🎯 MANUAL RESCUE REQUEST: ${manualRescue.targetPlayer} at ${manualRescue.targetSystem}/${manualRescue.targetPOI}`);
      manualRescueTarget = {
        username: manualRescue.targetPlayer,
        system: manualRescue.targetSystem,
        poi: manualRescue.targetPOI,
        fuelPct: 0, // Unknown fuel level for manual rescue
        docked: false,
      };
      markManualRescueHandled(manualRescue);
      ctx.log("rescue", `✓ Manual rescue request accepted - will rescue ${manualRescue.targetPlayer}`);
    }

    // ── Rescue session recovery ──
    const activeSession = getActiveRescueSession(bot.username);
    let recoveredSession: RescueSession | null = null;
    if (activeSession && !manualRescueTarget) {
      ctx.log("rescue", `Found incomplete rescue session: ${activeSession.targetUsername} at ${activeSession.targetSystem}/${activeSession.targetPoi} (${activeSession.state})`);
      // Validate the session is still relevant. Use the cross-client fleet: a
      // remote client's bot is absent from the local list, and treating that as
      // "not in fleet" would drop a perfectly valid session.
      const fleet = await getTrackingFleet(ctx);
      const targetStillStranded = fleet.find(b => b.username === activeSession.targetUsername);
      
      if (targetStillStranded) {
        const recoverySettings = getRescueSettings();
        const recoveryThresholdPct = activeSession.isMayday ? recoverySettings.maydayFuelThreshold : recoverySettings.fuelThreshold;
        const fuelPct = targetStillStranded.maxFuel > 0 ? Math.round((targetStillStranded.fuel / targetStillStranded.maxFuel) * 100) : 100;
        if (!isNoLongerStranded(fuelPct, recoveryThresholdPct)) {
          // Target still needs help - resume the session
          recoveredSession = activeSession;
          ctx.log("rescue", `Resuming rescue mission for ${activeSession.targetUsername} (state: ${activeSession.state})`);
         } else {
           // Target has been refueled - clear the session
           ctx.log("rescue", `${activeSession.targetUsername} has been refueled (${fuelPct}%) - clearing session`);
           await failRescueSession(bot.username, "Target no longer needs rescue");
           // The target resolved their fuel situation, so clean up the queue entry
           // (otherwise it lingers in pending forever, blocking future re-queues).
           cleanupQueuedRescue(ctx, activeSession.targetUsername, bot.username, true, "target refueled during session recovery");
         }
       } else {
         // Target not in fleet - they may have logged off or session is stale
         ctx.log("rescue", `Target ${activeSession.targetUsername} not in fleet - clearing session`);
         await failRescueSession(bot.username, "Target not found in fleet");
         // Target is gone — clean up the queue entry so it doesn't accumulate.
         cleanupQueuedRescue(ctx, activeSession.targetUsername, bot.username, true, "target not in fleet during session recovery");
       }
    }

    const settings = getRescueSettings();

    // ── Determine log category early (needed for skipToReturnHome case) ──
    let logCategory: string = "rescue";

    // ── Handle recovered session or manual rescue ──
    let target: RescueTarget | null = null;
    let isMaydayTarget = false;
    let isManualRescueTarget = false;
    let skipToReturnHome = false;

    if (manualRescueTarget) {
      // Manual rescue has highest priority
      target = manualRescueTarget;
      isManualRescueTarget = true;
      ctx.log("rescue", `🎯 PRIORITY: Manual rescue mission for ${target.username}`);
    } else if (recoveredSession) {
      // Resume the rescued session - skip scanning and go directly to execution
      target = {
        username: recoveredSession.targetUsername,
        system: recoveredSession.targetSystem,
        poi: recoveredSession.targetPoi,
        fuelPct: 0, // Will be updated below
        docked: false,
      };
      isMaydayTarget = recoveredSession.isMayday;
      logCategory = isMaydayTarget ? "mayday" : "rescue";

      // Update fleet info for target — cross-client, so a remote bot's live
      // fuel/docked state seeds the en-route checks instead of staying at 0%.
      const fleet = await getTrackingFleet(ctx);
      const targetBot = fleet.find(b => b.username === target!.username);
      if (targetBot) {
        target.fuelPct = targetBot.maxFuel > 0 ? Math.round((targetBot.fuel / targetBot.maxFuel) * 100) : 100;
        target.docked = targetBot.docked;
      }

      ctx.log("rescue", `Continuing rescue for ${target.username} at ${target.system}/${target.poi}`);

      // Skip to appropriate phase based on session state
      if (recoveredSession.state === "navigating" || recoveredSession.state === "at_system") {
        // Need to navigate to target system
        ctx.log("rescue", `Session state '${recoveredSession.state}' - navigating to ${target.system}...`);
      } else if (recoveredSession.state === "traveling_to_poi" || recoveredSession.state === "at_poi") {
        // Already at system, need to travel to POI
        ctx.log("rescue", `Session state '${recoveredSession.state}' - at system, proceeding to POI...`);
        bot.system = target.system;
      } else if (recoveredSession.state === "delivering_fuel") {
        // At POI, need to deliver fuel
        ctx.log("rescue", `Session state '${recoveredSession.state}' - at POI, proceeding to fuel delivery...`);
        bot.system = target.system;
        bot.poi = target.poi;
      } else if (recoveredSession.state === "returning_home") {
        // Already returning home
        ctx.log("rescue", `Session state '${recoveredSession.state}' - continuing return to home...`);
        bot.system = target.system;
        bot.poi = target.poi;
      }

      // Jump over setup phases and go to navigation/delivery
      // Set up for immediate execution below
    }

    // ── Check fleet status (only if not resuming and no manual rescue) ──
    if (!recoveredSession && !manualRescueTarget) {
      yield "scan_fleet";
      // Cross-client fleet rescue poll: ask every connected client for its local
      // bots' fuel status + positions (via the synced client-connect channel),
      // so we see the whole connected fleet here instead of relying on each
      // stranded bot broadcasting a rescue request. Falls back to the local
      // fleet when client-sync isn't active.
      const fleet = (await ctx.getFleetStatusAsync?.()) || ctx.getFleetStatus?.() || [];
      if (fleet.length === 0) {
        ctx.log("info", "No fleet data available — waiting...");
        await ctx.sleep(settings.scanIntervalSec * 1000);
        continue;
      }

      // Single fleet-health heartbeat. `fleet` already includes THIS client's own
      // local bots plus every remote client's pushed bots, so fleet.length is the
      // true total across all connected clients (not just the cross-client slice).
      // A sharp drop here (or "0 other") is the signal that a client dropped and
      // the per-client diagnostics in getCombinedFleetStatus's console log will
      // name which one. One line, once per scan — easy to spot when something's
      // wrong without the old per-bot name dump.
      const remoteMembers = fleet.filter((m) => (m as unknown as Record<string, unknown>)._clientId);
      const clients = new Set(remoteMembers.map((m) => String((m as unknown as Record<string, unknown>)._clientLabel || (m as unknown as Record<string, unknown>)._clientId)));
      if (remoteMembers.length > 0) {
        ctx.log("rescue", `🌐 Fleet connected: ${fleet.length} bot(s) total — ${remoteMembers.length} remote from ${clients.size} other client(s)`);
      } else {
        ctx.log("rescue", `⚠️ Fleet connected: ${fleet.length} bot(s) but 0 remote — cross-client pull returned only this client's bots`);
        // Surface WHY there's no remote data: the master's roster (which clients
        // it sees + how many bots each pushed) and the last pull error, if any.
        // This is the actual diagnostic for "a client is missing" — without it
        // we'd only know 0 remote and not WHICH client failed to push.
        const roster = getLastFleetRoster();
        if (roster.length > 0) {
          const parts = roster.map((c) => `${c.label}=${c.botCount ?? 0}bot${(c.light ? "/light" : "")}`).join(", ");
          ctx.log("rescue", `📋 Master sees ${roster.length} client(s): ${parts}`);
          const missing = roster.filter((c) => Number(c.botCount ?? 0) === 0).map((c) => String(c.label || c.clientId));
          if (missing.length > 0) {
            ctx.log("rescue", `🚫 Clients with 0 pushed bots (missing from fleet): ${missing.join(", ")}`);
          }
        } else {
          ctx.log("rescue", `📋 Master roster is EMPTY — this client may be pointed at a master that knows of no other clients (wrong master URL, or no other client has registered/pushed yet)`);
        }
        const perr = getLastFleetPullError();
        if (perr) ctx.log("rescue", `🔌 Last cross-client pull error: ${perr}`);
      }

      for (const member of fleet) {
        if (member.username !== bot.username && !isOwnBot(member.username)) {
          markAsOwnBot(member.username);
          ctx.log("rescue", `🤝 Marked ${member.username} as our bot (will not blacklist or ghost)`);
          }
        }

        // Check if we're the primary FLEET rescue bot. A non-primary bot only
        // helps when there are 2+ stranded fleet members (a surge the single
        // primary can't service alone) — never just because the primary is busy.
        const isFleetRescuePrimary = isPrimaryFleetRescueBot(bot.username);
        const fleetRescueEnabled = isFleetRescueEnabledSetting();
        const strandedBots = fleetRescueEnabled
          ? findStrandedBots(fleet, bot.username, settings.fuelThreshold)
          : [];

        // Add each stranded bot to the rescue queue so the file-based atomic
        // claim (claimRescue) can prevent two rescue bots from targeting the
        // same stranded bot at the same time.
        for (const sb of strandedBots) {
          addToRescueQueue(sb.username, sb.system, sb.poi || "", sb.fuelPct, sb.docked);
        }

        // ── Clear queue entries for bots that recovered ──
        // The same cross-client fleet snapshot that flagged these bots as
        // stranded also tells us when they no longer need rescue (e.g. they
        // refueled back above the threshold, or picked up a fuel-cell reserve).
        // Without this, a recovered bot's entry lingers in the queue and gets
        // re-claimed/re-released forever. Only consider bots present in this
        // fleet snapshot — a missing entry may just be cross-client lag.
        const recoveredUsernames: string[] = [];
        for (const entry of getRescueQueue().pending) {
          const member = fleet.find(m => m.username === entry.targetUsername);
          if (!member) continue;
          const memberFuelPct = member.maxFuel > 0 ? Math.round((member.fuel / member.maxFuel) * 100) : 100;
          const stillStranded = memberFuelPct <= settings.fuelThreshold && !botHasFuelCellReserve(member);
          if (!stillStranded) recoveredUsernames.push(entry.targetUsername);
        }
        if (recoveredUsernames.length > 0) {
          const removed = removeRescuesByUsernames(recoveredUsernames);
          if (removed > 0) {
            ctx.log("rescue", `🧹 Cleared ${removed} rescue queue entr${removed !== 1 ? "ies" : "y"} for bot(s) that no longer need rescue: ${recoveredUsernames.join(", ")}`);
          }
        }

        if (!fleetRescueEnabled) {
          ctx.log("rescue", `📴 FLEET rescue DISABLED in settings - skipping fleet targets`);
        } else if (!isFleetRescuePrimary) {
          if (strandedBots.length >= 2) {
            ctx.log("rescue", `🤝 ${strandedBots.length} stranded fleet bots pending - covering overflow fleet rescues`);
          } else {
            ctx.log("rescue", `📡 Not primary fleet rescue bot - leaving fleet rescues for ${settings.fleetRescueBot || 'primary bot'}`);
          }
        }

        let targets = shouldHandleFleetRescue(bot.username, strandedBots.length) ? strandedBots : [];

       // Filter out bots that are in a temporary cooldown (e.g. hidden POI,
       // unreachable) or were just successfully rescued (stale remote push).
       const now = Date.now();
       targets = targets.filter(t => {
         const expiry = ownBotRescueCooldown.get(t.username) || rescueCompletionCooldown.get(t.username);
         if (expiry && expiry > now) {
           return false;
         }
         return true;
       });

        // Clean up stale queue entries (including entries with stale claims)
        cleanupStaleQueue();
        // Also release claims that have been held too long by a bot that
        // presumably crashed or got stuck mid-rescue — without this, orphaned
        // claims block re-claiming and the entries pile up in the queue.
        cleanupStaleClaims();

        // ── Check for MAYDAY requests if no fleet targets ──
        // A non-primary bot only handles MAYDAYs when there are 2+ pending (a
        // surge) — never just because the MAYDAY-primary is busy with one.
        const isMaydayRescuePrimary = isPrimaryMaydayRescueBot(bot.username);
        const maydayRescueEnabled = isMaydayRescueEnabledSetting();
        const pendingMaydays = getPendingMaydayCount();
        if (!maydayRescueEnabled) {
          ctx.log("mayday", `📴 MAYDAY rescue DISABLED in settings - skipping MAYDAYs`);
        } else if (!isMaydayRescuePrimary) {
          if (pendingMaydays >= 2) {
            ctx.log("mayday", `🤝 ${pendingMaydays} MAYDAYs pending - covering overflow MAYDAYs`);
          } else {
            ctx.log("mayday", `📡 Not primary MAYDAY rescue bot (elected primary: ${crossClientMaydayPrimary || settings.maydayRescueBot || 'primary bot'}) - leaving MAYDAYs for it`);
          }
        }

        let maydayTarget: RescueTarget | null = null;
        const shouldProcessMayday = shouldHandleMaydayRescue(bot.username, pendingMaydays);

       if (targets.length === 0) {
         if (!shouldProcessMayday) {
           const ignoredMayday = getNextMayday();
           if (ignoredMayday) {
              ctx.log("mayday", `📡 Not handling MAYDAY from ${ignoredMayday.sender} - leaving for elected primary ${crossClientMaydayPrimary || settings.maydayRescueBot || 'primary bot'}`);
             await ctx.sleep(5000);
             continue;
           }
           // No pending MAYDAY — fall through to idle/return-home check below
         }
        const mayday = getNextMayday();
        if (mayday) {
          ctx.log("mayday", `🚨 MAYDAY received: ${mayday.sender} at ${mayday.system}/${mayday.poi} (${mayday.fuelPct}% fuel)`);

          // ── DECLINED MAYDAY CHECK: Prevent spam for already-declined rescues ──
          if (isMaydayDeclined(mayday.sender, mayday.system, mayday.poi)) {
            ctx.log("mayday", `⚠️ Ignoring MAYDAY from ${mayday.sender} - previously declined (1-hour cooldown)`);
            markMaydayHandled(mayday);
            continue;
          }
          
          // ── IMMEDIATE DUPLICATE CHECK: Prevent rapid-fire spam ──
          if (isMaydayDuplicate(bot.username, mayday.sender, mayday.system, mayday.poi)) {
            ctx.log("mayday", `⚠️ Ignoring MAYDAY from ${mayday.sender} - duplicate detected (1-hour cooldown)`);
            markMaydayHandled(mayday);
            continue;
          }

          // Check if sender is a known player (from playerNames.json)
          const knownPlayer = isKnownPlayer(mayday.sender);

          if (!knownPlayer) {
            // Unknown sender - skip this MAYDAY (possible ambush)
            ctx.log("mayday", `⚠️ Ignoring MAYDAY from ${mayday.sender} - not a known player (possible ambush)`);
            markMaydayHandled(mayday);
            continue;
          }

          ctx.log("mayday", `✓ Sender ${mayday.sender} is a KNOWN player — responding to MAYDAY`);

          // ── MAYDAY FUEL CHECK: Verify sender's fuel is below threshold ──
          // Prevents wasting fuel on players who aren't actually in distress (potential ambushes)
          if (mayday.fuelPct > settings.maydayFuelThreshold) {
            ctx.log("mayday", `⚠️ Ignoring MAYDAY from ${mayday.sender} - fuel too high (${mayday.fuelPct}% > ${settings.maydayFuelThreshold}% threshold)`);
            markMaydayHandled(mayday);
            continue;
          }
          ctx.log("mayday", `✓ Fuel check passed: ${mayday.fuelPct}% <= ${settings.maydayFuelThreshold}% threshold`);

          // ── WORMHOLE POI CHECK: Decline MAYDAYs at wormhole entrances/exits ──
          // These require an anomaly detector to locate (hidden until surveyed) and
          // the rescue bot will not have discovered THIS particular wormhole, so travel
          // to the POI will fail. Decline early and inform the player we can't reach them.
          if (mayday.poi && isWormholeEntranceOrExit(mayday.poi, mayday.system)) {
            ctx.log("mayday", `⚠️ Declining MAYDAY from ${mayday.sender} - target at wormhole POI "${mayday.poi}" (requires anomaly detector; unreachable by this rescue bot)`);
            if (!settings.disablePrivateMessages) {
              const aiChatService = (globalThis as any).aiChatService;
              if (aiChatService && typeof aiChatService.sendPrivateMessage === "function") {
                try {
                  await aiChatService.sendPrivateMessage(ctx.bot, mayday.sender, {
                    situation: `YOU ARE DECLINING THIS MAYDAY RESCUE REQUEST. You will NOT be responding to their distress call.

REASON FOR DECLINE: Their location (${mayday.system}/${mayday.poi}) is at a wormhole entrance or exit. These POIs are hidden until surveyed with an anomaly detector and are only reliably accessible to ships that personally discovered them. This rescue bot has not surveyed that wormhole, so you physically cannot reach them.

WHAT TO SAY: Send a brief, polite message explaining that you cannot respond to their MAYDAY because their location is at a wormhole entrance or exit that requires a special detector to find, and you have not discovered it yourself. Tell them you're sorry but you cannot get to that location. Do NOT promise to come rescue them. Do NOT mention your own fuel level - their fuel level is what's critical, not yours.

IMPORTANT: This is a HARD DECLINE. You are NOT coming to rescue them. Make this clear in your message.`,
                    currentSystem: ctx.bot.system,
                    targetSystem: mayday.system,
                    phase: "declined",
                    jumps: undefined,
                    fuelRefueled: undefined,
                    playerFuelPct: undefined,
                  });
                  ctx.log("mayday", `📧 Sent MAYDAY decline message to ${mayday.sender} (wormhole POI)`);
                } catch (e) {
                  ctx.log("warn", `Failed to send MAYDAY decline message: ${e}`);
                }
              }
            } else {
              ctx.log("mayday", `🔇 Private message disabled - skipping decline message to ${mayday.sender} (wormhole POI)`);
            }
            markMaydayHandled(mayday);
            continue;
          }

          // ── RESCUE BLACKBOOK: Check if we should rescue this player ──
          const ghostThresholdOverride = normalizeSystemName(mayday.system) === normalizeSystemName(bot.system) ? Infinity : settings.ghostThreshold;
          const rescueDecision = shouldRescuePlayer(mayday.sender, ghostThresholdOverride);
          if (!rescueDecision.shouldRescue) {
            ctx.log("mayday", `⚠️ Ignoring MAYDAY from ${mayday.sender} - ${rescueDecision.reason}`);
            markMaydayHandled(mayday);
            continue;
          }
          ctx.log("mayday", `✓ BlackBook check passed: ${rescueDecision.reason}`);

      // Record rescue request for blackbook tracking
      recordRescueRequest(mayday.sender);

      // ── RESCUE COORDINATION: Check if another bot is already handling this ──

          const handledBy = isRescueHandled(mayday.sender, mayday.system, mayday.poi, bot.username);
          if (handledBy) {
            ctx.log("rescue", `🤝 MAYDAY already being handled by ${handledBy.rescuerUsername} - skipping to avoid duplicate rescue`);
            markMaydayHandled(mayday);
            continue;
          }

          // ── RESCUE COOPERATION: Check with partner bot if enabled ──
          let partnerClaim = isRescueClaimedByPartner(mayday.sender, mayday.system, mayday.poi, bot.username);
          
          if (isCooperationEnabled()) {
            ctx.log("coop", `🤝 Bot Chat Channel cooperation active`);
            ctx.log("coop", `🤝 MAYDAY: ${mayday.sender} at ${mayday.system}/${mayday.poi}`);
            
            if (partnerClaim) {
              // Partner has claimed this rescue - will compare distances after calculating jumps
              ctx.log("coop", `🤝 ✓ PARTNER CLAIM FOUND: ${partnerClaim.botName} claimed ${partnerClaim.player} at ${partnerClaim.system} (${partnerClaim.jumps} jumps, ts: ${partnerClaim.timestamp})`);
            } else {
              ctx.log("coop", `🤝 ✗ No partner claim found yet - will proceed and send claim (partner may respond with their claim)`);
            }
          }

// ── BLACKLIST & ROUTE CHECK: Verify target is reachable before accepting ──
          const { getEffectiveSystemBlacklist } = await import("../web/server.js");
          const { mapStore } = await import("../mapstore.js");
          const runtimeBlacklist = getEffectiveSystemBlacklist(bot);
          const bypassMaydayBlacklist = settings.dontRejectMaydaysInBlacklistSystems && settings.enableCloak && bot.isCloaked;
          const blacklist = (settings.ignoreBlacklist || bypassMaydayBlacklist) ? [] : runtimeBlacklist;
          const normalizeSysName = (name: string) => name.toLowerCase().replace(/_/g, ' ').trim();
          
          const isBlacklisted = blacklist.some(b => normalizeSysName(b) === normalizeSysName(mayday.system));
          if (isBlacklisted) {
            ctx.log("mayday", `⚠️ Declining MAYDAY from ${mayday.sender} - target system ${mayday.system} is BLACKLISTED`);
            const lockoutMinutes = settings.maydayPirateLockoutMinutes;
            addMaydayPirateLockout(mayday.sender, lockoutMinutes);
            markMaydayDeclined(mayday.sender, mayday.system, mayday.poi);
            if (!settings.disablePrivateMessages) {
              const aiChatService = (globalThis as any).aiChatService;
              if (aiChatService && typeof aiChatService.sendPrivateMessage === "function") {
                try {
                  await aiChatService.sendPrivateMessage(ctx.bot, mayday.sender, {
                    situation: `YOU ARE DECLINING THIS MAYDAY RESCUE REQUEST. You will NOT be responding to their distress call.

REASON FOR DECLINE: Their location (${mayday.system}) is in a blacklisted system that your ships cannot navigate to. This is a hard restriction - you physically cannot reach them.

WHAT TO SAY: Send a brief, polite message explaining that you cannot respond to their MAYDAY because their location is in a system you cannot access. Apologize and tell them they'll need to find alternative help. Do NOT promise to come rescue them. Do NOT mention fuel levels at all.

IMPORTANT: This is a HARD DECLINE. You are NOT coming to rescue them. Make this clear in your message.`,
                      currentSystem: ctx.bot.system, targetSystem: mayday.system, phase: "declined", jumps: undefined,
                    fuelRefueled: undefined, playerFuelPct: undefined,
                  });
                } catch (e) { ctx.log("warn", `Failed to send decline message: ${e}`); }
              }
            } else {
              ctx.log("mayday", `🔇 Private message disabled - skipping decline message to ${mayday.sender} (blacklisted system)`);
            }
            markMaydayHandled(mayday);
            continue;
          }
          
          let viableRoute = false;
          try {
            const mappedRoute = mapStore.findRoute(bot.system, mayday.system, blacklist);
            if (mappedRoute && mappedRoute.length >= 1) {
              viableRoute = true;
            } else {
              const routeResp = await bot.exec("find_route", { target_system: mayday.system });
              if (!routeResp.error && routeResp.result) {
                const routeData = routeResp.result as Record<string, unknown>;
                const serverRoute = routeData.route as Array<{ system_id: string; name: string }> | undefined;
                if (routeData.found && serverRoute && serverRoute.length >= 1) {
                  // Validate against the EFFECTIVE blacklist, never the raw settings list.
                  // With ignoreBlacklist (or the cloaked-MAYDAY bypass) every system is fair
                  // game, so `blacklist` is empty and no server route may be vetoed. Checking
                  // runtimeBlacklist here declined perfectly reachable MAYDAYs whenever the
                  // shortest server path happened to clip a blacklisted system — e.g. every
                  // short route to Cargo Lanes runs through fuyue/ross_248/kruger_60.
                  const blacklistedOnRoute = serverRoute.find(r =>
                    blacklist.some(b => normalizeSysName(b) === normalizeSysName(r.system_id))
                  );
                  if (blacklistedOnRoute) {
                    ctx.log("mayday", `Server route to ${mayday.system} crosses blacklisted "${blacklistedOnRoute.system_id}" — not viable`);
                  } else {
                    viableRoute = true;
                  }
                }
              }
            }
          } catch (e) { ctx.log("warn", `Error checking route: ${e}`); }
          
          if (!viableRoute) {
            ctx.log("mayday", `⚠️ Declining MAYDAY from ${mayday.sender} - NO VIABLE ROUTE to ${mayday.system}`);
            const lockoutMinutes = settings.maydayPirateLockoutMinutes;
            addMaydayPirateLockout(mayday.sender, lockoutMinutes);
            markMaydayDeclined(mayday.sender, mayday.system, mayday.poi);
            if (!settings.disablePrivateMessages) {
              const aiChatService = (globalThis as any).aiChatService;
              if (aiChatService && typeof aiChatService.sendPrivateMessage === "function") {
                try {
                  await aiChatService.sendPrivateMessage(ctx.bot, mayday.sender, {
                    situation: `YOU ARE DECLINING THIS MAYDAY RESCUE REQUEST. You will NOT be responding to their distress call.

REASON FOR DECLINE: There is no safe route to their location (${mayday.system}). All possible paths are blocked or too dangerous for your ships to navigate.

WHAT TO SAY: Send a brief, polite message explaining that you cannot respond to their MAYDAY because there's no safe way to reach their location. Apologize and suggest they'll need to find help from someone closer or in a different system. Do NOT promise to come rescue them. Do NOT mention fuel levels at all.

IMPORTANT: This is a HARD DECLINE. You are NOT coming to rescue them. Make this clear in your message.`,
                      currentSystem: ctx.bot.system, targetSystem: mayday.system, phase: "declined", jumps: undefined,
                    fuelRefueled: undefined, playerFuelPct: undefined,
                  });
                } catch (e) { ctx.log("warn", `Failed to send decline message: ${e}`); }
              }
            } else {
              ctx.log("mayday", `🔇 Private message disabled - skipping decline message to ${mayday.sender} (no viable route)`);
            }
            markMaydayHandled(mayday);
            continue;
          }

          // Check jump range
          let jumpsAway = 0;
          if (mayday.system && mayday.system !== bot.system && settings.maydayMaxJumps > 0) {
            try {
              const routeResp = await bot.exec("find_route", { target_system: mayday.system });
              if (!routeResp.error && routeResp.result) {
                const route = routeResp.result as Record<string, unknown>;
                jumpsAway = (route.total_jumps as number) || 0;

                if (jumpsAway > settings.maydayMaxJumps) {
                  ctx.log("mayday", `⚠️ MAYDAY too far: ${jumpsAway} jumps (max: ${settings.maydayMaxJumps}) - ignoring`);
                  markMaydayHandled(mayday);
                  continue;
                }
              }
            } catch (e) {
              ctx.log("warn", `Could not calculate route to ${mayday.system}: ${e}`);
            }
          }

          maydayTarget = {
            username: mayday.sender,
            system: mayday.system,
            poi: mayday.poi,
            fuelPct: mayday.fuelPct,
            docked: false,
          };
          // ── CROSS-PROCESS MAYDAY CLAIM LOCK: only ONE bot may launch a given MAYDAY ──
          // Prevents the dedicated MAYDAY bot and a backup rescue bot from BOTH responding
          // to the same distress call. Whichever bot wins the atomic claim proceeds; the
          // other yields immediately so the two bots cooperate instead of both going out.
          if (!tryClaimMayday(mayday.sender, mayday.system, mayday.poi, bot.username)) {
            const holder = getMaydayLockHolder(mayday.sender, mayday.system, mayday.poi);
            ctx.log("mayday", `🤝 MAYDAY from ${mayday.sender} already claimed by ${holder || 'another bot'} — yielding to avoid both bots going out`);
            markMaydayHandled(mayday);
            continue;
          }
          markMaydayReceived(mayday.sender, mayday.system, mayday.poi);
          markMaydayHandled(mayday);
          ctx.log("mayday", `✓ MAYDAY validated (${jumpsAway} jumps) - launching rescue mission for ${mayday.sender}`);
          
          // ── CROSS-CLIENT MAYDAY CLAIM: coordinate with EVERY connected rescue
          // bot via the non-API bot chat channel (relayed through the master).
          // This is the cross-client mutex: a single MAYDAY must launch from
          // exactly one bot no matter how many clients are connected. The elected
          // primary (see refreshMaydayPrimary) normally handles MAYDAYs alone, so
          // this handshake mainly deconflicts the surge case (2+ pending). It
          // only yields when another bot is STRICTLY closer, so relay latency can
          // never make a bot false-yield and drop the distress call.
          if (crossClientMaydayActive) {
            const myClaim: RescueClaim = {
              type: "RESCUE_CLAIM",
              player: mayday.sender,
              system: mayday.system,
              poi: mayday.poi,
              timestamp: new Date().toISOString(),
              jumps: jumpsAway,
              botName: bot.username,
            };

            // Broadcast my claim to all connected clients, then wait briefly for
            // theirs to arrive via the master relay.
            ctx.log("coop", `📧 Broadcasting MAYDAY claim via Bot Chat Channel (${jumpsAway} jumps)...`);
            const sendResult = await broadcastRescueClaim(bot, myClaim);
            if (sendResult.ok) {
              ctx.log("coop", `📧 Broadcast MAYDAY claim: ${mayday.sender} at ${mayday.system} (${jumpsAway} jumps)`);
            } else {
              ctx.log("coop", `⚠️ Failed to broadcast MAYDAY claim: ${sendResult.error}`);
            }

            const cooperationDelay = 3000;
            ctx.log("coop", `⏱ Waiting ${cooperationDelay / 1000}s for cross-client claims...`);
            await ctx.sleep(cooperationDelay);

            const decision = decideMaydayHandler(myClaim);
            if (decision === "yield") {
              ctx.log("coop", `🤝 Yielding MAYDAY — another connected bot is strictly closer`);
              releaseMayday(mayday.sender, mayday.system, mayday.poi, bot.username);
              maydayTarget = null; // Cancel this rescue
              markMaydayHandled(mayday);
              continue;
            } else {
              ctx.log("coop", `🤝 Proceeding with MAYDAY (no strictly-closer bot claimed it)`);
            }
          }
        }
      }

      if (targets.length === 0 && !maydayTarget) {
        // Track idle time when away from home
        const isAwayFromHome = homeSystem && normalizeSystemName(bot.system) !== normalizeSystemName(homeSystem);
        if (isAwayFromHome && !isReturningIdle) {
          // Start idle timer on first idle cycle
          if (idleStartTime === 0) {
            idleStartTime = Date.now();
          }
          const elapsedMs = Date.now() - idleStartTime;

          if (elapsedMs >= IDLE_RETURN_THRESHOLD_MS) {
            ctx.log("rescue", `⏱️ Idle for ${Math.round(elapsedMs / 1000)}s — returning home...`);
            isReturningIdle = true;

            // Immediately execute return home
            ctx.log("rescue", `🏠 Returning home after idle timeout...`);
            yield "return_home";
            await ensureUndocked(ctx);
            const safetyOpts = { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: 30, skipBlacklist: settings.ignoreBlacklist };
            const arrived = await navigateToSystem(ctx, homeSystem, safetyOpts);
            if (!arrived) {
              ctx.log("error", `Failed to return to home system ${homeSystem}`);
            } else {
              // CRITICAL: Refresh status after navigation to ensure bot.system is updated
              await bot.refreshLocation();
              ctx.log("rescue", `✓ Arrived at home system ${homeSystem} (confirmed: ${bot.system})`);

              // Travel to the configured home station (or nearest station if none is
              // configured) and dock so the bot is safe and refueled.
              await travelToHomeStationOrDockAnywhere(ctx, settings, homeSystem, homeStation);
            }
            isReturningIdle = false;
            idleStartTime = 0;
            continue; // Restart loop after returning home
          } else {
            ctx.log("rescue", `⏱️ Idle for ${Math.round(elapsedMs / 1000)}s (away from home)`);
          }
        } else if (isAwayFromHome && idleStartTime === 0) {
          // FIX: When first starting away from home, immediately return home instead of waiting for idle timeout
          ctx.log("rescue", `🏠 Bot activated away from home (${bot.system} vs ${homeSystem}) — returning home immediately to refuel and enable credit top-offs...`);
          isReturningIdle = true;

          yield "return_home";
          await ensureUndocked(ctx);
          const safetyOpts = { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: 30, skipBlacklist: settings.ignoreBlacklist };
          const arrived = await navigateToSystem(ctx, homeSystem, safetyOpts);
          if (!arrived) {
            ctx.log("error", `Failed to return to home system ${homeSystem}`);
          } else {
              // CRITICAL: Refresh status after navigation to ensure bot.system is updated
              await bot.refreshLocation();
              ctx.log("rescue", `✓ Arrived at home system ${homeSystem} (confirmed: ${bot.system})`);

              // Travel to the configured home station (or nearest station if none is
              // configured) and dock so the bot is safe and refueled.
              await travelToHomeStationOrDockAnywhere(ctx, settings, homeSystem, homeStation);
            }
            isReturningIdle = false;
            idleStartTime = 0;
          continue; // Restart loop after returning home
        } else {
          // Reset idle timer if we're not away from home or already returning
          idleStartTime = 0;
        }

              // Prune queue entries that the live fleet shows are already resolved.
              await pruneResolvedQueuedRescues(ctx);

              // ── RESCUE QUEUE: Check if we have queued rescues before idling ──
              const queueStats = getQueueStats();
              if (queueStats.pending > 0) {
               ctx.log("rescue", `📋 Rescue queue has ${queueStats.pending} pending rescues — checking for optimized route...`);
               
               // Optimize route based on current location
               const optimizedRoute = optimizeRescueRoute(bot.system);
               if (optimizedRoute.length > 0) {
                 setCurrentRoute(optimizedRoute);
                 ctx.log("rescue", `🗺️ Optimized route set: ${optimizedRoute.join(" → ")}`);
                 
                 // Get the first system in the route
                 const firstSystem = optimizedRoute[0];
                 const rescuesInSystem = getUnclaimedRescuesInSystem(firstSystem);

                 if (rescuesInSystem.length > 0) {
                   // Pick the most critical rescue in the first system
                   rescuesInSystem.sort((a, b) => a.fuelPct - b.fuelPct);
                    const queuedRescue = rescuesInSystem[0];

                    // Double-check live fleet data before committing to this rescue.
                    const liveCheck = await queuedTargetResolvedInFleet(ctx, queuedRescue.targetUsername);
                    if (liveCheck.resolved) {
                      ctx.log("rescue", `📋 Skipping queued rescue for ${queuedRescue.targetUsername} — ${liveCheck.reason}`);
                      markRescueCompleted(queuedRescue.id);
                      continue;
                    }

                    // ── RESCUE COOPERATION: Check with partner bot if enabled for fleet rescues ──
                   let partnerClaim = null;
                   let cooperationDecision = "proceed"; // Default to proceed if no cooperation
                   
                   if (isCooperationEnabled()) {
                     // Check if partner has already claimed this rescue via Bot Chat Channel
                     partnerClaim = isRescueClaimedByPartner(
                       queuedRescue.targetUsername, 
                       queuedRescue.system, 
                       queuedRescue.poi, 
                       bot.username
                     );
                     
                     if (partnerClaim) {
                       ctx.log("coop", `🤝 Partner claim found for queued rescue: ${partnerClaim.player} at ${partnerClaim.system}/${partnerClaim.poi || 'any'} (${partnerClaim.jumps} jumps)`);
                       
                       // Calculate jumps for our claim
                       const { calculateJumpsToTarget } = await import("../cooperation/rescueCooperation.js");
                       const myJumps = await calculateJumpsToTarget(bot, queuedRescue.system, settings.ignoreBlacklist);
                       
                       // Create our claim for comparison
                       const myClaim: RescueClaim = {
                         type: "RESCUE_CLAIM",
                         player: queuedRescue.targetUsername,
                         system: queuedRescue.system,
                         poi: queuedRescue.poi,
                         timestamp: new Date().toISOString(),
                         jumps: myJumps,
                         botName: bot.username
                       };
                       
                       // Determine if we should proceed or yield
                       cooperationDecision = shouldProceedOrYield(myClaim, partnerClaim);
                       ctx.log("coop", `🤝 Cooperation decision: ${cooperationDecision} (our jumps: ${myClaim.jumps}, partner jumps: ${partnerClaim.jumps})`);
                     } else {
                       ctx.log("coop", `🤝 No partner claim found for queued rescue ${queuedRescue.targetUsername} - will proceed to claim and send our claim`);
                     }
                   }
                   
                   // Only proceed with claiming if cooperation says we should
                   if (cooperationDecision === "proceed") {
                     // Try to claim this rescue
                     if (claimRescue(queuedRescue.id, bot.username)) {
                       ctx.log("rescue", `🎯 Claimed and selecting queued rescue: ${queuedRescue.targetUsername} at ${queuedRescue.system}/${queuedRescue.poi} (${queuedRescue.fuelPct}%)`);

                       target = {
                         username: queuedRescue.targetUsername,
                         system: queuedRescue.system,
                         poi: queuedRescue.poi,
                         fuelPct: queuedRescue.fuelPct,
                         docked: queuedRescue.docked,
                       };
                       incrementRescueAttempt(queuedRescue.id);
                       
                       // ── RESCUE COOPERATION: Send claim to partner bot ──
                       if (isCooperationEnabled()) {
                         // Calculate jumps for our claim
                         const { calculateJumpsToTarget } = await import("../cooperation/rescueCooperation.js");
                         const myJumps = await calculateJumpsToTarget(bot, queuedRescue.system, settings.ignoreBlacklist);
                         
                         const myClaim: RescueClaim = {
                           type: "RESCUE_CLAIM",
                           player: queuedRescue.targetUsername,
                           system: queuedRescue.system,
                           poi: queuedRescue.poi,
                           timestamp: new Date().toISOString(),
                           jumps: myJumps,
                           botName: bot.username
                         };
                         
                         // Send claim to partner bot and wait for it to complete
                         ctx.log("coop", `📧 Sending rescue claim to Bot Chat Channel...`);
                         const sendResult = await sendRescueClaim(bot, myClaim);
                         if (sendResult.ok) {
                           ctx.log("coop", `📧 Sent rescue claim: ${queuedRescue.targetUsername} at ${queuedRescue.system} (${myClaim.jumps} jumps)`);
                         } else {
                           ctx.log("coop", `⚠️ Failed to send rescue claim: ${sendResult.error}`);
                         }
                         
                         // Wait briefly for partner's claim to arrive (accounts for chat delays)
                         const cooperationDelay = 3000;
                         ctx.log("coop", `⏱ Waiting ${cooperationDelay / 1000}s for partner claim...`);
                         await ctx.sleep(cooperationDelay);
                         
                         // Re-check for partner claims after delay
                         partnerClaim = isRescueClaimedByPartner(queuedRescue.targetUsername, queuedRescue.system, queuedRescue.poi, bot.username);
                         
                         // Check if we should yield to partner after sending our claim
                         if (partnerClaim) {
                           // Calculate jumps for our claim (again, to be safe)
                           const { calculateJumpsToTarget } = await import("../cooperation/rescueCooperation.js");
                           const myJumps = await calculateJumpsToTarget(bot, queuedRescue.system, settings.ignoreBlacklist);
                           
                           const myClaim: RescueClaim = {
                             type: "RESCUE_CLAIM",
                             player: queuedRescue.targetUsername,
                             system: queuedRescue.system,
                             poi: queuedRescue.poi,
                             timestamp: new Date().toISOString(),
                             jumps: myJumps,
                             botName: bot.username
                           };
                           
                           const decision = shouldProceedOrYield(myClaim, partnerClaim);
                           if (decision === "yield") {
                             ctx.log("coop", `🤝 Yielding rescue to ${partnerClaim.botName} after sending claim (they are closer: ${partnerClaim.jumps} vs ${myClaim.jumps} jumps)`);
                             // Release our claim since we're yielding
                             releaseRescueClaim(queuedRescue.id, bot.username);
                             target = null; // Cancel this rescue
                             continue; // Skip to next iteration to avoid rescuing
                           } else if (decision === "proceed") {
                             ctx.log("coop", `🤝 Proceeding with rescue after sending claim (closer than partner: ${myClaim.jumps} vs ${partnerClaim.jumps} jumps)`);
                           }
                         }
                       }
                     } else {
                       ctx.log("rescue", `⚠️ Could not claim queued rescue ${queuedRescue.targetUsername} - already claimed by another bot`);
                     }
                   } else if (cooperationDecision === "yield") {
                     ctx.log("coop", `🤝 Yielding queued rescue ${queuedRescue.targetUsername} to partner bot (they are closer or have priority)`);
                     // Don't set target, continue to next iteration
                   }
                 }
               }
             }
        
        if (!target) {
          // No queued rescues or queue is empty — scavenge and idle
          yield "idle_scavenge";
          if (!bot.docked) {
            await scavengeWrecks(ctx);
          }
          await ctx.sleep(settings.scanIntervalSec * 1000);
          continue;
        }
      }

      // ── Rescue the most critical bot ──
      if (maydayTarget) {
        target = maydayTarget;
        isMaydayTarget = true;
      } else if (targets.length > 0) {
        // Fleet rescue: coordinate with partner bot to avoid two bots chasing
        // the same stranded target. Shuffle targets so both bots don't always
        // pick the same most-critical first bot.
        const shuffled = [...targets].sort(() => Math.random() - 0.5);
        let pickedFleetTarget: RescueTarget | null = null;

        for (const candidate of shuffled) {
          // Try the file-based atomic claim first — works cross-process when
          // both bots share a filesystem.
          const queue = getRescueQueue();
          const queuedRescue = queue.pending.find(
            r => r.targetUsername === candidate.username &&
                 r.system === candidate.system &&
                 !r.completed
          );

          if (queuedRescue && !claimRescue(queuedRescue.id, bot.username)) {
            // Already claimed by another bot — try next candidate
            ctx.log("rescue", `🤝 ${queuedRescue.targetUsername} already claimed by ${queuedRescue.claimedBy} — trying next target`);
            continue;
          }

          // Atomically claimed (or no queue entry for cross-client stranding)
          pickedFleetTarget = candidate;

          // If cooperation is enabled, broadcast our claim and check for
          // partner claims so bots on separate clients can still deconflict.
          if (isCooperationEnabled()) {
            const myJumps = await calculateJumpsToTarget(bot, candidate.system, settings.ignoreBlacklist);
            const myClaim: RescueClaim = {
              type: "RESCUE_CLAIM",
              player: candidate.username,
              system: candidate.system,
              poi: candidate.poi,
              timestamp: new Date().toISOString(),
              jumps: myJumps,
              botName: bot.username,
            };

            const sendResult = await broadcastRescueClaim(bot, myClaim);
            if (sendResult.ok) {
              ctx.log("coop", `📧 Broadcast fleet claim: ${candidate.username} at ${candidate.system} (${myJumps} jumps)`);
            } else {
              ctx.log("coop", `⚠️ Failed to broadcast fleet claim: ${sendResult.error}`);
            }

            // Wait briefly for partner claims to arrive via the Bot Chat relay
            await ctx.sleep(3000);

            const partnerClaim = isRescueClaimedByPartner(
              candidate.username,
              candidate.system,
              candidate.poi,
              bot.username
            );

            if (partnerClaim) {
              const decision = shouldProceedOrYield(myClaim, partnerClaim);
              if (decision === "yield") {
                ctx.log("coop", `🤝 Yielding fleet rescue to ${partnerClaim.botName} (they are closer: ${partnerClaim.jumps} vs ${myJumps} jumps)`);
                // Release our atomic claim since we're yielding
                if (queuedRescue) {
                  releaseRescueClaim(queuedRescue.id, bot.username);
                }
                continue; // Try next candidate
              }
            }
          }

          break; // Found our target
        }

        target = pickedFleetTarget;
      }

      isMaydayTarget = !!maydayTarget;
      logCategory = isMaydayTarget ? "mayday" : "rescue";
      if (target) {
        ctx.log("rescue", `🎯 Fleet rescue selected: ${target.username} at ${target.system} (${target.fuelPct}% fuel, ${targets.length} candidates)`);
      }
    }

    if (!target) {
      // Should not happen, but safety check
      await ctx.sleep(5000);
      continue;
    }

    // ── Validate target has a valid system before proceeding ──
    if (!target.system || target.system.trim() === "") {
      ctx.log("rescue", `⚠️ Target ${target.username} has no valid system — refreshing status and skipping...`);
      ctx.log("rescue", `💡 This can happen with stale fleet data or hidden POIs`);
      await ctx.sleep(settings.scanIntervalSec * 1000);
      continue;
    }

    // ── Create rescue session if starting new mission ──
    if (!recoveredSession && target) {
      const session: RescueSession = {
        sessionId: `${bot.username}_${Date.now()}`,
        botUsername: bot.username,
        targetUsername: target.username,
        targetSystem: target.system,
        targetPoi: target.poi || "unknown",
        isMayday: isMaydayTarget,
        jumpsCompleted: 0,
        totalJumps: 0,
        startedAt: new Date().toISOString(),
        lastUpdatedAt: new Date().toISOString(),
        state: "navigating",
      };
      await startRescueSession(session);
      if (isMaydayTarget) {
        // Hand off exclusive ownership to the durable rescue session so the
        // per-MAYDAY lock file is freed for future distress calls.
        releaseMayday(target.username, target.system, target.poi, bot.username);
      }
      ctx.log("rescue", `Created rescue session for ${target.username}`);

}

    // Send faction chat announcement for rescue start
    if (!settings.disableFactionAnnouncements) {
      const aiChatService = (globalThis as any).aiChatService;
      if (aiChatService && typeof aiChatService.sendFactionMessage === "function") {
        try {
          const result = await aiChatService.sendFactionMessage(bot, {
            messageType: "rescue_start",
            targetName: target.username,
            isMayday: isMaydayTarget,
            isBot: !isMaydayTarget && !isManualRescueTarget,
            currentSystem: bot.system,
            targetSystem: target.system,
            targetPoi: target.poi || undefined,
            targetFuelPct: target.fuelPct,
          });
          // Only record announcement if message was actually sent
          if (result.ok) {
            recordRescueAnnouncement({
              rescuerUsername: bot.username,
              targetName: target.username,
              targetSystem: target.system,
              targetPoi: target.poi || undefined,
              timestamp: Date.now(),
              isMayday: isMaydayTarget,
            });
          } else {
            ctx.log("ai_chat_debug", `Faction announcement skipped: ${result.error}`);
          }
        } catch (e) {
          ctx.log("warn", `AI faction message (start) failed: ${e}`);
        }
      }
    }

    // ── Log the rescue target ──
    if (isManualRescueTarget) {
      ctx.log("rescue", `🎯 MANUAL RESCUE: ${target.username} at ${target.system}/${target.poi || "unknown"}`);
    } else if (isMaydayTarget) {
      ctx.log("mayday", `RESCUE NEEDED (MAYDAY): ${target.username} at ${target.fuelPct}% fuel in ${target.system} (POI: ${target.poi || "unknown"})`);
    } else {
      ctx.log("rescue", `RESCUE NEEDED: ${target.username} at ${target.fuelPct}% fuel in ${target.system} (POI: ${target.poi || "unknown"})`);
    }

    // ── RESCUE COOPERATION: Send en-route notification to stranded player (IMMEDIATELY after verification) ──
    // Only notify if this is a MAYDAY or manual rescue (not fleet rescues)
    // Calculate jumps to target for the notification
    let initialJumpsToTarget = 0;
    if (isMaydayTarget || isManualRescueTarget) {
      try {
        const routeResp = await bot.exec("find_route", { target_system: target.system });
        if (!routeResp.error && routeResp.result) {
          const route = routeResp.result as Record<string, unknown>;
          initialJumpsToTarget = (route.total_jumps as number) || 0;
          ctx.log("rescue", `📍 Route to target: ${initialJumpsToTarget} jump${initialJumpsToTarget !== 1 ? 's' : ''}`);
        }
      } catch (e) {
        ctx.log("warn", `Could not calculate route to ${target.system}: ${e}`);
      }

      const aiChatService = (globalThis as any).aiChatService;
      if (!settings.disablePrivateMessages && aiChatService && typeof aiChatService.sendRescueEnRouteNotification === "function") {
        aiChatService.sendRescueEnRouteNotification(bot, target.username, initialJumpsToTarget).then((result: { ok: boolean; message?: string; error?: string }) => {
          if (!result.ok) {
            ctx.log("warn", `Failed to send en-route notification: ${result.error}`);
          }
        }).catch((err: Error) => {
          ctx.log("warn", `Error sending en-route notification: ${err.message}`);
        });
      } else if (settings.disablePrivateMessages) {
        ctx.log("rescue", `🔇 Private message disabled - skipping en-route notification to ${target.username}`);
      }
    }

    // ── Ensure we have fuel ourselves ──
    yield "self_check";
    await bot.refreshShip();
    await bot.refreshLocation();
    logStatus(ctx);

    // Only refuel if below threshold - don't waste time refueling when already well-fueled
    const fuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
    if (fuelPct < settings.refuelThreshold) {
      ctx.log("rescue", `Fuel at ${fuelPct}% (below threshold ${settings.refuelThreshold}%) — refueling before mission...`);
      const fueled = await ensureFueled(ctx, settings.refuelThreshold);
      if (!fueled) {
        ctx.log("error", "Cannot refuel self — waiting before retry...");
        await ctx.sleep(settings.scanIntervalSec * 1000);
        continue;
      }
    } else {
      ctx.log("rescue", `Fuel at ${fuelPct}% — above threshold (${settings.refuelThreshold}%), no need to refuel`);
    }

    // ── Check for Refueling Pump ──
    const hasPump = await hasRefuelingPump(ctx);
    if (hasPump) {
      ctx.log("rescue", "✓ Refueling Pump detected - will use direct refuel command");
    }

    // ── Stock up on fuel cells for delivery (only if no pump) ──
    let hasFuelCells = false;
    let willSendCredits = false;
    
    if (!hasPump) {
      yield "acquire_fuel";
      await ensureDocked(ctx);

      // First check faction storage for fuel cells
      ctx.log("rescue", "Checking faction storage for fuel cells...");
      await bot.refreshFactionStorage();
      const factionFuelCells = bot.factionStorage?.find(i =>
        i.itemId.includes("fuel_cell") || i.itemId.includes("fuel") || i.itemId.includes("energy_cell")
      );
      
      if (factionFuelCells && factionFuelCells.quantity >= settings.rescueFuelCells) {
        ctx.log("rescue", `Found ${factionFuelCells.quantity}x ${factionFuelCells.name} in faction storage`);
        // collectFromStorage will be called after docking below
        hasFuelCells = true;
      }

      // If not in faction storage, check cargo
      if (!hasFuelCells) {
        await bot.refreshCargo();
        const fuelInCargo = bot.inventory.find(i =>
          i.itemId.includes("fuel_cell") || i.itemId.includes("fuel") || i.itemId.includes("energy_cell")
        );
        if (fuelInCargo && fuelInCargo.quantity > 0) {
          hasFuelCells = true;
          ctx.log("rescue", `Already have ${fuelInCargo.quantity}x ${fuelInCargo.name} in cargo`);
        }
      }

      // Try buying fuel cells from market as last resort
      if (!hasFuelCells) {
        ctx.log("rescue", "Checking market for fuel cells...");
        const marketResp = await bot.exec("view_market");

        if (marketResp.result && typeof marketResp.result === "object") {
          const mData = marketResp.result as Record<string, unknown>;
          const items = (
            Array.isArray(mData) ? mData :
            Array.isArray(mData.items) ? mData.items :
            Array.isArray(mData.market) ? mData.market :
            []
          ) as Array<Record<string, unknown>>;

          const fuelItem = items.find(i => {
            const id = ((i.item_id as string) || (i.id as string) || "").toLowerCase();
            return id.includes("fuel_cell") || id.includes("fuel") || id.includes("energy_cell");
          });

          if (fuelItem) {
            const fuelId = (fuelItem.item_id as string) || (fuelItem.id as string) || "";
            const price = (fuelItem.price as number) || (fuelItem.buy_price as number) || 0;
            const available = (fuelItem.quantity as number) || (fuelItem.stock as number) || 0;
            const qty = Math.min(settings.rescueFuelCells, available);

            if (qty > 0 && (price * qty) <= bot.credits) {
              ctx.log("rescue", `Buying ${qty}x fuel cells (${price}cr each)...`);
              const buyResp = await bot.exec("buy", { item_id: fuelId, quantity: qty });
              if (!buyResp.error) {
                hasFuelCells = true;
                ctx.log("rescue", `Acquired ${qty}x fuel cells`);
              } else {
                ctx.log("rescue", `Buy failed: ${buyResp.error.message}`);
              }
            }
          }
        }
      }

      // If we can't get fuel cells, send credits instead (if at same station)
      willSendCredits = !hasFuelCells && bot.credits >= settings.rescueCredits;

      if (!hasFuelCells && !willSendCredits) {
        ctx.log("error", "No fuel cells available and not enough credits to help — waiting for better situation...");
        // Fail the session if we can't acquire resources
        if (recoveredSession || getActiveRescueSession(bot.username)) {
          await failRescueSession(bot.username, "Could not acquire fuel cells or credits");
        }
        // Release the queue claim so another bot can try or the entry can be retried
        cleanupQueuedRescue(ctx, target.username, bot.username, false, "no fuel cells or credits available");
        await ctx.sleep(settings.scanIntervalSec * 1000);
        continue;
      }
    } else {
      // Has Refueling Pump - no need for fuel cells
      willSendCredits = false;
    }

    // ── Navigate to stranded bot's system ──
    ctx.log("rescue", `🔍 Navigation debug (2nd path): target.system=${target?.system}, bot.system=${bot.system}, isMayday=${isMaydayTarget}, isManual=${isManualRescueTarget}`);
    yield "navigate_to_target";
    await ensureUndocked(ctx);

    // ── Explicit system navigation for fleet rescues (our own bots) ──
    // This guarantees we jump to the target system BEFORE any POI travel attempt.
    if (target.system && normalizeSystemName(target.system) !== normalizeSystemName(bot.system) && !isMaydayTarget) {
      ctx.log("rescue", `🚀 Fleet rescue: navigating to target system ${target.system} (from ${bot.system}) before attempting POI ${target.poi}...`);

      // Capture jump count for billing (same as mayday path)
      let jumpsToTarget = 0;
      try {
        const routeResp = await bot.exec("find_route", { target_system: target.system });
        if (!routeResp.error && routeResp.result) {
          const route = routeResp.result as Record<string, unknown>;
          jumpsToTarget = (route.total_jumps as number) || 0;
          ctx.log("rescue", `📍 Route to target: ${jumpsToTarget} jump${jumpsToTarget !== 1 ? 's' : ''}`);
        }
      } catch (e) {
        ctx.log("warn", `Could not calculate route to ${target.system} for billing: ${e}`);
      }

      // Snapshot original target info for movement checks during navigation (fleet bots can still jump)
      const originalTargetSystem = target.system;
      const originalTargetPoi = target.poi;
      const originalTargetFuel = target.fuelPct;
      const originalTargetDocked = target.docked;

      // Set when an en-route check cancels the mission (target refueled/moved),
      // so the `!arrived` handler below can tell a deliberate stand-down apart
      // from an actual navigation failure. Held in an object because it is
      // assigned from inside the onJump closure.
      const enRouteAbort: { reason: string | null } = { reason: null };

      const arrived = await navigateToSystem(ctx, target.system, {
        fuelThresholdPct: settings.refuelThreshold,
        hullThresholdPct: 30,
        onJump: async (jumpNumber: number) => {
          // Re-check our fleet bot's fuel AND position on every jump: they can
          // refuel or move while we're en-route, and this is a fleet target so
          // it's flagged against the fleet fuelThreshold.
          const statusCheck = await checkTargetStillNeedsRescue(
            ctx,
            target.username,
            originalTargetFuel,
            originalTargetSystem,
            originalTargetDocked,
            { rescueFuelThresholdPct: settings.fuelThreshold },
          );
          if (!statusCheck.needsRescue) {
            enRouteAbort.reason = statusCheck.reason || "target moved or refueled";
            ctx.log("rescue", `🛑 ABORTING fleet navigation - ${enRouteAbort.reason}`);
            return false; // stop navigateToSystem
          }
          if (jumpNumber % 3 === 0 && statusCheck.currentFuelPct !== null) {
            ctx.log("rescue", `📍 Jump ${jumpNumber}: ${target.username} at ${statusCheck.currentFuelPct}% fuel in ${statusCheck.currentSystem}`);
          }
          return true;
        },
      });
      if (!arrived) {
        // Distinguish "we stood down on purpose" from "we couldn't get there".
        // A per-jump check that finds the target refueled (or moved) is a
        // successful outcome, not a navigation failure, so don't log it as an
        // error or count it toward the consecutive-failure abort.
         if (enRouteAbort.reason) {
           ctx.log("rescue", `✅ Fleet rescue for ${target.username} called off en-route — ${enRouteAbort.reason}`);
           if (getActiveRescueSession(bot.username)) {
             await failRescueSession(bot.username, `Called off en-route: ${enRouteAbort.reason}`);
           }
           // Target resolved their fuel situation (refueled/moved) — remove the
           // queue entry so it doesn't linger as a stale pending rescue.
           cleanupQueuedRescue(ctx, target.username, bot.username, true, enRouteAbort.reason);
           await ctx.sleep(settings.scanIntervalSec * 1000);
           continue;
         }

        ctx.log("error", `Could not reach fleet target system ${target.system} for ${target.username} (or target moved during travel)`);
        
        const activeSession = getActiveRescueSession(bot.username);
        if (activeSession) {
          await failRescueSession(bot.username, `Could not reach target system ${target.system}`);
        }
        // Release the queue claim so another bot can attempt this rescue
        cleanupQueuedRescue(ctx, target.username, bot.username, false, "could not reach target system");
        
        if (isMaydayTarget) {
          const mayday = getNextMayday();
          if (mayday) markMaydayHandled(mayday);
        }
        
        await ctx.sleep(settings.scanIntervalSec * 1000);
        continue;
      }

      // Record the jumps in the session so billing at the end gets a real number
      if (recoveredSession || getActiveRescueSession(bot.username)) {
        await updateRescueSession(bot.username, { state: "at_system", jumpsCompleted: jumpsToTarget });
      }

      ctx.log("rescue", `✓ Arrived in ${target.system} — now proceeding to POI travel for ${target.username}`);
    }

    if (target.system && normalizeSystemName(target.system) !== normalizeSystemName(bot.system) && isMaydayTarget) {
      // ── PIRATE TRAP DETECTION: Check if this is a false flag using our bot names (MAYDAY only) ──
      const trapCheck = await checkForPirateTrap(ctx, target.username, target.system, isMaydayTarget, {
        maydayMaxJumps: settings.maydayMaxJumps
      });
      if (trapCheck.isTrap) {
        ctx.log("rescue", `🚨 ABORTING RESCUE - ${trapCheck.reason}`);
        ctx.log("rescue", `🚨 This appears to be a PIRATE TRAP using false flag operation`);
        
        // Fail the rescue session if one exists
        const activeSession = getActiveRescueSession(bot.username);
        if (activeSession) {
          await failRescueSession(bot.username, `Aborted - pirate trap detected: ${trapCheck.reason}`);
        }
        // Target is a trap — mark queue entry as completed so it doesn't linger
        cleanupQueuedRescue(ctx, target.username, bot.username, true, `pirate trap: ${trapCheck.reason}`);
        
        // Mark MAYDAY as handled to prevent re-triggering
        if (isMaydayTarget) {
          const mayday = getNextMayday();
          if (mayday) markMaydayHandled(mayday);
        }
        
        await ctx.sleep(settings.scanIntervalSec * 1000);
        continue;
      }

      // ── PIRATE BASE PROXIMITY CHECK: Block navigation to systems near pirate bases ──
      // This is a HARD BLOCK - do not attempt to navigate to blacklisted systems
      // (unless ignoreBlacklist is enabled)
      const { getEffectiveSystemBlacklist } = await import("../web/server.js");
      const blacklist = settings.ignoreBlacklist ? [] : getEffectiveSystemBlacklist(bot);
      const normalizeSysName = (name: string) => name.toLowerCase().replace(/_/g, ' ').trim();
      
      const isTargetBlacklisted = !settings.ignoreBlacklist && blacklist.some(b => normalizeSysName(b) === normalizeSysName(target.system));
      if (isTargetBlacklisted) {
        ctx.log("rescue", `🚫 BLOCKED: Target system ${target.system} is BLACKLISTED (likely near pirate base)`);
        ctx.log("rescue", `🚫 ABORTING RESCUE - cannot navigate to blacklisted system`);
        
        const activeSession = getActiveRescueSession(bot.username);
        if (activeSession) {
          await failRescueSession(bot.username, "Aborted - target system is blacklisted");
        }
        // Target is in a blacklisted system — mark queue entry as completed
        cleanupQueuedRescue(ctx, target.username, bot.username, true, "target system blacklisted");
        
        if (isMaydayTarget) {
          const mayday = getNextMayday();
          if (mayday) markMaydayHandled(mayday);
        }
        
        await ctx.sleep(settings.scanIntervalSec * 1000);
        continue;
      }

      // Also check if route to target passes through blacklisted systems
      // Try multiple routes if the first one is blocked
      let routeToTarget: Array<{ system_id: string; name: string }> | null = null;
      let routeAttempts = 0;
      const MAX_ROUTE_ATTEMPTS = 3;
      
      while (routeAttempts < MAX_ROUTE_ATTEMPTS && !routeToTarget) {
        routeAttempts++;
        
        // First try the mapped route (uses blacklist internally)
        if (routeAttempts === 1) {
          const mappedRoute = mapStore.findRoute(bot.system, target.system, blacklist);
          if (mappedRoute && mappedRoute.length > 1) {
            routeToTarget = mappedRoute.map((sysId, idx) => ({
              system_id: sysId,
              name: sysId,
            }));
            ctx.log("rescue", `📍 Route attempt ${routeAttempts}: Found safe mapped route (${routeToTarget.length} systems)`);
          } else {
            ctx.log("rescue", `📍 Route attempt ${routeAttempts}: No mapped route found, trying server...`);
          }
        }
        
        // Second attempt: Query server for route
        if (!routeToTarget && routeAttempts === 2) {
          try {
            const routeResp = await bot.exec("find_route", { target_system: target.system });
            if (!routeResp.error && routeResp.result) {
              const route = routeResp.result as Record<string, unknown>;
              const routeData = route.route as Array<{ system_id: string; name: string }> | undefined;
              
              if (routeData && routeData.length > 0) {
                const blacklistedOnRoute = routeData.find(r =>
                  blacklist.some(b => normalizeSysName(b) === normalizeSysName(r.system_id))
                );
                
                if (!blacklistedOnRoute) {
                  routeToTarget = routeData;
                  ctx.log("rescue", `📍 Route attempt ${routeAttempts}: Found safe server route (${routeToTarget.length} systems)`);
                } else {
                  ctx.log("rescue", `📍 Route attempt ${routeAttempts}: Server route blocked by "${blacklistedOnRoute.system_id}"`);
                }
              }
            }
          } catch (e) {
            ctx.log("warn", `Route attempt ${routeAttempts} failed: ${e}`);
          }
        }
        
        // Third attempt: Try server route and filter out blacklisted systems manually
        if (!routeToTarget && routeAttempts === 3) {
          try {
            const routeResp = await bot.exec("find_route", { target_system: target.system });
            if (!routeResp.error && routeResp.result) {
              const route = routeResp.result as Record<string, unknown>;
              const routeData = route.route as Array<{ system_id: string; name: string }> | undefined;
              
              if (routeData && routeData.length > 1) {
                const blockedIdx = routeData.findIndex(r =>
                  blacklist.some(b => normalizeSysName(b) === normalizeSysName(r.system_id))
                );
                
                if (blockedIdx > 0) {
                  const beforeBlocked = routeData[blockedIdx - 1]?.system_id;
                  const afterBlocked = routeData[blockedIdx + 1]?.system_id;
                  
                  if (beforeBlocked && afterBlocked) {
                    ctx.log("rescue", `📍 Route attempt ${routeAttempts}: Trying to bypass blocked system "${routeData[blockedIdx].system_id}"`);
                    
                    const altRoute = mapStore.findRoute(beforeBlocked, afterBlocked, blacklist);
                    if (altRoute && altRoute.length > 1) {
                      const beforePortion = routeData.slice(0, blockedIdx);
                      const afterPortion = routeData.slice(blockedIdx + 1);
                      
                      const altPortion = altRoute.slice(1, -1).map(sysId => ({
                        system_id: sysId,
                        name: sysId,
                      }));
                      
                      routeToTarget = [...beforePortion, ...altPortion, ...afterPortion];
                      ctx.log("rescue", `📍 Route attempt ${routeAttempts}: Found bypass route! Total ${routeToTarget.length} systems`);
                    }
                  }
                }
              }
            }
          } catch (e) {
            ctx.log("warn", `Route attempt ${routeAttempts} failed: ${e}`);
          }
        }
        
        if (!routeToTarget && routeAttempts < MAX_ROUTE_ATTEMPTS) {
          ctx.log("rescue", `📍 Route attempt ${routeAttempts} failed - retrying in 1s...`);
          await ctx.sleep(1000);
        }
      }
      
      if (!routeToTarget) {
        ctx.log("rescue", `🚫 BLOCKED: All routes to ${target.system} pass through blacklisted systems`);
        ctx.log("rescue", `🚫 ABORTING RESCUE - no safe route available after ${MAX_ROUTE_ATTEMPTS} attempts`);
        
        const activeSession = getActiveRescueSession(bot.username);
        if (activeSession) {
          await failRescueSession(bot.username, "Aborted - route passes through blacklisted system");
        }
        // Target is unreachable via safe routes — mark queue entry as completed
        cleanupQueuedRescue(ctx, target.username, bot.username, true, "no safe route available");
        
        if (isMaydayTarget) {
          const mayday = getNextMayday();
          if (mayday) markMaydayHandled(mayday);
        }
        
        await ctx.sleep(settings.scanIntervalSec * 1000);
        continue;
      }

      ctx.log(logCategory, `Navigating to ${target.system}...`);

      // ── PIRATE AWARENESS: Check if target system is near a pirate stronghold ──
      const proximityCheck = await checkPirateStrongholdProximity(ctx, target.system, 3);
      if (proximityCheck.nearStronghold) {
        ctx.log("combat", `⚠️ PIRATE ALERT: Target system ${target.system} is only ${proximityCheck.jumpsToStronghold} jump(s) from pirate base ${proximityCheck.nearestStronghold}!`);
        ctx.log("combat", `🚨 Operating with EXTREME pirate awareness - ready to flee at first sight!`);
      }

      // Track jumps for billing - get route before navigating
      let jumpsToTarget = 0;
      try {
        const routeResp = await bot.exec("find_route", { target_system: target.system });
        if (!routeResp.error && routeResp.result) {
          const route = routeResp.result as Record<string, unknown>;
          jumpsToTarget = (route.total_jumps as number) || 0;
          ctx.log("rescue", `📍 Route to target: ${jumpsToTarget} jump${jumpsToTarget !== 1 ? 's' : ''}`);
        }
      } catch (e) {
        ctx.log("warn", `Could not calculate route to ${target.system}: ${e}`);
      }

      // Set when an en-route check cancels the MAYDAY mission (target refueled/moved),
      // so the `!arrived` handler below can distinguish a deliberate stand-down from
      // an actual navigation failure.
      const maydayEnRouteAbort: { reason: string | null } = { reason: null };

      const safetyOpts = {
        fuelThresholdPct: settings.refuelThreshold,
        hullThresholdPct: 30,
        onJump: async (jumpNumber: number) => {
          // Check if target still needs rescue on every jump.
          // This branch only runs for MAYDAY targets, so verify against the
          // MAYDAY fuel threshold rather than the fleet one.
          const statusCheck = await checkTargetStillNeedsRescue(
            ctx,
            target!.username,
            target!.fuelPct,
            target!.system,
            target!.docked,
            { rescueFuelThresholdPct: settings.maydayFuelThreshold },
          );

          if (!statusCheck.needsRescue) {
            maydayEnRouteAbort.reason = statusCheck.reason || "target moved or refueled";
            ctx.log("rescue", `🛑 ABORTING rescue - ${maydayEnRouteAbort.reason}`);
            return false; // Abort navigation
          }

          // Log progress every 5 jumps
          if (jumpNumber % 5 === 0 && statusCheck.currentFuelPct !== null) {
            ctx.log("rescue", `📍 Jump ${jumpNumber}: ${target!.username} fuel at ${statusCheck.currentFuelPct}% in ${statusCheck.currentSystem}`);
          }

          return true; // Continue navigation
        },
      };
      const arrived = await navigateToSystem(ctx, target.system, safetyOpts);
      if (!arrived) {
        // Distinguish "we stood down on purpose" (target refueled/moved) from
        // "we couldn't get there" (real navigation failure).
        if (maydayEnRouteAbort.reason) {
          ctx.log("rescue", `✅ MAYDAY rescue for ${target.username} called off en-route — ${maydayEnRouteAbort.reason}`);
          if (getActiveRescueSession(bot.username)) {
            await failRescueSession(bot.username, `Called off en-route: ${maydayEnRouteAbort.reason}`);
          }
          // Target resolved their fuel situation — clean up the queue entry
          cleanupQueuedRescue(ctx, target.username, bot.username, true, maydayEnRouteAbort.reason);
          if (isMaydayTarget) {
            const mayday = getNextMayday();
            if (mayday) markMaydayHandled(mayday);
          }
          await ctx.sleep(settings.scanIntervalSec * 1000);
          continue;
        }

        // Track consecutive failures to prevent infinite retry loops
        const activeSession = getActiveRescueSession(bot.username);
        const failureReason = `Could not reach ${target.system}`;

        if (activeSession) {
          const failures = (activeSession.consecutiveFailures || 0) + 1;
          await updateRescueSession(bot.username, {
            consecutiveFailures: failures,
            lastFailureReason: failureReason
          });

          if (failures >= 3) {
            ctx.log("error", `❌ ${failureReason} — ABORTING after ${failures} consecutive failures`);
            await failRescueSession(bot.username, `Aborted after ${failures} consecutive navigation failures`);
            if (isMaydayTarget) {
              const mayday = getNextMayday();
              if (mayday) markMaydayHandled(mayday);
            }
            // Release the queue claim so another bot can attempt this rescue
            cleanupQueuedRescue(ctx, target.username, bot.username, false, "navigation failed after 3 attempts");
            await ctx.sleep(settings.scanIntervalSec * 1000);
            continue;
          }

          ctx.log("error", `${failureReason} — failure #${failures}/3, will retry next scan`);
        } else {
          ctx.log("error", `${failureReason} — will retry next scan`);
          if (recoveredSession) {
            await failRescueSession(bot.username, "Could not reach target system");
            if (isMaydayTarget) {
              const mayday = getNextMayday();
              if (mayday) markMaydayHandled(mayday);
            }
          }
        }
        // Release the queue claim so another bot can attempt this rescue
        cleanupQueuedRescue(ctx, target.username, bot.username, false, "could not reach target system");
        await ctx.sleep(settings.scanIntervalSec * 1000);
        continue;
      }

      // Update session state and jumps after successful navigation
      if (recoveredSession || getActiveRescueSession(bot.username)) {
        await updateRescueSession(bot.username, { state: "at_system", jumpsCompleted: jumpsToTarget });
      }
    }

    if (bot.state !== "running") break;

    // ── Travel to stranded bot's POI ──
    if (target.poi) {
      yield "travel_to_target";

      // CRITICAL: Refresh target's current position from fleet status after arriving at system
      // This ensures we have the most up-to-date location, especially for bots that may have moved
      const fleet = await getTrackingFleet(ctx);
      const targetBot = fleet.find(b => b.username === target.username);
      if (targetBot) {
        const oldSystem = target.system;
        const oldPoi = target.poi;
        target.system = targetBot.system || target.system;
        target.poi = targetBot.poi || target.poi;
        target.docked = targetBot.docked;
        if (oldSystem !== target.system || oldPoi !== target.poi) {
          ctx.log("rescue", `📍 Target position updated after arrival: ${oldSystem}/${oldPoi} -> ${target.system}/${target.poi}`);
        }
      } else {
        ctx.log("rescue", `⚠️ Target ${target.username} not in fleet status - using cached location: ${target.system}/${target.poi}`);
      }

      // For our own bots, do an additional refresh to handle hidden POI scenarios
      const isOurBot = isOwnBot(target.username);
      if (isOurBot) {
         ctx.log("rescue", `🔄 Additional position refresh for our own bot ${target.username}...`);
        const fleet2 = await getTrackingFleet(ctx);
        const targetBot2 = fleet2.find(b => b.username === target.username);
        if (targetBot2) {
          target.poi = targetBot2.poi || target.poi;
          target.system = targetBot2.system || target.system;
          target.docked = targetBot2.docked;
        }
      }

      // If the target moved to a different system while we were traveling (fleet bots can still jump),
      // chase them to the new system before trying the (now-stale) POI.
      if (target.system && normalizeSystemName(target.system) !== normalizeSystemName(bot.system)) {
        ctx.log("rescue", `🔄 Fleet target moved to ${target.system} while we were en-route — navigating there now...`);
        const arrived2 = await navigateToSystem(ctx, target.system, {
          fuelThresholdPct: settings.refuelThreshold,
          hullThresholdPct: 30,
        });
         if (!arrived2) {
           ctx.log("error", `Could not follow target to new system ${target.system}`);
           const activeSession = getActiveRescueSession(bot.username);
           if (activeSession) {
             await failRescueSession(bot.username, `Could not follow target to ${target.system}`);
           }
           // Release the queue claim so another bot can attempt this rescue
           cleanupQueuedRescue(ctx, target.username, bot.username, false, "could not follow target to new system");
           if (isMaydayTarget) {
            const mayday = getNextMayday();
            if (mayday) markMaydayHandled(mayday);
          }
          await ctx.sleep(settings.scanIntervalSec * 1000);
          continue;
        }
        ctx.log("rescue", `✓ Now in ${target.system} with the target`);
      }

      // Track attempts for hidden POI detection
      let travelAttempts = 0;
      let maxTravelAttempts = isOurBot ? 5 : 3; // Retry more for our own bots, but always try search for others
      let travelSuccess = false;
      let searchAttempted = false; // Track if we've tried the hidden POI search

      while (travelAttempts < maxTravelAttempts && !travelSuccess) {
        travelAttempts++;

        // For our own bots, refresh position on each attempt
        if (isOurBot && travelAttempts > 1) {
          ctx.log("rescue", `🔄 Re-refreshing position for ${target.username} (attempt ${travelAttempts})...`);
          const fleet = await getTrackingFleet(ctx);
          const targetBot = fleet.find(b => b.username === target.username);
          if (targetBot) {
            target.poi = targetBot.poi || target.poi;
            target.system = targetBot.system || target.system;
            target.docked = targetBot.docked;
            ctx.log("rescue", `📍 Position refreshed: ${target.system}/${target.poi}`);
          }
        }

        // Resolve POI name to POI ID by querying system info
        let targetPoiId: string | null = null;
        let targetPoiName: string = target.poi;

        try {
          const { pois } = await getSystemInfo(ctx);
          const targetPoiLower = target.poi.toLowerCase();

          // Find POI by matching against both name and id (fleet status often reports the id,
          // while get_system may return a display name or vice-versa). This was causing
          // real POIs like "errai_belt" to be falsely declared unresolvable.
          const matchedPoi = pois.find(p => {
            const pName = (p.name || "").toLowerCase();
            const pId = (p.id || "").toLowerCase();
            return pName === targetPoiLower || pId === targetPoiLower;
          });
          if (matchedPoi) {
            targetPoiId = matchedPoi.id;
            targetPoiName = matchedPoi.name || matchedPoi.id;
            ctx.log(logCategory, `Resolved POI "${target.poi}" -> ID: ${targetPoiId}`);
          } else {
            // Try partial match as fallback (again on both fields)
            const partialMatch = pois.find(p => {
              const pName = (p.name || "").toLowerCase();
              const pId = (p.id || "").toLowerCase();
              return pName.includes(targetPoiLower) || targetPoiLower.includes(pName) ||
                     pId.includes(targetPoiLower) || targetPoiLower.includes(pId);
            });
            if (partialMatch) {
              targetPoiId = partialMatch.id;
              targetPoiName = partialMatch.name || partialMatch.id;
              ctx.log(logCategory, `Partial POI match: "${target.poi}" -> ID: ${targetPoiId}`);
            }
          }

          // Debug aid: if still no match, dump a few POI names/ids so we can see what the system actually returned
          if (!targetPoiId) {
            const sample = pois.slice(0, 8).map(p => `${p.id || p.name}`).join(', ');
            ctx.log("rescue", `POI resolution failed for "${target.poi}" — system returned ${pois.length} POIs. Sample: ${sample}`);
          }
          // Note: even if the current get_system list doesn't contain the exact name/id the fleet bot is reporting,
          // we still let the raw travelTarget (the value the bot itself reported) be attempted.
          // Many "belt", "star", hidden, or dynamic POIs only become travelable via the raw value or the
          // jump-out-and-back discovery. We only apply long cooldown after actual repeated travel failures.
        } catch (e) {
          ctx.log("warn", `Could not query system POIs: ${e}`);
        }

        // Use POI ID if resolved, otherwise fall back to name
        const travelTarget = targetPoiId || target.poi;

        ctx.log(logCategory, `Traveling to ${target.username}'s location (${targetPoiName})... (attempt ${travelAttempts}/${maxTravelAttempts})`);
        const travelResp = await bot.exec("travel", { target_poi: travelTarget });
        // CRITICAL: Check for battle interrupt error
        if (travelResp.error) {
          const errMsg = travelResp.error.message.toLowerCase();
          if (travelResp.error.code === "battle_interrupt" || errMsg.includes("interrupted by battle") || errMsg.includes("interrupted by combat")) {
            ctx.log("combat", `Travel interrupted by battle! ${travelResp.error.message} - fleeing!`);
            await fleeFromBattle(ctx);
            await ctx.sleep(5000);
            continue;
          }
        }
        if (travelResp.error && !travelResp.error.message.includes("already")) {
          ctx.log("error", `Travel failed: ${travelResp.error.message}`);

          // Check if this might be a hidden POI - try jumping out and back
          // This can happen for ANY bot (not just our own) when they're in a hidden POI
          const isUnknownDestination = travelResp.error.message.toLowerCase().includes("unknown");
          
          if ((isOurBot || isUnknownDestination) && !searchAttempted && travelAttempts < maxTravelAttempts) {
            ctx.log("rescue", `🔀 Possible hidden POI detected! Attempting jump-out-and-back to find ${target.username}...`);
            searchAttempted = true;

            // Find all connected systems (jump gates) to try
            const { pois } = await getSystemInfo(ctx);
            const jumpGates = pois.filter(p => p.type === "jump_gate" || p.type === "stargate");

            if (jumpGates.length > 0) {
              ctx.log("rescue", `📍 Found ${jumpGates.length} connected system(s) to search: ${jumpGates.map(g => g.name).join(', ')}`);
              
              // Try each connected system until we find the hidden POI
              let foundHiddenPoi = false;
              for (const jumpGate of jumpGates) {
                if (foundHiddenPoi) break; // Stop if we already found it
                
                ctx.log("rescue", `🚀 Trying jump to ${jumpGate.name} to reset entry...`);
                const jumpResp = await bot.exec("travel", { target_poi: jumpGate.id });

                if (!jumpResp.error || jumpResp.error.message.includes("already")) {
                  // Now jump back to the target POI
                  await ctx.sleep(2000); // Brief pause for system to update

                  ctx.log("rescue", `🚀 Jumping back to ${targetPoiName} from ${jumpGate.name}...`);
                  const returnResp = await bot.exec("travel", { target_poi: travelTarget });

                  if (!returnResp.error || returnResp.error.message.includes("already")) {
                    ctx.log("rescue", `✓ Successfully jumped back in from ${jumpGate.name} - found hidden POI!`);
                    bot.poi = targetPoiName;
                    travelSuccess = true;
                    foundHiddenPoi = true;
                  } else {
                    ctx.log("warn", `Return jump from ${jumpGate.name} failed: ${returnResp.error?.message}`);
                  }
                } else {
                  ctx.log("warn", `Jump to ${jumpGate.name} failed: ${jumpResp.error?.message}`);
                }
              }
              
              if (!foundHiddenPoi) {
                ctx.log("warn", `Hidden POI search completed - tried all ${jumpGates.length} connected system(s) without success`);
              }
            } else {
              ctx.log("warn", `No jump gates found to reset entry`);
            }
          } else if (!isOurBot && !isUnknownDestination) {
            // Try docking at station to send gift instead
          }
        } else {
          // Success - update bot.poi with the resolved name
          bot.poi = targetPoiName;
          travelSuccess = true;
        }

        // If we haven't succeeded and this is our bot, refresh position again
        if (!travelSuccess && isOurBot && travelAttempts < maxTravelAttempts) {
          ctx.log("rescue", `⏳ Waiting before next attempt for ${target.username}...`);
          await ctx.sleep(3000);
        }
      }

      if (!travelSuccess) {
        ctx.log("error", `Failed to reach ${target.username} at ${target.poi} after ${maxTravelAttempts} attempts`);
        
        // If we attempted the hidden POI search but still couldn't reach, try one more thing:
        // Check if the target is actually in the system by looking at fleet status
        const isOurBot = isOwnBot(target.username);
        if (isOurBot) {
          ctx.log("rescue", `🔍 Checking fleet status for ${target.username} after travel failure...`);
          const fleet = await getTrackingFleet(ctx);
          const targetBot = fleet.find(b => b.username === target.username);
          
          if (targetBot && targetBot.system === target.system) {
            ctx.log("rescue", `✓ Target ${target.username} is confirmed in ${target.system} (POI: ${targetBot.poi})`);
            ctx.log("rescue", `🔀 Hidden POI confirmed! Retrying with fresh POI information...`);
            
            // Update target info and try one more time with a fresh travel attempt
            target.poi = targetBot.poi || target.poi;
            
            // Try the search function one more time with ALL connected systems
            const { pois } = await getSystemInfo(ctx);
            const jumpGates = pois.filter(p => p.type === "jump_gate" || p.type === "stargate");
            
            if (jumpGates.length > 0) {
              ctx.log("rescue", `🚀 Final attempt: Trying all ${jumpGates.length} connected system(s) to find hidden POI...`);
              let foundInFinalAttempt = false;
              
              for (const jumpGate of jumpGates) {
                if (foundInFinalAttempt) break;
                
                ctx.log("rescue", `🚀 Jumping to ${jumpGate.name}...`);
                const jumpResp = await bot.exec("travel", { target_poi: jumpGate.id });
                
                if (!jumpResp.error || jumpResp.error.message.includes("already")) {
                  await ctx.sleep(2000);
                  ctx.log("rescue", `🚀 Jumping back to ${target.poi} from ${jumpGate.name}...`);
                  const returnResp = await bot.exec("travel", { target_poi: target.poi });
                  
                  if (!returnResp.error || returnResp.error.message.includes("already")) {
                    ctx.log("rescue", `✓ Successfully found hidden POI on final attempt via ${jumpGate.name}!`);
                    bot.poi = target.poi;
                    travelSuccess = true;
                    foundInFinalAttempt = true;
                  } else {
                    ctx.log("warn", `Final return jump from ${jumpGate.name} failed: ${returnResp.error?.message}`);
                  }
                } else {
                  ctx.log("warn", `Final jump to ${jumpGate.name} failed: ${jumpResp.error?.message}`);
                }
              }
              
              if (!foundInFinalAttempt) {
                ctx.log("error", `Final search attempt failed - tried all ${jumpGates.length} connected system(s)`);
              }
            }
          }
        }
        
        // If still no success after all attempts, we need to handle the failure
        if (!travelSuccess) {
          ctx.log("error", `All rescue attempts failed for ${target.username} at ${target.poi}`);
          
          // For our own bots, don't record as ghost - they're just in a hidden POI
          if (isOurBot) {
            ctx.log("rescue", `👻 Our bot ${target.username} not reachable - likely in hidden POI`);
            ctx.log("rescue", `💡 Will retry rescue when bot is in a visible location`);

            // Cooldown to avoid fast-loop spam on persistent hidden POIs
            ownBotRescueCooldown.set(target.username, Date.now() + 5 * 60 * 1000);
            
            // Return home and retry later
            if (homeSystem && normalizeSystemName(bot.system) !== normalizeSystemName(homeSystem)) {
              ctx.log("rescue", `🏠 Returning home before retry...`);
              await ensureUndocked(ctx);
              const safetyOpts = { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: 30, skipBlacklist: settings.ignoreBlacklist };
              const arrived = await navigateToSystem(ctx, homeSystem, safetyOpts);
              if (arrived) {
                ctx.log("rescue", `✓ Arrived at home system ${homeSystem}`);
              }
            }
            
            // Don't fail the session permanently - just continue the loop
            await ctx.sleep(10000);
            continue;
           } else {
            // For non-own bots, record ghost and fail normally
            recordGhost(target.username);
            const currentGhosts = getPlayerRecord(target.username).ghostCount;
            if (currentGhosts < 0) {
              ctx.log("rescue", `👻 Skipped ghost recording for ${target.username} (our own bot)`);
            } else {
              ctx.log("rescue", `👻 Recorded ghost incident for ${target.username} (total ghosts: ${currentGhosts})`);
              if (currentGhosts >= 5) {
                ctx.log("rescue", `⚠️ ${target.username} has ${currentGhosts} ghost incidents (>=5 threshold). Continued ghosting will result in permanent blacklist!`);
              }
            }

// Send grumpy faction chat message about being ghosted
            if (!settings.disableFactionAnnouncements) {
                const aiChatService = (globalThis as any).aiChatService;
                if (aiChatService && typeof aiChatService.sendFactionMessage === "function") {
                    try {
                        const result = await aiChatService.sendFactionMessage(bot, {
                            messageType: "rescue_no_show",
                            targetName: target.username,
                            isMayday: isMaydayTarget,
                            isBot: !isMaydayTarget,
                            currentSystem: bot.system,
                            targetSystem: target.system,
                            targetPoi: target.poi || undefined,
                        });
                        if (!result.ok) {
                            ctx.log("ai_chat_debug", `Faction announcement (no_show) skipped: ${result.error}`);
                        } else {
                            ctx.log("rescue", `📢 Faction announcement sent: ${result.message}`);
                        }
                    } catch (e) {
                        ctx.log("warn", `AI faction message (no_show) failed: ${e}`);
                    }
                }
            } else {
                ctx.log("rescue", `🔇 Faction announcement disabled for this rescue`);
            }
           }
          
          if (recoveredSession || getActiveRescueSession(bot.username)) {
            await failRescueSession(bot.username, "Could not reach target - all attempts failed");
          }
          // Release the queue claim so another bot can attempt this rescue
          cleanupQueuedRescue(ctx, target.username, bot.username, false, "all POI travel attempts failed");
          markMaydayHandled({ sender: target.username, system: target.system, poi: target.poi || "", fuelPct: target.fuelPct, timestamp: Date.now(), currentFuel: 0, maxFuel: 0, rawMessage: "" });

          // Return home after failed rescue
          if (homeSystem && normalizeSystemName(bot.system) !== normalizeSystemName(homeSystem)) {
            ctx.log("rescue", `🚨 All rescue attempts failed - returning home to safety...`);
            await ensureUndocked(ctx);
            const safetyOpts = { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: 30, skipBlacklist: settings.ignoreBlacklist };
            const arrived = await navigateToSystem(ctx, homeSystem, safetyOpts);
            if (arrived) {
              ctx.log("rescue", `✓ Arrived at home system ${homeSystem}`);
            }
          }
          continue;
        }
      }

      // Update session state after traveling to POI
      if (recoveredSession || getActiveRescueSession(bot.username)) {
        await updateRescueSession(bot.username, { state: "at_poi" });
      }

      // Skip faction chat announcement for arrival - save cooldown for completion message
    }

    // ── Deliver fuel ──
    yield "deliver_fuel";

    // Update session state before fuel delivery
    if (recoveredSession || getActiveRescueSession(bot.username)) {
      await updateRescueSession(bot.username, { state: "delivering_fuel" });
    }

    // Tracks whether we ACTUALLY delivered fuel/help this mission. Only when this
    // is true may we bill the player and announce a completed rescue. A failed
    // refuel (target not found / tank already full because someone else got there
    // first / moved away / any error) must NOT be billed or reported as success.
    let rescueDelivered = false;
    // Set when the refuel failed specifically because the target's tank was
    // already full — i.e. another rescuer beat us to it. We treat this as a
    // "no charge, already handled" case rather than a no-show ghost.
    let alreadyRescuedByOther = false;
    // Set when the refuel failed because the target could not be located
    // (cloaked/full/unreachable). Treated like "already handled" for queue
    // cleanup so a stale entry can't block the queue forever.
    let targetNotFound = false;

    // Check if target is actually at the location (for non-station targets)
    let targetFound = true;
    if (!target.docked) {
      // For our own bots, do one final position refresh before checking
      const isOurBot = isOwnBot(target.username);
      if (isOurBot) {
        ctx.log("rescue", `🔄 Final position check for our bot ${target.username}...`);
        const fleet = await getTrackingFleet(ctx);
        const targetBot = fleet.find(b => b.username === target.username);
        if (targetBot) {
          const oldPoi = target.poi;
          target.poi = targetBot.poi || target.poi;
          target.system = targetBot.system || target.system;
          if (oldPoi !== target.poi) {
            ctx.log("rescue", `📍 Position updated: ${oldPoi} -> ${target.poi}`);
            // Try traveling to the new POI immediately
            ctx.log("rescue", `🚀 Traveling to updated position...`);
            const { pois } = await getSystemInfo(ctx);
            const targetPoiLower = target.poi.toLowerCase();
            const matchedPoi = pois.find(p => {
              const pName = (p.name || "").toLowerCase();
              const pId = (p.id || "").toLowerCase();
              return pName === targetPoiLower || pId === targetPoiLower;
            });
            if (matchedPoi) {
              const travelResp = await bot.exec("travel", { target_poi: matchedPoi.id });
              // CRITICAL: Check for battle interrupt error
              if (travelResp.error) {
                const errMsg = travelResp.error.message.toLowerCase();
                if (travelResp.error.code === "battle_interrupt" || errMsg.includes("interrupted by battle") || errMsg.includes("interrupted by combat")) {
                  ctx.log("combat", `Travel interrupted by battle! ${travelResp.error.message} - fleeing!`);
                  await fleeFromBattle(ctx);
                  await ctx.sleep(5000);
                  continue;
                }
              }
              bot.poi = target.poi;
            }
          }
        }
      }

      // Use get_nearby to verify target is present
      const nearbyResp = await bot.exec("get_nearby");
      // Check for battle notifications after get_nearby
      if (await checkBattleAfterCommand(ctx, nearbyResp.notifications, "get_nearby", battleState)) {
        ctx.log("combat", "Battle detected during scan - fleeing!");
        return;
      }
      if (!nearbyResp.error && nearbyResp.result) {
      // Check for pirates and flee if detected (cloaked ships ignore pirates)
      if (!(getRescueSettings().ignorePirateFleeWhenCloaked !== false && bot.isCloaked)) {
        const { checkAndFleeFromPirates } = await import("./common.js");
        const fled = await checkAndFleeFromPirates(ctx, nearbyResp.result);
        if (fled) {
          ctx.log("error", "Pirates detected - had to flee, rescue aborted");
          return;
        }
      }

        const data = nearbyResp.result as Record<string, unknown>;
        const players = Array.isArray(data.players) ? data.players :
                        Array.isArray(data.nearby) ? data.nearby :
                        Array.isArray(data.ships) ? data.ships : [];

        const targetHere = players.some(p => {
          const username = ((p.username as string) || (p.name as string) || "").toLowerCase();
          return username === target.username.toLowerCase();
        });

        if (!targetHere) {
          // Target not found in get_nearby - may be cloaked
          ctx.log("rescue", `${target.username} not found in get_nearby scan - may be cloaked or at hidden POI`);
          ctx.log("rescue", `Proceeding with refuel attempt - target may be present but cloaked`);
        }
      }
    }

    if (hasPump) {
      // Use Refueling Pump for direct refuel
      ctx.log(logCategory, `Initiating fuel transfer to ${target.username} using Refueling Pump...`);

      // Need to get the target's player ID for the refuel command
      const targetPlayerId = await findPlayerId(ctx, target.username);

       if (!targetPlayerId) {
         ctx.log("error", `Could not find player ID for ${target.username} — aborting transfer`);
         cleanupQueuedRescue(ctx, target.username, bot.username, true, "player ID not found");
         ownBotRescueCooldown.set(target.username, Date.now() + 5 * 60 * 1000);
         await ctx.sleep(settings.scanIntervalSec * 1000);
         continue;
       }

      // Calculate maximum fuel to deliver (capped by setting)
      const rescueSettings = getRescueSettings();
      const maxDeliverable = Math.min(Math.floor(bot.fuel / 3), rescueSettings.maxFuelDelivery);
      ctx.log("rescue", `Calculated max fuel to deliver: ${maxDeliverable} (1/3 of ${bot.fuel}, capped at ${rescueSettings.maxFuelDelivery})`);

      const refuelResp = await refuelTargetWithDecloak(ctx, target.username, targetPlayerId, maxDeliverable);

      // Attempt the refuel, with up to a couple of retargets if the player has
      // moved a short distance (1-2 systems) since we cached their location.
      const MAX_RETARGETS = 2;
      let retargets = 0;
      let refuelResult = refuelResp;

      while (true) {
        if (!refuelResult.error) {
          const result = refuelResult.result as Record<string, unknown> | undefined;
          let fuelDelivered = 0;
          if (result) {
            const fuelDelta = result.fuel as number || result.quantity as number || 0;
            const targetFuelNow = result.target_fuel_now as number || result.target_fuel as number || 0;
            fuelDelivered = Math.abs(fuelDelta);
            ctx.log(logCategory, `✓ Transferred ${fuelDelivered} fuel to ${target.username}`);
            ctx.log(logCategory, `  Their fuel: ${targetFuelNow}`);
          }
          ctx.log(logCategory, `Delivery complete for ${target.username}!`);
          rescueDelivered = true;

          // Track fuel delivered in session for billing
          if (recoveredSession || getActiveRescueSession(bot.username)) {
            await updateRescueSession(bot.username, { fuelDelivered });
          }

          // Skip faction chat here - billing code will send it after delay
          ctx.log("rescue", `Will send faction announcement after billing delay...`);
          break;
        }

        // Refuel returned an error.
        const errMsg = refuelResult.error.message;
        ctx.log("error", `Refuel command failed: ${errMsg}`);

        // ── Someone else already rescued them (tank full) ──
        const errLower = errMsg.toLowerCase();
        if (errLower.includes("target_tank_full") || errLower.includes("fuel tank is already full")) {
          alreadyRescuedByOther = true;
          ctx.log(logCategory, `ℹ️ ${target.username}'s tank is already full — another rescuer beat us to it. No charge.`);
          break;
        }

        // ── Target could not be located (cloaked/full/unreachable) ──
        // After a successful refuel the game stops returning "tank full" and
        // instead returns "player_not_found" to protect cloaked players. Treat
        // this as "already handled" so the queue entry is removed instead of
        // being retried forever.
        if (errLower.includes("player_not_found") || errLower.includes("not found")) {
          targetNotFound = true;
          ctx.log(logCategory, `ℹ️ ${target.username} not found (likely cloaked/full) — treating as already handled. No charge.`);
          break;
        }

        // ── BONUS: target moved a short distance — retarget and retry ──
        const movedLocation = parseDifferentLocationError(errMsg);
        if (movedLocation && retargets < MAX_RETARGETS) {
          const resolved = resolveSystemForLocationName(movedLocation);
          if (!resolved) {
            ctx.log(logCategory, `⚠️ ${target.username} moved to "${movedLocation}" but the system is unknown — cannot retarget`);
            break;
          }

          const jumps = jumpsBetweenSystems(bot.system, resolved.systemId);
          if (jumps === null || jumps > 2) {
            ctx.log(logCategory, `⚠️ ${target.username} moved to ${resolved.systemId} (${jumps ?? "unknown"} jumps away) — too far to retarget, aborting`);
            break;
          }

          retargets++;
          ctx.log(logCategory, `🔄 ${target.username} moved to ${resolved.poiName} (${resolved.systemId}, ${jumps} jump${jumps !== 1 ? "s" : ""} away) — retargeting (attempt ${retargets}/${MAX_RETARGETS})...`);

          target.system = resolved.systemId;
          target.poi = resolved.poiName;

          if (normalizeSystemName(bot.system) !== normalizeSystemName(resolved.systemId)) {
            await ensureUndocked(ctx);
            const safetyOpts = { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: 30, skipBlacklist: settings.ignoreBlacklist };
            const arrived = await navigateToSystem(ctx, resolved.systemId, safetyOpts);
            if (!arrived) {
              ctx.log("error", `Failed to reach ${target.username}'s new system ${resolved.systemId} — aborting retarget`);
              break;
            }
            if (recoveredSession || getActiveRescueSession(bot.username)) {
              const s = getActiveRescueSession(bot.username);
              const prevJumps = s?.jumpsCompleted || 0;
              await updateRescueSession(bot.username, { jumpsCompleted: prevJumps + jumps });
            }
          }

          if (resolved.poiId) {
            const travelResp = await bot.exec("travel", { target_poi: resolved.poiId });
            if (!travelResp.error) {
              bot.poi = resolved.poiName;
            }
          }

          // Retry the refuel at the new location
          refuelResult = await refuelTargetWithDecloak(ctx, target.username, targetPlayerId, maxDeliverable);
          continue;
        }

        // Not a recoverable error (or out of retargets) — stop.
        break;
      }
    } else if (target.docked) {
      // Target is docked — dock at same station and send gift
      ctx.log(logCategory, `${target.username} is docked — docking to send gift...`);
      const dockResp = await bot.exec("dock");
      if (!dockResp.error || dockResp.error.message.includes("already")) {
        bot.docked = true;
        await collectFromStorage(ctx);

        if (hasFuelCells) {
          // Send fuel cells
          await bot.refreshCargo();
          const fuelItem = bot.inventory.find(i =>
            i.itemId.includes("fuel_cell") || i.itemId.includes("fuel") || i.itemId.includes("energy_cell")
          );
          if (fuelItem) {
            ctx.log(logCategory, `Sending ${fuelItem.quantity}x ${fuelItem.name} to ${target.username}...`);
            await bot.exec("send_gift", {
              recipient: target.username,
              item_id: fuelItem.itemId,
              quantity: fuelItem.quantity,
              message: "Emergency fuel delivery from FuelRescue bot!",
            });
            // Track fuel cells delivered (estimate: 10 fuel per cell)
            if (recoveredSession || getActiveRescueSession(bot.username)) {
              await updateRescueSession(bot.username, { fuelDelivered: fuelItem.quantity * 10 });
            }
            rescueDelivered = true;
          }
        }

        if (willSendCredits || bot.credits >= settings.rescueCredits) {
          ctx.log(logCategory, `Sending ${settings.rescueCredits} credits to ${target.username}...`);
          await bot.exec("send_gift", {
            recipient: target.username,
            credits: settings.rescueCredits,
            message: "Emergency credits from FuelRescue bot — refuel ASAP!",
          });
          rescueDelivered = true;
        }

        ctx.log(logCategory, `Delivery complete for ${target.username}!`);

        // Skip faction chat here - billing code will send it after delay
        ctx.log("rescue", `Will send faction announcement after billing delay...`);
      }
    } else {
      // Target is in space — jettison fuel cells for them to scavenge
      if (hasFuelCells) {
        await bot.refreshCargo();
        const fuelItem = bot.inventory.find(i =>
          i.itemId.includes("fuel_cell") || i.itemId.includes("fuel") || i.itemId.includes("energy_cell")
        );
        if (fuelItem) {
          ctx.log(logCategory, `Jettisoning ${fuelItem.quantity}x ${fuelItem.name} for ${target.username} to collect...`);
          const jetResp = await bot.exec("jettison", {
            item_id: fuelItem.itemId,
            quantity: fuelItem.quantity,
          });
          if (jetResp.error) {
            ctx.log("error", `Jettison failed: ${jetResp.error.message}`);
          } else {
            ctx.log(logCategory, `Fuel cells jettisoned at ${target.poi || bot.poi} — ${target.username} should scavenge them`);
            // Track fuel cells delivered (estimate: 10 fuel per cell)
            if (recoveredSession || getActiveRescueSession(bot.username)) {
              await updateRescueSession(bot.username, { fuelDelivered: fuelItem.quantity * 10 });
            }
            rescueDelivered = true;
          }
        }
      } else {
        // Can't help in space without fuel cells — dock at nearest station and send credits
        ctx.log(logCategory, "No fuel cells to jettison — looking for station to send credits...");
        const { pois } = await getSystemInfo(ctx);
        const station = findStation(pois);
        if (station) {
          ctx.log(logCategory, `Docking at ${station.name} to send credits...`);
          const travelResp = await bot.exec("travel", { target_poi: station.id });
          // CRITICAL: Check for battle interrupt error
          if (travelResp.error) {
            const errMsg = travelResp.error.message.toLowerCase();
            if (travelResp.error.code === "battle_interrupt" || errMsg.includes("interrupted by battle") || errMsg.includes("interrupted by combat")) {
              ctx.log("combat", `Travel interrupted by battle! ${travelResp.error.message} - fleeing!`);
              await fleeFromBattle(ctx);
              await ctx.sleep(5000);
              continue;
            }
          }
          await bot.exec("dock");
          bot.docked = true;
          await collectFromStorage(ctx);
          if (bot.credits >= settings.rescueCredits) {
            await bot.exec("send_gift", {
              recipient: target.username,
              credits: settings.rescueCredits,
              message: "Emergency credits — dock here to collect and refuel!",
            });
            ctx.log(logCategory, `Sent ${settings.rescueCredits} credits to ${target.username}'s storage at ${station.name}`);
            rescueDelivered = true;
          }
        }
      }
     }

     // ── Multi-bot refuel: refuel all additional stranded bots in the same
     // system before returning home, so we don't make a 10-jump round trip
     // just to rescue one bot at a time. ──
     if (rescueDelivered && hasPump && !skipToReturnHome) {
       const currentFleet = await getTrackingFleet(ctx);
       const fleetStranded = findStrandedBots(currentFleet, bot.username, settings.fuelThreshold);
       const sameSystemExtras = fleetStranded.filter(t =>
         t.username !== target.username &&
         normalizeSystemName(t.system || "") === normalizeSystemName(target.system || "")
       );

       if (sameSystemExtras.length > 0) {
         ctx.log("rescue", `🛢️ ${sameSystemExtras.length} additional stranded bot(s) in ${target.system} — refueling before returning home`);
         for (const extra of sameSystemExtras) {
           if (bot.state !== "running") break;
           if (bot.fuel <= 0) {
             ctx.log("rescue", `⚠️ Out of fuel — skipping remaining nearby rescues`);
             break;
           }

           ctx.log("rescue", `🔄 Nearby rescue: ${extra.username} at ${extra.fuelPct}% fuel`);

           const extraPlayerId = await findPlayerId(ctx, extra.username);
           if (!extraPlayerId) {
             ctx.log("warn", `Could not find player ID for ${extra.username} — skipping nearby rescue`);
             continue;
           }

           const maxDeliverable = Math.min(Math.floor(bot.fuel / 3), settings.maxFuelDelivery);
           if (maxDeliverable <= 0) {
             ctx.log("rescue", `⚠️ Not enough fuel to help ${extra.username}`);
             continue;
           }

        const extraRefuelResp = await refuelTargetWithDecloak(ctx, extra.username, extraPlayerId, maxDeliverable);
           if (extraRefuelResp.error) {
             const errLower = extraRefuelResp.error.message.toLowerCase();
             if (errLower.includes("target_tank_full") || errLower.includes("fuel tank is already full")) {
               ctx.log("rescue", `ℹ️ ${extra.username}'s tank already full — skipping`);
               continue;
             }
             ctx.log("warn", `Failed to refuel ${extra.username}: ${extraRefuelResp.error.message}`);
             continue;
           }

           const extraResult = extraRefuelResp.result as Record<string, unknown> | undefined;
           if (extraResult) {
             const extraFuelDelta = Math.abs(extraResult.fuel as number || extraResult.quantity as number || 0);
             ctx.log("rescue", `✓ Transferred ${extraFuelDelta} fuel to ${extra.username}`);
           } else {
             ctx.log("rescue", `✓ Refueled ${extra.username}`);
           }
         }
       }
     }

     // ── Handle a FAILED / unnecessary rescue ──
    // If we never actually delivered fuel/help this cycle, we must NOT bill the
    // player or announce a successful rescue. This covers: target not found,
    // moved out of reach, tank already full because another rescuer got there
    // first, or any other refuel/delivery error.
    //
    // Skipped when recovering a session that was already returning home
    // (skipToReturnHome) — in that case fuel was delivered on a prior cycle.
    if (!rescueDelivered && !skipToReturnHome) {
      if (alreadyRescuedByOther) {
        ctx.log(logCategory, `✅ ${target.username} was already rescued by someone else — no bill, no announcement.`);
      } else {
        ctx.log(logCategory, `❌ Rescue of ${target.username} was NOT completed — no fuel delivered. Skipping bill and completion message.`);
      }

      if (isMaydayTarget || isManualRescueTarget) {
        if (!settings.disablePrivateMessages) {
          const aiChatService = (globalThis as any).aiChatService;
          if (aiChatService && typeof aiChatService.sendPrivateMessage === "function") {
            try {
              const situation = alreadyRescuedByOther
                ? `You arrived to help but their fuel tank was already full — another rescuer reached them first. Let them know all is well, there's no charge, and they're good to go.`
                : `You attempted to reach them to deliver fuel but could not complete the rescue — they were not at their reported location (they may have moved on, docked, or logged off). Let them know no charge was applied and they can send another distress call if they still need help.`;
              const result = await aiChatService.sendPrivateMessage(bot, target.username, {
                situation,
                currentSystem: bot.system,
                targetSystem: target.system,
                phase: "cancelled",
                jumps: undefined,
                fuelRefueled: 0,
                playerFuelPct: undefined,
                credits: 0,
              });
              if (result.ok) {
                ctx.log(logCategory, `📧 Notified ${target.username} (no charge)`);
              } else {
                ctx.log("warn", `No-charge notice to ${target.username} failed: ${result.error}`);
              }
            } catch (e) {
              ctx.log("warn", `Failed to send no-charge notice: ${e}`);
            }
          }
        } else {
          ctx.log(logCategory, `🔇 Private message disabled - skipping no-charge notice to ${target.username}`);
        }
      }

      if (recoveredSession || getActiveRescueSession(bot.username)) {
        await failRescueSession(bot.username, alreadyRescuedByOther
          ? "Target already rescued by another - no fuel needed"
          : "Fuel transfer failed - target not reachable at reported location");
      }

      // Clean up the queue entry for this target. If another rescuer already
      // helped, or the target could not be located (player_not_found — typical for
      // a cloaked/full bot after a successful refuel), the target no longer needs
      // rescue so mark it completed. Otherwise release the claim so another bot
      // can retry.
      if (alreadyRescuedByOther || targetNotFound) {
        cleanupQueuedRescue(ctx, target.username, bot.username, true, targetNotFound ? "target not found (likely already full/cloaked)" : "already rescued by another bot");
        if (targetNotFound) {
          ownBotRescueCooldown.set(target.username, Date.now() + 5 * 60 * 1000);
        }
      } else {
        cleanupQueuedRescue(ctx, target.username, bot.username, false, "fuel transfer failed - target not reachable");
      }

      // Only record a ghost for genuine no-shows, NOT when another rescuer simply
      // beat us to it, and NOT when the target is a cloaked/full bot that the
      // game no longer reports (would just spam ghost records).
      if (!alreadyRescuedByOther && !targetNotFound) {
        try { recordGhost(target.username); } catch { /* best-effort */ }
      }

      // Return home to refuel/idle, then continue the loop (no billing).
      if (homeSystem && normalizeSystemName(bot.system) !== normalizeSystemName(homeSystem)) {
        yield "return_home";
        await ensureUndocked(ctx);
        const safetyOpts = { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: 30, skipBlacklist: settings.ignoreBlacklist };
        const arrived = await navigateToSystem(ctx, homeSystem, safetyOpts);
        if (arrived) {
          await travelToHomeStationOrDockAnywhere(ctx, settings, homeSystem, homeStation, battleState);
        } else {
          ctx.log("error", `Failed to return to home system ${homeSystem} after incomplete rescue`);
        }
      }

      idleStartTime = 0;
      isReturningIdle = false;
      await ctx.sleep(10000);
      continue;
    }

    // ── Send rescue bill IMMEDIATELY after fuel delivery ──
    // Get the active session for billing (fallback to target info if no session)
    let activeSessionForBill = getActiveRescueSession(bot.username);
    if (!activeSessionForBill && target) {
      activeSessionForBill = { targetUsername: target.username, targetSystem: target.system, targetPoi: target.poi, isMayday: false, jumpsCompleted: 0, fuelDelivered: 0 } as any;
    }
    if (activeSessionForBill) {
      const jumpsToTarget = activeSessionForBill.jumpsCompleted || 0;
      const fuelDeliveredBill = activeSessionForBill.fuelDelivered || 0;

      // Calculate bill (we know jumps to target, estimate return jumps as same)
      const bill = calculateRescueBill(
        jumpsToTarget,
        jumpsToTarget,
        fuelDeliveredBill,
        settings
      );

      // Log the bill
      ctx.log("rescue", `💰 RESCUE BILL for ${activeSessionForBill.targetUsername}:`);
      ctx.log("rescue", `   • Jumps: ${jumpsToTarget} there + ${jumpsToTarget} back = ${jumpsToTarget * 2} × ${settings.costPerJump}cr = ${bill.jumpCost}cr`);
      ctx.log("rescue", `   • Fuel: ${fuelDeliveredBill} units × ${settings.costPerFuel}cr = ${bill.fuelCost}cr`);
      ctx.log("rescue", `   • TOTAL: ${bill.total} credits`);

      // Send bill via private message (if total > 0)
      // Note: The bill message includes rescue completion info, so no separate message is needed
      const aiChatService = (globalThis as any).aiChatService;
      if (bill.total > 0) {
        ctx.log("rescue", `📋 Billing debug: jumps=${jumpsToTarget}, fuel=${fuelDeliveredBill}, total=${bill.total}`);
        await sendRescueBill(
          ctx,
          activeSessionForBill.targetUsername,
          bill,
          jumpsToTarget,
          jumpsToTarget,
          fuelDeliveredBill,
          activeSessionForBill.isMayday,
          settings
        );

        // Update session with billing info
        await updateRescueSession(bot.username, {
          jumpsCompleted: jumpsToTarget,
          totalJumps: jumpsToTarget * 2,
          fuelDelivered: fuelDeliveredBill,
          creditsSent: bill.total,
          notes: `Billed ${bill.total}cr (${bill.jumpCost}cr jumps + ${bill.fuelCost}cr fuel)`,
        });

        // Record successful rescue in BlackBook
        recordSuccessfulRescue(activeSessionForBill.targetUsername, bill.total);

        // ── Send faction announcement in background (non-blocking) ──
        // This allows immediate return home instead of waiting for cooldown
        if (!settings.disableFactionAnnouncements) {
          const aiChatSettings = aiChatService?.getSettings?.();
          const cooldownSec = aiChatSettings?.conversationCooldownSec || 10;
          ctx.log("rescue", `📢 Faction announcement scheduled for ${cooldownSec}s from now (non-blocking)...`);
          
          const botSystemAtRescue = bot.system;
          const targetUsernameForAnnounce = activeSessionForBill.targetUsername;
          const isMaydayForAnnounce = activeSessionForBill.isMayday;
          const targetSystemForAnnounce = activeSessionForBill.targetSystem;
          const targetPoiForAnnounce = activeSessionForBill.targetPoi;
          
          setTimeout(async () => {
            const freshAiChatService = (globalThis as any).aiChatService;
            if (freshAiChatService && typeof freshAiChatService.sendFactionMessage === "function") {
              try {
                const result = await freshAiChatService.sendFactionMessage(bot, {
                  messageType: "rescue_complete",
                  targetName: targetUsernameForAnnounce,
                  isMayday: isMaydayForAnnounce,
                  isBot: !isMaydayForAnnounce,
                  currentSystem: botSystemAtRescue,
                  targetSystem: targetSystemForAnnounce,
                  targetPoi: targetPoiForAnnounce || undefined,
                });
                if (!result.ok) {
                  ctx.log("ai_chat_debug", `Faction announcement (complete) skipped: ${result.error}`);
                }
              } catch (e) {
                ctx.log("warn", `AI faction message (complete) failed: ${e}`);
              }
            }
          }, cooldownSec * 1000);
        } else {
          ctx.log("rescue", `🔇 Faction announcement disabled for this rescue`);
        }
      } else {
        // No bill to send, but still send faction announcement in background
        if (!settings.disableFactionAnnouncements) {
          const aiChatSettings = aiChatService?.getSettings?.();
          const cooldownSec = aiChatSettings?.conversationCooldownSec || 10;
          ctx.log("rescue", `📢 Faction announcement scheduled for ${cooldownSec}s from now (non-blocking)...`);
          
          const botSystemAtRescue = bot.system;
          const targetUsernameForAnnounce = activeSessionForBill?.targetUsername;
          const isMaydayForAnnounce = activeSessionForBill?.isMayday;
          const targetSystemForAnnounce = activeSessionForBill?.targetSystem;
          const targetPoiForAnnounce = activeSessionForBill?.targetPoi;
          
          setTimeout(async () => {
            const freshAiChatService = (globalThis as any).aiChatService;
            if (freshAiChatService && typeof freshAiChatService.sendFactionMessage === "function") {
              try {
                const result = await freshAiChatService.sendFactionMessage(bot, {
                  messageType: "rescue_complete",
                  targetName: targetUsernameForAnnounce,
                  isMayday: isMaydayForAnnounce,
                  isBot: !isMaydayForAnnounce,
                  currentSystem: botSystemAtRescue,
                  targetSystem: targetSystemForAnnounce,
                  targetPoi: targetPoiForAnnounce || undefined,
                });
                if (!result.ok) {
                  ctx.log("ai_chat_debug", `Faction announcement (complete) skipped: ${result.error}`);
                }
              } catch (e) {
                ctx.log("warn", `AI faction message (complete) failed: ${e}`);
              }
            }
          }, cooldownSec * 1000);
        } else {
          ctx.log("rescue", `🔇 Faction announcement disabled for this rescue`);
        }
      }
    }

    // ── Chain rescue: after completing a rescue, look for more stranded bots
    // in the fleet and rescue them before returning home. This prevents the
    // bot from making a 10-jump round trip to home between each rescue when
    // multiple bots need help across the galaxy. ──
    if (rescueDelivered && !isMaydayTarget && !skipToReturnHome && hasPump) {
      const isAtHome = homeSystem
        ? normalizeSystemName(bot.system) === normalizeSystemName(homeSystem)
        : false;

      if (!isAtHome) {
        ctx.log("rescue", `🛢️ Starting chain rescue — looking for more stranded bots from ${bot.system}...`);
         let chainCount = 0;
         const MAX_CHAIN_RESCUES = 25;
         const failedChainTargets = new Set<string>();

         while (chainCount < MAX_CHAIN_RESCUES) {
           await ctx.sleep(1000);

           // Re-scan fleet for stranded bots
           const chainFleet = await getTrackingFleet(ctx);
           let chainStranded = findStrandedBots(chainFleet, bot.username, settings.fuelThreshold);

           // Filter out recently rescued targets (cooldown prevents re-rescue)
           const chainNow = Date.now();
           chainStranded = chainStranded.filter(t => {
             const expiry = rescueCompletionCooldown.get(t.username);
             return (!expiry || expiry <= chainNow) && !failedChainTargets.has(t.username);
           });

           if (chainStranded.length === 0) {
             ctx.log("rescue", `🏁 No more stranded bots — ending chain rescue after ${chainCount} additional rescue(s)`);
             break;
           }


          // Pick the closest stranded bot using jumpsBetweenSystems (synchronous)
          let closest: RescueTarget | null = null;
          let closestJumps: number | null = null;
          for (const candidate of chainStranded) {
            const jumps = jumpsBetweenSystems(bot.system || "", candidate.system);
            if (jumps !== null) {
              if (closestJumps === null || jumps < closestJumps) {
                closest = candidate;
                closestJumps = jumps;
              }
            }
          }

          if (!closest || closestJumps === null) {
            ctx.log("rescue", `🏁 Could not route to any stranded bot — ending chain rescue`);
            break;
          }

          // File-based atomic claim (cross-process safe)
          const chainQueue = getRescueQueue();
          const chainQueuedRescue = chainQueue.pending.find(
            r => r.targetUsername === closest.username &&
                 r.system === closest.system &&
                 !r.completed
          );

          if (chainQueuedRescue && !claimRescue(chainQueuedRescue.id, bot.username)) {
            ctx.log("rescue", `🤝 ${chainQueuedRescue.targetUsername} already claimed by ${chainQueuedRescue.claimedBy} — skipping in chain`);
            failedChainTargets.add(closest.username);
            await ctx.sleep(3000);
            continue;
          }

          // Cooperation: broadcast claim and check for partner claims
          if (isCooperationEnabled()) {
            const chainClaim: RescueClaim = {
              type: "RESCUE_CLAIM",
              player: closest.username,
              system: closest.system,
              poi: closest.poi,
              timestamp: new Date().toISOString(),
              jumps: closestJumps,
              botName: bot.username,
            };

            await broadcastRescueClaim(bot, chainClaim);
            await ctx.sleep(3000);

            const partnerClaim = isRescueClaimedByPartner(
              closest.username, closest.system, closest.poi, bot.username
            );

            if (partnerClaim) {
              const decision = shouldProceedOrYield(chainClaim, partnerClaim);
              if (decision === "yield") {
                ctx.log("coop", `🤝 Chain: yielding ${closest.username} to ${partnerClaim.botName} (closer: ${partnerClaim.jumps} vs ${closestJumps} jumps)`);
                failedChainTargets.add(closest.username);
                if (chainQueuedRescue) releaseRescueClaim(chainQueuedRescue.id, bot.username);
                await ctx.sleep(3000);
                continue;
              }
            }
          }

          // Navigate to the target system
          ctx.log("rescue", `🛢️ Chain #${chainCount + 1}: navigating to ${closest.username} at ${closest.system} (${closestJumps} jumps, ${closest.fuelPct}% fuel)...`);
          yield "chain_rescue";
          await ensureUndocked(ctx);
          const chainSafetyOpts = { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: 30, skipBlacklist: settings.ignoreBlacklist };
          const chainArrived = await navigateToSystem(ctx, closest.system, chainSafetyOpts);

          if (!chainArrived) {
            ctx.log("warn", `Chain rescue: failed to reach ${closest.system} — ending chain`);
            if (chainQueuedRescue) releaseRescueClaim(chainQueuedRescue.id, bot.username);
            break;
          }

          await bot.refreshLocation();

          // Travel to the target's POI within the system
          if (closest.poi) {
            const { pois } = await getSystemInfo(ctx);
            const chainTargetPoiLower = closest.poi.toLowerCase();
            const chainMatchedPoi = pois.find(p => {
              const pName = (p.name || "").toLowerCase();
              const pId = (p.id || "").toLowerCase();
              return pName === chainTargetPoiLower || pId === chainTargetPoiLower;
            });
            if (chainMatchedPoi) {
              ctx.log("rescue", `🛢️ Chain: traveling to ${closest.username}'s location (${chainMatchedPoi.name || chainMatchedPoi.id})...`);
              const poiTravelResp = await bot.exec("travel", { target_poi: chainMatchedPoi.id });
              if (poiTravelResp.error) {
                const poiErrMsg = poiTravelResp.error.message.toLowerCase();
                if (poiTravelResp.error.code === "battle_interrupt" || poiErrMsg.includes("interrupted by battle") || poiErrMsg.includes("interrupted by combat")) {
                  ctx.log("combat", `Chain travel interrupted by battle! fleeing!`);
                  const { fleeFromBattle } = await import("./common.js");
                  await fleeFromBattle(ctx);
                  await ctx.sleep(5000);
                  continue;
                }
              }
            } else {
              ctx.log("rescue", `⚠️ Chain: could not resolve POI "${closest.poi}" in ${bot.system} — will try refuel anyway`);
            }
          }

          // Deliver fuel via pump
          const chainPlayerId = await findPlayerId(ctx, closest.username);
          if (!chainPlayerId) {
            ctx.log("warn", `Chain rescue: could not find player ID for ${closest.username}`);
            if (chainQueuedRescue) releaseRescueClaim(chainQueuedRescue.id, bot.username);
            continue;
          }

          const chainMaxDeliverable = Math.min(Math.floor(bot.fuel / 3), settings.maxFuelDelivery);
          if (chainMaxDeliverable <= 0) {
            ctx.log("rescue", `⛽ Chain rescue: not enough fuel — ending chain`);
            if (chainQueuedRescue) releaseRescueClaim(chainQueuedRescue.id, bot.username);
            break;
          }

          const chainRefuelResp = await refuelTargetWithDecloak(ctx, closest.username, chainPlayerId, chainMaxDeliverable);

          if (chainRefuelResp.error) {
            const errLower = chainRefuelResp.error.message.toLowerCase();

            if (errLower.includes("target_tank_full") || errLower.includes("fuel tank is already full")) {
              ctx.log("rescue", `ℹ️ Chain: ${closest.username} tank already full — skipping`);
              if (chainQueuedRescue) releaseRescueClaim(chainQueuedRescue.id, bot.username);
              continue;
            }

            // Target may have moved — parse new location from error message
            const movedLocation = parseDifferentLocationError(chainRefuelResp.error.message);
            if (!movedLocation) {
              ctx.log("warn", `Chain rescue: refuel failed for ${closest.username}: ${chainRefuelResp.error.message}`);
              failedChainTargets.add(closest.username);
              if (chainQueuedRescue) releaseRescueClaim(chainQueuedRescue.id, bot.username);
              await ctx.sleep(3000);
              continue;
            }

            const resolved = resolveSystemForLocationName(movedLocation);
            if (!resolved) {
              ctx.log("warn", `Chain: ${closest.username} moved to "${movedLocation}" but system unknown — skipping`);
              failedChainTargets.add(closest.username);
              if (chainQueuedRescue) releaseRescueClaim(chainQueuedRescue.id, bot.username);
              await ctx.sleep(3000);
              continue;
            }

            ctx.log("rescue", `🔄 Chain: ${closest.username} moved to ${resolved.poiName} (${resolved.systemId}) — retargeting...`);

            // Navigate to the new system if different
            if (normalizeSystemName(bot.system || "") !== normalizeSystemName(resolved.systemId)) {
              await ensureUndocked(ctx);
              const chainRetargetOpts = { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: 30, skipBlacklist: settings.ignoreBlacklist };
              const chainRetargetArrived = await navigateToSystem(ctx, resolved.systemId, chainRetargetOpts);
              if (!chainRetargetArrived) {
                ctx.log("warn", `Chain: failed to reach ${resolved.systemId} for retarget — skipping`);
                failedChainTargets.add(closest.username);
                if (chainQueuedRescue) releaseRescueClaim(chainQueuedRescue.id, bot.username);
                await ctx.sleep(3000);
                continue;
              }
              await bot.refreshLocation();
            }

            // Travel to the target's POI
            if (resolved.poiId) {
              const retargetTravelResp = await bot.exec("travel", { target_poi: resolved.poiId });
              if (retargetTravelResp.error) {
                const rtErr = retargetTravelResp.error.message.toLowerCase();
                if (retargetTravelResp.error.code === "battle_interrupt" || rtErr.includes("interrupted by battle") || rtErr.includes("interrupted by combat")) {
                  ctx.log("combat", `Chain: retarget travel interrupted by battle! fleeing!`);
                  const { fleeFromBattle } = await import("./common.js");
                  await fleeFromBattle(ctx);
                  await ctx.sleep(5000);
                  if (chainQueuedRescue) releaseRescueClaim(chainQueuedRescue.id, bot.username);
                  continue;
                }
              }
            }

            // Retry the refuel at the new location
            const chainRecheckId = await findPlayerId(ctx, closest.username);
            if (!chainRecheckId) {
              ctx.log("warn", `Chain: could not find ${closest.username} at new location — skipping`);
              failedChainTargets.add(closest.username);
              if (chainQueuedRescue) releaseRescueClaim(chainQueuedRescue.id, bot.username);
              await ctx.sleep(3000);
              continue;
            }

            const chainRetryMax = Math.min(Math.floor(bot.fuel / 3), settings.maxFuelDelivery);
            if (chainRetryMax <= 0) {
              ctx.log("rescue", `⛽ Chain: not enough fuel for retarget retry — ending chain`);
              failedChainTargets.add(closest.username);
              if (chainQueuedRescue) releaseRescueClaim(chainQueuedRescue.id, bot.username);
              break;
            }

            const chainRetryResp = await refuelTargetWithDecloak(ctx, closest.username, chainRecheckId, chainRetryMax);
            if (chainRetryResp.error) {
              const retryErrLower = chainRetryResp.error.message.toLowerCase();
              if (retryErrLower.includes("target_tank_full") || retryErrLower.includes("fuel tank is already full")) {
                ctx.log("rescue", `ℹ️ Chain: ${closest.username} tank already full after retarget — skipping`);
              } else {
                ctx.log("warn", `Chain: retarget retry failed for ${closest.username}: ${chainRetryResp.error.message}`);
                failedChainTargets.add(closest.username);
                await ctx.sleep(3000);
              }
              if (chainQueuedRescue) releaseRescueClaim(chainQueuedRescue.id, bot.username);
              continue;
            } else {
              const chainRetryResult = chainRetryResp.result as Record<string, unknown> | undefined;
              if (chainRetryResult) {
                const chainRetryDelta = Math.abs(chainRetryResult.fuel as number || chainRetryResult.quantity as number || 0);
                ctx.log("rescue", `✓ Chain rescue #${chainCount + 1}: transferred ${chainRetryDelta} fuel to ${closest.username} (retargeted to ${resolved.poiName})`);
              } else {
                ctx.log("rescue", `✓ Chain rescue #${chainCount + 1}: refueled ${closest.username} (retargeted to ${resolved.poiName})`);
              }
              rescueCompletionCooldown.set(closest.username, Date.now() + rescueCompletionCooldownMs);
              chainCount++;
            }
          } else {
            const chainResult = chainRefuelResp.result as Record<string, unknown> | undefined;
            if (chainResult) {
              const chainFuelDelta = Math.abs(chainResult.fuel as number || chainResult.quantity as number || 0);
              ctx.log("rescue", `✓ Chain rescue #${chainCount + 1}: transferred ${chainFuelDelta} fuel to ${closest.username}`);
            } else {
              ctx.log("rescue", `✓ Chain rescue #${chainCount + 1}: refueled ${closest.username}`);
            }
            rescueCompletionCooldown.set(closest.username, Date.now() + rescueCompletionCooldownMs);
            chainCount++;
          }

          if (chainQueuedRescue) releaseRescueClaim(chainQueuedRescue.id, bot.username);

          // Check if we need to refuel self before continuing
          const chainFuelPct = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
          if (chainFuelPct < settings.refuelThreshold) {
            ctx.log("rescue", `⛽ Chain rescue: fuel low at ${chainFuelPct}% — ending chain to refuel`);
            break;
          }
        }
      }
    }

    // ── Return to home system ──
    if (homeSystem && normalizeSystemName(bot.system) !== normalizeSystemName(homeSystem)) {
      yield "return_home";
      ctx.log(logCategory, `Returning to home system ${homeSystem}...`);
      await ensureUndocked(ctx);
      const safetyOpts = { fuelThresholdPct: settings.refuelThreshold, hullThresholdPct: 30, skipBlacklist: settings.ignoreBlacklist };
      const arrived = await navigateToSystem(ctx, homeSystem, safetyOpts);
      if (!arrived) {
        ctx.log("error", `Failed to return to home system ${homeSystem}`);
      } else {
        // CRITICAL: Refresh status after navigation to ensure bot.system is updated
        await bot.refreshLocation();
        ctx.log(logCategory, `✓ Arrived at home system ${homeSystem} (confirmed: ${bot.system})`);

        // Travel to the configured home station (or nearest station if none is
        // configured) and dock so the bot is safe and refueled.
        await travelToHomeStationOrDockAnywhere(ctx, settings, homeSystem, homeStation);
      }
      // Update session state for return home
      if (recoveredSession || getActiveRescueSession(bot.username)) {
        await updateRescueSession(bot.username, { state: "returning_home" });
      }
    } else if (!homeSystem) {
      ctx.log("warn", "No home system set — skipping return home");
    } else {
      ctx.log(logCategory, `Already at home system ${homeSystem}`);

      // If not already docked, travel to the configured home station (or nearest
      // station if none is configured) and dock so the bot is safe and refueled.
      if (!bot.docked) {
        await travelToHomeStationOrDockAnywhere(ctx, settings, homeSystem, homeStation);
      }
    }

    // ── Refuel self ──
    yield "self_refuel";
    await bot.refreshShip();
    const fuelAfterRescue = bot.maxFuel > 0 ? Math.round((bot.fuel / bot.maxFuel) * 100) : 100;
    ctx.log("rescue_debug", `Fuel after rescue: ${fuelAfterRescue}%, threshold: ${settings.refuelThreshold}%`);
    if (fuelAfterRescue < settings.refuelThreshold) {
      ctx.log("rescue_debug", `Fuel after rescue: ${fuelAfterRescue}%, threshold: ${settings.refuelThreshold}%`);
      await ensureFueled(ctx, settings.refuelThreshold);
    } else {
      ctx.log(logCategory,
        `Fuel at ${fuelAfterRescue}% — above threshold (${settings.refuelThreshold}%), no need to refuel`);
    }
    await bot.refreshLocation();
    logStatus(ctx);

    // ── Ensure premium fuel reserve for emergency self-rescue ──
    // This prevents the endless rescue loop by keeping fuel cells for when WE run out
    yield "check_reserve";
    await ensurePremiumFuelReserve(ctx, settings.premiumFuelReserve);

    // ── Complete the rescue session ──
    if (recoveredSession || getActiveRescueSession(bot.username)) {
      await completeRescueSession(bot.username);

      // Mark the queue entry as completed so the rescue is removed from the pending queue.
      const queue = getRescueQueue();
      const queuedRescue = queue.pending.find(r => r.targetUsername === target.username);
      if (queuedRescue) {
        markRescueCompleted(queuedRescue.id);
        releaseRescueClaim(queuedRescue.id, bot.username);
        ctx.log("rescue", `📋 Marked ${target.username} as completed in rescue queue`);
      }

      // Put the target on a completion cooldown so the next fleet scan (which may
      // still be reading the remote client's stale, pre-refuel push) doesn't
      // immediately re-rescue the same bot we just filled up. This covers remote
      // targets too — a rescue bot on one client can't see another client's live
      // fuel until that client's next status push arrives.
      rescueCompletionCooldown.set(target.username, Date.now() + rescueCompletionCooldownMs);
      ctx.log("rescue", `🕒 Cooldown set for ${target.username} (${rescueCompletionCooldownMs / 60000}min) to avoid stale re-rescue`);
    }

    if (isMaydayTarget) {
      ctx.log("mayday", `=== MAYDAY response complete for ${target.username} ===`);
    } else {
      ctx.log("rescue", `=== Rescue mission for ${target.username} complete ===`);
    }

    // Reset idle timer after successful rescue
    idleStartTime = 0;
    isReturningIdle = false;

    // Short cooldown before next scan
    await ctx.sleep(10000);
  }
  } finally {
    // Always stop the background credit top-off loop, even if the routine was
    // force-stopped via generator.return() (which skips code after the loop).
    stopCreditTopOffBackground();

    // Unregister cooperation handler if it was registered
    if (isCooperationEnabled()) {
      const cooperationHandler = (message: BotChatMessage) => {
        const result = processBotChatMessage(message);
        if (result.isClaim && result.claim) {
          // The claim is already recorded by processBotChatMessage via recordRescueClaim
          ctx.log("coop", `📥 Processed incoming rescue claim: ${result.claim.player} at ${result.claim.system} (${result.claim.jumps} jumps) by ${result.claim.botName}`);
        }
      };
      unregisterCooperationHandler(bot.username, cooperationHandler);
      ctx.log("coop", `📡 Unregistered cooperation handler for Bot Chat Channel coordination`);
    }
  }
};
