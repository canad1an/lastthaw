import { test, expect, request as playwrightRequest, type Page, type APIRequestContext } from "@playwright/test";
import postgres from "postgres";
import { regionById } from "@lastthaw/shared";

/**
 * The match page on phones: every screen must fit the width of the device. A screen that is wider than
 * the viewport scrolls sideways and hides its right edge, which is exactly the bug a desktop check misses.
 *
 * Each device profile gets its own account and match, made through the API and removed afterwards.
 */
const API = "http://localhost:3000";
const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://lastthaw:lastthaw@localhost:5432/lastthaw";
const PASSWORD = "phone-check-pass-1";

interface Fixture {
  email: string;
  matchId: string;
  slug: string;
}

async function makeFixture(project: string): Promise<Fixture> {
  const stamp = Date.now().toString(36);
  const email = `pw-${project}-${stamp}@example.test`;
  const api: APIRequestContext = await playwrightRequest.newContext({ baseURL: API });
  const reg = await api.post("/api/auth/register", { data: { email, password: PASSWORD, displayName: `Phone ${project} ${stamp}`.slice(0, 24) } });
  if (reg.status() !== 201) throw new Error(`register: ${reg.status()} ${await reg.text()}`);
  // The beta gate: the account is verified and approved straight in the database, as the admin page would do.
  const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
  try {
    await sql`update users set email_verified_at = now(), approved_at = now() where email = ${email}`;
  } finally {
    await sql.end();
  }
  const created = await api.post("/api/matches", { data: { name: `Phone check ${project} ${stamp}`, speed: 180, startsInMinutes: 60, kind: "private", aiFillTo: 6, aiDifficulty: "easy" } });
  if (created.status() !== 201) throw new Error(`create match: ${created.status()} ${await created.text()}`);
  const { id: matchId } = (await created.json()) as { id: string };
  const joined = await api.post(`/api/matches/${matchId}/join`, { data: {} });
  if (![200, 201].includes(joined.status())) throw new Error(`join: ${joined.status()} ${await joined.text()}`);
  const started = await api.post(`/api/matches/${matchId}/dev/start`, { data: {} });
  if (started.status() !== 200) throw new Error(`start: ${started.status()} ${await started.text()} (the API needs DEV_TOOLS=true)`);
  const list = (await (await api.get("/api/matches")).json()) as Array<{ id: string; slug?: string }>;
  const slug = list.find((m) => m.id === matchId)?.slug || matchId;
  await api.dispose();
  return { email, matchId, slug };
}

async function dropFixture(f: Fixture): Promise<void> {
  const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
  try {
    await sql`delete from matches where id = ${f.matchId}::uuid`;
    await sql`delete from users where email = ${f.email}`;
  } finally {
    await sql.end();
  }
}

/** The three things that must hold on every phone screen: no sideways scroll, the tab bar on screen, nothing clipped at the right edge. */
async function expectFits(page: Page, label: string) {
  const viewport = page.viewportSize()!;
  const m = await page.evaluate(() => {
    const doc = document.documentElement;
    const body = document.body;
    const screen = document.querySelector<HTMLElement>("[data-phone-screen] [data-phone-body]");
    return {
      doc: doc.scrollWidth - doc.clientWidth,
      body: body.scrollWidth - body.clientWidth,
      screen: screen ? screen.scrollWidth - screen.clientWidth : 0,
      screenRight: screen ? screen.getBoundingClientRect().right : 0,
    };
  });
  expect.soft(m.doc, `${label}: the page scrolls sideways by ${m.doc}px`).toBeLessThanOrEqual(0);
  expect.soft(m.body, `${label}: the body scrolls sideways by ${m.body}px`).toBeLessThanOrEqual(0);
  expect.soft(m.screen, `${label}: the screen scrolls sideways by ${m.screen}px`).toBeLessThanOrEqual(0);
  if (m.screenRight) expect.soft(m.screenRight, `${label}: the screen runs past the right edge`).toBeLessThanOrEqual(viewport.width + 1);
  const bar = page.getByRole("navigation", { name: "Game sections" });
  await expect(bar, `${label}: the tab bar is missing`).toBeVisible();
  const box = await bar.boundingBox();
  expect.soft(box && box.y + box.height, `${label}: the tab bar sits below the viewport`).toBeLessThanOrEqual(viewport.height + 1);
  expect.soft(box && box.x + box.width, `${label}: the tab bar runs past the right edge`).toBeLessThanOrEqual(viewport.width + 1);
  await page.screenshot({ path: `test-results/phone/${test.info().project.name}-${label}.png` });
}

