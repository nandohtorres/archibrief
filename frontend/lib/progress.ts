// The browser upload and the six reported pipeline stages, in order.
// Both the homepage and the live timeline use these public labels.
export const REVIEW_STAGES = [
  { id: "uploading", macroLabel: "Preparing", microLabel: "Uploading your Terraform" },
  {
    id: "ingest",
    macroLabel: "Preparing",
    microLabel: "Reading and screening the submitted configuration",
  },
  {
    id: "rule_engine",
    macroLabel: "Analyzing",
    microLabel: "Running deterministic architecture checks",
  },
  {
    id: "reasoning",
    macroLabel: "Analyzing",
    microLabel: "Reasoning over the architecture and evidence",
  },
  {
    id: "validate",
    macroLabel: "Verifying",
    microLabel: "Checking findings against the evidence schema",
  },
  { id: "audit", macroLabel: "Verifying", microLabel: "Recording the audit trail" },
  { id: "finalize", macroLabel: "Finalizing", microLabel: "Assembling the final report" },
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
