import { and, eq, inArray, isNull, lte, sql, asc, desc } from "drizzle-orm";
import { enterMap, scopeOf } from "../map/scope.js";
import type pino from "pino";
import { balance, bestHauler, bestKnownHauler, carryCapacity, fitOverflow, overflowWaitHours, distanceKm, findRoute, haulerCarry, haulerCount, HAULER_IDS, nextHopTo, onTrack, paceFor, friendlyWalk, regionById, reliefMoveCap, seaPath, supplyConvoyCap, unitById, unitName } from "@lastthaw/shared";
import type { Db } from "../db/client.js";
import { armies, matchRegions, matches, messages, playerTechs, players, tradeRoutes } from "../db/schema.js";
import type { Publisher } from "../realtime/publish.js";
import { matchNow } from "./clock.js";
import { projectRegion, stockOf, waySetsFor, type MatchRegionRow } from "./regions.js";
import { sendArmy, returnHeld, type CommandContext } from "./commands.js";
import { alliesOf, landableFor, sailsFor } from "./alliances.js";
import type { MatchRow } from "../worker/jobs.js";

export type TradeRouteRow = typeof tradeRoutes.$inferSelect;
type PlayerRow = typeof players.$inferSelect;

const GOODS = ["food", "wood", "stone", "copper", "tin", "iron", "horses"] as const;

/**
 * Trade route dispatcher (worker loop). Every due route loads caravans at its
 * origin and sends them as a transport mission; they unload and walk back.
 */
export async function runTradeRoutes(db: Db, publisher: Publisher, log: pino.Logger): Promise<number> {
  const due = await db
    .select({ route: tradeRoutes, m: matches })
    .from(tradeRoutes)
    .innerJoin(matches, eq(matches.id, tradeRoutes.matchId))
    .where(and(eq(matches.status, "running"), isNull(matches.pausedAt), eq(tradeRoutes.enabled, true), lte(tradeRoutes.nextAt, sql`now() + make_interval(secs => ${matches.clockOffsetSeconds})`)))
    // Routes for regions at risk of rebelling go first, so they take the next free convoy.
    .orderBy(desc(tradeRoutes.priority), asc(tradeRoutes.nextAt))
    .limit(200);
  let sent = 0;
  for (const { route, m } of due) {
    enterMap(scopeOf(m));
    const now = matchNow(m);
    try {
      const [p] = await db.select().from(players).where(eq(players.id, route.playerId)).limit(1);
      if (!p) continue;
      const result = await dispatchRoute(db, m, p, route, now);
      if (result.startsWith("sent")) {
        sent += 1;
        await publisher.toPlayer(m.id, p.id, "army.sent", { routeId: route.id });
      } else if (result === ROUTE_ENDED) await publisher.toPlayer(m.id, p.id, "region.updated", { regionId: route.fromRegionId });
      // A skipped trip (no caravans home, empty stock) retries soon rather than waiting a whole interval.
      const waitHours = result.startsWith("sent") ? route.everyHours : Math.min(route.everyHours, 0.25);
      await db
        .update(tradeRoutes)
        .set({ lastResult: result, lastRunAt: now, nextAt: new Date(now.getTime() + (waitHours * 3600 * 1000) / m.speed) })
        .where(eq(tradeRoutes.id, route.id));
    } catch (err) {
      // A rule refusal (caravans just left, stock just spent) is a normal skipped trip; anything else is logged.
      const refusal = typeof (err as { statusCode?: number }).statusCode === "number" && (err as { statusCode: number }).statusCode < 500;
      if (!refusal) log.warn({ err, routeId: route.id }, "trade route failed");
      await db
        .update(tradeRoutes)
        .set({ lastResult: refusal ? `skipped: ${(err as Error).message}` : `error: ${(err as Error).message}`, lastRunAt: now, nextAt: new Date(now.getTime() + ((refusal ? Math.min(route.everyHours, 0.25) : route.everyHours) * 3600 * 1000) / m.speed) })
        .where(eq(tradeRoutes.id, route.id));
    }
  }
  return sent;
}

