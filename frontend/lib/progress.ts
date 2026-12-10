// The browser upload and the six reported pipeline stages, in order.
// Both the homepage and the live timeline use these public labels.
export const REVIEW_STAGES = [
  {
    id: "uploading",
    macroLabel: "Preparing",
    microLabel: "Uploading your Terraform",
    description:
      "A short-lived signed link sends the archive to private storage. We check size and hash and never run Terraform or access your AWS account.",
  },
  {
    id: "ingest",
    macroLabel: "Preparing",
    microLabel: "Reading and screening the submitted configuration",
    description:
      "We read resource settings from Terraform text. The safety screen checks the brief and any supplied resource summary for prompt attacks.",
  },
  {
    id: "rule_engine",
    macroLabel: "Analyzing",
    microLabel: "Running deterministic architecture checks",
    description:
      "Trivy and ArchiBrief's own rules flag findings supported by explicit settings in the submitted code.",
  },
  {
    id: "reasoning",
    macroLabel: "Analyzing",
    microLabel: "Reasoning over the architecture and evidence",
    description:
      "When AI analysis runs, Claude Sonnet 4.6 on Amazon Bedrock uses the architecture and retrieved passages from AWS guidance.",
  },
  {
    id: "validate",
    macroLabel: "Verifying",
    microLabel: "Checking findings against the evidence schema",
    description:
      "We check format, match quotes to cited passages and check fixes. Retained failures appear in Unable to verify or Disproved.",
  },
  {
    id: "audit",
    macroLabel: "Verifying",
    microLabel: "Recording the audit trail",
    description:
      "The audit records answers, screening decisions and the rule version. The evidence ledger keeps findings, citations and resource settings.",
  },
  {
    id: "finalize",
    macroLabel: "Finalizing",
    microLabel: "Assembling the final report",
    description:
      "The Engineer and Stakeholder views use the same findings, with technical evidence or plain-language context for each reader.",
  },
] as const;

export function describeProgress(currentStage: string | null | undefined) {
  const index = REVIEW_STAGES.findIndex(({ id }) => id === currentStage);
  const stage = REVIEW_STAGES[index];
  return {
    stageIndex: stage ? index + 1 : null,
    totalStages: REVIEW_STAGES.length,
    macroLabel: stage?.macroLabel ?? "Preparing",
    microLabel: stage?.microLabel ?? "Waiting for a stage update",
  };
}
