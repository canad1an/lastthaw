import { describe, expect, it } from "vitest";
import { pluralName, UNITS, unitName } from "../src/index.js";

describe("unit names in the plural", () => {
  it("gives the English plural", () => {
    expect(["Longbowman", "Rifleman", "Swordsman", "Legionary", "Cavalry", "Infantry", "Artillery", "Galley", "Ballista", "Truck", "longbowman"].map(pluralName)).toEqual(["Longbowmen", "Riflemen", "Swordsmen", "Legionaries", "Cavalry", "Infantry", "Artillery", "Galleys", "Ballistae", "Trucks", "longbowmen"]);
    expect(unitName("longbowman", 1)).toBe("Longbowman");
    expect(unitName("longbowman", 0)).toBe("Longbowmen");
  });
  it("never makes a wrong one for any unit in the game", () => {
    for (const u of UNITS) expect(pluralName(u.name), u.name).not.toMatch(/mans$|[^aeiou]ys$|ss$/);
  });
});
