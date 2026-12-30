import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { safeWriteFileSync } from "./diskSpaceGuard.js";

const LIVE_PASSENGERS_FILE = join(process.cwd(), "data", "livePassengers.json");

export interface LivePassenger {
  citizenId: string;
  name: string;
  accommodationClass: "economy" | "business" | "first";
  citizenship: string;
  destination: string;
  destinationName: string;
  destinationSystem?: string;
  fare: number;
  bio?: string;
  /** True when the destination station has closed doors and the passenger
   *  can never be delivered there. */
  destination_access_denied?: boolean;
  /** ISO timestamp this passenger was first seen waiting at any station. */
  firstSeen: string;
  /** ISO timestamp this passenger was last seen waiting at any station. */
  lastSeen: string;
  /** Station POI id where this passenger was last seen waiting. */
  lastStation: string;
  /** Station name where this passenger was last seen waiting. */
  lastStationName?: string;
  /** System id where this passenger was last seen waiting. */
  lastSystem: string;
  /** Total times this passenger has been seen waiting at a station. */
  timesSeen: number;
  /** "system:poi" -> times seen waiting at that station. */
  timesSeenAtStation: Record<string, number>;
}

interface StationSnapshot {
  station: string;
  stationName?: string;
  system: string;
  systemName?: string;
  count: number;
  updatedAt: string;
}

interface LivePassengersData {
  passengers: Record<string, LivePassenger>;
  stations: Record<string, StationSnapshot>;
  lastUpdated: string;
}

function stationKey(systemId: string, stationId: string): string {
  return `${systemId.toLowerCase()}:${stationId.toLowerCase()}`;
}

function parseStationKey(key: string): { system: string; station: string } {
  const sep = key.indexOf(":");
  return sep < 0 ? { system: key, station: "" } : { system: key.slice(0, sep), station: key.slice(sep + 1) };
}

function nowISO(): string {
  return new Date().toISOString();
}

export class LivePassengersStore {
  private passengers = new Map<string, LivePassenger>();
  /** stationKey -> set of citizenIds last seen waiting at that station. */
  private stationIndex = new Map<string, Set<string>>();
  private data: LivePassengersData = {
    passengers: {},
    stations: {},
    lastUpdated: nowISO(),
  };
  private _initialized = false;

  constructor() {
    this.load();
  }

  private load(): void {
    try {
      if (!existsSync(LIVE_PASSENGERS_FILE)) {
        this.save();
        return;
      }
      const text = readFileSync(LIVE_PASSENGERS_FILE, "utf-8");
      const loaded = JSON.parse(text) as LivePassengersData;
      this.data = loaded;
      for (const p of Object.values(loaded.passengers ?? {})) {
        if (p && p.citizenId) this.passengers.set(p.citizenId, p);
      }
      for (const p of this.passengers.values()) {
        const key = stationKey(p.lastSystem, p.lastStation);
        let set = this.stationIndex.get(key);
        if (!set) {
          set = new Set();
          this.stationIndex.set(key, set);
        }
        set.add(p.citizenId);
      }
      this._initialized = true;
    } catch {
      this.data = { passengers: {}, stations: {}, lastUpdated: nowISO() };
      this.save();
    }
  }

  private save(): void {
    try {
      this.data.lastUpdated = nowISO();
      this.data.passengers = Object.fromEntries(this.passengers);
      const stations: Record<string, StationSnapshot> = {};
      for (const [key, ids] of this.stationIndex.entries()) {
        const { system, station } = parseStationKey(key);
        const existing = this.data.stations[key];
        stations[key] = {
          station,
          system,
          count: ids.size,
          // Preserve the per-station timestamp: only the station that was
          // actually (re)scanned should look freshly updated. Resetting every
          // station's updatedAt here would defeat the freshness/TTL check and
          // make the cumulative roster look live forever.
          updatedAt: existing?.updatedAt ?? nowISO(),
          stationName: existing?.stationName,
          systemName: existing?.systemName,
        };
      }
      this.data.stations = stations;
      const payload = JSON.stringify(this.data, null, 2) + "\n";
      safeWriteFileSync(LIVE_PASSENGERS_FILE, payload, Buffer.byteLength(payload, "utf-8"));
    } catch {
      /* ignore persistence errors */
    }
  }

  private ensureLoaded(): void {
    if (!this._initialized) {
      this._initialized = true;
    }
  }

  normalizeId(id: string): string {
    return id.trim().toLowerCase();
  }

