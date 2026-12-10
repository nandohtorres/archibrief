"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AppHeader, BrandEmblem, type ReviewDockControls } from "./app-header";
import { DemoCards } from "./demo-cards";
import { DemoNotFoundPanel, FailurePanel } from "./state-panel";
import { LandingClosing, LandingIntro, type LandingExample } from "./landing-intro";
import { LiveProgressStep } from "./live-progress-step";
import { PreflightStep } from "./preflight-step";
import { ReportWorkspace } from "./report-workspace";
import { regulatoryAnswerText, SubmissionStep, type SubmissionValues } from "./submission-step";
import {
  ApiRequestError,
  fetchDemoReport,
  fetchReview,
  getApiBaseUrl,
  requestUpload,
  requiresFreshUpload,
  returnsToSubmission,
  submitReview,
  uploadArchiveToS3,
} from "@/lib/api";
import {
  acceptSharedAccess,
  archiveDigest,
  canOpenReview,
  clearActiveReview,
  loadActiveReview,
  recentReviews,
  rememberReview,
  saveActiveReview,
  type RecentReview,
} from "@/lib/review-access";
import {
  demoIdFromUrl,
  reviewIdFromUrl,
  setDemoLocation,
  setReviewLocation,
} from "@/lib/report-location";
import { RecentReviews } from "./recent-reviews";
import { publicSubmissionEnabled } from "@/lib/public-access";
import { fixturePreflightFields, fixtureProgressStages, fixtureReport } from "@/lib/fixtures";
import type {
  DemoChat,
  PreflightField,
  ReviewReport,
  ReviewStatusPointer,
  SubmitReviewRequest,
} from "@/lib/contracts";
import { isArchitectureGraph, type ArchitectureGraph } from "@/lib/architecture";
import { FEATURED_DEMO_ID, fetchDemo, fetchDemoIndex, type DemoEntry } from "@/lib/demos";
import {
  REVIEW_DEADLINE_MS,
  failureMessageFor,
  makeIdempotencyKey,
  type AppScreen,
  type ReportSource,
} from "@/lib/workflow";

type ThemeChoice = "light" | "dark";

const SUBMISSIONS_CLOSED_NOTICE =
  "New reviews are paused right now. The sample review shows exactly what you'd get back.";

const emptySubmission: SubmissionValues = {
  terraformRepoRef: "",
  workloadBrief: "",
  archiveFile: null,
};

