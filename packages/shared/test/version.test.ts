import { describe, expect, it } from "vitest";
import { isBenignBrowserNotice, isBrowserExtensionNoise, isNewerVersion, shouldReloadForNewVersion } from "../src/types/version.js";

// 2026-10-20: a phone left on Silent Vanguard on build 1.33 polled a 1.4x server whose armies could be
// "fighting"; every state poll failed to parse until the player reloaded by hand.
describe("shouldReloadForNewVersion", () => {
  it("reloads a stale page once when the server runs a newer build", () => {
    expect(shouldReloadForNewVersion("1.33", "1.41", null)).toBe(true);
  });

  it("does not reload again for the same server version (no loop on a real schema bug)", () => {
    expect(shouldReloadForNewVersion("1.33", "1.41", "1.41")).toBe(false);
  });

  it("reloads again when yet another build has gone out since", () => {
    expect(shouldReloadForNewVersion("1.41", "1.42", "1.41")).toBe(true);
  });

  it("never reloads when the versions match or the server's is unknown", () => {
    expect(shouldReloadForNewVersion("1.52", "1.52", null)).toBe(false);
    expect(shouldReloadForNewVersion("1.52", null, null)).toBe(false);
    expect(shouldReloadForNewVersion("1.52", "", null)).toBe(false);
  });
});

describe("isNewerVersion", () => {
  it("compares by number, not by text", () => {
    expect(isNewerVersion("1.99", "1.247")).toBe(true);
    expect(isNewerVersion("1.247", "1.99")).toBe(false);
    expect(isNewerVersion("1.247", "2.0")).toBe(true);
  });

  it("is false for the same, an unknown or a development version", () => {
    expect(isNewerVersion("1.247", "1.247")).toBe(false);
    expect(isNewerVersion("1.247", null)).toBe(false);
    expect(isNewerVersion("1.247", "0.dev")).toBe(false);
  });
});

describe("isBrowserExtensionNoise", () => {
  it("drops an extension's own messaging failure (iPhone Safari, 2026-10-21)", () => {
    expect(isBrowserExtensionNoise("Invalid call to runtime.sendMessage(). Tab not found.")).toBe(true);
    expect(isBrowserExtensionNoise("boom", "Error: boom\n    at x (safari-web-extension://ABC/content.js:1:2)")).toBe(true);
    expect(isBrowserExtensionNoise("boom", "Error: boom\n    at x (chrome-extension://abc/inject.js:1:2)")).toBe(true);
  });

  it("drops an error thrown from a Safari app extension's bundle on disk (PayPal Honey on a Mac, 2026-11-17)", () => {
    expect(isBrowserExtensionNoise("UnavailableError", "v@file:///Applications/PayPal%20Honey.app/Contents/PlugIns/Extension.appex/Contents/Resources/Honey.safariextension/h0.js:135:840407")).toBe(true);
    expect(isBrowserExtensionNoise("UnavailableError", "v@https://lastthaw.com/assets/index.js:135:840407")).toBe(false);
  });

  it("keeps the game's own errors", () => {
    expect(isBrowserExtensionNoise("armies.24.status: Invalid option", "Error\n    at K (https://lastthaw.com/assets/index.js:64:41966)")).toBe(false);
    expect(isBrowserExtensionNoise("Cannot read properties of undefined (reading 'units')")).toBe(false);
  });
});

describe("isBenignBrowserNotice", () => {
  it("drops the ResizeObserver loop notice (Chrome on the landing page, 2026-10-22)", () => {
    expect(isBenignBrowserNotice("ResizeObserver loop completed with undelivered notifications.")).toBe(true);
    expect(isBenignBrowserNotice("ResizeObserver loop limit exceeded")).toBe(true);
  });

  it("keeps real errors that merely mention ResizeObserver", () => {
    expect(isBenignBrowserNotice("ResizeObserver is not defined")).toBe(false);
    expect(isBenignBrowserNotice("Cannot read properties of null (reading 'clientWidth')")).toBe(false);
  });
});
