import { unitById } from "../config/ages.js";

/** Names that are already a plural: "12 Infantry", never "12 Infantrys". */
const SAME_PLURAL = new Set(["militia", "cavalry", "infantry", "artillery"]);

/** The plural of a unit's name, in the case it was given: Longbowman, Longbowmen; legionary, legionaries; Cavalry, Cavalry. */
export function pluralName(name: string): string {
  const low = name.toLowerCase();
  if (SAME_PLURAL.has(low) || low.endsWith("s")) return name;
  if (low.endsWith("man")) return `${name.slice(0, -2)}en`;
  if (low === "ballista") return `${name}e`;
  if (/[^aeiou]y$/.test(low)) return `${name.slice(0, -1)}ies`;
  return `${name}s`;
}

/** A unit's name for a count of it: one Longbowman, two Longbowmen. */
export function unitName(id: string, n: number): string {
  const name = unitById.get(id)?.name ?? id;
  return n === 1 ? name : pluralName(name);
}
