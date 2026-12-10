import { expect, test, type Page } from "@playwright/test";
import { PUBLIC_URL } from "../playwright.config";
import { fixtureReport } from "../lib/fixtures";
import { fillSubmission, SAMPLE_ARCHIVE } from "./support/submission";
import { mockTurnstile } from "./support/turnstile";
import { MAX_ARCHIVE_BYTES } from "../lib/submission-limits";

const REVIEW_ID = "12345678-1234-4234-8234-123456789abc";

async function reservation(
  page: Page,
  url: string,
  options: { quota?: boolean; version?: boolean; reviewId?: string } = {},
) {
  const reviewId = options.reviewId ?? REVIEW_ID;
  await page.route("**/mock-api/uploads", async (route) => {
    const request = route.request().postDataJSON();
    expect(request.archive_size).toBeGreaterThan(0);
    expect(request.archive_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(request.review_id).toBeUndefined();
    await route.fulfill({
      status: options.quota ? 429 : 200,
      contentType: "application/json",
      body: JSON.stringify(
        options.quota
          ? { error: "upload_limit_reached" }
          : {
              reviewId: reviewId,
              archiveKey: `uploads/${reviewId}/archive.tar`,
              uploadUrl: `${url}/mock-api/bound-upload`,
              uploadMethod: "PUT",
              uploadHeaders: {
                "Content-Type": "application/x-tar",
                "If-None-Match": "*",
                "x-amz-checksum-sha256": "fixture-checksum",
              },
              readToken: "r".repeat(43),
              writeToken: "w".repeat(43),
              expiresAt: Math.floor(Date.now() / 1000) + 3600,
            },
      ),
    });
  });
  await page.route("**/mock-api/bound-upload", async (route) => {
    expect(route.request().method()).toBe("PUT");
    expect(route.request().headers()["if-none-match"]).toBe("*");
    expect(route.request().headers()["x-admin-key"]).toBeUndefined();
    await route.fulfill({
      status: 200,
      headers: options.version === false ? {} : { "x-amz-version-id": "fixture-version" },
      body: "",
    });
  });
  await page.route("**/mock-api/reviews", async (route) => {
    const request = route.request().postDataJSON();
    expect(request.review_id).toBe(reviewId);
    expect(request.archive_version_id).toBe("fixture-version");
    expect(route.request().headers()["x-review-write-token"]).toBe("w".repeat(43));
    await route.fulfill({
      status: 202,
      contentType: "application/json",
      body: JSON.stringify({ reviewId: reviewId, status: "pending" }),
    });
  });
  await page.route(`**/mock-api/reviews/${reviewId}`, async (route) => {
    expect(route.request().headers()["x-review-read-token"]).toBe("r".repeat(43));
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ ...fixtureReport, review_id: reviewId }),
    });
  });
  await page.route("**/mock-api/reviews/*/questions", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        review_id: reviewId,
        questions: [],
        suggested: [],
        questions_remaining: 5,
        limit: 5,
      }),
    }),
  );
}

async function fill(page: Page) {
  await page.goto(PUBLIC_URL);
  await fillSubmission(page);
  await expect(page.getByRole("button", { name: "Start review" })).toBeEnabled();
}

test("upload uses the server ID, exact S3 version and separate capabilities", async ({ page }) => {
  await mockTurnstile(page);
  await reservation(page, PUBLIC_URL);
  await fill(page);
  await page.getByRole("button", { name: "Start review" }).click();
  await expect(
    page.getByRole("button", { name: "Download HTML report", exact: true }),
  ).toBeVisible();
});

