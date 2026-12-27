import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { balance, regionById, storageCaps, effectsOf } from "@lastthaw/shared";
import { buildApp } from "../src/api/app.js";
import { createDb, type Db } from "../src/db/client.js";
import { jobs, marketOrders, matches, matchRegions, players, users } from "../src/db/schema.js";
import { matchNow } from "../src/sim/clock.js";
import { foundCapital } from "../src/sim/regions.js";
import { spreadEvenly } from "../src/sim/refund.js";
import { nameSuffix } from "./suffix.js";

process.env.DEV_TOOLS = "true";

describe("spreading a refund's surplus", () => {
  it("shares evenly, and passes on what a full store cannot take", () => {
    expect(spreadEvenly(300, [1000, 1000, 1000])).toEqual({ takes: [100, 100, 100], left: 0 });
    expect(spreadEvenly(300, [1000, 0, 1000])).toEqual({ takes: [150, 0, 150], left: 0 });
    expect(spreadEvenly(300, [1000, 20, 1000])).toEqual({ takes: [140, 20, 140], left: 0 });
    expect(spreadEvenly(300, [50, 100])).toEqual({ takes: [50, 100], left: 150 });
    expect(spreadEvenly(5, [])).toEqual({ takes: [], left: 5 });
  });
});

describe("cancelling is refunded in full", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let db: Db;
  const suffix = nameSuffix();
  const user = { email: `rf-${suffix}@example.test`, password: "correct horse battery", displayName: `Ref${suffix}` };
  let cookie = "";
  let matchId = "";
  let playerId = "";
  let capital = "";
  let others: string[] = [];
  const call = async (method: "GET" | "POST", url: string, body?: Record<string, unknown>) => {
    const res = await app.inject({ method, url, ...(body ? { payload: body } : {}), headers: { cookie, ...(body ? { "content-type": "application/json" } : {}) } });
    const jar = new Map(cookie.split("; ").filter(Boolean).map((c) => [c.split("=")[0]!, c]));
    for (const c of ([] as string[]).concat(res.headers["set-cookie"] ?? [])) jar.set(c.split(";")[0]!.split("=")[0]!, c.split(";")[0]!);
    cookie = [...jar.values()].join("; ");
    return res;
  };
  const match = async () => (await db.select().from(matches).where(eq(matches.id, matchId)))[0]!;
  /** Copper has no production here, so stocks are exact. Settling is stamped ahead so nothing is made or eaten meanwhile. */
  const stock = async (copper: Record<string, number>, wood: Record<string, number> = {}) => {
    const ahead = new Date(matchNow(await match()).getTime() + 3600_000);
    for (const id of [capital, ...others]) await db.update(matchRegions).set({ food: 0, stone: 0, wood: wood[id] ?? 0, special: { copper: copper[id] ?? 0 }, settledAt: ahead }).where(and(eq(matchRegions.matchId, matchId), eq(matchRegions.regionId, id)));
  };
  const read = async (id: string) => {
    const [r] = await db.select().from(matchRegions).where(and(eq(matchRegions.matchId, matchId), eq(matchRegions.regionId, id)));
    return { copper: (r!.special as Record<string, number>).copper ?? 0, wood: r!.wood };
  };
  const queue = async (kind: "research" | "build", cost: Record<string, number>, regionId: string | null = null) => {
    const now = matchNow(await match()).getTime();
    const [j] = await db.insert(jobs).values({ matchId, playerId, regionId, kind, refId: kind === "build" ? "huts" : "fire_making", level: 1, slot: 0, payload: { cost }, startsAt: new Date(now - 60_000), endsAt: new Date(now + 36_000_000) }).returning();
    return j!.id;
  };
  const cancel = (id: string) => call("POST", `/api/matches/${matchId}/jobs/${id}/cancel`, {});
  const CAP = balance.economy.specialStorage;

  beforeAll(async () => {
    db = createDb();
    app = await buildApp({ db, realtime: false });
    expect((await call("POST", "/api/auth/register", user)).statusCode).toBe(201);
    await db.update(users).set({ emailVerifiedAt: new Date() }).where(eq(users.email, user.email));
    const created = await call("POST", "/api/matches", { name: `Refund ${suffix}`, speed: 1, startsInMinutes: 0, aiFillTo: 2 });
    matchId = (created.json() as { id: string }).id;
    expect((await call("POST", `/api/matches/${matchId}/join`, {})).statusCode).toBe(201);
    expect((await call("POST", `/api/matches/${matchId}/dev/start`, {})).statusCode).toBe(200);
    const [u] = await db.select({ id: users.id }).from(users).where(eq(users.email, user.email));
    const [me] = await db.select().from(players).where(and(eq(players.matchId, matchId), eq(players.userId, u!.id)));
    playerId = me!.id;
    capital = me!.capitalRegionId!;
    others = regionById(capital)!.neighbors.slice(0, 2);
    expect(others).toHaveLength(2);
    await db.delete(matchRegions).where(and(eq(matchRegions.matchId, matchId), inArray(matchRegions.regionId, others)));
    await db.transaction(async (tx) => {
      for (const id of others) await foundCapital(tx, matchId, playerId, id, matchNow(await match()));
      await tx.update(matchRegions).set({ isCapital: false }).where(and(eq(matchRegions.matchId, matchId), inArray(matchRegions.regionId, others)));
    });
  });
  afterAll(async () => {
    if (matchId) await db.delete(matches).where(eq(matches.id, matchId));
    await db.delete(users).where(eq(users.email, user.email));
    await app.close();
    await db.close();
  });

  it("started research fills the capital first, then the rest evenly", async () => {
    await stock({ [capital]: CAP - 100 });
    const res = await cancel(await queue("research", { copper: 300 }));
    expect(res.statusCode, res.body).toBe(200);
    expect((await read(capital)).copper).toBeCloseTo(CAP, 5);
    for (const id of others) expect((await read(id)).copper).toBeCloseTo(100, 5);
  });

  it("a full region is passed over and the others take its share", async () => {
    await stock({ [capital]: CAP, [others[0]!]: CAP });
    expect((await cancel(await queue("research", { copper: 300 }))).statusCode).toBe(200);
    expect((await read(others[0]!)).copper).toBeCloseTo(CAP, 5);
    expect((await read(others[1]!)).copper).toBeCloseTo(300, 5);
  });

  it("a build goes back to its own region, then the capital", async () => {
    const [row] = await db.select().from(matchRegions).where(and(eq(matchRegions.matchId, matchId), eq(matchRegions.regionId, others[0]!)));
    const cap = storageCaps(effectsOf(row!.buildings), false).wood;
    await stock({}, { [others[0]!]: cap - 50 });
    expect((await cancel(await queue("build", { wood: 200 }, others[0]!))).statusCode).toBe(200);
    expect((await read(others[0]!)).wood).toBeCloseTo(cap, 5);
    expect((await read(capital)).wood).toBeCloseTo(150, 5);
    expect((await read(others[1]!)).wood).toBeCloseTo(0, 5);
  });

  it("with every store full the cancel is refused and nothing changes", async () => {
    await stock({ [capital]: CAP, [others[0]!]: CAP, [others[1]!]: CAP - 10 });
    const id = await queue("research", { copper: 300 });
    const res = await cancel(id);
    expect(res.statusCode).toBe(409);
    expect(res.body).toContain("290 copper");
    expect((await read(others[1]!)).copper).toBeCloseTo(CAP - 10, 5);
    const [j] = await db.select().from(jobs).where(eq(jobs.id, id));
    expect(j!.cancelledAt).toBeNull();
    await stock({ [capital]: CAP, [others[0]!]: CAP });
    expect((await cancel(id)).statusCode).toBe(200);
    expect((await read(others[1]!)).copper).toBeCloseTo(300, 5);
  });

  it("a withdrawn market offer comes back whole too", async () => {
    await stock({ [capital]: CAP });
    const [o] = await db.insert(marketOrders).values({ matchId, playerId, regionId: capital, offerResource: "copper", offerAmount: 100, askResource: "wood", askAmount: 5 }).returning();
    const res = await call("POST", `/api/matches/${matchId}/market/${o!.id}/cancel`, {});
    expect(res.statusCode, res.body).toBe(200);
    for (const id of others) expect((await read(id)).copper).toBeCloseTo(50, 5);
  });
});
