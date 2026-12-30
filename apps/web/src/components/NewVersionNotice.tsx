import { useEffect, useState, useSyncExternalStore } from "react";
import { checkForNewVersion, getNewVersion, onNewVersion, reloadOnce } from "../api/newVersion.js";

const CHECK_MS = 5 * 60_000;
const IDLE_MS = 10 * 60_000;

/** A half-written chat message or form would be lost by a reload. */
const hasTypedText = () =>
  [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('textarea, input:not([type]), input[type="text"], input[type="email"], input[type="password"]')].some((el) => el.value !== "");

/**
 * After a deploy, an open page is out of date. It says so and offers a refresh; a page nobody has
 * touched for ten minutes refreshes itself, so it is never done under a player who is planning a move.
 */
export function NewVersionNotice() {
  const version = useSyncExternalStore(onNewVersion, getNewVersion, () => null);
  const [dismissed, setDismissed] = useState<string | null>(null);

  useEffect(() => {
    let lastTouch = Date.now();
    let lastCheck = 0;
    const touched = () => {
      lastTouch = Date.now();
    };
    const check = () => {
      lastCheck = Date.now();
      void checkForNewVersion();
    };
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      touched();
      if (Date.now() - lastCheck > 30_000) check();
    };
    const events = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;
    for (const ev of events) window.addEventListener(ev, touched, { passive: true });
    document.addEventListener("visibilitychange", onVisible);
    const timer = setInterval(() => {
      if (Date.now() - lastCheck >= CHECK_MS) check();
      const found = getNewVersion();
      if (found && Date.now() - lastTouch >= IDLE_MS && !hasTypedText()) reloadOnce(found);
    }, 30_000);
    check();
    return () => {
      for (const ev of events) window.removeEventListener(ev, touched);
      document.removeEventListener("visibilitychange", onVisible);
      clearInterval(timer);
    };
  }, []);

  if (!version || dismissed === version) return null;
  return (
    <div role="status" className="fixed left-1/2 top-16 z-[70] flex w-max max-w-[calc(100vw-1.5rem)] -translate-x-1/2 items-center gap-3 rounded-md border border-slate-700 bg-slate-950/95 px-3 py-2 text-sm text-slate-200 shadow-lg">
      <span>The game was updated.</span>
      <button className="btn-ember rounded-md px-3 py-1 text-sm font-semibold" onClick={() => location.reload()}>
        Refresh
      </button>
      <button className="px-1 text-slate-400 hover:text-white" onClick={() => setDismissed(version)}>
        Later
      </button>
    </div>
  );
}
