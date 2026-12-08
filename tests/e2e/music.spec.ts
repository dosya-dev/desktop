import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { musicTest as test, expect, electronAppFor, navigateTo } from "../fixtures";

/**
 * The Music section end to end, against the mock's /api/music/* routes
 * (startMockServer({ music: true })) and the REAL tagged MP3 the mock's /raw
 * serves with Range support: the sidebar entry, Listen now, a song that
 * actually plays through the player bar, the mini player window, and axe on
 * Listen now and on a list page.
 */

// Same rule set and threshold as a11y.spec.ts.
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

async function audit(page: Page, screen: string): Promise<void> {
  await page.waitForTimeout(600);
  // Legacy mode: Electron refuses the blank page the default run opens.
  const results = await new AxeBuilder({ page }).withTags(TAGS).setLegacyMode(true).analyze();
  const blocking = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  const report = blocking.map((v) => ({
    rule: v.id,
    impact: v.impact,
    help: v.help,
    nodes: v.nodes.slice(0, 5).map((n) => `${n.target.join(" ")}: ${n.failureSummary?.split("\n").slice(1).join(" ").trim()}`),
  }));
  expect(report, `axe violations on ${screen}`).toEqual([]);
}

/** Sidebar → Music → Listen now, as a member gets there. */
async function openListenNow(page: Page): Promise<void> {
  await page.getByTestId("nav-music").click();
  await expect(page).toHaveURL(/#\/music\/listen/);
  await expect(page.locator("[data-music-page='listen']")).toBeVisible();
}

test.describe("Music", () => {
  test("sidebar opens Listen now with its three sections", async ({ appPage }) => {
    await expect(appPage.getByTestId("nav-music")).toBeVisible();
    await openListenNow(appPage);

    await expect(appPage.getByRole("heading", { level: 1, name: "Listen now" })).toBeVisible();
    // Jump back in: the playlist played lately.
    await expect(appPage.locator("[data-jump='mlist_night']")).toContainText("Night Drive");
    // Albums in your workspace: the member-made album, then the tag album.
    await expect(appPage.locator("[data-section='workspace-albums']")).toContainText("Signal Hills");
    // Recently played: both songs, by their tag titles.
    await expect(appPage.locator("[data-recent-song='file_audio']")).toContainText("Midnight Ferry");
    await expect(appPage.locator("[data-recent-song='file_audio_2']")).toContainText("Harbour Static");

    // The sidebar child row marks where we are.
    await expect(appPage.getByTestId("nav-music-listen")).toHaveAttribute("aria-current", "page");
  });

  test("plays a song: the player bar shows its title and the progress moves", async ({ appPage }) => {
    await openListenNow(appPage);
    await expect(appPage.locator("[data-player-bar]")).toHaveCount(0);

    await appPage.getByRole("button", { name: "Play Midnight Ferry" }).click();

    const bar = appPage.locator("[data-player-bar]");
    await expect(bar).toBeVisible();
    await expect(bar.getByTestId("player-title")).toHaveText("Midnight Ferry");
    await expect(bar.getByTestId("player-toggle")).toHaveAttribute("aria-label", "Pause");

    // Polled, never slept: the seek bar's value only grows while the song plays.
    const seek = bar.getByTestId("player-seek");
    await expect(seek).toBeEnabled({ timeout: 20_000 });
    await expect
      .poll(async () => Number(await seek.inputValue()), { timeout: 20_000 })
      .toBeGreaterThan(0.5);
    await expect(seek).toHaveAttribute("aria-valuetext", /^0:0\d of 0:1[12]$/);

    // The row playing is marked as current on the page too.
    await expect(appPage.locator("[data-recent-song='file_audio']")).toHaveAttribute("aria-current", "true");

    // Pause stops the clock.
    await bar.getByTestId("player-toggle").click();
    await expect(bar.getByTestId("player-toggle")).toHaveAttribute("aria-label", "Play");
  });

  test("opens the mini player window, which follows the song", async ({ appPage }) => {
    await openListenNow(appPage);
    await appPage.getByRole("button", { name: "Play Midnight Ferry" }).click();
    const bar = appPage.locator("[data-player-bar]");
    await expect(bar.getByTestId("player-title")).toHaveText("Midnight Ferry");

    const app = electronAppFor(appPage);
    const [mini] = await Promise.all([
      app.waitForEvent("window"),
      bar.getByTestId("open-mini-player").click(),
    ]);
    await mini.waitForLoadState("domcontentloaded");
    expect(mini.url()).toMatch(/#\/mini$/);

    await expect(mini.getByTestId("mini-title")).toHaveText("Midnight Ferry", { timeout: 15_000 });
    await expect(mini.getByTestId("mini-artist")).toHaveText("Neon Aviary");
    await expect(mini.getByTestId("mini-duration")).toHaveText(/^0:1[12]$/, { timeout: 15_000 });

    // A second open focuses the same window rather than making another.
    await bar.getByTestId("open-mini-player").click();
    await appPage.waitForTimeout(500);
    expect(app.windows().filter((w) => w.url().endsWith("#/mini"))).toHaveLength(1);

    // The mini window drives the player in the main window.
    await expect(mini.getByTestId("mini-toggle")).toHaveAttribute("aria-label", "Pause");
    await mini.getByTestId("mini-toggle").click();
    await expect(bar.getByTestId("player-toggle")).toHaveAttribute("aria-label", "Play");
  });

  test("axe: Listen now", async ({ appPage }) => {
    await openListenNow(appPage);
    await expect(appPage.locator("[data-recent-song='file_audio']")).toBeVisible();
    await audit(appPage, "Music Listen now");
  });

  test("axe: a list page, with the player bar up", async ({ appPage }) => {
    await openListenNow(appPage);
    await appPage.locator("[data-jump='mlist_night']").click();
    await expect(appPage).toHaveURL(/#\/music\/lists\/mlist_night/);
    await expect(appPage.getByRole("heading", { level: 1, name: "Night Drive" })).toBeVisible();
    await expect(appPage.getByText("Harbour Static").first()).toBeVisible();

    await appPage.locator("[data-action='play']").click();
    await expect(appPage.locator("[data-player-bar]").getByTestId("player-title")).toHaveText("Midnight Ferry");
    await audit(appPage, "Music list page");
  });

  test("an album list page passes axe", async ({ appPage }) => {
    await navigateTo(appPage, "/music/lists/mlist_hills");
    await expect(appPage.getByRole("heading", { level: 1, name: "Signal Hills" })).toBeVisible();
    await expect(appPage.getByText("Midnight Ferry").first()).toBeVisible();
    await audit(appPage, "Music album page");
  });
});
