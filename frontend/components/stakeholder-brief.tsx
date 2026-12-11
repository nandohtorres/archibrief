// Stakeholder Brief (ADR-0062): the business view of the same review.
// Most serious first, one expandable row per finding. No prices: each
// row carries a qualitative commitment tier from lib/stakeholder-brief.ts.

import { useEffect, useRef } from "react";
import type { ReportFinding, ReviewReport, Severity } from "@/lib/contracts";
import type { ReviewerNote } from "@/lib/demos";
import { actionLabels, assessmentFor } from "@/lib/assessment";
import type { ArchitectureLayout } from "@/lib/architecture";
import type { FindingPlacement } from "@/lib/review-selection";
import {
  COMPARISON_LABEL,
  EVIDENCE_STATE_LABELS,
  MONEY_NOTE,
  SAFETY_SENTENCE,
  SOURCE_LABELS,
  TIER_LABELS,
  TIER_LEGEND,
  briefCoverage,
  briefCardSections,
  type BriefModel,
  evidenceStateFor,
  cardTitle,
  protectionJobs,
  withoutMoney,
  type BriefRow,
  type Tier,
} from "@/lib/stakeholder-brief";
import { confidenceLabel, formatFindingId, workloadName } from "@/lib/workflow";
import { BriefScene } from "./brief-scene";
import { independentCheckLabel } from "@/lib/analysis-quality";
import { FindingArchitecture } from "./architecture-view";

interface StakeholderBriefProps {
  model: BriefModel;
  report: ReviewReport;
  mapLayout: ArchitectureLayout | null;
  placements: ReadonlyMap<string, FindingPlacement>;
  onOpenTechnicalFinding: (findingId: string) => void;
  onAsk: (finding: ReportFinding) => void;
  reviewerNotes?: Map<string, ReviewerNote>;
  // True when the page shows a real title (a demo's) above this view.
  titled?: boolean;
  selectedFindingId?: string | null;
  onSelectFinding: (findingId: string | null) => void;
  // The page shows one shared Findings heading above both reader views.
  hideHeading?: boolean;
  // Jump to the full architecture map with this resource selected.
  onOpenFullMap?: (nodeId: string) => void;
}

const SEVERITY_BARS: Record<Severity, number> = { critical: 4, high: 3, medium: 2, low: 1 };

function severityWord(finding: ReportFinding): { word: string; bars: number; key: string } {
  const assessment = assessmentFor(finding);
  if (!assessment.severity) return { word: "Risk unrated", bars: 0, key: "unknown" };
  const word = assessment.severity[0].toUpperCase() + assessment.severity.slice(1);
  return { word, bars: SEVERITY_BARS[assessment.severity], key: assessment.severity };
}

function SeverityMark({ finding }: { finding: ReportFinding }) {
  const { word, bars, key } = severityWord(finding);
  return (
    <span className={`brief-severity severity-${key}`}>
      <span className="brief-bars" aria-hidden="true">
        {[1, 2, 3, 4].map((bar) => (
          <span key={bar} className={bar <= bars ? "on" : undefined} />
        ))}
      </span>
      {word}
    </span>
  );
}

function TierChip({ tier }: { tier: Tier | null }) {
  return (
    <span className={`brief-tier tier-${tier ?? "unclassified"}`}>
      {tier ? TIER_LABELS[tier] : "Unclassified"}
    </span>
  );
}

export function originalReviewDate(report: ReviewReport): string {
  const date = new Date(report.created_at);
  return Number.isNaN(date.getTime())
    ? "an unrecorded date"
    : date.toLocaleDateString("en-US", {
        year: "numeric",
        month: "long",
        day: "numeric",
        timeZone: "UTC",
      });
}

