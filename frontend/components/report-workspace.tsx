"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import type {
  AnalysisQuality,
  ChatTurn,
  DemoChat,
  DeeperJob,
  ReportFinding,
  ReviewReport,
} from "@/lib/contracts";
import { UnableToVerify } from "./unable-to-verify";
import { isReviewReport } from "@/lib/contracts";
import {
  isArchitectureGraph,
  reviewArchitectureLayout,
  type ArchitectureGraph,
} from "@/lib/architecture";
import { fetchReview, getApiBaseUrl, requestDeeperFinding } from "@/lib/api";
import { canChangeReview, shareLink } from "@/lib/review-access";
import { reviewPresentationFromUrl } from "@/lib/report-location";
import { buildBrief } from "@/lib/stakeholder-brief";
import { reviewerNotesById, type DemoEntry } from "@/lib/demos";
import { buildReportHtml, downloadFile } from "@/lib/chat";
import {
  buildReportExport,
  reportSnapshotLabel,
  reportSummary,
  withEvidenceLabel,
} from "@/lib/report-review";
import { selectReview, type FindingFilter, type FindingSort } from "@/lib/review-selection";
import {
  formatFindingId,
  reportSourceLabels,
  reportTitle,
  type ReportSource,
} from "@/lib/workflow";
import { ArchitectureView, FindingArchitecture } from "./architecture-view";
import { type DeeperPanelState } from "./deeper-panel";
import { FindingDetail } from "./finding-detail";
import { StakeholderBrief } from "./stakeholder-brief";
import { ReportQuestions } from "./report-questions";
import { FindingAssessmentLabels } from "./assessment-tag";
import { assessmentFor } from "@/lib/assessment";
import type { ReviewDockControls } from "./app-header";
import { declarationScopeMessage, qualityMessage, scopeMessage } from "@/lib/analysis-quality";

interface ReportWorkspaceProps {
  report: ReviewReport;
  source: ReportSource;
  // The demo's index entry (source, license, reviewer notes) and its
  // pregenerated suggested answers, when this is a demo review.
  demo?: DemoEntry | null;
  demoChat?: DemoChat | null;
  // A demo's diagram, from its saved file. Other reports carry their own
  // (report.architecture); a report without one shows no diagram.
  architecture?: ArchitectureGraph | null;
  renderHeader: (controls: ReviewDockControls) => ReactNode;
}

const DEFAULT_DETAIL_PANE_WIDTH = 100;
const MIN_DETAIL_PANE_WIDTH = 55;
const MAX_DETAIL_PANE_WIDTH = 100;
// backend/shared/deeper_jobs.py JOB_LIFETIME_SECONDS: a job's deadline is its
// start plus this, so the panel can show elapsed time after a reload.
const DEEPER_JOB_LIFETIME_SECONDS = 420;