/** Go back one screen with the header's arrow. */
async function back(page: Page) {
  await page.getByRole("button", { name: "Back" }).first().click();
}

test.describe("the match page on a phone", () => {
  let f: Fixture;
  test.beforeAll(async ({}, info) => {
    f = await makeFixture(info.project.name);
  });
  test.afterAll(async () => {
    if (f) await dropFixture(f);
  });

  test("every screen fits the width of the phone", async ({ page }, info) => {
    // In through the real login form.
    await page.goto("/login");
    await page.getByLabel("Email").fill(f.email);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByLabel("Password").press("Enter");
    await page.waitForURL(/\/matches/);
    await page.goto(`/match/${f.slug}`);
    // The first-visit guide covers the map; close it.
    const go = page.getByRole("button", { name: "Let's go" });
    await go.waitFor({ state: "visible", timeout: 20_000 });
    await go.click();
    await expectFits(page, "map");

    // The current match stays in the top bar on a phone, without opening the menu.
    await expect(page.getByRole("link", { name: /^Play · / }).first()).toBeVisible();

    // The region screen and each of its tabs.
    await page.getByRole("button", { name: "Region" }).click();
    await expect(page.getByRole("button", { name: "Back" })).toBeVisible();
    await page.waitForTimeout(500);
    await expectFits(page, "region-overview");
    for (const tab of ["build", "train", "units"]) {
      await page.getByRole("button", { name: tab, exact: true }).click();
      await expectFits(page, `region-${tab}`);
    }
    // Picking a target drops to the map and comes back to the units tab with the pick made.
    await page.getByRole("button", { name: "Pick target" }).click();
    await expect(page.getByText("Tap a region to target it")).toBeVisible();
    await expectFits(page, "picking");
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("button", { name: "Pick target" })).toBeVisible();
    await back(page);
    await expect(page.getByRole("button", { name: "Back" })).toHaveCount(0);

    // The two tabs with a screen of their own.
    for (const tab of ["Empire", "Research"]) {
      await page.getByRole("button", { name: tab }).click();
      await expectFits(page, tab.toLowerCase());
      await back(page);
    }

    // Everything behind More, and Back returns to the grid each time.
    await page.getByRole("button", { name: "More" }).click();
    await expectFits(page, "menu");
    const grid = page.locator("[data-phone-screen] [data-phone-body] button");
    const labels = (await grid.allInnerTexts()).map((t) => t.split("\n")[0]!.trim());
    expect(labels.length, "the menu grid is empty").toBeGreaterThan(5);
    for (const label of labels) {
      // A freshly opened screen ignores taps for a moment (so the opening tap cannot land on it); give it that moment.
      await page.waitForTimeout(500);
      await grid.filter({ hasText: new RegExp(`^${label}`) }).first().click({ timeout: 15_000 });
      await expect(page.locator("[data-phone-title]")).not.toHaveText("Menu");
      await expectFits(page, `menu-${label.toLowerCase().replace(/[^a-z]+/g, "-")}`);
      await back(page);
      await expect(page.locator("[data-phone-title]")).toHaveText("Menu");
    }
    await back(page);
    await expect(page.getByRole("button", { name: "Back" })).toHaveCount(0);
    info.annotations.push({ type: "device", description: `${info.project.name} ${page.viewportSize()!.width}x${page.viewportSize()!.height}` });
  });

  test("picking a target keeps the mission and units, and settlers bound for a conquered region get a choice", async ({ page }, info) => {
    // A conquered region next to the capital, held by the player, and settlers at home.
    const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    let staging = "";
    try {
      const [me] = await sql<{ id: string; capital: string }[]>`select p.id, p.capital_region_id as capital from players p join users u on u.id = p.user_id where p.match_id = ${f.matchId}::uuid and u.email = ${f.email}`;
      staging = regionById(me!.capital)!.neighbors[0]!;
      await sql`update match_regions set units = '{"settler": 8}'::jsonb, pop_soldiers = 8, food = 5000 where match_id = ${f.matchId}::uuid and region_id = ${me!.capital}`;
      await sql`delete from match_regions where match_id = ${f.matchId}::uuid and region_id = ${staging}`;
      await sql`insert into match_regions (match_id, region_id, owner_player_id, conquered, pop_workers, pop_occupiers, pop_soldiers, units, food, loyalty, assignment, settled_at)
        select match_id, ${staging}, owner_player_id, true, 80, 10, 6, '{"settler": 6}'::jsonb, 5000, 0.8, assignment, settled_at from match_regions where match_id = ${f.matchId}::uuid and region_id = ${me!.capital}`;
    } finally {
      await sql.end();
    }
    await page.addInitScript(() => localStorage.clear());
    await page.goto("/login");
    await page.getByLabel("Email").fill(f.email);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByLabel("Password").press("Enter");
    await page.waitForURL(/\/matches/);
    await page.goto(`/match/${f.slug}`);
    const go = page.getByRole("button", { name: "Let's go" });
    await go.waitFor({ state: "visible", timeout: 20_000 });
    await go.click();
    await page.getByRole("button", { name: "Region" }).click();
    await page.waitForTimeout(500);
    await page.getByRole("button", { name: "units", exact: true }).click();

    // The map reads presses, not clicks. The press is sent to the region itself, wherever the map is scrolled or zoomed to.
    const tapMap = async (id: string) => {
      await page.locator(`[data-region="${id}"]`).first().evaluate((el) => {
        el.setPointerCapture = () => {};
        const at = { bubbles: true, pointerId: 1, isPrimary: true, clientX: 100, clientY: 200 };
        el.dispatchEvent(new PointerEvent("pointerdown", at));
        el.dispatchEvent(new PointerEvent("pointerup", at));
      });
      await page.waitForTimeout(500);
    };
    const tapRegion = async (id: string) => {
      await expect(page.getByText("Tap a region to target it")).toBeVisible();
      await tapMap(id);
    };
    // Conquer stays Conquer, with the units already chosen, once the target is picked on the map.
    await page.getByRole("button", { name: "Conquer", exact: true }).click();
    await page.getByRole("button", { name: "0/8" }).click();
    await page.getByRole("button", { name: "Pick target" }).click();
    await tapRegion(staging);
    await expect(page.getByRole("button", { name: "Conquer", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("button", { name: "Raid", exact: true })).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByRole("button", { name: "8/8" })).toBeVisible();
    await expect(page.getByRole("radio")).toHaveCount(0);

    // Move, the same, and now the settlers' choice: occupiers unless told otherwise.
    await page.getByRole("button", { name: "Move", exact: true }).click();
    await page.getByRole("button", { name: "Pick target" }).click();
    await tapRegion(staging);
    await expect(page.getByRole("button", { name: "Move", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("radio", { name: /Become occupiers/ })).toBeChecked();
    await page.getByRole("radio", { name: /Stay as settlers/ }).check();
    await page.getByRole("radio", { name: /Stay as settlers/ }).scrollIntoViewIfNeeded();
    await expectFits(page, "send-settlers-choice");
    const sent = page.waitForRequest((r) => r.url().endsWith("/send") && r.method() === "POST");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    expect((await sent).postDataJSON()).toMatchObject({ mission: "move", targetRegionId: staging, units: { settler: 8 }, settlersStay: true });

    // On the road, they can be sent to another region of the player's: the picker fits, and the order goes through.
    await page.getByRole("button", { name: "More" }).click();
    await page.waitForTimeout(500);
    await page.getByRole("button", { name: "Activity" }).click();
    await page.getByRole("button", { name: "Go to another region of mine" }).first().click({ timeout: 15_000 });
    await expect(page.getByLabel("Go to", { exact: true })).toContainText("(capital) · nearest");
    await page.getByLabel("Go to", { exact: true }).scrollIntoViewIfNeeded();
    await expectFits(page, "send-elsewhere");
    const turned = page.waitForResponse((r) => r.url().endsWith("/redirect"));
    await page.getByRole("button", { name: "Go", exact: true }).click();
    expect((await turned).status()).toBe(200);
    await expect(page.getByLabel("Go to", { exact: true })).toHaveCount(0);
    await back(page);

    // The conquered region's own Units tab: its occupiers, the warning, and both conversions.
    await back(page);
    await tapMap(staging);
    await page.getByRole("button", { name: "units", exact: true }).click();
    const box = page.getByRole("region", { name: "Occupiers" });
    await expect(box).toContainText("10 of 10 needed");
    await expect(box).toContainText("lowers the loyalty target");
    await expectFits(page, "occupiers");
    await box.getByRole("button", { name: "Occupiers to settlers" }).click();
    await expect(box).toContainText("5 of 10 needed");
    await box.getByRole("button", { name: "Settlers to occupiers" }).click();
    await expect(box).toContainText("10 of 10 needed");
    info.annotations.push({ type: "region", description: staging });
  });
});
