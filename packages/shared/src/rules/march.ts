import { balance } from "../config/balance.js";
import { unitById } from "../config/ages.js";
import { distanceKm, regionById } from "../map/index.js";
import { economyRules } from "./economyRules.js";
import { carriersOf, isAirGroup } from "./travel.js";

/** Horses a group's siege engines need to be drawn: one each under economy rules 3, none when they ride, sail or fly. */
export function horsesToDraw(units: Record<string, number>, bySea = false): number {
  if (economyRules() < 3 || bySea || isAirGroup(units) || carriersOf(units)) return 0;
  return Object.entries(units).reduce((a, [id, n]) => a + (n > 0 && unitById.get(id)?.drawn ? n : 0), 0);
}

/** How much longer a leg takes when engines are hauled by hand: twice, while any engine is still along. */
export function handHaulFactor(units: Record<string, number>, byHand: boolean): number {
  return byHand && Object.entries(units).some(([id, n]) => n > 0 && unitById.get(id)?.drawn) ? 2 : 1;
}

/** Soldiers an expedition needs from a tribe of this age. */
export function expeditionSoldiers(age: number): number {
  const x = balance.events.expedition;
  if (economyRules() < 3) return x.minSoldiers;
  return x.soldiersByAge[Math.min(Math.max(0, age), x.soldiersByAge.length - 1)]!;
}

/** How many expeditions a player may have away at once. */
export function expeditionLimit(): number {
  return economyRules() < 3 ? Infinity : balance.events.expedition.maxOut;
}

interface OnTheRoad {
  mission: string;
  status: string;
  units: Record<string, number>;
  originRegionId: string;
  targetRegionId: string;
  path: string[];
  stops: ReadonlyArray<unknown>;
}

/** Why a group on the road cannot be sent somewhere else, or null when it can. */
export function redirectBlocked(a: OnTheRoad): string | null {
  if (a.status === "fighting") return "that army is in battle; it can be redirected once it is on its way home";
  if (a.status !== "outbound" && a.status !== "returning") return "that group is no longer on the road";
  if (a.mission === "relocate") return "the capital wagon goes where it was sent";
  if (Object.entries(a.units).every(([, n]) => n <= 0)) return "people walking alone cannot be redirected";
  if (isAirGroup(a.units)) return "aircraft finish their flight";
  if (Object.entries(a.units).some(([id, n]) => n > 0 && unitById.get(id)?.naval)) return "a group with ships keeps to its lane; recall it instead";
  if (a.path.some((id, i) => i > 0 && !regionById(a.path[i - 1]!)?.neighbors.includes(id))) return "a group crossing the sea keeps to its lane; recall it instead";
  if (a.stops.length) return "that convoy is collecting materials for a build; recall it instead";
  return null;
}

/**
 * Which leg of its road a group is on: the region behind it, the one ahead, and the milliseconds back to one and on to
 * the other at the pace it is going. `startedMs` is when a returning group set out for home. Null when it cannot be told.
 */
export function legOf(a: OnTheRoad & { departsMs: number; arrivesMs: number; returnsMs: number | null; recalledMs: number | null; startedMs?: number }, nowMs: number): { behind: string; ahead: string; back: number; on: number } | null {
  const path = a.path.length >= 2 ? a.path : [a.originRegionId, a.targetRegionId];
  const at = [0];
  for (let i = 1; i < path.length; i++) at.push(at[i - 1]! + distanceKm(path[i - 1]!, path[i]!));
  const total = at[at.length - 1]!;
  const outMs = Math.max(1, a.arrivesMs - a.departsMs);
  if (total <= 0) return null;
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  // How far along the way out it is (0 at the origin, 1 at the target), and what the whole way takes at its present pace.
  let along: number;
  let wholeMs: number;
  if (a.status === "returning") {
    if (a.returnsMs === null) return null;
    const turnedAt = a.recalledMs !== null ? clamp((a.recalledMs - a.departsMs) / outMs) : 1;
    const start = Math.min(nowMs, a.startedMs ?? a.recalledMs ?? a.arrivesMs);
    const homeMs = Math.max(1, a.returnsMs - start);
    along = turnedAt * (1 - clamp((nowMs - start) / homeMs));
    wholeMs = turnedAt > 0 ? homeMs / turnedAt : outMs;
  } else {
    along = clamp((nowMs - a.departsMs) / outMs);
    wholeMs = outMs;
  }
  const km = along * total;
  let i = 1;
  while (i < path.length - 1 && at[i]! < km) i++;
  const low = ((km - at[i - 1]!) / total) * wholeMs;
  const high = ((at[i]! - km) / total) * wholeMs;
  return a.status === "returning" ? { behind: path[i]!, ahead: path[i - 1]!, back: high, on: low } : { behind: path[i - 1]!, ahead: path[i]!, back: low, on: high };
}
