import fs from "node:fs";
import path from "node:path";
import { test, expect, navigateTo, resizeWindow, electronAppFor } from "../fixtures";
import { switchLanguage } from "../helpers/i18n-sweep";

// German covers wrapping, Arabic covers RTL, and English guards the shared layout.
for (const lang of ["en", "de", "ar"] as const) {
  test(`${lang}: sync setup keeps its title and actions inside the minimum window`, async ({ appPage: page }, testInfo) => {
    const messages = JSON.parse(fs.readFileSync(path.join(__dirname, `../../src/i18n/messages/${lang}.json`), "utf8"));
    if (lang !== "en") await switchLanguage(page, lang);
    await navigateTo(page, "/sync");
    await electronAppFor(page).evaluate(({ ipcMain }) => {
      ipcMain.removeHandler("sync:pick-local-folder");
      ipcMain.handle("sync:pick-local-folder", () => ({ path: "/Users/test/Project" }));
      ipcMain.removeHandler("sync:estimate-local-folder");
      ipcMain.handle("sync:estimate-local-folder", () => ({ files: 20, folders: 2, truncated: false }));
    });
    await page.getByRole("button", { name: messages["sync.action.addSyncFolder"], exact: true }).first().click();
    await page.getByRole("button", { name: messages["sync.action.browse"], exact: true }).click();
    const next = page.getByRole("button", { name: messages["sync.continue"], exact: true });
    await next.click();
    await resizeWindow(page, 700, 560);

    const heading = page.getByRole("heading", { name: messages["sync.heading.addSyncFolder"], exact: true });
    const bounds = { heading: await heading.boundingBox(), next: await next.boundingBox() };
    await testInfo.attach("mode-bounds", { body: JSON.stringify(bounds), contentType: "application/json" });
    await testInfo.attach("sync-mode", { body: await page.screenshot(), contentType: "image/png" });
    for (const box of Object.values(bounds)) {
      expect(box).not.toBeNull();
      expect(box!.y).toBeGreaterThanOrEqual(0);
      expect(box!.y + box!.height).toBeLessThanOrEqual(560);
    }

    // The last choice must be reachable through the scrollable content, while
    // the title and Continue remain on screen. No keyboard-only escape hatch.
    const lastMode = page.locator('input[name="syncMode"]').last();
    await lastMode.scrollIntoViewIfNeeded();
    await lastMode.check();
    await expect(lastMode).toBeChecked();
    await expect(heading).toBeInViewport({ ratio: 1 });
    await expect(next).toBeInViewport({ ratio: 1 });
    await next.click();
    await expect(page.getByRole("button", { name: messages["sync.label.startSyncing"], exact: true })).toBeInViewport({ ratio: 1 });
  });
}
