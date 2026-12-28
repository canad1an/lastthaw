/**
 * Advisors: hired staff who take routine management off a player's hands for a steep hourly wage.
 * Today the Economic advisor: raises buildings across every region to the minimum levels the player set, lets the
 * materials routes and convoys supply what a region cannot pay, moves people the way the player chose, and writes
 * a short report with suggestions after every pass. Wages are charged by the match tick; passes run in the AI process.
 */
import { enterMap, scopeOf } from "../map/scope.js";
import { spareSettlers } from "./occupiers.js";
import { and, asc, eq, isNull, lte, sql } from "drizzle-orm";
import type pino from "pino";
import { balance, reachableLevel, availableBuildings, buildingBlockedBy, buildingById, buildingCost, canAfford, computeRates, normalizeAssignment, regionById, unitById, HAULER_IDS, type AdvisorKind, type AdvisorSettings, type AdvisorReport, type AdvisorSuggestion, type Cost, type RegionEconomy, advisorSettings as advisorSettingsSchema, RESOURCE_WORTH, findRoute, loyaltyOutlook, distanceKm } from "@lastthaw/shared";
import type { Db } from "../db/client.js";
import { advisorEvents, advisors, armies, jobs, matchRegions, matches, playerTechs, players, tradeRoutes } from "../db/schema.js";
import type { Publisher } from "../realtime/publish.js";
import { matchDayAt, matchNow } from "./clock.js";
import { applyCost, ownerTechEffects, projectRegion, settleAndLockRegion, stockOf, resourceMultOf, traitsOf, type MatchRegionRow, type Tx } from "./regions.js";
import { pendingRegionJobs, promoteJob, queueBuild, queueTrain, sendArmy, unsecuredOwed, type CommandContext } from "./commands.js";
import { cancelPendingJob } from "../matches/jobsApi.js";
import { recordSpend } from "./ledger.js";
import { buildOrderFor } from "./ai.js";
import { notify, type MatchRow } from "../worker/jobs.js";

type PlayerRow = typeof players.$inferSelect;
export type AdvisorRow = typeof advisors.$inferSelect;

const hourMs = (m: MatchRow) => 3600_000 / m.speed;

export const ADVISOR_NAMES: Record<AdvisorKind, string> = { economic: "Mara, the Economic advisor", military: "Max, the Military advisor", thaw: "Freya, the Warden of the Thaw", chancellor: "Theo, the Chancellor" };
/** The short title used in messages: "Your Military advisor". */
export const ADVISOR_TITLES: Record<AdvisorKind, string> = { economic: "Economic advisor", military: "Military advisor", thaw: "Warden of the Thaw", chancellor: "Chancellor" };

/**
 * The hourly wage of any advisor for a player right now: balance.advisors.outputShare of the empire's gross output
 * of food, wood and stone across its unfrozen regions (gathering, before consumption), each rounded up. The three
 * numbers set what the wage is worth; it is paid by value in any mix of the three (drawValue), never per resource. Ore and
 * horses are never part of the wage: they trickle in by the unit, the advisors spend them on the player's behalf
 * (bronze units, research), and one short ore would otherwise stop an advisor while the stores hold hundreds of
 * thousands of everything else. The same for every kind: four advisors take all the gathering.
 */
/** The resources an advisor is paid in. */
export const WAGE_RESOURCES = ["food", "wood", "stone"] as const;

export async function wageFor(db: Tx | Db, m: MatchRow, playerId: string): Promise<Record<string, number>> {
  const rows = await db
    .select()
    .from(matchRegions)
    .where(and(eq(matchRegions.matchId, m.id), eq(matchRegions.ownerPlayerId, playerId), isNull(matchRegions.frozenAt)));
  const fx = await ownerTechEffects(db, playerId);
  const now = matchNow(m);
  const gross: Record<string, number> = {};
  for (const row of rows) {
    const { rates } = projectRegion(row, now, m.speed, fx, resourceMultOf(m));
    for (const k of WAGE_RESOURCES) gross[k] = (gross[k] ?? 0) + Math.max(0, rates.gross[k] ?? 0);
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(gross)) if (v > 0) out[k] = Math.max(1, Math.ceil(v * balance.advisors.outputShare));
  return out;
}

export function parseSettings(raw: unknown): AdvisorSettings {
  const r = advisorSettingsSchema.safeParse(raw ?? {});
  return r.success ? r.data : advisorSettingsSchema.parse({});
}

/** What a wage (or any bill in food, wood and stone) is worth at the market's own rates. */
export function wageValue(wage: Record<string, number>): number {
  return Object.entries(wage).reduce((a, [k, v]) => a + v * (RESOURCE_WORTH[k] ?? 1), 0);
}

/**
 * Take `value` worth of food, wood and stone from the empire, in any mix: the charge is spread over the three in
 * proportion to what is held (the same fraction of each), capital first and then the other regions. The player's
 * stores decide the mix, never the wage's own shape, so one empty store never stops an advisor while the others are
 * full. Every region of the player is locked in ascending order (the lock order used everywhere). Returns what was
 * taken; when the three together are worth less than `value`, nothing is taken and null is returned, unless
 * `partial`, in which case everything held is taken, or only whole multiples of `unit` when one is given.
 */
async function drawValue(tx: Tx, m: MatchRow, p: PlayerRow, value: number, partial: boolean, unit = 0): Promise<Record<string, number> | null> {
  const mine = await tx
    .select({ regionId: matchRegions.regionId })
    .from(matchRegions)
    .where(and(eq(matchRegions.matchId, m.id), eq(matchRegions.ownerPlayerId, p.id), isNull(matchRegions.frozenAt)))
    .orderBy(asc(matchRegions.regionId));
  const now = matchNow(m);
  const rows: MatchRegionRow[] = [];
  for (const r of mine) rows.push(await settleAndLockRegion(tx, m.id, r.regionId, now, m.speed, resourceMultOf(m)));
  const capital = rows.find((r) => r.regionId === p.capitalRegionId);
  const ordered = capital ? [capital, ...rows.filter((r) => r !== capital)] : rows;
  const pooled: Record<string, number> = {};
  for (const r of ordered) for (const k of WAGE_RESOURCES) pooled[k] = (pooled[k] ?? 0) + (stockOf(r)[k] ?? 0);
  const held = wageValue(pooled);
  if (held + 1e-9 < value) {
    if (!partial) return null;
    if (unit > 0) value = Math.floor((held + 1e-9) / unit) * unit;
  }
  const taken: Record<string, number> = {};
  if (held <= 0 || value <= 0) return taken;
  // The same fraction of each store, so the mix follows what the player holds.
  const fraction = Math.min(1, value / held);
  const remaining: Record<string, number> = {};
  for (const k of WAGE_RESOURCES) if ((pooled[k] ?? 0) > 0) remaining[k] = (pooled[k] ?? 0) * fraction;
  for (const r of ordered) {
    const have = stockOf(r);
    const take: Record<string, number> = {};
    for (const [k, v] of Object.entries(remaining)) {
      const t = Math.min(v, have[k] ?? 0);
      if (t > 0) take[k] = t;
    }
    if (Object.keys(take).length) {
      await applyCost(tx, r, take as Cost);
      await recordSpend(tx, m, p.id, "advisors", take);
      for (const [k, t] of Object.entries(take)) {
        taken[k] = (taken[k] ?? 0) + t;
        remaining[k] = (remaining[k] ?? 0) - t;
        if (remaining[k]! <= 1e-9) delete remaining[k];
      }
    }
    if (Object.keys(remaining).length === 0) break;
  }
  return taken;
}

