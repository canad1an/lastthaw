import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { balance, findRoute, regionById } from "@lastthaw/shared";
import { createDb, type Db } from "../src/db/client.js";
import { advisors, armies, battles, jobs, matches, matchMilestones, matchRegions, messages, players, playerTechs, tradeRoutes, users } from "../src/db/schema.js";
import { sendArmy, type CommandContext } from "../src/sim/commands.js";
import { handleRegionLost } from "../src/sim/missions.js";
import { modernizeFleets } from "../src/sim/fleet.js";
import { militaryPass } from "../src/sim/militaryAdvisor.js";
import { buildMatchState } from "../src/view/matchState.js";
import { enterMap, scopeOf } from "../src/map/scope.js";
import { matchNow } from "../src/sim/clock.js";
import { Publisher } from "../src/realtime/publish.js";
import { createRedis } from "../src/redis.js";
import { runDueJobs } from "../src/worker/jobs.js";
import { logger } from "../src/logger.js";

process.env.DATABASE_URL ??= "postgres://lastthaw:lastthaw@localhost:5432/lastthaw";
process.env.SESSION_SECRET ??= "test-secret-test-secret-test-secret";

/** What becomes of a fallen player's armies, and how the Military advisor sees evacuated land, on fixed regions. */
describe("a capital falls, a region is evacuated", () => {
  let db: Db;
  let m: typeof matches.$inferSelect;
  let userId: string;
  let me: typeof players.$inferSelect;
  let foe: typeof players.$inferSelect;
  const redis = createRedis();
  const publisher = new Publisher(redis);
  // Mine, theirs and their capital, in a line; the last is a third party's.
  const line = findRoute("so-somalia", "sd-south-kordufan", false)!.path;
  const [MINE, MINE2, THEIRS, THEIR_CAP] = [line[0]!, line[1]!, line[2]!, line[3]!];

  const ctxFor = (p: typeof players.$inferSelect): CommandContext => ({ db, m, p, techs: new Set() });
  const setRegion = async (regionId: string, set: Partial<typeof matchRegions.$inferInsert> = {}) => {
    const row = { ownerPlayerId: null, popWorkers: 0, popSoldiers: 0, popOccupiers: 0, food: 0, wood: 0, stone: 0, units: {}, buildings: {}, isCapital: false, conquered: false, evacuatedAt: null, settledAt: matchNow(m), ...set };
    await db.insert(matchRegions).values({ matchId: m.id, regionId, assignment: { ...balance.start.assignment }, ...row }).onConflictDoUpdate({ target: [matchRegions.matchId, matchRegions.regionId], set: row });
  };
  const region = async (regionId: string) => (await db.select().from(matchRegions).where(and(eq(matchRegions.matchId, m.id), eq(matchRegions.regionId, regionId))))[0]!;
  const army = async (id: string) => (await db.select().from(armies).where(eq(armies.id, id)))[0]!;
  const pass = async (ms: number) => {
    [m] = (await db.update(matches).set({ clockOffsetSeconds: sql`${matches.clockOffsetSeconds} + ${Math.ceil(ms / 1000)}` }).where(eq(matches.id, m.id)).returning()) as [typeof m];
  };
  const arrive = async (id: string) => {
    await pass((await army(id)).arrivesAt.getTime() - matchNow(m).getTime() + 2000);
    await runDueJobs(db, publisher, logger);
  };
  /** Their capital is mine: the state finishBattle leaves behind, then the fall itself. */
  const takeCapital = async (by: string | null = me.id) => {
    await db.update(matchRegions).set({ ownerPlayerId: by, isCapital: false }).where(and(eq(matchRegions.matchId, m.id), eq(matchRegions.regionId, THEIR_CAP)));
    await db.transaction((tx) => handleRegionLost(tx, m, foe.id, THEIR_CAP, matchNow(m), by));
  };
  const openJobs = (id: string) => db.select().from(jobs).where(and(eq(jobs.refId, id), sql`${jobs.completedAt} is null and ${jobs.canceledAt} is null`));

  beforeAll(async () => {
    db = createDb();
    const now = new Date();
    const tag = `fall${Date.now()}`;
    userId = (await db.insert(users).values({ email: `${tag}@example.test`, displayName: tag, passwordHash: "x" } as typeof users.$inferInsert).returning())[0]!.id;
    [m] = (await db.insert(matches).values({ name: `Fall ${Date.now()}`, slug: `fall-${Date.now()}`, speed: 1, seed: "fall", status: "running", startsAt: now, endsAt: new Date(now.getTime() + 30 * 86400_000), settings: { economy: 3 } }).returning()) as [typeof m];
  });
  beforeEach(async () => {
    process.env.BATTLE_ROUND_MS = "0";
    await db.delete(players).where(eq(players.matchId, m.id));
    for (const t of [armies, jobs, battles, messages, matchRegions, advisors]) await db.delete(t).where(eq(t.matchId, m.id));
    [me] = (await db.insert(players).values({ matchId: m.id, userId, name: "Victor", age: 2, capitalRegionId: MINE } as typeof players.$inferInsert).returning()) as [typeof me];
    [foe] = (await db.insert(players).values({ matchId: m.id, name: "Fallen", age: 2, capitalRegionId: THEIR_CAP } as typeof players.$inferInsert).returning()) as [typeof foe];
    await setRegion(MINE, { ownerPlayerId: me.id, isCapital: true, popWorkers: 20 });
    await setRegion(MINE2, { ownerPlayerId: me.id, popWorkers: 20 });
    await setRegion(THEIRS, { ownerPlayerId: foe.id, popWorkers: 20, units: { warrior: 60 }, popSoldiers: 60 });
    await setRegion(THEIR_CAP, { ownerPlayerId: foe.id, isCapital: true, popWorkers: 20 });
  });
  afterAll(async () => {
    process.env.BATTLE_ROUND_MS = "0";
    await db.delete(matches).where(eq(matches.id, m.id));
    await db.delete(users).where(eq(users.id, userId));
    await redis.quit().catch(() => {});
    await db.close();
  });

  it("a raid on the road to the conqueror changes sides, keeps its arrival time and joins the region without a fight", async () => {
    enterMap(scopeOf(m));
    const { army: raid } = await sendArmy(ctxFor(foe), THEIRS, { mission: "raid", targetRegionId: MINE2, units: { warrior: 12 }, people: 0, cargo: {} });
    const { army: elsewhere } = await sendArmy(ctxFor(foe), THEIRS, { mission: "move", targetRegionId: THEIR_CAP, units: { warrior: 5 }, people: 0, cargo: {} });
    await takeCapital();
    expect(await army(raid.id)).toMatchObject({ playerId: me.id, mission: "move", status: "outbound", targetRegionId: MINE2, arrivesAt: raid.arrivesAt });
    expect(await openJobs(raid.id)).toHaveLength(1);
    // Only attacks on the conqueror change sides; the rest of their armies disband as before.
    expect((await army(elsewhere.id)).status).toBe("done");
    expect((await region(MINE2)).units.warrior ?? 0).toBe(0);
    await arrive(raid.id);
    expect((await region(MINE2)).units).toMatchObject({ warrior: 12 });
    expect((await region(MINE2)).ownerPlayerId).toBe(me.id);
    expect((await army(raid.id)).status).toBe("done");
    expect(await db.select().from(battles).where(eq(battles.matchId, m.id))).toHaveLength(0);
    const told = await db.select().from(messages).where(and(eq(messages.playerId, me.id), sql`${messages.payload}->>'changedSides' = 'true'`));
    expect(told).toHaveLength(1);
  });

  it("an attack already fighting is called off: the battle closes and every attacker joins the region", async () => {
    enterMap(scopeOf(m));
    process.env.BATTLE_ROUND_MS = "60000";
    await setRegion(MINE2, { ownerPlayerId: me.id, popWorkers: 20, units: { warrior: 9 }, popSoldiers: 9 });
    const { army: raid } = await sendArmy(ctxFor(foe), THEIRS, { mission: "raid", targetRegionId: MINE2, units: { warrior: 12 }, people: 0, cargo: {} });
    await arrive(raid.id);
    expect((await army(raid.id)).status).toBe("fighting");
    await takeCapital();
    const [b] = await db.select().from(battles).where(eq(battles.matchId, m.id));
    expect(b).toMatchObject({ status: "done", nextRoundAt: null, report: { note: "called off", conquered: false } });
    await pass(2000);
    await runDueJobs(db, publisher, logger);
    expect((await region(MINE2)).units).toMatchObject({ warrior: 21 });
    expect((await army(raid.id)).status).toBe("done");
    expect(await openJobs(b!.id)).toHaveLength(0);
  });

  it("the same holds when the capital was all they had left", async () => {
    enterMap(scopeOf(m));
    const { army: raid } = await sendArmy(ctxFor(foe), THEIRS, { mission: "conquer", targetRegionId: MINE2, units: { warrior: 12, settler: 0 }, people: 5, cargo: {} }).catch(async () => sendArmy(ctxFor(foe), THEIRS, { mission: "raid", targetRegionId: MINE2, units: { warrior: 12 }, people: 0, cargo: {} }));
    await setRegion(THEIRS);
    await takeCapital();
    expect((await db.select().from(players).where(eq(players.id, foe.id)))[0]!.eliminatedAt).not.toBeNull();
    expect((await army(raid.id)).playerId).toBe(me.id);
    await arrive(raid.id);
    expect((await region(MINE2)).units).toMatchObject({ warrior: 12 });
  });

  it.each([["one of several regions", true], ["their only region", false]])("a capital that was %s pays the bonus once and is announced", async (_what, hasMore) => {
    enterMap(scopeOf(m));
    if (!hasMore) await setRegion(THEIRS);
    await takeCapital();
    const won = await db.select().from(matchMilestones).where(eq(matchMilestones.matchId, m.id));
    expect(won).toHaveLength(1);
    expect(won[0]).toMatchObject({ key: `capital_${foe.id}`, playerId: me.id });
    expect((await db.select().from(messages).where(and(eq(messages.playerId, me.id), sql`${messages.payload}->>'milestone' = ${`capital_${foe.id}`}`)))[0]!.payload).toMatchObject({ points: balance.win.milestones.capital });
    const told = await db.select().from(messages).where(and(eq(messages.playerId, me.id), sql`${messages.payload}->>'realmTaken' = 'true'`));
    expect(told).toHaveLength(1);
    expect((told[0]!.payload as { regions: unknown[] }).regions).toHaveLength(hasMore ? 2 : 1);
    expect((await region(THEIR_CAP)).ownerPlayerId).toBe(me.id);
    // Losing it again changes nothing: they are already out.
    await takeCapital();
    expect(await db.select().from(matchMilestones).where(eq(matchMilestones.matchId, m.id))).toHaveLength(1);
  });

  it.each([["at once", "0"], ["in rounds", "1"]])("a conquest fought %s locks the loser's regions in ascending order: while their own order holds a lower one, the battle waits without holding its target", async (_what, roundMs) => {
    enterMap(scopeOf(m));
    // The region taken sorts after the one that supplies its builds, the case that deadlocked on production.
    const [low, high] = [THEIRS, THEIR_CAP].sort() as [string, string];
    await db.update(players).set({ capitalRegionId: low }).where(eq(players.id, foe.id));
    await setRegion(low, { ownerPlayerId: foe.id, isCapital: true, popWorkers: 20 });
    await setRegion(high, { ownerPlayerId: foe.id, popWorkers: 20, units: { warrior: 2 }, popSoldiers: 2 });
    const now = matchNow(m);
    const [build] = await db.insert(jobs).values({ matchId: m.id, playerId: foe.id, regionId: high, kind: "build", refId: "huts", level: 1, startsAt: now, endsAt: m.endsAt!, waitingFor: { wood: 70 } }).returning();
    await db.insert(tradeRoutes).values({ matchId: m.id, playerId: foe.id, fromRegionId: low, toRegionId: high, target: { wood: 70 }, held: { wood: 70 }, nextAt: m.endsAt!, forJobId: build!.id });
    process.env.BATTLE_ROUND_MS = roundMs;
    const [force] = await db.insert(armies).values({ matchId: m.id, playerId: me.id, mission: "conquer", originRegionId: MINE, targetRegionId: high, units: { warrior: 80, settler: 30 }, cargo: {}, path: [MINE, high], status: "outbound", departsAt: now, arrivesAt: now }).returning();
    await db.insert(jobs).values({ matchId: m.id, playerId: me.id, regionId: high, kind: "mission", refId: force!.id, startsAt: now, endsAt: now });
    if (roundMs !== "0") {
      // Play it up to the last round, the one that hands the region over.
      const fight = async () => (await db.select().from(battles).where(eq(battles.matchId, m.id)))[0];
      await runDueJobs(db, publisher, logger);
      expect((await fight())!.totalRounds).toBeGreaterThan(0);
      for (let i = 0; i < 200 && (await fight())!.round < (await fight())!.totalRounds - 1; i++) await runDueJobs(db, publisher, logger);
      expect((await fight())!).toMatchObject({ status: "fighting", round: (await fight())!.totalRounds - 1 });
      await new Promise((r) => setTimeout(r, 20));
    }
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = db.transaction(async (tx) => {
      await tx.select().from(matchRegions).where(and(eq(matchRegions.matchId, m.id), eq(matchRegions.regionId, low))).for("update");
      locked();
      await released;
    });
    await isLocked;
    const ending = runDueJobs(db, publisher, logger);
    try {
      await new Promise((r) => setTimeout(r, 750));
      const free = await db.transaction(async (tx) => (await tx.select({ id: matchRegions.regionId }).from(matchRegions).where(and(eq(matchRegions.matchId, m.id), eq(matchRegions.regionId, high))).for("update", { skipLocked: true })).length);
      expect(free).toBe(1);
      expect((await region(high)).ownerPlayerId).toBe(foe.id);
    } finally {
      release();
      await holder;
    }
    await ending;
    expect((await region(high)).ownerPlayerId).toBe(me.id);
    // What was set aside for the build is back on the shelf it came from, and the build is gone.
    expect((await region(low)).wood).toBeGreaterThanOrEqual(70);
    expect((await db.select().from(jobs).where(eq(jobs.id, build!.id)))[0]!.canceledAt).not.toBeNull();
    expect(await db.select().from(tradeRoutes).where(eq(tradeRoutes.forJobId, build!.id))).toHaveLength(0);
  });

  it("no bonus when their only region is lost to nobody", async () => {
    enterMap(scopeOf(m));
    await setRegion(THEIRS);
    await takeCapital(null);
    expect((await db.select().from(players).where(eq(players.id, foe.id)))[0]!.eliminatedAt).not.toBeNull();
    expect(await db.select().from(matchMilestones).where(eq(matchMilestones.matchId, m.id))).toHaveLength(0);
  });

  const learn = (p: typeof players.$inferSelect, ...ids: string[]) => db.insert(playerTechs).values(ids.map((techId) => ({ matchId: m.id, playerId: p.id, techId, completedAt: matchNow(m) })));

  it("units that come with a fallen realm are upgraded to the conqueror's newest, and so are the attackers that change sides", async () => {
    enterMap(scopeOf(m));
    await learn(me, "wagon_building", "wainwrights", "railways", "internal_combustion", "iron_working", "rifling");
    await setRegion(MINE2, { ownerPlayerId: me.id, popWorkers: 20, units: { swordsman: 4 }, popSoldiers: 4 });
    await setRegion(THEIRS, { ownerPlayerId: foe.id, popWorkers: 20, units: { wagon: 5, caravan: 2, truck: 1, longbowman: 20, warrior: 12, infantry: 3, settler: 5, tracker: 2, cog: 1, ballista: 1 }, popSoldiers: 52 });
    const { army: raid } = await sendArmy(ctxFor(foe), THEIRS, { mission: "raid", targetRegionId: MINE2, units: { warrior: 12 }, people: 0, cargo: {} });
    await takeCapital();
    const got = (await region(THEIRS)).units;
    // Newer than anything I know stays (infantry); so does what has no newer kind I know (ballista) or no line at all.
    expect(Object.fromEntries(Object.entries(got).filter(([, n]) => n > 0))).toEqual({ truck: 8, rifleman: 20, infantry: 3, settler: 5, tracker: 2, cog: 1, ballista: 1 });
    expect((await army(raid.id)).units).toMatchObject({ rifleman: 12 });
    // My own old soldiers are not touched.
    expect((await region(MINE2)).units).toMatchObject({ swordsman: 4 });
    const told = await db.select().from(messages).where(and(eq(messages.playerId, me.id), sql`${messages.payload} ? 'upgraded'`));
    expect(told).toHaveLength(1);
    expect(told[0]!.subject).toContain("20 longbowmen became riflemen");
    await arrive(raid.id);
    expect((await region(MINE2)).units).toMatchObject({ swordsman: 4, rifleman: 12 });
  });

  it("the safety net rebuilds old haulers at home and on the road, once, and only for those who know better", async () => {
    enterMap(scopeOf(m));
    await learn(me, "wagon_building", "wainwrights", "railways", "internal_combustion");
    await setRegion(MINE, { ownerPlayerId: me.id, isCapital: true, popWorkers: 20, units: { wagon: 3, longbowman: 2 }, popSoldiers: 5 });
    await setRegion(THEIRS, { ownerPlayerId: foe.id, popWorkers: 20, units: { wagon: 4 }, popSoldiers: 4 });
    const { army: moving } = await sendArmy(ctxFor(me), MINE, { mission: "move", targetRegionId: MINE2, units: { wagon: 1 }, people: 0, cargo: {} });
    await modernizeFleets(db);
    expect((await region(MINE)).units).toMatchObject({ wagon: 0, truck: 2, longbowman: 2 });
    expect((await army(moving.id))).toMatchObject({ units: { wagon: 0, truck: 1 }, arrivesAt: moving.arrivesAt });
    expect((await region(THEIRS)).units).toMatchObject({ wagon: 4 });
    const count = async () => (await db.select().from(messages).where(and(eq(messages.playerId, me.id), sql`${messages.subject} like '%rebuilt as%'`))).length;
    expect(await count()).toBe(1);
    await modernizeFleets(db);
    expect(await count()).toBe(1);
  });

  it("nobody inherits the attackers when the capital was not taken by a player", async () => {
    enterMap(scopeOf(m));
    const { army: raid } = await sendArmy(ctxFor(foe), THEIRS, { mission: "raid", targetRegionId: MINE2, units: { warrior: 12 }, people: 0, cargo: {} });
    await takeCapital(null);
    expect(await army(raid.id)).toMatchObject({ playerId: foe.id, status: "done" });
    expect(await openJobs(raid.id)).toHaveLength(0);
  });

  it("the Military advisor neither guards, reinforces nor attacks a region its player evacuated, and old report lines about it are not shown", async () => {
    enterMap(scopeOf(m));
    // MINE2 is evacuated, with stragglers in it: seen as someone else's it would be the only thing next to MINE worth taking.
    await setRegion(MINE, { ownerPlayerId: me.id, isCapital: true, popWorkers: 80, food: 5000, wood: 5000, stone: 5000, units: { warrior: 40 }, popSoldiers: 40, buildings: { watchtower: 1 } });
    await setRegion(MINE2, { ownerPlayerId: me.id, evacuatedAt: matchNow(m), units: { warrior: 30 }, popSoldiers: 30 });
    const now = matchNow(m);
    const old = { at: now.toISOString(), queued: 0, exposed: [{ regionId: MINE2, exposure: 2.5, text: "old" }, { regionId: MINE, exposure: 1.5, text: "kept" }], suggestions: [{ regionId: MINE2, text: "old" }, { regionId: MINE, text: "kept" }] };
    const [max] = await db.insert(advisors).values({ matchId: m.id, playerId: me.id, kind: "military", hiredAt: now, paidUntil: new Date(now.getTime() + 86400_000), lastReport: old, settings: { stance: "aggressive", garrison: 10, scoutFirst: false, targets: [MINE2] } }).returning();
    const shown = (await buildMatchState(db, m.id, userId))!.advisors.find((a) => a.kind === "military")!.lastReport!;
    expect(shown.exposed.map((e) => e.text)).toEqual(["kept"]);
    expect(shown.suggestions.map((s) => s.text)).toEqual(["kept"]);

    const report = await militaryPass(db, m, me, max!, now, publisher);
    const [after] = await db.select().from(advisors).where(eq(advisors.id, max!.id));
    expect(after!.campaigns.map((c) => c.targetRegionId)).not.toContain(MINE2);
    expect((after!.settings as { targets: string[] }).targets).toEqual([]);
    expect(report.exposed.map((e) => e.regionId)).not.toContain(MINE2);
    expect(report.exposed.some((e) => e.text.includes(` in ${regionById(MINE2)!.name} `))).toBe(false);
    expect(await db.select().from(armies).where(and(eq(armies.playerId, me.id), eq(armies.targetRegionId, MINE2)))).toHaveLength(0);
  });
});
