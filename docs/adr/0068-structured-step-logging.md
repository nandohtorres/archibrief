# ADR 0068: Structured Entry and Exit Logs at Every Pipeline Step

**Status:** Accepted, 2026-12-11. Built on `feat/pipeline-logging`; live
after the owner's next package rebuild and `terraform apply`. Phase 2 (review
IDs on the AgentCore runtime's own events) is deferred.

## Context

On 2026-12-09 and 2026-12-10, three reviews died and the failing step had to
be guessed from missing log lines. The review state machine is thin: the
`review-worker` Lambda calls ingest, scan, rule_engine, the budget envelope,
the Guardrails input screen, AgentCore, validate, audit and finalize itself,
so Step Functions history shows almost nothing per stage. The logs were the
only stage-level record, and they were incomplete:

- most steps logged nothing on success, and several logged without the
  review ID (the worker's catch-all failure line had none);
- the input screen kept only "blocked: yes/no", not which Guardrails filter
  fired;
- two lines logged `cause_message`, an exception message that can echo input,
  and ingest's rejection line logged a reason naming an archive member (a
  customer file path);
- the audit row stored a null `model_id`;
- the review worker's log group kept 7 days, the shortest of all;
- the deploy role could not run Logs Insights queries, and reading Step
  Functions history meant using the deploy role itself.

The spec is `archibrief-launch/handoffs/2026-12-11-claude-pipeline-logging-spec.md`;
the owner approved its open decisions on 2026-12-11.

## Decision

1. **One wrapper, `backend/shared/obs.py`, over AWS Lambda Powertools
   Logger** (`aws-lambda-powertools==3.41.0`, pinned in
   `scripts/lambda_constraints.txt`, bundled in every zip). Handlers never
   import Powertools. If it fails to import, `obs` writes the same fields with
   a plain JSON writer. Powertools Metrics and Tracer are not adopted.
2. **`step.entry` and `step.exit` at every Lambda and every worker stage**,
   plus one **`review.finished`** per review, written by the worker on every
   path or by `mark-review-failed` when the execution itself died. The polled
   `GET /reviews/{id}` writes its exit line only.
3. **A versioned schema, `archibrief.obs/v1`**, with a strict field
   allowlist ([observability.md](../observability.md)). A string field must
   match `^[A-Za-z0-9_.:/-]{1,128}$` or it is written as `"invalid"`; IDs must
   be UUIDs; a line is at most 2 KB; an exception is logged by class name and
   AWS error code only, then re-raised as `StepFailed(<class name>)` with no
   message or cause, so neither the Lambda runtime's error line nor Step
   Functions history can carry an echoed input (the two workers, whose own
   exceptions are fixed messages, keep theirs). Logging can never fail a
   review. v1 only ever adds fields.
4. **Correlation:** the worker adds a `_trace` block (review ID, its request
   ID, `review-<id>` execution name, attempt) to every child payload; the
   child's wrapper reads and removes it. The worker logs each child's request
   ID. `validate` now receives the review ID.
5. **Fixes:** both `cause_message` fields and ingest's reason text removed;
   `screen_review` uses `GuardrailsClient.assess()` (same `guard_content`
   qualifier as before) and returns the filter type names, which go to the
   logs and the audit row's `guardrailsDecisions`, never to the public
   report; the worker passes `model_id` to audit.
6. **Retention:** every ArchiBrief log group at 30 days (review worker, chat
   Lambdas and the deeper state machine were 7), the review state machine
   stays at 90. All inside the privacy draft's range.
7. **Nine saved Logs Insights queries**, checked in under
   `infra/modules/observability/queries/` and created by Terraform
   (`aws_cloudwatch_query_definition`) once `saved_log_queries_enabled` is set
   to true after the permission-set update (default false). **Three pipeline alarms** behind
   `pipeline_alarms_enabled`, default `false`.
8. **A separate read-only role, `archibrief-dev-log-reader`**, for people and
   a future log-reading agent: Step Functions read on the two ArchiBrief state
   machines, CloudWatch Logs read and Logs Insights on the ArchiBrief Lambda
   and Step Functions groups, no DynamoDB, S3 or write access, no
   `DescribeQueries` or `StopQuery`, `sts:*` denied, 1-hour maximum session,
   trusted only to the `ArchiBriefDeploy` SSO role with a `human-*` or
   `agent-*` session name, and capped by its own permission boundary. The
   owner creates it by hand; the deploy permission set gains only
   `sts:AssumeRole` on that role and the three saved-query actions. An agent
   only ever receives short-lived reader credentials minted by the owner,
   never deploy credentials.
9. **Scope of the content promise.** "No customer content" covers the Lambda
   and Step Functions groups written through `obs`. The AgentCore runtime's
   log group is excluded, and the reader role can't read it, until phase 2
   audits its events. The verifier's two log lines that quoted exception
   text (`finding_verification.py`) now keep the class name only.

## Alternatives considered

- **A plain in-repo JSON logger.** Kept as the fallback inside `obs.py`.
  Rejected as the main path: Powertools is the maintained AWS standard and
  costs about 1 MB per zip.
- **Powertools Metrics (EMF) and Tracer.** Deferred: metric filters already
  match the repo's convention, and X-Ray isn't needed to answer "which step
  failed".
- **Lambda's native JSON log format.** Not needed: Logs Insights parses JSON
  lines in text format.
- **Step Functions logs with execution data.** Rejected: execution data is
  where customer content would leak.
- **Widening the deploy role** with Logs Insights and more Step Functions
  read. Rejected for a separate, narrower role a debugging agent can use
  without deploy rights.
- **`dynamodb:GetItem` on the reviews table for debugging.** Rejected: it is
  customer metadata, and the logs now carry the failure code.
- **Entry lines on the polled GET.** Rejected: it would double the loudest log
  group for no extra signal.
- **Review IDs on the AgentCore runtime events now.** Deferred to phase 2: it
  needs a runtime rebuild. The `cause_message` removal there is in the code
  and takes effect on that rebuild.

## Consequences

- Every Lambda zip grows by about 1 MB (largest 20.1 MB of the 50 MB limit).
  The Powertools import adds roughly 50 to 80 ms to a cold start; measure it
  after deploy.
- Log cost stays well under $1 a month at 100 reviews a day; alarms, if
  enabled, up to $1.20 a month or free inside the free tier.
- Existing named events keep their names; `scripts/analyze_review_logs.py`
  is unchanged. Some old fields were renamed to schema fields: scan's `done`
  line folded into its `step.exit` (`scanner_status`, `scanner_results`,
  `reason_code`), `review_scope_dropped` uses `reason_code`,
  `architecture_failed` uses `kind`, `kill_switch_tripped` uses
  `reason_code`.
- Every failure now has a step, a reason code and a review ID, and one saved
  query traces a review end to end.
- The owner must apply IAM by hand: the deploy permission set's two new
  statements, and the log reader role.
- Logs already in the groups raised from 7 to 30 days are kept 30 days too:
  CloudWatch applies a retention change to existing events.