/** The parting bill: a wage's worth in any mix, as far as the stores go. Returns what was taken. */
export async function drawWageUpTo(tx: Tx, m: MatchRow, p: PlayerRow, wage: Record<string, number>): Promise<Record<string, number>> {
  return (await drawValue(tx, m, p, wageValue(wage), true)) ?? {};
}

/**
 * An advisor works only once the first slice of its wage has been charged (by the tick after the hire). Hiring is free, so
 * without this a hire, a pass and a firing inside one tick would cost nothing.
 */
export function startedWork(a: { hiredAt: Date; paidUntil: Date }): boolean {
  return a.paidUntil.getTime() > a.hiredAt.getTime();
}

export async function regionsHeld(tx: Tx | Db, m: MatchRow, playerId: string): Promise<number> {
  const [r] = await tx.select({ n: sql<number>`count(*)::int` }).from(matchRegions).where(and(eq(matchRegions.matchId, m.id), eq(matchRegions.ownerPlayerId, playerId), isNull(matchRegions.frozenAt)));
  return r?.n ?? 0;
}

/** One billing slice of a wage, in match milliseconds. */
export const billSliceMs = (m: MatchRow) => (balance.advisors.billMinutes / 60) * hourMs(m);

/**
 * Wages, every tick: each advisor is paid ahead in billMinutes slices, as many as it takes to carry paidUntil past
 * now, so each charge is a few minutes' worth and never a whole hour (the stores of a big empire, capped region by
 * region, hold less than one hour's wage). Short stores pay the whole slices they can. One left unpaid stops working
 * (no passes) and its player is told once; the idle time is not billed, so it goes back to work as soon as the next
 * slice is covered. It never leaves on its own.
 */
export async function chargeAdvisors(tx: Tx, m: MatchRow, now: Date): Promise<void> {
  const rows = await tx.select().from(advisors).where(and(eq(advisors.matchId, m.id), isNull(advisors.firedAt), lte(advisors.paidUntil, now)));
  const slice = billSliceMs(m);
  for (const a of rows) {
    const [p] = await tx.select().from(players).where(eq(players.id, a.playerId)).limit(1);
    if (!p || p.eliminatedAt) {
      await tx.delete(advisors).where(eq(advisors.id, a.id));
      continue;
    }
    const wage = await wageFor(tx, m, p.id);
    const sliceValue = wageValue(wage) * (slice / hourMs(m));
    const from = a.unpaidSince ? now : a.paidUntil;
    // At most two days of arrears in one go, so a long pause never drains an empire in a single tick.
    const owed = Math.min(Math.floor((now.getTime() - from.getTime()) / slice) + 1, Math.ceil((48 * hourMs(m)) / slice));
    let slices = owed;
    if (sliceValue > 0) {
      const taken = (await drawValue(tx, m, p, owed * sliceValue, true, sliceValue)) ?? {};
      slices = Math.min(owed, Math.round(wageValue(taken) / sliceValue));
    }
    const paidUntil = new Date(from.getTime() + slices * slice);
    if (paidUntil.getTime() !== a.paidUntil.getTime()) await tx.update(advisors).set({ paidUntil }).where(eq(advisors.id, a.id));
    const paid = slices === owed;
    if (!paid) {
      if (!a.unpaidSince) {
        await tx.update(advisors).set({ unpaidSince: now }).where(eq(advisors.id, a.id));
        const line = Object.entries(wage)
          .map(([k, v]) => `${v} ${k}`)
          .join(", ");
        await notify(tx, m.id, p.id, "system", `Your ${ADVISOR_TITLES[a.kind]} is unpaid and has stopped working: the wage is ${line} an hour, payable in any mix of food, wood and stone worth ${Math.round(wageValue(wage)).toLocaleString("en-US")} an hour and charged every ${balance.advisors.billMinutes} game minutes, and your stores together cannot cover the next charge`, { advisor: a.kind, unpaid: true });
      }
    } else if (a.unpaidSince) {
      await tx.update(advisors).set({ unpaidSince: null }).where(eq(advisors.id, a.id));
      await notify(tx, m.id, p.id, "system", `Your ${ADVISOR_TITLES[a.kind]} has been paid and is back at work`, { advisor: a.kind, unpaid: false });
    }
  }
}

/** Players in a match whose people the game moves on its own: every AI tribe, and humans whose paid Economic advisor is set to overflow. */
export async function overflowPlayerIds(tx: Tx, m: MatchRow): Promise<string[]> {
  const ai = await tx.select({ id: players.id }).from(players).where(and(eq(players.matchId, m.id), eq(players.isAi, true), isNull(players.eliminatedAt)));
  const adv = await tx
    .select({ playerId: advisors.playerId })
    .from(advisors)
    .where(and(eq(advisors.matchId, m.id), eq(advisors.kind, "economic"), isNull(advisors.firedAt), isNull(advisors.unpaidSince), sql`${advisors.settings}->>'population' = 'overflow'`));
  return [...new Set([...ai.map((p) => p.id), ...adv.map((a) => a.playerId)])];
}

/** Advisor passes: every paid advisor whose turn has come, in the AI process (each command commits on its own). */
export async function runAdvisors(db: Db, publisher: Publisher, log: pino.Logger): Promise<number> {
  const running = await db.select().from(matches).where(and(eq(matches.status, "running"), isNull(matches.pausedAt)));
  let passes = 0;
  for (const m of running) {
    enterMap(scopeOf(m));
    const now = matchNow(m);
    const rows = await db.select().from(advisors).where(and(eq(advisors.matchId, m.id), isNull(advisors.firedAt), isNull(advisors.unpaidSince)));
    for (const a of rows) {
      if (!startedWork(a)) continue;
      const due = new Date(now.getTime() - (balance.advisors[a.kind].passMinutes * 60_000) / m.speed);
      if (a.lastPassAt && a.lastPassAt > due) continue;
      try {
        const [p] = await db.select().from(players).where(eq(players.id, a.playerId)).limit(1);
        if (!p || p.eliminatedAt) continue;
        await runPass(db, m, p, a, now, publisher);
        passes += 1;
      } catch (err) {
        log.warn({ err, advisorId: a.id }, "advisor pass failed");
      }
    }
  }
  return passes;
}

