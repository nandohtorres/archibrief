// The finished demo reviews: opened from static files in
// public/demos with no admin key and no API call at all.
import { expect, test } from "@playwright/test";
import { LIVE_URL } from "../playwright.config";
import { readFile } from "node:fs/promises";

test.describe("demo reviews from saved files", () => {
  test("a direct demo link survives reload and browser history", async ({ page }) => {
    await page.goto(`${LIVE_URL}/?demo=fec-database`);
    await expect(page.locator("#report-heading")).toHaveText(
      "Federal Election Commission databases",
    );
    await page.reload();
    await expect(page.locator("#report-heading")).toHaveText(
      "Federal Election Commission databases",
    );
    await page.getByRole("button", { name: "New review", exact: true }).click();
    await expect(page).not.toHaveURL(/demo=/);
    await page.goBack();
    await expect(page.locator("#report-heading")).toHaveText(
      "Federal Election Commission databases",
    );
    await page.goForward();
    await expect(page.locator("#report-heading")).toHaveCount(0);
  });

  test("corrections accompany saved answers and both downloads", async ({ page }) => {
    await page.goto(`${LIVE_URL}/?demo=breach-pattern`);
    await expect(page.locator("#report-heading")).toBeVisible();
    // Step 8: the fine print sits in the collapsed "About these answers".
    await page.locator("#ask-review details.chat-about > summary").click();
    await expect(
      page.getByRole("complementary", { name: "Saved answer corrections" }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Which issues should I fix first, and why?", exact: true })
      .click();
    await expect(
      page
        .getByRole("complementary", { name: "Cited finding correction" })
        .filter({ hasText: "SSE-S3" }),
    ).toBeVisible();
    const htmlWait = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download", exact: true }).click();
    await page.locator(".download-menu").getByRole("button", { name: "Download report" }).click();
    const htmlDownload = await htmlWait;
    const html = await readFile((await htmlDownload.path())!, "utf8");
    expect(html).toContain("Reviewer note");
    expect(html).toContain("SSE-S3");
    const jsonWait = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download", exact: true }).click();
    await page.locator(".download-menu").getByRole("button", { name: "Export JSON" }).click();
    const jsonDownload = await jsonWait;
    const data = JSON.parse(await readFile((await jsonDownload.path())!, "utf8"));
    expect(data.demo_review.reviewer_notes).toHaveLength(5);
    expect(data.chat_transcript).toHaveLength(1);
  });
  test("the submission form's example strip opens a full report with no upload", async ({
    page,
  }) => {
    const apiCalls: string[] = [];
    await page.route("**/mock-api/**", async (route) => {
      apiCalls.push(route.request().url());
      await route.fulfill({ status: 500, body: "" });
    });

    await page.goto(LIVE_URL);
    const shortcut = page.locator(".submission-demo-strip");
    const toggle = shortcut.locator("summary");
    await expect(shortcut).not.toHaveAttribute("open", "");
    await toggle.focus();
    await toggle.press("Enter");
    const demos = shortcut.getByRole("list", { name: "Finished demo reviews" });
    await expect(demos.getByRole("button")).toHaveCount(3);
    const fec = demos.getByRole("button", { name: "FEC databases: open the full report" });
    await fec.focus();
    await fec.press("Enter");

    await expect(page.locator("#report-heading")).toHaveText(
      "Federal Election Commission databases",
    );
    expect(apiCalls).toEqual([]);
  });

  test("a demo card opens the saved review with its source, reviewer notes and answers", async ({
    page,
  }) => {
    const apiCalls: string[] = [];
    await page.route("**/mock-api/**", async (route) => {
      apiCalls.push(route.request().url());
      await route.fulfill({ status: 500, body: "" });
    });

    await page.goto(LIVE_URL);
    await page.getByRole("button", { name: /The 2019 bank breach pattern/ }).click();

    await expect(page.locator("#report-heading")).toHaveText("The 2019 bank breach pattern");
    await expect(
      page.getByText("Demo review · real public Terraform, checked by hand"),
    ).toBeVisible();
    const provenance = page
      .locator(".report-header")
      .getByRole("complementary", { name: "About this demo" });
    await expect(provenance.getByRole("link", { name: /Rhino Security Labs/ })).toHaveAttribute(
      "href",
      /^https:\/\/github\.com\/RhinoSecurityLabs\//,
    );
    await expect(provenance).toContainText("not Capital One's code");
    await expect(provenance).toContainText("5 findings carry a reviewer note");

    // The stakeholder view shows the note on the finding the model got wrong.
    await page.getByRole("tab", { name: /^Stakeholder/ }).click();
    await expect(page.getByText("Reviewer correction · wrong")).toHaveCount(1);

    // Saved suggested answers read without a model call.
    await page.getByRole("button", { name: "Which issues should I fix first, and why?" }).click();
    await expect(page.getByText(/SSRF-to-S3 attack chain/).first()).toBeVisible();

    // Going deeper on a saved demo starts nothing.
    await page.getByRole("tab", { name: "Engineer" }).click();
    await page.getByRole("button", { name: "Go deeper" }).first().click();
    await expect(page.getByText(/part of the saved demo review/)).toBeVisible();

    expect(apiCalls).toEqual([]);
  });

  test("the landing page's demo link opens the featured real demo", async ({ page }) => {
    const apiCalls: string[] = [];
    await page.route("**/mock-api/**", async (route) => {
      apiCalls.push(route.request().url());
      await route.fulfill({ status: 500, body: "" });
    });
    await page.goto(LIVE_URL);
    await page.getByRole("link", { name: "See a demo review" }).first().click();
    await expect(page.locator("#report-heading")).toHaveText("The 2019 bank breach pattern");
    await page.getByRole("tab", { name: /^Stakeholder/ }).click();
    // One shared Findings heading sits above both reader views (round 4).
    await expect(page.getByRole("tabpanel", { name: "Stakeholder" })).toBeVisible();
    await expect(page.locator("#finding-list-heading")).toHaveText("Findings");
    expect(apiCalls).toEqual([]);
  });

  test("the architecture diagram is drawn from the demo's code and links to its findings", async ({
    page,
  }) => {
    await page.goto(LIVE_URL);
    await page.getByRole("button", { name: /The 2019 bank breach pattern/ }).click();
    const diagram = page.locator("#architecture-impact");
    await expect(diagram.getByRole("heading", { name: "Architecture", exact: true })).toBeVisible();
    // Real resources from the CloudGoat code, not a stock picture.
    const bucket = diagram.getByRole("button", {
      name: /^s3 bucket cg-cardholder-data-bucket, 3 findings$/,
    });
    await expect(bucket).toBeVisible();
    await expect(diagram.getByRole("button", { name: /^internet Internet/ })).toBeVisible();

    await bucket.click();
    await expect(bucket).toHaveAttribute("aria-pressed", "true");
    const panel = diagram.locator(".architecture-panel");
    await expect(panel).toContainText("Configured by: s3 object");
    await panel.getByRole("button", { name: /does not have versioning enabled/ }).click();
    await expect(page.locator("#finding-detail h3")).toContainText(
      "does not have versioning enabled",
    );

    // A finding about something missing is listed apart, not pinned anywhere.
    await expect(diagram.locator(".architecture-account")).toContainText(
      "No aws_cloudtrail resource",
    );

    // The card has its own map and keeps the overview's resource filter.
    await expect(page.getByRole("region", { name: "Location of this finding" })).toContainText(
      "s3 bucket cg-cardholder-data-bucket",
    );
    await expect(bucket).toHaveAttribute("aria-pressed", "true");
  });
});
