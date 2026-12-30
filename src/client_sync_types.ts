export type BotSyncMode = "disabled" | "master" | "slave" | "light" | "market";

export interface SyncSettings {
  enabled: boolean;
  mode: BotSyncMode | string;
  masterUrl: string;
  apiKey: string;
  password?: string;
  label: string;
  pollIntervalSec: number;
  syncMap: boolean;
  syncMarket: boolean;
  syncCatalog: boolean;
  syncStats: boolean;
  syncBotChat: boolean;
  syncPlayerNames: boolean;
  syncCoordination: boolean;
  syncCivilianTransport: boolean;
  syncRescue: boolean;
  syncWildlife: boolean;
  allowRemoteBotsInDropdowns: boolean;
  remoteBotNameStyle: "prefix" | "suffix";
  pushLocalDiscoveries: boolean;
  selfUrl?: string;
  /**
   * Per-file opt-out list for the raw file sync. Any relative data-dir path
   * (e.g. `lastUsedRoutine.json`, `personalities/foo.json`) present here is
   * neither pulled/overwritten from the master nor pushed up to it. This lets
   * a client keep personal per-client state (last used routine, stopped state,
   * loadouts, …) instead of having it clobbered by the combined repo.
   */
  disabledSyncFiles?: string[];
}

export interface RegisteredClient {
  clientId: string;
  label: string;
  password?: string;
  apiKey?: string;
  connectedAt: number;
  lastSeen: number;
  ip?: string;
  selfUrl?: string;
  /** True when this client connected in lightweight ("light") mode: it only
   * shares bot names/statuses + the non-API bot chat channel and never takes
   * part in the heavy two-way file sync. */
  light?: boolean;
  /** True when this client has fresh market data available for remote queries.
   * Set by the market-mode slave when its local marketDetails.json is being
   * actively updated by a running market routine. */
  hasMarketData?: boolean;
  /** Number of bot statuses this client last pushed (0 means it's connected
   * but contributed no bots — usually because none of its bots are currently
   * game-connected at push time). Surfaced in the master's client list so a
   * "connected but NOT VISIBLE" client is diagnosable at a glance. */
  botCount?: number;
}

export interface PoiPayload {
  systemId: string;
  poi: Record<string, unknown>;
}

export interface MarketPayload {
  station: string;
  orders: Array<Record<string, unknown>>;
}

export interface CoordinationPayload {
  file: string;
  data: unknown;
}

export interface CreatureClaimPayload {
  claimer: string;
  targetId: string;
  targetName: string;
  system: string;
  poi: string;
  expiresAt: number;
}

/**
 * A single-system wildlife update pushed by a light client (or the master's own
 * `drainPushes` hook) to the master. Carries exactly one `SystemWildlife` so the
 * master merges only what changed — not the full galaxy — keeping bandwidth low.
 */
export interface WildlifeDeltaPayload {
  system: string;
  data: unknown;
}

export interface PlayerNamePayload {
  name: string;
  faction?: string;
  lastSeen?: string;
}

export interface PassengerPayload {
  manifest: Record<string, unknown>;
}

export interface BotStatusPush {
  username: string;
  state: string;
  routine?: string | null;
  credits?: number;
  fuel?: number;
  stats?: Record<string, unknown>;
}

/**
 * A light/slave client reports its local `catalog.json` version to the master
 * so the master can orchestrate a single fleet-wide catalog download instead of
 * every connected client hammering the gameserver's `catalog.json` endpoint
 * (which rate-limits, so only one client succeeds and the rest stay stale).
 */
export interface CatalogVersionReport {
  /** This client's current `catalog.json` `version`, or null if it has none. */
  version: string | null;
  /** This client's `catalog.json` `lastFetched` timestamp, or null. */
  lastFetched: string | null;
}

/**
 * The master's verdict on what a reporting client should do about its catalog:
 *  - `none`: already up to date (or orchestration not active) — do nothing.
 *  - `upload`: you have a catalog matching the gameserver version but the master
 *    still needs your copy so it can relay it to the other clients — send it.
 *  - `download_and_upload`: you are the one designated client that should fetch
 *    the fresh `catalog.json` from the gameserver (once!), then upload it.
 *  - `accept_catalog`: take the `catalog` payload the master relays and replace
 *    your local copy with it.
 */
export interface CatalogVersionResponse {
  ok: boolean;
  /** The gameserver version (from `get_version` / the OpenAPI spec). */
  gameServerVersion: string | null;
  action: "none" | "upload" | "download_and_upload" | "master_fetch" | "accept_catalog";
  /** Present on `accept_catalog`: the up-to-date catalog to adopt. */
  catalog?: Record<string, unknown>;
  /** This client's reported version, echoed back for logging. */
  version?: string | null;
}

export interface CatalogSyncStateClient {
  clientId: string;
  version: string | null;
  lastFetched: string | null;
}

/** Diagnostic snapshot of the master's catalog orchestration state. */
export interface CatalogSyncState {
  gameServerVersion: string | null;
  latestCatalogVersion: string | null;
  latestCatalogFrom: string | null;
  /** The client currently designated to download from the gameserver. */
  downloader: string | null;
  clients: CatalogSyncStateClient[];
}

export interface HelloResponse {
  ok: boolean;
  version: string;
  clientId: string;
  connectedClients: RegisteredClient[];
}

export type SyncEventType =
  | "poi"
  | "market"
  | "playerName"
  | "coordination"
  | "civilianTransport"
  | "rescue"
  | "wildlife"
  | "passenger";