/** A pass of whichever advisor this is. */
export async function runPass(db: Db, m: MatchRow, p: PlayerRow, a: AdvisorRow, now: Date, publisher: Publisher): Promise<AdvisorReport> {
  if (a.kind === "military") {
    const { militaryPass } = await import("./militaryAdvisor.js");
    return militaryPass(db, m, p, a, now, publisher);
  }
  if (a.kind === "thaw") {
    const { thawPass } = await import("./thawAdvisor.js");
    return thawPass(db, m, p, a, now, publisher);
  }
  if (a.kind === "chancellor") {
    const { chancellorPass } = await import("./chancellor.js");
    return chancellorPass(db, m, p, a, now, publisher);
  }
  return economicPass(db, m, p, a, now, publisher);
}

/** One pass of the Economic advisor: buildings up to the minimums, then people, then the report. */
/** A line of an advisor's history, gathered through a pass and written in one go at its end. */
export interface AdvisorEvent {
  action: string;
  regionId: string | null;
  text: string;
}

export async function writeAdvisorEvents(db: Db, m: MatchRow, p: PlayerRow, kind: AdvisorKind, at: Date, events: AdvisorEvent[]): Promise<void> {
  if (!events.length) return;
  await db.insert(advisorEvents).values(events.map((e) => ({ matchId: m.id, playerId: p.id, kind, at, action: e.action, regionId: e.regionId, text: e.text })));
}

