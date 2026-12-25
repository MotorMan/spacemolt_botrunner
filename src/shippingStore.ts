import type { Bot } from "./bot.js";
import { getEmpireForStation, getEmpireForSystem } from "./empireStations.js";

export interface ShippingContract {
  shipment_id: string;
  package_id: string;
  origin_base_id: string;
  destination_base_id: string;
  base_reward: number;
  service_level: "standard" | "priority";
  risk_band: "probationary" | "licensed" | "trusted" | "prime" | "unpriced";
  status: string;
  shipper?: { kind: string; id: string; name: string } | string;
  recipient?: { kind: string; id: string; name: string } | string;
  target_tick?: number;
  deadline_tick?: number;
  ticks_to_deadline?: number;
  eligible?: boolean;
  ineligible_reason?: string;
  listing_expires_at: string;
  posted_at?: string;
  route_hops?: number;
  max_speed_bonus?: number;
}

export interface ShippingListing {
  contract: ShippingContract;
  eligible: boolean;
  ineligible_reason?: string;
  target_ticks?: number;
  deadline_ticks?: number;
  recovery_ticks?: number;
}

interface ListAllPage {
  action: string;
  shipments: Array<ShippingListing>;
  page: number;
  per_page: number;
  total: number;
}

const LIST_ALL_PER_PAGE = 50;

/** Normalize shipper to a name string (handles both object and string forms). */
export function shipperName(c: ShippingContract): string | undefined {
  if (!c.shipper) return undefined;
  return typeof c.shipper === "string" ? c.shipper : c.shipper.name;
}

/** Normalize shipper to an id string (handles both object and string forms). */
export function shipperId(c: ShippingContract): string | undefined {
  if (!c.shipper) return undefined;
  return typeof c.shipper === "string" ? c.shipper : c.shipper.id;
}

/** Normalize recipient to a name string (handles both object and string forms). */
export function recipientName(c: ShippingContract): string | undefined {
  if (!c.recipient) return undefined;
  return typeof c.recipient === "string" ? c.recipient : c.recipient.name;
}

/** Tier band for a contract, derived from service_level + risk_band. Higher = better pay. */
export function contractTier(contract: ShippingContract): number {
  const bandRank: Record<string, number> = {
    probationary: 1,
    licensed: 2,
    trusted: 3,
    prime: 4,
    unpriced: 0,
  };
  const band = bandRank[contract.risk_band] ?? 0;
  // Priority service bumps a contract up a tier within its band.
  return contract.service_level === "priority" ? Math.min(4, band + 1) : band;
}

class ShippingStore {
  private contracts = new Map<string, ShippingContract>();

