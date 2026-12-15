import { test, expect, navigateTo } from "../fixtures";

test.describe("File Browser", () => {
  test("renders file list with files and folders", async ({ appPage }) => {
    await navigateTo(appPage, "/files");

    await expect(appPage.getByText("Project Report.pdf")).toBeVisible();
    await expect(appPage.getByText("Photo.png")).toBeVisible();
    // "Documents" matches both filter chip and folder name - use the table row
    await expect(appPage.getByRole("table").getByText("Documents")).toBeVisible();
  });

  test("New menu offers a folder", async ({ appPage }) => {
    await navigateTo(appPage, "/files");

    await appPage.getByRole("button", { name: "New", exact: true }).click();
    await expect(appPage.getByRole("menuitem", { name: "Folder", exact: true })).toBeVisible();
  });

  test("New folder opens create folder modal", async ({ appPage }) => {
    await navigateTo(appPage, "/files");

    await appPage.getByRole("button", { name: "New", exact: true }).click();
    await appPage.getByRole("menuitem", { name: "Folder", exact: true }).click();

    // Modal with "Create folder" title and input
    await expect(appPage.getByText("Create folder")).toBeVisible();
    await expect(appPage.getByPlaceholder(/folder name/i)).toBeVisible();
    await expect(
      appPage.getByRole("button", { name: /^create$/i }),
    ).toBeVisible();
  });

  test("shows search input", async ({ appPage }) => {
    await navigateTo(appPage, "/files");

    await expect(appPage.getByPlaceholder(/search files/i)).toBeVisible();
  });

  test("shows sort control", async ({ appPage }) => {
    await navigateTo(appPage, "/files");

    // Sort is a <select> element with "Newest" as the selected option
    await expect(appPage.locator("select").first()).toBeVisible();
    await expect(appPage.locator("select").first()).toHaveValue("newest");
  });

  test("can select files for bulk actions", async ({ appPage }) => {
    await navigateTo(appPage, "/files");

    const checkbox = appPage.locator('input[type="checkbox"]').first();
    if (await checkbox.isVisible()) {
      await checkbox.check();
      await expect(appPage.getByText(/selected/i)).toBeVisible();
    }
  });

  test("right-click shows context menu", async ({ appPage }) => {
    await navigateTo(appPage, "/files");

    await appPage.getByText("Project Report.pdf").click({ button: "right" });

    await expect(
      appPage.getByText(/rename|delete|share/i).first(),
    ).toBeVisible();
  });

  test("right-click an office file shows Open in editor", async ({ appPage }) => {
    await navigateTo(appPage, "/files");

    await appPage.getByText("Budget.docx").click({ button: "right" });

    await expect(appPage.getByText("Open in editor")).toBeVisible();
  });

  test("right-click a pdf does not show Open in editor", async ({ appPage }) => {
    await navigateTo(appPage, "/files");

    await appPage.getByText("Project Report.pdf").click({ button: "right" });

    await expect(appPage.getByText("Open in editor")).not.toBeVisible();
  });

  // "Version history" used to open the viewer, whose version column starts
  // collapsed and has no toggle at all for a single-version file, so the item
  // looked like it did nothing. It opens the detail panel's version list now.
  test("Version history opens the detail panel's version list", async ({ appPage }) => {
    await navigateTo(appPage, "/files");

    await appPage.getByText("Versioned Report.pdf").click({ button: "right" });
    await appPage.getByText("Version history").click();

    for (const v of ["v3", "v2", "v1"]) {
      await expect(appPage.getByText(v, { exact: true }).first()).toBeVisible();
    }
    await expect(appPage.getByTestId("viewer-versions-toggle")).toHaveCount(0);
  });

  test("Version history shows the only version of a single-version file", async ({ appPage }) => {
    await navigateTo(appPage, "/files");

    await appPage.getByText("Project Report.pdf").click({ button: "right" });
    await appPage.getByText("Version history").click();

    await expect(appPage.getByText("Versions", { exact: true })).toBeVisible();
    await expect(appPage.getByText("v1", { exact: true }).first()).toBeVisible();
    await expect(appPage.getByText(/Only one version so far/)).toBeVisible();
  });

  // Clicking a file opens the same panel without the flag: a lone version
  // stays hidden there, the history only shows when asked for.
  test("the detail panel hides a lone version unless Version history asked", async ({ appPage }) => {
    // The ?panel= deep link opens the panel the way a row click does (see
    // comments.spec.ts); the grid has no row test ids to drive.
    await navigateTo(appPage, "/files?panel=file_1");

    await expect(appPage.getByText("Uploaded by")).toBeVisible();
    await expect(appPage.getByText(/Only one version so far/)).toHaveCount(0);
    await expect(appPage.getByText("v1", { exact: true })).toHaveCount(0);
  });
});
