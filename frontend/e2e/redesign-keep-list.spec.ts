import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import type { FindingAssessment, ReviewReport } from "../lib/contracts";
import type { DemoEntry } from "../lib/demos";
import { fixtureReport } from "../lib/fixtures";
import { LIVE_URL } from "../playwright.config";

const demoFiles = path.resolve(__dirname, "../public/demos");
const { demos } = JSON.parse(readFileSync(path.join(demoFiles, "demos.json"), "utf8")) as {
  demos: DemoEntry[];
};
const reviewerNoteCounts: Record<string, number> = {
  "breach-pattern": 5,
  "medicare-platform": 2,
  "fec-database": 4,
};

for (const demo of demos) {
  test(`${demo.id}: provenance, summary, evidence, citations and reviewer notes stay with the review`, async ({
    page,
  }) => {
    const report = JSON.parse(
      readFileSync(path.join(demoFiles, "reports", `${demo.id}.json`), "utf8"),
    ) as ReviewReport;
    await page.goto(`${LIVE_URL}/?demo=${demo.id}`);
    const noteCount = reviewerNoteCounts[demo.id];
    const provenance = page.getByRole("complementary", { name: "About this demo" });
    await expect(provenance.getByRole("link", { name: demo.source })).toHaveAttribute(
      "href",
      demo.sourceUrl,
    );
    await expect(provenance).toContainText(demo.license);
    await expect(provenance).toContainText("Every finding was checked by hand against the code.");
    await expect(provenance).toContainText(`${noteCount} findings carry a reviewer note`);

    const metrics = page.getByLabel("Report summary");
    for (const [label, value] of Object.entries({
      "Total findings": report.findings.length,
      "Rule results": report.findings.filter(
        ({ record }) => record.type === "deterministic-rule-result",
      ).length,
      "Configuration size": report.cost_estimate_tier,
      Assumptions: report.findings.filter(({ record }) => record.type === "assumption").length,
    })) {
      await expect(
        metrics.getByText(label, { exact: true }).locator("..").locator("strong"),
      ).toHaveText(String(value));
    }

    const notes = new Map(demo.reviewerNotes?.map((note) => [note.findingId, note]));
    expect(notes.size).toBe(noteCount);
    const list = page.getByRole("list", { name: "Findings", exact: true });
    const detail = page.locator("#finding-detail");
    for (const { record } of report.findings) {
      await list.getByRole("button", { name: record.finding }).click();
      await expect(detail.getByRole("heading", { level: 3 })).toHaveText(record.finding);
      await expect(
        detail.getByRole("heading", { name: "Observed evidence" }).locator("..").locator("p"),
      ).toHaveText(record.evidence);
      if (record.citation) {
        await expect(detail.locator(".citation-card blockquote")).toHaveText(
          record.citation.exact_text_span,
        );
        await expect(detail.locator(".citation-card a")).toHaveAttribute(
          "href",
          record.citation.canonical_url ?? record.citation.source_url,
        );
      } else {
        await expect(detail.locator(".evidence-gap")).toBeVisible();
        await expect(detail.locator(".citation-card")).toHaveCount(0);
      }
      const reviewerNote = notes.get(record.finding_id);
      const note = detail.getByRole("complementary", { name: "Reviewer note" });
      if (reviewerNote) {
        await expect(note).toContainText(reviewerNote.verdict);
        await expect(note).toContainText(reviewerNote.note);
      } else {
        await expect(note).toHaveCount(0);
      }
    }

    await page.getByRole("tab", { name: /^Stakeholder/ }).click();
    const corrections = page.locator("#stakeholder-panel").getByLabel("Reviewer correction");
    await expect(corrections).toHaveCount(noteCount);
    for (const [findingId, note] of notes) {
      const row = page.locator(`#brief-${findingId}`);
      const correction = row.getByLabel("Reviewer correction");
      await expect(correction).toContainText(note.verdict);
      await expect(correction).toContainText(note.note);
    }
  });
}

test("each filter, search and sort updates both the visible findings and their count", async ({
  page,
}) => {
  const subjects: { title: string; confidence: number; assessment?: FindingAssessment }[] = [
    {
      title: "Beta finding",
      confidence: 0.9,
      assessment: { version: 1, severity: "low", action: "needed", source: "rule" },
    },
    {
      title: "Zeta finding",
      confidence: 0.6,
      assessment: { version: 1, severity: "critical", action: "needed", source: "rule" },
    },
    {
      title: "Alpha finding",
      confidence: 0.8,
      assessment: { version: 1, severity: "high", action: "needed", source: "rule" },
    },
    {
      title: "Gamma finding",
      confidence: 0.7,
      assessment: { version: 1, severity: "medium", action: "needed", source: "rule" },
    },
    {
      title: "Delta finding",
      confidence: 0.95,
      assessment: { version: 1, severity: null, action: "none", source: "rule" },
    },
    { title: "Epsilon finding", confidence: 0.5 },
  ];
  const base = fixtureReport.findings[0];
  await page.route("**/demos/reports/breach-pattern.json", (route) =>
    route.fulfill({
      json: {
        ...fixtureReport,
        findings: subjects.map(({ title, confidence, assessment }, index) => ({
          ...base,
          assessment,
          record: {
            ...base.record,
            finding_id: `filter-test-${index}`,
            finding: title,
            confidence,
          },
        })),
      },
    }),
  );
  await page.goto(`${LIVE_URL}/?demo=breach-pattern`);
  const filters = page.getByLabel("Filter findings");
  const titles = page
    .getByRole("list", { name: "Findings", exact: true })
    .locator(".finding-list-main > strong");
  const visibleCount = page.locator(".finding-count");
  const allByPriority = ["Zeta", "Alpha", "Gamma", "Beta", "Epsilon", "Delta"];
  async function expectFindings(names: string[]) {
    await expect(titles).toHaveText(names.map((name) => `${name} finding`));
    const noun = names.length === 1 ? "finding" : "findings";
    await expect(visibleCount).toHaveText(`${names.length} ${noun} shown`);
  }

  for (const [label, expected] of [
    // Each filter shows its count; empty filters are hidden (option 1, 2026-12-10).
    ["All 6", allByPriority],
    ["Action proposed 4", ["Zeta", "Alpha", "Gamma", "Beta"]],
    ["Critical 1", ["Zeta"]],
    ["High 1", ["Alpha"]],
    ["Medium 1", ["Gamma"]],
    ["Low 1", ["Beta"]],
    ["No action 1", ["Delta"]],
    ["Unassessed 1", ["Epsilon"]],
  ] as const) {
    const filter = filters.getByRole("button", { name: label, exact: true });
    await filter.click();
    await expect(filter).toHaveAttribute("aria-pressed", "true");
    await expectFindings([...expected]);
  }

  await filters.getByRole("button", { name: "Action proposed 4", exact: true }).click();
  const search = page.getByRole("searchbox", { name: "Find findings" });
  await search.fill("ta finding");
  await expectFindings(["Zeta", "Beta"]);
  const sort = page.getByRole("combobox", { name: "Sort", exact: true });
  await sort.selectOption("confidence");
  await expectFindings(["Beta", "Zeta"]);
  await filters.getByRole("button", { name: "All 6", exact: true }).click();
  await search.fill("");
  await expectFindings(["Delta", "Beta", "Alpha", "Gamma", "Zeta", "Epsilon"]);
  await sort.selectOption("title");
  await expectFindings(["Alpha", "Beta", "Delta", "Epsilon", "Gamma", "Zeta"]);
  await sort.selectOption("priority");
  await expectFindings(allByPriority);
});