export async function economicPass(db: Db, m: MatchRow, p: PlayerRow, a: AdvisorRow, now: Date, publisher: Publisher): Promise<AdvisorReport> {
  const c = balance.advisors.economic;
  const settings = parseSettings(a.settings);
  const events: AdvisorEvent[] = [];
  const nameOf = (id: string) => regionById(id)?.name ?? id;
  const costText = (cost: Record<string, number | undefined>) => Object.entries(cost).filter(([, v]) => (v ?? 0) > 0).map(([k, v]) => `${Math.round(v!).toLocaleString("en-US")} ${k}`).join(", ");
  const techRows = await db.select({ id: playerTechs.techId }).from(playerTechs).where(eq(playerTechs.playerId, p.id));
  const techs = new Set(techRows.map((t) => t.id));
  const ctx: CommandContext = { db, m, p, techs };
  const owned = await db
    .select()
    .from(matchRegions)
    .where(and(eq(matchRegions.matchId, m.id), eq(matchRegions.ownerPlayerId, p.id), isNull(matchRegions.frozenAt), isNull(matchRegions.evacuatedAt)));
  const loadPending = () =>
    db
      .select({ regionId: jobs.regionId, kind: jobs.kind, refId: jobs.refId, waitingFor: jobs.waitingFor, startsAt: jobs.startsAt })
      .from(jobs)
      .where(and(eq(jobs.matchId, m.id), eq(jobs.playerId, p.id), isNull(jobs.completedAt), isNull(jobs.cancelledAt)));
  let pending = await loadPending();
  const skip = new Set(settings.skipRegions);
  const skipped: Record<string, number> = {};
  const bump = (k: string) => (skipped[k] = (skipped[k] ?? 0) + 1);
  let queued = 0;
  // Goods still owed to builds and training waiting on convoys that nobody has set aside yet: the advisor never promises
  // the same stock twice. What is set aside or on the road has left the stores already, so counting it here too made a few
  // big waiting builds look like the whole empire's stock and stopped every build that needed a convoy.
  let promised = await unsecuredOwed(db, m, p.id, pending);
  const matchDay = matchDayAt(m, now);
  const avail = new Map(availableBuildings(p.age, techs).map((b) => [b.id, b]));

  // Buildings: the capital first, then the most populous regions; within a region the AI's order, with its nudges.
  const projected = owned.map((row) => ({ row, ...projectRegion(row, now, m.speed, undefined, resourceMultOf(m)) }));
  const pop = (x: (typeof projected)[number]) => x.economy.popWorkers + x.economy.popSoldiers + x.economy.popOccupiers;
  projected.sort((x, y) => Number(y.row.isCapital) - Number(x.row.isCapital) || pop(y) - pop(x));
  // What the empire gathers and holds: a build short of a resource nothing produces and nobody holds would wait forever.
  const empireGross: Record<string, number> = {};
  const empireStock: Record<string, number> = {};
  for (const x of projected) {
    for (const k of ["food", "wood", "stone"] as const) {
      empireGross[k] = (empireGross[k] ?? 0) + Math.max(0, x.rates.gross[k] ?? 0);
      empireStock[k] = (empireStock[k] ?? 0) + (x.economy[k] ?? 0);
    }
    // Ores and horses too: a build owing iron must find it unpromised somewhere.
    for (const [k, v] of Object.entries(stockOf(x.row))) if (k !== "food" && k !== "wood" && k !== "stone") empireStock[k] = (empireStock[k] ?? 0) + (v ?? 0);
  }
  // Loyalty first: regions at risk of rebelling get their Temple and Cathedrals at the front of the queue, the next free
  // convoys, and settlers as occupiers, before anything else is queued anywhere.
  const guard = await guardLoyalty(ctx, projected, settings, skip, now, events, bump);
  if (guard.changed) {
    pending = await loadPending();
    promised = await unsecuredOwed(db, m, p.id, pending);
  }
  // Scarce ores and horses: what the empire makes an hour, and the reserve kept back for research and training.
  const reserve: Record<string, number> = {};
  for (const x of projected) for (const [k, v] of Object.entries(x.rates.special)) reserve[k] = (reserve[k] ?? 0) + Math.max(0, v) * c.scarceReserveHours;
  // The player's own iron reserve, when it is more than her automatic one.
  const ironSet = settings.ironReserve > (reserve.iron ?? 0);
  if (ironSet) reserve.iron = settings.ironReserve;
  // A building that works an ore or herd the region lacks gains it nothing (a Forge works iron only where there is iron).
  const worksNothingHere = (def: { effect: { extract?: Record<string, number | undefined> } }, resources: readonly string[]) => {
    const ex = Object.keys(def.effect.extract ?? {});
    return ex.length > 0 && !ex.some((k) => resources.includes(k));
  };
  // A scarce resource this build would spend below the reserve. No exemption for a build that produces it: a Forge level
  // in an iron region costs far more iron than it returns in days, and Mines cost none.
  const scarceFor = (cost: Record<string, number | undefined>) =>
    Object.entries(cost).find(([k, v]) => k !== "food" && k !== "wood" && k !== "stone" && (v ?? 0) > 0 && (empireStock[k] ?? 0) - (promised[k] ?? 0) - (v ?? 0) < (reserve[k] ?? 0))?.[0];
  // At-risk regions are looked after first in the sweeps below too.
  projected.sort((x, y) => Number(guard.atRisk.has(y.row.regionId)) - Number(guard.atRisk.has(x.row.regionId)));
  // The lowest levels first, across the whole empire: every building the minimums ask for, in every region, goes to level 1
  // before any goes to level 2 anywhere, and so on. Within a level, regions at risk come first, then the capital, then the
  // most populous, each in the AI's order; builds a region can pay for itself go before those that need convoys.
  // A build that waits for goods or for a slot in its region's queue holds every higher level back, so the goods are saved
  // for it. One that cannot go up at all (ore held in reserve, nothing producing what it needs, more than the empire's
  // stores can ever hold) holds back nothing. Without other regions' goods each region keeps to its own lowest level.
  const pendingBuilds = (regionId: string) => pending.filter((j) => j.regionId === regionId && (j.kind === "build" || j.kind === "train"));
  const queuedLevels = (regionId: string, id: string) => pending.filter((j) => j.regionId === regionId && j.kind === "build" && j.refId === id).length;
  type Site = { row: MatchRegionRow; region: NonNullable<ReturnType<typeof regionById>>; slots: number; local: Record<string, number>; room: Record<string, number>; wanted: Array<{ id: string; def: NonNullable<ReturnType<typeof avail.get>>; target: number; have: number; stuck: boolean }> };
  const sites: Site[] = [];
  for (const { row, economy } of projected) {
    if (skip.has(row.regionId)) continue;
    const region = regionById(row.regionId);
    if (!region) continue;
    const site: Site = { row, region, slots: balance.queue.slotsPerRegion - pendingBuilds(row.regionId).length, local: stockOf(row), room: { ...economy.storage }, wanted: [] };
    // Once each: the order puts Huts or a Storehouse first when crowded or full without dropping its usual place, and a
    // building listed twice went up two levels a round, past its minimum.
    for (const id of new Set(buildOrderFor(row, economy, false))) {
      const target = Math.min(settings.minLevels[id] ?? 0, buildingById.has(id) ? reachableLevel(buildingById.get(id)!, techs) : 0);
      if (target <= 0) continue;
      const def = avail.get(id);
      if (!def) {
        bump("notYetAvailable");
        continue;
      }
      if (buildingBlockedBy(def, region, row.buildings, row.isCapital)) {
        bump("blocked");
        continue;
      }
      if (worksNothingHere(def, region.resources)) {
        bump("worksNothing");
        continue;
      }
      site.wanted.push({ id, def, target, have: (row.buildings[id] ?? 0) + queuedLevels(row.regionId, id), stuck: false });
    }
    sites.push(site);
  }
  // Everything the empire's stores have room for, those of regions she leaves alone too: their goods are drawn on as well.
  const empireRoom: Record<string, number> = {};
  for (const x of projected) for (const k of ["food", "wood", "stone"] as const) empireRoom[k] = (empireRoom[k] ?? 0) + (x.economy.storage[k] ?? 0);
  // Where the sweep stopped: the level being filled, what waits at it, and one of them to name.
  let holding: { level: number; count: number; regionId: string; name: string; why: string } | null = null;
  for (const group of settings.useOtherRegions ? [sites] : sites.map((x) => [x])) {
    while (true) {
      const open = group.flatMap((site) => site.wanted.filter((w) => !w.stuck && w.have < w.target).map((w) => ({ site, w })));
      if (!open.length) break;
      const floor = Math.min(...open.map((x) => x.w.have));
      const round = open.filter((x) => x.w.have === floor);
      const waits: Array<{ x: (typeof round)[number]; why: "queueFull" | "promised" | "unaffordable" }> = [];
      const byConvoy: typeof round = [];
      for (const x of round) {
        const { site, w } = x;
        const costNow = buildingCost(w.def, floor + 1, matchDay, site.region.neighbors.length);
        const scarce = scarceFor(costNow);
        if (scarce) {
          bump(`save_${scarce}`);
          w.stuck = true;
          continue;
        }
        const room = settings.useOtherRegions ? empireRoom : site.room;
        if ((["food", "wood", "stone"] as const).some((k) => (costNow[k] ?? 0) > (room[k] ?? 0))) {
          bump("tooBig");
          w.stuck = true;
          continue;
        }
        if (site.slots <= 0) {
          waits.push({ x, why: "queueFull" });
          continue;
        }
        if (!canAfford(site.local, costNow)) {
          byConvoy.push(x);
          continue;
        }
        try {
          await queueBuild(ctx, site.row.regionId, w.id, { allowWait: false });
        } catch (err) {
          const msg = (err as Error).message ?? "";
          // The stores or the queue moved under her: the convoys may still bring it, or a slot free up by the next pass.
          if (/not enough/.test(msg)) byConvoy.push(x);
          else if (/queue is full/.test(msg)) waits.push({ x, why: "queueFull" });
          else {
            bump("blocked");
            w.stuck = true;
          }
          continue;
        }
        events.push({ action: "build", regionId: site.row.regionId, text: `Queued ${w.def.name} level ${floor + 1} at ${nameOf(site.row.regionId)}, paid from its own stores (${costText(costNow)}).` });
        for (const [k, v] of Object.entries(costNow)) {
          site.local[k] = (site.local[k] ?? 0) - v;
          empireStock[k] = (empireStock[k] ?? 0) - v;
        }
        w.have += 1;
        site.slots -= 1;
        queued += 1;
      }
      let drew = false;
      for (const x of byConvoy) {
        const { site, w } = x;
        if (!settings.useOtherRegions) {
          waits.push({ x, why: "unaffordable" });
          continue;
        }
        if (site.slots <= 0) {
          waits.push({ x, why: "queueFull" });
          continue;
        }
        const costNow = buildingCost(w.def, floor + 1, matchDay, site.region.neighbors.length);
        const scarce = scarceFor(costNow);
        if (scarce) {
          bump(`save_${scarce}`);
          w.stuck = true;
          continue;
        }
        const short: Record<string, number> = {};
        for (const [k, v] of Object.entries(costNow)) if ((v ?? 0) > Math.max(0, site.local[k] ?? 0)) short[k] = (v ?? 0) - Math.max(0, site.local[k] ?? 0);
        // A build short of a resource nothing produces and nobody holds would wait forever.
        const starved = (["food", "wood", "stone"] as const).find((k) => (short[k] ?? 0) > 0 && (empireGross[k] ?? 0) < 1 && (empireStock[k] ?? 0) < 2 * (short[k] ?? 0));
        if (starved) {
          bump(`no_${starved}`);
          w.stuck = true;
          continue;
        }
        // Never promise the same stock twice: what is owed must be in the empire's stores beyond what is already promised.
        if (Object.entries(short).some(([k, v]) => (empireStock[k] ?? 0) - (promised[k] ?? 0) < v)) {
          waits.push({ x, why: "promised" });
          continue;
        }
        try {
          await queueBuild(ctx, site.row.regionId, w.id, { allowWait: true });
        } catch (err) {
          const msg = (err as Error).message ?? "";
          if (/not enough/.test(msg)) waits.push({ x, why: "promised" });
          else if (/queue is full/.test(msg)) waits.push({ x, why: "queueFull" });
          else {
            bump("blocked");
            w.stuck = true;
          }
          continue;
        }
        events.push({ action: "build", regionId: site.row.regionId, text: `Queued ${w.def.name} level ${floor + 1} at ${nameOf(site.row.regionId)}; ${costText(short) || "the balance"} to come by caravan.` });
        // Paid here or set aside elsewhere, the whole price has left the empire's stores.
        for (const [k, v] of Object.entries(costNow)) {
          site.local[k] = Math.max(0, (site.local[k] ?? 0) - (v ?? 0));
          empireStock[k] = (empireStock[k] ?? 0) - (v ?? 0);
        }
        w.have += 1;
        site.slots -= 1;
        queued += 1;
        drew = true;
      }
      if (waits.length) {
        for (const { why } of waits) bump(why);
        // Higher levels kept for later: every other build still open in the group.
        const higher = group.reduce((n, site) => n + site.wanted.filter((w) => !w.stuck && w.have < w.target && w.have > floor).length, 0);
        if (higher) skipped.lowerFirst = (skipped.lowerFirst ?? 0) + higher;
        const first = waits.find((x) => x.why === "promised") ?? waits[0]!;
        if (settings.useOtherRegions && higher) holding = { level: floor + 1, count: waits.length, regionId: first.x.site.row.regionId, name: first.x.w.def.name, why: first.why === "queueFull" ? "its build queue is full" : "saving up the goods" };
        break;
      }
      // Convoys drew on other regions' stores: read what each still holds before the next level is paid from them.
      if (drew) {
        const fresh = new Map((await db.select().from(matchRegions).where(and(eq(matchRegions.matchId, m.id), eq(matchRegions.ownerPlayerId, p.id)))).map((r) => [r.regionId, r]));
        for (const site of group) site.local = fresh.has(site.row.regionId) ? stockOf(fresh.get(site.row.regionId)!) : {};
      }
    }
  }

  // Workers: each region's shares from what it and the empire need.
  let rebalanced = 0;
  if (settings.workers) rebalanced = await rebalanceWorkers(db, m, projected, pending, skip, now, (regionId, text) => events.push({ action: "workers", regionId, text }));

  // People.
  let moved = 0;
  if (settings.population === "balanced") moved = await balancePeople(ctx, projected.map((x) => ({ row: x.row, economy: x.economy })), skip, (regionId, text) => events.push({ action: "move", regionId, text }));
  await writeAdvisorEvents(db, m, p, "economic", now, events);

  const suggestions = await suggestionsFor(db, m, p, projected.map((x) => ({ row: x.row, economy: x.economy })), pending, settings, now);
  for (const k of ["food", "wood", "stone"] as const) {
    const n = skipped[`no_${k}`];
    if (n) suggestions.unshift({ regionId: p.capitalRegionId ?? projected[0]?.row.regionId ?? "", text: `${n} build${n === 1 ? "" : "s"} held back for want of ${k}: nothing in the empire gathers it and the stores are bare. Put workers on ${k}${settings.workers ? "" : ", or let the advisor set shares"}.` });
  }
  if (holding) suggestions.unshift({ regionId: holding.regionId, text: `Lowest levels first: ${holding.count} build${holding.count === 1 ? "" : "s"} to level ${holding.level} still to queue before anything goes higher, first ${holding.name} at ${nameOf(holding.regionId)} (${holding.why}).` });
  for (const k of ["copper", "tin", "iron", "horses"]) {
    const n = skipped[`save_${k}`];
    if (n) suggestions.unshift({ regionId: p.capitalRegionId ?? projected[0]?.row.regionId ?? "", text: `${n} build${n === 1 ? "" : "s"} held back to keep ${k} for research and training: the empire holds ${Math.round(Math.max(0, (empireStock[k] ?? 0) - (promised[k] ?? 0))).toLocaleString("en-US")} unpromised, and keeps ${Math.round(reserve[k] ?? 0).toLocaleString("en-US")} (${k === "iron" && ironSet ? "the reserve you set" : `${c.scarceReserveHours} hours of its output`}) in reserve. More mines in ${k} regions raise both.` });
  }
  const report: AdvisorReport = { at: now.toISOString(), queued: queued + guard.queued, moved, rebalanced, trained: guard.trained, fortified: 0, exposed: [], evacuated: 0, settled: guard.settlersSent, clock: [], researched: 0, listed: 0, bought: 0, skipped, suggestions };
  await db.update(advisors).set({ lastPassAt: now, lastReport: report }).where(eq(advisors.id, a.id));
  await publisher.toPlayer(m.id, p.id, "advisor.report", { kind: a.kind, queued, moved });
  return report;
}