/** Load caravans at the origin according to the route and send them. Returns a human-readable result. */
export async function dispatchRoute(db: Db, m: MatchRow, p: PlayerRow, route: TradeRouteRow, now: Date): Promise<string> {
  const [origin] = await db
    .select()
    .from(matchRegions)
    .where(and(eq(matchRegions.matchId, m.id), eq(matchRegions.regionId, route.fromRegionId)))
    .limit(1);
  if (!origin || origin.ownerPlayerId !== p.id) return "origin region is no longer yours";
  if (origin.frozenAt) return "origin region is frozen";
  // Stock-up routes: what is still owed, and only once the colony is actually ours.
  let owed: Record<string, number> | null = null;
  if (route.target) {
    const [dest] = await db
      .select({ owner: matchRegions.ownerPlayerId })
      .from(matchRegions)
      .where(and(eq(matchRegions.matchId, m.id), eq(matchRegions.regionId, route.toRegionId)))
      .limit(1);
    if (dest?.owner !== p.id) {
      const pendingSettle = await db
        .select({ id: armies.id })
        .from(armies)
        .where(and(eq(armies.matchId, m.id), eq(armies.playerId, p.id), eq(armies.targetRegionId, route.toRegionId), eq(armies.mission, "settle"), eq(armies.status, "outbound")))
        .limit(1);
      if (pendingSettle.length === 0) {
        if (route.forJobId) {
          try {
            await db.transaction((tx) => returnHeld(tx, m, route.toRegionId, [route.id], true));
          } catch (err) {
            // No room anywhere: the goods stay set aside on the route, and the next pass tries again.
            if ((err as { statusCode?: number }).statusCode === 409) return "every store is full; the materials stay set aside until there is room";
            throw err;
          }
          return "destination is no longer yours; the materials went back on the shelf";
        }
        await db.delete(tradeRoutes).where(eq(tradeRoutes.id, route.id));
        return "colony was not founded; stock-up canceled";
      }
      return "waiting for the settlers to found the colony";
    }
    owed = {};
    for (const [k, v] of Object.entries(route.target)) {
      const left = Math.floor(v - (route.delivered[k] ?? 0));
      if (left >= 1) owed[k] = left;
    }
    if (Object.keys(owed).length === 0) {
      await db.delete(tradeRoutes).where(eq(tradeRoutes.id, route.id));
      return "stock-up complete";
    }
  }
  if (route.forJobId || route.relayTo) return dispatchSupply(db, m, p, route, origin, owed ?? {}, now);
  // Where this leg goes: the destination by land, or the harbor where ships take over.
  const landable = await landableFor(db, m.id, p.id);
  const next = nextHopTo(route.fromRegionId, route.toRegionId, landable, await sailsFor(db, m.id, p.id));
  if (!next) return "no way there: more than one sea crossing, or the ships would have to land at a harbor that is not yours or an ally's; route to a harbor nearer the far shore instead";
  const hop = next.hop;
  const sea = next.bySea;
  const kind = sea ? shipFor(origin.units, route.fromRegionId, hop) : bestHauler(origin.units, false);
  // An evacuated region makes nothing more: once its stores are out, a route to empty them would only call haulers for nothing.
  if (origin.evacuatedAt && owed && !Object.keys(owed).some((k) => (stockOf(origin)[k] ?? 0) >= 1)) {
    await db.delete(tradeRoutes).where(eq(tradeRoutes.id, route.id));
    return ROUTE_ENDED;
  }
  if (!kind) return sea ? `goods waiting at ${regionNameOf(route.fromRegionId)}: ${await fetchShips(db, m, p, route.fromRegionId, hop, { ships: route.caravans }, now)}` : fetchCaravans(db, m, p, route.fromRegionId, route.caravans, now);
  const home = origin.units[kind] ?? 0;
  const ctx = await contextFor(db, m, p);
  const offTrack = !sea && kind === "train" && (await trainLeavesTrack(db, m, p, route.fromRegionId, hop));
  const perCaravan = haulerCarry(kind, ctx.techs, offTrack);
  const n = Math.min(route.caravans, home);
  const capacity = n * perCaravan;

  const { economy, rates } = projectRegion(origin, now, m.speed);
  const stock = stockOf({ ...origin, food: economy.food, wood: economy.wood, stone: economy.stone, special: economy.special });
  const cargo: Record<string, number> = {};
  if (route.mode === "share") {
    for (const res of ["food", "wood", "stone"] as const) {
      const want = Math.max(0, rates.gross[res] * route.everyHours * route.share);
      const amt = Math.min(want, stock[res] ?? 0);
      if (amt >= 1) cargo[res] = Math.floor(amt);
    }
  } else if (route.forJobId) {
    // A materials route carries what was set aside for it, not what the region happens to hold.
    for (const res of GOODS) {
      const amt = Math.min(owed?.[res] ?? 0, route.held[res] ?? 0);
      if (amt >= 1) cargo[res] = Math.floor(amt);
    }
  } else {
    for (const res of GOODS) {
      const want = owed ? (owed[res] ?? 0) : (route.load[res] ?? 0);
      const amt = Math.min(want, stock[res] ?? 0);
      if (amt >= 1) cargo[res] = Math.floor(amt);
    }
  }
  if (route.stopWhenFull && !owed) {
    const ended = await fitOrEnd(db, m, p, route, cargo, now);
    if (ended) return ended;
  }
  let total = Object.values(cargo).reduce((a, b) => a + b, 0);
  if (total < 1) return route.forJobId ? "nothing set aside to send" : "nothing to send (stock empty)";
  if (total > capacity) {
    const f = capacity / total;
    for (const k of Object.keys(cargo)) cargo[k] = Math.floor(cargo[k]! * f);
    total = Object.values(cargo).reduce((a, b) => a + b, 0);
  }
  const caravans = Math.max(1, Math.min(n, Math.ceil(total / perCaravan)));
  if (carryCapacity({ [kind]: caravans }, ctx.techs, offTrack) < total) return "haulers cannot carry that much";

  // A leg that ends at a harbor hands the goods over there for the next leg; a leg to the destination delivers.
  const relayStops = next.relay ? [{ regionId: route.fromRegionId, routeId: route.id, take: cargo, done: true }, { regionId: hop, routeId: null, take: {} }] : undefined;
  await sendArmy(ctx, route.fromRegionId, { mission: "transport", targetRegionId: hop, units: { [kind]: caravans }, people: 0, cargo, prepaid: !!route.forJobId, ...(relayStops ? { stops: relayStops } : {}) });
  if (route.forJobId) {
    const held = { ...route.held };
    for (const [k, v] of Object.entries(cargo)) held[k] = Math.max(0, (held[k] ?? 0) - v);
    await db.update(tradeRoutes).set({ held }).where(eq(tradeRoutes.id, route.id));
  }
  const desc = Object.entries(cargo)
    .map(([k, v]) => `${v} ${k}`)
    .join(", ");
  if (owed) {
    const delivered = { ...route.delivered };
    for (const [k, v] of Object.entries(cargo)) delivered[k] = (delivered[k] ?? 0) + v;
    const done = Object.entries(route.target!).every(([k, v]) => (delivered[k] ?? 0) >= v - 0.5);
    if (done) {
      await db.delete(tradeRoutes).where(eq(tradeRoutes.id, route.id));
      return `sent ${caravans} ${unitName(kind, caravans).toLowerCase()} with ${desc}; stock-up complete`;
    }
    await db.update(tradeRoutes).set({ delivered }).where(eq(tradeRoutes.id, route.id));
  }
  return `sent ${caravans} ${unitName(kind, caravans).toLowerCase()} with ${desc}`;
}

