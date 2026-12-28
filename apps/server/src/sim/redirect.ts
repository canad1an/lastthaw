import { and, eq, isNull } from "drizzle-orm";
import { handHaulFactor, legOf, redirectBlocked, regionById, type UnitCounts } from "@lastthaw/shared";
import { armies, jobs, matchRegions } from "../db/schema.js";
import { matchNow } from "./clock.js";
import { httpError, requireRunning, type CommandContext } from "./commands.js";
import { legContextFor, legSeconds, routeFor } from "./legs.js";
import type { Tx } from "./regions.js";

/**
 * Send a group that is already on the road, heading out or coming home, to another region of the player's without going
 * home first. It turns at whichever end of the leg it is on gets it there sooner, and the time to reach that end counts.
 * A convoy with goods delivers them there and then goes home; everyone else moves in. Runs in the caller's transaction.
 */
export async function redirectArmy(tx: Tx, ctx: Pick<CommandContext, "m" | "p">, armyId: string, toRegionId: string): Promise<{ arrivesAt: Date; wasBoundFor: string }> {
  const { m, p } = ctx;
  if (!regionById(toRegionId)) throw httpError(400, "unknown region");
  await requireRunning(tx, m.id);
  const [army] = await tx.select().from(armies).where(eq(armies.id, armyId)).for("update");
  if (!army || army.matchId !== m.id || army.playerId !== p.id) throw httpError(404, "army not found");
  const blocked = redirectBlocked(army);
  if (blocked) throw httpError(409, blocked);
  const returning = army.status === "returning";
  if (toRegionId === (returning ? army.originRegionId : army.targetRegionId)) throw httpError(400, "that group is already heading there");
  const [dest] = await tx.select({ owner: matchRegions.ownerPlayerId, frozenAt: matchRegions.frozenAt }).from(matchRegions).where(and(eq(matchRegions.matchId, m.id), eq(matchRegions.regionId, toRegionId))).limit(1);
  if (dest?.owner !== p.id) throw httpError(400, "you can only redirect a group to a region of your own");
  if (dest.frozenAt) throw httpError(400, "that region is frozen");

  const now = matchNow(m);
  const [job] = await tx.select({ startsAt: jobs.startsAt, endsAt: jobs.endsAt }).from(jobs).where(and(eq(jobs.kind, "mission"), eq(jobs.refId, army.id), isNull(jobs.completedAt), isNull(jobs.cancelledAt))).limit(1);
  if (!job || job.endsAt.getTime() <= now.getTime()) throw httpError(409, "that group is just arriving");
  const leg = legOf({ ...army, departsMs: army.departsAt.getTime(), arrivesMs: army.arrivesAt.getTime(), returnsMs: army.returnsAt?.getTime() ?? null, recalledMs: army.recalledAt?.getTime() ?? null, ...(returning ? { startedMs: job.startsAt.getTime() } : {}) }, now.getTime());
  if (!leg) throw httpError(409, "that group cannot be redirected");

  const units: UnitCounts = army.units;
  const legs = await legContextFor(tx, m.id, p.id);
  let best: { ms: number; path: string[]; spent: number } | null = null;
  for (const [via, other, ms, spent] of [[leg.ahead, leg.behind, leg.on, leg.back], [leg.behind, leg.ahead, leg.back, leg.on]] as const) {
    const way = via === toRegionId ? null : routeFor(legs, via, toRegionId, false, units);
    if (via !== toRegionId && !way) continue;
    const seconds = way ? (await legSeconds(tx, m, legs, way, units, now)) * handHaulFactor(units, army.byHand) : 0;
    const total = ms + seconds * 1000;
    if (!best || total < best.ms) best = { ms: total, path: [other, ...(way?.path ?? [via])], spent };
  }
  if (!best) throw httpError(400, "no land route there from where they are");

  const arrivesAt = new Date(now.getTime() + Math.max(1000, best.ms));
  const goods = Object.entries(army.cargo).some(([k, v]) => k !== "people" && v > 0);
  await tx
    .update(jobs)
    .set({ cancelledAt: now })
    .where(and(eq(jobs.matchId, m.id), eq(jobs.kind, "mission"), eq(jobs.refId, army.id), isNull(jobs.completedAt), isNull(jobs.cancelledAt)));
  await tx
    .update(armies)
    .set({
      mission: army.mission === "transport" && goods ? "transport" : "move",
      status: "outbound",
      targetRegionId: toRegionId,
      path: best.path,
      // It is already part of the way along its first leg, so the map draws it where it stands.
      departsAt: new Date(now.getTime() - best.spent),
      arrivesAt,
      returnsAt: null,
      recalledAt: null,
      redirectedAt: now,
      turnedFrom: army.mission === "transport" && !returning ? army.targetRegionId : army.turnedFrom,
      note: null,
      // Settlers sent elsewhere keep their hands free: only an order to join a region's occupiers makes them occupiers.
      settlersStay: army.settlersStay || army.mission === "conquer" || army.mission === "settle",
    })
    .where(eq(armies.id, army.id));
  await tx.insert(jobs).values({ matchId: m.id, playerId: p.id, regionId: toRegionId, kind: "mission", refId: army.id, startsAt: now, endsAt: arrivesAt });
  return { arrivesAt, wasBoundFor: army.targetRegionId };
}

/**
 * Turn a redirected group around: the time since it set out says nothing about the way home any more, so it takes the
 * real road to where it first came from, or to the capital when that is no longer the player's.
 */
export async function recallRedirected(tx: Tx, ctx: Pick<CommandContext, "m" | "p">, army: typeof armies.$inferSelect): Promise<{ arrivesAt: Date; wasBoundFor: string }> {
  const [home] = await tx.select({ owner: matchRegions.ownerPlayerId, frozenAt: matchRegions.frozenAt }).from(matchRegions).where(and(eq(matchRegions.matchId, ctx.m.id), eq(matchRegions.regionId, army.originRegionId))).limit(1);
  const to = home?.owner === ctx.p.id && !home.frozenAt ? army.originRegionId : ctx.p.capitalRegionId;
  if (!to) throw httpError(409, "there is no home to go back to");
  return redirectArmy(tx, ctx, army.id, to);
}
