import { mkdir, readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  readStakeholderView,
  withStakeholderView,
  type DemoChat,
  type ReviewReport,
} from "../lib/contracts";
import type { DemoEntry } from "../lib/demos";
import { buildReportExport, withEvidenceLabel } from "../lib/report-review";
import { FIXTURE_URL, LIVE_URL } from "../playwright.config";
import { findContrastFailures } from "./support/contrast";

const files = path.resolve(__dirname, "../public/demos");
const screenshots = path.resolve(
  __dirname,
  "../../docs/screenshots/local/redesign-step7-2026-12-09",
);
const capture = process.env.ARCHIBRIEF_REDESIGN_STEP7 === "capture";
const baseline = process.env.ARCHIBRIEF_RELEASE_BASELINE_URL;
const { demos } = JSON.parse(readFileSync(path.join(files, "demos.json"), "utf8")) as {
  demos: DemoEntry[];
};
const reports = new Map(
  demos.map(({ id }) => [
    id,
    JSON.parse(readFileSync(path.join(files, "reports", id + ".json"), "utf8")) as ReviewReport,
  ]),
);
const readers = ["Engineer", "Stakeholder"] as const;
const themes = ["light", "dark"] as const;
const forbiddenCopy =
  /checked, fine|mostly free|closes it|check every claim|one conversation|sav(?:e|es|ing) (?:you )?(?:hours|time)/i;

async function download(page: Page, toggle: Locator, choice: string) {
  await toggle.click();
  const option = toggle.locator("..").getByRole("button", { name: choice });
  const pending = page.waitForEvent("download");
  await option.click();
  const file = await pending;
  const contents = await file.path();
  return readFile(contents, "utf8");
}

for (const demo of demos) {
  const sidecar = readStakeholderView(
    JSON.parse(readFileSync(path.join(files, "stakeholder", demo.id + ".json"), "utf8")),
  )!;
  const report = withStakeholderView(reports.get(demo.id)!, sidecar);
  const projection = JSON.parse(
    JSON.stringify(
      buildReportExport({ ...report, findings: report.findings.map(withEvidenceLabel) }, [], demo),
    ),
  );
  for (const theme of themes) {
    test(`${demo.id} downloads the full report and public JSON from both menus in ${theme}`, async ({
      page,
    }) => {
      await page.setViewportSize(
        theme === "dark" ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      );
      await page.addInitScript((value) => localStorage.setItem("archibrief-theme", value), theme);
      await page.goto(`${LIVE_URL}/?demo=${demo.id}`);
      await expect(page.locator("#report-heading")).toHaveText(demo.title);
      let referenceHtml: string | undefined;
      for (const reader of readers) {
        await page.getByRole("tab", { name: reader }).click();
        // Step 8: one Download menu, in the bar.
        for (const name of ["Download"]) {
          const toggle = page.getByRole("button", { name, exact: true });
          const html = await download(page, toggle, "Download report");
          const json = await download(page, toggle, "Export JSON");
          expect(JSON.parse(json)).toEqual(projection);
          if (referenceHtml) expect(html).toBe(referenceHtml);
          else referenceHtml = html;
        }
      }
      const exported = await page.context().newPage();
      await exported.setContent(referenceHtml!);
      await expect(exported.locator(".finding")).toHaveCount(report.findings.length);
      await expect(exported.getByRole("heading", { name: "Analysis quality" })).toBeVisible();
      for (const item of projection.findings) {
        const article = exported.locator(".finding").filter({
          has: exported.getByRole("heading", { name: item.record.finding, exact: true, level: 3 }),
        });
        await expect(article).toContainText(/Risk:.*Action:/);
        if (item.record.citation)
          await expect(article.locator(".source")).toContainText(
            item.record.citation.exact_text_span,
          );
      }
      for (const note of demo.reviewerNotes ?? []) {
        await expect(
          exported.locator(".reviewer-note").filter({ hasText: note.note }).first(),
        ).toBeVisible();
      }
      for (const label of ["Total findings", "Rule results", "Configuration size", "Assumptions"]) {
        await expect(exported.getByText(label + ":", { exact: true })).toBeVisible();
      }
      await exported.close();
    });
  }

  test(`${demo.id} downloads preserve the pre-redesign report and JSON`, async ({ page }) => {
    test.skip(!baseline, "Requires a local pre-redesign export at ARCHIBRIEF_RELEASE_BASELINE_URL");
    const outputs = [];
    for (const origin of [baseline, LIVE_URL]) {
      await page.goto(`${origin}/?demo=${demo.id}`);
      await expect(page.locator("#report-heading")).toHaveText(demo.title);
      await page.locator("#ask-review .suggested-prompts button").first().click();
      await expect(page.locator("#ask-review .chat-message.user")).toHaveCount(1);
      const toggle = page.getByRole("button", { name: "Download", exact: true });
      outputs.push({
        html: await download(page, toggle, "Download report"),
        json: await download(page, toggle, "Export JSON"),
      });
    }
    const [before, after] = outputs;
    expect(after.json).toBe(before.json);
    // The demos record no rejected claims. Compare everything except the
    // new summary and assessment labels, ignoring the empty claim section's newline.
    const oldAssessments = Array.from(
      before.html.matchAll(/<p class="meta">[^<]+ · assessment source: [^<]+<\/p>/g),
      ([assessment]) => assessment,
    );
    expect(oldAssessments).toHaveLength(report.findings.length);
    const restored = after.html
      .replace(/<h2>Report summary<\/h2>\n<ul>.*?<\/ul>\n/, "")
      .replace(/<p class="meta finding-assessment">[^<]+<\/p>/g, () => oldAssessments.shift()!);
    expect(oldAssessments).toHaveLength(0);
    expect(restored.replace(/\n+<h2>Conversation/, "\n<h2>Conversation")).toBe(
      before.html.replace(/\n+<h2>Conversation/, "\n<h2>Conversation"),
    );
  });
}

