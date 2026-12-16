# ArchiBrief: feature map

Last verified: 2026-12-15 against 2ccdd11 (PR #111, live) by Claude

Read this first. Open linked docs only when the task needs them.

Status key: **live** (on archibrief.dev) · **off** (built, switched off) ·
**building** (unmerged branch or worktree) · **planned** · **dropped**.
Status gives the PR that shipped the feature, opened it to the public (#27) or
last changed its status; "#1" means it predates or arrived with the first
merged PR. Paths are on `master`.
`scripts/check_feature_map.py` checks that every backticked Code/Proof path exists.

## Review pipeline

| Feature | Status | Code | Proof | Public description | Notes |
| --- | --- | --- | --- | --- | --- |
| Terraform archive upload | live #1 | `backend/lambdas/create_upload/handler.py`, `backend/shared/uploads.py` | `tests/backend/lambdas/create_upload/test_handler.py`, `docs/adr/0045-archive-path-direct-upload.md` | Upload a Terraform archive straight to S3 through a short-lived, size-limited link. | GitHub fetch deferred (ADR-0045). |
| Safe static ingestion | live #1 | `backend/lambdas/ingest/handler.py`, `backend/shared/archive.py` | `tests/backend/lambdas/ingest/test_handler.py`, `docs/adr/0027-untrusted-terraform-ingestion-contract.md` | Parses Terraform statically; never runs Terraform, providers or provisioners. | Remote modules neutralized. |
| Trivy scan | live #1 | `backend/lambdas/scan/handler.py` | `tests/backend/lambdas/scan/test_handler.py`, `docs/adr/0048-trivy-scanner-in-the-review-pipeline.md` | Runs the open-source Trivy scanner in its own isolated function. | Pinned, checksum-verified layer; rules still run if Trivy fails. Since #94 output is capped at 200 results and 256 KiB, most severe first, and the report states how many were left out. |
| Deterministic rule engine | live #69 | `backend/lambdas/rule_engine/handler.py` | `tests/backend/lambdas/rule_engine/test_handler.py`, `tests/backend/traps/test_rule_engine_traps.py` | Custom rules flag explicit high-risk settings without any AI. | `rule_engine@2026-11-16a`. |
| Five explicit-risk rules | live #69 | `backend/lambdas/rule_engine/handler.py` | `tests/backend/lambdas/rule_engine/test_narrow_accuracy_rules.py` | Flags unauthenticated API routes, public SQS/SNS publishing, AdministratorAccess, CloudFront allow-all and literal DB passwords. | Not yet re-measured against answer keys. |
| Resource summary for the model | live #1 | `backend/lambdas/rule_engine/resource_summary.py`, `backend/lambdas/rule_engine/resource_details.py` | `tests/backend/lambdas/rule_engine/test_resource_summary.py`, `docs/adr/0056-resource-summary-details-declared-context-and-risk-ordered-cap.md` | The model sees a sanitized summary of settings, never raw Terraform. | 120-resource cap; about 30 resource types reach the model with no settings (`docs/terraform-coverage.md`). |
| Regulatory question up front | live #39 | `backend/agent/nodes/preflight.py`, `frontend/components/submission-step.tsx` | `tests/backend/agent/nodes/test_preflight.py`, `docs/adr/0054-regulatory-question-up-front-no-review-pause.md` | Asks the one question it can't infer before the review starts, so a review never pauses. | Other gaps get labeled defaults. |
| AWS guidance retrieval | live #1 | `backend/agent/nodes/retrieve.py`, `backend/corpus/ingest.py` | `tests/backend/agent/nodes/test_retrieve.py`, `docs/adr/0057-retrieval-topic-searches-and-citation-rules.md` | Retrieves AWS Well-Architected guidance relevant to the declared resources. | Titan V2 embeddings, S3 Vectors plus lexical index. |
| AI reasoning (Bedrock) | live #1 | `backend/agent/nodes/reason.py`, `backend/agent/graph.py` | `tests/backend/agent/nodes/test_reason.py`, `docs/adr/0059-non-streaming-reasoning-and-bounded-model-input.md` | Claude Sonnet on Amazon Bedrock reasons over the brief, rule findings and cited guidance. | One non-streaming call, 400 s, at most 12 model findings. |
| Rules-only fallback | live #52 | `backend/lambdas/finalize/handler.py` | `tests/backend/lambdas/finalize/test_handler.py`, `docs/adr/0058-streamed-reasoning-findings-cap-and-rules-only-fallback.md` | If the AI step fails, the report still ships with the rule findings and says so. | Labeled `model_unavailable`. Since #95 a blocked or unavailable prompt screen also gives a labeled rules-only report. |
| Prompt-attack screening of the Terraform | live #95 | `backend/shared/review_screen.py`, `backend/shared/screening_budget.py`, `backend/lambdas/review_worker/handler.py` | `tests/backend/lambdas/review_worker/test_handler.py`, `tests/backend/shared/test_p2_request_budget.py` | The Terraform summary and brief are screened for prompt attacks before the model reads them. | Bedrock Guardrails, 8,000-character chunks, cost counted against the review budget. False-positive rate on real Terraform not measured. |
| Validation and citation checks | live #1 | `backend/lambdas/validate/handler.py`, `backend/shared/citations.py` | `tests/backend/lambdas/validate/test_handler.py` | Every model citation must match a passage that was actually retrieved. | A matching quote doesn't prove the passage supports the claim. |
| Go deeper on a finding | live #34 | `backend/lambdas/deeper_review/worker.py`, `frontend/components/deeper-panel.tsx` | `tests/backend/lambdas/deeper_review/test_handler.py` | Ask for a deeper background analysis of one finding. | Not retried on failure, so never charged twice. |

## Accuracy and verification

| Feature | Status | Code | Proof | Public description | Notes |
| --- | --- | --- | --- | --- | --- |
| First accuracy repairs | live #68 | `backend/lambdas/rule_engine/resource_relationships.py`, `backend/shared/recommendation_checks.py` | `tests/backend/lambdas/rule_engine/test_accuracy_relationships.py`, `tests/backend/agent/test_accuracy_repairs.py` | Checks drop known-unsafe fix advice before it reaches the report. | R1: fewer false claims, lower recall (`docs/current-status.md`). |
| Every checked claim stays visible | live #72 | `backend/shared/unverified.py`, `frontend/components/unable-to-verify.tsx` | `tests/backend/shared/test_unverified.py`, `tests/backend/shared/test_finding_conservation.py`, `docs/unverified-findings.md` | Claims that fail a check move to Disproved or Unable to verify with the reason; nothing is silently deleted. | At most 24 records per report. Since #96 the section is outlined and shows "No claims failed a check in this review" when empty. |
| Independent verifier (second model pass) | off #74 | `backend/agent/nodes/verify_findings.py`, `backend/shared/finding_verification.py` | `tests/backend/agent/test_verify_findings.py`, `docs/adr/0063-bounded-finding-verification.md` | don't claim | 3 of 4 verdicts failed validation in the live trial; `verify_findings = false` in `infra/environments/dev/main.tf`. |
| Keep proven detections when the fix is withheld | live #99 | `backend/shared/recommendation_checks.py`, `backend/agent/nodes/reason.py` | `tests/backend/agent/test_accuracy_repairs.py` | When an explicit Terraform setting backs a finding but its proposed fix fails the safety check, the finding stays in the main list and only the fix is withheld. | Covers Object Lock, EBS shrink and Lambda URL auth only. Did not trigger in any R2 run (`docs/current-status.md`). |
| Small-workload pilot scope | live #63 | `backend/shared/review_scope.py`, `backend/shared/scope_admission.py` | `tests/backend/shared/test_review_scope.py`, `docs/adr/0061-small-workload-accuracy-pilot.md` | Unreadable modules give a labeled partial review; non-AWS resources are counted as not analyzed. | ADR-0061 still marked Proposed. |

## Stakeholder Brief

| Feature | Status | Code | Proof | Public description | Notes |
| --- | --- | --- | --- | --- | --- |
| Stakeholder Brief cards | live #67 | `backend/shared/stakeholder/brief.py`, `frontend/components/stakeholder-brief.tsx` | `tests/backend/shared/stakeholder/test_brief.py`, `tests/frontend/stakeholder-brief.test.ts`, `docs/adr/0062-stakeholder-brief.md` | Plain-language view: Risk, Work proposed, Helps prevent, Still exposed. | Commitment tiers, not prices. Since #101/#102 it uses the shared list-and-detail findings layout (see Frontend). |
| No dollar figures in public text | live #67 | `backend/shared/money_policy.py` | `tests/backend/shared/test_money_policy.py` | Generated text has price claims filtered from the brief, chat and downloads. | Raw saved data keeps them. |
| Hotel comparisons and pictures | live #111 | `frontend/lib/stakeholder-brief.ts`, `frontend/lib/brief-scenes.ts` | `tests/frontend/stakeholder-brief.test.ts`, `frontend/e2e/stakeholder-brief.spec.ts`, `docs/adr/0064-review-page-and-site-redesign.md` | Each concern is explained "In hotel terms" with a small picture; broad IAM access is a housekeeper's master key instead of a key card for their rooms. | 27 of 28 comparisons rewritten; 12 concerns have none on purpose. Looked up at display time, so saved reports show it too. A unit test fails if farm words return. Owner waived the reader test (ADR-0064). |
| Skeleton-key and farm wording | dropped #111 | `frontend/lib/stakeholder-brief.ts` | `docs/adr/0062-stakeholder-brief.md` | don't claim | #75's skeleton-key analogy and the farm comparisons were replaced by hotel comparisons. `backend/shared/stakeholder/catalog.py` still holds older analogies that are not shown. |
| Dollar cost estimates in the brief | dropped #67 | `backend/shared/stakeholder/pricing.py` | `docs/adr/0051-stakeholder-costs.md` | don't claim | ADR-0062 replaced prices with tiers. |

## Chat

| Feature | Status | Code | Proof | Public description | Notes |
| --- | --- | --- | --- | --- | --- |
| Grounded report chat | live #27 | `backend/lambdas/ask_question/handler.py`, `backend/chat/answer.py` | `tests/backend/lambdas/ask_question/test_handler.py`, `tests/backend/chat/test_verify.py`, `docs/adr/0050-grounded-chat-build.md` | Ask questions about one finished review and get answers that cite that review or AWS guidance. | Sonnet 4.6, Guardrails, 5 questions per review, daily cost cap. Since #95 it reserves retrieval, grounding and screening costs up front, screens the cached review context, and refuses (503) if the context guardrail isn't configured. Since #98 the chat names the model. |
| Suggested questions | live #27 | `backend/lambdas/list_questions/handler.py`, `backend/chat/suggested.py` | `tests/backend/lambdas/list_questions/test_handler.py` | Suggested starter questions; on demos their answers are pre-generated and free. | Two shown since #98 (`frontend/components/report-questions.tsx`). |
| Paid chat evaluation | planned | `backend/chat/chat_eval.py` | `tests/backend/chat/test_chat_eval_wiring.py` | don't claim | Only a capped partial run (2026-12-09, about $0.22): 9 of 10 trap cases passed, 1 of 8 benign questions wrongly refused, seven trap classes not run (`docs/current-status.md`). |

## Cost and abuse controls

| Feature | Status | Code | Proof | Public description | Notes |
| --- | --- | --- | --- | --- | --- |
| Turnstile and WAF | live #27 | `backend/shared/public_access.py`, `infra/modules/api-gateway/public-edge.tf` | `tests/backend/shared/test_public_access.py`, `docs/public-access-implementation.md` | A Cloudflare Turnstile check and AWS WAF guard the public API. | |
| Spend reservations and monthly ceiling | live #33 | `backend/shared/admission.py` | `tests/backend/shared/test_admission.py`, `docs/adr/0052-monthly-spend-ceiling-and-automatic-kill-switch.md` | Every paid call reserves budget first: monthly, daily, per visitor and per review. | $75/month ceiling. Since #95 fail-closed: a call that would reach or pass any cap is refused, across UTC midnight too. #97 raised the review reserve to $0.45, so about 17 reviews/day and 4 per visitor; the Terraform comment still says $0.40, 20 and 5. |
| Automatic kill switch | live #33 | `backend/shared/kill_switch.py`, `backend/lambdas/spend_stop/handler.py` | `tests/backend/shared/test_kill_switch.py`, `tests/backend/lambdas/spend_stop/test_handler.py` | At 90% of the monthly AWS budget, paid features turn themselves off. | $100 AWS budget. |
| Review-size and cost admission | live #71 | `backend/shared/review_limits.py`, `backend/shared/model_request_budget.py` | `tests/backend/shared/test_review_limits.py`, `tests/backend/shared/test_model_request_budget.py`, `docs/p2-request-budget.md` | Submissions over 50 resource declarations are refused before any model call. | Envelope prices first call at 12,288 output tokens (see gaps). Since #94 the limits (50 resources, 20 MB, 4,000-character brief) are shown before upload and checked in the browser (`frontend/lib/submission-limits.ts`). |
| Safer submission retries | live #94 | `frontend/lib/api.ts`, `backend/shared/admission.py`, `backend/shared/uploads.py` | `frontend/e2e/public-admission.spec.ts`, `tests/frontend/api-errors.test.ts`, `tests/backend/lambdas/create_upload/test_handler.py` | A refused or expired submit gets a fresh upload; several tabs submitting at once retry short conflicts instead of failing; errors read as plain sentences. | #100 added the concurrent-tab recovery. Real limits still apply. |
| Seven-day retention | live #20 | `backend/shared/retention.py`, `infra/modules/s3/retention.tf` | `tests/backend/shared/test_retention.py` | Reviews stop being reachable after seven days. | Deletion is asynchronous; backups last longer. |

## Frontend

| Feature | Status | Code | Proof | Public description | Notes |
| --- | --- | --- | --- | --- | --- |
| Landing page and demo reviews | live #1 | `frontend/components/landing-intro.tsx`, `frontend/components/demo-cards.tsx` | `tests/frontend/demos.test.ts`, `frontend/e2e/demo-reviews.spec.ts`, `frontend/e2e/landing.spec.ts`, `docs/demos.md` | Three hand-checked demo reviews of real public Terraform, free to open. | Served from saved files; no model run. Homepage rebuilt in #88 and #96: one submit card with a demo picker, a "One finding, two readers" example, the pipeline steps explained. |
| Findings-first redesign | live #88 | `frontend/components/report-workspace.tsx`, `frontend/lib/review-selection.ts`, `frontend/app/globals.css` | `tests/frontend/review-selection.test.ts`, `frontend/e2e/redesign-keep-list.spec.ts`, `frontend/e2e/redesign-release-gates.spec.ts`, `docs/adr/0064-review-page-and-site-redesign.md` | The site and review page lead with the findings; the most serious finding opens first. | Frontend only. Keep-list and release-gate tests guard what the old page had; JSON download byte-identical to before. Rounds #89, #96, #98 refined it. |
| Simple/Detailed toggle and "What we found" block | dropped #89 | `frontend/components/report-workspace.tsx` | `docs/current-status.md` | don't claim | Removed in round 2; engineer cards always show full detail. |
| Review URLs and recent reviews | live #35 | `frontend/components/recent-reviews.tsx`, `frontend/lib/report-location.ts` | `docs/adr/0053-review-urls-and-read-only-share-links.md` | Each review has its own URL; the last five from a browser are listed. | Seven-day lifetime. |
| Read-only share links | live #36 | `frontend/lib/review-access.ts` | `tests/frontend/review-access.test.ts` | Share a read-only link whose key stays in the URL fragment. | |
| Live progress with early diagram | live #37 | `frontend/components/live-progress-step.tsx`, `frontend/lib/progress.ts` | `frontend/e2e/live-critical-path.spec.ts`, `tests/frontend/progress.test.ts` | Progress screen shows the architecture diagram before the model finishes. | Since #88 it shows the real seven stages as "Step N of 7". |
| Architecture diagram | live #1 | `backend/lambdas/rule_engine/architecture.py`, `frontend/components/architecture-view.tsx` | `tests/backend/lambdas/rule_engine/test_architecture.py`, `tests/frontend/architecture.test.ts` | Diagram drawn from the code without a model; findings sit on their resources. | Since #88 each finding also gets a focused map of its resources with "Show all N resources" (`frontend/lib/architecture.ts`, `tests/frontend/architecture-focus.test.ts`, `frontend/e2e/redesign-focused-map.spec.ts`). |
| Report workspace and findings | live #29 | `frontend/components/report-workspace.tsx`, `frontend/components/finding-detail.tsx` | `tests/frontend/report-review.test.ts`, `frontend/e2e/report-assessments.spec.ts` | Each finding shows evidence, confidence, source and recommendation. | |
| One findings layout for both readers | live #102 | `frontend/components/report-workspace.tsx`, `frontend/components/stakeholder-brief.tsx` | `frontend/e2e/stakeholder-brief.spec.ts`, `frontend/e2e/redesign-keep-list.spec.ts`, `docs/adr/0065-one-findings-layout-for-both-readers.md` | On wide screens both readers show a scrolling list beside the open finding; on phones one finding at a time with a way back to the list. | #101 did Stakeholder, #102 Engineer. Engineer filters are one row of counted pills. The finding's small map links to the full architecture map. Print unchanged. |
| Results-first review page | live #109 | `frontend/components/report-workspace.tsx` | `frontend/e2e/ui-round3.spec.ts`, `frontend/e2e/redesign-release-gates.spec.ts`, `docs/adr/0067-results-first-review-page.md` | A verdict box with counts and a severity bar comes first; "Read this review as" sits above the findings. | Red outline when critical or high findings exist, otherwise "Nothing serious found", never "safe". #108 moved the reader switch. Phones open on the findings list. |
| HTML report, PDF and JSON buttons | live #109 | `frontend/components/report-workspace.tsx` | `frontend/e2e/redesign-release-gates.spec.ts` | Download the report as HTML, save it as PDF through print, or export JSON. | In the report title card since #104; separate buttons since #109. ADR-0069 (v17, planned) brings back one menu. |
| Download menu (HTML/JSON) | dropped #109 | `frontend/components/download-menu.tsx` | `docs/adr/0067-results-first-review-page.md` | don't claim | Replaced by separate buttons; the component file is still on master but nothing imports it. |
| Uncluttered header and New review button | live #107 | `frontend/components/app-header.tsx`, `frontend/app/globals.css` | `frontend/e2e/mobile-and-contrast.spec.ts`, `docs/adr/0066-uncluttered-header-and-tonal-new-review-button.md` | The top bar keeps only New review, the theme toggle and Back to top. | #104 to #107: Download moved to the title card, tonal New review button, plus-only on phone review pages, hero moved onto the grid. |
| Accessibility, phone and dark theme | live #1 | `frontend/app/globals.css`, `frontend/lighthouserc.json` | `frontend/e2e/launch-accessibility.spec.ts`, `frontend/e2e/mobile-and-contrast.spec.ts` | Works on phones, with keyboard navigation and a dark theme. | |
| Report copy and reading order | building | none | none | don't claim | Local branch ux-copy-preview, 2 commits, unmerged, untouched since 2026-11-22. It predates #88, which already opens the priority finding first; likely superseded. |
| Real progress checklist | building | none | none | don't claim | Uncommitted edits in worktree on feat/real-progress-checklist, based on 2e2379d. #88 shipped "Step N of 7" progress; likely superseded. |
| v17 site design | planned | none | none | don't claim | ADR-0069 accepted (2026-12-15), lands in the repo with v17 PR A: one nav bar and footer everywhere, compact verdict, Share, one Download menu again, no clipping from 320 to 1440px. This map is its keep-list. |

## Infra and delivery

| Feature | Status | Code | Proof | Public description | Notes |
| --- | --- | --- | --- | --- | --- |
| Terraform infrastructure | live #1 | `infra/environments/dev/main.tf`, `infra/modules/` | `docs/architecture.md` | All AWS infrastructure is defined in Terraform modules. | Owner reviews and applies every plan. |
| CI quality gates | live #21 | `.github/workflows/ci.yml` | `docs/evaluation.md` | Every change runs unit, browser, lint, Terraform and secret-scan checks. | Five jobs: backend, frontend, e2e, infra, secrets-scan. Read-only token since #94. The backend job also runs `scripts/check_feature_map.py`. |
| Frontend continuous deployment | live #45 | `.github/workflows/deploy-frontend.yml`, `scripts/deploy_frontend.sh` | `docs/adr/0055-frontend-continuous-deployment-with-scoped-oidc.md`, `docs/frontend-cd-verification.md` | The frontend deploys itself after green CI through a narrowly scoped role. | Backend is never deployed by CI. |
| Daily live smoke | live #45 | `.github/workflows/smoke.yml`, `scripts/smoke_live.mjs` | `tests/tooling/smoke-live.test.mjs` | A daily read-only check watches the live site. | No paid calls. |
| Public build stamp | live #29 | `scripts/write_frontend_build_info.mjs` | `docs/frontend-deployment.md` | The site publishes which commit it runs at /build-info.json. | `backend_revision_verified: false`. |
| Structured step logging | live #112 | `backend/shared/obs.py`, `backend/shared/http.py`, `infra/modules/observability/main.tf` | `tests/backend/shared/test_obs.py`, `tests/backend/lambdas/review_worker/test_step_logging.py`, `tests/backend/test_log_retention.py`, `docs/adr/0068-structured-step-logging.md`, `docs/observability.md` | Every pipeline step logs its start and end with the review ID and no customer content, kept for 30 days. | Applied 2026-12-15: 17 Lambdas updated, 4 log groups raised from 7 to 30 days. The AgentCore runtime's own logs are not yet covered (its cleanup needs a runtime rebuild). Saved queries and pipeline alarms are off by default; the read-only log reader role isn't created yet. |
| Local pre-commit hook | live #1 | `.githooks/pre-commit` | `.gitleaks.toml`, `.trivyignore` | don't claim | Opt-in per clone; gitleaks, Trivy for infra/, ruff for staged Python. |

## Evaluation

| Feature | Status | Code | Proof | Public description | Notes |
| --- | --- | --- | --- | --- | --- |
| Deterministic trap suite | live #1 | `backend/agent/trap_eval.py` | `tests/backend/traps/test_rule_engine_traps.py`, `docs/evaluation.md` | 60/60 trap tests pass: dangerous fixtures flagged, safe look-alikes clean. | Fixed fixtures, not recall on arbitrary Terraform. |
| Adversarial suite | live #20 | `tests/backend/adversarial/harness.py` | `tests/backend/adversarial/RESULTS.md`, `tests/backend/adversarial/FIX_REPORT.md` | Planted-issue tests found real gaps, each with a recorded fix. | Documented `coverage_gap` cases fail on purpose. |
| Small-workload accuracy runner | live #65 | `scripts/small_workload_eval.py`, `scripts/evaluation_scorecard.py` | `tests/backend/test_small_workload_eval.py`, `docs/evaluation-runbook.md` | Measured against hand-written answer keys, development and held-out kept separate. | Paid runs; owner only. R2 (2026-12-10) re-measured the live build with the verifier off; results in `docs/current-status.md`. |
| Retrieval evaluation | live #1 | `backend/corpus/eval.py`, `backend/corpus/eval_holdout.py` | `tests/backend/corpus/test_eval.py` | don't claim | Internal harness. |
| Owner replay and metrics tools | building | none | none | don't claim | Local branch feat/owner-evaluation-tools, 3 commits, unmerged. |

## Known gaps / not built

- Independent verifier is off; it turns on only after its verdicts pass validation and a paired evaluation shows no lost Critical/High catches (`docs/current-status.md`).
- Pre-run cost envelope prices the first call at 12,288 output tokens; with the verifier on it is capped at 8,192.
- R2 held-out caught 12/12 Critical/High, but every extra catch came from the #69 rules written after those misses; a fresh held-out set is needed (`docs/current-status.md`).
- Correct model findings can land in Unable to verify, mostly because the quote doesn't match the retrieved passage; 16 across the 8 R2 reviews. Not fixed.
- Chat is only partly measured (see Paid chat evaluation); chat alarms are off by default.
- Prompt-attack screening (#95) now sees resource JSON; its false-positive rate on real Terraform isn't measured.
- About 30 resource types reach the model with no settings; module inputs from other resources are unknown (`docs/terraform-coverage.md`).
- No GitHub-URL fetch (deferred, ADR-0045). No user accounts: Cognito sign-in (ADR-0010/0018/0043) and the admin key (ADR-0044) were dropped.
- The review-pause clarify step was dropped (#48/#49, ADR-0054). Streamed reasoning was dropped (ADR-0059).
- Backend revision isn't in the public build stamp (`backend_revision_verified: false`).

## Deeper docs

- `docs/current-status.md`: what is live, measured accuracy, open items.
- `docs/architecture.md`, `docs/system-walkthrough.md`: how a review flows.
- `docs/evaluation.md`, `docs/evaluation-runbook.md`: measurements and how to run them.
- `docs/release-readiness.md`: how a release ships.
- `docs/threat-model.md`, `docs/public-access-implementation.md`: security and abuse controls.
- `docs/adr/README.md`: every decision, with status.