  /**
   * Record one or more passengers observed waiting at a station. Upserts by
   * citizenId and persists the roster to data/livePassengers.json.
   */
  registerSeen(
    passenger: {
      citizenId: string;
      name: string;
      accommodationClass: string;
      citizenship: string;
      destination: string;
      destinationName: string;
      destinationSystem?: string;
      fare: number;
      bio?: string;
      destination_access_denied?: boolean;
    },
    at: {
      systemId: string;
      systemName?: string;
      stationId: string;
      stationName?: string;
    },
  ): void {
    this.ensureLoaded();
    const now = nowISO();
    const id = this.normalizeId(passenger.citizenId);
    if (!id) return;
    const key = stationKey(at.systemId, at.stationId);
    const existing = this.passengers.get(id);

    const prevStation = existing ? stationKey(existing.lastSystem, existing.lastStation) : null;
    if (prevStation && prevStation !== key) {
      const prevSet = this.stationIndex.get(prevStation);
      prevSet?.delete(id);
      if (prevSet?.size === 0) this.stationIndex.delete(prevStation);
    }

    let set = this.stationIndex.get(key);
    if (!set) {
      set = new Set();
      this.stationIndex.set(key, set);
    }
    set.add(id);

    const entry: LivePassenger = {
      citizenId: passenger.citizenId,
      name: passenger.name,
      accommodationClass: (passenger.accommodationClass as "economy" | "business" | "first") || "economy",
      citizenship: passenger.citizenship,
      destination: passenger.destination,
      destinationName: passenger.destinationName,
      destinationSystem: passenger.destinationSystem,
      fare: passenger.fare || 0,
      bio: passenger.bio,
      destination_access_denied: passenger.destination_access_denied === true,
      firstSeen: existing?.firstSeen ?? now,
      lastSeen: now,
      lastStation: at.stationId,
      lastStationName: at.stationName,
      lastSystem: at.systemId,
      timesSeen: (existing?.timesSeen ?? 0) + 1,
      timesSeenAtStation: {
        ...(existing?.timesSeenAtStation ?? {}),
        [key]: (existing?.timesSeenAtStation?.[key] ?? 0) + 1,
      },
    };

    this.passengers.set(id, entry);
    const snapshot: StationSnapshot = {
      station: at.stationId,
      stationName: at.stationName,
      system: at.systemId,
      systemName: at.systemName,
      count: set.size,
      updatedAt: now,
    };
    this.data.stations[key] = snapshot;
    this.save();
  }

  get(citizenId: string): LivePassenger | undefined {
    this.ensureLoaded();
    return this.passengers.get(this.normalizeId(citizenId));
  }

  /**
   * Reconcile a station's roster against an authoritative live scan. Any
   * passenger previously recorded as waiting here but absent from
   * `currentIds` has been picked up or left, so they are removed from this
   * station (and deleted entirely when they are not waiting anywhere else).
   * This keeps the roster reflecting who is *actually* waiting rather than a
   * cumulative tally of everyone ever seen.
   */
  pruneStation(systemId: string, stationId: string, currentIds: string[]): number {
    this.ensureLoaded();
    const key = stationKey(systemId, stationId);
    const current = new Set(currentIds.map(id => this.normalizeId(id)).filter(Boolean));
    const prev = this.stationIndex.get(key);
    if (!prev) return 0;

    let removed = 0;
    for (const id of Array.from(prev)) {
      if (current.has(id)) continue;
      prev.delete(id);
      removed++;
      const waitingElsewhere = Array.from(this.stationIndex.values()).some(s => s.has(id));
      if (!waitingElsewhere) this.passengers.delete(id);
    }

    if (prev.size === 0) {
      this.stationIndex.delete(key);
    }

    if (removed > 0) {
      const existing = this.data.stations[key];
      this.data.stations[key] = {
        station: stationId,
        stationName: existing?.stationName,
        system: systemId,
        systemName: existing?.systemName,
        count: prev.size,
        updatedAt: nowISO(),
      };
      this.save();
    }

    return removed;
  }

  getAll(): LivePassenger[] {
    this.ensureLoaded();
    return Array.from(this.passengers.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  getAtStation(systemId: string, stationId: string): LivePassenger[] {
    this.ensureLoaded();
    const ids = this.stationIndex.get(stationKey(systemId, stationId));
    if (!ids) return [];
    return Array.from(ids)
      .map(id => this.passengers.get(id))
      .filter((p): p is LivePassenger => !!p)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  getStationCount(systemId: string, stationId: string): number {
    this.ensureLoaded();
    return this.stationIndex.get(stationKey(systemId, stationId))?.size ?? 0;
  }

  getStationSnapshot(systemId: string, stationId: string): StationSnapshot | undefined {
    this.ensureLoaded();
    return this.data.stations[stationKey(systemId, stationId)];
  }

  getCount(): number {
    this.ensureLoaded();
    return this.passengers.size;
  }

  getCounts(): { total: number; economy: number; business: number; first: number } {
    this.ensureLoaded();
    const values = Array.from(this.passengers.values());
    return {
      total: values.length,
      economy: values.filter(c => c.accommodationClass === "economy").length,
      business: values.filter(c => c.accommodationClass === "business").length,
      first: values.filter(c => c.accommodationClass === "first").length,
    };
  }

  search(query: string): LivePassenger[] {
    this.ensureLoaded();
    const queryLower = query.toLowerCase().trim();
    if (!queryLower) return [];
    return this.getAll().filter(p =>
      p.name.toLowerCase().includes(queryLower) ||
      p.citizenId.toLowerCase().includes(queryLower) ||
      p.destinationName.toLowerCase().includes(queryLower) ||
      p.destination.toLowerCase().includes(queryLower)
    );
  }

  getFullData(): LivePassengersData {
    this.ensureLoaded();
    return JSON.parse(JSON.stringify(this.data));
  }

  /** Blocking persist of any in-memory changes (shutdown hook). */
  flushSync(): boolean {
    try {
      this.save();
      return true;
    } catch {
      return false;
    }
  }
}

export const livePassengers = new LivePassengersStore();
