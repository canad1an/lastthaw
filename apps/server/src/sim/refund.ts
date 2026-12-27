import { and, asc, eq } from "drizzle-orm";
import { applyTechEffects, balance, effectsOf, storageCaps, type Cost } from "@lastthaw/shared";
import { matchRegions } from "../db/schema.js";
import type { MatchRow } from "../worker/jobs.js";
import { applyCost, ownerTechEffects, resourceMultOf, settleAndLockRegion, stockOf, type MatchRegionRow, type Tx } from "./regions.js";

/** Amounts smaller than this are rounding, not goods. */
const DUST = 1e-6;

/**
 * Split `amount` evenly over stores with `rooms` free space each. A store that cannot take an even share takes what
 * fits, and the others share the rest evenly. Returns what each takes, in order, and what fits nowhere.
 */
export function spreadEvenly(amount: number, rooms: readonly number[]): { takes: number[]; left: number } {
  const takes = rooms.map(() => 0);
  let left = Math.max(0, amount);
  // Smallest room first: whoever cannot fill an even share is settled before the share of the others is worked out.
  const order = rooms.map((_, i) => i).sort((a, b) => rooms[a]! - rooms[b]!);
  order.forEach((i, n) => {
    const take = Math.min(left / (order.length - n), Math.max(0, rooms[i]!));
    takes[i] = take;
    left -= take;
  });
  return { takes, left: left > DUST ? left : 0 };
}

/** Lock and settle every region of the player's in ascending order, the lock order used everywhere. */
export async function lockEmpire(tx: Tx, m: MatchRow, playerId: string, now: Date): Promise<MatchRegionRow[]> {
  const mine = await tx
    .select({ regionId: matchRegions.regionId })
    .from(matchRegions)
    .where(and(eq(matchRegions.matchId, m.id), eq(matchRegions.ownerPlayerId, playerId)))
    .orderBy(asc(matchRegions.regionId));
  const rows: MatchRegionRow[] = [];
  for (const r of mine) {
    const row = await settleAndLockRegion(tx, m.id, r.regionId, now, m.speed, resourceMultOf(m));
    if (row.ownerPlayerId === playerId) rows.push(row);
  }
  return rows;
}

/**
 * Hand goods back in full: to the `homes` in order (the capital for research, the region itself for a build) as far
 * as their stores have room, then the surplus evenly over the player's other regions with room. Frozen regions take
 * nothing, and evacuated ones only as a home. Refused with a 409, so the caller's transaction undoes the cancel, when
 * the goods do not fit anywhere: a refund is never cut short. A player with no regions left gets nothing.
 * Returns where the goods went.
 */
export async function refundGoods(tx: Tx, m: MatchRow, playerId: string, homes: readonly (string | null | undefined)[], goods: Record<string, number | undefined>, now: Date): Promise<Map<string, Record<string, number>>> {
  const given = new Map<string, Record<string, number>>();
  const owed = Object.entries(goods).filter((e): e is [string, number] => (e[1] ?? 0) > DUST);
  if (!owed.length) return given;
  const empire = await lockEmpire(tx, m, playerId, now);
  if (!empire.length) return given;

  const tech = await ownerTechEffects(tx, playerId);
  const open = empire.filter((r) => !r.frozenAt);
  const homeRows = [...new Set(homes)].flatMap((id) => open.filter((r) => r.regionId === id));
  const others = open.filter((r) => !homeRows.includes(r) && !r.evacuatedAt);
  const caps = new Map(open.map((r) => [r.regionId, storageCaps(applyTechEffects(effectsOf(r.buildings), tech), r.isCapital) as Record<string, number>]));
  const roomFor = (r: MatchRegionRow, k: string) => Math.max(0, (caps.get(r.regionId)![k] ?? balance.economy.specialStorage) - (stockOf(r)[k] ?? 0));
  const give = (r: MatchRegionRow, k: string, n: number) => {
    if (n > 0) given.set(r.regionId, { ...given.get(r.regionId), [k]: n });
  };

  const stuck: string[] = [];
  for (const [k, amount] of owed) {
    let left = amount;
    for (const r of homeRows) {
      const n = Math.min(left, roomFor(r, k));
      give(r, k, n);
      left -= n;
    }
    const spread = spreadEvenly(left, others.map((r) => roomFor(r, k)));
    others.forEach((r, i) => give(r, k, spread.takes[i]!));
    if (spread.left > 0) stuck.push(`${Math.ceil(spread.left)} ${k}`);
  }
  if (stuck.length) {
    throw Object.assign(new Error(`your stores are full: there is no room anywhere for ${stuck.join(", ")} of the refund. Make room and try again`), { statusCode: 409 });
  }
  for (const r of open) {
    const goodsHere = given.get(r.regionId);
    if (goodsHere) await applyCost(tx, r, goodsHere as Cost, -1);
  }
  return given;
}
