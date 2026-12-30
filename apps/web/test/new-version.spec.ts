import { test, expect, type Page } from "@playwright/test";

/** A page left open across a deploy (2026-12-29: "unknown tech" on Heavy plow, renamed by the update). */
async function open(page: Page, version: string) {
  let loads = 0;
  page.on("load", () => (loads += 1));
  await page.clock.install();
  await page.route("**/api/health", (r) => r.fulfill({ json: { ok: true, serverTime: new Date().toISOString(), version, devTools: false } }));
  await page.goto("/login");
  await expect(page.locator('input[type="password"]')).toBeVisible();
  return () => loads;
}
const notice = (page: Page) => page.getByText("The game was updated.");

test("an outdated page offers a refresh, and refreshes itself once when idle", async ({ page }) => {
  const loads = await open(page, "99.0");
  await expect(notice(page)).toBeVisible();
  const box = (await page.getByRole("status").filter({ hasText: "updated" }).boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await page.clock.runFor(9 * 60_000);
  expect(loads()).toBe(1);
  await page.clock.runFor(2 * 60_000);
  await expect.poll(loads).toBe(2);
  await expect(notice(page)).toBeVisible();
  await page.clock.runFor(15 * 60_000);
  await page.waitForTimeout(500);
  expect(loads()).toBe(2);
});

test("typed text is never thrown away", async ({ page }) => {
  const loads = await open(page, "99.0");
  await page.locator('input[type="password"]').fill("half-typed");
  await page.clock.runFor(15 * 60_000);
  await page.waitForTimeout(500);
  expect(loads()).toBe(1);
});

test("an up-to-date page says nothing", async ({ page }) => {
  await open(page, "0.1");
  await page.clock.runFor(6 * 60_000);
  await expect(notice(page)).toHaveCount(0);
});

test("a request an outdated page gets wrong says to refresh", async ({ page }) => {
  await open(page, "99.0");
  await page.route("**/api/auth/login", (r) => r.fulfill({ status: 400, json: { error: "unknown tech" } }));
  await page.locator('input[type="email"]').fill("a@example.com");
  await page.locator('input[type="password"]').fill("long-enough-password");
  await page.locator('input[type="password"]').press("Enter");
  await expect(page.getByText("Refresh the page and try again.")).toBeVisible();
});