/**
 * Worker shares, region by region. Every split on a 10% grid is scored by what it would gather an hour, each resource
 * weighted by how badly it is wanted: full stores are worth nothing more, and a resource the empire's waiting builds owe
 * is worth more the longer the empire would take to gather it. Food is a floor, not a choice: a split that starves the
 * region (net food below zero with under half a day in store) is out. The best split replaces the current one when it
 * differs by a tenth or more in any share, so settings do not twitch every pass.
 */
const LOYALTY_BUILDINGS = ["temple", "cathedral"] as const;

/**
 * Guard loyalty, the first thing in the Economic advisor's pass. A region is at risk when its loyalty is low or the
 * loyalty it is heading to is (balance.advisors.economic.atRiskLoyalty / atRiskTarget). For each, lowest first:
 *  1. its Temple, then the next Cathedral, is queued if missing, making room by cancelling the last build not yet
 *     started, and moved to the front of the queue;
 *  2. the materials routes bound there take the next free convoy, a few past the empire's cap;
 *  3. a conquered region short of occupiers is sent idle settlers from the nearest regions (settlers arriving in a
 *     conquered region join its occupiers), or, with trainOccupiers on, has them trained nearby.
 * Off, it only clears the route priority it set before.
 */
async function guardLoyalty(
  ctx: CommandContext,
  projected: Array<{ row: MatchRegionRow; economy: RegionEconomy; effects: { loyalty: number } }>,
  settings: AdvisorSettings,
  skip: Set<string>,
  now: Date,
  events: AdvisorEvent[],
  bump: (k: string) => void,
): Promise<{ atRisk: Set<string>; changed: boolean; queued: number; trained: number; settlersSent: number }> {
  const { db, m, p, techs } = ctx;
  const c = balance.advisors.economic;
  const out = { atRisk: new Set<string>(), changed: false, queued: 0, trained: 0, settlersSent: 0 };
  const name = (id: string) => regionById(id)?.name ?? id;
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  // Priority is recomputed every pass: clear what was set last time.
  await db.update(tradeRoutes).set({ priority: false }).where(and(eq(tradeRoutes.matchId, m.id), eq(tradeRoutes.playerId, p.id), eq(tradeRoutes.priority, true)));
  if (!settings.guardLoyalty) return out;

  const popOf = (e: RegionEconomy) => e.popWorkers + e.popSoldiers + e.popOccupiers;
  const risks = projected
    .filter((x) => !x.row.isCapital && !skip.has(x.row.regionId))
    .map((x) => ({ x, outlook: loyaltyOutlook(x.row.regionId, p.capitalRegionId, x.effects.loyalty, popOf(x.economy), x.economy.popOccupiers, x.row.loyalty, x.row.conquered) }))
    // Heading too low, or already low and still falling. A low region on its way back up is left to recover.
    .filter(({ x, outlook }) => outlook.target < c.atRiskTarget || (x.row.loyalty < c.atRiskLoyalty && outlook.target < x.row.loyalty))
    .sort((a, b) => a.x.row.loyalty - b.x.row.loyalty);
  for (const r of risks) out.atRisk.add(r.x.row.regionId);
  if (!risks.length) return out;

  const avail = new Map(availableBuildings(p.age, techs).map((b) => [b.id, b]));
  const enRoute = new Map<string, number>();
  // Settlers ordered to stay settlers will not add to the occupiers when they get there.
  for (const a of await db.select({ targetRegionId: armies.targetRegionId, units: armies.units }).from(armies).where(and(eq(armies.matchId, m.id), eq(armies.playerId, p.id), eq(armies.status, "outbound"), eq(armies.mission, "move"), eq(armies.settlersStay, false)))) {
    const n = a.units.settler ?? 0;
    if (n > 0) enRoute.set(a.targetRegionId, (enRoute.get(a.targetRegionId) ?? 0) + n);
  }
  // Idle settlers, by region, among the regions not themselves at risk. Those the player keeps in a conquered region are not idle.
  const idle = new Map<string, number>();
  for (const x of projected) if (!out.atRisk.has(x.row.regionId) && !skip.has(x.row.regionId) && spareSettlers(x.row) > 0) idle.set(x.row.regionId, spareSettlers(x.row));
  let trainsLeft = c.settlerTrainsPerPass;

  for (const { x, outlook } of risks) {
    const regionId = x.row.regionId;
    const region = regionById(regionId);
    if (!region) continue;
    const why = `loyalty ${pct(x.row.loyalty)}, heading to ${pct(outlook.target)}`;

    // 1. The Temple, then the next Cathedral, first in the queue.
    for (const id of LOYALTY_BUILDINGS) {
      const def = avail.get(id);
      if (!def || buildingBlockedBy(def, region, x.row.buildings, x.row.isCapital)) continue;
      const built = x.row.buildings[id] ?? 0;
      if (built >= def.maxLevel) continue;
      if (id === "temple" && built >= 1) continue;
      let queue = await pendingRegionJobs(db, m.id, regionId);
      const already = queue.find((j) => j.kind === "build" && j.refId === id);
      if (already) {
        const moved = await db.transaction((tx) => promoteJob(tx, m, regionId, already.id, now));
        if (moved) {
          out.changed = true;
          events.push({ action: "loyalty", regionId, text: `Moved ${def.name} to the front of the queue at ${name(regionId)}: ${why}.` });
        }
        break; // one loyalty building at a time
      }
      if (queue.length >= balance.queue.slotsPerRegion) {
        // Make room: the last build here not yet under way, a waiting one first.
        const open = queue.filter((j) => j.kind === "build" && !LOYALTY_BUILDINGS.includes(j.refId as (typeof LOYALTY_BUILDINGS)[number]) && (j.waitingFor || j.startsAt.getTime() > now.getTime()));
        const victim = [...open.filter((j) => j.waitingFor), ...open.filter((j) => !j.waitingFor)].pop();
        if (!victim) {
          bump("loyaltyNoSlot");
          break;
        }
        try {
          await db.transaction((tx) => cancelPendingJob(tx, m, p, victim.id));
        } catch (err) {
          // No room anywhere for the refund: leave the queue as it is and look again next pass.
          if ((err as { statusCode?: number }).statusCode !== 409) throw err;
          bump("loyaltyNoSlot");
          break;
        }
        out.changed = true;
        events.push({ action: "loyalty", regionId, text: `Cancelled ${buildingById.get(victim.refId ?? "")?.name ?? victim.refId} level ${victim.level ?? 1} at ${name(regionId)} to make room for the ${def.name}: ${why}.` });
        queue = await pendingRegionJobs(db, m.id, regionId);
      }
      try {
        const j = await queueBuild(ctx, regionId, id, { allowWait: settings.useOtherRegions });
        await db.transaction((tx) => promoteJob(tx, m, regionId, j.id, now));
        out.changed = true;
        out.queued += 1;
        events.push({ action: "loyalty", regionId, text: `Queued ${def.name}${def.maxLevel > 1 ? ` level ${built + 1}` : ""} at the front of the queue at ${name(regionId)}: ${why}.` });
      } catch (err) {
        const msg = (err as Error).message ?? "";
        bump(/not enough/.test(msg) ? "unaffordable" : /queue is full/.test(msg) ? "queueFull" : "blocked");
      }
      break; // one loyalty building at a time
    }

    // 2. Its materials take the next free convoy.
    const waitingLoyalty = (await pendingRegionJobs(db, m.id, regionId)).some((j) => j.waitingFor && LOYALTY_BUILDINGS.includes(j.refId as (typeof LOYALTY_BUILDINGS)[number]));
    if (waitingLoyalty) {
      await db
        .update(tradeRoutes)
        .set({ priority: true, nextAt: sql`least(${tradeRoutes.nextAt}, ${now.toISOString()}::timestamptz)` })
        .where(and(eq(tradeRoutes.matchId, m.id), eq(tradeRoutes.playerId, p.id), sql`${tradeRoutes.forJobId} is not null`, sql`coalesce(${tradeRoutes.relayTo}, ${tradeRoutes.toRegionId}) = ${regionId}`));
    }

    // 3. Occupiers: settlers arriving in a conquered region join them.
    if (!x.row.conquered) continue;
    const need = (popOf(x.economy) / 100) * balance.conquest.occupiersPerHundred;
    let deficit = Math.ceil(need - x.economy.popOccupiers - (enRoute.get(regionId) ?? 0));
    if (deficit < 1) continue;
    const sources = [...idle.entries()].filter(([, n]) => n > 0).sort((a, b) => distanceKm(a[0], regionId) - distanceKm(b[0], regionId));
    for (const [src, have] of sources) {
      if (deficit < 1) break;
      const n = Math.min(have, deficit);
      try {
        await sendArmy(ctx, src, { mission: "move", targetRegionId: regionId, units: { settler: n }, people: 0, cargo: {} });
        idle.set(src, have - n);
        enRoute.set(regionId, (enRoute.get(regionId) ?? 0) + n);
        deficit -= n;
        out.settlersSent += n;
        events.push({ action: "loyalty", regionId, text: `Sent ${n} settler${n === 1 ? "" : "s"} from ${name(src)} to ${name(regionId)} to join the occupiers: ${why}.` });
      } catch {
        // No way there from this region (the sea, or it changed under us): try the next.
      }
    }
    if (deficit < 1 || !settings.trainOccupiers || trainsLeft <= 0) continue;
    // None idle near enough: train them in the nearest region with people to spare, not itself at risk.
    const trainers = projected
      .filter((y) => y.row.regionId !== regionId && !out.atRisk.has(y.row.regionId) && !skip.has(y.row.regionId) && y.economy.popWorkers >= deficit + 20 && !!findRoute(y.row.regionId, regionId, false))
      .sort((a, b) => distanceKm(a.row.regionId, regionId) - distanceKm(b.row.regionId, regionId));
    for (const y of trainers) {
      const queue = await pendingRegionJobs(db, m.id, y.row.regionId);
      if (queue.some((j) => j.kind === "train" && j.refId === "settler") || queue.length >= balance.queue.slotsPerRegion) continue;
      const n = Math.min(deficit, c.settlersPerTraining);
      try {
        await queueTrain(ctx, y.row.regionId, "settler", n, { allowWait: settings.useOtherRegions });
        trainsLeft -= 1;
        out.trained += n;
        out.changed = true;
        events.push({ action: "loyalty", regionId, text: `Training ${n} settler${n === 1 ? "" : "s"} at ${name(y.row.regionId)} to occupy ${name(regionId)}: ${why}.` });
        break;
      } catch {
        // Cannot train there now (cost, queue): try the next nearest.
      }
    }
  }
  return out;
}

