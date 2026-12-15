import { describe, expect, it } from "vitest";
import { balance, findRoute } from "@lastthaw/shared";
import { neediestFor } from "../src/sim/trade.js";

type Stores = Map<string, { stock: Record<string, number>; cap: Record<string, number> }>;
const cap = { food: 1000, wood: 1000, stone: 1000 };
const at = (food: number, wood: number, stone: number) => ({ stock: { food, wood, stone }, cap: { ...cap } });

describe("overflow to the neediest region", () => {
  it("picks the emptiest region of the goods sent, cut to what fits there", () => {
    expect(findRoute("so-somalia", "ke-north-eastern", false)).not.toBeNull();
    expect(findRoute("so-somalia", "et-afar", false)).not.toBeNull();
    const stores: Stores = new Map([
      ["so-somalia", at(1000, 1000, 0)],
      ["ke-north-eastern", at(100, 900, 0)],
      ["et-afar", at(300, 300, 1000)],
    ]);
    // Food and wood overflow: Afar is 30% full of them on average; North Eastern, at 50%, is too full to take any.
    const pick = neediestFor("so-somalia", { food: 500, wood: 500 }, stores);
    expect(pick).toEqual({ dest: "et-afar", cargo: { food: 500, wood: 500 } });
    // Only wood: North Eastern has room for 100 of it, Afar for 700. Afar is emptier and takes it all.
    expect(neediestFor("so-somalia", { wood: 500 }, stores)).toEqual({ dest: "et-afar", cargo: { wood: 500 } });
    // Only food: North Eastern (10% full) has 900 room; the load is sent whole.
    expect(neediestFor("so-somalia", { food: 500 }, stores)).toEqual({ dest: "ke-north-eastern", cargo: { food: 500 } });
  });

  it("sends only what fits, and nothing to regions at least half full", () => {
    const tight: Stores = new Map([
      ["so-somalia", at(1000, 0, 0)],
      ["ke-north-eastern", { stock: { food: 40, wood: 0, stone: 0 }, cap: { food: 200, wood: 200, stone: 200 } }],
    ]);
    expect(neediestFor("so-somalia", { food: 500 }, tight)).toEqual({ dest: "ke-north-eastern", cargo: { food: 160 } });
    const full: Stores = new Map([
      ["so-somalia", at(1000, 0, 0)],
      ["ke-north-eastern", at(balance.trade.neediestBelow * 1000, 0, 0)],
    ]);
    expect(neediestFor("so-somalia", { food: 500 }, full)).toBeNull();
  });

  it("never sends to a region it cannot reach by land", () => {
    // Japan is an island: no land route from Somalia, however empty it is.
    const stores: Stores = new Map([
      ["so-somalia", at(1000, 0, 0)],
      ["jp-japan", at(0, 0, 0)],
    ]);
    expect(findRoute("so-somalia", "jp-japan", false)).toBeNull();
    expect(neediestFor("so-somalia", { food: 500 }, stores)).toBeNull();
  });
});