export function ArchiBriefApp({ featuredExample }: { featuredExample: LandingExample }) {
  const [screen, setScreen] = useState<AppScreen>("submission");
  // The <html> attribute (set before paint in app/layout.tsx) is the source
  // of truth; state mirrors it so the toggle shows the right label.
  const [theme, setTheme] = useState<ThemeChoice>("light");
  const [pendingSection, setPendingSection] = useState<string | null>(null);
  const [submitNotice, setSubmitNotice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submission, setSubmission] = useState(emptySubmission);
  const [preflightFields, setPreflightFields] = useState(fixturePreflightFields);
  const [progressIndex, setProgressIndex] = useState(0);
  const [progressMode, setProgressMode] = useState<"fixture" | "live">("fixture");
  const [liveReviewId, setLiveReviewId] = useState<string | null>(null);
  const [recent, setRecent] = useState<RecentReview[]>([]);
  const [liveCurrentStage, setLiveCurrentStage] = useState<string | null>(null);
  // The diagram the backend saved before the model ran, shown while waiting.
  const [liveArchitecture, setLiveArchitecture] = useState<ArchitectureGraph | null>(null);
  const [report, setReport] = useState<ReviewReport>(fixtureReport);
  const [reportSource, setReportSource] = useState<ReportSource>("fixture");
  const [sampleLoading, setSampleLoading] = useState(false);
  // Set only while a demo review is open (reportSource "demo").
  const [demo, setDemo] = useState<DemoEntry | null>(null);
  const [demoChat, setDemoChat] = useState<DemoChat | null>(null);
  const [demoArchitecture, setDemoArchitecture] = useState<ArchitectureGraph | null>(null);
  const [openingDemoId, setOpeningDemoId] = useState<string | null>(null);
  const [failureMessage, setFailureMessage] = useState(
    "The fixture failure state shows how ArchiBrief responds when a pipeline stage cannot complete.",
  );
  const pendingSubmission = useRef<{
    fingerprint: string;
    nonce: string;
    request?: SubmitReviewRequest;
  } | null>(null);
  const apiConfigured = Boolean(getApiBaseUrl());
  const demoNavigation = useRef(0);

  useEffect(() => {
    if (document.documentElement.dataset.theme === "dark") setTheme("dark");
    // The admin key this site used to keep for the tab is retired.
    window.sessionStorage.removeItem("archibrief-admin-key");
  }, []);

  // Each screen starts at the top; otherwise opening the sample from far
  // down the landing page left the report scrolled to its middle.
  useEffect(() => {
    const notice =
      screen === "submission" && submitNotice ? document.getElementById("submission-notice") : null;
    if (notice) {
      notice.focus({ preventScroll: true });
      notice.scrollIntoView({ block: "center", behavior: "instant" });
    } else {
      window.scrollTo({ top: 0, behavior: "instant" });
    }
  }, [screen, submitNotice]);

  // Only a visitor's own choice changes the page and is saved, so mounting
  // never re-applies (and re-animates) the theme the page already has.
  const chooseTheme = (choice: ThemeChoice) => {
    setTheme(choice);
    document.documentElement.dataset.theme = choice;
    try {
      window.localStorage.setItem("archibrief-theme", choice);
    } catch {
      // Storage can be blocked (private windows); the choice still applies now.
    }
  };

  useEffect(() => {
    if (screen !== "progress" || progressMode !== "fixture") return;
    if (progressIndex >= fixtureProgressStages.length) {
      setScreen("report");
      return;
    }
    const timer = window.setTimeout(() => setProgressIndex((current) => current + 1), 650);
    return () => window.clearTimeout(timer);
  }, [progressIndex, progressMode, screen]);

  // Real polling of GET /reviews/{reviewId}. A failed run is marked
  // status "failed" with a public failureCode by the backend
  // (mark_review_failed), so polling stops on it. The deadline covers the
  // pipeline's own worst case (AgentCore alone may take 300s) so a slow
  // success is never reported as a failure.
  useEffect(() => {
    if (screen !== "progress" || progressMode !== "live" || !liveReviewId) return;
    let cancelled = false;
    let failures = 0;
    const intervalMs = 3000;
    const startedAt = loadActiveReview(getApiBaseUrl())?.startedAt ?? Date.now();
    let nextPoll: number | undefined;
    const poll = async () => {
      try {
        const result = await fetchReview(liveReviewId);
        if (cancelled) return;
        failures = 0;
        const reportedStage = (result as ReviewStatusPointer).currentStage;
        if (reportedStage) setLiveCurrentStage(reportedStage);
        const preview = (result as ReviewStatusPointer).architecture;
        if (isArchitectureGraph(preview)) setLiveArchitecture(preview);
        if (result.status === "complete") {
          setReport(result as ReviewReport);
          setReportSource("live");
          clearDemo();
          setScreen("report");
          return;
        }
        // Left by a review that paused for questions before the form asked
        // the regulatory question up front. It can't be resumed any more.
        if (result.status === "needs_clarification") {
          clearActiveReview();
          setFailureMessage(failureMessageFor("clarification_retired"));
          setScreen("failure");
          return;
        }
        if (result.status === "failed") {
          clearActiveReview();
          const pointer = result as ReviewStatusPointer;
          setFailureMessage(failureMessageFor(pointer.failureCode, pointer.scopeFailure));
          setScreen("failure");
          return;
        }
        if (Date.now() - startedAt >= REVIEW_DEADLINE_MS) {
          console.error("review polling deadline exceeded", {
            reviewId: liveReviewId,
            lastStatus: result.status,
          });
          setFailureMessage(
            "This review is taking much longer than expected. Please try again in a few minutes.",
          );
          setScreen("failure");
          return;
        }
        nextPoll = window.setTimeout(poll, intervalMs);
      } catch (error) {
        if (cancelled) return;
        const retryable =
          !(error instanceof ApiRequestError) ||
          error.status === null ||
          error.status === 408 ||
          error.status === 429 ||
          error.status >= 500;
        if (retryable && ++failures <= 3 && Date.now() - startedAt < REVIEW_DEADLINE_MS) {
          nextPoll = window.setTimeout(poll, intervalMs * 2 ** (failures - 1));
          return;
        }
        setFailureMessage(
          error instanceof ApiRequestError &&
            (error.status === 403 || error.status === 404 || error.status === 410)
            ? "This review is unavailable or your access has expired. Returning does not start another review."
            : "Could not retrieve review status. The review may still be running. Retry to check the same review without submitting again.",
        );
        setScreen("failure");
      }
    };
    const firstPoll = window.setTimeout(poll, 1500);
    return () => {
      cancelled = true;
      window.clearTimeout(firstPoll);
      window.clearTimeout(nextPoll);
    };
  }, [screen, progressMode, liveReviewId]);

  async function handleSubmission(values: SubmissionValues) {
    setSubmission(values);
    setSubmitNotice(null);
    // A build without public submissions answers plainly instead of
    // sending a request the API would refuse.
    if (apiConfigured && !publicSubmissionEnabled) {
      setSubmitNotice(SUBMISSIONS_CLOSED_NOTICE);
      return;
    }
    if (!apiConfigured) {
      setPreflightFields(fixturePreflightFields);
      setScreen("preflight");
      return;
    }

    if (!values.archiveFile) {
      // SubmissionStep's own validation already blocks this in the UI —
      // guarded again here since handleSubmission is the actual contract
      // boundary (archive_s3_key is hard-required by the state machine).
      setFailureMessage("A Terraform archive is required to submit to the deployed API.");
      setScreen("failure");
      return;
    }

    setSubmitting(true);
    // Show the progress screen at once; the upload and submission run behind it.
    setLiveReviewId(null);
    setLiveArchitecture(null);
    setLiveCurrentStage("uploading");
    setProgressMode("live");
    setScreen("progress");
    try {
      const digest = await archiveDigest(values.archiveFile);
      const regulatory = regulatoryAnswerText(values.regulatory);
      const fingerprint = JSON.stringify([
        digest,
        values.terraformRepoRef,
        values.workloadBrief,
        regulatory,
      ]);
      if (pendingSubmission.current?.fingerprint !== fingerprint) {
        pendingSubmission.current = { fingerprint, nonce: makeIdempotencyKey() };
      }
      const pending = pendingSubmission.current;
      if (!pending.request) {
        const upload = await requestUpload({
          archive_size: values.archiveFile.size,
          archive_sha256: digest,
          client_request_id: pending.nonce,
          ...(values.turnstileToken ? { turnstile_token: values.turnstileToken } : {}),
        });
        const version = await uploadArchiveToS3(upload, values.archiveFile);
        pending.request = {
          review_id: upload.reviewId ?? pending.nonce,
          ...(version ? { archive_version_id: version } : {}),
          archive_s3_key: upload.archiveKey,
          terraform_repo_ref: values.terraformRepoRef,
          workload_brief: values.workloadBrief,
          retrieval_query: values.workloadBrief,
          baseline_answers: regulatory ? { regulatory_data_residency: regulatory } : {},
        };
      }
      const response = await submitReview(pending.request).catch((error: unknown) => {
        // A definitive refusal requires a new reservation and request ID.
        // An ambiguous dispatch failure still retries the original binding.
        if (requiresFreshUpload(error) && pendingSubmission.current === pending) {
          pendingSubmission.current = null;
        }
        throw error;
      });
      saveActiveReview(response.reviewId, getApiBaseUrl()!);
      rememberReview(response.reviewId, values.terraformRepoRef);
      setReviewLocation(response.reviewId);
      setLiveReviewId(response.reviewId);
      setLiveCurrentStage(null);
      setProgressMode("live");
      setScreen("progress");
    } catch (error) {
      if (returnsToSubmission(error)) {
        // Keep the form visible and reuse its binding after temporary contention.
        setSubmitNotice(error.message);
        setScreen("submission");
        return;
      }
      setFailureMessage(
        error instanceof Error
          ? error.message
          : "The deployed submission endpoint could not start this review.",
      );
      setScreen("failure");
    } finally {
      setSubmitting(false);
    }
  }

  function goHome() {
    demoNavigation.current += 1;
    setDemoLocation(null);
    setRecent(recentReviews());
    setScreen("submission");
    window.scrollTo({ top: 0 });
  }

  // Header links: scroll to a home page section, rendering home first when
  // another screen is showing.
  function goToSection(id: string) {
    demoNavigation.current += 1;
    setDemoLocation(null);
    if (screen === "submission") {
      const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      document
        .getElementById(id)
        ?.scrollIntoView({ behavior: reduceMotion ? "instant" : "smooth" });
      return;
    }
    setRecent(recentReviews());
    setScreen("submission");
    setPendingSection(id);
  }

  useEffect(() => {
    if (!pendingSection || screen !== "submission") return;
    const target = document.getElementById(pendingSection);
    if (!target) {
      setPendingSection(null);
      return;
    }
    target.scrollIntoView();
    // The home page fills in sections (demos, the map) after it mounts, which
    // moves the target down. Keep it in view while the page settles, unless
    // the visitor scrolls first.
    const observer = new ResizeObserver(() => target.scrollIntoView());
    const stop = () => {
      observer.disconnect();
      setPendingSection(null);
    };
    observer.observe(document.body);
    const timer = window.setTimeout(stop, 1500);
    const options = { once: true, passive: true } as const;
    window.addEventListener("wheel", stop, options);
    window.addEventListener("touchmove", stop, options);
    window.addEventListener("keydown", stop, options);
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
      window.removeEventListener("wheel", stop);
      window.removeEventListener("touchmove", stop);
      window.removeEventListener("keydown", stop);
    };
  }, [pendingSection, screen]);

  function clearDemo() {
    setDemo(null);
    setDemoChat(null);
    setDemoArchitecture(null);
  }

  // Opens a finished demo review from its saved files (lib/demos.ts).
  const showDemo = useCallback(async (entry: DemoEntry, updateLocation = true) => {
    const navigation = ++demoNavigation.current;
    const loaded = await fetchDemo(entry);
    if (navigation !== demoNavigation.current) return;
    setReport(loaded.report);
    setReportSource("demo");
    setDemo(loaded.entry);
    setDemoChat(loaded.chat);
    setDemoArchitecture(loaded.architecture);
    setScreen("report");
    if (updateLocation) setDemoLocation(entry.id);
  }, []);

  // Opens one of this browser's reviews: a finished one shows its saved
  // report on the first poll; one still running resumes polling.
  const openReview = useCallback((reviewId: string, updateLocation = true) => {
    const active = loadActiveReview(getApiBaseUrl());
    // The polling deadline counts from when this review was submitted, if
    // this tab knows; reopening must not restart another review's clock.
    if (active?.reviewId !== reviewId) saveActiveReview(reviewId, getApiBaseUrl()!);
    setLiveReviewId(reviewId);
    setLiveCurrentStage(null);
    setLiveArchitecture(null);
    setProgressMode("live");
    setScreen("progress");
    if (updateLocation) setReviewLocation(reviewId);
  }, []);

  useEffect(() => {
    let disposed = false;
    let restore = 0;
    async function restoreDemo() {
      const attempt = ++restore;
      const id = demoIdFromUrl(window.location.href);
      let navigation = ++demoNavigation.current;
      if (!id) {
        // A review URL reopens that review; anything else lands home.
        const reviewId = reviewIdFromUrl(window.location.href);
        if (reviewId && window.location.hash) {
          // A shared link: keep its read key, then drop it from the address
          // bar and this history entry.
          acceptSharedAccess(reviewId, window.location.hash);
          const url = new URL(window.location.href);
          url.hash = "";
          window.history.replaceState(null, "", url);
        }
        if (reviewId && getApiBaseUrl()) {
          if (canOpenReview(reviewId)) openReview(reviewId, false);
          else {
            setFailureMessage(
              "This review can't be opened here. It opens in the browser that submitted it, or from a shared link, for 7 days.",
            );
            setScreen("failure");
          }
        } else {
          setRecent(recentReviews());
          setScreen("submission");
        }
        setSampleLoading(false);
        return;
      }
      setSampleLoading(true);
      try {
        const entries = await fetchDemoIndex();
        if (disposed || attempt !== restore || navigation !== demoNavigation.current) return;
        const entry = entries.find((candidate) => candidate.id === id);
        if (!entry) {
          setScreen("demo-missing");
          return;
        }
        navigation += 1; // showDemo owns the next navigation ticket.
        await showDemo(entry, false);
      } catch {
        if (disposed || attempt !== restore || navigation !== demoNavigation.current) return;
        setFailureMessage("That demo link could not be opened. Choose a demo from the home page.");
        setScreen("failure");
      } finally {
        if (!disposed && attempt === restore && navigation === demoNavigation.current)
          setSampleLoading(false);
      }
    }
    void restoreDemo();
    window.addEventListener("popstate", restoreDemo);
    return () => {
      disposed = true;
      demoNavigation.current += 1;
      window.removeEventListener("popstate", restoreDemo);
    };
  }, [showDemo, openReview]);

  async function openDemo(entry: DemoEntry) {
    setOpeningDemoId(entry.id);
    try {
      await showDemo(entry);
    } catch (error) {
      console.error("demo review could not be loaded", error);
      setFailureMessage(
        "That demo review could not be loaded right now. Please try again shortly.",
      );
      setScreen("failure");
    } finally {
      setOpeningDemoId(null);
    }
  }

  // "View sample review" opens the featured demo: a real, hand-checked
  // review rather than the hypothetical sample. Only if the demo files
  // can't load does it fall back to that sample: GET /demo in a build
  // pointed at the API, the bundled fixture otherwise.
  async function openSample() {
    setSampleLoading(true);
    try {
      const demos = await fetchDemoIndex();
      const featured = demos.find(({ id }) => id === FEATURED_DEMO_ID) ?? demos[0];
      if (featured) {
        await showDemo(featured);
        setSampleLoading(false);
        return;
      }
    } catch (error) {
      console.error("featured demo could not be loaded; falling back", error);
    }
    if (!apiConfigured) {
      setReport(fixtureReport);
      setReportSource("fixture");
      clearDemo();
      setScreen("report");
      setSampleLoading(false);
      return;
    }
    try {
      setReport(await fetchDemoReport());
      setReportSource("sample");
      clearDemo();
      setScreen("report");
    } catch (error) {
      console.error("sample review could not be loaded", error);
      setFailureMessage(
        "The sample review could not be loaded right now. Please try again shortly.",
      );
      setScreen("failure");
    } finally {
      setSampleLoading(false);
    }
  }

  function handlePreflightComplete(fields: PreflightField[]) {
    const traffic = fields.find((field) => field.id === "expected_traffic_scale")?.value;
    setReportSource("fixture");
    clearDemo();
    setReport({
      ...fixtureReport,
      terraform_repo_ref: submission.terraformRepoRef || fixtureReport.terraform_repo_ref,
      baseline_answers: fixtureReport.baseline_answers.map((answer) =>
        answer.field === "expected_traffic_scale" && traffic
          ? { ...answer, value: traffic }
          : answer,
      ),
    });
    setProgressIndex(0);
    setProgressMode("fixture");
    setScreen("progress");
  }

  function preview(nextScreen: AppScreen) {
    if (nextScreen === "progress") {
      setProgressMode("fixture");
      setProgressIndex(2);
    }
    if (nextScreen === "failure") {
      setFailureMessage(
        "The review stopped before finalization because the AgentCore reasoning runtime is not deployed. The incomplete result was not published as an evidence ledger.",
      );
    }
    setScreen(nextScreen);
  }

  const renderHeader = (reviewDock?: ReviewDockControls) => (
    <AppHeader
      apiConfigured={apiConfigured}
      screen={screen}
      theme={theme}
      onThemeChange={chooseTheme}
      onPreview={preview}
      onHome={goHome}
      onSection={goToSection}
      reviewDock={reviewDock}
    />
  );

  return (
    <div className="app-shell">
      {screen === "report" ? (
        <ReportWorkspace
          key={report.review_id}
          report={report}
          source={reportSource}
          demo={demo}
          demoChat={demoChat}
          architecture={demoArchitecture}
          renderHeader={renderHeader}
        />
      ) : (
        <>
          {renderHeader()}
          <main
            id="main-content"
            className={
              screen === "progress"
                ? "review-grid-surface review-loading-page"
                : screen === "failure"
                  ? "review-grid-surface review-error-page"
                  : undefined
            }
            data-redesign={screen === "preflight" ? undefined : ""}
          >
            {screen === "submission" && (
              <>
                <LandingIntro
                  example={featuredExample}
                  sampleLoading={sampleLoading}
                  onOpenSample={openSample}
                  demos={
                    <DemoCards variant="landing" openingId={openingDemoId} onOpen={openDemo} />
                  }
                />
                <div id="submit" className="landing-submit review-grid-surface">
                  <SubmissionStep
                    apiConfigured={apiConfigured}
                    initialValues={submission}
                    submitting={submitting}
                    notice={submitNotice}
                    onSubmit={handleSubmission}
                    demos={<DemoCards openingId={openingDemoId} onOpen={openDemo} />}
                    previousReviews={
                      apiConfigured && recent.length > 0 ? (
                        <RecentReviews
                          reviews={recent}
                          onOpen={(reviewId) => openReview(reviewId)}
                        />
                      ) : null
                    }
                  />
                </div>
                <LandingClosing />
              </>
            )}
            {screen === "preflight" && (
              <PreflightStep
                initialFields={preflightFields}
                onBack={() => setScreen("submission")}
                onContinue={handlePreflightComplete}
              />
            )}
            {screen === "progress" && (
              <LiveProgressStep
                preview={progressMode === "fixture"}
                started={progressMode === "fixture" || Boolean(liveReviewId)}
                currentStage={
                  progressMode === "fixture"
                    ? fixtureProgressStages[
                        Math.min(progressIndex, fixtureProgressStages.length - 1)
                      ].id
                    : liveCurrentStage
                }
                architecture={progressMode === "fixture" ? null : liveArchitecture}
                onCancel={goHome}
              />
            )}
            {screen === "demo-missing" && (
              <DemoNotFoundPanel onBack={() => goToSection("samples")} />
            )}
            {screen === "failure" && (
              <FailurePanel
                message={failureMessage}
                onRetry={() => {
                  const active = loadActiveReview(getApiBaseUrl());
                  if (active) {
                    setLiveReviewId(active.reviewId);
                    setProgressMode("live");
                    setScreen("progress");
                  } else goHome();
                }}
                onOpenSample={openSample}
                sampleLoading={sampleLoading}
              />
            )}
          </main>
        </>
      )}
      <footer className="site-footer">
        <div className="footer-brand">
          <BrandEmblem />
          <strong>ArchiBrief</strong>
          <span>Your AWS architecture, briefed</span>
        </div>
        <ul className="site-footer-row">
          {apiConfigured ? (
            <>
              <li>Static analysis only</li>
              <li>Never accesses your AWS account</li>
            </>
          ) : (
            <li>Fixture build · no live AWS access</li>
          )}
          <li>
            <a href="/privacy.html">Privacy</a>
          </li>
          <li>
            <a href="https://github.com/nandohtorres/archibrief">Source on GitHub</a>
          </li>
        </ul>
        <p className="site-footer-legal">
          Reviews are informational and provided as is, without warranty. They are not professional
          security, legal or compliance advice. Demo code belongs to its authors and is shown under
          the license listed with each demo.
        </p>
        <p className="site-footer-copy">
          © 2026 Fernando Torres · An independent project, not affiliated with or endorsed by Amazon
          Web Services. AWS and Terraform are trademarks of their respective owners.
        </p>
      </footer>
    </div>
  );
}
