import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { balance, findRoute, regionById, unitById } from "@lastthaw/shared";
import { createDb, type Db } from "../src/db/client.js";
import { armies, jobs, matches, matchRegions, messages, players, playerTechs, tradeRoutes } from "../src/db/schema.js";
import { sendArmy, type CommandContext } from "../src/sim/commands.js";
import { recallRedirected, redirectArmy } from "../src/sim/redirect.js";
import { dispatchRoute, runOverflow } from "../src/sim/trade.js";
import { enterMap, scopeOf } from "../src/map/scope.js";
import { matchNow } from "../src/sim/clock.js";
import { Publisher } from "../src/realtime/publish.js";
import { createRedis } from "../src/redis.js";
import { runDueJobs } from "../src/worker/jobs.js";
import { logger } from "../src/logger.js";

process.env.DATABASE_URL ??= "postgres://lastthaw:lastthaw@localhost:5432/lastthaw";
process.env.SESSION_SECRET ??= "test-secret-test-secret-test-secret";

/** Groups on the road, overflow and routes, on fixed regions of a match of their own: no random starts. */
describe("on the road", () => {
  let db: Db;
  let ctx: CommandContext;
  const redis = createRedis();
  const publisher = new Publisher(redis);
  // A line of four regions with at least three legs between its ends.
  const A = "so-somalia";
  const line = findRoute(A, "sd-south-kordufan", false)!.path;
  const CAP = { ...balance.economy.baseStorage };
  const [B, C, D] = [line[1]!, line[2]!, line[3]!];

  const setRegion = async (regionId: string, set: Partial<typeof matchRegions.$inferInsert> = {}) => {
    const row = { ownerPlayerId: ctx.p.id, popWorkers: 0, popSoldiers: 0, popOccupiers: 0, food: 0, wood: 0, stone: 0, special: { copper: 0, tin: 0, iron: 0, horses: 0 }, units: {}, buildings: {}, settledAt: matchNow(ctx.m), ...set };
    await db.insert(matchRegions).values({ matchId: ctx.m.id, regionId, assignment: { ...balance.start.assignment }, ...row }).onConflictDoUpdate({ target: [matchRegions.matchId, matchRegions.regionId], set: row });
  };
  const region = async (regionId: string) => (await db.select().from(matchRegions).where(and(eq(matchRegions.matchId, ctx.m.id), eq(matchRegions.regionId, regionId))))[0]!;
  const army = async (id: string) => (await db.select().from(armies).where(eq(armies.id, id)))[0]!;
  const pass = async (ms: number) => {
    const [m] = await db.update(matches).set({ clockOffsetSeconds: sql`${matches.clockOffsetSeconds} + ${Math.ceil(ms / 1000)}` }).where(eq(matches.id, ctx.m.id)).returning();
    ctx.m = m!;
  };
  const redirect = (id: string, to: string) => db.transaction((tx) => redirectArmy(tx, ctx, id, to));
  const left = (a: { arrivesAt: Date }) => a.arrivesAt.getTime() - matchNow(ctx.m).getTime();

  beforeAll(async () => {
    db = createDb();
    const now = new Date();
    const [m] = await db.insert(matches).values({ name: `Road ${Date.now()}`, slug: `road-${Date.now()}`, speed: 1, seed: "road", status: "running", startsAt: now, endsAt: new Date(now.getTime() + 30 * 86400_000), settings: { economy: 3 } }).returning();
    const [p] = await db.insert(players).values({ matchId: m!.id, name: "Roadie", age: 2, capitalRegionId: A } as typeof players.$inferInsert).returning();
    ctx = { db, m: m!, p: p!, techs: new Set() };
  });
  beforeEach(async () => {
    await db.delete(armies).where(eq(armies.matchId, ctx.m.id));
    await db.delete(jobs).where(eq(jobs.matchId, ctx.m.id));
    await db.delete(tradeRoutes).where(eq(tradeRoutes.matchId, ctx.m.id));
    await db.delete(matchRegions).where(eq(matchRegions.matchId, ctx.m.id));
    for (const id of new Set([A, B, C, D])) await setRegion(id, { isCapital: id === A });
  });
  afterAll(async () => {
    await db.delete(matches).where(eq(matches.id, ctx.m.id));
    await redis.quit().catch(() => {});
    await db.close();
  });

  it("a group coming home goes straight to another region, and moves in", async () => {
    enterMap(scopeOf(ctx.m));
    await setRegion(A, { isCapital: true, units: { warrior: 10 }, popSoldiers: 10 });
    const { army: out } = await sendArmy(ctx, A, { mission: "move", targetRegionId: C, units: { warrior: 10 }, people: 0, cargo: {} });
    const whole = left(out);
    await pass(whole * 0.9);
    const { arrivesAt } = await redirect(out.id, B);
    const a = await army(out.id);
    expect(a).toMatchObject({ mission: "move", status: "outbound", targetRegionId: B });
    // Nine tenths of the way to C: back to B is some of the road, never all the way home.
    expect(left({ arrivesAt })).toBeLessThan(whole);
    expect(left({ arrivesAt })).toBeGreaterThan(1000);
    await expect(redirect(out.id, B)).rejects.toThrow(/already heading/);
    await pass(left({ arrivesAt }) + 2000);
    await runDueJobs(db, publisher, logger);
    expect((await region(B)).units).toMatchObject({ warrior: 10 });
    expect((await army(out.id)).status).toBe("done");
    expect((await db.select().from(jobs).where(and(eq(jobs.refId, out.id), sql`${jobs.completedAt} is null and ${jobs.canceledAt} is null`))).length).toBe(0);
  });

  it("recalling a redirected group takes the real road home, however lately it turned", async () => {
    enterMap(scopeOf(ctx.m));
    await setRegion(A, { isCapital: true, units: { warrior: 10 }, popSoldiers: 10 });
    const { army: out } = await sendArmy(ctx, A, { mission: "move", targetRegionId: C, units: { warrior: 10 }, people: 0, cargo: {} });
    const whole = left(out);
    await pass(whole * 0.9);
    await redirect(out.id, B);
    const { arrivesAt } = await db.transaction(async (tx) => recallRedirected(tx, ctx, await army(out.id)));
    expect((await army(out.id)).targetRegionId).toBe(A);
    expect(left({ arrivesAt }), "nearly the whole way back").toBeGreaterThan(whole * 0.7);
  });

  it("a convoy keeps its goods when redirected, and refuses land that is not the player's", async () => {
    enterMap(scopeOf(ctx.m));
    await setRegion(A, { isCapital: true, units: { caravan: 2 }, popSoldiers: 2, wood: 900 });
    const { army: out } = await sendArmy(ctx, A, { mission: "transport", targetRegionId: C, units: { caravan: 2 }, people: 0, cargo: { wood: 400 } });
    await pass(left(out) * 0.3);
    const stranger = regionById(C)!.neighbors.find((n) => ![A, B, C, D].includes(n))!;
    await expect(redirect(out.id, stranger)).rejects.toThrow(/your own/);
    const { arrivesAt } = await redirect(out.id, B);
    expect(await army(out.id)).toMatchObject({ mission: "transport", turnedFrom: C });
    await pass(left({ arrivesAt }) + 2000);
    await runDueJobs(db, publisher, logger);
    expect((await region(B)).wood).toBeGreaterThanOrEqual(399);
    expect((await army(out.id)).status, "unloaded, and off home").toBe("returning");
  });

  it("siege engines take a horse each from the stores, or go at half speed", async () => {
    enterMap(scopeOf(ctx.m));
    const stock = (horses: number) => ({ isCapital: true, units: { catapult: 4 }, popSoldiers: 4, special: { copper: 0, tin: 0, iron: 0, horses } });
    await setRegion(A, stock(10));
    const drawn = (await sendArmy(ctx, A, { mission: "move", targetRegionId: B, units: { catapult: 4 }, people: 0, cargo: {} })).army;
    expect(drawn.byHand).toBe(false);
    expect((await region(A)).special.horses).toBeCloseTo(6, 0);
    const drawnMs = left(drawn);
    await setRegion(A, stock(3));
    const hauled = (await sendArmy(ctx, A, { mission: "move", targetRegionId: B, units: { catapult: 4 }, people: 0, cargo: {} })).army;
    expect(hauled.byHand).toBe(true);
    expect((await region(A)).special.horses).toBeCloseTo(3, 0);
    expect(left(hauled) / drawnMs).toBeCloseTo(2, 1);
  });

  it("three expeditions at once, with more soldiers in a later age", async () => {
    enterMap(scopeOf(ctx.m));
    await setRegion(A, { isCapital: true, units: { swordsman: 40 }, popSoldiers: 40 });
    const far: string[] = [];
    let ring = new Set([A]);
    const seen = new Set([A]);
    for (let i = 0; i < 5; i++) {
      ring = new Set([...ring].flatMap((id) => regionById(id)!.neighbors).filter((n) => !seen.has(n)));
      for (const n of ring) seen.add(n);
      if (i >= 3) far.push(...ring);
    }
    const go = (i: number, n: number) => sendArmy(ctx, A, { mission: "expedition", targetRegionId: far.filter((id) => id !== D)[i]!, units: { swordsman: n }, people: 0, cargo: {} });
    await expect(go(0, 3)).rejects.toThrow(/at least 5/);
    for (let i = 0; i < 3; i++) await go(i, 5);
    await expect(go(3, 5)).rejects.toThrow(/3 expeditions away/);
  });

  it("overflow spreads out: goods on the road count, and a place a convoy was turned away from is left alone", async () => {
    enterMap(scopeOf(ctx.m));
    await db.update(players).set({ overflowTo: "neediest" }).where(eq(players.id, ctx.p.id));
    const full = { food: 1e6, wood: 1e6, stone: 1e6, units: { caravan: 40 }, popSoldiers: 40 };
    await setRegion(A, { isCapital: true, ...full, units: {}, popSoldiers: 0 });
    await setRegion(B, full);
    const sent = async () => (await db.select().from(armies).where(and(eq(armies.matchId, ctx.m.id), eq(armies.originRegionId, B), eq(armies.mission, "transport")))).map((a) => a.targetRegionId);
    // C and D are both empty; C already has everything it can hold on the way.
    const now = matchNow(ctx.m);
    const later = new Date(now.getTime() + 86400_000);
    await db.insert(armies).values({ matchId: ctx.m.id, playerId: ctx.p.id, mission: "transport", originRegionId: A, targetRegionId: C, units: { caravan: 9 }, cargo: { food: 1e5, wood: 1e5, stone: 1e5 }, path: [A, B, C], departsAt: now, arrivesAt: later });
    await runOverflow(db, publisher, logger);
    expect(await sent()).toEqual([D]);
    // And with a convoy to D just turned around, D is left alone too: the capital takes it.
    await db.delete(armies).where(and(eq(armies.matchId, ctx.m.id), eq(armies.originRegionId, B)));
    await setRegion(B, full);
    await setRegion(A, { isCapital: true, food: 0.6 * CAP.food, wood: 0.6 * CAP.wood, stone: 0.6 * CAP.stone });
    await db.insert(armies).values({ matchId: ctx.m.id, playerId: ctx.p.id, mission: "transport", status: "returning", originRegionId: C, targetRegionId: D, units: { caravan: 1 }, cargo: {}, path: [C, D], departsAt: now, arrivesAt: later, returnsAt: later, recalledAt: now });
    await runOverflow(db, publisher, logger);
    expect(await sent()).toEqual([A]);
  });

  it("overflow to the capital: the wait counts overflow alone and shortens with the haulers, and nothing is sent that would not fit", async () => {
    enterMap(scopeOf(ctx.m));
    await db.update(players).set({ overflowTo: "capital" }).where(eq(players.id, ctx.p.id));
    const full = (units: Record<string, number>) => ({ food: 1e6, wood: 1e6, stone: 1e6, units, popSoldiers: 40 });
    const sent = () => db.select().from(armies).where(and(eq(armies.matchId, ctx.m.id), eq(armies.originRegionId, B), eq(armies.overflow, true)));
    const run = () => runOverflow(db, publisher, logger);
    const HOUR = 3600_000;
    // Building materials left B a moment ago: its overflow goes all the same.
    const now = matchNow(ctx.m);
    await setRegion(B, full({ caravan: 40 }));
    await db.insert(armies).values({ matchId: ctx.m.id, playerId: ctx.p.id, mission: "transport", originRegionId: B, targetRegionId: C, units: { caravan: 1 }, cargo: {}, path: [B, C], departsAt: now, arrivesAt: new Date(now.getTime() + HOUR), stops: [{ regionId: C, routeId: null, take: {} }] });
    await run();
    expect(await sent()).toHaveLength(1);
    // Caravans wait eight hours for the next; a player who knows trucks waits two.
    await db.update(armies).set({ status: "done" }).where(eq(armies.matchId, ctx.m.id));
    await setRegion(A, { isCapital: true });
    await setRegion(B, full({ caravan: 40 }));
    await pass(3 * HOUR);
    await run();
    expect(await sent()).toHaveLength(1);
    const techs = ["wagon_building", "wainwrights", "railways", "internal_combustion"];
    await db.insert(playerTechs).values(techs.map((techId) => ({ matchId: ctx.m.id, playerId: ctx.p.id, techId, completedAt: now })));
    try {
      await setRegion(B, full({ truck: 5 }));
      await run();
      expect(await sent()).toHaveLength(2);
      // With no truck in B, as many come as the load needs, not one for every caravan it would have taken.
      await db.delete(armies).where(eq(armies.matchId, ctx.m.id));
      await setRegion(A, { isCapital: true, units: { truck: 30 }, popSoldiers: 30 });
      await setRegion(B, full({}));
      await run();
      const load = Object.values(CAP).reduce((a, v) => a + Math.floor(v * balance.trade.overflowShare), 0);
      const called = await db.select().from(armies).where(and(eq(armies.matchId, ctx.m.id), eq(armies.mission, "move"), eq(armies.targetRegionId, B)));
      expect(called.map((a) => a.units)).toEqual([{ truck: Math.ceil(load / unitById.get("truck")!.carry) }]);
      // The capital has room for a little wood and nothing else; then for nothing, and the goods stay where they are.
      await db.delete(armies).where(eq(armies.matchId, ctx.m.id));
      const k = balance.economy.capitalStorageMult;
      const room = 300;
      await setRegion(A, { isCapital: true, food: CAP.food * k, wood: CAP.wood * k - room, stone: CAP.stone * k });
      await setRegion(B, { ...full({ caravan: 5 }), food: 0, stone: 0 });
      await run();
      expect((await sent()).map((a) => a.cargo.wood)).toEqual([room]);
      await db.delete(armies).where(eq(armies.matchId, ctx.m.id));
      await setRegion(A, { isCapital: true, food: CAP.food * k, wood: CAP.wood * k, stone: CAP.stone * k });
      await setRegion(B, full({ truck: 5 }));
      await run();
      expect(await sent()).toHaveLength(0);
      expect((await region(B)).wood).toBeGreaterThanOrEqual(CAP.wood);
    } finally {
      await db.delete(playerTechs).where(eq(playerTechs.playerId, ctx.p.id));
    }
  });

  it("a route out of an evacuated region ends once the stores are empty, instead of calling haulers for nothing", async () => {
    enterMap(scopeOf(ctx.m));
    await setRegion(A, { isCapital: true, units: { caravan: 10 }, popSoldiers: 10 });
    const target = { wood: 300, stone: 200 };
    const add = async () => (await db.insert(tradeRoutes).values({ matchId: ctx.m.id, playerId: ctx.p.id, fromRegionId: B, toRegionId: C, load: target, target, caravans: 5, everyHours: 1, nextAt: matchNow(ctx.m) }).returning())[0]!;
    const calls = () => db.select().from(armies).where(and(eq(armies.matchId, ctx.m.id), eq(armies.targetRegionId, B)));
    // Goods still there: haulers are called and the route lives on.
    await setRegion(B, { evacuatedAt: matchNow(ctx.m), stone: 200 });
    const r = await add();
    expect(await dispatchRoute(db, ctx.m, ctx.p, r, matchNow(ctx.m))).toMatch(/coming/);
    expect(await calls()).toHaveLength(1);
    await db.delete(armies).where(eq(armies.matchId, ctx.m.id));
    await setRegion(B, { evacuatedAt: matchNow(ctx.m) });
    expect(await dispatchRoute(db, ctx.m, ctx.p, r, matchNow(ctx.m))).toMatch(/has ended/);
    expect(await calls()).toHaveLength(0);
    expect(await db.select().from(tradeRoutes).where(eq(tradeRoutes.id, r.id))).toHaveLength(0);
    await setRegion(B, { evacuatedAt: null });
  });

  it("a route set to end when full carries what fits, then removes itself and says so", async () => {
    enterMap(scopeOf(ctx.m));
    await setRegion(A, { isCapital: true, units: { caravan: 10 }, popSoldiers: 10, wood: 900 });
    const [r] = await db.insert(tradeRoutes).values({ matchId: ctx.m.id, playerId: ctx.p.id, fromRegionId: A, toRegionId: B, load: { wood: 300 }, caravans: 5, everyHours: 2, nextAt: matchNow(ctx.m), stopWhenFull: true }).returning();
    const cap = balance.economy.baseStorage.wood;
    await setRegion(B, { wood: cap - 100 });
    const run = () => dispatchRoute(db, ctx.m, ctx.p, r!, matchNow(ctx.m));
    expect(await run()).toMatch(/^sent .* 100 wood/);
    expect(await run(), "the rest of the room is on the road already").toMatch(/already fills it/);
    await setRegion(B, { wood: cap });
    expect(await run()).toMatch(/has ended/);
    expect(await db.select().from(tradeRoutes).where(eq(tradeRoutes.id, r!.id))).toHaveLength(0);
    const notes = await db.select({ subject: messages.subject }).from(messages).where(eq(messages.matchId, ctx.m.id));
    expect(notes.some((n) => /is full: the route from .* has done its job and ended/.test(n.subject))).toBe(true);
  });
});