/** Goods on the road to each of a player's regions that will go into its stores: convoys for builds are already spent. */
async function goodsUnderway(db: Db, m: MatchRow, playerId?: string): Promise<Array<{ playerId: string; to: string; cargo: Record<string, number> }>> {
  const rows = await db
    .select({ playerId: armies.playerId, to: armies.targetRegionId, cargo: armies.cargo, stops: armies.stops })
    .from(armies)
    .where(and(eq(armies.matchId, m.id), eq(armies.mission, "transport"), eq(armies.status, "outbound"), ...(playerId ? [eq(armies.playerId, playerId)] : [])));
  return rows.filter((r) => r.stops.length === 0);
}

/**
 * A route that ends when its destination is full: cuts `cargo` to what fits there, counting what is already on the road,
 * and once the stores hold all they can of everything the route carries, removes the route and tells the player. Only
 * for the player's own regions: an ally's stores are not theirs to read. Returns the result when there is nothing to send.
 */
async function fitOrEnd(db: Db, m: MatchRow, p: PlayerRow, route: TradeRouteRow, cargo: Record<string, number>, now: Date): Promise<string | null> {
  const [dest] = await db.select().from(matchRegions).where(and(eq(matchRegions.matchId, m.id), eq(matchRegions.regionId, route.toRegionId))).limit(1);
  if (!dest || dest.ownerPlayerId !== p.id) return null;
  const kinds = route.mode === "share" ? ["food", "wood", "stone"] : GOODS.filter((k) => (route.load[k] ?? 0) > 0);
  const { economy } = projectRegion(dest, now, m.speed);
  const stock = stockOf({ ...dest, food: economy.food, wood: economy.wood, stone: economy.stone, special: economy.special });
  const capOf = (k: string) => (economy.storage as Record<string, number>)[k] ?? balance.economy.specialStorage;
  if (kinds.length && kinds.every((k) => (stock[k] ?? 0) >= capOf(k) * balance.trade.fullAt)) {
    const to = regionNameOf(route.toRegionId);
    await db.transaction(async (tx) => {
      const gone = await tx.delete(tradeRoutes).where(eq(tradeRoutes.id, route.id)).returning({ id: tradeRoutes.id });
      if (gone.length) await tx.insert(messages).values({ matchId: m.id, playerId: p.id, kind: "trade", subject: `${to} is full: the route from ${regionNameOf(route.fromRegionId)} has done its job and ended`, payload: { regionId: route.toRegionId } });
    });
    return ROUTE_ENDED;
  }
  const coming: Record<string, number> = {};
  for (const a of await goodsUnderway(db, m, p.id)) if (a.to === route.toRegionId) for (const [k, v] of Object.entries(a.cargo)) coming[k] = (coming[k] ?? 0) + v;
  const wanted = Object.values(cargo).some((v) => v >= 1);
  for (const k of Object.keys(cargo)) {
    const n = Math.min(cargo[k]!, Math.floor(capOf(k) - (stock[k] ?? 0) - (coming[k] ?? 0)));
    if (n >= 1) cargo[k] = n;
    else delete cargo[k];
  }
  return wanted && Object.keys(cargo).length === 0 ? "nothing sent: what is there and on the road already fills it" : null;
}
const ROUTE_ENDED = "destination is full; the route has ended";

/**
 * A materials route's turn: one convoy leaves its origin with what is set aside there and, while it has room, calls at
 * the other materials routes bound for the same destination, nearest next, loading what each has set aside, then delivers.
 * The goods leave each route's hold the moment they are on the manifest. Haulers come from the pool when none are home.
 */
