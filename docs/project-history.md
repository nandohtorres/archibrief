# How ArchiBrief evolved

The decision records say what was decided. This page puts them in order:
what the project set out to do, where the plan met reality, and what changed
as a result. Dates come from the ADRs and the commit history. Each turn links
to its full record.

## 1. Choosing the problem (late August to September 2)

The project started as "ArchGuard AI", an assistant that would generate AWS
architectures from a prompt. Research before any code found that AWS and
third-party tools already cover that closely. The product was reshaped
rather than just renamed: ArchiBrief **reviews an existing Terraform
design against a workload brief** instead of generating one
([ADR-0001](adr/0001-product-name-and-framing.md),
[ADR-0002](adr/0002-product-mode-review-not-generation.md)). A review with
evidence can be checked; a generated design can't.

**Why it matters:** the first decision was a product decision, made from
research rather than enthusiasm for the original idea.

## 2. Designing before building (September 2 to 11)

44 ADRs were written before the first commit: Terraform, serverless
compute, Bedrock, S3 Vectors, LangGraph on AgentCore, the prompt-injection
boundary, the threat-modeling method and a budget target. Several were
corrected within days by follow-up research, and the corrections were
recorded as new ADRs instead of quiet edits:

- Hugging Face plan corrected to Guardrails ([ADR-0033](adr/0033-hugging-face-path-corrected.md)).
- Aurora cost comparison corrected ([ADR-0034](adr/0034-aurora-cost-comparison-corrected.md)).
- The budget became a target with real measured cost reported, not a promise
  ([ADR-0040](adr/0040-budget-as-target-real-cost-reporting.md)).

**Why it matters:** decisions are immutable and superseded in the open, so
the record shows how the thinking changed, not only where it ended.

## 3. Cutting accounts (September 11)

The plan called for Cognito accounts with passwords and emailed codes
([ADR-0018](adr/0018-auth-provider-cognito.md),
[ADR-0043](adr/0043-auth-method-simplified-password-plus-email-code.md)).
Nobody signs up to try a portfolio tool, and accounts add passwords to
protect. Accounts were cut for an owner-only key
([ADR-0044](adr/0044-no-user-accounts-admin-pre-shared-credential.md)).

## 4. Building it (September 16 to October 17)

The repository history starts September 16 with the core pipeline: bounded
Terraform ingestion, the rule engine, retrieval and the reasoning step.
The main build sprint followed in October:

- direct S3 uploads ([ADR-0045](adr/0045-archive-path-direct-upload.md))
- Trivy as the deterministic core ([ADR-0048](adr/0048-trivy-scanner-in-the-review-pipeline.md))
- a sanitized resource summary for the model instead of raw code ([ADR-0049](adr/0049-resource-summary-for-reasoning.md))
- grounded report chat ([ADR-0050](adr/0050-grounded-chat-build.md))
- stakeholder cost view ([ADR-0051](adr/0051-stakeholder-costs.md))

## 5. Opening to the public (October 15 to 26)

Anonymous public reviews were designed with layered limits: Turnstile,
WAF, and spend reserved in DynamoDB before every paid call
([ADR-0046](adr/0046-public-reviews-and-grounded-chat.md)). Submissions
opened to the public on **October 23**, and the admin key was retired.
A $75 monthly ceiling and an automatic kill switch at 90% of the AWS budget
followed on October 26
([ADR-0052](adr/0052-monthly-spend-ceiling-and-automatic-kill-switch.md)).

Removing the review pause: the earlier design stopped a review to ask the
visitor a question. It was replaced by one required question on the form,
removed in two safe stages
([ADR-0054](adr/0054-regulatory-question-up-front-no-review-pause.md)).

## 6. Testing it like an adversary (October 28 to November 2)

