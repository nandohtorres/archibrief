import { describeProgress, REVIEW_STAGES } from "../../frontend/lib/progress";

describe("the review pipeline", () => {
  it("shares the seven ordered stages and their labels with the loading view", () => {
    expect(REVIEW_STAGES.map(({ id }) => id)).toEqual([
      "uploading",
      "ingest",
      "rule_engine",
      "reasoning",
      "validate",
      "audit",
      "finalize",
    ]);
    for (const [index, stage] of REVIEW_STAGES.entries()) {
      expect(describeProgress(stage.id)).toEqual({
        stageIndex: index + 1,
        totalStages: 7,
        macroLabel: stage.macroLabel,
        microLabel: stage.microLabel,
      });
      expect(stage.description.length).toBeGreaterThan(0);
    }
  });

  it("qualifies model use and identifies Sonnet 4.6 as the Bedrock model", () => {
    const reasoning = REVIEW_STAGES.find(({ id }) => id === "reasoning")!;
    expect(reasoning.description).toMatch(
      /^When AI analysis runs, Claude Sonnet 4.6 on Amazon Bedrock/,
    );
  });
});
