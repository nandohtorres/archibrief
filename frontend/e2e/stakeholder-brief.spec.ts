import { expect, test } from "@playwright/test";
import { COMPARISON_LABEL } from "../lib/stakeholder-brief";
import { LIVE_URL } from "../playwright.config";

const bank = `${LIVE_URL}/?demo=breach-pattern`;

// Stakeholder Brief (ADR-0062) on a saved demo: no prices, severity first,
// keyboard disclosure, phone width and print.
test.describe("Stakeholder Brief", () => {
  test.beforeEach(async ({ page }) => {
    await page.route("**/mock-api/**", (route) => route.fulfill({ status: 500, body: "" }));
    await page.goto(bank);
    await page.getByRole("tab", { name: /^Stakeholder/ }).click();
  });

  test("shows the brief with tiers and no money", async ({ page }) => {
    const panel = page.locator("#stakeholder-panel");
    await expect(page.locator("#finding-list-heading")).toHaveText("Findings");
    const about = panel.locator("details.brief-about");
    await expect(about).not.toHaveAttribute("open", "");
    await expect(panel.getByRole("complementary", { name: "Review coverage" })).toBeHidden();
    await about.locator(":scope > summary").click();
    await expect(about).toContainText("not a new review");
    await expect(about).toContainText("saved before ArchiBrief recorded review scope");
    await expect(about).toContainText(
      "Typical overall commitment, not a quote or a verified estimate.",
    );
    const text = await panel.innerText();
    expect(text).not.toMatch(/\$\d|USD \d|per month|engineering time/i);
    // The most serious finding comes first and is open.
    const first = panel.locator("details.brief-row").first();
    await expect(first).toHaveAttribute("open", "");
  });

  test("rows open and close from the keyboard", async ({ page }) => {
    const second = page.locator("#stakeholder-panel details.brief-row").nth(1);
    await expect(second).not.toHaveAttribute("open", "");
    await second.locator("summary").focus();
    await page.keyboard.press("Enter");
    await expect(second).toHaveAttribute("open", "");
    await page.keyboard.press("Space");
    await expect(second).not.toHaveAttribute("open", "");
  });

  test("the catalog comparison and scene come before the risk, with evidence above", async ({
    page,
  }) => {
    const title = page.getByRole("heading", {
      name: "The plans don't show earlier versions of files being kept",
    });
    const card = page.locator("details.brief-row").filter({ has: title });
    await card.locator("summary").click();
    const body = card.locator(".brief-row-body");
    await expect(body.locator(".brief-evidence-state")).toContainText("What the evidence shows");
    const risk = body.locator(".brief-story-section").first();
    await expect(risk.locator(":scope > h5")).toHaveText("What could happen");
    await expect(risk.locator(":scope > .plain-terms + p")).toContainText("Versioning isn't shown");
    await expect(risk.locator(".brief-scene")).toBeVisible();
    const request = body.locator(".brief-story-section").nth(1);
    await expect(request.locator("dt")).toHaveText(["Work proposed", "Helps prevent"]);
    await expect(request.locator(".brief-commitment")).toContainText("Typical commitment");
  });

  test("printing expands every row, hides interactive controls and keeps finding cards together", async ({
    page,
  }) => {
    await page.emulateMedia({ media: "print" });
    await expect(page.getByRole("tablist", { includeHidden: true })).toHaveCSS("display", "none");
    await expect(page.locator(".guided-actions").first()).toHaveCSS("display", "none");
    await expect(page.locator(".brief-row").first()).toHaveCSS("break-inside", "avoid");
    await page.evaluate(() => window.dispatchEvent(new Event("beforeprint")));
    const closed = page.locator("#stakeholder-panel details.brief-row:not([open])");
    await expect(closed).toHaveCount(0);
    await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
    await expect(closed).not.toHaveCount(0);
  });

  test("fits a phone without sideways scrolling", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.locator("#stakeholder-panel details.brief-row").first().scrollIntoViewIfNeeded();
    const widths = await page.evaluate(() => ({
      document: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
    }));
    expect(widths.document).toBeLessThanOrEqual(widths.viewport);
    // Step 8: the priority card opens on load on phones too, and still fits.
    await page.reload();
    await page.getByRole("tab", { name: /^Stakeholder/ }).click();
    await expect(page.locator("#stakeholder-panel details.brief-row[open]")).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      375,
    );
  });

  test("on a narrow phone each row's arrow stays on the severity line", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 700 });
    // A reviewer correction adds a second tag, the case that used to push
    // the arrow onto a line of its own.
    await page.evaluate(() => {
      const tags = document.querySelector("#stakeholder-panel .brief-row-tags");
      const badge = document.createElement("span");
      badge.className = "brief-note-badge";
      badge.textContent = "Reviewer correction";
      tags?.append(badge);
    });
    const offsets = await page.$$eval("#stakeholder-panel details.brief-row > summary", (rows) =>
      rows.map((summary) => {
        const severity = summary.querySelector(".brief-severity")!.getBoundingClientRect();
        const arrow = summary.querySelector("i")!.getBoundingClientRect();
        return Math.abs(arrow.top + arrow.height / 2 - (severity.top + severity.height / 2));
      }),
    );
    expect(offsets.length).toBeGreaterThan(0);
    for (const offset of offsets) expect(offset).toBeLessThan(12);
  });
});

