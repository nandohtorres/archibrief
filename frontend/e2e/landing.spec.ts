// The landing page above the submission flow, and how submissions answer
// when they are paused or refused.
import { expect, test } from "@playwright/test";
import { BRIEF_ENTRIES, COMPARISON_LABEL } from "../lib/stakeholder-brief";
import bankReport from "../public/demos/reports/breach-pattern.json";
import { FIXTURE_URL, LIVE_URL, PUBLIC_URL } from "../playwright.config";
import { fillSubmission } from "./support/submission";
import { mockTurnstile } from "./support/turnstile";

test.describe("landing page", () => {
  test("shows the pitch, the real demos and the full submission form", async ({ page }) => {
    await page.goto(LIVE_URL);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "See your AWS architecture the way an attacker would, then fix it with evidence.",
    );
    await expect(
      page.getByRole("heading", { name: "Saved reviews of public AWS code" }),
    ).toBeVisible();
    await expect(page.getByRole("heading", { name: "One finding, two readers" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Submit your Terraform" })).toBeVisible();
    const shortcut = page.locator(".submission-demo-strip");
    await expect(shortcut.locator("summary")).toHaveText(
      "No Terraform to submit? Open a finished demo",
    );
    await expect(shortcut.getByRole("list")).toBeHidden();
    // Visitors learn there's a daily limit before they submit; there's no key field.
    await expect(page.locator(".limits-note")).toContainText("a few run each day");
    await expect(page.getByLabel("Admin key")).toHaveCount(0);
    await expect(page.locator(".boundary-callout")).toContainText(
      "Before you submit: remove secrets and customer data",
    );
    await expect(page.getByLabel("Report name")).toBeVisible();
    await expect(page.getByLabel("Workload brief")).toBeVisible();
    await expect(page.getByRole("radio", { name: "Upload file" })).toBeChecked();
    await page.getByRole("radio", { name: "Paste code" }).check();
    await expect(page.getByRole("textbox", { name: "Terraform code" })).toBeVisible();
    await page.getByRole("radio", { name: "Upload file" }).check();
    await expect(page.locator("#terraform-archive")).toBeAttached();
    await expect(page.getByRole("radiogroup", { name: "Regulatory requirements" })).toBeVisible();

    await page.getByRole("link", { name: "Submit your own Terraform" }).click();
    await expect(page).toHaveURL(/#submit$/);
  });

  test("the example cards and map use the saved bank finding and its catalogue", async ({
    page,
  }) => {
    await page.goto(LIVE_URL);
    const record = bankReport.findings.find(
      ({ record }) => record.finding_id === "e0eff08e-bd54-4d2f-bb01-ac17890eb13d",
    )!.record;
    const example = page.getByRole("region", { name: "One finding, two readers" });
    // Step 8: one card, swapped in place by a centered Engineer | Stakeholder switch.
    const cards = example.getByRole("article");
    const switcher = example.getByRole("group", { name: "Reader" });
    await expect(cards).toHaveCount(1);
    await expect(
      page.getByRole("heading", { name: "Built for both sides of the approval" }),
    ).toHaveCount(0);
    await expect(example.locator(".landing-reader-description")).toContainText("the proposed fix");
    await expect(switcher.getByRole("button", { name: "Engineer" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(cards).toContainText(record.finding);
    for (const field of [record.risk_impact, record.evidence, record.recommendation]) {
      await expect(cards).toContainText(field);
    }
    await switcher.getByRole("button", { name: "Stakeholder" }).click();
    await expect(cards).toHaveCount(1);
    await expect(example.locator(".landing-reader-description")).toContainText(
      "what would still be exposed",
    );
    const entry = BRIEF_ENTRIES.ec2_imdsv2;
    await expect(cards).toContainText(entry.title);
    await expect(cards).toContainText(entry.risk);
    await expect(cards.getByText(COMPARISON_LABEL, { exact: true })).toHaveCount(0);
    await expect(cards).toContainText(entry.work);
    await expect(example.getByRole("button", { name: /simple|detailed/i })).toHaveCount(0);
    const map = page.getByRole("region", { name: "Architecture drawn from the code" });
    const resource = map.getByRole("button", { name: /ec2-vulnerable-proxy-server/ });
    await expect(map.locator(".architecture-panel")).toHaveCount(0);
    await expect(map.getByText("How this is drawn:", { exact: true })).toHaveCount(0);
    await resource.click();
    await expect(resource).toHaveAttribute("aria-pressed", "true");
    await expect(example.getByRole("link", { name: "Open the saved bank demo" })).toHaveAttribute(
      "href",
      "/?demo=breach-pattern",
    );
    await expect(page.locator("#samples .landing-stack")).toHaveCount(3);
  });

  test("a build without public submissions says so and sends nothing", async ({ page }) => {
    let called = false;
    await page.route("**/mock-api/**", async (route) => {
      called = true;
      await route.fulfill({ status: 500, body: "" });
    });
    await page.goto(LIVE_URL);
    await fillSubmission(page);
    await page.getByRole("button", { name: "Start review" }).click();

    await expect(page.locator(".submit-notice")).toContainText("paused right now");
    expect(called).toBe(false);
    await expect(page.getByRole("heading", { name: "Submit your Terraform" })).toBeVisible();
  });

  test("a refused upload gets a plain message, not an error screen", async ({ page }) => {
    await mockTurnstile(page);
    await page.route("**/mock-api/uploads", (route) =>
      route.fulfill({
        status: 403,
        contentType: "application/json",
        body: '{"error":"challenge_rejected"}',
      }),
    );
    await page.goto(PUBLIC_URL);
    await fillSubmission(page);
    await expect(page.getByRole("button", { name: "Start review" })).toBeEnabled();
    await page.getByRole("button", { name: "Start review" }).click();

    await expect(page.locator(".submit-notice")).toContainText("Verification expired");
    await expect(page.getByText("challenge_rejected")).toHaveCount(0);
  });

  test("the hero link opens a review at the top of the page", async ({ page }) => {
    await page.goto(FIXTURE_URL);
    await page.getByRole("link", { name: "See a demo review" }).click();
    await expect(page.locator("#report-heading")).toBeVisible();
    // Opened from far down the page, the report still starts at the top.
    await expect(page.locator("#report-heading")).toBeInViewport();
    expect(await page.evaluate(() => window.scrollY)).toBeLessThan(50);
  });

  test("the logo goes back to the home page from a report", async ({ page }) => {
    await page.goto(LIVE_URL);
    await page.getByRole("link", { name: "See a demo review" }).click();
    await expect(page.locator("#report-heading")).toBeVisible();
    await page.getByRole("button", { name: "ArchiBrief home" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toContainText(
      "the way an attacker would",
    );
    await expect(page.locator("#report-heading")).toHaveCount(0);
    expect(await page.evaluate(() => window.scrollY)).toBeLessThan(50);
  });

  test("a header link opens its home page section from a report", async ({ page }) => {
    await page.goto(LIVE_URL);
    // Site pages keep the section links.
    await page.getByRole("navigation", { name: "Sections" }).getByText("How it works").click();
    await expect(page.locator("#how-heading")).toBeInViewport();
    await page.getByRole("link", { name: "See a demo review" }).click();
    await expect(page.locator("#report-heading")).toBeVisible();
    // Step 8: the review bar drops the section links; New review leads home.
    await expect(page.getByRole("navigation", { name: "Sections" })).toBeHidden();
    await page.getByRole("button", { name: "New review" }).click();
    await expect(page.locator("#report-heading")).toHaveCount(0);
    await expect(page.locator("#submit")).toBeInViewport();
  });
});