async function dispatchSupply(db: Db, m: MatchRow, p: PlayerRow, route: TradeRouteRow, origin: MatchRegionRow, owed: Record<string, number>, now: Date): Promise<string> {
  const held = Object.fromEntries(Object.entries(route.held).filter(([, v]) => v >= 1));
  if (Object.keys(held).length === 0) {
    // Nothing waiting here: either everything is already on a convoy, or the route is spent.
    if (Object.keys(owed).length === 0) {
      await db.delete(tradeRoutes).where(eq(tradeRoutes.id, route.id));
      return "stock-up complete";
    }
    return "nothing set aside to send (the rest is on its way)";
  }
  // So many convoys at once would strip the empire of haulers: beyond the cap, the route waits its turn.
  const busy = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(armies)
    .where(and(eq(armies.matchId, m.id), eq(armies.playerId, p.id), eq(armies.mission, "transport"), eq(armies.status, "outbound"), sql`jsonb_array_length(${armies.stops}) > 0`));
  const base = supplyConvoyCap(await haulerFleet(db, m, p));
  // Materials for a region at risk of rebelling may run a few convoys past the cap.
  const cap = route.priority ? base + balance.advisors.economic.priorityConvoys : base;
  if ((busy[0]?.n ?? 0) >= cap) return `waiting: ${busy[0]!.n} of ${cap} materials convoys are already on the road`;
  const ctx = await contextFor(db, m, p);
  const siblings = (
    await db
      .select()
      .from(tradeRoutes)
      .where(and(eq(tradeRoutes.matchId, m.id), eq(tradeRoutes.playerId, p.id), eq(tradeRoutes.toRegionId, route.toRegionId), sql`(${tradeRoutes.forJobId} is not null or ${tradeRoutes.relayTo} is not null)`, sql`${tradeRoutes.id} <> ${route.id}`))
  ).filter((r) => Object.values(r.held).some((v) => v >= 1));
  const groupTotal = [route, ...siblings].reduce((a, r) => a + Object.values(r.held).reduce((x, y) => x + y, 0), 0);
  const friendly = await landableFor(db, m.id, p.id);
  const sea = seaOnly(route.fromRegionId, route.toRegionId, friendly, await sailsFor(db, m.id, p.id));
  const kind = sea ? shipFor(origin.units, route.fromRegionId, route.toRegionId) : bestHauler(origin.units, false);
  if (!kind && sea) return `goods waiting at ${regionNameOf(route.fromRegionId)}: ${await fetchShips(db, m, p, route.fromRegionId, route.toRegionId, { goods: groupTotal }, now)}`;
  if (!kind) {
    // A sibling route with haulers at home, or with haulers on the way, sends the convoy that calls here: no need to pull more.
    if (siblings.length) {
      const ids = siblings.map((r) => r.fromRegionId);
      const rows = await db.select({ regionId: matchRegions.regionId, units: matchRegions.units }).from(matchRegions).where(and(eq(matchRegions.matchId, m.id), inArray(matchRegions.regionId, ids)));
      const staffed = rows.find((r) => bestHauler(r.units, false));
      if (staffed) return `waiting for the convoy from ${regionNameOf(staffed.regionId)}`;
      const coming = await db
        .select({ targetRegionId: armies.targetRegionId })
        .from(armies)
        .where(and(eq(armies.matchId, m.id), eq(armies.playerId, p.id), eq(armies.mission, "move"), eq(armies.status, "outbound"), inArray(armies.targetRegionId, ids)));
      if (coming[0]) return `waiting for the convoy from ${regionNameOf(coming[0].targetRegionId)}`;
    }
    const per = haulerCarry(bestKnownHauler(ctx.techs), ctx.techs, true);
    return fetchCaravans(db, m, p, route.fromRegionId, Math.max(1, Math.min(balance.trade.maxSupplyCaravans, Math.ceil(groupTotal / per))), now);
  }
  const perCaravan = haulerCarry(kind, ctx.techs, true);
  const home = origin.units[kind] ?? 0;
  const n = Math.max(1, Math.min(home, balance.trade.maxSupplyCaravans, Math.ceil(groupTotal / perCaravan)));
  let room = n * perCaravan;

  // Load here first.
  const cargo: Record<string, number> = {};
  for (const [k, v] of Object.entries(held)) {
    const t = Math.min(v, Math.floor(room));
    if (t >= 1) {
      cargo[k] = t;
      room -= t;
    }
  }
  const stops: Array<{ regionId: string; routeId: string | null; take: Record<string, number>; done?: boolean }> = [{ regionId: route.fromRegionId, routeId: route.id, take: cargo, done: true }];
  const holdUpdates = new Map<string, Record<string, number>>();
  {
    const h = { ...route.held };
    for (const [k, v] of Object.entries(cargo)) h[k] = Math.max(0, (h[k] ?? 0) - v);
    holdUpdates.set(route.id, h);
  }
  // Then the nearest other pickups while there is room, each reached through friendly land from the last and on to the
  // destination: a pickup over the sea, or across strangers' country, waits for its own convoy or ship.
  let at = route.fromRegionId;
  const pool = [...siblings];
  const heldTotal = (r: TradeRouteRow) => Object.values(r.held).reduce((x, y) => x + y, 0);
  const minimum = perCaravan * balance.trade.minSupplyPickupShare;
  // A sailing goes straight across its lane: no calls on the way.
  if (sea) pool.length = 0;
  while (room >= 1 && pool.length && stops.length <= balance.trade.maxConvoyCalls) {
    // Nearest next, but a tiny hold is skipped while a worthwhile one remains anywhere in the pool.
    pool.sort((a, b) => distanceKm(at, a.fromRegionId) - distanceKm(at, b.fromRegionId));
    const worthwhile = pool.some((r) => heldTotal(r) >= minimum);
    const i = worthwhile ? pool.findIndex((r) => heldTotal(r) >= minimum) : 0;
    const next = pool.splice(i, 1)[0]!;
    if (next.fromRegionId === at || !friendlyWalk(at, next.fromRegionId, friendly) || !friendlyWalk(next.fromRegionId, route.toRegionId, friendly)) continue;
    const take: Record<string, number> = {};
    const h = { ...next.held };
    for (const [k, v] of Object.entries(next.held)) {
      const t = Math.min(v, Math.floor(room));
      if (t >= 1) {
        take[k] = t;
        room -= t;
        h[k] = v - t;
      }
    }
    if (Object.keys(take).length === 0) continue;
    stops.push({ regionId: next.fromRegionId, routeId: next.id, take });
    holdUpdates.set(next.id, h);
    at = next.fromRegionId;
  }
  stops.push({ regionId: route.toRegionId, routeId: null, take: {} });
  const firstLeg = stops.find((s) => !s.done)!.regionId;
  await sendArmy(ctx, route.fromRegionId, { mission: "transport", targetRegionId: firstLeg, units: { [kind]: n }, people: 0, cargo, prepaid: true, stops });
  for (const [id, h] of holdUpdates) {
    await db
      .update(tradeRoutes)
      .set({ held: h, lastRunAt: now, lastResult: id === route.id ? undefined : `goods loaded by the convoy from ${regionNameOf(route.fromRegionId)}`, nextAt: new Date(now.getTime() + (route.everyHours * 3600 * 1000) / m.speed) })
      .where(eq(tradeRoutes.id, id));
  }
  const desc = Object.entries(cargo)
    .map(([k, v]) => `${v} ${k}`)
    .join(", ");
  const calls = stops.filter((s) => !s.done && s.routeId).map((s) => regionNameOf(s.regionId));
  return `sent ${n} ${unitName(kind, n).toLowerCase()} with ${desc}${calls.length ? `; collecting at ${calls.join(", ")} on the way` : ""}`;
}

/** True when the only way from one region to the other is by sea: no land route, and a chain of lanes between them. */
export function seaOnly(fromRegionId: string, toRegionId: string, landable?: (regionId: string) => boolean, preferSea = false): boolean {
  // With the player's friendly ground known, a leg is sailed whenever the way chosen by risk sails straight there,
  // though a land route exists (a far holding over the sea is reached by ship, not by marching through strangers).
  if (landable) {
    const next = nextHopTo(fromRegionId, toRegionId, landable, preferSea);
    return !!next && next.bySea && next.hop === toRegionId;
  }
  if (findRoute(fromRegionId, toRegionId, false)) return false;
  return seaPath(fromRegionId, toRegionId) !== null;
}

