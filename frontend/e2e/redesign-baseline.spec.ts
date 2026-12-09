import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { FIXTURE_URL, LIVE_URL, PUBLIC_URL } from "../playwright.config";
import { findContrastFailures } from "./support/contrast";
import { fillSubmission } from "./support/submission";
import { mockTurnstile } from "./support/turnstile";

const step3Mode = process.env.ARCHIBRIEF_REDESIGN_STEP3;
const step4Mode = process.env.ARCHIBRIEF_REDESIGN_STEP4;
const step5Mode = process.env.ARCHIBRIEF_REDESIGN_STEP5;
const step6Mode = process.env.ARCHIBRIEF_REDESIGN_STEP6;
// Step 8 captures like step 7 (contrast and copy checks), into its own folder.
const step8Mode = process.env.ARCHIBRIEF_REDESIGN_STEP8;
const step7Mode = process.env.ARCHIBRIEF_REDESIGN_STEP7 ?? step8Mode;
const localMode = step7Mode ?? step6Mode ?? step5Mode ?? step4Mode;
const mode = localMode ?? step3Mode ?? process.env.ARCHIBRIEF_REDESIGN_BASELINE;
if (!localMode && !step3Mode && mode === "capture") {
  throw new Error("Capture the historical baseline from the baseline branch.");
}
const destination = path.resolve(__dirname, "../../docs/screenshots/redesign-baseline-2026-12-08");
const step3Destination = path.resolve(
  __dirname,
  "../../docs/screenshots/redesign-step3-2026-12-08",
);
const localDestination = path.resolve(
  __dirname,
  "../../docs/screenshots/local",
  step8Mode
    ? "redesign-step8-2026-12-09"
    : step7Mode
      ? "redesign-step7-2026-12-09"
      : step6Mode
        ? "redesign-step6-2026-12-09"
        : step5Mode
          ? "redesign-step5-2026-12-09"
          : "redesign-step4-2026-12-08",
);
const viewports = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "phone", width: 390, height: 844 },
];
const demoIds = ["breach-pattern", "medicare-platform", "fec-database"];

test.use({ timezoneId: "UTC", deviceScaleFactor: 1 });

