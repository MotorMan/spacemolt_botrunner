import { debugLogForBot } from "./debug.js";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { join } from "path";
import { onPlayerNameUpdate } from "./client_sync_hooks.js";
import { perf } from "./perf.js";
import { safeWriteFileSync } from "./diskSpaceGuard.js";

const PLAYER_NAMES_FILE = join(process.cwd(), "data", "playerNames.json");
const FULL_PLAYER_INFO_FILE = join(process.cwd(), "data", "fullPlayerInfo.json");

/**
 * How often dirty player data is written to disk. Both files used to be
 * rewritten on every single entity update; on a busy fleet that is thousands of
 * full-file rewrites an hour for data nothing reads in real time.
 */
const PERSIST_INTERVAL_MS = 120_000;

/**
 * Ship history entry for tracking previously seen ships.
 */
export interface ShipHistoryEntry {
  ship: string;
  shipName?: string;
  lastSeen: string;
}

/**
 * Full detail information for a player/pirate/empire NPC.
 */
export interface EntityDetail {
  name: string;
  type: "player" | "pirate" | "empire_npc";
  id?: string;
  faction: string;
  ship: string;
  shipName?: string;
  firstSeen: string;
  lastSeen: string;
  system: string;
  poi: string;
  normalized: string;
  shipHistory?: ShipHistoryEntry[];
  /** Past names this player held before their current name (oldest first, excludes current). */
  nameHistory?: string[];
  /** True when this player (by player_id/UUID) has renamed at least once. */
  renamed?: boolean;
  /** Total number of times this player has renamed. */
  renameCount?: number;
}

/**
 * Data stored in fullPlayerInfo.json.
 */
interface FullPlayerInfoData {
  players: Record<string, EntityDetail>;
  pirates: Record<string, EntityDetail>;
  empire_npcs: Record<string, EntityDetail>;
  lastUpdated: string;
  counts: {
    players: number;
    pirates: number;
    empire_npcs: number;
  };
}

/**
 * Persistent store for known player names, pirates, and empire NPCs.
 * Used to track every entity we've seen via get_nearby, chat messages, combat, etc.
 * Names are deduplicated and normalized for consistent matching.
 */
export class PlayerNameStore {
  private names = new Set<string>(); // Player names
  private normalizedMap = new Map<string, string>(); // normalized -> original (players)
  private pirates = new Set<string>(); // Pirate names
  private pirateNormalizedMap = new Map<string, string>(); // normalized -> original (pirates)
  private empireNpcs = new Set<string>(); // Empire NPC names
  private empireNpcNormalizedMap = new Map<string, string>(); // normalized -> original (empire NPCs)
  private _botName: string | null = null;
  private _initialized = false;
  /** Pending (unwritten) changes, flushed by the 2-minute timer / on shutdown. */
  private _fullInfoDirty = false;
  private _namesDirty = false;
  private _persistTimer: ReturnType<typeof setInterval> | null = null;
  /** player_id / UUID -> normalized name of the current name record for that player. */
  private idToNormalized = new Map<string, string>();

  // Full detail tracking
  private fullPlayerInfo: FullPlayerInfoData = {
    players: {},
    pirates: {},
    empire_npcs: {},
    lastUpdated: new Date().toISOString(),
    counts: {
      players: 0,
      pirates: 0,
      empire_npcs: 0,
    },
  };

  constructor() {
    // Load will be called synchronously on first use if not already loaded
    this.loadFullPlayerInfo();
    this.startAutoPersist();
  }

  private startAutoPersist(): void {
    if (this._persistTimer) return;
    this._persistTimer = setInterval(() => this.flush(), PERSIST_INTERVAL_MS);
    // Housekeeping must never keep the process alive.
    (this._persistTimer as unknown as { unref?: () => void }).unref?.();
  }

  /** Stop the persist timer (tests / shutdown). */
  stopAutoPersist(): void {
    if (this._persistTimer) clearInterval(this._persistTimer);
    this._persistTimer = null;
  }