  /** Refresh the cache from the live board via paginated list_all. Returns stats. */
  async refreshFromBot(
    bot: Bot,
    options?: { filterShipper?: string; isUsable?: (c: ShippingContract) => boolean; stopAfterUsablePage?: boolean },
  ): Promise<{ fetched: number; upserted: number; pruned: number; stoppedEarly: boolean }> {
    let fetched = 0;
    let upserted = 0;
    let stoppedEarly = false;
    const seen = new Set<string>();

    // Bypass read gate cache so we get live board data.
    bot.invalidateReads();

    for (let page = 1; ; page++) {
      if (bot.state !== "running") break;
      const resp = await bot.exec("spacemolt_shipping.list_all", {
        page,
        per_page: LIST_ALL_PER_PAGE,
        sort: "reward",
        ...(options?.filterShipper ? { filter_shipper: options.filterShipper } : {}),
      });
      if (resp.error) {
        throw new Error(`list_all page ${page} failed: ${resp.error.message}`);
      }
      let pageData: ListAllPage;
      if (resp.result && typeof resp.result === "object") {
        pageData = resp.result as ListAllPage;
      } else {
        pageData = { action: "list_all", shipments: [], page, per_page: LIST_ALL_PER_PAGE, total: 0 };
      }
      const shipments = Array.isArray(pageData.shipments) ? pageData.shipments : [];
      fetched += shipments.length;

      let pageHasUsable = false;
      for (const listing of shipments) {
        const raw = listing.contract as ShippingContract & { id?: string } | null;
        if (!raw || !raw.id) continue;
        const c: ShippingContract = { ...raw, shipment_id: raw.id } as ShippingContract;
        seen.add(c.shipment_id);
        const existing = this.contracts.get(c.shipment_id);
        if (!existing || existing.status !== c.status || JSON.stringify(existing) !== JSON.stringify(c)) {
          this.contracts.set(c.shipment_id, c);
          upserted++;
        }
        if (options?.isUsable && c.status === "posted" && options.isUsable(c)) pageHasUsable = true;
      }

      // Anti-hammering: if this page already yielded a usable contract, don't
      // keep paging through 300+ pages of board noise.
      if (options?.stopAfterUsablePage && pageHasUsable) {
        stoppedEarly = true;
        break;
      }

      // Stop when we've consumed every page (last page returns fewer than per_page or empty).
      if (shipments.length === 0 || shipments.length < LIST_ALL_PER_PAGE) break;
      if (pageData.total && page * LIST_ALL_PER_PAGE >= pageData.total) break;
    }

    // Prune: drop anything no longer on the posted board, plus anything already
    // expired / no longer posted that is still lingering in the cache.
    let pruned = 0;
    const now = Date.now();
    for (const [shipment_id, c] of this.contracts) {
      const expired = c.status !== "posted" || (c.listing_expires_at && new Date(c.listing_expires_at).getTime() <= now);
      if (!seen.has(shipment_id) || expired) {
        this.contracts.delete(shipment_id);
        pruned++;
      }
    }

    return { fetched, upserted, pruned, stoppedEarly };
  }

  /** Refresh only Santa's Logistics Network contracts from the board. */
  async refreshSantaContracts(
    bot: Bot,
    options?: { isUsable?: (c: ShippingContract) => boolean; stopAfterUsablePage?: boolean },
  ): Promise<{ fetched: number; upserted: number; pruned: number; stoppedEarly: boolean }> {
    return this.refreshFromBot(bot, { filterShipper: "santas_logistics_network", ...options });
  }

  get(shipment_id: string): ShippingContract | undefined {
    return this.contracts.get(shipment_id);
  }

  remove(shipment_id: string): boolean {
    return this.contracts.delete(shipment_id);
  }

  /** Currently posted contracts visible on the board. */
  getAvailable(): ShippingContract[] {
    return [...this.contracts.values()].filter((c) => c.status === "posted");
  }

  /** Posted Santa's Logistics Network contracts. */
  getSantaContracts(): ShippingContract[] {
    return this.getAvailable().filter((c) => shipperId(c) === "santas_logistics_network" || shipperName(c) === "Santa's Logistics Network");
  }

  /**
   * Fetch a fresh page of contracts from the live board, bypassing any read-gate
   * or in-memory cache. Returns raw shipment listings — does NOT touch this.contracts.
   */
  async fetchFreshBoard(
    bot: Bot,
    options?: { page?: number; per_page?: number; filterShipper?: string },
  ): Promise<Array<{ contract: ShippingContract; eligible?: boolean }>> {
    bot.invalidateReads();
    const resp = await bot.exec("spacemolt_shipping.list_all", {
      page: options?.page ?? 1,
      per_page: options?.per_page ?? LIST_ALL_PER_PAGE,
      sort: "reward",
      ...(options?.filterShipper ? { filter_shipper: options.filterShipper } : {}),
    });
    if (resp.error) {
      // not_docked means we're not at a station with mission-service facility;
      // return empty rather than throwing so the routine can handle it gracefully.
      const errMsg = resp.error.message || "";
      if (errMsg.includes("not_docked") || errMsg.includes("not docked") || errMsg.includes("must be docked")) {
        return [];
      }
      throw new Error(`list_all page ${options?.page ?? 1} failed: ${resp.error.message}`);
    }
    const page = resp.result as { shipments?: Array<{ contract: ShippingContract }> } | null;
    const shipments = page?.shipments || [];
    // Normalize raw API contract.id → shipment_id so consumers can use contract.shipment_id.
    return shipments.map((s) => {
      const raw = s.contract as ShippingContract & { id?: string } | null;
      if (!raw || !raw.id) return s;
      const c: ShippingContract = { ...raw, shipment_id: raw.id } as ShippingContract;
      return { ...s, contract: c };
    });
  }

