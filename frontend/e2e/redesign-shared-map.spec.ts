import { expect, test } from "@playwright/test";
import fecGraph from "../public/demos/architecture/fec-database.json";
import fecReport from "../public/demos/reports/fec-database.json";
import { LIVE_URL } from "../playwright.config";

const bank = `${LIVE_URL}/?demo=breach-pattern`;
const fec = `${LIVE_URL}/?demo=fec-database`;
const medicare = `${LIVE_URL}/?demo=medicare-platform`;
const ec2 = "aws_instance.ec2-vulnerable-proxy-server";

test("the overview applies a resource filter without changing the counts on its boxes", async ({
  page,
}) => {
  await page.goto(bank);
  const overview = page.getByRole("region", { name: "Architecture", exact: true });
  await expect(overview).toContainText(
    "11 of 12 findings are placed on the map (15 links). 1 is not placed.",
  );
  const bucket = overview.getByRole("button", {
    name: /^s3 bucket cg-cardholder-data-bucket,/,
  });
  await expect(bucket).toHaveAccessibleName("s3 bucket cg-cardholder-data-bucket, 3 findings");
  const boxCounts = overview.locator(".architecture-node-count");
  const countsBefore = await boxCounts.allTextContents();
  await bucket.press("Enter");
  await expect(bucket).toBeFocused();
  await expect(bucket).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".map-filter")).toContainText("cg-cardholder-data-bucket");
  const list = page.getByRole("list", { name: "Findings", exact: true });
  await expect(list.locator(":scope > li")).toHaveCount(3);
  expect(await boxCounts.allTextContents()).toEqual(countsBefore);
  await overview.getByRole("button", { name: "View filtered findings" }).press("Enter");
  await expect(page.getByRole("heading", { name: "Findings", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(overview.getByRole("button", { name: "View filtered findings" })).toBeFocused();

  await page.getByRole("searchbox", { name: "Find findings" }).fill("versioning");
  await expect(list.locator(":scope > li")).toHaveCount(1);
  await expect(bucket).toHaveAccessibleName("s3 bucket cg-cardholder-data-bucket, 1 finding");
  await page.getByRole("button", { name: "Clear map filter" }).press("Space");
  await expect(bucket).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator(".map-filter")).toHaveCount(0);
  await expect(page.getByRole("searchbox", { name: "Find findings" })).toHaveValue("versioning");

  const internet = overview.getByRole("button", { name: /internet Internet, no findings shown/i });
  await expect(internet).toBeVisible();
  await internet.press("Enter");
  await expect(page.getByRole("heading", { name: "No findings match" })).toBeVisible();
  // Step 8: no "Open recommended first action" to reset the list; clearing
  // the map filter and the search brings every finding back.
  await page.getByRole("button", { name: "Clear map filter" }).press("Enter");
  await expect(page.locator(".map-filter")).toHaveCount(0);
  await page.getByRole("searchbox", { name: "Find findings" }).clear();
  await expect(list.locator(":scope > li")).toHaveCount(12);
});

test("opening findings changes only the card map and only attached boxes light up", async ({
  page,
}) => {
  await page.goto(bank);
  const overview = page.locator("#architecture-impact .architecture-board");
  await expect(overview).toBeVisible();
  const overviewBefore = await overview.innerHTML();
  // The priority finding (the attack chain) is open on load.
  const location = page.getByRole("region", { name: "Location of this finding" });
  const attached = location.locator('[data-map-mark="attached"]');
  await expect(attached).toHaveCount(1);
  await expect(attached).toHaveAttribute("data-node-id", ec2);
  await expect(location.locator('[data-map-mark="context"]').first()).toBeVisible();
  await expect(location).toContainText("Highlighted resources:");
  const cardBoard = location.locator(".architecture-board");
  // Both focused maps draw the same graph edges; the geometry follows each
  // card's width since step 8, so compare the edges rather than their paths.
  const edgeIds = (board: typeof overview) =>
    board
      .locator(".architecture-edge")
      .evaluateAll((edges) =>
        edges.map((edge) => `${edge.getAttribute("data-from")}>${edge.getAttribute("data-to")}`),
      );
  expect(await edgeIds(cardBoard)).toEqual(await edgeIds(overview));
  await page
    .locator(".finding-list > li > button")
    .filter({ hasText: "versioning enabled" })
    .click();
  await expect(attached).toHaveAttribute("data-node-id", /s3_bucket/);
  expect(await overview.innerHTML()).toBe(overviewBefore);

  await page.goto(medicare);
  await expect(location).toContainText("Not placed on the map.");
  await expect(cardBoard).toHaveCount(0);
  await expect(location).not.toContainText(/whole.account/i);
});