export async function rebalanceWorkers(db: Db, m: MatchRow, regions: Array<{ row: MatchRegionRow; economy: RegionEconomy }>, pending: Array<{ regionId: string | null; kind: string; waitingFor: unknown }>, skip: Set<string>, now: Date, log?: (regionId: string, text: string) => void): Promise<number> {
  const live = regions.filter((x) => !skip.has(x.row.regionId) && x.economy.popWorkers >= 1);
  if (!live.length) return 0;
  // The empire's gathering per hour as it stands, and what its waiting builds still owe.
  const gross = { food: 0, wood: 0, stone: 0 };
  const owed = { food: 0, wood: 0, stone: 0 };
  const traitsOfRegion = new Map(live.map((x) => [x.row.regionId, traitsOf(x.row.regionId)]));
  for (const x of live) {
    const r = computeRates(traitsOfRegion.get(x.row.regionId)!, x.economy);
    gross.food += r.gross.food;
    gross.wood += r.gross.wood;
    gross.stone += r.gross.stone;
  }
  for (const j of pending) {
    if (j.kind !== "build" || !j.waitingFor) continue;
    for (const [k, v] of Object.entries(j.waitingFor as Record<string, number>)) if (k in owed) owed[k as keyof typeof owed] += v;
  }
  // Worth of one more unit an hour: 1 for a resource nobody is short of, up to 3 when the empire owes a day of it.
  const need = { food: 1, wood: 1 + Math.min(2, owed.wood / Math.max(1, gross.wood * 12)), stone: 1 + Math.min(2, owed.stone / Math.max(1, gross.stone * 12)) };
  const grid: Array<{ food: number; wood: number; stone: number }> = [];
  for (let f = 1; f <= 8; f++) for (let w = 0; w <= 10 - f; w++) grid.push({ food: f / 10, wood: w / 10, stone: (10 - f - w) / 10 });
  let changed = 0;
  for (const x of live) {
    const traits = traitsOfRegion.get(x.row.regionId)!;
    const e = x.economy;
    const fill = { food: e.food / Math.max(1, e.storage.food), wood: e.wood / Math.max(1, e.storage.wood), stone: e.stone / Math.max(1, e.storage.stone) };
    // A full store is worth nothing more; a low one is worth the most. The empire's need scales that.
    const worth = (k: "food" | "wood" | "stone") => need[k] * Math.max(0, 1 - Math.min(1, fill[k] / 0.95));
    const current = normalizeAssignment(e.assignment);
    let best = current;
    let bestScore = -Infinity;
    let any = false;
    for (const a of grid) {
      const r = computeRates(traits, { ...e, assignment: a });
      const consumption = r.gross.food - r.food;
      const starving = r.food < 0 && e.food < consumption * 12;
      if (starving) continue;
      any = true;
      // Beyond what the region uses each resource is worth its store-weighted value; what it uses (food eaten, and under
      // rules 2 wood and stone too) is worth keeping no matter what.
      const used = { food: consumption, wood: r.gross.wood - r.wood, stone: r.gross.stone - r.stone };
      const part = (k: "food" | "wood" | "stone") => Math.min(r.gross[k], used[k]) * 1.5 + Math.max(0, r.gross[k] - used[k]) * worth(k);
      const score = part("food") + part("wood") + part("stone");
      if (score > bestScore + 1e-9) {
        bestScore = score;
        best = a;
      }
    }
    if (!any) best = { food: 0.8, wood: 0.1, stone: 0.1 };
    const differs = Math.abs(best.food - current.food) >= 0.1 || Math.abs(best.wood - current.wood) >= 0.1 || Math.abs(best.stone - current.stone) >= 0.1;
    if (!differs) continue;
    await db.transaction(async (tx) => {
      const row = await settleAndLockRegion(tx, m.id, x.row.regionId, now, m.speed, resourceMultOf(m));
      if (row.ownerPlayerId !== x.row.ownerPlayerId) return;
      await tx.update(matchRegions).set({ assignment: best }).where(and(eq(matchRegions.matchId, m.id), eq(matchRegions.regionId, x.row.regionId)));
      changed += 1;
      const pct = (v: number) => `${Math.round(v * 100)}%`;
      log?.(x.row.regionId, `Set ${regionById(x.row.regionId)?.name ?? x.row.regionId}'s workers to ${pct(best.food)} food, ${pct(best.wood)} wood, ${pct(best.stone)} stone (was ${pct(current.food)}, ${pct(current.wood)}, ${pct(current.stone)}).`);
    });
  }
  return changed;
}

