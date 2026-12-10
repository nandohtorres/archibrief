// Covers the visitor's "submit review -> view findings -> 'go deeper'"
// critical path.
// Built against out-public (NEXT_PUBLIC_API_BASE_URL="/mock-api" and public
// submissions baked in at build time - see e2e/dev-server.mjs), with every
// network call intercepted via page.route() and answered locally. This
// deliberately never calls real AWS: a live run would trigger a real, paid
// Step Functions execution (Bedrock/AgentCore) on every CI run, which this
// suite must not do.
import { expect, test, type Page } from "@playwright/test";
import { PUBLIC_URL } from "../playwright.config";
import { fillSubmission } from "./support/submission";
import { mockTurnstile } from "./support/turnstile";
import { fixtureReport } from "../lib/fixtures";

const REVIEW_ID = "12345678-1234-4234-8234-123456789abc";

// The upload reservation and the signed PUT, as the API issues them.
async function mockUpload(page: Page): Promise<void> {
  await page.route("**/mock-api/uploads", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        reviewId: REVIEW_ID,
        archiveKey: `uploads/${REVIEW_ID}/archive.tar`,
        uploadUrl: `${PUBLIC_URL}/mock-api/bound-upload`,
        uploadMethod: "PUT",
        uploadHeaders: { "Content-Type": "application/x-tar", "If-None-Match": "*" },
        readToken: "r".repeat(43),
        writeToken: "w".repeat(43),
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      }),
    });
  });
  await page.route("**/mock-api/bound-upload", async (route) => {
    await route.fulfill({ status: 200, headers: { "x-amz-version-id": "e2e-version" }, body: "" });
  });
}