  /**
   * Verify a specific contract is still posted on the board by calling list_all page 1.
   * Returns true if the shipment_id appears with status "posted", false otherwise.
   */
  async contractStillPosted(bot: Bot, shipment_id: string): Promise<boolean> {
    bot.invalidateReads();
    const resp = await bot.exec("spacemolt_shipping.list_all", { page: 1, per_page: 1, sort: "reward" });
    if (resp.error) return false;
    const page = resp.result as { shipments?: Array<{ contract: Record<string, unknown> }> } | null;
    const shipments = page?.shipments || [];
    return shipments.some((s) => {
      const raw = s.contract as Record<string, unknown> | null;
      if (!raw) return false;
      const sid = (raw.shipment_id as string | undefined) ?? (raw.id as string | undefined);
      return sid === shipment_id && raw.status === "posted";
    });
  }

  /**
   * Fetch active (in-transit) shipping contracts via the shipping/active API.
   * Bypasses read gate cache for live data.
   */
  async fetchActiveContracts(bot: Bot): Promise<Array<{ contract: Record<string, unknown>; role?: string }>> {
    bot.invalidateReads();
    const resp = await bot.exec("spacemolt_shipping.active", {});
    if (resp.error) {
      throw new Error(`shipping/active failed: ${resp.error.message}`);
    }
    const result = resp.result as { shipments?: Array<{ contract: Record<string, unknown>; role?: string }> } | null;
    return result?.shipments || [];
  }

  size(): number {
    return this.contracts.size;
  }

  /** Resolve a station id → empire id. Station POI id first, then system id fallback. */
  resolveStationEmpire(stationId: string): string | null {
    return getEmpireForStation(stationId) || getEmpireForSystem(stationId) || null;
  }

  /**
   * True when the contract's origin or destination sits in an empire the bot is
   * kill-on-sight with (negative reputation), or the station is a pirate station.
   * When the empire can't be resolved at all we allow with a warning (not blocked).
   */
  reputationBlocks(
    reputation: Record<string, number> | undefined | null,
    contract: ShippingContract,
  ): { blocked: boolean; empire?: string; station?: string; reason?: string } {
    for (const station of [contract.origin_base_id, contract.destination_base_id]) {
      const empire = this.resolveStationEmpire(station);
      if (empire) {
        const rep = reputation && typeof reputation === "object" ? (reputation as Record<string, number>)[empire] : undefined;
        if (typeof rep === "number" && rep < 0) {
          return { blocked: true, empire, station, reason: `kill-on-sight with ${empire}` };
        }
        if (empire === "pirates") {
          return { blocked: true, empire, station, reason: "pirate station" };
        }
      } else {
        // Station not in our empire database. Check if the station name contains
        // any known pirate empire name (e.g. "mera_sanctum_station" contains "mera"
        // which matches reputation key "pirate_mera").
        const pirateEmpires = Object.keys(reputation || {}).filter(k => k.startsWith("pirate_")).map(k => k.slice("pirate_".length));
        const foundPirate = pirateEmpires.find(pe => station.toLowerCase().includes(pe.toLowerCase()));
        if (foundPirate) {
          const rep = reputation && typeof reputation === "object" ? (reputation as Record<string, number>)[`pirate_${foundPirate}`] : undefined;
          if (typeof rep === "number" && rep < 0) {
            return { blocked: true, empire: `pirate_${foundPirate}`, station, reason: `kill-on-sight with pirate_${foundPirate} (matched station name)` };
          }
        }
      }
    }
    return { blocked: false };
  }
}

export const shippingStore = new ShippingStore();
