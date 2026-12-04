import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { test, guestTest, expect, navigateTo } from "../fixtures";

/**
 * axe-core over the main screens, in the states a keyboard or screen reader
 * user actually meets them: a list and a grid, a context menu, a dialog.
 *
 * Fails on serious and critical violations of WCAG 2.0/2.1/2.2 A and AA.
 * colour-contrast is the one rule left out: the colour tokens are being
 * reworked on their own branch (feat/a11y-tokens), and this spec
 * would only pin today's palette. Turn it back on once that lands.
 */
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const DISABLED = ["color-contrast"];

async function audit(page: Page, screen: string): Promise<void> {
  // Let queries settle and entry animations finish before taking the snapshot.
  await page.waitForTimeout(600);
  // Legacy mode: the default run collects frame results in a fresh blank
  // page, and Electron refuses to open one (Target.createTarget: Not supported).
  const results = await new AxeBuilder({ page })
    .withTags(TAGS)
    .disableRules(DISABLED)
    .setLegacyMode(true)
    .analyze();
  const blocking = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  const report = blocking.map((v) => ({
    rule: v.id,
    impact: v.impact,
    help: v.help,
    nodes: v.nodes.slice(0, 5).map((n) => `${n.target.join(" ")}: ${n.failureSummary?.split("\n").slice(1).join(" ").trim()}`),
  }));
  expect(report, `axe violations on ${screen}`).toEqual([]);
}

guestTest.describe("Accessibility (signed out)", () => {
  guestTest("login", async ({ appPage }) => {
    await navigateTo(appPage, "/login");
    await expect(appPage.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
    await audit(appPage, "login");
  });
});

test.describe("Accessibility (signed in)", () => {
  test("dashboard", async ({ appPage }) => {
    await navigateTo(appPage, "/dashboard");
    await audit(appPage, "dashboard");
  });

  test("files: list view", async ({ appPage }) => {
    await navigateTo(appPage, "/files");
    await expect(appPage.getByText("Project Report.pdf")).toBeVisible();
    await appPage.getByRole("button", { name: "List view" }).click();
    await audit(appPage, "files list view");
  });

  test("files: grid view", async ({ appPage }) => {
    await navigateTo(appPage, "/files");
    await expect(appPage.getByText("Project Report.pdf")).toBeVisible();
    await appPage.getByRole("button", { name: "Grid view" }).click();
    await expect(appPage.getByRole("button", { name: "Grid view" })).toHaveAttribute("aria-pressed", "true");
    await audit(appPage, "files grid view");
  });

  test("files: context menu open", async ({ appPage }) => {
    await navigateTo(appPage, "/files");
    await appPage.getByText("Project Report.pdf").click({ button: "right" });
    await expect(appPage.getByRole("menu")).toBeVisible();
    await audit(appPage, "files context menu");
  });

  test("files: dialog open", async ({ appPage }) => {
    await navigateTo(appPage, "/files");
    await expect(appPage.getByText("Project Report.pdf")).toBeVisible();
    await appPage.getByRole("button", { name: "New", exact: true }).click();
    await appPage.getByRole("menuitem", { name: "Folder", exact: true }).click();
    await expect(appPage.getByRole("dialog")).toBeVisible();
    await audit(appPage, "files new folder dialog");
  });

  test("sync", async ({ appPage }) => {
    await navigateTo(appPage, "/sync");
    await audit(appPage, "sync");
  });

  test("upload", async ({ appPage }) => {
    await navigateTo(appPage, "/upload");
    await audit(appPage, "upload");
  });

  test("settings", async ({ appPage }) => {
    await navigateTo(appPage, "/settings");
    await audit(appPage, "settings");
  });

  test("profile", async ({ appPage }) => {
    await navigateTo(appPage, "/profile");
    await audit(appPage, "profile");
  });

  test("LAN transfer", async ({ appPage }) => {
    await navigateTo(appPage, "/lan-transfer");
    await audit(appPage, "LAN transfer");
  });

  test("search", async ({ appPage }) => {
    await navigateTo(appPage, "/search?q=report");
    await audit(appPage, "search");
  });

  test("activity", async ({ appPage }) => {
    await navigateTo(appPage, "/activity");
    await audit(appPage, "activity");
  });

  test("team", async ({ appPage }) => {
    await navigateTo(appPage, "/team");
    await expect(appPage.getByText("test@dosya.dev").first()).toBeVisible();
    await audit(appPage, "team");
  });
});