test.describe("live critical path (mocked network)", () => {
  test("submit -> poll -> report -> go deeper", async ({ page }) => {
    await mockTurnstile(page);
    await mockUpload(page);
    await page.route("**/mock-api/reviews", async (route) => {
      expect(route.request().headers()["x-admin-key"]).toBeUndefined();
      await route.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({ reviewId: REVIEW_ID, status: "pending" }),
      });
    });
    // Resolves "complete" on the very first poll - the pending/retry
    // loop itself is covered by the unit tests in tests/frontend for
    // archibrief-app.tsx's polling logic.
    await page.route(/\/mock-api\/reviews\/[^/]+$/, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        // A new review carries the diagram Finalize built from its code.
        body: JSON.stringify({
          ...fixtureReport,
          review_id: REVIEW_ID,
          architecture: {
            version: 1,
            lanes: ["data"],
            nodes: [
              {
                id: "aws_s3_bucket.audit_logs",
                type: "aws_s3_bucket",
                label: "s3 bucket",
                name: "audit_logs",
                module: "",
                lane: "data",
                details: ["s3 bucket versioning"],
                findings: ["finding-001"],
              },
            ],
            edges: [],
            account_findings: [],
            truncated: false,
          },
        }),
      });
    });
    await page.route(/\/mock-api\/reviews\/[^/]+\/findings\/[^/]+\/deeper$/, async (route) => {
      expect(route.request().headers()["x-review-write-token"]).toBe("w".repeat(43));
      const deeperFinding = {
        ...fixtureReport.findings[0],
        record: {
          ...fixtureReport.findings[0].record,
          finding_id: "finding-e2e-deeper-001",
          review_id: REVIEW_ID,
          parent_finding_id: fixtureReport.findings[0].record.finding_id,
          finding: "Deeper explanation of bucket access",
        },
      };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ findings: [deeperFinding] }),
      });
    });

    await page.goto(PUBLIC_URL);
    await expect(page.getByRole("heading", { name: "Submit your Terraform" })).toBeVisible();
    await expect(page.getByLabel("Admin key")).toHaveCount(0);

    await fillSubmission(page);
    await expect(page.getByRole("button", { name: "Start review" })).toBeEnabled();
    await page.getByRole("button", { name: "Start review" }).click();

    await expect(page.locator("#report-heading")).toBeVisible({ timeout: 20_000 });
    await expect(
      page
        .locator("#architecture-impact")
        .getByRole("button", { name: "s3 bucket audit_logs, 1 finding" }),
    ).toBeVisible();

    await expect(page.getByRole("button", { name: "Go deeper" }).first()).toBeVisible();
    await page.getByRole("button", { name: "Go deeper" }).first().click();
    await expect(page.locator("#finding-detail h3")).toHaveText(
      "Deeper explanation of bucket access",
    );
    await expect(page.locator(".finding-list > li")).toHaveCount(fixtureReport.findings.length + 1);
    await expect(page.getByRole("button", { name: "Go deeper", exact: true })).toHaveCount(0);
    await expect(
      page.getByText(/Stakeholder Brief, diagram and chat context cover the original report/),
    ).toBeVisible();
    // Back on the parent, its results show inline instead of a second run.
    await page.locator(".finding-list > li > button").first().click();
    await expect(page.getByText("1 new finding", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Go deeper", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Open full finding" }).click();
    await expect(page.locator("#finding-detail h3")).toHaveText(
      "Deeper explanation of bucket access",
    );
    await expect(page.locator(".finding-list > li")).toHaveCount(fixtureReport.findings.length + 1);
  });

  test("pasted Terraform is uploaded as a tar holding main.tf", async ({ page }) => {
    await mockTurnstile(page);
    await mockUpload(page);
    await page.route("**/mock-api/reviews", async (route) => {
      await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
    });

    // WebKit's request interception drops Blob bodies, so the archive is
    // also read in the page as it's sent.
    await page.addInitScript(() => {
      const send = window.fetch;
      window.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
        if (init?.method === "PUT" && init.body instanceof Blob) {
          void init.body.arrayBuffer().then((buffer) => {
            (window as unknown as { __uploadedFile?: string }).__uploadedFile = new TextDecoder(
              "latin1",
            ).decode(buffer);
          });
        }
        return send.call(window, input, init);
      } as typeof window.fetch;
    });

    await page.goto(PUBLIC_URL);
    await page.getByLabel("Paste code").check();
    await page
      .getByLabel("Terraform code")
      .fill(['resource "aws_s3_bucket" "logs" {', '  bucket = "e2e-logs"', "}", ""].join("\n"));
    await page.getByLabel(/^Report name/).fill("e2e-paste-check");
    await page
      .getByLabel(/^Workload brief/)
      .fill("An internal log bucket for a small team. No regulatory requirements known.");
    await page.getByRole("radio", { name: "No", exact: true }).check();
    await expect(page.getByRole("button", { name: "Start review" })).toBeEnabled();
    await page.getByRole("button", { name: "Start review" }).click();

    const archive = () =>
      page.evaluate(() => (window as unknown as { __uploadedFile?: string }).__uploadedFile ?? "");
    await expect.poll(archive).toContain("main.tf");
    expect(await archive()).toContain("ustar");
    expect(await archive()).toContain('bucket = "e2e-logs"');
  });

  test("deeper analysis refreshes the shared report and survives reload", async ({ page }) => {
    await mockTurnstile(page);
    await mockUpload(page);
    const child = {
      ...fixtureReport.findings[0],
      record: {
        ...fixtureReport.findings[0].record,
        finding_id: "saved-child",
        parent_finding_id: fixtureReport.findings[0].record.finding_id,
        finding: "Durable deeper bucket assessment",
      },
    };
    let saved = false;
    let started = false;
    let failRead = true;
    const job = {
      job_id: "deeper-job",
      parent_finding_id: fixtureReport.findings[0].record.finding_id,
      status: "running",
      deadline: Math.floor(Date.now() / 1000) + 90,
      failure_code: null,
    };
    let paidRequests = 0;
    await page.route("**/mock-api/reviews", (route) =>
      route.fulfill({ json: { reviewId: REVIEW_ID, status: "pending" } }),
    );
    await page.route(`**/mock-api/reviews/${REVIEW_ID}`, (route) => {
      if (saved && failRead) {
        failRead = false;
        return route.fulfill({ status: 503, json: {} });
      }
      return route.fulfill({
        json: {
          ...fixtureReport,
          review_id: REVIEW_ID,
          findings: saved ? [...fixtureReport.findings, child] : fixtureReport.findings,
          deeper_jobs: started ? [{ ...job, status: saved ? "complete" : "running" }] : [],
          report_projection: {
            version: 1,
            children_available: true,
            child_count: saved ? 1 : 0,
            excluded_child_count: 0,
          },
        },
      });
    });
    await page.route(/\/mock-api\/reviews\/[^/]+\/findings\/[^/]+\/deeper$/, (route) => {
      started = true;
      paidRequests++;
      return route.fulfill({
        status: 202,
        json: { status: "pending", job: { ...job, status: "pending" } },
      });
    });
    await page.goto(PUBLIC_URL);
    await fillSubmission(page);
    await page.getByRole("button", { name: "Start review" }).click();
    await expect(page.locator("#report-heading")).toBeVisible();
    await page.getByRole("button", { name: "Go deeper", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Deeper analysis running" })).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("Analysis quality")).toContainText("running");
    saved = true;
    await expect(page.getByText("1 new finding", { exact: true })).toBeVisible({ timeout: 12000 });
    await expect(
      page.getByRole("button", { name: "Go deeper", exact: true }),
      "a finished run replaces the button with its inline results",
    ).toHaveCount(0);
    await page.getByRole("tab", { name: /^Stakeholder/ }).click();
    // The wide detail pane repeats the title visually; the row heading is the real one.
    await expect(
      page.getByRole("heading", { name: "Durable deeper bucket assessment", exact: true }),
    ).toBeVisible();
    await page.reload();
    await expect(page.locator(".finding-list > li")).toHaveCount(fixtureReport.findings.length + 1);
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download", exact: true }).click();
    await page.locator(".download-menu").getByRole("button", { name: "Export JSON" }).click();
    const stream = await (await download).createReadStream();
    let contents = "";
    for await (const chunk of stream!) contents += chunk.toString();
    expect(
      JSON.parse(contents).findings.some(
        (f: { record: { finding_id: string } }) => f.record.finding_id === "saved-child",
      ),
    ).toBe(true);
    expect(paidRequests).toBe(1);
  });

  test("failed deeper jobs stay visible without another model request", async ({ page }) => {
    await mockTurnstile(page);
    await mockUpload(page);
    let requested = 0;
    const job = {
      job_id: "failed-job",
      parent_finding_id: fixtureReport.findings[0].record.finding_id,
      deadline: Math.floor(Date.now() / 1000) + 60,
      failure_code: "analysis_failed",
    };
    await page.route("**/mock-api/reviews", (route) =>
      route.fulfill({ json: { reviewId: REVIEW_ID, status: "pending" } }),
    );
    await page.route(`**/mock-api/reviews/${REVIEW_ID}`, (route) =>
      route.fulfill({
        json: {
          ...fixtureReport,
          review_id: REVIEW_ID,
          deeper_jobs: requested ? [{ ...job, status: "failed" }] : [],
        },
      }),
    );
    await page.route(/\/mock-api\/reviews\/[^/]+\/findings\/[^/]+\/deeper$/, (route) => {
      requested++;
      return route.fulfill({ status: 202, json: { job: { ...job, status: "pending" } } });
    });
    await page.goto(PUBLIC_URL);
    await fillSubmission(page);
    await page.getByRole("button", { name: "Start review" }).click();
    await expect(page.locator("#report-heading")).toBeVisible();
    await page.getByRole("button", { name: "Go deeper", exact: true }).click();
    await expect(page.getByText(/Deeper analysis could not finish/)).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("Analysis quality")).toContainText("failed");
    await expect(page.locator(".finding-list > li")).toHaveCount(fixtureReport.findings.length);
    expect(requested).toBe(1);
  });

  test("a stalled status read cannot wait beyond the saved job deadline", async ({ page }) => {
    await mockTurnstile(page);
    await mockUpload(page);
    let requested = 0;
    await page.route("**/mock-api/reviews", (route) =>
      route.fulfill({ json: { reviewId: REVIEW_ID, status: "pending" } }),
    );
    await page.route(`**/mock-api/reviews/${REVIEW_ID}`, async (route) => {
      if (requested) return; // deliberately leave the read unresolved
      await route.fulfill({ json: { ...fixtureReport, review_id: REVIEW_ID } });
    });
    await page.route(/\/mock-api\/reviews\/[^/]+\/findings\/[^/]+\/deeper$/, (route) => {
      requested++;
      return route.fulfill({
        status: 202,
        json: {
          job: {
            job_id: "stalled",
            parent_finding_id: fixtureReport.findings[0].record.finding_id,
            status: "pending",
            failure_code: null,
            deadline: Date.now() / 1000 + 4,
          },
        },
      });
    });
    await page.goto(PUBLIC_URL);
    await fillSubmission(page);
    await page.getByRole("button", { name: "Start review" }).click();
    await expect(page.locator("#report-heading")).toBeVisible();
    await page.getByRole("button", { name: "Go deeper", exact: true }).click();
    await expect(page.getByText(/couldn't confirm the deeper job's status in time/)).toBeVisible({
      timeout: 8000,
    });
    await expect(page.getByLabel("Analysis quality")).toContainText("pending");
    expect(requested).toBe(1);
  });
});

