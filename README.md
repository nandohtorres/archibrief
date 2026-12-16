# ArchiBrief

[![CI](https://github.com/nandohtorres/archibrief/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/nandohtorres/archibrief/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Context-aware architecture review with receipts.** Live at [archibrief.dev](https://archibrief.dev).

**Deterministic trap suite: 60/60 tests pass.** All 17 dangerous fixtures are flagged and all 6 safe look-alikes stay clean (no false positives), both with ArchiBrief's rules alone and with Trivy added; 2 prompt-injection fixtures neither suppress a real finding nor reach the parsed output. These are fixed fixtures, not a recall measurement on arbitrary Terraform ([evaluation](docs/evaluation.md#deterministic-traps)).

ArchiBrief combines static Terraform checks with a workload brief and retrieved AWS guidance. A public bucket means something different for public records than for cardholder data; availability advice needs a traffic profile and a target. The report puts the observed configuration, risk, recommendation, alternatives, and confidence alongside its evidence so a reviewer can challenge the result.

## Status

**Accuracy checkpoint (2026-12-10):** R2 re-ran the R1 cases on the current build. Development Critical/High recall rose from 28/31 to 29/31 (baseline 31/31) and false claims fell from 3.2 to 2.6 per review, with no unsafe fixes. Held-out Critical/High reached 12/12 (R1 8/12), but those extra catches came from deterministic rules added after the earlier misses, so a fresh held-out set is still needed. The main remaining loss is correct findings moved to Unable to verify over quote mismatches. See [current status](docs/current-status.md).

**Redesigned (2026-12-09):** the site and the review page now lead with the findings (PRs #88 and #89, [ADR-0064](docs/adr/0064-review-page-and-site-redesign.md)). Each finding's card shows where it sits on the architecture map, and a "Read as" switch changes between the Engineer and Stakeholder views. Frontend only; the review engine is unchanged.

**Traceable (2026-12-15):** every pipeline step writes a structured start and finish log line with the review ID, outcome and duration, and never any customer content, kept for 30 days. One saved query traces a review end to end; another finds a step that started and never finished ([ADR-0068](docs/adr/0068-structured-step-logging.md), [observability](docs/observability.md)).

**Live and open to the public.** Anyone can submit Terraform for a review, within a few free reviews a day (each one calls a paid model), and there are three finished demo reviews to open first. The demos cover real public Terraform: a security firm's breach lab, a Medicare data platform, and FEC databases. They load from saved files, so opening one starts no model run. Each finding was checked by hand against the code, and the ones the model got wrong carry a visible reviewer note ([docs/demos.md](docs/demos.md)).

**Reviews are shareable.** Each review has its own URL. The last five reviews from a browser are listed under "Previous Reviews" until they expire after seven days, and "Share link" makes a read-only link whose key stays in the URL fragment, so it never reaches the server logs. While a review runs, the progress screen shows the architecture diagram as soon as the rules have mapped it, before the model finishes.

**Report chat is live.** Questions about one finished review get cited answers checked server-side against that review ([docs/chat.md](docs/chat.md), [ADR-0050](docs/adr/0050-grounded-chat-build.md)). It runs on Claude Sonnet 4.6 behind Guardrails, a five-question limit per review and a daily estimated-cost allowance. On the demos, the suggested questions' answers were generated once and are served free.

**How public use is bounded:** a Cloudflare Turnstile check before each upload, AWS WAF in front of the API, and spending limits reserved in DynamoDB before every paid call: a monthly ceiling, plus daily limits globally, per visitor and per review. At 90% of the monthly AWS budget a kill switch turns itself on ([public access design](docs/public-access-implementation.md)). Not yet done: the paid chat evaluation.

**Tested like an adversary.** Besides the unit and trap suites, three larger Terraform submissions with planted issues, decoys and lying briefs were run through the live site and scored by hand. They found a model blind to nested configuration, a timeout on large reviews, a polite brief that steered the review, and a summary cap that cut resources alphabetically; each prompted a recorded fix, though coverage gaps and some brief influence remain. After the fixes, all three complete the AI step in 76–94 s; the 119-resource test (run before the 50-declaration limit existed) still misses its EU data-residency breach and four critical issues in resource types the model can't see yet ([live hard tests](docs/evaluation.md#live-hard-tests), [case study](docs/case-study.md#testing-it-like-an-adversary), [timeout incident write-up](docs/incidents/2026-10-29-review-timeouts.md)).

**Every checked claim stays visible.** Server-side checks sort the model's claims into three groups: the main findings, **Disproved** (with the fact or passage that contradicts it) and **Unable to verify** (with the reason). Nothing is deleted, and a fix that fails a safety check is withheld. Before any paid step, the review's size and estimated cost are checked: a submission with more than 50 resource declarations is refused before any model call, and if token counting is unavailable the review falls back to a labeled rules-only report. A second model pass that checks each finding on its own (the verifier) is built but switched off. In its live trials on 2026-11-16 it first did not run at all (a schema error), then, after a fix, 3 of 4 verdicts failed validation, so it stays off until that is fixed ([current status](docs/current-status.md)). How the project got here: [project history](docs/project-history.md).

**What's next.** Work in progress, the accuracy plan and ideas for later are in the [roadmap](docs/roadmap.md), updated with every release.

## Who built it

Designed and built by Fernando Torres. I defined the architecture, threat model, spend controls and the adversarial test plan (including the planted-issue hard tests), and directed and reviewed the implementation, using AI coding assistants (Claude Code, Codex) to write and review much of the code. I review and apply backend infrastructure plans myself; frontend releases deploy automatically after green CI through a scoped OIDC role.

## How it works

1. Upload a bounded Terraform archive and describe the workload. Ingestion validates the archive and parses HCL statically; it does not run Terraform, providers, or provisioners.
2. Trivy supplies selected trusted checks, augmented by ArchiBrief's deterministic rules. If scanning is unavailable, rules still run and scanner status is recorded.
3. The form asks the one question a review can't infer (regulatory or data-residency requirements) up front, so a review never stops to ask. Preflight records explicit, labeled defaults for traffic and availability. Step Functions owns the review lifecycle.
4. A LangGraph subworkflow on Bedrock AgentCore retrieves AWS guidance (the brief plus topic searches picked from the declared resource types) and reasons over the brief, rule findings, and a sanitized resource summary: allowlisted settings, fixed-vocabulary facts from nested configuration, and environment and data-classification labels from tags. The reasoning model does not receive raw Terraform, and the prompt tells the model the brief can add context but not narrow the review or lower a severity (adversarial runs still showed some influence).
5. Server-side validation checks typed findings and citation provenance before audit/finalization. A model finding's quote must match a retrieved chunk. Deterministic findings use configuration evidence rather than model citations. If the model step fails, the report still ships with the deterministic findings and says the AI analysis didn't finish.

The review page leads with the findings, each with a map of the resources it is attached to, then the claims that failed a check, the architecture overview, chat and the declared workload. Progress shows the real seven pipeline stages ("Step N of 7") and an early architecture diagram. The frontend also offers a stakeholder view of the same evidence, per-finding “go deeper,” report chat, and an HTML report download that includes the conversation. See [architecture](docs/architecture.md), [threat model](docs/threat-model.md), [evaluation](docs/evaluation.md), and [Trivy comparison](docs/comparison.md).

The [engineering case study](docs/case-study.md) explains the tradeoffs, a reporting failure found during review, and what adversarial testing broke. The [decision records](docs/adr/README.md) give the reasoning behind each architectural choice.

## What the receipts establish, and their limits

- A matching citation proves that a passage exists in retrieved material; it does **not** prove the passage supports the conclusion. The saved breach report includes a weak attack-chain citation and an incorrect data-transfer cost claim; [the demo audit](docs/demos.md) records both.
- This is static review of the submitted slice, not inspection of deployed AWS resources, a complete dependency graph, a compliance certification, or a penetration test. Remote modules are neutralized before scanning.
- Counts, expressions, missing modules, and omitted settings limit what the model can observe. The demo audits found three such gaps (resource counts, backup plans, snapshot settings); each was fixed in the resource summary, and the FEC demo was re-run after the count fix. The hard tests found more: about 30 resource types (EKS, Cognito, API Gateway v2, EventBridge, MSK, Redshift, Route 53 and others) still reach the model with no settings, inputs a local module receives from other resources reach it only as unknown values, and the summary holds 120 resources ([coverage](docs/terraform-coverage.md)).
- Trap tests cover their fixtures. Mocked tests do not measure live model quality, production IAM correctness, or deployed accessibility.
- “Go deeper” runs as a background job, and reloading the page recovers its status. A job that fails or times out is not retried automatically, so one request is never charged twice.
- Reviews are reachable for seven days, but deletion is asynchronous and backups last longer; there is no seven-day physical-deletion guarantee ([privacy](https://archibrief.dev/privacy.html)).

## Stack

| Layer          | Implementation                                              |
| -------------- | ----------------------------------------------------------- |
| UI             | Next.js, React, TypeScript; static export to S3/CloudFront  |
| Orchestration  | API Gateway REST API with AWS WAF, Lambda, Step Functions   |
| Static review  | Python, python-hcl2, Trivy, custom deterministic rules      |
| Reasoning      | LangGraph on Bedrock AgentCore; Bedrock Claude, Guardrails  |
| Retrieval      | Titan V2 embeddings, S3 Vectors, lexical companion index    |
| Storage        | S3, DynamoDB                                                |
| Infrastructure | Terraform modules in `infra/`                               |
| Verification   | pytest/moto, Vitest, Playwright; `.github/workflows/ci.yml` |

## Local development

Use Python 3.12+ in an active virtual environment and Node 22.12+ or 24. Runtime dependency declarations are in `backend/pyproject.toml`; install the locked development set used by CI. From the repository root:

```text
python -m pip install -r backend/dev-requirements.lock.txt
python -m pytest tests/backend -m "not coverage_gap" -q
cd frontend
npm ci
npm run dev
```

Without `NEXT_PUBLIC_API_BASE_URL`, the UI uses the local fixture path. Leave the frontend env file absent for that mode; `frontend/.env.example` documents deployed API settings. Playwright builds separate fixture, closed-submission and public-preview mocked-API static sites; its API tests do not require AWS credentials. `coverage_gap` cases remain available separately and include documented intentional failures; excluding them is not evidence of passing that coverage. See [evaluation](docs/evaluation.md) for scope and reproducible commands. Live retrieval/model runners make paid service calls and are separate from these tests.

Enable the versioned pre-commit hook once per clone with
`git config core.hooksPath .githooks`. It blocks a commit when gitleaks finds a
secret in the staged changes (same `.gitleaks.toml` as CI; gitleaks is required:
`winget install Gitleaks.Gitleaks`), runs CI's Trivy scan when `infra/*.tf`
changes, and runs Ruff on staged Python files (skipped with a hint if Ruff isn't
installed). `python scripts/check_feature_map.py` checks
[docs/feature-map.md](docs/feature-map.md), as CI does.

Direct demo links: [breach pattern](https://archibrief.dev/?demo=breach-pattern), [Medicare platform](https://archibrief.dev/?demo=medicare-platform), [FEC databases](https://archibrief.dev/?demo=fec-database).

## Frontend deployment

Frontend CD is defined in `.github/workflows/deploy-frontend.yml`: after successful
master CI it publishes that exact revision through the existing deployment
script, then verifies the live build and read-only API health. A daily smoke
workflow needs no AWS credentials or paid review calls. Owner setup (Terraform,
OIDC, production environment and repository variables), rollback and the manual
SSO fallback are in [frontend deployment](docs/frontend-deployment.md).
The deploy role can only write the site bucket and invalidate its CloudFront
distribution, and only a `production`-environment run from `master` can assume it.

## Operations

The review runtime logs sizes and counts, never review content: the model
input by section, tokens, time, findings kept and rejections by kind.
`scripts/analyze_review_logs.py` reads those CloudWatch logs and reports each
review's outcome, model time, tokens, estimated cost and anything needing
attention (a timed-out call, an answer near its token limit, a runtime crash):

```text
python scripts/analyze_review_logs.py --profile archibrief-deploy --hours 72
```

It replaced reading the logs by hand while diagnosing review timeouts, and
names a broken deploy (such as a module missing from the runtime package) in
one line.

## Screenshots

Live at **[archibrief.dev](https://archibrief.dev)**: open any of the three demo reviews without an account.

These screenshots and the GIF are from 2026-11-16 and predate the December 2026 redesign (PRs #88 and #89). The live layout differs: findings come first, and the reader switch sits above the findings list.

![Opening a demo review: landing, demo cards, report, architecture diagram, reviewer note, Stakeholder Brief and chat](docs/screenshots/demo.gif)

|                                                                                                                                                                     |                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| ![Landing page](docs/screenshots/01-landing.png)                                                                                                                    | ![Three demo reviews of real public code](docs/screenshots/02-demo-cards.png)                                              |
| **Landing (before the redesign).** The live homepage now reads: "See your AWS architecture the way an attacker would, then fix it with evidence."                   | **Real demos.** Three reviews of real public Terraform, checked by hand.                                                   |
| ![Architecture diagram drawn from the code](docs/screenshots/03-diagram.png)                                                                                        | ![A finding with a reviewer note](docs/screenshots/04-reviewer-note.png)                                                   |
| **Diagram.** Drawn from the code without a model; each finding sits on the resource it names.                                                                       | **Evidence.** Each finding shows its evidence, confidence and source; the hand check's note marks one the model got wrong. |
| ![Stakeholder Brief with a reviewer correction](docs/screenshots/05-stakeholder.png)                                                                                | ![Report chat with cited answers](docs/screenshots/06-chat.png)                                                            |
| **Stakeholder Brief.** The same findings in plain language: Risk, Work proposed, Helps prevent and Still exposed, with commitment tiers instead of price estimates. | **Chat.** Answers cite this review's findings or AWS guidance. Runs on Claude Sonnet 4.6 on Amazon Bedrock.                |
| ![Phone layout, dark theme](docs/screenshots/07-phone.png)                                                                                                          |                                                                                                                            |
| **Phone, dark theme.**                                                                                                                                              |                                                                                                                            |

## Repository map

New here? Start with the [system walkthrough](docs/system-walkthrough.md) (one
review end to end, with diagrams), then [design trade-offs](docs/design-tradeoffs.md)
and ArchiBrief's own [Well-Architected self-review](docs/well-architected-self-review.md).

[Static coverage and limits](docs/terraform-coverage.md) describe supported
configuration observations and unknowns. The [release handoff](docs/release-readiness.md)
records validation and the remaining model-quality and live-integration gates.

`backend/lambdas/` contains pipeline and API handlers; `backend/agent/` contains reasoning and its evaluation harnesses; `backend/chat/` contains the built chat path; `backend/corpus/` builds and evaluates retrieval. `frontend/` is the static web app, `tests/` holds unit tests, and `docs/adr/` records decisions.

## License

[MIT](LICENSE). Demo archives carry their upstream license/provenance; see [docs/demos.md](docs/demos.md).