/**
 * Balanced population: every region toward the same share of its capacity. Regions above the mean by more than the
 * band send a slice of their workers to the emptiest reachable region below the mean, as a column of people on the road.
 */
export async function balancePeople(ctx: CommandContext, regions: Array<{ row: MatchRegionRow; economy: { popWorkers: number; popSoldiers: number; popOccupiers: number; capacity: number } }>, skip: Set<string>, log?: (regionId: string, text: string) => void): Promise<number> {
  const c = balance.advisors.economic;
  const live = regions.filter((x) => !skip.has(x.row.regionId));
  if (live.length < 2) return 0;
  const pop = (x: (typeof live)[number]) => x.economy.popWorkers + x.economy.popSoldiers + x.economy.popOccupiers;
  const fill = (x: (typeof live)[number]) => pop(x) / Math.max(1, x.economy.capacity);
  const totalPop = live.reduce((a, x) => a + pop(x), 0);
  const totalCap = live.reduce((a, x) => a + Math.max(1, x.economy.capacity), 0);
  const mean = totalPop / totalCap;
  const givers = live.filter((x) => fill(x) > mean + c.balanceBand && x.economy.popWorkers > 1).sort((x, y) => fill(y) - fill(x));
  // A conquered region short of occupiers takes no workers: more people there only raise the occupiers it needs. One
  // with a Temple does, since the Temple turns workers into occupiers.
  const shortOfOccupiers = (x: (typeof live)[number]) => x.row.conquered && !(x.row.buildings.temple ?? 0) && x.economy.popOccupiers < (pop(x) / 100) * balance.conquest.occupiersPerHundred;
  const takers = live.filter((x) => fill(x) < mean - c.balanceBand && !shortOfOccupiers(x));
  let moved = 0;
  const promised = new Map<string, number>();
  for (const g of givers) {
    const movers = Math.floor(Math.min(Math.floor(g.economy.popWorkers) - 1, pop(g) * c.balanceSharePerPass, pop(g) - mean * g.economy.capacity));
    if (movers < 1) continue;
    // The emptiest taker with room, nearest among equals.
    const ranked = takers
      .map((t) => ({ t, room: Math.floor(mean * t.economy.capacity - pop(t) - (promised.get(t.row.regionId) ?? 0)) }))
      // People walk: a taker across the sea (an island) is left to ships and settlers.
      .filter((x) => x.room >= 1 && !!findRoute(g.row.regionId, x.t.row.regionId, false))
      .sort((p1, p2) => fill(p1.t) - fill(p2.t) || distance(g.row.regionId, p1.t.row.regionId) - distance(g.row.regionId, p2.t.row.regionId));
    const pick = ranked[0];
    if (!pick) break;
    const n = Math.min(movers, pick.room);
    try {
      await sendArmy(ctx, g.row.regionId, { mission: "move", targetRegionId: pick.t.row.regionId, units: {}, people: n, cargo: {} });
      moved += n;
      log?.(g.row.regionId, `Sent ${n} people from ${regionById(g.row.regionId)?.name ?? g.row.regionId} to ${regionById(pick.t.row.regionId)?.name ?? pick.t.row.regionId} to even out the empire.`);
      promised.set(pick.t.row.regionId, (promised.get(pick.t.row.regionId) ?? 0) + n);
    } catch {
      // No land route, or the region changed under us: try the next giver.
    }
  }
  return moved;
}

