import { healthResponse, isNewerVersion } from "@lastthaw/shared";
import { APP_VERSION } from "../version.js";

/** Remembers, per tab, the server version the page last reloaded itself for, so it can never loop. */
export const RELOADED_FOR = "lt_reloaded_for";

let newVersion: string | null = null;
const listeners = new Set<() => void>();

/** The later version the server runs, or null while this page is up to date as far as it knows. */
export const getNewVersion = () => newVersion;

export function onNewVersion(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Asks the server for its version; true when it is later than this page's. */
export async function checkForNewVersion(): Promise<boolean> {
  try {
    const health = healthResponse.safeParse(await fetch("/api/health", { cache: "no-store" }).then((r) => r.json()));
    const found = health.success && isNewerVersion(APP_VERSION, health.data.version) ? health.data.version : null;
    if (found !== newVersion) {
      newVersion = found;
      listeners.forEach((fn) => fn());
    }
  } catch {
    // Offline or mid-deploy: keep what we knew.
  }
  return newVersion !== null;
}

/** Reloads into the new version, at most once per version. */
export function reloadOnce(version: string): void {
  try {
    if (sessionStorage.getItem(RELOADED_FOR) === version) return;
    sessionStorage.setItem(RELOADED_FOR, version);
  } catch {
    return; // Without the memory of having reloaded, it could loop: leave it to the player.
  }
  location.reload();
}