Three planted-issue Terraform submissions with answer keys were run through
the live site. Each broke something the unit tests had not
([case study](case-study.md#testing-it-like-an-adversary)):

- The model was blind to nested configuration
  ([ADR-0056](adr/0056-resource-summary-details-declared-context-and-risk-ordered-cap.md)).
- Retrieval needed topic searches by resource type
  ([ADR-0057](adr/0057-retrieval-topic-searches-and-citation-rules.md)).
- Large reviews timed out. Streaming was tried, failed live and was reverted
  to one bounded, non-streaming call with a rules-only fallback
  ([ADR-0058](adr/0058-streamed-reasoning-findings-cap-and-rules-only-fallback.md),
  [ADR-0059](adr/0059-non-streaming-reasoning-and-bounded-model-input.md),
  [incident](incidents/2026-10-29-review-timeouts.md)).
- A polite, misleading brief steered the review.
- The summary cap cut resources alphabetically.

On November 2 a deploy shipped a runtime that crashed on a missing parser
module. The rules-only fallback kept reviews publishing while it was fixed,
and the runtime now has an import test so that can't recur.

**Why it matters:** answer-key testing found four problems that 1,272
unit tests didn't.

## 7. Narrowing scope to raise accuracy (November 10, in progress)

The hard tests also showed the limit of the current approach. On the
119-resource test, the review still missed a data-residency breach and four
critical issues, because the model can only reason about what the summary
shows it, and large configurations hit caps on resources, facts and
findings. In the review logs from October 12 to November 2, the only two
submissions whose size was recorded had 69 and 119 resources.

The decision: focus on developers reviewing **small AWS workloads**
(startups, solo developers, students), with a provisional limit of **50
resource declarations per review**, and spend the effort on measured
accuracy instead of breadth
([ADR-0061](adr/0061-small-workload-accuracy-pilot.md)). The plan, in order:

1. **Record what each review covered**, internally, so the baseline can
   be scored.
2. **Measure a baseline** against written answer keys before changing
   anything.
3. **Enforce the limit before any paid call** and show "Reviewed 47 of 50
   declarations" together, with unreadable modules listed as a labeled
   partial review.
4. **Test a second AI pass** that checks each finding against the
   configuration and its cited source, and ship it only if it reduces wrong
   findings without losing Critical or High catches.

Larger limits (75, then 100) are a later, measured step, not a promise.

The plan itself went through several review rounds between two AI assistants,
with the owner deciding each trade-off. The first detailed build contract was
correct but over-built (request hashing through the paid AI path, a public API
and UI for a phase that shows nothing to users). It was cut back to a bounded
inventory, a summary sidecar and a final ledger record, and a second review then caught eight real
errors in the slimmed version, such as non-AWS resources also being sent to the
model and a failed model call not proving nothing was sent. The principle that
came out of it: minimal changes, each one needed for the accuracy goal, and
every review must name the concrete failure it prevents.

**Why it matters:** this is the scope trade-off made on evidence: a tool
that is right about 50 resources is more useful than one that is vague
about 150.

## 8. Explaining risk without prices, and shipping in slices (November 15 to 16)

The stakeholder view had shown dollar figures since October (ADR-0051). They
were sourced, but they were list prices for one region at a guessed size,
and a budget holder could easily read them as quotes. ADR-0062 replaced them
with the **Stakeholder Brief**: findings ordered by severity, each with the
risk, the work proposed, what the work helps prevent and what stays exposed,
and a commitment label ($ Light to $$$ Major, or Needs scoping) instead of a
price. Wording says only what the submitted files show. Dollar amounts are
filtered out of the view, chat answers and downloads.

Two AI assistants built in parallel: one wrote the brief, the other the
accuracy repairs and request budgeting (P2). A review of both found the
combined version wasn't deployment-ready, because P2 still needed an
administrator-enabled token check. Rather than hold the finished brief
back, the owner split the release: the brief, a theme fix (saved dark mode
now applies before the first paint, which also fixed a contrast test) and
a phone layout fix shipped alone as PR #67, after an independent review by
the other assistant.

The rollout had one useful surprise. The Terraform plan showed 14 changes
where five were expected. Before applying, each extra one was checked: seven
were functions with identical code whose live packages had been built with
Windows line endings, two were IAM policies listed only because they name
those functions, and one was a missing local file. The apply went ahead
backend first, because merging deploys the frontend with no further
approval, and the final plan showed no drift.

**Why it matters:** shipping the finished half kept it from waiting on the
unfinished half, and reading the plan line by line instead of trusting the
count is what made applying a 14-change plan safe.

Next is the accuracy work, measured with a fixed scorecard: the baseline is
5.2 wrong claims and 1.0 unsafe fix per review, with every Critical and High
issue caught, at about $0.15 and 48 seconds a review. Each round reruns the
same development cases, adds new cases kept from the agent tuning the rules,
and runs the live version alongside the candidate on the same day.


## 2026-11-16: accuracy repairs measured; recall remains open

After the split brief release, the first accuracy repair batch shipped in PR #68
(merge 613ab0c; backend d9b5772 in the recorded R1 evaluation). R1 reduced development
false claims from 5.2 to 3.2 per review and unsafe fixes from 1.0 to zero. It also
lost Critical/High recall: development 31/31 to 28/31; held-out R0 10/12 to R1 8/12.
The cohorts are separate. This is progress on claim/fix quality, not completion
of the accuracy goal.

PR #69 (merge 9483635) then added five narrow deterministic rules for explicit
high-risk settings, because every rule-covered held-out issue was caught in both
rounds while the lost ones had been caught only by the model. The rules are live
but not yet re-measured.

## 2026-11-16 (later): keep every finding; verifier trial

PR #71 added size and cost checks before every paid step: a submission with more
than 50 resource declarations is refused before any model call. It also added an
"Unable to verify" section and shipped the independent verifier switched off.
PR #72 made a firm rule that no checked claim is deleted. Every claim now lands in
the main findings, a **Disproved** section with the contradicting fact or passage,
or **Unable to verify** with the reason. A fix that fails a safety check stays
withheld. If token counting is unavailable, the review falls back to a labeled
rules-only report instead of failing.

PR #73 switched the verifier on for a live trial. Its logs showed the verifier
never ran: Bedrock's strict tool mode rejected three schema keywords. PR #74
removed them and added logging. After that fix the verifier ran (about 12k input
tokens, 14 s), but 3 of 4 verdicts failed validation, so it was switched off
again. In the first trial, every finding whose check did not finish moved to
Unable to verify, so each report read as rules-only; that placement is a known,
unfixed issue. It stays off until its verdicts pass validation and a paired
evaluation shows no lost Critical/High catches ([current status](current-status.md)).

## 9. Findings first (December 7 to 9)

The review page put summary panels before the findings, and the layout had
grown inconsistent: 40 text sizes, 36 spacing values and 3 font families,
measured on 2026-12-07. Fernando reviewed eight rounds of mockups, Codex
reviewed the walkthrough independently, and one design was chosen
([ADR-0064](adr/0064-review-page-and-site-redesign.md)).

It was built in eight reviewed steps, starting with baseline screenshots and
regression tests for every live feature that had to survive, and shipped as
PR #88 (60c9736). The review page now leads with the findings; each finding's
card shows where it sits on the review's one architecture graph, highlighting
only the resources the finding is attached to; and the type and spacing come
from one set of tokens. A round of polish after Fernando's first live review
(PR #89, 3f48acf) removed the "What we found" block and the Simple/Detailed
toggle and put a "Read as" switch above the findings. The ADR's amendment lists
what changed from the plan. The review engine did not change, and no accuracy
round has run since R1.