/**
 * The best ship at home that can make this voyage.
 */
export function shipFor(units: Record<string, number>, fromRegionId: string, toRegionId: string): string | null {
  for (const id of HAULER_IDS) {
    if ((units[id] ?? 0) <= 0 || !unitById.get(id)?.naval) continue;
    if (!seaPath(fromRegionId, toRegionId)) continue;
    return id;
  }
  return null;
}

/**
 * No ships at the port: every ship of the player's is one pool too. Spare ships (beyond what their own region's sea
 * routes claim) in any region joined to the port by a lane they can sail come over empty, nearest first, so a cog
 * built anywhere on the coast serves every crossing. Ships two lanes away stay where they are.
 */
async function fetchShips(db: Db, m: MatchRow, p: PlayerRow, portRegionId: string, toRegionId: string, want: { ships?: number; goods?: number }, now: Date): Promise<string> {
  const naval = HAULER_IDS.filter((id) => unitById.get(id)?.naval);
  const shipsIn = (units: Record<string, number>) => naval.reduce((a, id) => a + (units[id] ?? 0), 0);
  const ctx = await contextFor(db, m, p);
  // How many ships to call: a fixed count for a route, or enough of whichever kind can come to carry the goods waiting
  // (cogs first), never more than a materials convoy may be.
  const wantedOf = (kind: string) => want.ships ?? Math.max(1, Math.min(balance.trade.maxSupplyCaravans, Math.ceil((want.goods ?? 0) / haulerCarry(kind, ctx.techs))));
  const wanted = wantedOf("cog");
  const coming = await db
    .select({ id: armies.id, units: armies.units, origin: armies.originRegionId })
    .from(armies)
    .where(and(eq(armies.matchId, m.id), eq(armies.playerId, p.id), eq(armies.mission, "move"), eq(armies.status, "outbound"), eq(armies.targetRegionId, portRegionId)));
  const inFlight = coming.reduce((a, x) => a + shipsIn(x.units), 0);
  const firstComing = coming.find((a) => shipsIn(a.units) > 0);
  if (inFlight >= wanted && firstComing) return `no cargo ships at the port; ${inFlight} sailing in from ${regionNameOf(firstComing.origin)}`;
  let need = wanted - inFlight;
  const port = regionById(portRegionId);
  if (!port) return "no cargo ships at the port";
  const mine = await db
    .select({ regionId: matchRegions.regionId, units: matchRegions.units, frozenAt: matchRegions.frozenAt })
    .from(matchRegions)
    .where(and(eq(matchRegions.matchId, m.id), eq(matchRegions.ownerPlayerId, p.id), inArray(matchRegions.regionId, port.seaRoutes.length ? port.seaRoutes : ["-"])));
  // Ships a region's own sea routes claim stay; the rest are spare.
  const claims = await db
    .select({ fromRegionId: tradeRoutes.fromRegionId, toRegionId: tradeRoutes.toRegionId, caravans: tradeRoutes.caravans })
    .from(tradeRoutes)
    .where(and(eq(tradeRoutes.matchId, m.id), eq(tradeRoutes.playerId, p.id), eq(tradeRoutes.enabled, true)));
  const claimed = new Map<string, number>();
  for (const c of claims) if (seaOnly(c.fromRegionId, c.toRegionId)) claimed.set(c.fromRegionId, (claimed.get(c.fromRegionId) ?? 0) + c.caravans);
  const spareOf = (r: { regionId: string; units: Record<string, number> }) => Math.max(0, shipsIn(r.units) - (claimed.get(r.regionId) ?? 0));
  const candidates = mine
    .filter((r) => !r.frozenAt && spareOf(r) > 0)
    .sort((a, b) => (claimed.has(a.regionId) ? 1 : 0) - (claimed.has(b.regionId) ? 1 : 0) || distanceKm(a.regionId, portRegionId) - distanceKm(b.regionId, portRegionId));
  if (candidates.length === 0) {
    return inFlight > 0 && firstComing
      ? `no cargo ships at the port; ${inFlight} sailing in from ${regionNameOf(firstComing.origin)}`
      : `no cargo ship (cog) at ${regionNameOf(portRegionId)} and none spare on a lane to it: build a Cog (Harbor and Shipbuilding) on this coast`;
  }
  const sent: string[] = [];
  let soonest = Infinity;
  for (const source of candidates) {
    if (need <= 0) break;
    const going: Record<string, number> = {};
    let left = Math.min(need, spareOf(source));
    for (const id of naval) {
      // A ship must manage both the way here and the voyage it is wanted for.
      if (!seaPath(source.regionId, portRegionId) || !seaPath(portRegionId, toRegionId)) continue;
      // Smaller ships are called in greater number: the goods, not the hull count, set the need.
      if (!want.ships) left = Math.max(left, Math.min(spareOf(source), wantedOf(id) - inFlight - (wanted - need)));
      const take = Math.min(left, source.units[id] ?? 0);
      if (take > 0) going[id] = take;
      left -= take;
      if (left <= 0) break;
    }
    const n = Object.values(going).reduce((a, b) => a + b, 0);
    if (n <= 0) continue;
    try {
      const r = await sendArmy(ctx, source.regionId, { mission: "move", targetRegionId: portRegionId, units: going, people: 0, cargo: {} });
      const hours = ((r.army.arrivesAt.getTime() - now.getTime()) / 3_600_000) * m.speed;
      soonest = Math.min(soonest, hours);
      sent.push(`${n} from ${regionNameOf(source.regionId)}`);
      need -= n;
    } catch {
      // The lane is closed to them, or the region changed under us: try the next.
    }
  }
  if (sent.length === 0) return `no cargo ship at ${regionNameOf(portRegionId)} can make this crossing and none spare can: build a Cog (Harbor and Shipbuilding) on this coast`;
  const when = soonest < 1 ? `${Math.max(1, Math.round(soonest * 60))} min` : `${soonest.toFixed(1)} h`;
  return `no cargo ships at the port; ${sent.join(", ")} sailing in, first in about ${when}`;
}