test("recent reviews and review URLs reopen the same review without a new upload or dispatch", async ({
  page,
}) => {
  await mockTurnstile(page);
  await reservation(page, PUBLIC_URL);
  let uploads = 0;
  let dispatches = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/mock-api/uploads")) uploads++;
    if (request.url().endsWith("/mock-api/reviews")) dispatches++;
  });
  await fill(page);
  await page.getByRole("button", { name: "Start review" }).click();
  await expect(
    page.getByRole("button", { name: "Download HTML report", exact: true }),
  ).toBeVisible();
  await expect(page).toHaveURL(/[?&]review=/);
  // A reload on the review's URL keeps the review.
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Download HTML report", exact: true }),
  ).toBeVisible();
  // Home lists it; a reload at home stays home.
  await page.getByRole("button", { name: "New review", exact: true }).click();
  await expect(page).not.toHaveURL(/review=/);
  await page.reload();
  await expect(page.getByRole("button", { name: "Start review" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Previous Reviews" })).toBeVisible();
  await page
    .getByRole("button", { name: /^Open / })
    .first()
    .click();
  await expect(
    page.getByRole("button", { name: "Download HTML report", exact: true }),
  ).toBeVisible();
  // Browser back returns home.
  await page.goBack();
  await expect(page.getByRole("button", { name: "Start review" })).toBeVisible();
  expect(uploads).toBe(1);
  expect(dispatches).toBe(1);
  expect(page.url()).not.toContain("token");
});

test("a transient status failure retries the same accepted review", async ({ page }) => {
  await mockTurnstile(page);
  await reservation(page, PUBLIC_URL);
  let reads = 0;
  await page.route(`**/mock-api/reviews/${REVIEW_ID}`, async (route) => {
    reads++;
    await route.fulfill({
      status: reads === 1 ? 503 : 200,
      contentType: "application/json",
      body: JSON.stringify(
        reads === 1 ? { error: "busy" } : { ...fixtureReport, review_id: REVIEW_ID },
      ),
    });
  });
  await fill(page);
  await page.getByRole("button", { name: "Start review" }).click();
  await expect(
    page.getByRole("button", { name: "Download HTML report", exact: true }),
  ).toBeVisible();
  expect(reads).toBe(2);
});

test("verification completes before bound upload admission", async ({ page }) => {
  await mockTurnstile(page);
  await reservation(page, PUBLIC_URL);
  await fill(page);
  await page.getByRole("button", { name: "Start review" }).click();
  await expect(
    page.getByRole("button", { name: "Download HTML report", exact: true }),
  ).toBeVisible();
});

test("challenge failure keeps anonymous submission disabled", async ({ page }) => {
  await mockTurnstile(page, false);
  await page.goto(PUBLIC_URL);
  await fillSubmission(page);
  await expect(
    page.getByText("Verification is unavailable. Please try again shortly."),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Start review" })).toBeDisabled();
});

test("missing storage version prevents review dispatch", async ({ page }) => {
  await mockTurnstile(page);
  await reservation(page, PUBLIC_URL, { version: false });
  let dispatched = false;
  page.on("request", (request) => {
    if (request.url().endsWith("/mock-api/reviews")) dispatched = true;
  });
  await fill(page);
  await page.getByRole("button", { name: "Start review" }).click();
  await expect(page.getByText("Storage did not return an upload version.")).toBeVisible();
  expect(dispatched).toBe(false);
});

test("quota rejection does not upload or dispatch a review", async ({ page }) => {
  await mockTurnstile(page);
  await reservation(page, PUBLIC_URL, { quota: true });
  let uploaded = false;
  page.on("request", (request) => {
    if (request.url().includes("bound-upload")) uploaded = true;
  });
  await fill(page);
  await page.getByRole("button", { name: "Start review" }).click();
  const notice = page
    .getByRole("alert")
    .filter({ hasText: "Today's upload allowance is used up." });
  await expect(notice).toBeInViewport();
  await expect(notice).toBeFocused();
  expect(uploaded).toBe(false);
});

test("dispatch retry reuses the bound file without a second reservation", async ({ page }) => {
  await mockTurnstile(page);
  await reservation(page, PUBLIC_URL);
  let reservations = 0;
  let uploads = 0;
  let dispatches = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/mock-api/uploads")) reservations++;
    if (request.url().endsWith("/mock-api/bound-upload")) uploads++;
  });
  await page.route("**/mock-api/reviews", async (route) => {
    dispatches++;
    await route.fulfill({
      status: dispatches === 1 ? 503 : 202,
      contentType: "application/json",
      body: JSON.stringify(
        dispatches === 1
          ? { error: "dispatch_unavailable" }
          : { reviewId: REVIEW_ID, status: "pending" },
      ),
    });
  });
  await fill(page);
  await page.getByRole("button", { name: "Start review" }).click();
  await expect(page.getByRole("button", { name: "Edit submission" })).toBeVisible();
  await page.getByRole("button", { name: "Edit submission" }).click();
  await page.getByRole("button", { name: "Start review" }).click();
  await expect(
    page.getByRole("button", { name: "Download HTML report", exact: true }),
  ).toBeVisible();
  expect(reservations).toBe(1);
  expect(uploads).toBe(1);
  expect(dispatches).toBe(2);
});