test("the Download menu supports the keyboard and restores focus", async ({ page }) => {
  await page.goto(`${LIVE_URL}/?demo=breach-pattern`);
  for (const name of ["Download"]) {
    const toggle = page.getByRole("button", { name, exact: true });
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Tab");
    await expect(
      toggle.locator("..").getByRole("button", { name: "Download report" }),
    ).toBeFocused();
    await page.keyboard.press("Tab");
    const json = toggle.locator("..").getByRole("button", { name: "Export JSON" });
    await expect(json).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(json).toBeHidden();
  }
});

for (const reader of readers) {
  test(`${reader} print includes every bank finding and both maps in a light layout`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 703, height: 1000 });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.addInitScript(() => localStorage.setItem("archibrief-theme", "dark"));
    await page.goto(`${LIVE_URL}/?demo=breach-pattern`);
    await page.getByRole("tab", { name: reader }).click();
    // Step 8: the priority finding is already open in both readers.
    if (reader === "Engineer") {
      // Print must include findings hidden by the reader's current filter.
      await page.getByRole("searchbox", { name: "Find findings" }).fill("does not exist");
      await expect(page.getByText("No findings match")).toBeVisible();
      await page.getByRole("searchbox", { name: "Find findings" }).fill("IMDSv2");
    }
    await page.emulateMedia({ media: "print" });
    await expect(page.locator("html")).toHaveCSS("color-scheme", "light");
    await expect(page.locator("body")).toHaveCSS("background-color", "rgb(255, 255, 255)");
    await expect(
      page.getByRole("heading", {
        name: reader === "Engineer" ? "Engineer report" : "Stakeholder brief",
        exact: true,
      }),
    ).toBeVisible();
    for (const locator of [
      ".review-dock",
      ".question-form",
      ".finding-toolbar",
      ".finding-filters",
      ".report-header-actions",
    ]) {
      await expect(page.locator(locator)).toBeHidden();
    }
    if (reader === "Engineer") {
      await expect(page.locator(".print-finding, #finding-detail")).toHaveCount(12);
      await expect(page.locator(".print-finding").first()).toBeVisible();
    } else {
      await expect(page.locator(".brief-row")).toHaveCount(12);
      await expect(page.locator(".brief-row:not([open]) .brief-row-body").first()).toBeVisible();
    }
    const demo = demos.find(({ id }) => id === "breach-pattern")!;
    const provenance = page.getByRole("complementary", { name: "About this demo" });
    await expect(provenance.getByRole("link", { name: demo.source })).toBeVisible();
    await expect(provenance).toContainText(demo.license);
    const drawings = page.locator(".review-page .architecture-board:visible");
    await expect(drawings).toHaveCount(2);
    for (const drawing of await drawings.all()) {
      const board = (await drawing.boundingBox())!;
      const canvas = (await drawing.locator("..").boundingBox())!;
      expect(board.x).toBeGreaterThanOrEqual(canvas.x - 1);
      expect(board.x + board.width).toBeLessThanOrEqual(canvas.x + canvas.width + 1);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(703);
    if (capture) {
      if (reader === "Engineer") {
        await page.emulateMedia({ media: "screen" });
        await page.getByRole("searchbox", { name: "Find findings" }).clear();
        await page.emulateMedia({ media: "print" });
      }
      await mkdir(screenshots, { recursive: true });
      await page.pdf({
        format: "A4",
        printBackground: true,
        preferCSSPageSize: true,
        path: path.join(screenshots, `breach-pattern-print-${reader.toLowerCase()}.pdf`),
      });
    }
  });
}

