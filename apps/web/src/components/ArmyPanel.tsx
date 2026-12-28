import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { armySpeed, balance, isTroopCarrier, ridersOf, seatsOf, carriersOf, regionById, unitById, formatCountdown, type MatchStateView, type MissionKind, type OwnedRegionView, missionLabel, unitName, expeditionLimit, expeditionSoldiers } from "@lastthaw/shared";
import { api, keys } from "../api/client.js";
import { play } from "../audio/sound.js";
import { Button, Card, ErrorText, fmt } from "./ui.js";
import { UnitIcon } from "./UnitIcon.js";
import { Countdown } from "./Countdown.js";

const MISSIONS: Array<{ id: MissionKind; label: string; hint: string }> = [
  { id: "settle", label: "Settle", hint: "Send 5+ settlers to claim empty land; they become its first workers." },
  { id: "raid", label: "Raid", hint: "Fight, then carry off unprotected stock." },
  { id: "conquer", label: "Conquer", hint: "Fight, then settlers you bring occupy the region (at least five)." },
  { id: "scout", label: "Scout", hint: "Look at the region and come back." },
  { id: "move", label: "Move", hint: "Move units and people to a region of yours or an ally's. Settlers sent to a conquered region of yours become occupiers, unless you choose to keep them settlers." },
  { id: "reinforce", label: "Reinforce", hint: "Same as move, for allies." },
  { id: "transport", label: "Send resources", hint: "Caravans (500 each) carry goods to your own or an ally's region. For regular deliveries use the Routes tab." },
  { id: "patrol", label: "Patrol", hint: "Ships only: hold the sea lane to the chosen coast for 12 hours and fight any enemy ship that uses it." },
  { id: "airstrike", label: "Airstrike", hint: "Bombers only: fly straight to the target from an Airfield, strike its defenders and fly home. Nothing is taken or held; walls do not stop bombs, an Anti-air battery shoots a share down." },
  { id: "expedition", label: "Expedition", hint: "Soldiers into a region at least three hops away that you have never seen. They may find an artifact (a free tech), a hoard of iron, a tale that lifts loyalty, or an ambush." },
];

/** What the send form holds. It lives with the match page: picking a target on a phone closes the region screen and opens it again. */
export interface SendDraft {
  /** The region the units, people and goods were chosen in; the mission carries over to any region. */
  regionId: string | null;
  mission: MissionKind;
  units: Record<string, number>;
  people: number;
  cargo: Record<string, number>;
  /** Settlers bound for a conquered region stay settlers instead of joining its occupiers. */
  settlersStay: boolean;
}
export const EMPTY_DRAFT: SendDraft = { regionId: null, mission: "raid", units: {}, people: 0, cargo: {}, settlersStay: false };