test("retry after a refused or expired submit obtains a fresh upload", async ({ page }) => {
  await mockTurnstile(page);
  await reservation(page, PUBLIC_URL);
  const refusals = [
    { status: 403, error: "reviews_paused", message: "Reviews are temporarily paused." },
    { status: 429, error: "paid_limit_reached", message: "The review allowance is used up." },
    { status: 410, error: "upload_expired", message: "This upload reservation expired." },
  ];
  const reservationIds: string[] = [];
  let uploads = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/mock-api/uploads")) {
      reservationIds.push(request.postDataJSON().client_request_id);
    }
    if (request.url().endsWith("/mock-api/bound-upload")) uploads++;
  });
  await page.route("**/mock-api/reviews", async (route) => {
    const refusal = refusals[uploads - 1];
    await route.fulfill(
      refusal ? { status: refusal.status, json: { error: refusal.error } } : { status: 202 },
    );
  });

  await fill(page);
  const start = page.getByRole("button", { name: "Start review" });
  for (const [index, refusal] of refusals.entries()) {
    await start.click();
    await expect(page.getByRole("alert").filter({ hasText: refusal.message })).toBeVisible();
    expect(uploads).toBe(index + 1);
  }
  await start.click();
  await expect(
    page.getByRole("button", { name: "Download HTML report", exact: true }),
  ).toBeVisible();
  expect(uploads).toBe(4);
  expect(new Set(reservationIds).size).toBe(4);
});

test("the form shows limits and stops an oversized archive before reserving an upload", async ({
  page,
}) => {
  await mockTurnstile(page);
  let reservations = 0;
  await page.route("**/mock-api/uploads", (route) => {
    reservations++;
    return route.fulfill({ status: 500 });
  });
  await fill(page);
  await expect(page.locator("#terraform-archive-help")).toContainText(
    "Up to 20 MB · Up to 50 resources",
  );
  const brief = page.getByLabel("Workload brief");
  await expect(brief).toHaveAttribute("maxlength", "4000");
  await brief.fill("a".repeat(3999));
  await expect(
    page.getByRole("status").filter({ hasText: "3,999 / 4,000 characters" }),
  ).toBeVisible();

  const input = page.locator("#terraform-archive");
  await input.evaluate((element: HTMLInputElement, size) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(size)], "oversized.tar"));
    element.files = transfer.files;
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }, MAX_ARCHIVE_BYTES + 1);
  await expect(page.locator("#terraform-archive-error")).toContainText(
    "Choose a non-empty Terraform archive up to 20 MB.",
  );
  await page.getByRole("button", { name: "Start review" }).click();
  await expect(input).toHaveAttribute("aria-invalid", "true");
  expect(reservations).toBe(0);

  await input.setInputFiles(SAMPLE_ARCHIVE);
  await expect(input).toHaveAttribute("aria-invalid", "false");
});

