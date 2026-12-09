import { ArchiBriefApp } from "@/components/archibrief-app";
import { isArchitectureGraph } from "@/lib/architecture";
import { isReviewReport, readStakeholderView, withStakeholderView } from "@/lib/contracts";
import graph from "../public/demos/architecture/breach-pattern.json";
import report from "../public/demos/reports/breach-pattern.json";
import stakeholder from "../public/demos/stakeholder/breach-pattern.json";

const EXAMPLE_FINDING_ID = "e0eff08e-bd54-4d2f-bb01-ac17890eb13d";

export default function Page() {
  const view = readStakeholderView(stakeholder);
  if (
    !isReviewReport(report) ||
    !isArchitectureGraph(graph) ||
    !view ||
    view.review_id !== report.review_id ||
    graph.review_id !== report.review_id
  ) {
    throw new Error("The featured review, stakeholder brief and architecture must match.");
  }
  const finding = withStakeholderView(report, view).findings.find(
    ({ record }) => record.finding_id === EXAMPLE_FINDING_ID,
  );
  if (!finding) throw new Error("The featured EC2 finding is missing from its saved review.");
  return <ArchiBriefApp featuredExample={{ finding, graph }} />;
}
