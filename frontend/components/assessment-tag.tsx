import type { FindingAssessment, ReportFinding } from "@/lib/contracts";
import { assessmentFor, assessmentLabel } from "@/lib/assessment";

export function AssessmentTag({ finding }: { finding: ReportFinding }) {
  const assessment = assessmentFor(finding);
  return (
    <span
      className={`priority-pill severity-${assessment.severity ?? "unknown"}`}
      title={`Assessment source: ${assessment.source}. This is a reported assessment, not a safety guarantee.`}
    >
      {assessmentLabel(finding)} · {assessment.source}
    </span>
  );
}

export const actionLabels: Record<FindingAssessment["action"], string> = {
  needed: "Action proposed",
  none: "No action proposed",
  unknown: "Action unassessed",
};

export function FindingAssessmentLabels({ assessment }: { assessment: FindingAssessment }) {
  const { severity, action, source } = assessment;
  const risk = severity ? `${severity[0].toUpperCase()}${severity.slice(1)} risk` : "Risk unrated";
  return (
    <>
      <span className={`priority-pill severity-${severity ?? "unknown"}`}>
        {risk} · {source}
      </span>
      <span className="type-tag">{actionLabels[action]}</span>
    </>
  );
}