for (const reader of ["Engineer", "Stakeholder"] as const) {
  test(`a copied link opens the same ${reader} finding read-only in another browser`, async ({
    page,
    browser,
  }) => {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await mockTurnstile(page);
    await reservation(page, PUBLIC_URL);
    await fill(page);
    await page.getByRole("button", { name: "Start review" }).click();
    await expect(
      page.getByRole("button", { name: "Download HTML report", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Go deeper", exact: true })).toBeVisible();
    await page.getByRole("tab", { name: reader }).click();
    const finding =
      reader === "Engineer"
        ? page.getByRole("list", { name: "Findings", exact: true }).getByRole("button").nth(1)
        : page.locator(".brief-row > summary").nth(1);
    await finding.click();
    const openFinding =
      reader === "Engineer" ? "#finding-detail-heading" : ".brief-row[open] [data-finding-heading]";
    const findingTitle = await page.locator(openFinding).innerText();
    await page.getByRole("button", { name: "Share link" }).click();
    await expect(page.getByText(/Link copied/)).toBeVisible();
    const link = await page.evaluate(() => navigator.clipboard.readText());
    expect(link).toContain("#access=");
    expect(link).not.toContain("w".repeat(43));
    const url = new URL(link);
    expect(url.searchParams.get("review")).toBe(REVIEW_ID);
    expect(url.searchParams.get("view")).toBe(reader === "Stakeholder" ? "stakeholder" : null);
    expect(url.searchParams.get("finding")).toBeTruthy();

    // A fresh browser profile: no saved access, no write key.
    const other = await browser.newContext();
    const visitor = await other.newPage();
    await reservation(visitor, PUBLIC_URL);
    let writes = 0;
    visitor.on("request", (request) => {
      if (request.headers()["x-review-write-token"]) writes++;
    });
    await visitor.goto(PUBLIC_URL);
    await visitor.getByRole("link", { name: "See a demo review" }).first().click();
    await expect(visitor.locator("#report-heading")).toHaveText("The 2019 bank breach pattern");
    await visitor.goto(link);
    await expect(
      visitor.getByRole("button", { name: "Download HTML report", exact: true }),
    ).toBeVisible();
    await expect(visitor.getByRole("tab", { name: reader })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(visitor.locator(openFinding)).toHaveText(findingTitle);
    await expect(visitor.getByRole("note")).toContainText("Shared read-only link");
    await expect(visitor.getByRole("button", { name: "Go deeper", exact: true })).toHaveCount(0);
    await expect(visitor.getByRole("button", { name: "Share link" })).toHaveCount(0);
    await expect(visitor.locator("#question-input")).toBeDisabled();
    expect(new URL(visitor.url()).hash).toBe("");
    // The read key outlives the stripped fragment: a reload still opens it.
    await visitor.reload();
    await expect(
      visitor.getByRole("button", { name: "Download HTML report", exact: true }),
    ).toBeVisible();
    await expect(visitor.locator(openFinding)).toHaveText(findingTitle);
    await visitor.goBack();
    await expect(visitor.locator("#report-heading")).toHaveText("The 2019 bank breach pattern");
    await visitor.goBack();
    await expect(visitor.getByRole("link", { name: "See a demo review" }).first()).toBeVisible();
    await visitor.goForward();
    await expect(visitor.locator("#report-heading")).toHaveText("The 2019 bank breach pattern");
    await visitor.goForward();
    await expect(visitor.locator(openFinding)).toHaveText(findingTitle);
    expect(writes).toBe(0);
    await other.close();
  });
}

test("missing and expired share links show the review error state", async ({ page }) => {
  await page.route(`**/mock-api/reviews/${REVIEW_ID}`, (route) =>
    route.fulfill({ status: 404, body: "" }),
  );
  const now = Math.floor(Date.now() / 1000);
  await page.addInitScript(() => localStorage.clear());
  for (const [expiry, message] of [
    [now + 3600, /review is unavailable or your access has expired/],
    [now - 1, /review can't be opened here/],
  ] as const) {
    // The expired link opens in a fresh profile without the previous key.
    await page.goto("about:blank");
    await page.goto(
      `${PUBLIC_URL}/?review=${REVIEW_ID}#access=${"r".repeat(43)}&expires=${expiry}`,
    );
    await expect(page.locator(".review-error-page").getByRole("heading")).toHaveText(
      "The report was not published",
    );
    await expect(page.getByText(message)).toBeVisible();
    expect(new URL(page.url()).hash).toBe("");
  }
});

test("a review can't start until the regulatory question is answered", async ({ page }) => {
  await mockTurnstile(page);
  await reservation(page, PUBLIC_URL);
  let submitted = false;
  page.on("request", (request) => {
    if (request.url().endsWith("/mock-api/reviews") && request.method() === "POST")
      submitted = true;
  });
  await page.goto(PUBLIC_URL);
  await page.locator("#terraform-archive").setInputFiles(SAMPLE_ARCHIVE);
  await page
    .getByLabel("Workload brief")
    .fill("A payments API handling about 40 requests a second with a 99.9% availability target.");
  await page.getByRole("button", { name: "Start review" }).click();
  await expect(page.getByText("Choose Yes or No to start the review.")).toBeVisible();
  await page.getByRole("radio", { name: "Yes", exact: true }).check();
  await page.getByRole("button", { name: "Start review" }).click();
  await expect(page.getByText("Choose at least one that applies.")).toBeVisible();
  expect(submitted).toBe(false);
  await page.getByRole("checkbox", { name: "PCI-DSS" }).check();
  const request = page.waitForRequest(
    (r) => r.url().endsWith("/mock-api/reviews") && r.method() === "POST",
  );
  await page.getByRole("button", { name: "Start review" }).click();
  expect((await request).postDataJSON().baseline_answers).toEqual({
    regulatory_data_residency: "Yes. Applicable: PCI-DSS.",
  });
});

test("three concurrent tabs keep their own reviews when one has to retry the upload", async ({
  context,
}) => {
  const ids = [
    REVIEW_ID,
    "12345678-1234-4234-8234-123456789abd",
    "12345678-1234-4234-8234-123456789abe",
  ];
  const tabs = await Promise.all(ids.map(() => context.newPage()));
  const nonces = ids.map(() => [] as string[]);
  const submissions = ids.map(() => [] as string[]);
  let firstUploadBusy = true;
  await Promise.all(
    tabs.map(async (page, index) => {
      await mockTurnstile(page);
      await reservation(page, PUBLIC_URL, { reviewId: ids[index] });
      page.on("request", (request) => {
        if (request.url().endsWith("/mock-api/uploads")) {
          nonces[index].push(request.postDataJSON().client_request_id);
        }
        if (request.url().endsWith("/mock-api/reviews")) {
          submissions[index].push(request.postDataJSON().review_id);
        }
      });
      if (index === 1) {
        await page.route("**/mock-api/uploads", async (route) => {
          if (!firstUploadBusy) return route.fallback();
          firstUploadBusy = false;
          await route.fulfill({ status: 503, json: { error: "admission_busy" } });
        });
      }
      await fill(page);
      await page.getByLabel("Report name").fill(`Tab ${index + 1}`);
    }),
  );

  await Promise.all(tabs.map((page) => page.getByRole("button", { name: "Start review" }).click()));
  const busy = tabs[1].getByRole("alert").filter({ hasText: "Reviews are busy right now." });
  await expect(busy).toBeInViewport();
  await expect(busy).toBeFocused();
  await expect(tabs[1].getByLabel("Report name")).toHaveValue("Tab 2");
  await expect(tabs[1].getByLabel("Workload brief")).not.toHaveValue("");
  await tabs[1].getByRole("button", { name: "Start review" }).click();

  await Promise.all(
    tabs.map(async (page, index) => {
      await expect(
        page.getByRole("button", { name: "Download HTML report", exact: true }),
      ).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`[?&]review=${ids[index]}$`));
    }),
  );
  expect(submissions).toEqual(ids.map((id) => [id]));
  expect(nonces.map((items) => items.length)).toEqual([1, 2, 1]);
  expect(nonces[1][0]).toBe(nonces[1][1]);
  expect(new Set(nonces.flat()).size).toBe(3);
});

test("a busy review admission preserves the uploaded archive and request", async ({ page }) => {
  await mockTurnstile(page);
  await reservation(page, PUBLIC_URL);
  const bodies: unknown[] = [];
  let uploads = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/mock-api/bound-upload")) uploads++;
  });
  await page.route("**/mock-api/reviews", async (route) => {
    bodies.push(route.request().postDataJSON());
    if (bodies.length === 1) {
      await route.fulfill({ status: 503, json: { error: "admission_busy" } });
    } else {
      await route.fallback();
    }
  });
  await fill(page);
  const start = page.getByRole("button", { name: "Start review" });
  await start.click();
  await expect(
    page.getByRole("alert").filter({ hasText: "Reviews are busy right now." }),
  ).toBeFocused();
  await start.click();
  await expect(
    page.getByRole("button", { name: "Download HTML report", exact: true }),
  ).toBeVisible();
  expect(uploads).toBe(1);
  expect(bodies).toHaveLength(2);
  expect(bodies[0]).toEqual(bodies[1]);
});