/** Every land hauler the player owns, at home or on the road: the convoy cap grows with it. */
async function haulerFleet(db: Db, m: MatchRow, p: PlayerRow): Promise<number> {
  const land = HAULER_IDS.filter((id) => !unitById.get(id)?.naval);
  const home = await db.select({ units: matchRegions.units }).from(matchRegions).where(and(eq(matchRegions.matchId, m.id), eq(matchRegions.ownerPlayerId, p.id)));
  const road = await db.select({ units: armies.units }).from(armies).where(and(eq(armies.matchId, m.id), eq(armies.playerId, p.id), inArray(armies.status, ["outbound", "returning"])));
  return [...home, ...road].reduce((a, r) => a + land.reduce((x, id) => x + (r.units[id] ?? 0), 0), 0);
}

async function contextFor(db: Db, m: MatchRow, p: PlayerRow): Promise<CommandContext> {
  const techRows = await db.select({ id: playerTechs.techId }).from(playerTechs).where(eq(playerTechs.playerId, p.id));
  return { db, m, p, techs: new Set(techRows.map((t) => t.id)) };
}

/**
 * No haulers at the route's origin: the whole fleet is one pool, and any hauler not needed where it stands is called over.
 * Idle haulers (in a region with no route of its own) go first, nearest first; then the spare ones beyond what a
 * region's own routes claim. Several regions may each send a convoy until enough are on the way; what is already
 * marching here counts. Nothing is ever reserved: whichever route comes due first gets the nearest spare haulers.
 */
async function fetchCaravans(db: Db, m: MatchRow, p: PlayerRow, fromRegionId: string, wanted: number, now: Date): Promise<string> {
  if (!balance.trade.fetchCaravans) return "no land haulers at home (they may be on the road)";
  const coming = await db
    .select({ id: armies.id, units: armies.units, origin: armies.originRegionId })
    .from(armies)
    .where(and(eq(armies.matchId, m.id), eq(armies.playerId, p.id), eq(armies.mission, "move"), eq(armies.status, "outbound"), eq(armies.targetRegionId, fromRegionId)));
  const inFlight = coming.reduce((a, x) => a + haulerCount(x.units), 0);
  const firstComing = coming.find((a) => haulerCount(a.units) > 0);
  if (inFlight >= wanted && firstComing) return `no land haulers at home; ${inFlight} coming from ${regionNameOf(firstComing.origin)}`;
  let need = wanted - inFlight;
  const reliefOut = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(armies)
    .where(and(eq(armies.matchId, m.id), eq(armies.playerId, p.id), eq(armies.mission, "move"), eq(armies.status, "outbound"), sql`(${armies.cargo}->>'people')::float = 0`));
  const reliefCap = reliefMoveCap(await haulerFleet(db, m, p));
  if ((reliefOut[0]?.n ?? 0) >= reliefCap) return `no land haulers at home; ${reliefOut[0]!.n} of ${reliefCap} relief moves are already on the road, waiting for one to land`;

  const mine = await db
    .select({ regionId: matchRegions.regionId, units: matchRegions.units, frozenAt: matchRegions.frozenAt })
    .from(matchRegions)
    .where(and(eq(matchRegions.matchId, m.id), eq(matchRegions.ownerPlayerId, p.id)));
  // What each region's own routes claim: those haulers stay; anything beyond is spare, and a region with no route at all is idle.
  const claims = await db
    .select({ fromRegionId: tradeRoutes.fromRegionId, caravans: tradeRoutes.caravans })
    .from(tradeRoutes)
    .where(and(eq(tradeRoutes.matchId, m.id), eq(tradeRoutes.playerId, p.id), eq(tradeRoutes.enabled, true)));
  const claimed = new Map<string, number>();
  for (const c of claims) claimed.set(c.fromRegionId, (claimed.get(c.fromRegionId) ?? 0) + c.caravans);
  const landHaulers = (r: { units: Record<string, number> }) => HAULER_IDS.filter((id) => !unitById.get(id)?.naval).reduce((a, id) => a + (r.units[id] ?? 0), 0);
  const spareOf = (r: { regionId: string; units: Record<string, number> }) => Math.max(0, landHaulers(r) - (claimed.get(r.regionId) ?? 0));
  // Spare haulers walk over only through the player's or allies' land: a relief column marching through strangers'
  // country to a far holding would be ambushed on the way, and a far holding over the sea trains its own or waits.
  const friendly = await landableFor(db, m.id, p.id);
  const safeWalk = (src: string) => friendlyWalk(src, fromRegionId, friendly);
  const candidates = mine
    .filter((r) => r.regionId !== fromRegionId && !r.frozenAt && spareOf(r) > 0)
    .filter((r) => safeWalk(r.regionId))
    .sort((a, b) => {
      const ia = claimed.has(a.regionId) ? 1 : 0;
      const ib = claimed.has(b.regionId) ? 1 : 0;
      return ia - ib || distanceKm(a.regionId, fromRegionId) - distanceKm(b.regionId, fromRegionId);
    });
  if (candidates.length === 0) return inFlight > 0 && firstComing ? `no land haulers at home; ${inFlight} coming from ${regionNameOf(firstComing.origin)}` : "no land haulers at home, and none spare anywhere: train more land haulers (caravans, wagons, trains) in a region on this side of the sea";

  const ctx = await contextFor(db, m, p);
  const sent: string[] = [];
  let soonest = Infinity;
  for (const source of candidates) {
    if (need <= 0) break;
    const going: Record<string, number> = {};
    let left = Math.min(need, spareOf(source));
    // The biggest kind goes first.
    for (const id of HAULER_IDS) {
      if (unitById.get(id)?.naval) continue;
      const take = Math.min(left, source.units[id] ?? 0);
      if (take > 0) going[id] = take;
      left -= take;
      if (left <= 0) break;
    }
    const n = Object.values(going).reduce((a, b) => a + b, 0);
    if (n <= 0) continue;
    try {
      const r = await sendArmy(ctx, source.regionId, { mission: "move", targetRegionId: fromRegionId, units: going, people: 0, cargo: {} });
      const hours = ((r.army.arrivesAt.getTime() - now.getTime()) / 3_600_000) * m.speed;
      soonest = Math.min(soonest, hours);
      sent.push(`${n} from ${regionNameOf(source.regionId)}`);
      need -= n;
    } catch {
      // No route from there (sea without ships, say): try the next.
    }
  }
  if (sent.length === 0) return inFlight > 0 && firstComing ? `no land haulers at home; ${inFlight} coming from ${regionNameOf(firstComing.origin)}` : "no land haulers at home, and none spare can reach here over your own land: train land haulers here";
  const when = soonest < 1 ? `${Math.max(1, Math.round(soonest * 60))} min` : `${soonest.toFixed(1)} h`;
  return `no land haulers at home; ${sent.join(", ")} coming, first in about ${when}`;
}

