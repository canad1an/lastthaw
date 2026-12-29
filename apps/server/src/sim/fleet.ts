import { and, eq, inArray, sql } from "drizzle-orm";
import { balance, modernizeUnits, UNIT_LINES, unitName } from "@lastthaw/shared";
import type { Db } from "../db/client.js";
import { armies, matchRegions, matches, playerTechs } from "../db/schema.js";
import { notify, type MatchRow } from "../worker/jobs.js";
import type { Tx } from "./regions.js";

/** Everything a player has researched. */
export async function techsOf(tx: Tx, matchId: string, playerId: string): Promise<Set<string>> {
  const rows = await tx.select({ id: playerTechs.techId }).from(playerTechs).where(and(eq(playerTechs.matchId, matchId), eq(playerTechs.playerId, playerId)));
  return new Set(rows.map((r) => r.id));
}

/** "5 wagons became trucks, 20 longbowmen became infantry", with the same change in several places added up. */
export function changesText(changes: Array<{ from: string; to: string; n: number }>): string {
  const sums = new Map<string, { from: string; to: string; n: number }>();
  for (const c of changes) {
    const key = `${c.from}>${c.to}`;
    sums.set(key, { ...c, n: (sums.get(key)?.n ?? 0) + c.n });
  }
  return [...sums.values()].map((c) => `${c.n} ${unitName(c.from, c.n).toLowerCase()} became ${unitName(c.to, c.n).toLowerCase()}`).join(", ");
}

/**
 * Every land hauler of the player's, stationed or on the road, becomes the newest kind they know. Their soldiers are
 * left alone: only captured ones are brought up to date (see eliminatePlayer). Returns how many were rebuilt.
 */
export async function modernizeFleet(tx: Tx, m: MatchRow, playerId: string): Promise<number> {
  const techs = await techsOf(tx, m.id, playerId);
  let converted = 0;
  let to = "";
  const rebuild = (units: Record<string, number>) => {
    const r = modernizeUnits(units, techs, ["haulers"]);
    for (const c of r.changes) {
      converted += c.n;
      to = c.to;
    }
    return r.changes.length ? r.units : null;
  };
  const regions = await tx
    .select({ regionId: matchRegions.regionId, units: matchRegions.units })
    .from(matchRegions)
    .where(and(eq(matchRegions.matchId, m.id), eq(matchRegions.ownerPlayerId, playerId)))
    .orderBy(matchRegions.regionId)
    .for("update");
  for (const r of regions) {
    const units = rebuild(r.units);
    if (units) await tx.update(matchRegions).set({ units }).where(and(eq(matchRegions.matchId, m.id), eq(matchRegions.regionId, r.regionId)));
  }
  const moving = await tx.select({ id: armies.id, units: armies.units }).from(armies).where(and(eq(armies.matchId, m.id), eq(armies.playerId, playerId), inArray(armies.status, ["outbound", "returning", "fighting"]))).orderBy(armies.id).for("update");
  for (const a of moving) {
    const units = rebuild(a.units);
    if (units) await tx.update(armies).set({ units }).where(eq(armies.id, a.id));
  }
  if (converted) await notify(tx, m.id, playerId, "research", `${converted} older hauler${converted === 1 ? "" : "s"} rebuilt as ${unitName(to, converted).toLowerCase()}`, { converted });
  return converted;
}

/**
 * The safety net: haulers older than what their owner knows, however they came by them (captured land from before
 * captured units were brought up to date, a wagon still in training when the trucks came), are rebuilt. Run by the
 * worker every minute; it finds nothing once they are done.
 */
export async function modernizeFleets(db: Db): Promise<number> {
  const older = (units: ReturnType<typeof sql>) =>
    sql.join(
      Object.entries(balance.trade.fleetUpgradeTech).map(([tech, kind]) => {
        const line = UNIT_LINES.haulers as readonly string[];
        const n = sql.join(line.slice(0, line.indexOf(kind)).map((id) => sql`coalesce((${units}->>${id})::float, 0)`), sql` + `);
        return sql`(${n} > 0 and exists (select 1 from ${playerTechs} t where t.match_id = m.id and t.player_id = o.player_id and t.tech_id = ${tech}))`;
      }),
      sql` or `,
    );
  const stale = (await db.execute(sql`
    select distinct o.match_id, o.player_id from (
      select match_id, owner_player_id as player_id, units from ${matchRegions} where owner_player_id is not null
      union all
      select match_id, player_id, units from ${armies} where status in ('outbound', 'returning', 'fighting')
    ) o join ${matches} m on m.id = o.match_id
    where m.status = 'running' and m.paused_at is null and (${older(sql`o.units`)})
    limit 200`)) as unknown as Array<{ match_id: string; player_id: string }>;
  let n = 0;
  for (const s of stale) {
    n += await db.transaction(async (tx) => {
      const [m] = await tx.select().from(matches).where(eq(matches.id, s.match_id)).for("no key update");
      return m && m.status === "running" ? modernizeFleet(tx, m, s.player_id) : 0;
    });
  }
  return n;
}
