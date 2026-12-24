import { test, expect, navigateTo } from "../fixtures";

test.describe("Receive from phone", () => {
  test("shows a code while it is open, and a new one the next time", async ({ appPage: page }) => {
    await navigateTo(page, "/lan-transfer");
    await page.getByTestId("receive-from-phone").click();
    const code = page.getByTestId("phone-receive-qr");
    await expect(code).toBeVisible();
    const first = await code.getAttribute("src");
    expect(first).toMatch(/^data:image\/png;base64,/);
    if (process.env.SHOTS) {
      await page.screenshot({ path: `${process.env.SHOTS}/desktop-receive.png` });
      await page.emulateMedia({ colorScheme: "dark" });
      await page.waitForTimeout(1000); // the colours fade
      await page.screenshot({ path: `${process.env.SHOTS}/desktop-receive-dark.png` });
    }
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByTestId("receive-from-phone").click();
    await expect(code).toBeVisible();
    expect(await code.getAttribute("src")).not.toBe(first);
  });
});
