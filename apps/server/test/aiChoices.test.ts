import { describe, expect, it } from "vitest";
import { allRegions, balance, buildingById, buildingSeconds, freezeDayForLatitude } from "@lastthaw/shared";

process.env.DATABASE_URL ??= "postgres://lastthaw:lastthaw@localhost:5432/lastthaw";
process.env.SESSION_SECRET ??= "test-secret-test-secret-test-secret";

const { paysTribute, tributeDemand, wonderCanFinish, worthConquering } = await import("../src/sim/ai.js");

/** The choices an AI tribe makes that the match of 2026-12-02 (Cold Ember) showed going wrong. */
describe("AI choices", () => {
  it("pays a tribute demand it can carry, even after spending some of the stock it was sized on", () => {
    const stock = 20_000;
    const demand = tributeDemand({ wood: stock }, "wood");
    expect(paysTribute(stock, demand, 1)).toBe(true);
    // Half the wood went on a build before the answer: still payable, where the old bar of a tenth refused it.
    expect(demand).toBeGreaterThan((stock / 2) * 0.1);
    expect(paysTribute(stock / 2, demand, 1)).toBe(true);
    // The smallest demand is payable by a tribe holding a few hundred.
    expect(paysTribute(balance.ai.tributeMin / balance.ai.tributePayShare, balance.ai.tributeMin, 1)).toBe(true);
    // Not with nothing, not when it would take most of the store, and never by the proud.
    expect(paysTribute(0, 0, 1)).toBe(false);
    expect(paysTribute(1000, 1000 * balance.ai.tributePayShare + 1, 1)).toBe(false);
    expect(paysTribute(stock, demand, 1.3)).toBe(false);
  });

  it("conquers only land the ice leaves alone for a while", () => {
    const freeze = (id: string) => freezeDayForLatitude(Math.abs(allRegions().find((r) => r.id === id)!.lat));
    const never = allRegions().find((r) => freezeDayForLatitude(Math.abs(r.lat)) === null)!;
    const mid = allRegions().find((r) => {
      const d = freezeDayForLatitude(Math.abs(r.lat));
      return d !== null && d >= 15 && d <= 25;
    })!;
    const day = freeze(mid.id)!;
    const margin = balance.ai.conquerIceMarginDays;
    expect(worthConquering(never.id, balance.match.lengthDays - 1)).toBe(true);
    expect(worthConquering(mid.id, day - margin - 1)).toBe(true);
    expect(worthConquering(mid.id, day - margin)).toBe(false);
    expect(worthConquering(mid.id, day - 1)).toBe(false);
    expect(worthConquering("no-such-region", 1)).toBe(false);
  });

  it("starts the wonder only while there is time to finish it", () => {
    const days = buildingSeconds(buildingById.get(balance.win.wonderBuilding)!, 1) / 86400;
    expect(wonderCanFinish(balance.match.lengthDays - 10)).toBe(true);
    expect(wonderCanFinish(days + 0.5)).toBe(true);
    expect(wonderCanFinish(days)).toBe(false);
    // Cold Ember: begun with 0.7 of a day left.
    expect(wonderCanFinish(0.7)).toBe(false);
  });
});
