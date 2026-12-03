/**
 * Per-jump travel-time estimation for route planning.
 *
 * Combines three signals, in order of authority:
 *   1. The Navigation skill formula from the game (reduces jump time by 1% per
 *      level, with a hard floor of 2 ticks so a ship always spends time in a
 *      POI where it can be attacked).
 *   2. The bot's real recent jump durations parsed from its activity log
 *      (`jump took Ns` entries written by navigateToSystem).
 *   3. The ship-speed base formula (7 - speed ticks, 10s per tick) as a
 *      fallback when there is no usable history.
 *
 * The skill formula and the history are blended: the observed median is used
 * when we have enough samples, clamped to a sane band around the formula value
 * so a single anomalous jump (battle, disconnect) cannot skew route choice.
 */
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import type { Bot } from "../bot.js";

/** Base seconds per jump-gate jump at a given ship speed (7 - speed ticks). */
export function baseJumpSecondsAtSpeed(speed: number): number {
  const clamped = Math.max(1, Math.min(6, Math.round(speed)));
  return (7 - clamped) * 10;
}

/**
 * Jump time in seconds from the Navigation skill formula.
 * `level` is the Navigation skill level (1% reduction per level), floored at
 * 2 ticks (20s) per the game's minimum.
 */
export function jumpSecondsFromSkill(speed: number, navigationLevel: number): number {
  const baseTicks = 7 - Math.max(1, Math.min(6, Math.round(speed)));
  const level = Math.max(0, Math.min(100, Math.round(navigationLevel)));
  const ticks = Math.max(2, Math.round(baseTicks * (1 - 0.01 * level)));
  return ticks * 10;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Read the bot's recent actual jump durations (seconds) from its activity log.
 *
 * Prefers precise `jump took Ns` entries; falls back to pairing a
 * `Jumping to ...` line with the next `Arrived in ...` line when no precise
 * entries exist. Returns durations within `maxAgeMs`, newest last, capped at
 * `maxSamples`.
 */
export function readJumpTimeHistory(
  username: string,
  opts: { maxAgeMs?: number; maxSamples?: number } = {},
): number[] {
  const maxAgeMs = opts.maxAgeMs ?? 60 * 60 * 1000;
  const maxSamples = Math.max(1, opts.maxSamples ?? 20);
  try {
    const logFile = join(process.cwd(), "data", "logs", "activity", `${username}_activity.log`);
    if (!existsSync(logFile)) return [];
    const lines = readFileSync(logFile, "utf-8").split("\n");
    const cutoff = Date.now() - maxAgeMs;

    const precise: Array<{ ts: number; seconds: number }> = [];
    const jumpStarts: Array<{ ts: number; line: number }> = [];
    const arrivals: Array<{ ts: number; line: number }> = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;
      const sp = line.indexOf(" ");
      const ts = sp > 0 ? Date.parse(line.slice(0, sp)) : NaN;
      if (isNaN(ts) || ts < cutoff) continue;

      const m = line.match(/jump took (\d+)s/i);
      if (m) {
        precise.push({ ts, seconds: parseInt(m[1], 10) });
        continue;
      }
      if (/\[travel\].*Jumping to /i.test(line)) jumpStarts.push({ ts, line: i });
      else if (/\[travel\].*Arrived in /i.test(line)) arrivals.push({ ts, line: i });
    }

    if (precise.length > 0) {
      return precise.slice(-maxSamples).map((p) => p.seconds);
    }

    // Fallback: pair each "Jumping to" with the first "Arrived in" after it.
    const durations: number[] = [];
    for (const start of jumpStarts) {
      const arrival = arrivals.find((a) => a.line > start.line);
      if (!arrival) continue;
      const seconds = Math.round((arrival.ts - start.ts) / 1000);
      if (seconds > 0 && seconds < 3600) durations.push(seconds);
    }
    return durations.slice(-maxSamples);
  } catch {
    return [];
  }
}

/**
 * Best estimate of the bot's current seconds-per-jump.
 *
 * Uses the Navigation skill formula, refined by the median of recent observed
 * jumps (clamped to +/-60% of the formula) when at least 5 samples exist.
 */
export function estimateJumpSeconds(bot: Bot): number {
  const speed = bot.shipSpeed || 1;
  const navLevel = bot.getSkillLevel("navigation");
  const formula = jumpSecondsFromSkill(speed, navLevel);

  const history = readJumpTimeHistory(bot.username);
  if (history.length >= 5) {
    const observed = median(history);
    const lo = formula * 0.6;
    const hi = formula * 1.6;
    return Math.round(Math.max(lo, Math.min(hi, observed)));
  }
  return formula;
}