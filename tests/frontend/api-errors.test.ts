import {
  ApiRequestError,
  requestUpload,
  requiresFreshUpload,
  returnsToSubmission,
  submitReview,
} from "../../frontend/lib/api";

test("only definitive upload refusals require a new reservation", () => {
  for (const status of [403, 429, 410]) {
    expect(requiresFreshUpload(new ApiRequestError("refused", status))).toBe(
      true,
    );
  }
  for (const error of [
    new ApiRequestError("unavailable", 503),
    new TypeError("network"),
  ]) {
    expect(requiresFreshUpload(error)).toBe(false);
  }
});

beforeEach(() =>
  vi.stubEnv("NEXT_PUBLIC_API_BASE_URL", "https://api.example.test"),
);
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const request = { review_id: "r1" } as Parameters<typeof submitReview>[0];

test("a throttled request says to wait instead of showing the raw body", async () => {
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response('{"message":"Too Many Requests"}', { status: 429 }),
  );
  await expect(submitReview(request)).rejects.toThrow(
    "Too many requests right now. Wait a minute and try again.",
  );
});

test("a known handler error keeps its own message", async () => {
  vi.stubGlobal(
    "fetch",
    async () => new Response('{"error":"paid_limit_reached"}', { status: 429 }),
  );
  await expect(submitReview(request)).rejects.toThrow(
    "The review allowance is used up. Please try again tomorrow.",
  );
});

test.each([
  [400, "invalid_submission", "Check the workload brief and regulatory answer"],
  [410, "upload_expired", "start the review again to upload a fresh copy"],
  [500, "internal_only_details", "ArchiBrief couldn't complete this request"],
])(
  "shows a safe submission message for %s %s",
  async (status, error, message) => {
    vi.stubGlobal("fetch", async () => Response.json({ error }, { status }));
    await expect(submitReview(request)).rejects.toThrow(
      new RegExp(message, "i"),
    );
  },
);

test("maps the upload API's archive size error to the form limit", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json(
      { error: "archive_size must be between 1 and 20971520 bytes" },
      { status: 400 },
    ),
  );
  await expect(
    requestUpload({
      archive_size: 1,
      archive_sha256: "a".repeat(64),
      client_request_id: "id",
    }),
  ).rejects.toThrow("Choose a non-empty Terraform archive up to 20 MB.");
});

test("a temporarily busy admission keeps the existing binding and returns to the form", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({ error: "admission_busy" }, { status: 503 }),
  );
  const error = await submitReview(request).catch(
    (failure: unknown) => failure,
  );
  expect(error).toMatchObject({ code: "admission_busy", status: 503 });
  expect(requiresFreshUpload(error)).toBe(false);
  expect(returnsToSubmission(error)).toBe(true);
});
