import { expect, test } from "@playwright/test";
import { fixtureReport } from "../lib/fixtures";
import { LIVE_URL } from "../playwright.config";

const bank = `${LIVE_URL}/?demo=breach-pattern`;
const bankPriority = "d4831d89-2615-442e-bf98-81d30627e116";

test("the first action clears only blocking filters and focuses the open finding in each reader", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(bank);
  const banner = page.getByRole("region", { name: "What we found" });
  await expect(banner).toContainText("7 high risk");
  await expect(banner).toContainText("4 to review");
  await expect(banner).toContainText("6 confirmed by a rule or independent check");

  await page.getByRole("button", { name: "medium risk", exact: true }).click();
  await page.getByRole("searchbox", { name: "Find findings" }).fill("versioning");
  await page.getByRole("combobox", { name: "Sort" }).selectOption("title");
  const target = page.getByRole("button", { name: "Open recommended first action" });
  await target.press("Enter");
  await expect(page.getByRole("searchbox", { name: "Find findings" })).toHaveValue("");
  await expect(page.getByRole("button", { name: "All (12)", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByRole("combobox", { name: "Sort" })).toHaveValue("title");
  const engineerHeading = page.locator("#finding-detail-heading");
  await expect(engineerHeading).toBeFocused();
  await expect(engineerHeading).toContainText("attack chain");
  await expect(page.locator(".finding-list > li > button[aria-expanded=true]")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(target).toBeFocused();

  const detailed = page.getByRole("button", { name: "Detailed", exact: true });
  await expect(detailed).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Simple", exact: true }).press("Space");
  await expect(page.getByRole("heading", { name: "Observed evidence" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Source provenance" })).toHaveCount(0);
  await detailed.press("Enter");
  await expect(page.getByRole("heading", { name: "Source provenance" })).toBeVisible();

  await page.getByRole("tab", { name: "Stakeholder" }).click();
  await expect(detailed).toHaveCount(0);
  await page.locator("details.brief-row > summary").nth(1).press("Space");
  await expect(page.locator("details.brief-row[open]")).toHaveCount(1);
  await target.press("Space");
  await expect(page.locator(`#brief-${bankPriority} [data-finding-heading]`)).toBeFocused();
  await expect(page.locator("details.brief-row[open]")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(target).toBeFocused();
});

test("phone dock wraps without horizontal overflow and keeps jump targets below it", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(bank);
  const dock = page.locator(".review-dock");
  await expect(page.locator("#report-heading")).toBeVisible();
  const home = dock.getByRole("button", { name: "ArchiBrief home" });
  const reader = dock.getByRole("tablist");
  const theme = dock.getByRole("button", { name: /^Theme:/ });
  const ask = dock.getByRole("button", { name: "Ask questions" });
  expect((await theme.boundingBox())!.y).toBe((await ask.boundingBox())!.y);
  expect((await reader.boundingBox())!.y).toBeGreaterThanOrEqual(
    (await home.boundingBox())!.y + (await home.boundingBox())!.height,
  );
  expect((await reader.getByRole("tab", { name: "Engineer" }).boundingBox())!.y).toBe(
    (await reader.getByRole("tab", { name: "Stakeholder" }).boundingBox())!.y,
  );
  const controls = await dock.evaluate((element) =>
    Array.from(element.querySelectorAll("button"))
      .map((button) => button.getBoundingClientRect())
      .filter((box) => box.width > 0)
      .map(({ width, height }) => ({ width, height })),
  );
  for (const { width, height } of controls) {
    expect(width).toBeGreaterThanOrEqual(44);
    expect(height).toBeGreaterThanOrEqual(44);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

  await ask.press("Enter");
  const chat = page.getByRole("heading", { name: "Ask ArchiBrief about this review" });
  // Saved demos use suggested questions. Their typed question field is disabled.
  await expect(chat).toBeFocused();
  const dockPosition = (await dock.boundingBox())!;
  expect(dockPosition.y).toBeGreaterThanOrEqual(0);
  expect((await chat.boundingBox())!.y).toBeGreaterThan(dockPosition.y + dockPosition.height);
  await page.keyboard.press("Escape");
  await expect(ask).toBeFocused();

  const top = dock.getByRole("button", { name: "Top" });
  await top.press("Space");
  await expect(page.locator("#report-heading")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(top).toBeFocused();
});

test("an empty report has no first action and retains the review context", async ({ page }) => {
  await page.route("**/demos/reports/breach-pattern.json", (route) =>
    route.fulfill({ json: { ...fixtureReport, findings: [] } }),
  );
  await page.goto(bank);
  await expect(page.getByRole("heading", { name: "What we found" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open recommended first action" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Workload context" })).toBeVisible();
  await expect(page.getByLabel("Analysis quality")).toBeVisible();
});
