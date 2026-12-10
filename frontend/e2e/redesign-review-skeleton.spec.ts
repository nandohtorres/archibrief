import { expect, test } from "@playwright/test";
import { fixtureReport } from "../lib/fixtures";
import { LIVE_URL } from "../playwright.config";

const bank = `${LIVE_URL}/?demo=breach-pattern`;
const bankPriority = "d4831d89-2615-442e-bf98-81d30627e116";

test("the priority finding opens on load in each reader, with no summary block above it", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(bank);
  // Round 2 removed the "What we found" block: the page goes straight to
  // the findings, headed by the reader switch.
  await expect(page.getByRole("heading", { name: "What we found" })).toHaveCount(0);
  const reader = page
    .locator(".findings-content .finding-section-heading .reader-switch-row")
    .getByRole("tablist");
  await expect(reader).toBeVisible();
  // Step 8 removed "Open recommended first action": the evidence-ranked
  // priority finding is already open, and the page stays at the top.
  await expect(page.getByRole("button", { name: "Open recommended first action" })).toHaveCount(0);
  await expect(page.locator(".finding-list > li > button[aria-expanded=true]")).toHaveCount(1);
  await expect(page.locator("#finding-detail-heading")).toContainText("attack chain");
  expect(await page.evaluate(() => window.scrollY)).toBeLessThan(50);
  await expect(reader).toBeInViewport();
  // Critical and high rows carry the red edge.
  await expect(page.locator(".finding-list > li[data-urgent]")).toHaveCount(7);

  // The Simple/Detailed toggle is gone; engineer cards always show it all.
  await expect(page.getByRole("button", { name: "Simple", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Detailed", exact: true })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Source provenance" })).toBeVisible();

  await page.getByRole("tab", { name: "Stakeholder" }).click();
  await expect(page.locator("details.brief-row[open]")).toHaveCount(1);
  await expect(page.locator(`#brief-${bankPriority}`)).toHaveAttribute("open", "");
});

test("phone bar keeps one row of 44px controls without horizontal overflow", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(bank);
  const dock = page.locator(".review-dock");
  await expect(page.locator("#report-heading")).toBeVisible();
  const home = dock.getByRole("button", { name: "ArchiBrief home" });
  const controls = [
    dock.getByRole("button", { name: "New review" }),
    dock.getByRole("button", { name: /^Theme:/ }),
    dock.getByRole("button", { name: "Back to top" }),
  ];
  // Download moved to the report's title card (2026-12-10).
  await expect(dock.getByRole("button", { name: "Download", exact: true })).toHaveCount(0);
  await expect(
    page.locator(".report-header").getByRole("button", { name: "Download", exact: true }),
  ).toBeVisible();
  // Step 8: no reader switch, "Ask questions" or "Top" text in the bar.
  await expect(dock.getByRole("tablist")).toHaveCount(0);
  await expect(dock.getByRole("button", { name: "Ask questions" })).toHaveCount(0);
  await expect(dock.getByRole("button", { name: "Top", exact: true })).toHaveCount(0);
  const homeBox = (await home.boundingBox())!;
  for (const control of controls) {
    const box = (await control.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    // One row: every control sits within the logo's band.
    expect(box.y).toBeLessThan(homeBox.y + homeBox.height);
    expect(box.y + box.height).toBeGreaterThan(homeBox.y);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

  // The in-page reader switch heads the findings, in one row.
  const reader = page.locator(".reader-switch-row").getByRole("tablist");
  expect((await reader.getByRole("tab", { name: "Engineer" }).boundingBox())!.y).toBe(
    (await reader.getByRole("tab", { name: "Stakeholder" }).boundingBox())!.y,
  );

  const top = controls[2];
  await page.mouse.wheel(0, 2000);
  await top.press("Space");
  await expect(page.locator("#report-heading")).toBeFocused();
  const dockPosition = (await dock.boundingBox())!;
  expect(dockPosition.y).toBeGreaterThanOrEqual(0);
  await page.keyboard.press("Escape");
  await expect(top).toBeFocused();
});

test("an empty report opens no finding and retains the review context", async ({ page }) => {
  await page.route("**/demos/reports/breach-pattern.json", (route) =>
    route.fulfill({ json: { ...fixtureReport, findings: [] } }),
  );
  await page.goto(bank);
  await expect(
    page.locator(".findings-content .finding-section-heading .reader-switch-row"),
  ).toBeVisible();
  await expect(page.locator("#finding-detail")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Workload context" })).toBeVisible();
  await expect(page.getByLabel("Analysis quality")).toBeVisible();
});
