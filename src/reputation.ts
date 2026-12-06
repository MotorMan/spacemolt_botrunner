/**
 * Reputation / kill-on-sight routing helpers.
 *
 * The bot caches per-faction reputation from `get_status`
 * (`player.standings[faction].reputation`). When a faction's reputation drops
 * into the kill-on-sight band (any negative value, game range -100..-1), the
 * bot must NOT route through that empire's systems or try to dock at its
 * stations — an uncloaked ship would be destroyed on arrival, and a cloaked
 * ship cannot dock anywhere anyway.
 *
 * This module turns the cached reputation into a set of "do not enter" system
 * ids that navigation can fold into its route blacklist.
 */
import { getSystemsForEmpire } from "./empireStations.js";

/** Highest reputation that still counts as kill-on-sight (-1). */
export const KOS_REPUTATION_CEILING = -1;
/** Lowest reputation in the game's range (-100); values at/below the ceiling are KoS. */
export const KOS_REPUTATION_FLOOR = -100;

/** Pirate stronghold systems — hostile to everyone, treated as KoS when the
 *  bot's "pirates" reputation is negative. Mirrors PIRATE_SYSTEMS in common.ts
 *  (kept local to avoid an import cycle). */
const PIRATE_SYSTEMS = [
  "alhena",
  "xamidimura",
  "algol",
  "zaniah",
  "sheratan",
  "bellatrix",
  "barnard_44",
  "gsc_0008",
  "gliese_581",
];

/** True when a reputation value is in the kill-on-sight band (any negative). */
export function isKillOnSightReputation(rep: number | undefined | null): boolean {
  return typeof rep === "number" && Number.isFinite(rep) && rep <= KOS_REPUTATION_CEILING;
}

/** Factions (empire ids) the bot is kill-on-sight with, from cached reputation. */
export function getKoSEmpires(reputation: Record<string, number> | undefined | null): string[] {
  if (!reputation || typeof reputation !== "object") return [];
  return Object.entries(reputation)
    .filter(([, rep]) => isKillOnSightReputation(rep))
    .map(([empire]) => empire);
}

/** Build the set of lowercased system ids the bot must not enter because it is
 *  kill-on-sight with the owning empire. */
export function getKoSEmpireSystems(reputation: Record<string, number> | undefined | null): Set<string> {
  const systems = new Set<string>();
  for (const empire of getKoSEmpires(reputation)) {
    const emp = empire.toLowerCase();
    if (emp === "pirates") {
      for (const ps of PIRATE_SYSTEMS) systems.add(ps);
      continue;
    }
    for (const sys of getSystemsForEmpire(emp)) systems.add(sys.toLowerCase());
  }
  return systems;
}

/** Convenience: is a single system a KoS system for this reputation map? */
export function isKoSSystem(
  reputation: Record<string, number> | undefined | null,
  systemId: string | undefined | null,
): boolean {
  if (!systemId) return false;
  return getKoSEmpireSystems(reputation).has(systemId.toLowerCase());
}

/** Read the cached reputation map off a bot (empty object when unknown). */
export function getBotReputation(bot: { reputation?: Record<string, number> } | null | undefined): Record<string, number> {
  return bot?.reputation && typeof bot.reputation === "object" ? bot.reputation : {};
}