function distance(a: string, b: string): number {
  const ra = regionById(a);
  const rb = regionById(b);
  if (!ra || !rb) return 0;
  return Math.hypot(ra.x - rb.x, ra.y - rb.y);
}

/** Cheap, honest advice from what the pass already knows. Each line names a region so the panel can open it. */
export async function suggestionsFor(
  db: Db,
  m: MatchRow,
  p: PlayerRow,
  regions: Array<{ row: MatchRegionRow; economy: { food: number; wood: number; stone: number; storage: { food: number; wood: number; stone: number }; popWorkers: number; popSoldiers: number; popOccupiers: number; capacity: number } }>,
  pending: Array<{ regionId: string | null; kind: string; refId: string | null; waitingFor: unknown; startsAt: Date }>,
  settings: AdvisorSettings,
  now: Date,
): Promise<AdvisorSuggestion[]> {
  const out: AdvisorSuggestion[] = [];
  const routes = await db.select({ fromRegionId: tradeRoutes.fromRegionId, enabled: tradeRoutes.enabled }).from(tradeRoutes).where(and(eq(tradeRoutes.matchId, m.id), eq(tradeRoutes.playerId, p.id)));
  const routeOut = new Set(routes.filter((r) => r.enabled).map((r) => r.fromRegionId));
  const name = (id: string) => regionById(id)?.name ?? id;
  for (const { row, economy } of regions) {
    const full = (["food", "wood", "stone"] as const).filter((k) => economy[k] >= economy.storage[k] * 0.9);
    if (full.length && !routeOut.has(row.regionId) && !row.isCapital) {
      const storeMin = Math.max(settings.minLevels.storehouse ?? 0, settings.minLevels.granary ?? 0);
      out.push({ regionId: row.regionId, text: `${name(row.regionId)} is near its cap for ${full.join(", ")} with no route out: ${storeMin > (row.buildings.storehouse ?? 0) ? "a Storehouse is on its way" : "raise the Storehouse minimum or set up a route"}.` });
    }
    const pop = economy.popWorkers + economy.popSoldiers + economy.popOccupiers;
    if (pop >= economy.capacity * 0.9 && (row.buildings.huts ?? 0) >= (settings.minLevels.huts ?? 0)) {
      out.push({ regionId: row.regionId, text: `${name(row.regionId)} is nearly full (${Math.round(pop)} of ${Math.round(economy.capacity)}): raise the Huts minimum${settings.population === "off" ? ", or let the advisor move people" : ""}.` });
    }
    const region = regionById(row.regionId);
    if (region) {
      const ore = region.resources.filter((r) => r === "copper" || r === "tin" || r === "iron");
      if (ore.length && !(row.buildings.mine ?? 0) && !(settings.minLevels.mine ?? 0)) out.push({ regionId: row.regionId, text: `${name(row.regionId)} has ${ore.join(" and ")} and no Mine: set a Mine minimum to use it.` });
      if (region.resources.includes("horses") && !(row.buildings.stables ?? 0) && !(settings.minLevels.stables ?? 0)) out.push({ regionId: row.regionId, text: `${name(row.regionId)} has horses and no Stables: set a Stables minimum.` });
    }
    const idle = HAULER_IDS.filter((id) => !unitById.get(id)?.naval).reduce((a, id) => a + (row.units[id] ?? 0), 0);
    if (idle > 0 && !routeOut.has(row.regionId)) out.push({ regionId: row.regionId, text: `${idle} hauler${idle === 1 ? "" : "s"} idle in ${name(row.regionId)} with no route; the pool will call them when a route runs short.` });
  }
  for (const j of pending) {
    if (j.kind !== "build" || !j.waitingFor || !j.regionId) continue;
    const hours = ((now.getTime() - j.startsAt.getTime()) / 3600_000) * m.speed;
    if (hours >= 6) {
      const owed = Object.entries(j.waitingFor as Record<string, number>)
        .map(([k, v]) => `${Math.round(v)} ${k}`)
        .join(", ");
      out.push({ regionId: j.regionId, text: `${buildingById.get(j.refId ?? "")?.name ?? j.refId} in ${name(j.regionId)} has waited ${Math.round(hours)} h for ${owed}${settings.useOtherRegions ? "" : ": allow other regions' resources"}.` });
    }
  }
  return out.slice(0, 12);
}

