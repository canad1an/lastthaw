import { afterEach, describe, expect, it } from "vitest";
import { buildingById, buildingCost, distanceKm, expeditionLimit, expeditionSoldiers, findRoute, handHaulFactor, horsesToDraw, legOf, redirectBlocked, setEconomyRulesResolver, techById, techCost, unitById, unitCost } from "../src/index.js";

const hearth = buildingById.get("great_hearth")!;

describe("economy rules 3", () => {
  afterEach(() => setEconomyRulesResolver(() => 1));

  it("leaves every running match alone", () => {
    for (const rules of [1, 2]) {
      setEconomyRulesResolver(() => rules);
      expect(buildingCost(hearth, 1)).toEqual({ wood: 40000, stone: 40000, food: 30000, iron: 3000 });
      expect(unitCost(unitById.get("cannon")!, 1)).toEqual({ wood: 800, iron: 60 });
      expect(techCost(techById.get("telegraph")!).copper).toBeUndefined();
      expect(horsesToDraw({ catapult: 5 })).toBe(0);
      expect(expeditionSoldiers(6)).toBe(3);
      expect(expeditionLimit()).toBe(Infinity);
    }
  });

  it("asks for copper, tin and horses in the later ages, on any day", () => {
    setEconomyRulesResolver(() => 3);
    expect(buildingCost(hearth, 1, 20)).toEqual({ wood: 40000, stone: 40000, food: 30000, iron: 5000, copper: 1500, tin: 500, horses: 300 });
    expect(unitCost(unitById.get("cannon")!, 1)).toEqual({ wood: 800, iron: 60, copper: 6, tin: 2 });
    expect([techCost(techById.get("telegraph")!, 20).copper, techCost(techById.get("electricity")!, 20).copper, techCost(techById.get("radio")!, 20).copper]).toEqual([150, 300, 200]);
    expect(hearth.cost.copper, "the listed price is not written over").toBeUndefined();
  });

  it("siege engines on foot need a horse each; aboard trucks or ships they need none", () => {
    setEconomyRulesResolver(() => 3);
    expect(horsesToDraw({ catapult: 4, cannon: 2, legionary: 30 })).toBe(6);
    expect(horsesToDraw({ legionary: 30, artillery: 3 })).toBe(0);
    expect(horsesToDraw({ catapult: 4, galley: 2 }, true)).toBe(0);
    expect(horsesToDraw({ catapult: 4, truck: 5 })).toBe(0);
    expect(handHaulFactor({ catapult: 1 }, true)).toBe(2);
    expect(handHaulFactor({ legionary: 9 }, true), "engines all lost: nothing to haul").toBe(1);
    expect(handHaulFactor({ catapult: 1 }, false)).toBe(1);
  });

  it("limits expeditions and asks more soldiers of later ages", () => {
    setEconomyRulesResolver(() => 3);
    expect([0, 1, 2, 3, 4, 5, 6].map(expeditionSoldiers)).toEqual([3, 3, 5, 8, 12, 16, 20]);
    expect(expeditionLimit()).toBe(3);
  });
});

describe("where a group is on its road", () => {
  const path = findRoute("so-somalia", "et-afar", false)!.path;
  const army = { mission: "move", status: "outbound", units: { warrior: 3 }, originRegionId: path[0]!, targetRegionId: path[path.length - 1]!, path, stops: [], departsMs: 0, arrivesMs: 1000, returnsMs: null, recalledMs: null };

  it("knows the leg going out, and the way back over the same road", () => {
    expect(path.length).toBeGreaterThanOrEqual(2);
    const start = legOf(army, 0)!;
    expect(start).toMatchObject({ behind: path[0], ahead: path[1], back: 0 });
    const end = legOf(army, 1000)!;
    expect(end.ahead).toBe(path[path.length - 1]);
    expect(end.on).toBeCloseTo(0);
    const total = path.slice(1).reduce((a, id, i) => a + distanceKm(path[i]!, id), 0);
    expect(start.on).toBeCloseTo((distanceKm(path[0]!, path[1]!) / total) * 1000);
    // Just home from the target: the target is behind it and the way home ahead.
    const home = legOf({ ...army, status: "returning", returnsMs: 3000 }, 1000)!;
    expect(home.behind).toBe(path[path.length - 1]);
    expect(home.back).toBeCloseTo(0);
  });

  it("a recalled group is where it turned, not at the target", () => {
    const turned = legOf({ ...army, status: "returning", recalledMs: 100, returnsMs: 200 }, 100)!;
    expect(turned.ahead).toBe(path[0]);
    expect(turned.on).toBeCloseTo(100);
  });

  it("says why some groups cannot be redirected", () => {
    expect(redirectBlocked(army)).toBeNull();
    expect(redirectBlocked({ ...army, status: "fighting" })).toMatch(/battle/);
    expect(redirectBlocked({ ...army, units: { cog: 1, warrior: 2 } })).toMatch(/ships/);
    expect(redirectBlocked({ ...army, units: { bomber: 1 } })).toMatch(/aircraft/);
    expect(redirectBlocked({ ...army, stops: [{}] })).toMatch(/collecting/);
    expect(redirectBlocked({ ...army, mission: "relocate" })).toMatch(/capital/);
  });
});