test("the progress screen appears at once and shows the diagram while the review runs", async ({
  page,
}) => {
  await mockTurnstile(page);
  let releaseUpload!: () => void;
  const uploadHeld = new Promise<void>((resolve) => (releaseUpload = resolve));
  await page.route("**/mock-api/uploads", async (route) => {
    await uploadHeld;
    await route.fulfill({
      json: {
        reviewId: REVIEW_ID,
        archiveKey: `uploads/${REVIEW_ID}/archive.tar`,
        uploadUrl: `${PUBLIC_URL}/mock-api/bound-upload`,
        uploadMethod: "PUT",
        uploadHeaders: { "Content-Type": "application/x-tar", "If-None-Match": "*" },
        readToken: "r".repeat(43),
        writeToken: "w".repeat(43),
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      },
    });
  });
  await page.route("**/mock-api/bound-upload", (route) =>
    route.fulfill({ status: 200, headers: { "x-amz-version-id": "v" }, body: "" }),
  );
  await page.route("**/mock-api/reviews", (route) =>
    route.fulfill({ status: 202, json: { reviewId: REVIEW_ID, status: "pending" } }),
  );
  const preview = {
    version: 1,
    lanes: ["data"],
    nodes: [
      {
        id: "aws_s3_bucket.audit_logs",
        type: "aws_s3_bucket",
        label: "s3 bucket",
        name: "audit_logs",
        module: "",
        lane: "data",
        details: [],
        findings: [],
      },
    ],
    edges: [],
    account_findings: [],
    truncated: false,
  };
  let finished = false;
  await page.route(/\/mock-api\/reviews\/[^/]+$/, (route) =>
    route.fulfill({
      json: finished
        ? { ...fixtureReport, review_id: REVIEW_ID }
        : {
            reviewId: REVIEW_ID,
            status: "pending",
            currentStage: "reasoning",
            architecture: preview,
          },
    }),
  );

  await page.goto(PUBLIC_URL);
  await fillSubmission(page);
  await page.getByRole("button", { name: "Start review" }).click();
  // Before the upload has even been answered.
  const status = page.locator(".review-loading-status");
  const timeline = page.getByRole("list", { name: "Review stages" });
  await expect(status).toContainText("Step 1 of 7");
  await expect(status).toContainText("Uploading your Terraform");
  await expect(timeline.getByRole("listitem")).toHaveCount(7);
  await expect(page.getByRole("button", { name: "Cancel waiting" })).toHaveCount(0);
  releaseUpload();
  await expect(page.getByRole("heading", { name: "Architecture", exact: true })).toBeVisible();
  await expect(status).toContainText("Step 4 of 7");
  await expect(status).toContainText("Reasoning over the architecture and evidence");
  await expect(timeline.locator('li[data-state="complete"]')).toHaveCount(3);
  await expect(timeline.locator('[aria-current="step"]')).toContainText(
    "Reasoning over the architecture and evidence",
  );
  await expect(page.getByRole("button", { name: "Cancel waiting" })).toBeVisible();
  await expect(page.getByRole("button", { name: /pause|skip/i })).toHaveCount(0);
  await expect(page.getByText(/GET \/reviews/)).toHaveCount(0);
  finished = true;
  await expect(page.locator("#report-heading")).toBeVisible({ timeout: 15_000 });
});