function regionNameOf(id: string): string {
  return regionById(id)?.name ?? id;
}

/**
 * Overflow: a region whose food, wood or stone has reached its storage cap sends `overflowShare` of that cap by caravan
 * to the owner's capital, or, for a player who chose "neediest", to the emptiest region of theirs it can reach by land
 * (only what fits there; the capital when every region is at least half full). What is already on the road to a region
 * counts as delivered, and a convoy the player turned around is not followed by another to the same place for
 * `turnedBackHours`.
 * One overflow convoy per region at a time and at most one every `overflowWaitHours` (shorter with faster haulers); other
 * convoys leaving the region do not count. The capital is sent no more than it has room for.
 * Idle caravans are fetched from elsewhere when the region has none.
 */
export async function runOverflow(db: Db, publisher: Publisher, log: pino.Logger): Promise<number> {
  if (!balance.trade.overflowToCapital) return 0;
  const running = await db.select().from(matches).where(and(eq(matches.status, "running"), isNull(matches.pausedAt)));
  let sent = 0;
  for (const m of running) {
    enterMap(scopeOf(m));
    const now = matchNow(m);
    const ps = await db.select().from(players).where(and(eq(players.matchId, m.id), sql`${players.capitalRegionId} is not null`, sql`${players.eliminatedAt} is null`));
    const rows = await db
      .select()
      .from(matchRegions)
      .where(and(eq(matchRegions.matchId, m.id), sql`${matchRegions.ownerPlayerId} is not null`, eq(matchRegions.isCapital, false), sql`${matchRegions.frozenAt} is null`, sql`${matchRegions.evacuatedAt} is null`));
    // An evacuated region is neither a source (its stock-up routes empty it) nor a destination: it looks empty, not needy.
    // One overflow convoy out at a time, and none within the player's wait of the last: a few big loads, not a stream of small ones.
    const longestCutoff = new Date(now.getTime() - (balance.trade.overflowEveryHours * 3600_000) / m.speed);
    const outbound = await db
      .select({ playerId: armies.playerId, origin: armies.originRegionId, status: armies.status, departsAt: armies.departsAt })
      .from(armies)
      .where(and(eq(armies.matchId, m.id), eq(armies.overflow, true), sql`(${armies.status} = 'outbound' or ${armies.departsAt} > ${longestCutoff.toISOString()}::timestamptz)`));
    const underway = await goodsUnderway(db, m);
    const turnedCutoff = new Date(now.getTime() - (balance.trade.turnedBackHours * 3600_000) / m.speed).toISOString();
    const turned = await db
      .select({ playerId: armies.playerId, origin: armies.originRegionId, target: armies.targetRegionId, recalledAt: armies.recalledAt, turnedFrom: armies.turnedFrom })
      .from(armies)
      .where(and(eq(armies.matchId, m.id), eq(armies.mission, "transport"), sql`(${armies.recalledAt} > ${turnedCutoff}::timestamptz or (${armies.turnedFrom} is not null and ${armies.redirectedAt} > ${turnedCutoff}::timestamptz))`));
    for (const p of ps) {
      const refused = turned.filter((a) => a.playerId === p.id).map((a) => ({ origin: a.origin, place: a.turnedFrom ?? a.target }));
      const capital = p.capitalRegionId!;
      const capRow = rows.find((r) => r.regionId === capital);
      // The capital row is excluded above (isCapital), so look it up directly to make sure it is still theirs and thawed.
      const [cap] = capRow ? [capRow] : await db.select().from(matchRegions).where(and(eq(matchRegions.matchId, m.id), eq(matchRegions.regionId, capital))).limit(1);
      if (!cap || cap.ownerPlayerId !== p.id || cap.frozenAt) continue;
      const ctx = await contextFor(db, m, p);
      const recent = now.getTime() - (overflowWaitHours(ctx.techs) * 3600_000) / m.speed;
      const busy = new Set(outbound.filter((a) => a.playerId === p.id && (a.status === "outbound" || a.departsAt.getTime() > recent)).map((a) => a.origin));
      // What the capital holds, with everything on its way there: overflow beyond its caps would be lost at the gate.
      const { economy: capEconomy } = projectRegion(cap, now, m.speed);
      const capStore = { stock: { food: capEconomy.food, wood: capEconomy.wood, stone: capEconomy.stone } as Record<string, number>, cap: { ...capEconomy.storage } as Record<string, number> };
      for (const a of underway) if (a.playerId === p.id && a.to === capital) for (const [k, v] of Object.entries(a.cargo)) if (k in capStore.stock) capStore.stock[k] = (capStore.stock[k] ?? 0) + v;
      // Every region of theirs as it stands now, so "neediest" can weigh them; deliveries made this pass are added in.
      const stores = new Map<string, { stock: Record<string, number>; cap: Record<string, number> }>();
      if (p.overflowTo === "neediest") {
        for (const r of [...rows.filter((x) => x.ownerPlayerId === p.id), cap]) {
          const { economy } = projectRegion(r, now, m.speed);
          stores.set(r.regionId, { stock: { food: economy.food, wood: economy.wood, stone: economy.stone }, cap: { ...economy.storage } });
        }
        for (const a of underway) {
          const there = a.playerId === p.id ? stores.get(a.to) : undefined;
          if (there) for (const [k, v] of Object.entries(a.cargo)) if (k in there.stock) there.stock[k] = (there.stock[k] ?? 0) + v;
        }
        for (const t of refused) stores.delete(t.place);
      }
      for (const row of rows) {
        if (row.ownerPlayerId !== p.id || busy.has(row.regionId)) continue;
        const { economy } = projectRegion(row, now, m.speed);
        let cargo: Record<string, number> = {};
        for (const res of ["food", "wood", "stone"] as const) {
          if (economy[res] >= economy.storage[res] * balance.trade.fullAt) cargo[res] = Math.floor(economy.storage[res] * balance.trade.overflowShare);
        }
        if (Object.values(cargo).reduce((a, b) => a + b, 0) < 1) continue;
        let dest = capital;
        if (p.overflowTo === "neediest") {
          const pick = neediestFor(row.regionId, cargo, stores);
          if (pick) ({ dest, cargo } = pick);
        }
        if (dest === capital && refused.some((t) => t.origin === row.regionId && t.place === capital)) continue;
        const kind = bestHauler(row.units, regionById(row.regionId)?.seaRoutes.includes(dest) ?? false);
        // A train that leaves the track is loaded as a freight wagon; haulers still to be called are the best kind known, loaded for any road.
        const per = kind ? haulerCarry(kind, ctx.techs, kind === "train" && (await trainLeavesTrack(db, m, p, row.regionId, dest))) : haulerCarry(bestKnownHauler(ctx.techs), ctx.techs, true);
        if (dest === capital) {
          const fits = fitOverflow(cargo, capStore.stock, capStore.cap, per);
          if (!fits) continue;
          cargo = fits;
        }
        const total = Object.values(cargo).reduce((a, b) => a + b, 0);
        if (total < 1) continue;
        const need = Math.ceil(total / per);
        const home = kind ? (row.units[kind] ?? 0) : 0;
        try {
          if (!kind || home <= 0) {
            const r = await fetchCaravans(db, m, p, row.regionId, need, now);
            if (r.startsWith("no land haulers at home;")) busy.add(row.regionId);
            continue;
          }
          const n = Math.min(home, need);
          if (n < need) {
            const f = (n * per) / total;
            for (const k of Object.keys(cargo)) cargo[k] = Math.floor(cargo[k]! * f);
          }
          await sendArmy(ctx, row.regionId, { mission: "transport", targetRegionId: dest, units: { [kind]: n }, people: 0, cargo, overflow: true });
          if (dest === capital) for (const [k, v] of Object.entries(cargo)) capStore.stock[k] = (capStore.stock[k] ?? 0) + v;
          const there = stores.get(dest);
          if (there) for (const [k, v] of Object.entries(cargo)) there.stock[k] = (there.stock[k] ?? 0) + v;
          busy.add(row.regionId);
          sent += 1;
          await publisher.toPlayer(m.id, p.id, "army.sent", { overflowFrom: row.regionId });
        } catch (err) {
          const refusal = typeof (err as { statusCode?: number }).statusCode === "number" && (err as { statusCode: number }).statusCode < 500;
          if (!refusal) log.warn({ err, regionId: row.regionId }, "overflow dispatch failed");
        }
      }
    }
  }
  return sent;
}

