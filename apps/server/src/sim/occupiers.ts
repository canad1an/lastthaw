import { and, eq } from "drizzle-orm";
import { matchRegions } from "../db/schema.js";
import { matchNow } from "./clock.js";
import { httpError, requireRunning, type CommandContext } from "./commands.js";
import { resourceMultOf, settleAndLockRegion } from "./regions.js";

type SettlerRow = { units: Record<string, number>; settlersHeld: number };

/** Settlers the player keeps in a region on purpose. Never more than are there: some may have left or fallen since. */
export function heldSettlers(row: SettlerRow): number {
  return Math.min(row.settlersHeld, row.units.settler ?? 0);
}

/** Settlers an advisor may take from a region: those the player is not keeping there. */
export function spareSettlers(row: SettlerRow): number {
  return (row.units.settler ?? 0) - heldSettlers(row);
}

/**
 * Turn settlers standing in a conquered region into occupiers, or occupiers back into settlers. Occupiers are only a
 * headcount on the region (a Temple adds fractions of one), so whole people move between that count and the units.
 */
export async function convertSettlers(ctx: CommandContext, regionId: string, to: "occupiers" | "settlers", count: number): Promise<{ settlers: number; occupiers: number }> {
  const { db, m, p } = ctx;
  return db.transaction(async (tx) => {
    await requireRunning(tx, m.id);
    const row = await settleAndLockRegion(tx, m.id, regionId, matchNow(m), m.speed, resourceMultOf(m));
    if (row.ownerPlayerId !== p.id) throw httpError(403, "not your region");
    if (!row.conquered) throw httpError(400, "only a conquered region has occupiers");
    const settlers = row.units.settler ?? 0;
    const have = to === "occupiers" ? settlers : Math.floor(row.popOccupiers + 1e-6);
    if (count > have) throw httpError(409, `only ${have} ${to === "occupiers" ? "settlers" : "occupiers"} here`);
    const moved = to === "settlers" ? count : -count;
    const units = { ...row.units, settler: settlers + moved };
    const popOccupiers = Math.max(0, row.popOccupiers - moved);
    await tx
      .update(matchRegions)
      .set({
        units,
        popOccupiers,
        popSoldiers: Math.max(0, row.popSoldiers + moved),
        settlersHeld: to === "settlers" ? heldSettlers(row) + count : Math.min(row.settlersHeld, units.settler),
      })
      .where(and(eq(matchRegions.matchId, m.id), eq(matchRegions.regionId, regionId)));
    return { settlers: units.settler, occupiers: popOccupiers };
  });
}