function BriefFinding({
  row,
  open,
  reviewerNote,
  mapLayout,
  placement,
  onOpenTechnicalFinding,
  onAsk,
  onSelectFinding,
  onOpenFullMap,
}: {
  row: BriefRow;
  open: boolean;
  reviewerNote: ReviewerNote | null;
  mapLayout: ArchitectureLayout | null;
  placement: FindingPlacement | undefined;
  onOpenTechnicalFinding: (findingId: string) => void;
  onAsk: (finding: ReportFinding) => void;
  onSelectFinding: (findingId: string | null) => void;
  onOpenFullMap?: (nodeId: string) => void;
}) {
  const { finding, card } = row;
  const [risk, approval, exposed, location] = briefCardSections(card);
  const technical = withoutMoney(finding.record.finding);
  const subject = card.kind === "curated" && card.subject ? withoutMoney(card.subject) : null;
  const correction = reviewerNote ? withoutMoney(reviewerNote.note) : null;
  const moneyRemoved =
    technical.removed ||
    subject?.removed ||
    correction?.removed ||
    (card.kind !== "curated" && card.moneyRemoved);
  const sourceLabel =
    card.kind === "curated"
      ? SOURCE_LABELS.curated
      : card.kind === "summary"
        ? SOURCE_LABELS[card.writtenBy]
        : card.notObservable
          ? SOURCE_LABELS.notObservable
          : SOURCE_LABELS.technical;
  return (
    <details
      open={open}
      id={`brief-${finding.record.finding_id}`}
      className="brief-row"
      data-urgent={["critical", "high"].includes(severityWord(finding).key) ? "" : undefined}
    >
      <summary
        onClick={(event) => {
          event.preventDefault();
          onSelectFinding(open ? null : finding.record.finding_id);
        }}
      >
        <SeverityMark finding={finding} />
        <span className="brief-row-title">
          <small>
            {formatFindingId(finding.record.finding_id)}
            {subject && ` · ${subject.text}`}
          </small>
          <strong data-finding-heading role="heading" aria-level={4} tabIndex={-1}>
            {cardTitle(card)}
          </strong>
        </span>
        <span className="brief-row-tags">
          <span className="type-tag">{actionLabels[assessmentFor(finding).action]}</span>
          <TierChip tier={approval.tier} />
          {reviewerNote && <span className="brief-note-badge">Reviewer correction</span>}
        </span>
        <i aria-hidden="true">›</i>
      </summary>
      <div className="brief-row-body">
        {/* The detail pane repeats the title beside the list on wide screens.
            The summary above stays the accessible heading. */}
        <div className="brief-detail-head" aria-hidden="true">
          <small>
            {formatFindingId(finding.record.finding_id)} · {severityWord(finding).word}
          </small>
          <span>{cardTitle(card)}</span>
        </div>
        {independentCheckLabel(finding) && <p>{independentCheckLabel(finding)}</p>}
        {reviewerNote && correction && (
          <aside className="reviewer-note" aria-label="Reviewer correction">
            <strong>Reviewer correction · {reviewerNote.verdict}</strong>
            <p>{correction.text}</p>
          </aside>
        )}
        <p className="brief-source">
          {card.kind === "summary" && (
            <strong>
              {card.writtenBy === "model"
                ? "AI-written plain summary. "
                : "Hand-written plain summary. "}
            </strong>
          )}
          {sourceLabel}
        </p>
        {card.kind === "curated" && (
          <p className="brief-evidence-state">
            <strong>What the evidence shows:</strong>{" "}
            {EVIDENCE_STATE_LABELS[evidenceStateFor(card.concern)]}{" "}
            <span className="brief-principle">{card.entry.principle}</span>
          </p>
        )}
        <section className="brief-story-section">
          <h5>{risk.heading}</h5>
          {risk.analogy && (
            <div className="plain-terms">
              <h6>{COMPARISON_LABEL}</h6>
              <p>{risk.analogy}</p>
              {risk.scene && <BriefScene scene={risk.scene} />}
            </div>
          )}
          <p>{risk.text}</p>
        </section>
        <section className="brief-story-section">
          <h5>{approval.heading}</h5>
          <dl className="brief-sections">
            <div>
              <dt>Work proposed</dt>
              <dd>{approval.work}</dd>
            </div>
            <div>
              <dt>Helps prevent</dt>
              <dd>{approval.prevents}</dd>
            </div>
          </dl>
          <div className="brief-commitment">
            <h6>
              Typical commitment: <TierChip tier={approval.tier} />
            </h6>
            <p>{approval.explanation}</p>
            {approval.biggerIf && (
              <p>
                <strong>Bigger if</strong> {approval.biggerIf}
              </p>
            )}
            <p className="brief-legend-inline">{TIER_LEGEND}</p>
          </div>
        </section>
        <section className="brief-story-section">
          <h5>{exposed.heading}</h5>
          <p>{exposed.text}</p>
        </section>
        {moneyRemoved && <p className="brief-money-note">{MONEY_NOTE}</p>}
        <p className="card-technical">
          <strong>Technical finding:</strong> {technical.text}
        </p>
        <p className="plain-confidence">
          <strong>Evidence confidence: {confidenceLabel(finding.record.confidence)}.</strong> How
          direct the evidence is. It doesn&apos;t measure whether the finding is right.
        </p>
        <FindingArchitecture
          key={open ? "open" : "closed"}
          layout={mapLayout}
          placement={placement ?? { kind: "not-placed", scope: null }}
          heading={location.heading}
          headingLevel="h5"
          draw={open}
          onOpenFullMap={onOpenFullMap}
        />
        <div className="guided-actions">
          <button
            className="button secondary"
            type="button"
            onClick={() => onOpenTechnicalFinding(finding.record.finding_id)}
          >
            View technical evidence
          </button>
          <button className="button secondary" type="button" onClick={() => onAsk(finding)}>
            Ask about this finding
          </button>
        </div>
      </div>
    </details>
  );
}

function introText(report: ReviewReport, model: BriefModel): string {
  const counts = (["critical", "high", "medium", "low"] as Severity[])
    .filter((s) => model.severityCounts[s] > 0)
    .map((s) => `${model.severityCounts[s]} ${s}`);
  if (model.unassessedCount) counts.push(`${model.unassessedCount} needing confirmation`);
  const total = model.rows.length;
  const lead =
    total === 0
      ? "No finding in this review needs a decision. That is not a safety guarantee."
      : `${total} ${total === 1 ? "finding needs" : "findings need"} a decision (${counts.join(", ")}), most serious first.`;
  return `${lead} This is a plain-language reading of the review from ${originalReviewDate(report)}, not a new review: the evidence and finding IDs are unchanged.`;
}

