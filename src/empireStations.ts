/**
 * Canonical empire → station/system mapping.
 *
 * Extracted from fuelService.ts so both the fuel service and the reputation
 * (kill-on-sight) routing logic can share a single source of truth for which
 * systems belong to which empire. When you add or move an empire station,
 * update it here and every consumer picks it up.
 */

export interface EmpireStation {
  systemId: string;
  poiId: string;
  poiName: string;
}

export const EMPIRE_STATIONS: Record<string, EmpireStation[]> = {
  solarian: [
    { systemId: "sol", poiId: "sol_central", poiName: "Confederacy Central Command" },
    { systemId: "alpha_centauri", poiId: "alpha_centauri_colonial_station", poiName: "Alpha Centauri Colonial Station" },
    { systemId: "sirius", poiId: "sirius_observatory_station", poiName: "Sirius Observatory Station" },
    { systemId: "nova_terra", poiId: "nova_terra_central", poiName: "Nova Terra Central" },
    { systemId: "procyon", poiId: "procyon_colonial_station", poiName: "Procyon Colonial Station" },
  ],
  voidborn: [
    { systemId: "nexus_prime", poiId: "the_core", poiName: "Central Nexus" },
    { systemId: "node_alpha", poiId: "node_alpha_processing_station", poiName: "Node Alpha Processing Station" },
    { systemId: "node_beta", poiId: "node_beta_industrial_station", poiName: "Node Beta Industrial Station" },
    { systemId: "synchrony", poiId: "synchrony_hub", poiName: "Synchrony Hub" },
  ],
  nebula: [
    { systemId: "gold_run", poiId: "gold_run_extraction_hub", poiName: "Gold Run Extraction Hub" },
    { systemId: "haven", poiId: "grand_exchange", poiName: "Grand Exchange Station" },
    { systemId: "cargo_lanes", poiId: "cargo_lanes_freight_depot", poiName: "Cargo Lanes Freight Depot" },
  ],
  crimson: [
    { systemId: "the_rampart", poiId: "the_rampart_checkpoint", poiName: "The Rampart Checkpoint" },
    { systemId: "the_crucible", poiId: "the_crucible_garrison", poiName: "The Crucible Garrison" },
    { systemId: "krynn", poiId: "war_citadel", poiName: "Crimson War Citadel" },
  ],
  outerrim: [
    { systemId: "last_light", poiId: "ramens_rest", poiName: "Ramen's Rest" },
    { systemId: "starfall", poiId: "starfall_salvage_station", poiName: "Starfall Salvage Station" },
  ],
};

/** Return the system id for a station id, or null if unknown. */
export function getEmpireForStation(stationId: string): string | null {
  for (const [empire, stations] of Object.entries(EMPIRE_STATIONS)) {
    if (stations.some(s => s.poiId === stationId)) {
      return empire;
    }
  }
  return null;
}

/** Return the empire that owns a system id, or null if unknown. */
export function getEmpireForSystem(systemId: string): string | null {
  const lower = systemId.toLowerCase();
  for (const [empire, stations] of Object.entries(EMPIRE_STATIONS)) {
    if (stations.some(s => s.systemId.toLowerCase() === lower)) {
      return empire;
    }
  }
  return null;
}

/** All unique system ids belonging to an empire (empty array if unknown). */
export function getSystemsForEmpire(empire: string): string[] {
  const stations = EMPIRE_STATIONS[empire.toLowerCase()];
  if (!stations) return [];
  return [...new Set(stations.map(s => s.systemId))];
}

/** All "system|poiId" pairs for an empire (used by the fuel service). */
export function getAllStationsForEmpire(empire: string): string[] {
  const stations = EMPIRE_STATIONS[empire.toLowerCase()];
  if (!stations) return [];
  return stations.map(s => `${s.systemId}|${s.poiId}`);
}