export function ReportWorkspace({
  report: initialReport,
  source,
  demo = null,
  demoChat = null,
  architecture: demoArchitecture = null,
  renderHeader,
}: ReportWorkspaceProps) {
  const [report, setReport] = useState(initialReport);
  const reviewerNotes = useMemo(() => reviewerNotesById(demo), [demo]);
  const reportGraph =
    demoArchitecture ?? (isArchitectureGraph(report.architecture) ? report.architecture : null);
  const architecture =
    reportGraph?.review_id && reportGraph.review_id !== report.review_id ? null : reportGraph;
  const architectureLayout = architecture ? reviewArchitectureLayout(architecture) : null;
  // A demo has a real title; other reports are named from their repository label.
  const title = demo ? demo.title : reportTitle(report.terraform_repo_ref);
  const [sharedPresentation] = useState(() =>
    source === "live" ? reviewPresentationFromUrl(window.location.href, report.review_id) : null,
  );
  const sharedFinding = report.findings.find(
    ({ record }) => record.finding_id === sharedPresentation?.findingId,
  )?.record.finding_id;
  const [view, setView] = useState(sharedPresentation?.view ?? "technical");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<FindingFilter>("all");
  const [sort, setSort] = useState<FindingSort>("priority");
  // Engineer cards always show the full detail (the Simple view was removed).
  const detailed = true;
  const [selectedBriefId, setSelectedBriefId] = useState<string | null | undefined>(sharedFinding);
  const [findings, setFindings] = useState<ReportFinding[]>(report.findings.map(withEvidenceLabel));
  const [nodeFilterId, setNodeFilterId] = useState<string | null>(null);
  const [stakeholderNodeId, setStakeholderNodeId] = useState<string | null>(null);
  // Phones show one finding at a time with a way back to the list (option 1,
  // 2026-12-10). The review opens on its priority finding, as on desktop.
  const [mobileDetail, setMobileDetail] = useState(Boolean(sharedFinding));
  const [selectedId, setSelectedId] = useState(
    sharedFinding ?? report.findings[0]?.record.finding_id ?? "",
  );
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const query = window.matchMedia("(min-width: 681px)");
    const update = () => setWide(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  const brief = useMemo(() => buildBrief(report), [report]);
  const openBriefId =
    selectedBriefId === undefined && wide
      ? brief.rows[0]?.finding.record.finding_id
      : selectedBriefId;
  const [status, setStatus] = useState("");
  // A shared link opens the report read-only: chat and Go deeper need the
  // write key, which stays in the browser that ran the review.
  const [canChange] = useState(
    () => source !== "live" || !getApiBaseUrl() || canChangeReview(initialReport.review_id),
  );
  // Keyed on the active jobs themselves, so a poll that only refreshes the
  // report keeps this loop running instead of tearing it down and restarting it.
  const activeJobsKey = (report.deeper_jobs ?? [])
    .filter((job) => job.status === "pending" || job.status === "running")
    .map((job) => `${job.job_id}:${job.deadline}`)
    .join(",");
  useEffect(() => {
    if (source !== "live" || !activeJobsKey) return;
    const active = activeJobsKey.split(",").map((entry) => {
      const [job_id, deadline] = entry.split(":");
      return { job_id, deadline: Number(deadline) };
    });
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    function timedOut() {
      controller.abort();
      clearTimeout(timer);
      setStatus(
        "We couldn't confirm the deeper job's status in time. Your report remains available. Reload to check the saved result.",
      );
    }
    // Stop even if an individual status fetch never resolves.
    const deadlineTimer = setTimeout(
      timedOut,
      Math.max(
        0,
        Math.min(8 * 60 * 1000, Math.max(...active.map((job) => job.deadline)) * 1000 - Date.now()),
      ),
    );
    async function poll() {
      if (active.every((job) => job.deadline * 1000 <= Date.now())) {
        timedOut();
        return;
      }
      try {
        const refreshed = await fetchReview(report.review_id, controller.signal);
        if (controller.signal.aborted) return;
        if (!isReviewReport(refreshed)) throw new Error("Report status unavailable");
        setReport(refreshed);
        setFindings(refreshed.findings.map(withEvidenceLabel));
        const finished = refreshed.deeper_jobs?.find(
          (job) =>
            active.some((a) => a.job_id === job.job_id) &&
            (job.status === "complete" || job.status === "failed"),
        );
        if (!finished) {
          timer = setTimeout(poll, 2000);
        }
      } catch {
        if (!controller.signal.aborted) timer = setTimeout(poll, 2000);
      }
    }
    timer = setTimeout(poll, 2000);
    return () => {
      controller.abort();
      clearTimeout(timer);
      clearTimeout(deadlineTimer);
    };
  }, [report.review_id, activeJobsKey, source]);
  const [questionSeed, setQuestionSeed] = useState("");
  const [seedFindingId, setSeedFindingId] = useState("");
  const [transcript, setTranscript] = useState<ChatTurn[]>([]);
  const [detailPaneWidth, setDetailPaneWidth] = useState(DEFAULT_DETAIL_PANE_WIDTH);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLElement>(null);
  const jump = useRef<{ origin: HTMLButtonElement; destination: HTMLElement } | null>(null);

  useEffect(() => {
    const dock = document.querySelector(".review-dock");
    const page = pageRef.current;
    if (!dock || !page) return;
    const syncHeight = () =>
      page.style.setProperty("--review-dock-height", `${dock.getBoundingClientRect().height}px`);
    syncHeight();
    const observer = new ResizeObserver(syncHeight);
    observer.observe(dock);
    return () => observer.disconnect();
  }, []);

  const scopeFindings = view === "technical" ? findings : report.findings;
  const scopeQuery = view === "technical" ? query : "";
  const scopeFilter = view === "technical" ? filter : "all";
  const filteredNode =
    view === "technical"
      ? architectureLayout?.nodes.find((node) => node.id === nodeFilterId)
      : undefined;
  const scopeSelection = useMemo(
    () =>
      selectReview({ review_id: report.review_id, findings: scopeFindings }, architecture, {
        reader: view,
        query: scopeQuery,
        filter: scopeFilter,
        sort,
      }),
    [report.review_id, scopeFindings, architecture, view, scopeQuery, scopeFilter, sort],
  );
  const activeNodeId = filteredNode?.id;
  const selection = useMemo(
    () =>
      activeNodeId
        ? selectReview({ review_id: report.review_id, findings: scopeFindings }, architecture, {
            reader: view,
            query: scopeQuery,
            filter: scopeFilter,
            sort,
            nodeId: activeNodeId,
          })
        : scopeSelection,
    [
      activeNodeId,
      report.review_id,
      scopeFindings,
      architecture,
      view,
      scopeQuery,
      scopeFilter,
      sort,
      scopeSelection,
    ],
  );
  const { priorityTarget, visibleFindings } = selection;
  const selected =
    visibleFindings.find(({ record }) => record.finding_id === selectedId) ??
    selection.selectedFinding;
  const placement = selected && scopeSelection.placements.get(selected.record.finding_id);
  const selectOverviewNode = useCallback(
    (id: string) => {
      const setNode = view === "technical" ? setNodeFilterId : setStakeholderNodeId;
      setNode((current) => (current === id ? null : id));
    },
    [view],
  );
  const summary = reportSummary(findings, report.cost_estimate_tier);
  const filterCounts = useMemo(() => {
    const counts: Record<FindingFilter, number> = {
      all: findings.length,
      needed: 0,
      none: 0,
      unknown: 0,
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
    };
    for (const finding of findings) {
      const assessment = assessmentFor(finding);
      counts[assessment.action] += 1;
      if (assessment.severity) counts[assessment.severity] += 1;
    }
    return counts;
  }, [findings]);
  // From a stakeholder finding's small map to the full map, with its
  // resource selected there.
  const openFullMap = useCallback((nodeId: string) => {
    setStakeholderNodeId(nodeId);
    requestAnimationFrame(() =>
      document.getElementById("architecture-impact")?.scrollIntoView({ block: "start" }),
    );
  }, []);

  function moveFocus(destination: HTMLElement | null, origin?: HTMLButtonElement) {
    if (!destination) return;
    jump.current = origin ? { origin, destination } : null;
    destination.focus({ preventScroll: true });
    destination.scrollIntoView({ block: "start", behavior: "instant" });
  }

  function returnFromJump(event: KeyboardEvent<HTMLElement>) {
    const current = jump.current;
    if (event.key !== "Escape" || !current?.destination.contains(document.activeElement)) return;
    event.preventDefault();
    jump.current = null;
    current.origin.focus();
  }

  // Start with the recommended first finding open in both readers, instead of
  // asking the reader to press a button for it (step 8). A shared link that
  // names a finding wins.
  const priorityOpened = useRef(false);
  useEffect(() => {
    if (priorityOpened.current || sharedFinding || priorityTarget.kind !== "finding") return;
    priorityOpened.current = true;
    const id = priorityTarget.finding.record.finding_id;
    setSelectedId(id);
    setSelectedBriefId(id);
  }, [priorityTarget, sharedFinding]);

  function selectFinding(findingId: string) {
    setDetailPaneWidth(DEFAULT_DETAIL_PANE_WIDTH);
    setSelectedId(findingId);
    if (window.matchMedia("(max-width: 800px)").matches) {
      window.requestAnimationFrame(() =>
        document.getElementById("finding-detail")?.scrollIntoView({ block: "start" }),
      );
    }
  }

  function openTechnicalFinding(findingId: string) {
    setDetailPaneWidth(DEFAULT_DETAIL_PANE_WIDTH);
    if (
      view !== "technical" ||
      !visibleFindings.some(({ record }) => record.finding_id === findingId)
    ) {
      setView("technical");
      setFilter("all");
      setQuery("");
      setNodeFilterId(null);
    }
    setSelectedId(findingId);
    window.requestAnimationFrame(() =>
      document.getElementById("finding-detail")?.scrollIntoView({ block: "start" }),
    );
  }

  function resizeDetailPane(clientX: number) {
    const bounds = workspaceRef.current?.getBoundingClientRect();
    if (!bounds || bounds.width === 0) return;

    const nextWidth = ((clientX - bounds.left) / bounds.width) * 100;
    setDetailPaneWidth(Math.min(MAX_DETAIL_PANE_WIDTH, Math.max(MIN_DETAIL_PANE_WIDTH, nextWidth)));
  }

  function handleResizePointerDown(event: PointerEvent<HTMLDivElement>) {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    resizeDetailPane(event.clientX);
  }

  function handleResizePointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    resizeDetailPane(event.clientX);
  }

  function handleResizeKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      setDetailPaneWidth((current) => Math.max(MIN_DETAIL_PANE_WIDTH, current - 5));
    }
    if (event.key === "ArrowRight") {
      event.preventDefault();
      setDetailPaneWidth((current) => Math.min(MAX_DETAIL_PANE_WIDTH, current + 5));
    }
    if (event.key === "Home") {
      event.preventDefault();
      setDetailPaneWidth(MAX_DETAIL_PANE_WIDTH);
    }
    if (event.key === "End") {
      event.preventDefault();
      setDetailPaneWidth(MIN_DETAIL_PANE_WIDTH);
    }
  }

  function askAboutFinding(finding: ReportFinding) {
    if (finding.record.parent_finding_id) {
      setStatus(
        "Questions currently use the original report. Choose an original finding to ask about it; deeper findings are included in this session's download.",
      );
      return;
    }
    setQuestionSeed(`Explain this finding: ${finding.record.finding}`);
    setSeedFindingId(finding.record.finding_id);
    window.requestAnimationFrame(() =>
      document.getElementById("ask-review")?.scrollIntoView({ block: "start" }),
    );
  }

  const consumeQuestionSeed = useCallback(() => setQuestionSeed(""), []);

  // The inline Go deeper panel for a finding, from the saved report.
  function deeperState(findingId: string): DeeperPanelState | null {
    const job = report.deeper_jobs?.find((saved) => saved.parent_finding_id === findingId);
    if (job && (job.status === "pending" || job.status === "running"))
      return { kind: "running", startedAt: (job.deadline - DEEPER_JOB_LIFETIME_SECONDS) * 1000 };
    if (job?.status === "failed") return { kind: "failed", failureCode: job.failure_code };
    const children = findings.filter((f) => f.record.parent_finding_id === findingId);
    const run = report.deeper_reviews?.find((saved) => saved.parent_finding_id === findingId);
    if (job?.status === "complete" || run || children.length > 0)
      return { kind: "complete", children, quality: run?.analysis_quality };
    return null;
  }

  async function goDeeper(findingId: string) {
    // The sample is precomputed and has no stored review behind it, so
    // there is nothing to take deeper (and no paid run to start).
    if (source === "sample" || source === "demo") {
      setStatus(
        `Going deeper runs a new analysis on your own reviews. ${formatFindingId(findingId)} is part of the ${source === "demo" ? "saved demo review" : "precomputed sample"}.`,
      );
      return;
    }
    if (!getApiBaseUrl()) {
      setStatus(
        `Fixture only: ${formatFindingId(findingId)} would create a versioned child finding. The endpoint is not deployed.`,
      );
      return;
    }
    try {
      const result = (await requestDeeperFinding(report.review_id, findingId)) as {
        findings?: ReportFinding[];
        analysis_quality?: AnalysisQuality;
        job?: DeeperJob;
      };
      if (result.job) {
        const job = result.job;
        setReport((current) => ({
          ...current,
          deeper_jobs: [
            ...(current.deeper_jobs ?? []).filter((saved) => saved.job_id !== job.job_id),
            job,
          ],
        }));
        setStatus("");
        return;
      }
      const newFindings = result.findings ?? [];
      if (newFindings.length === 0) {
        try {
          const refreshed = await fetchReview(report.review_id);
          if (isReviewReport(refreshed)) {
            setReport(refreshed);
            setFindings(refreshed.findings.map(withEvidenceLabel));
          }
        } catch {
          /* The completed run can be recovered on reload. */
        }
        setStatus(
          `The deeper request for ${formatFindingId(findingId)} returned no new findings. ${qualityMessage(result.analysis_quality)}`,
        );
        return;
      }
      try {
        const refreshed = await fetchReview(report.review_id);
        if (
          isReviewReport(refreshed) &&
          refreshed.report_projection?.children_available &&
          newFindings.every((child) =>
            refreshed.findings.some((f) => f.record.finding_id === child.record.finding_id),
          )
        ) {
          setReport(refreshed);
          setFindings(refreshed.findings.map(withEvidenceLabel));
          setNodeFilterId(null);
          selectFinding(newFindings[0].record.finding_id);
          setStatus(
            `Deeper findings saved. The report, Stakeholder Brief, diagram and chat now use the saved findings. ${qualityMessage(result.analysis_quality)}`,
          );
          return;
        }
      } catch {
        // Results were saved by POST, but a failed read must not claim the
        // original budget/diagram has been refreshed. Keep the bounded view.
      }
      setFindings((current) => {
        const known = new Set(current.map(({ record }) => record.finding_id));
        return [
          ...current,
          ...newFindings
            .filter(({ record }) => !known.has(record.finding_id))
            .map(withEvidenceLabel),
        ];
      });
      setNodeFilterId(null);
      selectFinding(newFindings[0].record.finding_id);
      setStatus(
        `${newFindings.length} deeper finding${newFindings.length === 1 ? "" : "s"} available below ${formatFindingId(findingId)}. ${qualityMessage(result.analysis_quality)} The Stakeholder Brief still describes the original report. Download to keep these findings with this session.`,
      );
    } catch (error) {
      try {
        const refreshed = await fetchReview(report.review_id);
        if (isReviewReport(refreshed)) {
          setReport(refreshed);
          setFindings(refreshed.findings.map(withEvidenceLabel));
        }
      } catch {
        /* Keep the last readable report. */
      }
      setStatus(error instanceof Error ? error.message : "The deeper-analysis request failed.");
    }
  }

  async function copyLink() {
    const link = shareLink(report.review_id, window.location.href, {
      view,
      findingId: (view === "stakeholder" ? openBriefId : selected?.record.finding_id) ?? undefined,
    });
    if (!link) {
      setStatus("This review's access has expired, so it can't be shared.");
      return;
    }
    try {
      await navigator.clipboard.writeText(link);
      setStatus(
        "Link copied. Anyone with it can read this report until it expires; chat and Go deeper stay with you.",
      );
    } catch {
      setStatus(`Copy this link to share the report read-only: ${link}`);
    }
  }

  function exportLedger() {
    // The raw data, plus the conversation in the same shape as
    // GET /reviews/{id}/questions (ADR-0050 §10).
    downloadFile(
      `${report.review_id}-evidence-ledger.json`,
      JSON.stringify(buildReportExport({ ...report, findings }, transcript, demo), null, 2),
      "application/json",
    );
    setStatus(
      source === "fixture"
        ? "Fixture evidence ledger exported as JSON."
        : "Evidence ledger exported as JSON.",
    );
  }

  function downloadReport() {
    // One self-contained, escaped HTML file with the findings and the
    // conversation; Print → PDF works from it (ADR-0050 §10).
    downloadFile(
      `${report.review_id}-report.html`,
      buildReportHtml({ ...report, findings }, transcript, title, demo),
      "text/html",
    );
    setStatus(
      transcript.length
        ? "Report downloaded with the questions and answers."
        : "Report downloaded.",
    );
  }

  const tabs = (
    <div className="report-view-switch" role="tablist" aria-label="Report presentation">
      <button
        id="technical-tab"
        type="button"
        role="tab"
        aria-controls="technical-panel"
        aria-selected={view === "technical"}
        tabIndex={view === "technical" ? 0 : -1}
        onClick={() => setView("technical")}
        onKeyDown={(event) => {
          if (event.key === "ArrowRight" || event.key === "End") {
            event.preventDefault();
            setView("stakeholder");
            document.getElementById("stakeholder-tab")?.focus();
          }
        }}
      >
        Engineer
      </button>
      <button
        id="stakeholder-tab"
        type="button"
        role="tab"
        aria-controls="stakeholder-panel"
        aria-selected={view === "stakeholder"}
        tabIndex={view === "stakeholder" ? 0 : -1}
        onClick={() => setView("stakeholder")}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft" || event.key === "Home") {
            event.preventDefault();
            setView("technical");
            document.getElementById("technical-tab")?.focus();
          }
        }}
      >
        Stakeholder
      </button>
    </div>
  );

  return (
    <>
      {renderHeader({
        onTop: (event) => moveFocus(document.getElementById("report-heading"), event.currentTarget),
      })}
      <main
        id="main-content"
        className="review-page"
        data-redesign=""
        ref={pageRef}
        onKeyDown={returnFromJump}
      >
        <section className="report-frame" aria-labelledby="report-heading">
          <div className="report-summary">
            <header className="report-header">
              <div>
                <span className="report-overline">{reportSourceLabels[source]}</span>
                <h1 id="report-heading" tabIndex={-1}>
                  {title}
                </h1>
                <p>
                  {report.terraform_repo_ref} ·{" "}
                  {new Date(report.created_at).toLocaleString("en-US", {
                    dateStyle: "medium",
                    timeStyle: "short",
                    timeZone: "UTC",
                  })}{" "}
                  UTC
                </p>
                {demo && (
                  <aside className="demo-provenance" aria-label="About this demo">
                    <p>
                      <strong>Source:</strong>{" "}
                      <a href={demo.sourceUrl} target="_blank" rel="noopener noreferrer">
                        {demo.source}
                      </a>{" "}
                      · {demo.license}
                    </p>
                    {/* The full disclaimer folds away to keep the card short (2026-12-10). */}
                    <details className="demo-about">
                      <summary>About this demo</summary>
                      <p className="demo-provenance-note">
                        {demo.disclaimer} Every finding was checked by hand against the code.
                        {reviewerNotes.size > 0
                          ? ` ${reviewerNotes.size === 1 ? "One finding carries" : `${reviewerNotes.size} findings carry`} a reviewer note from that check.`
                          : " The check found nothing to correct."}
                      </p>
                    </details>
                  </aside>
                )}
              </div>
              <div className="report-header-actions">
                <div className="report-downloads" role="group" aria-label="Download this review">
                  <button
                    className="report-download"
                    type="button"
                    aria-label="Download HTML report"
                    onClick={downloadReport}
                  >
                    <svg
                      viewBox="0 0 24 24"
                      width="14"
                      height="14"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      aria-hidden="true"
                    >
                      <path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4" />
                    </svg>
                    HTML report
                  </button>
                  <button
                    className="report-download"
                    type="button"
                    aria-label="Save as PDF"
                    onClick={() => window.print()}
                  >
                    <svg
                      viewBox="0 0 24 24"
                      width="14"
                      height="14"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      aria-hidden="true"
                    >
                      <path d="M6 9V3h12v6M6 18H4v-7h16v7h-2M8 14h8v7H8z" />
                    </svg>
                    PDF
                  </button>
                  <button
                    className="report-download"
                    type="button"
                    aria-label="Export JSON"
                    onClick={exportLedger}
                  >
                    <svg
                      viewBox="0 0 24 24"
                      width="14"
                      height="14"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      aria-hidden="true"
                    >
                      <path d="M8 4H6a2 2 0 0 0-2 2v4l-2 2 2 2v4a2 2 0 0 0 2 2h2M16 4h2a2 2 0 0 1 2 2v4l2 2-2 2v4a2 2 0 0 1-2 2h-2" />
                    </svg>
                    JSON
                  </button>
                </div>
                {source === "live" && canChange && getApiBaseUrl() && (
                  <button
                    className="button secondary"
                    type="button"
                    onClick={() => void copyLink()}
                  >
                    Share link
                  </button>
                )}
              </div>
            </header>
            {!canChange && (
              <p className="read-only-note" role="note">
                Shared read-only link. Chat and Go deeper are available in the browser that ran this
                review.
              </p>
            )}
          </div>

          <ReviewVerdict counts={filterCounts} />

          {/* One reader switch for both views, on its own above the findings
              (2026-12-10), so it keeps keyboard focus when the view changes. */}
          <div className="reader-switch-row reader-switch-above">
            <span className="reader-switch-label" aria-hidden="true">
              Read this review as
            </span>
            {tabs}
            <p className="reader-switch-hint">
              {view === "technical"
                ? "Code, evidence and sources for each finding"
                : "Plain language: the risk, the ask and the effort"}
            </p>
          </div>

          <div
            className="report-content findings-content"
            data-mobile-detail={mobileDetail ? "" : undefined}
          >
            <div className="finding-section-heading">
              <h2 id="finding-list-heading" tabIndex={-1}>
                Findings
              </h2>
            </div>
            {mobileDetail && (
              <button
                type="button"
                className="mobile-back"
                onClick={() => {
                  setMobileDetail(false);
                  moveFocus(document.getElementById("finding-list-heading"));
                }}
              >
                ← All findings
              </button>
            )}
            {view === "technical" ? (
              <div
                id="technical-panel"
                role="tabpanel"
                aria-labelledby="technical-tab"
                tabIndex={0}
              >
                <h2 className="report-print-only">Engineer report</h2>
                <div className="finding-filters" aria-label="Filter findings">
                  {(
                    [
                      "all",
                      "needed",
                      "critical",
                      "high",
                      "medium",
                      "low",
                      "none",
                      "unknown",
                    ] as FindingFilter[]
                  )
                    .filter((value) => value === filter || filterCounts[value] > 0)
                    .map((value) => (
                      <button
                        className={`finding-filter-${value}`}
                        type="button"
                        key={value}
                        aria-pressed={filter === value}
                        onClick={() => {
                          setFilter(value);
                          setMobileDetail(false);
                        }}
                      >
                        {value === "all"
                          ? "All"
                          : value === "needed"
                            ? "Action proposed"
                            : value === "none"
                              ? "No action"
                              : value === "unknown"
                                ? "Unassessed"
                                : value[0].toUpperCase() + value.slice(1)}{" "}
                        <b>{filterCounts[value]}</b>
                      </button>
                    ))}
                </div>
                <p className="assessment-note">
                  Risk and action assessments are separate from evidence type and confidence. Each
                  assessment names its source; unassessed findings are not safety confirmations.
                </p>
                <div className="finding-toolbar">
                  <label htmlFor="finding-search">
                    Find findings
                    <input
                      id="finding-search"
                      type="search"
                      value={query}
                      onChange={(event) => {
                        setQuery(event.target.value);
                        setMobileDetail(false);
                      }}
                      placeholder="Search title, category, or type"
                    />
                  </label>
                  <label htmlFor="finding-sort">
                    Sort
                    <select
                      id="finding-sort"
                      value={sort}
                      onChange={(event) => {
                        setSort(event.target.value as FindingSort);
                        setMobileDetail(false);
                      }}
                    >
                      <option value="priority">Action first, then severity</option>
                      <option value="confidence">Confidence: high to low</option>
                      <option value="title">Title: A–Z</option>
                    </select>
                  </label>
                </div>
                {filteredNode && (
                  <div className="map-filter">
                    <span>
                      Map filter · {filteredNode.label} {filteredNode.name}
                    </span>
                    <button
                      type="button"
                      className="button secondary"
                      onClick={() => {
                        setNodeFilterId(null);
                        moveFocus(document.getElementById("finding-list-heading"));
                      }}
                    >
                      Clear map filter
                    </button>
                  </div>
                )}
                <p className="finding-count" role="status" aria-live="polite">
                  {selection.counts.visible}{" "}
                  {selection.counts.visible === 1 ? "finding" : "findings"} shown
                </p>
                {visibleFindings.length > 0 && selected ? (
                  <div className="evidence-workspace" ref={workspaceRef}>
                    <ul className="finding-list" aria-label="Findings">
                      {visibleFindings.map((finding) => {
                        const id = finding.record.finding_id;
                        const isOpen = selected.record.finding_id === id;
                        const assessment = selection.assessmentsByFindingId.get(id)!;
                        return (
                          <li
                            key={id}
                            data-urgent={
                              assessment.severity === "critical" || assessment.severity === "high"
                                ? ""
                                : undefined
                            }
                          >
                            <button
                              type="button"
                              aria-current={isOpen}
                              aria-expanded={isOpen}
                              aria-controls={isOpen ? "finding-detail" : undefined}
                              onClick={() => {
                                selectFinding(finding.record.finding_id);
                                setMobileDetail(true);
                              }}
                            >
                              <span className="finding-list-main">
                                <strong>{finding.record.finding}</strong>
                                {finding.independent_check === "not-independently-checked" && (
                                  <small>Not independently checked</small>
                                )}
                                {finding.independent_check === "fix-needs-confirmation" && (
                                  <small>Confirm the safe change</small>
                                )}
                                {finding.record.parent_finding_id && (
                                  <span className="finding-list-deeper">
                                    ↳ From deeper analysis of{" "}
                                    {formatFindingId(finding.record.parent_finding_id)}
                                  </span>
                                )}
                                <span>
                                  <FindingAssessmentLabels assessment={assessment} />
                                  <i className="category-tag">{finding.record.category}</i>
                                  <i className="type-tag">{finding.record.type}</i>
                                </span>
                              </span>
                              <span className="finding-list-score">
                                {Math.round(finding.record.confidence * 100)}%
                              </span>
                            </button>
                            {isOpen && (
                              <div
                                className="inline-finding-detail"
                                data-resized={
                                  detailPaneWidth < DEFAULT_DETAIL_PANE_WIDTH ? "" : undefined
                                }
                                style={
                                  {
                                    "--inline-finding-width": `${detailPaneWidth}%`,
                                  } as CSSProperties
                                }
                              >
                                <FindingDetail
                                  finding={finding}
                                  assessment={assessment}
                                  detailed={detailed}
                                  reviewerNote={
                                    reviewerNotes.get(selected.record.finding_id) ?? null
                                  }
                                  onAsk={askAboutFinding}
                                  onGoDeeper={canChange ? goDeeper : undefined}
                                  deeper={deeperState(selected.record.finding_id)}
                                  onOpenFinding={selectFinding}
                                  location={
                                    placement ? (
                                      <FindingArchitecture
                                        key={id}
                                        layout={architectureLayout}
                                        placement={placement}
                                      />
                                    ) : undefined
                                  }
                                />

                                <div
                                  className="workspace-resizer"
                                  role="separator"
                                  aria-label="Resize finding detail"
                                  aria-orientation="vertical"
                                  aria-valuemin={MIN_DETAIL_PANE_WIDTH}
                                  aria-valuemax={MAX_DETAIL_PANE_WIDTH}
                                  aria-valuenow={Math.round(detailPaneWidth)}
                                  aria-valuetext={`Finding detail uses ${Math.round(detailPaneWidth)}% of the workspace`}
                                  tabIndex={0}
                                  onDoubleClick={() =>
                                    setDetailPaneWidth(DEFAULT_DETAIL_PANE_WIDTH)
                                  }
                                  onKeyDown={handleResizeKeyDown}
                                  onPointerDown={handleResizePointerDown}
                                  onPointerMove={handleResizePointerMove}
                                />
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ) : (
                  <div className="empty-state">
                    <span aria-hidden="true">⌕</span>
                    <h2>No findings match</h2>
                    <p>
                      Clear the search or choose another risk filter. The evidence ledger has not
                      changed.
                    </p>
                    <button
                      className="button secondary"
                      type="button"
                      onClick={() => {
                        setQuery("");
                        setFilter("all");
                        setNodeFilterId(null);
                      }}
                    >
                      Clear filters
                    </button>
                  </div>
                )}
                <div className="report-print-only">
                  {findings
                    .filter(({ record }) => record.finding_id !== selected?.record.finding_id)
                    .map((finding) => {
                      const { record } = finding;
                      const note = reviewerNotes.get(record.finding_id);
                      return (
                        <article className="print-finding" key={record.finding_id}>
                          <h3>{record.finding}</h3>
                          <FindingAssessmentLabels assessment={assessmentFor(finding)} />
                          <p>
                            <strong>Evidence.</strong> {record.evidence}
                          </p>
                          <p>
                            <strong>Risk and impact.</strong> {record.risk_impact}
                          </p>
                          <p>
                            <strong>Recommendation.</strong> {record.recommendation}
                          </p>
                          {note && (
                            <p>
                              <strong>Reviewer note · {note.verdict}.</strong> {note.note}
                            </p>
                          )}
                        </article>
                      );
                    })}
                </div>
              </div>
            ) : (
              <div
                id="stakeholder-panel"
                role="tabpanel"
                aria-labelledby="stakeholder-tab"
                tabIndex={0}
              >
                <h2 className="report-print-only">Stakeholder brief</h2>
                <StakeholderBrief
                  report={{ ...report, findings: report.findings.map(withEvidenceLabel) }}
                  mapLayout={architectureLayout}
                  placements={scopeSelection.placements}
                  reviewerNotes={reviewerNotes}
                  titled={demo !== null}
                  onOpenTechnicalFinding={openTechnicalFinding}
                  onAsk={askAboutFinding}
                  model={brief}
                  selectedFindingId={openBriefId}
                  onSelectFinding={(id) => {
                    // In the phone list, tapping the already-selected card
                    // reads it instead of closing it.
                    if (
                      id === null &&
                      !mobileDetail &&
                      window.matchMedia("(max-width: 899px)").matches
                    ) {
                      setMobileDetail(true);
                      return;
                    }
                    setSelectedBriefId(id);
                    if (id) setMobileDetail(true);
                  }}
                  onOpenFullMap={openFullMap}
                  hideHeading
                />
              </div>
            )}

            {status && (
              <p className="action-status" role="status">
                {status}
              </p>
            )}
          </div>

          <div className="report-content claims-slot">
            <UnableToVerify report={report} />
          </div>

          {architecture && architectureLayout && (
            <div className="report-content overview-slot">
              <ArchitectureView
                graph={architecture}
                layout={architectureLayout}
                map={scopeSelection.map}
                findings={scopeSelection.visibleFindings}
                selectedId={view === "technical" ? (activeNodeId ?? null) : stakeholderNodeId}
                onSelect={selectOverviewNode}
                onViewFindings={
                  view === "technical"
                    ? (origin) => moveFocus(document.getElementById("finding-list-heading"), origin)
                    : undefined
                }
                onOpenFinding={openTechnicalFinding}
              />
            </div>
          )}

          <div className="report-content">
            <ReportQuestions
              reviewId={report.review_id}
              source={source}
              findings={findings}
              selectedFindingId={selectedId}
              questionSeed={questionSeed}
              seedFindingId={seedFindingId}
              demoChat={demoChat}
              reviewerNotes={demo?.reviewerNotes}
              onQuestionSeedConsumed={consumeQuestionSeed}
              onOpenFinding={openTechnicalFinding}
              onTranscriptChange={setTranscript}
              onDownload={downloadReport}
              readOnly={!canChange}
            />
            <div className="snapshot-bar">{reportSnapshotLabel(findings)}</div>
          </div>
          <section
            className="report-content workload-context"
            aria-labelledby="workload-context-heading"
          >
            <h2 id="workload-context-heading">Workload context</h2>
            {demo && <p>{demo.brief}</p>}
            {report.baseline_answers.length > 0 ? (
              <>
                <p>
                  {demo
                    ? "Context declared for this demo."
                    : "Context declared by the submitter. Any review assumptions are marked below."}
                </p>
                <dl className="workload-values">
                  {report.baseline_answers.map((answer) => (
                    <div key={answer.field}>
                      <dt>{answer.label}</dt>
                      <dd>
                        {answer.value || "Not recorded"}
                        {answer.outcome === "assumption" && <span> · Review assumption</span>}
                        {answer.outcome === "not-observable" && <span> · Not observable</span>}
                      </dd>
                    </div>
                  ))}
                </dl>
              </>
            ) : (
              <p>No workload answers were recorded in this review.</p>
            )}
            <div className="report-metrics" aria-label="Report summary">
              <Metric
                label="Total findings"
                value={String(summary["Total findings"])}
                detail={
                  source === "fixture"
                    ? "Across the complete fixture ledger"
                    : "Across the full evidence ledger"
                }
              />
              <Metric
                label="Rule results"
                value={String(summary["Rule results"])}
                detail="Deterministic checks, not a severity count"
                emphasis
              />
              <Metric
                label="Configuration size"
                value={summary["Configuration size"]}
                detail="Resource-count band, not a bill estimate"
              />
              <Metric
                label="Assumptions"
                value={String(summary.Assumptions)}
                detail="Named and versioned"
              />
            </div>
            <aside className="scope-note" aria-label="Analysis quality">
              <strong>Analysis quality</strong>
              <p>{qualityMessage(report.analysis_quality)}</p>
              <p>
                <strong>Review coverage. </strong>
                {declarationScopeMessage(report.review_scope)}
              </p>
              {report.analysis_scope && (
                <p>
                  <strong>Configuration scope. </strong>
                  {scopeMessage(report.analysis_scope)}
                </p>
              )}
              {report.deeper_jobs?.map((job) => (
                <p key={job.job_id}>
                  Deeper review of {formatFindingId(job.parent_finding_id)}: {job.status}.
                  {job.status === "failed" && " Your original report remains available."}
                </p>
              ))}
              {report.deeper_reviews?.map((run) => (
                <p key={run.parent_finding_id}>
                  Deeper review of {formatFindingId(run.parent_finding_id)}:{" "}
                  {qualityMessage(run.analysis_quality)}
                </p>
              ))}
              {report.report_projection && !report.report_projection.children_available && (
                <p>Saved deeper findings are unavailable in this report configuration.</p>
              )}
              {!!report.report_projection?.excluded_child_count && (
                <p>
                  Some saved deeper findings could not be included. Report completeness is limited;
                  reload before relying on its totals.
                </p>
              )}
            </aside>
            {findings.some(({ record }) => record.parent_finding_id) &&
              !report.report_projection?.children_available && (
                <p className="field-help">
                  The Stakeholder Brief, diagram and chat context cover the original report. Added
                  deeper findings are shown in the technical view and downloads.
                </p>
              )}
          </section>
        </section>
      </main>
    </>
  );
}

function Metric({
  label,
  value,
  detail,
  emphasis = false,
}: {
  label: string;
  value: string;
  detail: string;
  emphasis?: boolean;
}) {
  return (
    <div>
      <span>{label}</span>
      <strong className={emphasis ? "metric-emphasis" : ""}>{value}</strong>
      <p>{detail}</p>
    </div>
  );
}

// The answer first (2026-12-10): what the review found, in one line, before
// the reader switch and the findings. Never calls a review "safe".
function ReviewVerdict({ counts }: { counts: Record<FindingFilter, number> }) {
  const { all, critical, high, medium, low, none } = counts;
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const serious = critical + high > 0;
  const headline = critical
    ? high
      ? `${critical} critical and ${high} high-risk problems found.`
      : `${plural(critical, "critical problem")} found.`
    : high
      ? `${plural(high, "high-risk problem")} found.`
      : "Nothing serious found.";
  const parts = [
    plural(all, "finding"),
    critical && `${critical} critical`,
    high && `${high} high`,
    medium && `${medium} medium`,
    low && `${low} low`,
    none && `${none} no action`,
  ].filter(Boolean);
  const segments = [
    ["critical", critical],
    ["high", high],
    ["medium", medium],
    ["low", low],
    ["none", Math.max(0, all - critical - high - medium - low)],
  ] as const;
  return (
    <section
      className="review-verdict"
      data-serious={serious ? "" : undefined}
      aria-labelledby="review-verdict-heading"
    >
      <h2 id="review-verdict-heading">{headline}</h2>
      {all > 0 && (
        <div className="review-verdict-bar" aria-hidden="true">
          {segments
            .filter(([, n]) => n > 0)
            .map(([key, n]) => (
              <span key={key} className={`verdict-${key}`} style={{ flexGrow: n }} />
            ))}
        </div>
      )}
      <p>
        {parts.join(" · ")}
        {!serious && ". No critical or high-risk findings; that is not a safety guarantee."}
      </p>
    </section>
  );
}