for (const { name, width, height } of viewports) {
  for (const theme of ["light", "dark"] as const) {
    test(`redesign baseline: ${name}, ${theme}`, async ({ page }, testInfo) => {
      test.skip(mode !== "capture" && mode !== "verify", "Opt-in screenshot baseline");
      test.setTimeout(90_000);
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.addInitScript((chosen) => localStorage.setItem("archibrief-theme", chosen), theme);
      // Serve the shipped assets locally, and keep the public submit form offline.
      const localOrigins = [FIXTURE_URL, LIVE_URL, PUBLIC_URL];
      await page.route("**/*", (route) => {
        const url = new URL(route.request().url());
        return localOrigins.includes(url.origin) && !url.pathname.startsWith("/mock-api")
          ? route.continue()
          : route.abort();
      });
      await mockTurnstile(page);

      const openRecommended = async () => {
        // Step 8: the priority finding is open on load; reveal its map on phones.
        const showMap = page.getByRole("button", { name: "Show on map", exact: true });
        if (name === "phone" && (await showMap.isVisible())) await showMap.click();
      };

      const record = async (screen: string) => {
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await page.evaluate(async () => {
          window.scrollTo({ top: 0, behavior: "instant" });
          await document.fonts.ready;
        });
        const isReview = screen.endsWith("-evidence") || screen.endsWith("-stakeholder");
        if (step7Mode || step6Mode || (localMode && isReview)) {
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        }
        if (step7Mode) {
          expect(await findContrastFailures(page), `Text and map contrast for ${screen}`).toEqual(
            [],
          );
          await expect(page.locator("main")).not.toContainText(
            /checked, fine|mostly free|closes it|check every claim|one conversation|sav(?:e|es|ing) (?:you )?(?:hours|time)/i,
          );
          if (screen === "fixture-progress") {
            await expect(page.locator("main")).not.toContainText(/\d\s*%/);
            expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
          }
        }
        const shot = await page.screenshot({
          fullPage: true,
          type: "jpeg",
          quality: 65,
          animations: "disabled",
          caret: "hide",
        });
        const filename = `${screen}-${name}-${theme}.jpg`;
        if (step7Mode || step6Mode) {
          if (step6Mode && !step7Mode && !isReview) {
            const before = await readFile(path.join(destination, filename));
            expect(shot.equals(before), `Expected the redesigned ${filename} to differ`).toBe(
              false,
            );
          }
          const file = path.join(localDestination, filename);
          if (mode === "capture") {
            await mkdir(localDestination, { recursive: true });
            await writeFile(file, shot);
          } else {
            expect((await readFile(file)).length).toBeGreaterThan(0);
          }
          return;
        }
        if (localMode) {
          if (isReview) {
            if (mode === "capture") {
              await mkdir(localDestination, { recursive: true });
              await writeFile(path.join(localDestination, filename), shot);
            } else if (step5Mode) {
              expect(
                (await readFile(path.join(localDestination, filename))).length,
              ).toBeGreaterThan(0);
            }
          } else {
            const baseline = await readFile(path.join(destination, filename));
            if (!shot.equals(baseline)) {
              await testInfo.attach("actual", { body: shot, contentType: "image/jpeg" });
            }
            expect(shot.equals(baseline), `Image bytes changed in ${filename}`).toBe(true);
          }
          return;
        }
        if (step3Mode) {
          const baseline = await readFile(path.join(destination, filename));
          expect(shot.equals(baseline), `Unexpected baseline comparison for ${filename}`).toBe(
            !isReview,
          );
        }
        const folder = step3Mode ? step3Destination : destination;
        const file = path.join(folder, filename);
        if (mode === "capture") {
          await mkdir(folder, { recursive: true });
          await writeFile(file, shot);
        } else {
          const before = await readFile(file);
          // The changed review images are for visual comparison. Chromium can
          // rasterize the sticky dock edge slightly differently across runs.
          if (step3Mode && isReview) return;
          if (!shot.equals(before)) {
            await testInfo.attach("actual", { body: shot, contentType: "image/jpeg" });
          }
          expect(shot.equals(before), `Image bytes changed in ${path.basename(file)}`).toBe(true);
        }
      };

      await page.goto(PUBLIC_URL);
      await expect(page.getByRole("heading", { level: 1 })).toContainText(
        "the way an attacker would",
      );
      await expect(page.locator("#samples .landing-sample")).toHaveCount(3);
      await expect(page.getByRole("button", { name: "Start review" })).toBeEnabled();
      await record("landing");

      // The submit form is part of the landing page. Capture its filled state,
      // without submitting, to distinguish it from the empty landing capture.
      await fillSubmission(page);
      const reportName = page.getByLabel("Report name");
      await reportName.fill("Sample payments review");
      await reportName.blur();
      await expect(page.getByRole("button", { name: "Start review" })).toBeEnabled();
      await record("submit");

      await captureFixtureProgress(page, record);
      for (const id of demoIds) {
        await page.goto(`${LIVE_URL}/?demo=${id}`);
        await expect(page.locator("#report-heading")).toBeVisible();
        await expect(page.getByRole("tab", { name: "Engineer" })).toHaveAttribute(
          "aria-selected",
          "true",
        );
        await expect(
          page.getByRole("heading", { name: "Architecture", exact: true }),
        ).toBeVisible();
        if (localMode) await openRecommended();
        await record(`${id}-evidence`);
        if (step8Mode && id === "breach-pattern") {
          const overview = page.locator("#architecture-impact");
          await overview.getByRole("button", { name: "Show all 12 resources" }).click();
          await expect(overview.locator(".architecture-node")).toHaveCount(12);
          await record(`${id}-show-all`);
          await overview.getByRole("button", { name: "Show the focused map" }).click();
        }
        await page.getByRole("tab", { name: /^Stakeholder/ }).click();
        await expect(
          page
            .getByRole("tabpanel", { name: "Stakeholder" })
            .getByRole("heading", { name: "Findings", exact: true }),
        ).toBeVisible();
        if (step7Mode || step6Mode || step5Mode) await openRecommended();
        await record(`${id}-stakeholder`);
      }
    });
  }
}

async function captureFixtureProgress(page: Page, record: (screen: string) => Promise<void>) {
  const start = new Date("2026-12-08T12:00:00Z");
  await page.clock.install({ time: start });
  await page.goto(FIXTURE_URL);
  await page.getByRole("button", { name: "Load reference fixture" }).click();
  await page.getByRole("button", { name: "Continue with fixture" }).click();
  await page.locator("#preflight-expected_traffic_scale").fill("~40 requests/second at peak");
  await page.getByRole("button", { name: "Accept shown default" }).click();
  const begin = page.getByRole("button", { name: "Start fixture review" });
  await expect(begin).toBeEnabled();
  // Pause the 650ms stage timer before entering this otherwise transient view.
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 250);
  await begin.evaluate((button: HTMLButtonElement) => button.click());
  await expect(page.locator("#live-progress-heading")).toBeVisible();
  await expect(page.locator(".review-loading-status")).toContainText("Step 2 of 7");
  await record("fixture-progress");
  await page.clock.resume();
}