/** Compose and send an army from an owned region. The target is picked on the map. */
export function SendArmy({
  matchId,
  state,
  owned,
  target,
  onPickTarget,
  onClearTarget,
  draft,
  onDraft,
}: {
  matchId: string;
  state: MatchStateView;
  owned: OwnedRegionView;
  target: string | null;
  onPickTarget: (picking: boolean) => void;
  onClearTarget: () => void;
  draft: SendDraft;
  onDraft: (d: SendDraft) => void;
}) {
  const qc = useQueryClient();
  const form = draft.regionId === owned.regionId ? draft : { ...EMPTY_DRAFT, regionId: owned.regionId, mission: draft.mission };
  const { mission, units, people, cargo, settlersStay } = form;
  const edit = (change: Partial<SendDraft>) => onDraft({ ...form, ...change });
  const [picking, setPicking] = useState(false);
  useEffect(() => onPickTarget(picking), [picking, onPickTarget]);
  useEffect(() => {
    if (target) setPicking(false);
  }, [target]);

  const available = Object.entries(owned.units).filter(([, n]) => n > 0);
  // Never more than are still here: some may have left since they were picked.
  const chosen = Object.fromEntries(available.map(([id, n]) => [id, Math.min(units[id] ?? 0, n)] as const).filter(([, n]) => n > 0));
  const speed = Object.keys(chosen).length ? armySpeed(chosen) : 5;
  const route = useQuery({
    queryKey: ["route", matchId, owned.regionId, target, speed, JSON.stringify(chosen)],
    queryFn: () => fetch(`/api/matches/${matchId}/route?from=${owned.regionId}&to=${target}&speed=${speed}&units=${encodeURIComponent(Object.entries(chosen).map(([id, n]) => `${id}:${n}`).join(","))}`, { credentials: "include" }).then((r) => r.json() as Promise<{ seconds?: number; path?: string[]; usesSea?: boolean; horses?: number; byHand?: boolean; error?: string }>),
    enabled: !!target && target !== owned.regionId,
  });
  const send = useMutation({
    mutationFn: () => api.sendArmy(matchId, owned.regionId, { mission, targetRegionId: target!, units: chosen, people: mission === "conquer" ? 0 : people, cargo, settlersStay: choosesArrival && settlersStay }),
    onSuccess: () => {
      play("send");
      onDraft({ ...EMPTY_DRAFT, regionId: owned.regionId, mission });
      // The target is cleared so a second army is never sent to the same region by accident.
      onClearTarget();
      void qc.invalidateQueries({ queryKey: keys.matchState(matchId) });
    },
  });
  const targetRegion = target ? regionById(target) : null;
  const settlers = chosen.settler ?? 0;
  // Settlers reaching a conquered region of mine either join its occupiers or stay settlers: the player says which.
  const choosesArrival = (mission === "move" || mission === "reinforce") && settlers > 0 && state.owned.some((o) => o.regionId === target && o.conquered);
  const settlersHome = owned.units.settler ?? 0;
  const settleOk = mission !== "settle" || (settlers >= balance.settle.settlersRequired && Object.keys(chosen).every((id) => id === "settler"));
  const conquerOk = mission !== "conquer" || (settlers >= balance.conquest.occupiersRequired && Object.keys(chosen).some((id) => id !== "settler"));
  const attack = mission === "raid" || mission === "conquer";
  // What this mission cannot take along, said before Send rather than after it.
  const barred = Object.keys(chosen).filter((id) => {
    const u = unitById.get(id);
    if (!u?.hauler || u.air || u.naval) return false;
    if (attack) return !isTroopCarrier(id);
    return mission === "scout" || mission === "settle" || mission === "expedition" || mission === "airstrike" || mission === "patrol";
  });
  const noFighters = attack && Object.keys(chosen).some(isTroopCarrier) && Object.keys(chosen).every((id) => id === "settler" || isTroopCarrier(id));
  const canSend = barred.length === 0 && !noFighters && !!target && target !== owned.regionId && Object.keys(chosen).length > 0 && settleOk && conquerOk;

  return (
    <div className="space-y-3 text-sm">
      <div className="flex flex-wrap gap-1">
        {MISSIONS.map((m) => (
          <button
            key={m.id}
            onClick={() => edit({ mission: m.id })}
            aria-pressed={mission === m.id}
            title={m.hint}
            className={`rounded px-2 py-1 text-xs ${mission === m.id ? "bg-sky-500 text-slate-950" : "bg-slate-800 text-slate-300 hover:bg-slate-700"}`}
          >
            {m.label}
          </button>
        ))}
      </div>
      <p className="text-xs text-slate-400">{MISSIONS.find((m) => m.id === mission)?.hint}</p>

      <div className="flex items-center justify-between gap-2 rounded border border-slate-800 px-2 py-1.5">
        <span className={targetRegion ? "text-slate-100" : "text-slate-500"}>{targetRegion ? `${targetRegion.name} (${targetRegion.countryName})` : "No target"}</span>
        <Button variant="ghost" onClick={() => setPicking((p) => !p)}>
          {picking ? "Click the map..." : "Pick target"}
        </Button>
      </div>
      {route.data?.seconds !== undefined && barred.length === 0 && (
        <p className="text-xs text-slate-400">
          Travel: {formatCountdown(route.data.seconds)} · {route.data.path!.length - 1} legs{route.data.usesSea ? " · by sea" : ""}
        </p>
      )}
      {barred.length === 0 && (route.data?.horses ?? 0) > 0 && (
        <p className={`text-xs ${route.data!.byHand ? "text-amber-300" : "text-slate-400"}`}>
          {route.data!.byHand
            ? `Siege engines need ${route.data!.horses} horse${route.data!.horses === 1 ? "" : "s"} from this region's stores. It has fewer, so they are hauled by hand at half speed.`
            : `${route.data!.horses} horse${route.data!.horses === 1 ? "" : "s"} from this region's stores will draw the siege engines.`}
        </p>
      )}
      {mission === "expedition" && (
        <p className="text-xs text-slate-400">
          Needs at least {expeditionSoldiers(state.me.age)} soldiers in your age.
          {expeditionLimit() < Infinity ? ` ${state.armies.filter((a) => a.mission === "expedition").length} of ${expeditionLimit()} expeditions away.` : ""}
        </p>
      )}
      {barred.length > 0 && (
        <p className="text-xs text-amber-300">
          {barred.map((id) => unitName(id, 2)).join(" and ")} cannot go on this mission{attack ? "; only Trains and Trucks carry an attack" : ""}. Leave them behind.
        </p>
      )}
      {noFighters && <p className="text-xs text-amber-300">Trains and Trucks do not fight: add soldiers.</p>}
      {barred.length === 0 && seatsOf(chosen) > 0 && ridersOf(chosen) > 0 && (
        <p className={`text-xs ${carriersOf(chosen) ? "text-emerald-300" : "text-amber-300"}`}>
          {carriersOf(chosen)
            ? `${ridersOf(chosen)} of ${seatsOf(chosen)} seats taken: everyone rides${attack ? ", and the carriers wait out the fight" : ""}.`
            : `${ridersOf(chosen)} riders for ${seatsOf(chosen)} seats: not everyone fits, so the column marches at foot pace.`}
        </p>
      )}
      {route.data?.error && <p className="text-xs text-rose-400">{route.data.error}</p>}
      {mission === "settle" && (
        <p className="text-xs text-slate-400">
          Needs {balance.settle.settlersRequired} settlers and an empty region (unclaimed regions next to yours are outlined on the map).{settlers > 0 && settlers < balance.settle.settlersRequired ? ` You selected ${settlers}.` : ""}
        </p>
      )}

      {available.length === 0 ? (
        <p className="text-slate-400">No units here. Train some first.</p>
      ) : (
        <ul className="space-y-1">
          {available.map(([id, n]) => (
            <li key={id} className="grid grid-cols-[1fr_6rem_3rem] items-center gap-2">
              <span className="flex items-center gap-1.5 whitespace-nowrap">
                <UnitIcon id={id} className="h-5 w-5 text-slate-300" />
                {unitById.get(id)?.name ?? id}
              </span>
              <input
                type="range"
                min={0}
                max={n}
                value={chosen[id] ?? 0}
                onChange={(e) => edit({ units: { ...units, [id]: Number(e.target.value) } })}
                className="accent-sky-500"
              />
              <button className="text-right tabular-nums text-slate-300 hover:text-white" onClick={() => edit({ units: { ...units, [id]: chosen[id] === n ? 0 : n } })} title="All / none">
                {chosen[id] ?? 0}/{n}
              </button>
            </li>
          ))}
        </ul>
      )}

      {(mission === "move" || mission === "reinforce") && (
        <label className="flex items-center gap-2">
          <span className="w-24 text-slate-400">People</span>
          <input type="number" min={0} max={Math.floor(owned.popWorkers)} value={people} onChange={(e) => edit({ people: Math.max(0, Number(e.target.value)) })} className="w-24 rounded border border-slate-700 bg-slate-900 px-2 py-1" />
        </label>
      )}
      {choosesArrival && (
        <fieldset className="space-y-1 rounded border border-slate-800 px-2 py-1.5">
          <legend className="px-1 text-xs text-slate-400">On arrival, the settlers</legend>
          {([false, true] as const).map((stay) => (
            <label key={String(stay)} className="flex items-start gap-2 py-0.5">
              <input type="radio" name="settlers-arrival" checked={settlersStay === stay} onChange={() => edit({ settlersStay: stay })} className="mt-1 accent-sky-500" />
              <span>
                {stay ? "Stay as settlers" : "Become occupiers"}
                <span className="block text-xs text-slate-400">{stay ? "Ready there for your next Conquer or Settle. No help to loyalty." : `They hold the region loyal: it needs ${balance.conquest.occupiersPerHundred} for every 100 people.`}</span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {mission === "conquer" && (
        <p className={`text-xs ${settlersHome < balance.conquest.occupiersRequired ? "text-amber-300" : settlers < balance.conquest.occupiersRequired ? "text-slate-400" : "text-emerald-400"}`}>
          {settlersHome < balance.conquest.occupiersRequired
            ? `Conquest needs at least ${balance.conquest.occupiersRequired} Settlers ready here to occupy the region; you have ${settlersHome}. Train them under the Train tab.`
            : settlers < balance.conquest.occupiersRequired
              ? `Add at least ${balance.conquest.occupiersRequired} Settlers to the army; they stay out of the fight and become the occupiers.`
              : `${settlers} settlers will occupy the region if the attack succeeds.`}
        </p>
      )}
      {mission === "transport" && (
        <div className="space-y-1">
          {(["food", "wood", "stone", "copper", "tin", "iron", "horses"] as const).map((k) => {
            const have = k === "food" || k === "wood" || k === "stone" ? owned[k] : owned.special[k];
            if (have < 1) return null;
            return (
              <label key={k} className="flex items-center gap-2">
                <span className="w-24 capitalize text-slate-400">{k}</span>
                <input type="number" min={0} max={Math.floor(have)} value={cargo[k] ?? 0} onChange={(e) => edit({ cargo: { ...cargo, [k]: Math.max(0, Number(e.target.value)) } })} className="w-24 rounded border border-slate-700 bg-slate-900 px-2 py-1" />
                <span className="text-xs text-slate-500">of {fmt(have)}</span>
              </label>
            );
          })}
        </div>
      )}
      <Button disabled={!canSend || send.isPending} onClick={() => send.mutate()}>
        Send
      </Button>
      <ErrorText>{send.error?.message}</ErrorText>
    </div>
  );
}

export function IncomingWarnings({ state, clockOffsetMs, onSelect }: { state: MatchStateView; clockOffsetMs: number; onSelect: (regionId: string) => void }) {
  const list = useMemo(() => [...state.incoming].sort((a, b) => Date.parse(a.arrivesAt) - Date.parse(b.arrivesAt)), [state.incoming]);
  if (list.length === 0) return null;
  return (
    <Card className="border-rose-500/50 bg-rose-500/10">
      <h2 className="mb-1 text-sm font-medium text-rose-200">Incoming attacks</h2>
      <ul className="space-y-1 text-sm">
        {list.map((i) => (
          <li key={i.id} className="flex items-center justify-between gap-2">
            <button className="text-left text-rose-100 hover:underline" onClick={() => onSelect(i.targetRegionId)}>
              {i.fromPlayerName} {i.mission === "raid" ? "raiding" : "attacking"} {regionById(i.targetRegionId)?.name}{" "}
              {i.units ? (
                <span className="text-rose-200" title="Seen from a watchtower">
                  ({Object.entries(i.units)
                    .filter(([, n]) => n > 0)
                    .map(([id, n]) => `${n} ${unitName(id, n)}`)
                    .join(", ")})
                </span>
              ) : (
                <span>(~{i.size} units)</span>
              )}
            </button>
            <span className="tabular-nums text-rose-200">
              <Countdown to={i.arrivesAt} clockOffsetMs={clockOffsetMs} prefix="in " />
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}
