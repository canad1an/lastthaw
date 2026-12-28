import type { FastifyInstance } from "fastify";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { balance, colonizeBody, convertSettlersBody, findRoute, paceFor, isAirGroup, airRoute, armySpeed, sendArmyBody, travelSeconds, redirectArmyBody, horsesToDraw, handHaulFactor, setCapitalBody, regionById, rallyBody, unitById, techEffectsOf } from "@lastthaw/shared";
import type { Db } from "../db/client.js";
import { armies, jobs, matchRegions, matches, playerTechs, players, tradeRoutes } from "../db/schema.js";
import { matchNow } from "../sim/clock.js";
import { requireUser } from "../auth/session.js";
import type { Publisher } from "../realtime/publish.js";
import { httpError, requireRunning, sendArmy, type CommandContext } from "../sim/commands.js";
import { disbandUnits, evacuateRegion } from "../sim/evacuate.js";
import { recallRedirected, redirectArmy } from "../sim/redirect.js";
import { convertSettlers } from "../sim/occupiers.js";
import { relocateCapital } from "../sim/capital.js";
import { waySetsFor } from "../sim/regions.js";
import { alliesOf } from "../sim/alliances.js";
import { z } from "zod";
import { idParams, regionParams, armyParams } from "./params.js";

export async function armyRoutes(app: FastifyInstance, opts: { db: Db; publisher: Publisher }) {
  const { db, publisher } = opts;

  async function loadContext(matchId: string, userId: string): Promise<CommandContext> {
    const [m] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1);
    if (!m) throw httpError(404, "match not found");
    if (m.status !== "running") throw httpError(409, "the match is not running");
    if (m.pausedAt) throw httpError(409, "the match is paused");
    const [p] = await db
      .select()
      .from(players)
      .where(and(eq(players.matchId, matchId), eq(players.userId, userId)))
      .limit(1);
    if (!p) throw httpError(403, "not your match");
    const techRows = await db.select({ id: playerTechs.techId }).from(playerTechs).where(eq(playerTechs.playerId, p.id));
    return { db, m, p, techs: new Set(techRows.map((t) => t.id)) };
  }

  /** Preview travel time without committing anything. */
  app.get("/api/matches/:id/route", async (req) => {
    const user = requireUser(req);
    const matchId = idParams.parse(req.params).id;
    const q = req.query as { from?: string; to?: string; speed?: string; units?: string };
    if (!q.from || !q.to) throw httpError(400, "from and to are required");
    const { m, p, techs } = await loadContext(matchId, user.id);
    const { roads, rails, harbors } = await waySetsFor(db, m.id, p.id, await alliesOf(db, m.id, p.id));
    // The units chosen ("train:3,wagon:1"), when given: a train convoy is priced at its pace on and off the track.
    const units = Object.fromEntries((q.units ?? "").split(",").map((x) => x.split(":")).filter(([id, n]) => id && Number(n) > 0).map(([id, n]) => [id!, Number(n)]));
    // Aircraft, and soldiers flown in by Transport plane, go straight.
    const route = isAirGroup(units) ? airRoute(q.from, q.to) : findRoute(q.from, q.to, techs.has(balance.travel.seaTech), roads, rails, harbors, undefined, paceFor(units));
    if (!route) throw httpError(400, techs.has(balance.travel.seaTech) ? "no route" : "no land route; Shipbuilding allows sea crossings");
    const speed = (Object.keys(units).length ? armySpeed(units) : Number(q.speed ?? 5) || 5) * (1 + techEffectsOf(techs).travel);
    // Siege engines need horses from the region they leave; without enough of them the column goes at half pace.
    const horses = horsesToDraw(units, route.usesSea);
    const [from] = horses ? await db.select({ special: matchRegions.special, owner: matchRegions.ownerPlayerId }).from(matchRegions).where(and(eq(matchRegions.matchId, matchId), eq(matchRegions.regionId, q.from))).limit(1) : [];
    const byHand = horses > 0 && (from?.owner !== p.id || ((from.special as Record<string, number>).horses ?? 0) < horses);
    return { path: route.path, seconds: travelSeconds(route, speed, m.speed) * handHaulFactor(units, byHand), usesSea: route.usesSea, horses, byHand };
  });

  /** Evacuate a region: everyone and every unit moves to another of your regions with as much stock as they can carry. */
  app.post("/api/matches/:id/regions/:regionId/evacuate", async (req) => {
    const user = requireUser(req);
    const { id: matchId, regionId } = regionParams.parse(req.params);
    const { toRegionId } = z.object({ toRegionId: z.string() }).parse(req.body);
    const ctx = await loadContext(matchId, user.id);
    const r = await evacuateRegion(ctx, regionId, toRegionId);
    await publisher.toPlayer(matchId, ctx.p.id, "army.sent", { armyId: r.army.id, evacuated: regionId });
    return { ok: true, armyId: r.army.id, arrivesAt: r.army.arrivesAt.toISOString(), people: r.people, units: r.units, cargo: r.cargo, leftBehind: r.leftBehind };
  });

  /**
   * Colonize an empty region with settlers from this region. With `stock`, a
   * temporary caravan route is created that delivers those totals once the
   * colony is founded, then removes itself. Needs caravans at the source.
   */
  app.post("/api/matches/:id/regions/:regionId/colonize", async (req) => {
    const user = requireUser(req);
    const { id: matchId, regionId } = regionParams.parse(req.params);
    const body = colonizeBody.parse(req.body);
    const ctx = await loadContext(matchId, user.id);
    const stock = Object.fromEntries(Object.entries(body.stock ?? {}).filter(([, v]) => v >= 1).map(([k, v]) => [k, Math.floor(v)]));
    const wantsStock = Object.keys(stock).length > 0;
    // No hauler needs to be here: the route calls idle ones over from the nearest region when it runs.
    const r = await sendArmy(ctx, regionId, { mission: "settle", targetRegionId: body.targetRegionId, units: { settler: body.settlers }, people: 0, cargo: {} });
    let routeId: string | null = null;
    if (wantsStock) {
      const [route] = await db
        .insert(tradeRoutes)
        .values({
          matchId,
          playerId: ctx.p.id,
          fromRegionId: regionId,
          toRegionId: body.targetRegionId,
          mode: "fixed",
          load: stock,
          share: 0,
          caravans: body.caravans,
          everyHours: 1,
          target: stock,
          delivered: {},
          nextAt: r.army.arrivesAt,
        })
        .returning({ id: tradeRoutes.id });
      routeId = route!.id;
    }
    await publisher.toPlayer(matchId, ctx.p.id, "army.sent", { armyId: r.army.id });
    return { ok: true, armyId: r.army.id, arrivesAt: r.army.arrivesAt.toISOString(), routeId };
  });

  /**
   * Move the capital: a slow capital wagon leaves the old capital carrying as
   * much of its stores as it can. The capital changes when it arrives, and
   * every idle caravan then gathers at the new capital.
   */
  app.post("/api/matches/:id/capital", async (req) => {
    const user = requireUser(req);
    const matchId = idParams.parse(req.params).id;
    const { regionId } = setCapitalBody.parse(req.body);
    const ctx = await loadContext(matchId, user.id);
    const result = await relocateCapital(ctx, regionId);
    await publisher.toPlayer(matchId, ctx.p.id, "army.sent", { armyId: result.armyId, relocate: regionId });
    return { ok: true, armyId: result.armyId, arrivesAt: result.arrivesAt.toISOString(), cargo: result.cargo, path: result.path };
  });

  /** Disband stationed units: they rejoin the region's workers. */
  app.post("/api/matches/:id/regions/:regionId/disband", async (req) => {
    const user = requireUser(req);
    const { id: matchId, regionId } = regionParams.parse(req.params);
    const { units } = z.object({ units: z.record(z.string(), z.number().int().min(0)) }).parse(req.body);
    const ctx = await loadContext(matchId, user.id);
    const r = await disbandUnits(ctx, regionId, units);
    await publisher.toPlayer(matchId, ctx.p.id, "region.updated", { regionId });
    return { ok: true, disbanded: r.disbanded };
  });

  /** In a conquered region: settlers standing there join its occupiers, or occupiers become settlers again. */
  app.post("/api/matches/:id/regions/:regionId/convert-settlers", async (req) => {
    const user = requireUser(req);
    const { id: matchId, regionId } = regionParams.parse(req.params);
    const { to, count } = convertSettlersBody.parse(req.body);
    const ctx = await loadContext(matchId, user.id);
    const r = await convertSettlers(ctx, regionId, to, count);
    await publisher.toPlayer(matchId, ctx.p.id, "region.updated", { regionId });
    return { ok: true, ...r };
  });

  /**
   * Rally to the capital: stationed soldiers in every other region march there.
   * With includeMissions, outbound armies are recalled as well (they return to
   * the region they left from; rally again once they are home).
   */
  app.post("/api/matches/:id/rally", async (req) => {
    const user = requireUser(req);
    const matchId = idParams.parse(req.params).id;
    const { includeMissions } = rallyBody.parse(req.body ?? {});
    const ctx = await loadContext(matchId, user.id);
    const { m, p } = ctx;
    if (!p.capitalRegionId) throw httpError(409, "you have no capital");
    const rows = await db
      .select({ regionId: matchRegions.regionId, units: matchRegions.units, frozenAt: matchRegions.frozenAt })
      .from(matchRegions)
      .where(and(eq(matchRegions.matchId, matchId), eq(matchRegions.ownerPlayerId, p.id)));
    let groups = 0;
    let soldiers = 0;
    const skipped: string[] = [];
    for (const r of rows) {
      if (r.regionId === p.capitalRegionId || r.frozenAt) continue;
      const units: Record<string, number> = {};
      for (const [id, n] of Object.entries(r.units)) if (n > 0 && !unitById.get(id)?.civilian && !unitById.get(id)?.naval) units[id] = n;
      const n = Object.values(units).reduce((a, b) => a + b, 0);
      if (n === 0) continue;
      try {
        await sendArmy(ctx, r.regionId, { mission: "move", targetRegionId: p.capitalRegionId, units, people: 0, cargo: {} });
        groups += 1;
        soldiers += n;
      } catch (err) {
        skipped.push(`${regionById(r.regionId)?.name ?? r.regionId}: ${(err as Error).message}`);
      }
    }
    let recalled = 0;
    if (includeMissions) {
      const now = matchNow(m);
      const out = await db
        .select()
        .from(armies)
        .where(and(eq(armies.matchId, matchId), eq(armies.playerId, p.id), eq(armies.status, "outbound"), inArray(armies.mission, ["raid", "conquer", "reinforce", "scout", "move"])));
      for (const army of out) {
        if (army.targetRegionId === p.capitalRegionId && army.mission === "move") continue;
        if (Object.entries(army.units).every(([id, n]) => n <= 0 || unitById.get(id)?.civilian)) continue;
        await db.transaction(async (tx) => {
          await requireRunning(tx, matchId);
          if (army.redirectedAt) {
            await recallRedirected(tx, ctx, army);
            return;
          }
          const travelled = Math.max(1000, now.getTime() - army.departsAt.getTime());
          const returnsAt = new Date(now.getTime() + travelled);
          await tx
            .update(jobs)
            .set({ cancelledAt: now })
            .where(and(eq(jobs.matchId, matchId), eq(jobs.kind, "mission"), eq(jobs.refId, army.id), isNull(jobs.completedAt), isNull(jobs.cancelledAt)));
          await tx.update(armies).set({ status: "returning", returnsAt, recalledAt: now, note: "recalled to rally" }).where(eq(armies.id, army.id));
          await tx.insert(jobs).values({ matchId, playerId: p.id, regionId: army.originRegionId, kind: "mission", refId: army.id, startsAt: now, endsAt: returnsAt });
        });
        recalled += 1;
      }
    }
    await publisher.toPlayer(matchId, p.id, "army.sent", { rally: true });
    return { ok: true, groups, soldiers, recalled, skipped };
  });

  /** Turn an outbound army around. It walks home over the time it has already spent travelling. */
  app.post("/api/matches/:id/armies/:armyId/recall", async (req) => {
    const user = requireUser(req);
    const { id: matchId, armyId } = armyParams.parse(req.params);
    const { m, p } = await loadContext(matchId, user.id);
    const result = await db.transaction(async (tx) => {
      await requireRunning(tx, matchId);
      const [army] = await tx.select().from(armies).where(eq(armies.id, armyId)).for("update");
      if (!army || army.matchId !== matchId || army.playerId !== p.id) throw httpError(404, "army not found");
      if (army.status === "fighting") throw httpError(409, "that army is in battle; it comes home when the fight is over");
      if (army.status !== "outbound") throw httpError(409, "that army is already on its way back");
      if (army.redirectedAt) {
        const r = await recallRedirected(tx, { m, p }, army);
        return { returnsAt: r.arrivesAt, targetOwner: r.wasBoundFor };
      }
      const now = matchNow(m);
      const travelled = Math.max(1000, now.getTime() - army.departsAt.getTime());
      const returnsAt = new Date(now.getTime() + travelled);
      await tx
        .update(jobs)
        .set({ cancelledAt: now })
        .where(and(eq(jobs.matchId, matchId), eq(jobs.kind, "mission"), eq(jobs.refId, army.id), isNull(jobs.completedAt), isNull(jobs.cancelledAt)));
      await tx.update(armies).set({ status: "returning", returnsAt, recalledAt: now }).where(eq(armies.id, army.id));
      await tx.insert(jobs).values({ matchId, playerId: p.id, regionId: army.originRegionId, kind: "mission", refId: army.id, startsAt: now, endsAt: returnsAt });
      return { returnsAt, targetOwner: army.targetRegionId };
    });
    await publisher.toPlayer(matchId, p.id, "army.sent", { armyId, recalled: true });
    await publisher.toMatch(matchId, "region.updated", { regionId: result.targetOwner });
    return { ok: true, returnsAt: result.returnsAt.toISOString() };
  });

  /** Send a group on the road, out or home, to another of the player's regions instead. */
  app.post("/api/matches/:id/armies/:armyId/redirect", async (req) => {
    const user = requireUser(req);
    const { id: matchId, armyId } = armyParams.parse(req.params);
    const { toRegionId } = redirectArmyBody.parse(req.body);
    const { m, p } = await loadContext(matchId, user.id);
    const r = await db.transaction((tx) => redirectArmy(tx, { m, p }, armyId, toRegionId));
    await publisher.toPlayer(matchId, p.id, "army.sent", { armyId, redirected: true });
    await publisher.toMatch(matchId, "region.updated", { regionId: r.wasBoundFor });
    return { ok: true, arrivesAt: r.arrivesAt.toISOString() };
  });

  app.post("/api/matches/:id/regions/:regionId/send", async (req) => {
    const user = requireUser(req);
    const { id: matchId, regionId } = regionParams.parse(req.params);
    const body = sendArmyBody.parse(req.body);
    const ctx = await loadContext(matchId, user.id);
    const { army, targetOwner, route } = await sendArmy(ctx, regionId, body);
    await publisher.toPlayer(matchId, ctx.p.id, "army.sent", { armyId: army.id });
    if (targetOwner && (body.mission === "raid" || body.mission === "conquer")) {
      await publisher.toPlayer(matchId, targetOwner, "army.incoming", { targetRegionId: body.targetRegionId, arrivesAt: army.arrivesAt.toISOString() });
    }
    return { ok: true, armyId: army.id, arrivesAt: army.arrivesAt.toISOString(), path: route.path };
  });
}
