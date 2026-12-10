# ArchiBrief: current status

Updated 2026-12-09. The live frontend is the findings-first redesign (PR #88,
60c9736, plus round-2 polish in PR #89, 3f48acf), deployed by CD after green CI.
The backend is unchanged since 2026-11-16 (2e2379d, PR #75). The public build
stamp is [archibrief.dev/build-info.json](https://archibrief.dev/build-info.json).

## What is live

| Part | Release | Notes |
| --- | --- | --- |
| Stakeholder Brief | PR #67 (8c90443) | Severity-first cards: Risk, Work proposed, Helps prevent, Still exposed. Commitment tiers (Light, Moderate, Major, Needs scoping), not dollar estimates. |
| First accuracy repairs | PR #68 (613ab0c) | Resource-relationship facts for the rule engine and model, plus checks that drop known unsafe fix advice (for example, a dead-letter queue on a synchronously invoked Lambda). |
| Five deterministic rules | PR #69 (9483635), `rule_engine@2026-11-16a` | API Gateway routes with no authorization (health paths exempt), unconditional public SQS/SNS publishing, AWS-managed AdministratorAccess attachments, CloudFront `allow-all` viewer protocol, literal database passwords (the value is never shown). Each has a Stakeholder Brief card. |
| Review-size and cost admission | PR #71 (0780ce6) | Token counts and cost checks before paid screening, retrieval and generation. A submission with more than 50 resource declarations is refused before any model call ([ADR-0061](adr/0061-small-workload-accuracy-pilot.md)). |
| Every checked claim stays visible | PR #72 (22ccab9) | Each check sorts claims into the main findings, **Disproved** (with the contradicting fact or passage) or **Unable to verify** (with the reason). Nothing is deleted; a fix that fails a safety check is withheld. If token counting is unavailable, the review falls back to a labeled rules-only report. One Download menu (HTML or JSON report). |
| Stakeholder Brief wording | PR #75 (2e2379d) | Broad IAM permission cards use a skeleton-key analogy. |
| Findings-first redesign | PR #88 (60c9736) | Site and review page lead with the findings. One architecture graph per review; each finding's card shows a focused map of the resources it is attached to, with "Show all N resources". Engineer/Stakeholder reader switch, honest "Step N of 7" progress, shared design tokens. Frontend only; the review engine is unchanged ([ADR-0064](adr/0064-review-page-and-site-redesign.md)). |
| Redesign round 2 | PR #89 (3f48acf) | Full-width top bar, one submit card, a "Read as" switch heading the findings; removed the "What we found" block and the Simple/Detailed toggle (engineer cards always show full detail). |
| Frontend dependency update | PR #86 (548f837) | Minor and patch npm updates (Next.js 15.5.29, Playwright, Vitest and others). Frontend only; merged and deployed 2026-12-09 after green CI. Dependency updates #85 (GitHub Actions), #64 (soupsieve, dev only) and #59 (Terraform AWS provider) merged the same day; none changes runtime behaviour. |

## Measured accuracy

R1 measured PR #68 on eight reviews: five development cases and three held-out
cases whose answer keys were not seen while building. Development and held-out
results are separate cohorts and are not pooled.

| Measure | Earlier result | R1 |
| --- | --- | --- |
| Development Critical/High caught | 31/31 (P1 baseline) | 28/31 |
| Development all-severity recall | 97.5% | 82.5% (33/40) |
| Development false claims per review | 5.2 | 3.2 |
| Development unsafe fixes per review | 1.0 | 0 |
| Held-out Critical/High caught | 10/12 (R0) | 8/12 |
| Held-out false claims per review | 2.0 | 1.67 |
| Held-out unsafe fixes per review | 0 | 0 |

R1 ran eight reviews with none failing, at $0.96 total model cost (model calls
only, not the full AWS bill).

Wrong claims and unsafe fixes went down; recall also went down. Most of the
development loss came from one review where the model returned a single finding.
The held-out issues that were lost had been caught only by the model, never by a
rule, while every rule-covered held-out issue was caught in both rounds. That is
why PR #69 added narrow rules for explicit settings.

R1 (2026-11-16) is the last scored round. The five rules (#69), the no-delete
rule (#72) and the verifier have not been measured against the answer keys;
they have unit and browser tests only. The missing proof is an R2 paired run of
the current build on the development and held-out cases, with a same-day
control. It has not been run.

## Built but switched off

- **Independent verifier (second model pass), shelved.** Checks each model
  finding against its cited AWS passage and the declared configuration
  ([ADR-0063](adr/0063-bounded-finding-verification.md)). Two live trials on
  2026-11-16:
  - PR #73 (4f8ff6a) switched it on for 8 reviews (5 development, 3
    held-out). The verifier never ran, because Bedrock's strict tool mode
    rejected three schema keywords. 74 model findings were attempted and 0
    accepted; 64 moved to Unable to verify, 48 of them because the check did
    not finish. Every main report was rules-only. This round measured an
    outage, not accuracy, and was not scored.
  - PR #74 fixed the schema and added logging. The verifier then ran (about
    12k input tokens, 14 s), but 3 of 4 verdicts failed validation, so it
    was switched off again: `verify_findings = false` in
    `infra/environments/dev/main.tf` (line 97).

It is switched on only after its verdicts pass validation and a paired
evaluation shows no lost Critical/High catches, no fabricated citations, no
unsafe fixes kept and cost within the per-review budget.

## Known open issues

None of these is fixed on `master` as of 2026-12-09.

- **Retry after a daily-limit refusal fails.** The form keeps the earlier
  upload reservation, and once its 15-minute lease has passed the submit
  returns 410 `upload_expired` ("This upload reservation expired"). A reload
  clears it. Evidence: `frontend/components/archibrief-app.tsx` (pending
  submission, around lines 262-300) and
  `backend/lambdas/submit_review/handler.py` lines 97-98.
- **Some limits are found only after an upload is spent.** The 50-declaration
  limit (`backend/shared/review_limits.py` line 9) is not stated before
  submitting, and a brief over 4,000 characters
  (`backend/lambdas/submit_review/handler.py` line 62) has no browser limit, so
  both fail after the upload. Oversize files and long briefs show a raw error
  code.
- **Scanner output is not hard-capped.** Scan results pass inline between
  Lambdas (`backend/lambdas/scan/handler.py`, `bounded=False`), so a very large
  result set could exceed the 6 MB synchronous Lambda payload. The
  50-declaration admission makes this unlikely, not impossible.
- **Chat is only partly measured and misses two gates.** A capped live run on
  2026-12-09 (about $0.22, [evaluation](evaluation.md#chat-evaluation-partial-2026-12-09))
  passed 9 of 10 trap cases (bar 0.95) and wrongly refused 1 of 8 benign
  questions (bar 0.05). Seven trap classes were not run. Chat alarms are off by default
  (`chat_alarms_enabled = false`, `infra/environments/dev/variables.tf`).
- **Verifier shelved.** See above. With it on, a failed or missing verifier
  call moves findings to Unable to verify instead of keeping them in the main
  list ([unverified findings](unverified-findings.md#additional-verification)).
  Separately, the pre-run cost envelope prices the first model call at 12,288
  output tokens; with the verifier on, that call is capped at 8,192, so the
  envelope should use the lower number (found by the #74 logs).

## Further reading

- [Evaluation evidence](evaluation.md): published measurements and their limits.
- [Release status](release-readiness.md): what is deployed and how.
- [Architecture](architecture.md): the review pipeline and Stakeholder Brief.
- [Decision records](adr/README.md) and [project history](project-history.md).
