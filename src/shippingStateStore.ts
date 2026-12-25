import { existsSync, readFileSync, mkdirSync } from "fs";
import { join } from "path";
import { safeWriteFileSync } from "./diskSpaceGuard.js";

const DATA_DIR = join(process.cwd(), "data");
const STATE_FILE = join(DATA_DIR, "package_hauler_state.json");

export interface PackageHaulerActiveContract {
  shipment_id: string;
  package_id: string;
  origin_base_id: string;
  destination_base_id: string;
  status: string;
  saved_at: number;
  deadline_tick?: number;
}

export interface PackageHaulerState {
  [botUsername: string]: PackageHaulerActiveContract;
}

function loadState(): PackageHaulerState {
  if (existsSync(STATE_FILE)) {
    try {
      const content = readFileSync(STATE_FILE, "utf-8");
      return JSON.parse(content) as PackageHaulerState;
    } catch {
      return {};
    }
  }
  return {};
}

function saveState(state: PackageHaulerState): void {
  if (!existsSync(DATA_DIR)) {
    mkdirSync(DATA_DIR, { recursive: true });
  }
  safeWriteFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n", Buffer.byteLength(JSON.stringify(state, null, 2) + "\n", "utf-8"));
}

export function recordActiveContract(botUsername: string, contract: PackageHaulerActiveContract): void {
  const state = loadState();
  state[botUsername] = contract;
  saveState(state);
}

export function getActiveContract(botUsername: string): PackageHaulerActiveContract | null {
  const state = loadState();
  const record = state[botUsername];
  if (!record) return null;
  return record;
}

export function clearActiveContract(botUsername: string): void {
  const state = loadState();
  delete state[botUsername];
  saveState(state);
}