test("the stakeholder list starts at Findings and uses the Engineer list width", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(bank);
  // Both readers use the same split card (option 1, 2026-12-10).
  const engineer = (await page.locator(".evidence-workspace").boundingBox())!;
  await page.getByRole("tab", { name: "Stakeholder" }).click();
  const brief = page.locator(".stakeholder-brief");
  await expect(page.locator("#finding-list-heading")).toHaveText("Findings");
  // A one-line count sits above the list (option A, 2026-12-10).
  await expect(brief.locator(":scope > :nth-child(1)")).toHaveClass(/brief-counts/);
  const list = brief.locator(":scope > .brief-split");
  await expect(list.locator(".brief-row").first()).toBeVisible();
  const stakeholder = (await list.boundingBox())!;
  expect(stakeholder.width).toBe(engineer.width);
  expect(stakeholder.x).toBe(engineer.x);
});

for (const { width, height, colorScheme } of [
  { width: 1440, height: 900, colorScheme: "light" },
  { width: 390, height: 844, colorScheme: "dark" },
] as const) {
  test(`stakeholder priority card order and map at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await page.addInitScript(
      (theme) => localStorage.setItem("archibrief-theme", theme),
      colorScheme,
    );
    await page.goto(bank);
    await page.getByRole("tab", { name: "Stakeholder" }).click();
    // Step 8: the priority card is open on load.
    const card = page.locator("#stakeholder-panel details.brief-row[open]");
    await expect(card).toHaveCount(1);
    // Phones open on the list (results first, 2026-12-10); tapping the open
    // card's row reads it.
    if (width < 900) await card.locator(":scope > summary").click();
    await expect(card.locator(".brief-story-section > h5, .finding-architecture > h5")).toHaveText([
      "What could happen",
      "What we're asking you to approve",
      "Still exposed",
      "Location of this finding",
    ]);
    await expect(card.getByRole("heading", { name: COMPARISON_LABEL })).toHaveCount(0);
    await expect(card.locator(".brief-source")).toContainText("Hand-written plain summary");
    await expect(card.locator(".brief-story-section").nth(2)).toContainText(
      "Not stated in this summary.",
    );
    const location = card.getByRole("region", { name: "Location of this finding" });
    const canvas = location.locator(".architecture-canvas");
    if (width === 390) {
      const show = location.getByRole("button", { name: "Show on map", exact: true });
      await expect(show).toHaveAttribute("aria-expanded", "false");
      await expect(canvas).toBeHidden();
      await show.press("Space");
    }
    await expect(canvas).toBeVisible();
    const highlights = canvas.locator('[data-map-mark="attached"]');
    await expect(highlights).toHaveCount(1);
    await expect(highlights).toHaveAttribute(
      "data-node-id",
      "aws_instance.ec2-vulnerable-proxy-server",
    );
    if (width === 1440) {
      expect(await canvas.evaluate((element) => element.scrollWidth)).toBe(
        await canvas.evaluate((element) => element.clientWidth),
      );
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await expect(card.getByRole("button", { name: "Ask about this finding" })).toBeVisible();
    const chat = page.locator("#ask-review");
    await expect(chat).toContainText("Example answers");
    await expect(chat).toContainText("Check the citations against AWS guidance.");
    await card.getByRole("button", { name: "View technical evidence" }).click();
    await expect(page.getByRole("tab", { name: "Engineer" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(page.locator("#finding-detail-heading")).toContainText("attack chain");
  });
}
