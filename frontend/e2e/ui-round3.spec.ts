import { expect, test, type Page } from "@playwright/test";
import path from "node:path";
import { REVIEW_STAGES } from "../lib/progress";
import { FIXTURE_URL } from "../playwright.config";

const bank = `${FIXTURE_URL}/?demo=breach-pattern`;
const screenshotRoot = path.resolve("..", "docs", "screenshots", "local", "ui-round3-2026-12-09");

async function capture(page: Page, name: string, viewport: number, theme: string) {
  if (process.env.ARCHIBRIEF_CAPTURE_UI_ROUND3 !== "1") return;
  await page.evaluate(async () => {
    await document.fonts.ready;
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    window.scrollTo({ top: 0, behavior: "instant" });
  });
  await page.screenshot({
    path: path.join(screenshotRoot, `${name}-${viewport}-${theme}.png`),
    fullPage: true,
    animations: "disabled",
  });
}

async function expectNoHorizontalScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()!.width,
  );
}

for (const width of [1440, 390]) {
  for (const theme of ["light", "dark"]) {
    test(`round 3 home and bank review at ${width}px in ${theme} mode`, async ({ page }) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1050 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.addInitScript((value) => localStorage.setItem("archibrief-theme", value), theme);
      await page.goto(FIXTURE_URL);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);

      const pipeline = page.getByRole("list", { name: "Review stages" });
      await expect(pipeline.getByRole("listitem")).toHaveCount(7);
      await expect(pipeline.locator(".review-step-description")).toHaveText(
        REVIEW_STAGES.map(({ description }) => description),
      );
      await page.evaluate(() => document.fonts.ready);
      const longestDescription = await pipeline
        .locator(".review-step-description")
        .evaluateAll((elements) =>
          Math.max(
            ...elements.map((element) =>
              Math.round(element.clientHeight / parseFloat(getComputedStyle(element).lineHeight)),
            ),
          ),
        );
      expect(longestDescription).toBeLessThanOrEqual(3);

      const cards = page.locator(".landing-demo-list > article");
      await expect(cards).toHaveCount(3);
      const boxes = await cards.evaluateAll((nodes) =>
        nodes.map((node) => node.getBoundingClientRect().toJSON()),
      );
      const ctas = await cards
        .locator(".landing-card-cta")
        .evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().bottom));
      if (width === 1440) {
        expect(boxes.every((box) => box.y === boxes[0].y && box.height === boxes[0].height)).toBe(
          true,
        );
        expect(boxes[0].x).toBeLessThan(boxes[1].x);
        expect(boxes[1].x).toBeLessThan(boxes[2].x);
        expect(Math.max(...ctas) - Math.min(...ctas)).toBeLessThan(1);
      } else {
        expect(boxes.every((box) => box.x === boxes[0].x)).toBe(true);
        expect(boxes[0].bottom).toBeLessThan(boxes[1].top);
        expect(boxes[1].bottom).toBeLessThan(boxes[2].top);
      }
      await expectNoHorizontalScroll(page);
      await capture(page, "home", width, theme);
      const shortcut = page.locator(".submission-demo-strip");
      await shortcut.locator("summary").click();
      await expect(shortcut.getByRole("listitem")).toHaveCount(3);
      if (process.env.ARCHIBRIEF_CAPTURE_UI_ROUND3 === "1") {
        await shortcut.screenshot({
          path: path.join(screenshotRoot, `submit-demos-${width}-${theme}.png`),
          animations: "disabled",
        });
      }

      await page.goto(bank);
      const header = page.locator(".report-header");
      await expect(header.getByRole("heading", { level: 1 })).toHaveText(
        "The 2019 bank breach pattern",
      );
      await expect(header.getByRole("complementary", { name: "About this demo" })).toContainText(
        "Every finding was checked by hand",
      );
      const switcher = page.locator(".reader-switch-above");
      await expect(switcher).toBeVisible();
      // 2026-12-10: the switch sits on its own above the Findings card,
      // centred, with an equal 16px gap to the title card and the findings.
      const heading = (await page.locator("#finding-list-heading").boundingBox())!;
      const row = (await switcher.boundingBox())!;
      // The verdict now sits between the title card and the switch.
      const summary = (await page.locator(".review-verdict").boundingBox())!;
      const findings = (await page.locator(".findings-content").boundingBox())!;
      expect(row.y + row.height).toBeLessThanOrEqual(heading.y);
      const above = row.y - (summary.y + summary.height);
      const below = findings.y - (row.y + row.height);
      expect(Math.abs(above - below)).toBeLessThan(2);
      expect(below).toBeLessThanOrEqual(17);

      const engineer = page.locator(".finding-list > li");
      const selectedEngineer = page.locator(".finding-list > li:has(> button[aria-expanded=true])");
      await expect(selectedEngineer).toHaveCount(1);
      expect(
        await selectedEngineer.evaluate((el) => getComputedStyle(el, "::after").borderTopWidth),
      ).toBe("2px");
      await expect(selectedEngineer.locator(":scope > button")).toHaveCSS(
        "box-shadow",
        /[45]px 0px 0px 0px inset/,
      );
      const openIndex = await engineer.evaluateAll((rows) =>
        rows.findIndex((row) => row.querySelector(":scope > button[aria-expanded=true]")),
      );
      const nextEngineerButton = engineer.nth(openIndex === 0 ? 1 : 0).locator(":scope > button");
      // Phones show one finding at a time; go back to the list first.
      if (await page.locator(".mobile-back").isVisible())
        await page.locator(".mobile-back").click();
      await nextEngineerButton.focus();
      await nextEngineerButton.press("Enter");
      await expect(nextEngineerButton).toHaveAttribute("aria-expanded", "true");
      await expect(selectedEngineer).toHaveCount(1);
      expect(
        await selectedEngineer.evaluate((el) => getComputedStyle(el, "::after").borderTopStyle),
      ).toBe("solid");
      await expect(selectedEngineer.locator(".inline-finding-detail")).toBeVisible();
      expect(
        await page
          .locator(".finding-list > li > button[aria-expanded=false]")
          .first()
          .locator("..")
          .evaluate((el) => getComputedStyle(el, "::after").borderTopStyle),
      ).toBe("none");
      await expect(
        page.getByText("Findings outside the diagram", { exact: false }).first(),
      ).toBeAttached();
      await expect(page.getByText("How this is drawn:", { exact: true }).first()).toBeAttached();
      await expectNoHorizontalScroll(page);
      await capture(page, "bank-engineer", width, theme);

      await switcher.getByRole("tab", { name: "Stakeholder" }).click();
      const brief = page.locator("details.brief-row");
      const nextBrief = brief.nth(1);
      const nextBriefSummary = nextBrief.locator(":scope > summary");
      // Phones show one finding at a time; go back to the list first.
      const back = page.locator(".mobile-back");
      if (await back.isVisible()) await back.click();
      await nextBriefSummary.focus();
      await nextBriefSummary.press("Enter");
      await expect(nextBrief).toHaveAttribute("open", "");
      expect(await nextBrief.evaluate((el) => getComputedStyle(el, "::after").borderTopWidth)).toBe(
        "2px",
      );
      await expect(nextBrief.locator(".brief-row-body")).toBeVisible();
      const firstSummary = brief.first().locator(":scope > summary");
      if (await back.isVisible()) await back.click();
      await firstSummary.focus();
      await firstSummary.press("Space");
      await expect(brief.first()).toHaveAttribute("open", "");
      expect(
        await brief.first().evaluate((el) => getComputedStyle(el, "::after").borderTopStyle),
      ).toBe("solid");
      expect(await nextBrief.evaluate((el) => getComputedStyle(el, "::after").borderTopStyle)).toBe(
        "none",
      );
      await expectNoHorizontalScroll(page);
      await capture(page, "bank-stakeholder", width, theme);
    });
  }
}