  /** Write whatever changed since the last flush. Safe to call any time. */
  flush(): void {
    if (this._fullInfoDirty) this.writeFullPlayerInfo();
    if (this._namesDirty) this.writeNames();
  }

  /** Load full player info from disk (lazy, called on first access) */
  private loadFullPlayerInfo(): void {
    try {
      if (!existsSync(FULL_PLAYER_INFO_FILE)) {
        debugLogForBot(this._botName || "unknown", "fullplayerinfo:load", `${this._botName || "unknown"}`, "No full player info file, starting fresh");
        this.writeFullPlayerInfo();
        return;
      }
      const text = readFileSync(FULL_PLAYER_INFO_FILE, "utf-8");
      const data = JSON.parse(text) as FullPlayerInfoData;
      this.fullPlayerInfo = {
        players: data.players || {},
        pirates: data.pirates || {},
        empire_npcs: data.empire_npcs || {},
        lastUpdated: data.lastUpdated || new Date().toISOString(),
        counts: data.counts || { players: 0, pirates: 0, empire_npcs: 0 },
      };
      for (const category of ["players", "pirates", "empire_npcs"] as const) {
        for (const entity of Object.values(this.fullPlayerInfo[category])) {
          if (!entity.firstSeen) {
            entity.firstSeen = entity.lastSeen;
          }
        }
      }
      // Recalculate counts
      this.fullPlayerInfo.counts.players = Object.keys(this.fullPlayerInfo.players).length;
      this.fullPlayerInfo.counts.pirates = Object.keys(this.fullPlayerInfo.pirates).length;
      this.fullPlayerInfo.counts.empire_npcs = Object.keys(this.fullPlayerInfo.empire_npcs).length;
      debugLogForBot(this._botName || "unknown", "fullplayerinfo:load", `${this._botName || "unknown"}`, 
        `Loaded ${this.fullPlayerInfo.counts.players} players, ${this.fullPlayerInfo.counts.pirates} pirates, ${this.fullPlayerInfo.counts.empire_npcs} empire NPCs`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[PlayerNameStore] Load full player info failed: ${msg}`);
      this.fullPlayerInfo = {
        players: {},
        pirates: {},
        empire_npcs: {},
        lastUpdated: new Date().toISOString(),
        counts: { players: 0, pirates: 0, empire_npcs: 0 },
      };
      this.writeFullPlayerInfo();
    }
    this.buildIdIndex();
  }

  /** Rebuild the player_id -> normalized-name index from the loaded full player info. */
  private buildIdIndex(): void {
    this.idToNormalized.clear();
    for (const category of ["players", "pirates", "empire_npcs"] as const) {
      for (const entity of Object.values(this.fullPlayerInfo[category])) {
        if (entity.id) {
          this.idToNormalized.set(entity.id, entity.normalized);
        }
      }
    }
  }

  /** Mark the full player info as changed; the 2-minute timer persists it. */
  private saveFullPlayerInfo(): void {
    this._fullInfoDirty = true;
  }

  /** Actually write fullPlayerInfo.json. */
  private writeFullPlayerInfo(): void {
    perf.timeSync("playernamestore.saveFullPlayerInfo", () => {
      try {
        this._fullInfoDirty = false;
        this.fullPlayerInfo.lastUpdated = new Date().toISOString();
        safeWriteFileSync(FULL_PLAYER_INFO_FILE, JSON.stringify(this.fullPlayerInfo), Buffer.byteLength(JSON.stringify(this.fullPlayerInfo), "utf-8"));
      } catch (err) {
        this._fullInfoDirty = true;
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[PlayerNameStore] Save full player info failed: ${msg}`);
      }
    });
  }

  /** Ensure data is loaded from disk (called lazily on first use) */
  private ensureLoaded(): void {
    if (!this._initialized) {
      this._initialized = true;
      // Synchronous load using Node fs module for reliability
      try {
        if (!existsSync(PLAYER_NAMES_FILE)) {
          debugLogForBot(this._botName || "unknown", "playernames:load", `${this._botName || "unknown"}`, "No existing file, starting fresh");
          return;
        }

        const text = readFileSync(PLAYER_NAMES_FILE, "utf-8");
        const data = JSON.parse(text) as { names?: string[]; pirates?: string[]; empire_npcs?: string[] };

        // Load player names
        if (Array.isArray(data.names) && data.names.length > 0) {
          this.names.clear();
          this.normalizedMap.clear();
          for (const name of data.names) {
            if (typeof name === "string" && name.trim()) {
              const normalized = this.normalize(name);
              this.names.add(name);
              this.normalizedMap.set(normalized, name);
            }
          }
          debugLogForBot(this._botName || "unknown", "playernames:load", `${this._botName || "unknown"}`, `Loaded ${this.names.size} player names`);
        }

        // Load pirate names
        if (Array.isArray(data.pirates) && data.pirates.length > 0) {
          this.pirates.clear();
          this.pirateNormalizedMap.clear();
          for (const name of data.pirates) {
            if (typeof name === "string" && name.trim()) {
              const normalized = this.normalize(name);
              this.pirates.add(name);
              this.pirateNormalizedMap.set(normalized, name);
            }
          }
          debugLogForBot(this._botName || "unknown", "playernames:load", `${this._botName || "unknown"}`, `Loaded ${this.pirates.size} pirate names`);
        }

        // Load empire NPC names
        if (Array.isArray(data.empire_npcs) && data.empire_npcs.length > 0) {
          this.empireNpcs.clear();
          this.empireNpcNormalizedMap.clear();
          for (const name of data.empire_npcs) {
            if (typeof name === "string" && name.trim()) {
              const normalized = this.normalize(name);
              this.empireNpcs.add(name);
              this.empireNpcNormalizedMap.set(normalized, name);
            }
          }
          debugLogForBot(this._botName || "unknown", "playernames:load", `${this._botName || "unknown"}`, `Loaded ${this.empireNpcs.size} empire NPC names`);
        }

        if (!data.names?.length && !data.pirates?.length && !data.empire_npcs?.length) {
          debugLogForBot(this._botName || "unknown", "playernames:load", `${this._botName || "unknown"}`, "File exists but no names, starting fresh");
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[PlayerNameStore] Load failed: ${msg}`);
        // Start fresh on error
        this.names.clear();
        this.normalizedMap.clear();
        this.pirates.clear();
        this.pirateNormalizedMap.clear();
        this.empireNpcs.clear();
        this.empireNpcNormalizedMap.clear();
      }
    }
  }

  setBotName(name: string): void {
    this._botName = name;
  }

  /**
   * Normalize a player name for comparison and storage.
   * Handles spaces, special characters, and case-insensitivity.
   * Returns lowercase, trimmed version with internal spaces preserved.
   */
  private normalize(name: string): string {
    return name.trim().toLowerCase();
  }

  /**
   * Faction alias map - normalizes corrupt or non-standard faction values to their canonical 4-letter tags.
   * Keys are lowercase for case-insensitive matching.
   */
  private static readonly FACTION_ALIASES: Record<string, string> = {
    busy: "BUSY",
    "busy being dead": "BUSY",
    "1582cf587c7967d97a0ab2d2e256d233": "BUSY",
  };

  /**
   * Normalize a faction tag to its canonical 4-letter form.
   * Returns the canonical faction tag or the original value if no alias exists.
   */
  private normalizeFaction(faction: string): string {
    if (!faction) return "";
    const lower = faction.trim().toLowerCase();
    return PlayerNameStore.FACTION_ALIASES[lower] || faction.trim().toUpperCase();
  }

  /**
   * Update an entity's ship, tracking history without duplicates.
   * Only adds to history if the ship actually changed and isn't already logged.
   * Returns true if the ship was changed.
   */
  private updateShipWithHistory(entity: EntityDetail, newShip: string, timestamp: string): boolean {
    if (!newShip || newShip === entity.ship) {
      return false;
    }

    if (entity.ship && entity.ship !== newShip) {
      if (!entity.shipHistory) {
        entity.shipHistory = [];
      }

      const alreadyLogged = entity.shipHistory.some(entry => entry.ship === entity.ship);
      if (!alreadyLogged) {
        entity.shipHistory.push({ ship: entity.ship, lastSeen: entity.lastSeen });
      }
    }

    entity.ship = newShip;
    return true;
  }

  private updateShipNameWithHistory(entity: EntityDetail, newShipName: string, timestamp: string): boolean {
    if (!newShipName || newShipName === entity.shipName) {
      return false;
    }

    if (entity.shipName && entity.shipName !== newShipName) {
      if (!entity.shipHistory) {
        entity.shipHistory = [];
      }

      const alreadyLogged = entity.shipHistory.some(entry => entry.shipName === entity.shipName);
      if (!alreadyLogged) {
        entity.shipHistory.push({ ship: "", shipName: entity.shipName, lastSeen: entity.lastSeen });
      }
    }

    entity.shipName = newShipName;
    return true;
  }

  /**
   * Add/update a player with full details.
   * Returns true if this is a new player (not previously seen).
   */
  add(name: string, faction = "", ship = "", shipName = "", system = "", poi = "", id = ""): boolean {
    this.ensureLoaded();

    if (!name || typeof name !== "string") {
      return false;
    }

    const normalized = this.normalize(name);
    if (!normalized) {
      return false;
    }

    const isNew = !this.normalizedMap.has(normalized);
    const now = new Date().toISOString();
    let shipChanged = false;
    let shipNameChanged = false;

    if (!isNew && this.fullPlayerInfo.players[normalized]) {
      const entity = this.fullPlayerInfo.players[normalized];
      shipChanged = this.updateShipWithHistory(entity, ship, entity.lastSeen);
      shipNameChanged = this.updateShipNameWithHistory(entity, shipName, entity.lastSeen);
      entity.faction = this.normalizeFaction(faction) || entity.faction;
      entity.system = system || entity.system;
      entity.poi = poi || entity.poi;
      if (id) entity.id = id;
      if (id) this.idToNormalized.set(id, normalized);
      entity.shipName = shipName || entity.shipName;
      entity.lastSeen = now;
    } else {
      // Brand-new name seen. It is either a brand-new player, or a rename of an
      // existing player (same player_id/UUID, different name). Detect the latter
      // via the id index so we can track name history and renames.
      let nameHistory: string[] | undefined;
      let renamed = false;
      let renameCount = 0;

      if (id && this.idToNormalized.has(id)) {
        const prevNormalized = this.idToNormalized.get(id);
        if (prevNormalized && prevNormalized !== normalized) {
          const oldEnt = this.fullPlayerInfo.players[prevNormalized];
          if (oldEnt) {
            nameHistory = [...(oldEnt.nameHistory ?? []), oldEnt.name];
            renamed = true;
            renameCount = (oldEnt.renameCount ?? 0) + 1;
            // Mark the old name record as renamed away from
            oldEnt.renamed = true;
            oldEnt.renameCount = renameCount;
          }
        }
      }

      const firstSeen = this.fullPlayerInfo.players[normalized]?.firstSeen || now;
      this.fullPlayerInfo.players[normalized] = {
        name: name,
        type: "player",
        id: id || undefined,
        faction: this.normalizeFaction(faction),
        ship: ship,
        shipName: shipName || undefined,
        firstSeen: firstSeen,
        lastSeen: now,
        system: system,
        poi: poi,
        normalized: normalized,
        ...(nameHistory ? { nameHistory } : {}),
        ...(renamed ? { renamed } : {}),
        ...(renameCount ? { renameCount } : {}),
      };
      if (id) this.idToNormalized.set(id, normalized);
    }

    // Check if we already have this name (case-insensitive, normalized)
    if (!isNew) {
      // debugLogForBot(this._botName || "unknown", "playernames:add", `${this._botName || "unknown"}`, `Updated: "${name}" (faction: ${faction || "unknown"}, ship: ${ship || "unknown"})`);
    } else {
      // Add to both sets
      this.names.add(name);
      this.normalizedMap.set(normalized, name);
      // debugLogForBot(this._botName || "unknown", "playernames:add", `${this._botName || "unknown"}`, `Added: "${name}" (total: ${this.names.size}, faction: ${faction || "unknown"}, ship: ${ship || "unknown"})`);
    }

    // Only save if new or ship/shipName changed
    if (isNew || shipChanged || shipNameChanged) {
      this.fullPlayerInfo.counts.players = Object.keys(this.fullPlayerInfo.players).length;
      this.saveFullPlayerInfo();
      this.save();
      void onPlayerNameUpdate(name, faction, now);
    }
    return isNew;
  }

  /**
   * Add/update a pirate with full details.
   * Returns true if this is a new pirate (not previously seen).
   */
  addPirate(name: string, faction = "", ship = "", shipName = "", system = "", poi = "", id = ""): boolean {
    this.ensureLoaded();

    if (!name || typeof name !== "string") {
      return false;
    }

    const normalized = this.normalize(name);
    if (!normalized) {
      return false;
    }

    const isNew = !this.pirateNormalizedMap.has(normalized);
    const now = new Date().toISOString();
    let shipChanged = false;
    let shipNameChanged = false;

    if (!isNew && this.fullPlayerInfo.pirates[normalized]) {
      const entity = this.fullPlayerInfo.pirates[normalized];
      shipChanged = this.updateShipWithHistory(entity, ship, entity.lastSeen);
      shipNameChanged = this.updateShipNameWithHistory(entity, shipName, entity.lastSeen);
      entity.faction = this.normalizeFaction(faction) || entity.faction;
      entity.system = system || entity.system;
      entity.poi = poi || entity.poi;
      if (id) entity.id = id;
      entity.shipName = shipName || entity.shipName;
      entity.lastSeen = now;
    } else {
      const firstSeen = isNew ? now : this.fullPlayerInfo.pirates[normalized]?.firstSeen || now;
      this.fullPlayerInfo.pirates[normalized] = {
        name: name,
        type: "pirate",
        id: id || undefined,
        faction: this.normalizeFaction(faction),
        ship: ship,
        shipName: shipName || undefined,
        firstSeen: firstSeen,
        lastSeen: now,
        system: system,
        poi: poi,
        normalized: normalized,
      };
    }

    // Check if we already have this name (case-insensitive, normalized)
    if (!isNew) {
      // debugLogForBot(this._botName || "unknown", "playernames:add", `${this._botName || "unknown"}`, `Pirate updated: "${name}" (faction: ${faction || "unknown"}, ship: ${ship || "unknown"})`);
    } else {
      // Add to both sets
      this.pirates.add(name);
      this.pirateNormalizedMap.set(normalized, name);
      // debugLogForBot(this._botName || "unknown", "playernames:add", `${this._botName || "unknown"}`, `Added pirate: "${name}" (total: ${this.pirates.size}, faction: ${faction || "unknown"}, ship: ${ship || "unknown"})`);
    }

    // Only save if new or ship/shipName changed
    if (isNew || shipChanged || shipNameChanged) {
      this.fullPlayerInfo.counts.pirates = Object.keys(this.fullPlayerInfo.pirates).length;
      this.saveFullPlayerInfo();
      this.save();
    }
    return isNew;
  }

  /**
   * Add/update an empire NPC with full details.
   * Returns true if this is a new empire NPC (not previously seen).
   */
  addEmpireNpc(name: string, faction = "", ship = "", shipName = "", system = "", poi = "", id = ""): boolean {
    this.ensureLoaded();

    if (!name || typeof name !== "string") {
      return false;
    }

    const normalized = this.normalize(name);
    if (!normalized) {
      return false;
    }

    const isNew = !this.empireNpcNormalizedMap.has(normalized);
    const now = new Date().toISOString();
    let shipChanged = false;
    let shipNameChanged = false;

    if (!isNew && this.fullPlayerInfo.empire_npcs[normalized]) {
      const entity = this.fullPlayerInfo.empire_npcs[normalized];
      shipChanged = this.updateShipWithHistory(entity, ship, entity.lastSeen);
      shipNameChanged = this.updateShipNameWithHistory(entity, shipName, entity.lastSeen);
      entity.faction = this.normalizeFaction(faction) || entity.faction;
      entity.system = system || entity.system;
      entity.poi = poi || entity.poi;
      if (id) entity.id = id;
      entity.shipName = shipName || entity.shipName;
      entity.lastSeen = now;
    } else {
      const firstSeen = isNew ? now : this.fullPlayerInfo.empire_npcs[normalized]?.firstSeen || now;
      this.fullPlayerInfo.empire_npcs[normalized] = {
        name: name,
        type: "empire_npc",
        id: id || undefined,
        faction: this.normalizeFaction(faction),
        ship: ship,
        shipName: shipName || undefined,
        firstSeen: firstSeen,
        lastSeen: now,
        system: system,
        poi: poi,
        normalized: normalized,
      };
    }

    // Check if we already have this name (case-insensitive, normalized)
    if (!isNew) {
      // debugLogForBot(this._botName || "unknown", "playernames:add", `${this._botName || "unknown"}`, `Empire NPC updated: "${name}" (faction: ${faction || "unknown"}, ship: ${ship || "unknown"})`);
    } else {
      // Add to both sets
      this.empireNpcs.add(name);
      this.empireNpcNormalizedMap.set(normalized, name);
      // debugLogForBot(this._botName || "unknown", "playernames:add", `${this._botName || "unknown"}`, `Added empire NPC: "${name}" (total: ${this.empireNpcs.size}, faction: ${faction || "unknown"}, ship: ${ship || "unknown"})`);
    }

    // Only save if new or ship/shipName changed
    if (isNew || shipChanged || shipNameChanged) {
      this.fullPlayerInfo.counts.empire_npcs = Object.keys(this.fullPlayerInfo.empire_npcs).length;
      this.saveFullPlayerInfo();
      this.save();
    }
    return isNew;
  }

  /**
   * Add multiple player names at once.
   * Returns count of new names added.
   */
  addMany(names: Iterable<string>): number {
    let added = 0;
    for (const name of names) {
      if (this.add(name)) {
        added++;
      }
    }
    return added;
  }

  /**
   * Check if a player name is known.
   * Uses normalized comparison for matching.
   */
  has(name: string): boolean {
    this.ensureLoaded();
    const normalized = this.normalize(name);
    return this.normalizedMap.has(normalized);
  }

  /**
   * Get all known player names.
   * Returns array of original (non-normalized) names.
   */
  getAll(): string[] {
    this.ensureLoaded();
    return Array.from(this.names).sort((a, b) => a.localeCompare(b));
  }

  /**
   * Get all known pirate names.
   * Returns array of original (non-normalized) names.
   */
  getAllPirates(): string[] {
    this.ensureLoaded();
    return Array.from(this.pirates).sort((a, b) => a.localeCompare(b));
  }

  /**
   * Get all known empire NPC names.
   * Returns array of original (non-normalized) names.
   */
  getAllEmpireNpcs(): string[] {
    this.ensureLoaded();
    return Array.from(this.empireNpcs).sort((a, b) => a.localeCompare(b));
  }

  /**
   * Get count of known player names.
   */
  count(): number {
    this.ensureLoaded();
    return this.names.size;
  }

  /**
   * Get count of known pirate names.
   */
  countPirates(): number {
    this.ensureLoaded();
    return this.pirates.size;
  }

  /**
   * Get count of known empire NPC names.
   */
  countEmpireNpcs(): number {
    this.ensureLoaded();
    return this.empireNpcs.size;
  }

  /**
   * Get detailed information for a player.
   * Returns EntityDetail or null if not found.
   */
  getPlayerDetail(name: string): EntityDetail | null {
    this.ensureLoaded();
    const normalized = this.normalize(name);
    return this.fullPlayerInfo.players[normalized] || null;
  }

  /**
   * Get detailed information for a pirate.
   * Returns EntityDetail or null if not found.
   */
  getPirateDetail(name: string): EntityDetail | null {
    this.ensureLoaded();
    const normalized = this.normalize(name);
    return this.fullPlayerInfo.pirates[normalized] || null;
  }

  /**
   * Get detailed information for an empire NPC.
   * Returns EntityDetail or null if not found.
   */
  getEmpireNpcDetail(name: string): EntityDetail | null {
    this.ensureLoaded();
    const normalized = this.normalize(name);
    return this.fullPlayerInfo.empire_npcs[normalized] || null;
  }

  /**
    * Get detailed information for an entity by its ID (player_id / pirate_id / npc id).
    * Prefers the current name record for the id (relevant after a rename), then falls
    * back to scanning every record. Returns EntityDetail or null.
    */
  getEntityDetailById(id: string): EntityDetail | null {
    this.ensureLoaded();
    if (!id) return null;
    // Prefer the current-name entity for this id (the one idToNormalized points at)
    const currentNormalized = this.idToNormalized.get(id);
    if (currentNormalized) {
      for (const category of ["players", "pirates", "empire_npcs"] as const) {
        const entity = this.fullPlayerInfo[category][currentNormalized];
        if (entity && entity.id === id) {
          return entity;
        }
      }
    }
    // Fallback: scan every record (covers pre-index data and id collisions)
    for (const category of ["players", "pirates", "empire_npcs"] as const) {
      for (const entity of Object.values(this.fullPlayerInfo[category])) {
        if (entity.id === id) {
          return entity;
        }
      }
    }
    return null;
  }

  /**
   * Get rename tracking info for a player by UUID (player_id).
   * Returns the current name, the list of past names (oldest first), whether they
   * have renamed, and the total rename count. Returns null if the id is unknown.
   */
  getPlayerRenameInfo(id: string): {
    currentName: string | null;
    nameHistory: string[];
    renamed: boolean;
    renameCount: number;
  } | null {
    this.ensureLoaded();
    const detail = this.getEntityDetailById(id);
    if (!detail) return null;
    return {
      currentName: detail.name,
      nameHistory: detail.nameHistory ?? [],
      renamed: !!detail.renamed,
      renameCount: detail.renameCount ?? 0,
    };
  }

  /**
    * Get detailed information for an entity (player, pirate, or empire NPC).
    * Returns EntityDetail or null if not found.
    */
  getEntityDetail(name: string): EntityDetail | null {
    this.ensureLoaded();
    const normalized = this.normalize(name);
    return this.fullPlayerInfo.players[normalized] ||
           this.fullPlayerInfo.pirates[normalized] ||
           this.fullPlayerInfo.empire_npcs[normalized] ||
           null;
  }

  /**
   * Get all player details, sorted by name.
   */
  getAllPlayerDetails(): EntityDetail[] {
    this.ensureLoaded();
    return Object.values(this.fullPlayerInfo.players)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Get all pirate details, sorted by name.
   */
  getAllPirateDetails(): EntityDetail[] {
    this.ensureLoaded();
    return Object.values(this.fullPlayerInfo.pirates)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Get all empire NPC details, sorted by name.
   */
  getAllEmpireNpcDetails(): EntityDetail[] {
    this.ensureLoaded();
    return Object.values(this.fullPlayerInfo.empire_npcs)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Update an existing entity's details (for when we see them again with new info).
   * Returns true if entity was found and updated.
   */
  updateEntity(name: string, updates: Partial<Omit<EntityDetail, "name" | "type" | "normalized">>): boolean {
    this.ensureLoaded();
    const normalized = this.normalize(name);
    const now = new Date().toISOString();

    // Try each category
    for (const category of ["players", "pirates", "empire_npcs"] as const) {
      const entity = this.fullPlayerInfo[category][normalized];
      if (entity) {
        if (updates.faction !== undefined) entity.faction = this.normalizeFaction(updates.faction);
        if (updates.id) entity.id = updates.id;
        if (updates.ship !== undefined && updates.ship !== entity.ship) {
          this.updateShipWithHistory(entity, updates.ship, entity.lastSeen);
        }
        if (updates.shipName !== undefined && updates.shipName !== entity.shipName) {
          this.updateShipNameWithHistory(entity, updates.shipName, entity.lastSeen);
        }
        entity.system = updates.system || entity.system;
        entity.poi = updates.poi || entity.poi;
        entity.lastSeen = now;
        this.saveFullPlayerInfo();
        return true;
      }
    }
    return false;
  }

  /**
   * Search for entities by name (partial match, case-insensitive).
   * Returns array of EntityDetail matches.
   */
  search(query: string): EntityDetail[] {
    this.ensureLoaded();
    const queryLower = query.toLowerCase().trim();
    if (!queryLower) return [];

    const results: EntityDetail[] = [];
    for (const category of ["players", "pirates", "empire_npcs"] as const) {
      for (const entity of Object.values(this.fullPlayerInfo[category])) {
        if (entity.name.toLowerCase().includes(queryLower) ||
            entity.normalized.includes(queryLower)) {
          results.push(entity);
        }
      }
    }
    return results.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Get full player info data (for export or analysis).
   */
  getFullPlayerInfo(): FullPlayerInfoData {
    this.ensureLoaded();
    return JSON.parse(JSON.stringify(this.fullPlayerInfo));
  }

  /**
   * Mark player names / pirates / empire NPCs as changed. The 2-minute timer
   * (or `flush()`) writes playerNames.json.
   */
  private save(): void {
    this._namesDirty = true;
  }

  /** Actually write playerNames.json. */
  private writeNames(): void {
    perf.timeSync("playernamestore.save", () => {
      try {
        this._namesDirty = false;
        const data = {
          names: this.getAll(),
          pirates: this.getAllPirates(),
          empire_npcs: this.getAllEmpireNpcs(),
          lastUpdated: new Date().toISOString(),
          count: this.names.size,
          pirate_count: this.pirates.size,
          empire_npc_count: this.empireNpcs.size,
        };
        safeWriteFileSync(PLAYER_NAMES_FILE, JSON.stringify(data), Buffer.byteLength(JSON.stringify(data), "utf-8"));
      } catch (err) {
        this._namesDirty = true;
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[PlayerNameStore] Save failed: ${msg}`);
      }
    });
  }

  /**
   * Clear all names (useful for testing).
   */
  clear(): void {
    this.names.clear();
    this.normalizedMap.clear();
    this.pirates.clear();
    this.pirateNormalizedMap.clear();
    this.empireNpcs.clear();
    this.empireNpcNormalizedMap.clear();
    this.fullPlayerInfo = {
      players: {},
      pirates: {},
      empire_npcs: {},
      lastUpdated: new Date().toISOString(),
      counts: { players: 0, pirates: 0, empire_npcs: 0 },
    };
    this.save();
    this.saveFullPlayerInfo();
    this.flush();
  }
}

/** Singleton instance for global access */
export const playerNameStore = new PlayerNameStore();

// Safety net for exits that bypassed the graceful shutdown path.
process.on("exit", () => {
  try {
    playerNameStore.flush();
  } catch {
    // nothing useful to do while exiting
  }
});