export function StakeholderBrief({
  report,
  model,
  mapLayout,
  placements,
  onOpenTechnicalFinding,
  onAsk,
  reviewerNotes = new Map(),
  titled = false,
  selectedFindingId,
  onSelectFinding,
  hideHeading = false,
  onOpenFullMap,
}: StakeholderBriefProps) {
  const root = useRef<HTMLDivElement>(null);
  // Printing shows every row expanded, then puts the rows back.
  useEffect(() => {
    let closed: HTMLDetailsElement[] = [];
    const open = () => {
      closed = [...(root.current?.querySelectorAll("details:not([open])") ?? [])].filter(
        (el): el is HTMLDetailsElement => el instanceof HTMLDetailsElement,
      );
      closed.forEach((el) => (el.open = true));
    };
    const restore = () => {
      closed.forEach((el) => (el.open = false));
      closed = [];
    };
    window.addEventListener("beforeprint", open);
    window.addEventListener("afterprint", restore);
    return () => {
      window.removeEventListener("beforeprint", open);
      window.removeEventListener("afterprint", restore);
    };
  }, []);
  const coverage = briefCoverage(report);
  const name = titled ? "" : workloadName(report.terraform_repo_ref);
  const rowProps = (row: BriefRow) => ({
    row,
    open: row.finding.record.finding_id === selectedFindingId,
    reviewerNote: reviewerNotes.get(row.finding.record.finding_id) ?? null,
    mapLayout,
    placement: placements.get(row.finding.record.finding_id),
    onOpenTechnicalFinding,
    onAsk,
    onSelectFinding,
    onOpenFullMap,
  });
  const counts = (["critical", "high", "medium", "low"] as Severity[]).filter(
    (s) => model.severityCounts[s] > 0,
  );
  const total = model.rows.length + model.noAction.length;
  return (
    <div className="stakeholder-brief" ref={root}>
      {!hideHeading && (
        <div className="finding-section-heading">
          <h2>Findings</h2>
        </div>
      )}

      {total > 0 && (
        <p className="brief-counts">
          <strong>
            {total} {total === 1 ? "finding" : "findings"}
          </strong>
          {counts.map((s) => (
            <span key={s} className={`brief-count severity-${s}`}>
              {model.severityCounts[s]} {s}
            </span>
          ))}
          {model.unassessedCount > 0 && (
            <span className="brief-count">{model.unassessedCount} needing confirmation</span>
          )}
        </p>
      )}

      {total > 0 && (
        // Wide screens: the list scrolls on the left and the open finding
        // reads in a fixed pane on the right (option A, 2026-12-10).
        <div className="brief-split" data-selected={selectedFindingId ? "" : undefined}>
          <div className="brief-list" aria-label="Findings, most serious first">
            {model.rows.length > 0 && (
              <div className="guided-findings brief-findings">
                {model.rows.map((row) => (
                  <BriefFinding key={row.finding.record.finding_id} {...rowProps(row)} />
                ))}
              </div>
            )}
            {model.noAction.length > 0 && (
              <>
                <div className="brief-secondary brief-list-group">
                  <h3 className="guided-section-heading">No action proposed</h3>
                  <p className="guided-section-note">
                    These findings have an explicit no-action assessment. That is not a safety
                    guarantee; check their evidence and any reviewer corrections.
                  </p>
                </div>
                <div className="guided-findings brief-findings">
                  {model.noAction.map((row) => (
                    <BriefFinding key={row.finding.record.finding_id} {...rowProps(row)} />
                  ))}
                </div>
              </>
            )}
          </div>
          <p className="brief-detail-empty">Select a finding to read it here.</p>
        </div>
      )}

      <div className="brief-secondary">
        <details className="brief-about">
          <summary>About this brief</summary>
          {name && <p className="brief-workload">{name}</p>}
          <p className="guided-intro">{introText(report, model)}</p>
          <aside className="scope-note" aria-label="Review coverage">
            <strong>Review coverage</strong>
            <p>{coverage.headline}</p>
            <details>
              <summary>Coverage details</summary>
              <ul>
                {coverage.details.map((detail) => (
                  <li key={detail}>{detail}</li>
                ))}
              </ul>
            </details>
          </aside>
          <p className="brief-legend">
            <strong>Commitment labels</strong> ({Object.values(TIER_LABELS).join(", ")}):{" "}
            {TIER_LEGEND} {SAFETY_SENTENCE}
          </p>
        </details>
        <details className="brief-jobs">
          <summary>Different protections do different jobs</summary>
          <p>
            No single control covers everything, and not every system needs every control. This
            review only checks some of them.
          </p>
          <dl>
            {protectionJobs(model).map((job) => (
              <div key={job.name}>
                <dt>{job.name}</dt>
                <dd>
                  {job.job} <em>{job.status}</em>
                </dd>
              </div>
            ))}
          </dl>
        </details>
      </div>
    </div>
  );
}
