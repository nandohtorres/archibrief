import { expect, test, type Locator, type Page } from "@playwright/test";
import bankGraph from "../public/demos/architecture/breach-pattern.json";
import fecGraph from "../public/demos/architecture/fec-database.json";
import medicareGraph from "../public/demos/architecture/medicare-platform.json";
import { LIVE_URL } from "../playwright.config";

// Step 8: the focused, demo-style map. It is built from the saved graph, so
// these checks read the same JSON the page draws from.
const graphs = {
  "breach-pattern": bankGraph,
  "fec-database": fecGraph,
  "medicare-platform": medicareGraph,
} as const;
const ec2 = "aws_instance.ec2-vulnerable-proxy-server";

async function drawnEdges(map: Locator) {
  return map
    .locator("path.architecture-edge")
    .evaluateAll((paths) =>
      paths.map((path) => `${path.getAttribute("data-from")}>${path.getAttribute("data-to")}`),
    );
}

// Every map on the page sits inside its card: the drawing is no wider than
// the card, and the page itself never scrolls sideways.
async function expectMapsInsideCards(page: Page, width: number) {
  const maps = page.locator(".review-page [data-review-map]:visible");
  expect(await maps.count()).toBeGreaterThan(0);
  for (const map of await maps.all()) {
    const fit = await map.evaluate((shell) => {
      const card = shell.closest(".report-section, .finding-architecture")!.getBoundingClientRect();
      const frame = shell.getBoundingClientRect();
      const canvas = shell.querySelector(".architecture-canvas")!;
      const board = shell.querySelector(".architecture-board")!.getBoundingClientRect();
      return {
        frameInCard: frame.left >= card.left - 1 && frame.right <= card.right + 1,
        boardInFrame: board.left >= frame.left - 1 && board.right <= frame.right + 1,
        noSidewaysScroll: canvas.scrollWidth <= canvas.clientWidth + 1,
      };
    });
    expect(fit).toEqual({ frameInCard: true, boardInFrame: true, noSidewaysScroll: true });
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
}

for (const width of [1440, 390]) {
  for (const id of Object.keys(graphs)) {
    test(`${id}: focused maps stay inside their cards at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto(`${LIVE_URL}/?demo=${id}`);
      // Phones open on the list (results first, 2026-12-10); open the priority finding.
      if ((page.viewportSize()?.width ?? 1440) < 900)
        await page.locator(".finding-list > li > button[aria-expanded=true]").click();
      const overview = page.locator("#architecture-impact [data-review-map]");
      await expect(overview).toHaveAttribute(
        "data-focus-map",
        width === 1440 ? "horizontal" : "vertical",
      );
      const toggle = page.locator("#finding-detail .finding-map-toggle");
      if (width === 390 && (await toggle.count())) await toggle.click();
      await expectMapsInsideCards(page, width);
      await overview.getByRole("button", { name: /^Show all \d+ resources$/ }).click();
      // The full lane view may scroll sideways on a phone, inside its card.
      if (width === 1440) await expectMapsInsideCards(page, width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    });
  }
}

test("the focused bank map folds the network into a zone and the security groups into the EC2 box", async ({
  page,
}) => {
  await page.goto(`${LIVE_URL}/?demo=breach-pattern`);
  const overview = page.locator("#architecture-impact");
  const zone = overview.locator(".focus-zone");
  await expect(zone).toHaveCount(1);
  await expect(zone).toContainText("VPC cg-vpc · subnet cg-public-subnet-1");
  // The zone carries the two findings on its subnets and VPC.
  await expect(zone.locator(".focus-zone-count")).toContainText("2");
  const proxy = overview.locator(`.focus-node[data-node-id="${ec2}"]`);
  await expect(proxy.locator(".focus-node-subtitle")).toHaveText("2 security groups · key pair");
  await expect(proxy).toHaveAccessibleName(
    /^instance ec2-vulnerable-proxy-server, 5 findings; uses security groups cg-ec2-http-security-group and cg-ec2-ssh-security-group \(1 finding\), key pair cg-ec2-key-pair$/,
  );
  // The proxy sits inside the zone; the role and bucket do not.
  const inside = await zone.evaluate((element, id) => {
    const z = element.getBoundingClientRect();
    const box = (selector: string) =>
      element.parentElement!.querySelector(selector)!.getBoundingClientRect();
    const within = (b: DOMRect) =>
      b.left >= z.left && b.right <= z.right && b.top >= z.top && b.bottom <= z.bottom;
    return {
      proxy: within(box(`[data-node-id="${id}"]`)),
      role: within(box('[data-node-id="aws_iam_role.cg-banking-WAF-Role"]')),
    };
  }, ec2);
  expect(inside).toEqual({ proxy: true, role: false });
  // Risk colours and the legend; never "Checked, fine".
  await expect(proxy).toHaveAttribute("data-risk", "high");
  await expect(overview.locator(".focus-node", { hasText: "Internet" })).toHaveAttribute(
    "data-risk",
    "none",
  );
  const legend = overview.getByLabel("Diagram legend");
  for (const text of ["High risk", "Needs review", "No findings shown"]) {
    await expect(legend).toContainText(text);
  }
  await expect(overview).not.toContainText(/checked, fine/i);

  // The folded security groups stay selectable from the EC2 panel.
  await proxy.click();
  const panel = overview.locator(".architecture-panel");
  await panel
    .getByRole("button", { name: "security group cg-ec2-http-security-group, 1 finding" })
    .click();
  await expect(page.locator(".map-filter")).toContainText("cg-ec2-http-security-group");
  await expect(proxy).toHaveAttribute("data-holds-selected", "");
});

test("Show all reveals all 12 bank resources and returns to the focused map", async ({ page }) => {
  await page.goto(`${LIVE_URL}/?demo=breach-pattern`);
  const overview = page.locator("#architecture-impact");
  const boxes = overview.locator(".architecture-node");
  await expect(boxes).toHaveCount(4);
  const toggle = overview.getByRole("button", { name: "Show all 12 resources" });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await expect(boxes).toHaveCount(12);
  expect((await boxes.evaluateAll((all) => all.map((box) => box.dataset.nodeId))).sort()).toEqual(
    bankGraph.nodes.map(({ id }) => id).sort(),
  );
  await expect(overview.locator(".focus-zone")).toHaveCount(0);
  const back = overview.getByRole("button", { name: "Show the focused map" });
  await expect(back).toHaveAttribute("aria-pressed", "true");
  await back.click();
  await expect(boxes).toHaveCount(4);
});

for (const [id, graph] of Object.entries(graphs)) {
  test(`${id}: every drawn edge is an edge the graph holds`, async ({ page }) => {
    const held = new Set(graph.edges.map(({ from, to }) => `${from}>${to}`));
    await page.goto(`${LIVE_URL}/?demo=${id}`);
    const overview = page.locator("#architecture-impact");
    await expect(overview.locator(".architecture-node").first()).toBeVisible();
    const maps = [overview, page.locator("#finding-detail")];
    for (const map of maps) {
      for (const edge of await drawnEdges(map)) expect(held).toContain(edge);
    }
    await overview.getByRole("button", { name: /^Show all \d+ resources$/ }).click();
    const all = await drawnEdges(overview);
    for (const edge of all) expect(held).toContain(edge);
    expect(all).toHaveLength(graph.edges.length);
  });
}

test("the bank map draws no EC2 to role or role to bucket route", async ({ page }) => {
  await page.goto(`${LIVE_URL}/?demo=breach-pattern`);
  await expect(page.locator("#architecture-impact .focus-zone")).toBeVisible();
  const edges = await drawnEdges(page.locator("#architecture-impact"));
  expect(edges).toEqual(["internet>aws_internet_gateway.cg-internet-gateway"]);
});

test("a finding on a folded security group lights the box that lists it", async ({ page }) => {
  await page.goto(`${LIVE_URL}/?demo=breach-pattern`);
  await page.locator(".finding-list > li > button").filter({ hasText: "accept only HTTP" }).click();
  const location = page.getByRole("region", { name: "Location of this finding" });
  await expect(location).toContainText(
    "security group cg-ec2-http-security-group is listed on instance ec2-vulnerable-proxy-server",
  );
  const map = location.locator(".architecture-board");
  await expect(map.locator('[data-map-mark="attached"]')).toHaveCount(0);
  await expect(map.locator(`[data-node-id="${ec2}"]`)).toHaveAttribute(
    "data-map-mark",
    "contains-attached",
  );
  await location.getByRole("button", { name: "Show all 12 resources" }).click();
  await expect(map.locator('[data-map-mark="attached"]')).toHaveCount(2);
});