for (const width of [1440, 390]) {
  for (const theme of ["light", "dark"] as const) {
    test(`both maps stay inside the page at ${width}px in ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.addInitScript((chosen) => localStorage.setItem("archibrief-theme", chosen), theme);
      await page.goto(bank);
      const location = page.getByRole("region", { name: "Location of this finding" });
      // Phones open on the list (results first, 2026-12-10); open the priority finding.
      if ((page.viewportSize()?.width ?? 1440) < 900)
        await page.locator(".finding-list > li > button[aria-expanded=true]").click();
      const drawing = location.locator(".architecture-canvas");

      if (width === 390) {
        const show = location.getByRole("button", { name: "Show on map", exact: true });
        await expect(show).toHaveAttribute("aria-expanded", "false");
        await expect(drawing).toBeHidden();
        expect((await show.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        const recommendation = await page
          .getByRole("heading", { name: "Recommendation" })
          .boundingBox();
        const evidence = await page
          .getByRole("heading", { name: "Observed evidence" })
          .boundingBox();
        expect(recommendation!.y).toBeLessThan(evidence!.y);
        await show.press("Space");
        await expect(location.getByRole("button", { name: "Hide map" })).toHaveAttribute(
          "aria-expanded",
          "true",
        );
      }
      await expect(drawing).toBeVisible();
      const attached = location.locator('[data-map-mark="attached"]');
      await expect
        .poll(async () => {
          const view = (await drawing.boundingBox())!;
          const box = (await attached.boundingBox())!;
          return (
            box.x >= view.x &&
            box.x + box.width <= view.x + view.width &&
            box.y >= view.y &&
            box.y + box.height <= view.y + view.height
          );
        })
        .toBe(true);

      const overview = page.locator("#architecture-impact");
      const viewport = overview.locator(".architecture-canvas");
      // Step 8: the focused maps fit their cards at both widths (the phone
      // map stacks top to bottom), so neither scrolls sideways, and the
      // overview stays inside the 1040px content width.
      await expect(overview.getByText("Scroll sideways to see all lanes")).toHaveCount(0);
      for (const canvas of [viewport, drawing]) {
        expect(await canvas.evaluate((element) => element.scrollWidth)).toBe(
          await canvas.evaluate((element) => element.clientWidth),
        );
      }
      expect((await viewport.boundingBox())!.width).toBeLessThanOrEqual(1040);
      const visibleRightmostBox = await viewport.evaluate((canvas) => {
        canvas.scrollLeft = canvas.scrollWidth;
        const viewport = canvas.getBoundingClientRect();
        const boxes = Array.from(canvas.querySelectorAll(".architecture-node"), (node) =>
          node.getBoundingClientRect(),
        );
        const rightmost = boxes.reduce((right, box) => (box.right > right.right ? box : right));
        return (
          rightmost.left >= viewport.left &&
          rightmost.right <= viewport.right &&
          rightmost.height >= 44 &&
          rightmost.width >= 44
        );
      });
      expect(visibleRightmostBox).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);

      if (width === 390 && theme === "dark") {
        // Phones show one finding at a time; go back to the list first.
        if (await page.locator(".mobile-back").isVisible())
          await page.locator(".mobile-back").click();
        await page
          .locator(".finding-list > li > button")
          .filter({ hasText: "does not require IMDSv2 tokens" })
          .click();
        await location.getByRole("button", { name: "Show on map" }).click();
        const jump = location.getByRole("button", { name: "Center iam role cg-banking-WAF-Role" });
        await jump.press("Enter");
        await expect(jump).toBeFocused();
        const role = location.locator(
          '[data-map-mark=attached][data-node-id="aws_iam_role.cg-banking-WAF-Role"]',
        );
        const canvas = (await drawing.boundingBox())!;
        const box = (await role.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(canvas.x);
        expect(box.x + box.width).toBeLessThanOrEqual(canvas.x + canvas.width);
      }
    });
  }
}

test("the Medicare overview and an attached finding fit at desktop width", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(medicare);
  await page.locator(".finding-list > li > button").filter({ hasText: "Both KMS keys" }).click();
  const maps = page.locator(
    "#architecture-impact .architecture-canvas, #finding-detail .architecture-canvas",
  );
  await expect(maps).toHaveCount(2);
  for (const map of await maps.all()) {
    const { scrollWidth, clientWidth, fontSize } = await map.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      fontSize: parseFloat(
        getComputedStyle(element.querySelector(".architecture-node-type")!).fontSize,
      ),
    }));
    expect(scrollWidth).toBe(clientWidth);
    expect(fontSize).toBeGreaterThanOrEqual(12);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1440);
});

test("measure FEC finding opening through the next painted card map", async ({
  page,
}, testInfo) => {
  const targets = fecReport.findings
    .map(({ record }) => ({
      title: record.finding,
      attached: fecGraph.nodes
        .filter((node) => node.findings.includes(record.finding_id))
        .map(({ id }) => id),
    }))
    .filter(({ attached }) => attached.length > 0);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(fec);
  await expect(page.locator("#architecture-impact")).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  const samples = await page.evaluate(async (targets) => {
    const buttons = [
      ...document.querySelectorAll<HTMLButtonElement>(".finding-list > li > button"),
    ];
    const measurements: { updateMs: number; paintMs: number }[] = [];
    // Warm up each target once, then switch between them for three measured passes.
    for (let pass = 0; pass < 4; pass++) {
      for (const { title, attached } of targets) {
        const button = buttons.find((item) => item.querySelector("strong")?.textContent === title)!;
        if (button.getAttribute("aria-expanded") === "true") continue;
        const start = performance.now();
        button.click();
        await Promise.resolve();
        const updateMs = performance.now() - start;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const paintMs = performance.now() - start;
        const marks = Array.from(
          document.querySelectorAll("#finding-detail [data-map-mark='attached']"),
          (box) => box.getAttribute("data-node-id"),
        );
        if (marks.length !== attached.length || !attached.every((id) => marks.includes(id))) {
          throw new Error(`Incorrect FEC highlight for ${title}`);
        }
        if (pass > 0) measurements.push({ updateMs, paintMs });
      }
    }
    return measurements;
  }, targets);
  const percentile = (values: number[], fraction: number) =>
    values.sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];
  const result = {
    samples: samples.length,
    updateP95Ms: percentile(
      samples.map(({ updateMs }) => updateMs),
      0.95,
    ),
    paintP50Ms: percentile(
      samples.map(({ paintMs }) => paintMs),
      0.5,
    ),
    paintP95Ms: percentile(
      samples.map(({ paintMs }) => paintMs),
      0.95,
    ),
    paintMaxMs: Math.max(...samples.map(({ paintMs }) => paintMs)),
  };
  expect(result.samples).toBe(36);
  console.log("FEC map performance", result);
  await testInfo.attach("fec-map-performance", {
    body: JSON.stringify(result, null, 2),
    contentType: "application/json",
  });
});
