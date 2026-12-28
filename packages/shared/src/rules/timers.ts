import { balance } from "../config/balance.js";
import { SPECIAL_RESOURCES, type BuildingDef, type Cost, type TechDef, type UnitDef } from "../config/ages.js";
import { scaledDuration } from "./time.js";
import { economyRules } from "./economyRules.js";

/**
 * Timer curve: level 1 takes `baseSeconds`, each level multiplies by
 * `timers.levelGrowth`, nothing exceeds `timers.maxSeconds`. Later ages have
 * larger base seconds in the content tables, which gives the spec's curve of
 * seconds on day one, minutes by day three and hours by week two.
 */
export function buildingSeconds(def: BuildingDef, level: number): number {
  const t = balance.timers;
  if (def.wonder) return def.baseSeconds;
  const own = def.levelSeconds?.[level];
  if (own !== undefined) return Math.min(t.maxSeconds, own);
  return Math.min(t.maxSeconds, def.baseSeconds * Math.pow(t.levelGrowth, Math.max(0, level - 1)) * Math.pow(t.lateTimeGrowth, Math.max(0, level - t.lateLevel)));
}

/** A thing's listed price in the match in scope: rules 3 adds the copper, tin, horses and iron the later ages ask for. */
export function costOf(def: { cost: Cost; rules3?: Cost | undefined }): Cost {
  if (!def.rules3 || economyRules() < 3) return def.cost;
  const out: Cost = { ...def.cost };
  for (const [k, v] of Object.entries(def.rules3)) out[k as keyof Cost] = (out[k as keyof Cost] ?? 0) + v;
  return out;
}

/** Cost multiplier on a given match day (linear between the points in balance.timers.dayCost). */
export function dayCostMultiplier(day: number): number {
  const pts = balance.timers.dayCost;
  if (day <= pts[0]!.day) return pts[0]!.mult;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    if (day <= b.day) return a.mult + ((b.mult - a.mult) * (day - a.day)) / (b.day - a.day);
  }
  return pts[pts.length - 1]!.mult;
}

export function buildingCost(def: BuildingDef, level: number, day = 0, neighbors = 1): Cost {
  const t = balance.timers;
  // A level with its own price is not on the level curve.
  const own = def.levelCost?.[level];
  const g = own ? 1 : Math.pow(t.costGrowth, Math.max(0, level - 1)) * Math.pow(t.lateCostGrowth, Math.max(0, level - t.lateLevel));
  return scaleCost(own ?? costOf(def), g * (def.wonder ? 1 : dayCostMultiplier(day)) * (def.perNeighbor ? Math.max(1, neighbors) : 1));
}

/**
 * Age advances are priced in absolute empire wealth (paid from every region) and do not scale with the day; other
 * techs do, but only in food, wood and stone: ore and horses come from a few mines whose output does not grow with
 * the people, so their share of a tech's price stays as listed all match. Under economy rules 2 the day scales a tech
 * by its square root, as it does units: at the full rate a late tech cost more than a mid-sized empire can store.
 */
export function techCost(def: TechDef, day = 0): Cost {
  const mult = def.advancesTo !== undefined ? 1 : economyRules() >= 2 ? Math.sqrt(dayCostMultiplier(day)) : dayCostMultiplier(day);
  const out: Cost = {};
  for (const [k, v] of Object.entries(costOf(def))) out[k as keyof Cost] = Math.ceil(v * ((SPECIAL_RESOURCES as readonly string[]).includes(k) ? 1 : mult));
  return out;
}

export function unitCost(def: UnitDef, qty: number, day = 0): Cost {
  return scaleCost(costOf(def), qty * Math.sqrt(dayCostMultiplier(day)));
}

/** Training a batch takes longer than one unit, but with a volume discount. */
export function trainSeconds(def: UnitDef, qty: number): number {
  const t = balance.timers;
  return Math.min(t.maxSeconds, def.baseSeconds * Math.pow(qty, t.batchExponent));
}

export function techSeconds(def: TechDef): number {
  return Math.min(balance.timers.maxSeconds, def.baseSeconds);
}

export function scaleCost(cost: Cost, factor: number): Cost {
  const out: Cost = {};
  for (const [k, v] of Object.entries(cost)) out[k as keyof Cost] = Math.ceil(v * factor);
  return out;
}

/** Apply a speed bonus (e.g. 0.3 for 30 % faster) and the match speed. Returns real seconds. */
export function realSeconds(baseSeconds: number, speedBonus: number, matchSpeed: number): number {
  const eff = baseSeconds / (1 + Math.max(0, speedBonus));
  return scaledDuration(eff, matchSpeed);
}

export function canAfford(stock: Record<string, number>, cost: Cost): boolean {
  return Object.entries(cost).every(([k, v]) => (stock[k] ?? 0) >= v);
}

export function missingFor(stock: Record<string, number>, cost: Cost): string[] {
  return Object.entries(cost)
    .filter(([k, v]) => (stock[k] ?? 0) < v)
    .map(([k]) => k);
}

/** Match day right now from a match view (ISO startsAt + speed) and the client's clock offset. */
export function matchDayOf(state: { match: { startsAt: string | null; speed: number; lengthDays?: number } }, clockOffsetMs: number, now = Date.now()): number {
  if (!state.match.startsAt) return 0;
  return Math.max(0, ((now + clockOffsetMs - Date.parse(state.match.startsAt)) / 86400_000) * state.match.speed);
}
