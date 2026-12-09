import type { FindingAssessment, ReportFinding } from "@/lib/contracts";
import {
  actionLabels,
  assessmentFor,
  assessmentLabel,
  riskAssessmentLabel,
} from "@/lib/assessment";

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

export function FindingAssessmentLabels({ assessment }: { assessment: FindingAssessment }) {
  const { severity, action, source } = assessment;
  return (
    <>
      <span className={`priority-pill severity-${severity ?? "unknown"}`}>
        {riskAssessmentLabel(severity)} · {source}
      </span>
      <span className="type-tag">{actionLabels[action]}</span>
    </>
  );
}
