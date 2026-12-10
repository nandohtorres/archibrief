import type { ArchitectureGraph } from "@/lib/architecture";
import { describeProgress, REVIEW_STAGES } from "@/lib/progress";
import { ArchitecturePreview } from "./architecture-view";

export function ReviewSteps({
  current,
  skipUpload = false,
  showDescriptions = false,
}: {
  current?: number | null;
  skipUpload?: boolean;
  showDescriptions?: boolean;
}) {
  return (
    <ol className="review-steps" aria-label="Review stages">
      {REVIEW_STAGES.map(({ id, macroLabel, microLabel, description }, index) => {
        const step = index + 1;
        const skipped = skipUpload && id === "uploading";
        const complete = !skipped && current != null && step < current;
        const active = current === step;
        return (
          <li
            key={id}
            aria-current={active ? "step" : undefined}
            data-state={
              skipped
                ? "skipped"
                : complete
                  ? "complete"
                  : active
                    ? "current"
                    : current === undefined
                      ? "listed"
                      : "pending"
            }
          >
            <span className="review-step-dot" aria-hidden="true">
              {skipped ? "–" : complete ? "✓" : step}
            </span>
            {complete && <span className="sr-only">Completed: </span>}
            <strong>{microLabel}</strong>
            <span className="review-step-phase">
              {skipped ? "Skipped in this preview" : macroLabel}
            </span>
            {showDescriptions && <p className="review-step-description">{description}</p>}
          </li>
        );
      })}
    </ol>
  );
}

interface LiveProgressStepProps {
  preview?: boolean;
  // False while the archive is still uploading and the review doesn't exist yet.
  started: boolean;
  currentStage: string | null;
  // The diagram RuleEngine built, available before the model finishes.
  architecture: ArchitectureGraph | null;
  onCancel: () => void;
}

export function LiveProgressStep({
  preview = false,
  started,
  currentStage,
  architecture,
  onCancel,
}: LiveProgressStepProps) {
  const progress = describeProgress(currentStage);
  return (
    <section className="review-loading" aria-labelledby="live-progress-heading">
      <div className="review-loading-heading">
        <h1 id="live-progress-heading">{progress.macroLabel}</h1>
        {preview && <p>Sample preview. No upload or AI review is running.</p>}
        <p className="review-loading-status" role="status" aria-atomic="true">
          {progress.stageIndex !== null && (
            <strong>
              Step {progress.stageIndex} of {progress.totalStages}
            </strong>
          )}
          <span>{progress.microLabel}</span>
        </p>
      </div>
      {started && (
        <div className="progress-footer">
          <button className="button secondary" type="button" onClick={onCancel}>
            {preview ? "Cancel preview" : "Cancel waiting"}
          </button>
          {!preview && (
            <p>
              The review keeps running. Reopen it from &ldquo;Previous Reviews&rdquo; on the home
              page.
            </p>
          )}
        </div>
      )}
      <ReviewSteps current={progress.stageIndex} skipUpload={preview} />
      {architecture && (
        <div className="progress-architecture" aria-label="Architecture">
          <h2>Architecture</h2>
          <p>Mapped from your code. Findings appear on it when the review finishes.</p>
          <ArchitecturePreview graph={architecture} />
        </div>
      )}
    </section>
  );
}