export interface SyncHookContext {
  enabled: boolean;
  pushToMaster?: (type: SyncEventType, payload: Record<string, unknown>) => Promise<void>;
}

/** A low-bandwidth market data query: one client asks another (via the master)
 *  for the best deal on a given item, and the data-holding client computes it
 *  locally and returns only the winning station + price + quantity. */
export interface MarketQueryRequest {
  /** Item id to search for (e.g. "ore::iron"). */
  itemId: string;
  /** Maximum acceptable price per unit (buy queries) or minimum acceptable
   *  price per unit (sell queries). Omit for no price filter. */
  maxPrice?: number;
  /** Minimum quantity required. Omit for no quantity filter. */
  minQuantity?: number;
  /** Requester's current system id, used to estimate travel distance. */
  requesterSystemId?: string;
  /** Requester's current location string, if different from system id. */
  requesterLocation?: string;
  /** Type of trade: "buy" to find cheapest sell orders, "sell" to find
   *  highest buy orders. Defaults to "buy". */
  tradeType?: "buy" | "sell";
  /** If set, return only results for this exact station POI id (bypasses the
   *  global top-10 limit so the caller can inspect the full book for one
   *  station regardless of how it ranks globally). */
  stationPoiId?: string;
  /** If set, return only results for this exact system id. Required together
   *  with stationPoiId when verifying a price at a specific station, because
   *  the same POI id (e.g. a mobile station alias like frontier_station) can
   *  exist in multiple systems and stale data from another location must not
   *  hijack route planning. */
  systemId?: string;
  /** Stable base id of the station, if known. Used as a cross-system fallback:
   *  when the direct system+poi query returns nothing (e.g. a mobile station
   *  that just jumped), the query rescans all systems for entries whose
   *  stationPoiId matches this base id. */
  baseStationId?: string;
}

/** A single market deal result returned by the data-holding client. */
export interface MarketQueryResponse {
  ok: boolean;
  itemId: string;
  stationName: string;
  systemId: string;
  stationPoiId: string;
  price: number;
  quantity: number;
  /** Estimated number of jumps from requesterSystemId, if calculable. */
  distance?: number;
  /** Display name of the item, as recorded by the market routine. */
  itemName?: string;
  /** ISO timestamp of when the answering client last observed this station's
   *  market for this item. Callers use it to reject stale deals instead of
   *  flying across the galaxy for a listing that expired weeks ago. */
  lastUpdated?: string;
  /** Error message if ok is false. */
  error?: string;
}

/** Wrapper for a market query result: an array of matching deals (typically
 *  just the best one, sorted by price). */
export interface MarketQueryResult {
  ok: boolean;
  results: MarketQueryResponse[];
  /** Optional error when the whole query could not be served. */
  error?: string;
  /** Where the answer came from: `local` = this client's own
   *  data/marketDetails.json (market routine running in this same client, or
   *  no reachable remote market client), `remote` = another connected client
   *  via the sync master. Purely diagnostic — the payload is identical. */
  source?: "local" | "remote";
}

/**
 * A low-bandwidth live-passenger query: one client asks another (via the
 * sync master) for the passengers waiting at a given station, and the
 * data-holding client answers from its livePassengers.json roster (populated
 * by its market routine's station scans). The CT routine uses this to find
 * passengers at stations it hasn't visited itself, without docking at each
 * one to call list_station_passengers.
 */
export interface PassengerQueryRequest {
  /** System id of the station to query. */
  systemId: string;
  /** Station POI id to query. */
  stationId: string;
}

/** A single live-passenger result returned by the data-holding client. */
export interface PassengerQueryResponse {
  ok: boolean;
  citizenId: string;
  name: string;
  accommodationClass: "economy" | "business" | "first";
  citizenship: string;
  destination: string;
  destinationName: string;
  destinationSystem?: string;
  fare: number;
  bio?: string;
  lastSeen?: string;
  /** True when the destination station has closed doors and the passenger
   *  can never be delivered there. */
  destination_access_denied?: boolean;
  error?: string;
}

/** Wrapper for a passenger query result. */
export interface PassengerQueryResult {
  ok: boolean;
  systemId: string;
  stationId: string;
  results: PassengerQueryResponse[];
  count: number;
  /** Where the answer came from: `local` = this client's own
   *  data/livePassengers.json (fresh), `local-stale` = local roster but data
   *  is older than the TTL, `remote` = another connected client via the
   *  sync master. */
  source?: "local" | "local-stale" | "remote";
  error?: string;
}

/**
 * Incremental wildlife delta a light client polls from the master after its
 * one-time full sync. Only the systems that changed since `since` are included,
 * so normal operation stays low-bandwidth (a few KB instead of the full
 * multi-MB galaxy dump).
 */
export interface WildlifeDeltasResponse {
  ok: boolean;
  /** The master's current wildlife version. The client stores this and sends it
   *  back as `since` on the next poll so the master knows where to continue from. */
  version: number;
  /** Systems that changed since `since`, keyed by system id. Empty when there
   *  are no new discoveries — the common case, keeping each poll response tiny. */
  systems: Record<string, unknown>;
  /** `true` when the client has fallen too far behind (master restarted or
   *  changelog was trimmed): the client should re-pull the full wildlife data
   *  via GET /api/client-sync/wildlife instead of merging these deltas. */
  needsFull: boolean;
}