/**
 * The emptiest region (other than the source) for the goods overflowing, by how full it is of them on average, among
 * those under `neediestBelow` full and joined to the source by land; nearer wins a tie. The load is cut to what fits
 * there. Null when no region qualifies: the overflow goes to the capital as before.
 */
export function neediestFor(fromRegionId: string, cargo: Record<string, number>, stores: Map<string, { stock: Record<string, number>; cap: Record<string, number> }>): { dest: string; cargo: Record<string, number> } | null {
  const kinds = Object.keys(cargo).filter((k) => (cargo[k] ?? 0) > 0);
  let best: { dest: string; score: number } | null = null;
  for (const [id, s] of stores) {
    if (id === fromRegionId || kinds.length === 0) continue;
    const fill = kinds.reduce((a, k) => a + (s.stock[k] ?? 0) / Math.max(1, s.cap[k] ?? 0), 0) / kinds.length;
    if (fill >= balance.trade.neediestBelow) continue;
    // A small pull toward nearer regions breaks ties without outweighing a real difference in need.
    const score = fill + distanceKm(fromRegionId, id) / 100_000;
    if (best && score >= best.score) continue;
    if (!findRoute(fromRegionId, id, false)) continue;
    best = { dest: id, score };
  }
  if (!best) return null;
  const s = stores.get(best.dest)!;
  const fits: Record<string, number> = {};
  for (const k of kinds) {
    const room = Math.floor(Math.max(0, (s.cap[k] ?? 0) - (s.stock[k] ?? 0)));
    const n = Math.min(cargo[k]!, room);
    if (n > 0) fits[k] = n;
  }
  return Object.keys(fits).length ? { dest: best.dest, cargo: fits } : null;
}

/** Whether a train convoy's way from `from` to `to` leaves the track anywhere: then it is loaded as freight wagons. */
async function trainLeavesTrack(db: Db, m: { id: string }, p: { id: string }, from: string, to: string): Promise<boolean> {
  const { roads, rails, harbors } = await waySetsFor(db, m.id, p.id, await alliesOf(db, m.id, p.id));
  const friendly = await landableFor(db, m.id, p.id);
  const risk = (id: string) => (id === to || friendly(id) ? 0 : balance.travel.unfriendlyRiskKm);
  const way = findRoute(from, to, false, roads, rails, harbors, risk, paceFor({ train: 1 }));
  return !way || !onTrack(way.path, rails);
}