test("a saved answer says when the review cannot determine the answer", async ({ page }) => {
  await page.route("**/mock-api/**", (route) => route.abort());
  await page.goto(`${LIVE_URL}/?demo=medicare-platform`);
  const saved = JSON.parse(
    readFileSync(path.join(files, "chats", "medicare-platform.json"), "utf8"),
  ) as DemoChat;
  const question = saved.suggested.find((item) => item.status === "not_determinable")!;
  const chat = page.getByRole("region", { name: "Ask about this architecture" });
  // Only the first two saved questions are shown as prompts (round 4).
  test.skip(
    saved.suggested.indexOf(question) > 1,
    "the not-determinable saved answer is not among the two shown prompts",
  );
  await chat.getByRole("button", { name: question.question, exact: true }).click();
  await expect(
    chat.getByText("ArchiBrief · Not determinable from this review", { exact: true }),
  ).toBeVisible();
});

test("both saved themes are present before hydration and persist across navigation", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.goto(LIVE_URL);
  const toggle = page.getByRole("button", { name: /^Theme:/ });
  const themeNames = ["dark", "light"];
  for (const theme of themeNames) {
    await toggle.click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.getByRole("link", { name: "See a demo review" }).first().click();
    await expect(page.locator("#report-heading")).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.getByRole("link", { name: "Privacy", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.route("**/_next/static/**/*.js", (route) => route.abort());
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
    await page.unroute("**/_next/static/**/*.js");
    await page.getByRole("link", { name: /Back to ArchiBrief/ }).click();
    await expect(toggle).toHaveAccessibleName(new RegExp(`^Theme: ${theme}`, "i"));
  }
});

for (const theme of themes) {
  test(`saved review chat and map contrast on a ${theme} phone`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    await page.addInitScript((value) => localStorage.setItem("archibrief-theme", value), theme);
    await page.route("**/mock-api/**", (route) => route.abort());
    await page.goto(`${LIVE_URL}/?demo=breach-pattern`);
    const chat = page.getByRole("region", { name: "Ask about this architecture" });
    // Step 8: no "Ask questions" button in the bar; the fine print is folded
    // into "About these answers" under the input.
    await chat.scrollIntoViewIfNeeded();
    await chat.getByText("About these answers", { exact: true }).click();
    await expect(chat.getByText("Bound to this report snapshot")).toBeVisible();
    await expect(chat.getByText("Example answers", { exact: true })).toBeVisible();
    await expect(
      chat.getByText("Saved answers may repeat errors in the original report."),
    ).toBeVisible();
    await chat.getByText("Review corrections for this demo", { exact: true }).click();
    await expect(chat.getByText(/SSE-S3/).first()).toBeVisible();
    await expect(chat.getByPlaceholder("Live questions open with public reviews")).toBeDisabled();
    const prompts = chat.locator(".suggested-prompts button");
    for (const prompt of await prompts.all()) {
      const box = (await prompt.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
    }
    await prompts.first().click();
    await expect(chat.getByLabel("Citations").first()).toBeVisible();
    await expect(chat.getByLabel("Cited finding correction").first()).toBeVisible();
    // The priority finding opened on load; its map waits behind "Show on map".
    await page.getByRole("button", { name: "Show on map", exact: true }).click();
    await expect(page.locator("[data-map-mark=attached]").first()).toBeVisible();
    expect(await findContrastFailures(page)).toEqual([]);
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
    await expect(page.locator("main")).not.toContainText(forbiddenCopy);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  });

  for (const width of [390, 1440]) {
    test(`privacy, error and fixture controls fit at ${width}px in ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.addInitScript((value) => localStorage.setItem("archibrief-theme", value), theme);
      const verify = async () => {
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        expect(await findContrastFailures(page)).toEqual([]);
        await expect(page.locator("main")).not.toContainText(forbiddenCopy);
      };
      const record = async (screen: string) => {
        if (!capture || theme !== "dark" || width !== 1440) return;
        await mkdir(screenshots, { recursive: true });
        await page.screenshot({
          path: path.join(screenshots, screen + "-desktop-dark.jpg"),
          fullPage: true,
          quality: 65,
        });
      };
      await page.goto(`${LIVE_URL}/privacy.html`);
      await expect(page.getByRole("heading", { name: "Privacy", exact: true })).toBeVisible();
      await verify();
      await record("privacy");
      // Step 8: a bad demo link says the demo could not be found.
      await page.goto(`${LIVE_URL}/?demo=missing-demo`);
      await expect(
        page.getByRole("heading", { name: "This demo could not be found" }),
      ).toBeVisible();
      await expect(page.getByText("The report was not published")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Edit submission" })).toHaveCount(0);
      await verify();
      await record("error");
      await page.getByRole("button", { name: "Back to the demos" }).click();
      await expect(page.locator("#samples-heading")).toBeInViewport();
      await expect(page).not.toHaveURL(/demo=/);
      await page.goto(FIXTURE_URL);
      // Step 8: the fixture controls are a floating details tab.
      await page.locator("details.fixture-floater > summary").click();
      await expect(page.getByRole("button", { name: "Preflight", exact: true })).toBeVisible();
      await verify();
    });
  }
}
