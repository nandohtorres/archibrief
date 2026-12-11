# Observability: structured step logs

Status: built 2026-12-11 ([ADR-0068](adr/0068-structured-step-logging.md)).
Schema: `archibrief.obs/v1`.

Every ArchiBrief Lambda, and every stage inside the review worker, writes one
`step.entry` line and one `step.exit` line to CloudWatch Logs. The worker
writes one `review.finished` line at the end of each review. The lines carry
the review ID, the outcome, a reason code and the duration, and never any
customer content. One saved query traces a review end to end; another finds
the step that started and never finished.

**Scope of the "no customer content" promise:** it covers the Lambda and Step
Functions log groups written through `obs`. The AgentCore runtime's own log
group (`/aws/bedrock-agentcore/runtimes/archibrief_dev-*`) is **excluded
until phase 2**: its events have not been audited to the same rules, so the
read-only log reader role can't read it.

This page is the contract for anyone, or anything, that reads these logs: the
field dictionary, the event list, the privacy rules, the saved queries and how
a log-reading agent uses the read-only role.

## How it is built

- `backend/shared/obs.py` is the only logging module handlers use. It writes
  through [AWS Lambda Powertools](https://docs.powertools.aws.dev/lambda/python/latest/core/logger/)
  Logger (`aws-lambda-powertools==3.41.0`, bundled in every zip), and through a
  plain JSON writer if Powertools ever fails to import. Both flush every line,
  so a hard Lambda timeout still leaves the last line.
- `@obs.step("name")` wraps each Lambda handler. `backend/shared/http.py`'s
  `api_handler` applies it to all seven API Lambdas.
- `with obs.substep("name")` wraps each stage inside the review worker and the
  Go deeper worker.
- The worker adds a `_trace` block (review ID, worker request ID, execution
  name, attempt) to every child Lambda payload. The child's `obs.step` reads it
  and removes it before the handler runs, so child lines carry the review ID.
- `review.finished` is written once per review: by the worker at the end of
  phase `initial` on every path that returns, or by `mark-review-failed` when
  the execution itself died (timeout, crash, abort, or an exception out of the
  worker). A review the worker already finished gets no second line. A run
  that finds the review already complete or expired writes none: nothing ran.
- An exception that escapes a handler is logged by class name, then
  re-raised as `StepFailed("<class name>")` with no message and no chained
  cause. The Lambda runtime prints an unhandled exception's message and
  traceback to CloudWatch, and Step Functions keeps it in execution history;
  a pydantic, botocore or parser message there could echo customer input.
  The review worker and Go deeper worker keep their own exceptions
  (`redact_errors=False`): they raise only fixed-message envelope errors and
  catch everything else themselves.

## Line format

Each line is one compact JSON object, at most 2048 bytes. Powertools adds
`level`, `location`, `message` (the event name again), `timestamp` and
`service` (`archibrief`). `obs` adds the fields below. Nothing else is ever
written.

### Field dictionary

"code" means a string matching `^[A-Za-z0-9_.:/-]{1,128}$`. Any other value
in a code field is written as `"invalid"`. IDs must be UUIDs, else
`"invalid"`. An int or bool field with the wrong type is left out.

| Field | Type | On | Meaning |
|---|---|---|---|
| `event` | code | every line | `step.entry`, `step.exit`, `review.finished`, or a named event (below) |
| `schema` | code | every line | `archibrief.obs/v1`. A breaking change gets a new version |
| `step` | code | every line | The Lambda or sub-step (list below) |
| `phase` | code | worker, deeper worker | `initial`, `poll`, `run`, `fail` |
| `function_name` | code | Lambda lines | From the Lambda context |
| `function_request_id` | code | Lambda lines | The Lambda request ID. Pairs an entry with its exit |
| `cold_start` | bool | Lambda lines | First invocation of this container |
| `review_id` | uuid | when known | The review |
| `job_id`, `finding_id` | 32 hex chars, `^[A-Za-z0-9_-]{1,64}$` | Go deeper | The deeper job and parent finding, else `"invalid"` |
| `execution_name` | code | worker, mark-review-failed | `review-<review_id>` (the Step Functions execution name) |
| `parent_request_id` | code | child stages | The worker's request ID, from `_trace` |
| `child_request_id` | code | worker stage exit | The child Lambda's request ID (from the invoke response) |
| `attempt` | int | pipeline stages | 1-based |
| `outcome` | code | exit, `review.finished` | `ok`, `failed`, `refused`, `blocked`, `fallback`, `skipped`; `review.finished` uses `published`, `rules_only`, `failed`, `skipped` |
| `reason_code` | code | exit when not ok | An existing public or internal code, e.g. `input_screen_blocked`, `paused`, `invalid_archive` |
| `error_type` | code | exit when failed | The exception's class name only |
| `aws_error_code` | code | exit when failed | e.g. `ConditionalCheckFailedException` |
| `status` | code | some exits | The step's own status (`complete`, `in_progress`, an execution status) |
| `http_status` | int | API exit | The response status |
| `duration_ms` | int | exit, `review.finished` | Wall time of the step |
| `remaining_ms` | int | Lambda entry and exit | Lambda time left |
| `files`, `resources` | int | ingest | Counts only |
| `scanner_status`, `scanner_results` | code, int | scan | |
| `findings_in`, `findings_out`, `unverified`, `disproved`, `rejected` | int | rule_engine, reasoning, validate, finalize, `review.finished` | Counts only |
| `model_id` | code | reasoning exit | The model the request was admitted for |
| `model_outcome` | code | reasoning exit, `review.finished` | `not_invoked`, `unknown`, `completed`, ... |
| `input_tokens`, `output_tokens`, `est_cost_micro_usd`, `retries` | int | reserved | Allowed by the schema; not written by the worker yet (phase 2) |
| `guardrail_filters` | list of codes, max 10 | input_screen exit, `review.finished` | Guardrails filter type names: content filters (`PROMPT_ATTACK`), `topic:<name>`, `word:custom`, `word:<managed list>`, `pii:<type>`, `regex:<name>`. Never the matched text |
| `quality_outcome`, `reason_codes` | code, list | `review.finished` | From `analysis_quality` |
| `stage_ms` | map step to int | `review.finished` | Per-stage durations in the worker |
| `truncated` | bool | when cut | The line hit the 2 KB cap; optional fields were dropped |
| `lambda`, `stage`, `code`, `kind`, `cause`, `operation`, `mode`, `reservation` | code, int | named events | Kept from the events that existed before v1 |

Lists hold at most 20 items. Over 2 KB, fields are dropped in this order:
`stage_ms`, `reason_codes`, `guardrail_filters`, `parent_request_id`,
`child_request_id`, `execution_name`, `function_name`, `model_id`,
`finding_id`, `job_id`. The envelope, IDs, outcome and reason are kept.

### Steps

| Step | Where | Entry | Exit adds |
|---|---|---|---|
| `create_upload`, `submit_review`, `get_demo`, `list_questions`, `ask_question`, `deeper_review` | API Lambdas | yes | `http_status`, `reason_code` (the body's `error` code) |
| `get_review` | API, polled every few seconds | **no** (exit only) | `http_status`, `reason_code` |
| `review_worker` | Step Functions | yes | `outcome`, `status` |
| `admission` | worker | yes | `reason_code` on refusal (`paused`, `invalid_submission`) |
| `ingest`, `scan`, `rule_engine`, `validate`, `audit`, `finalize` | worker stage (the worker's line) and the child Lambda's own lines | yes | counts, `child_request_id` |
| `preview` | worker | yes | `outcome=failed` when the diagram can't be saved |
| `budget_envelope` | worker | yes | `refused` or `fallback` with the budget code |
| `input_screen` | worker, deeper worker | yes | `ok`, `blocked` (+ `guardrail_filters`) or `failed` |
| `reasoning` | worker, deeper worker | yes | `model_outcome`, `model_id`, counts; `fallback` + `error_type` when the model fails |
| `mark_review_failed` | EventBridge | yes | `ok` (marked) or `skipped` + `reason_code` |
| `deeper_worker` | deeper state machine | yes | `outcome`, `reason_code` |
| `spend_stop` | SNS budget alert | yes | `outcome` |

### Events

| Event | Written by | Meaning |
|---|---|---|
| `step.entry` | every step | The step started |
| `step.exit` | every step | The step ended (including by exception) |
| `review.finished` | worker, mark-review-failed | Once per review: how it ended |
| `ingest_stage` | ingest | Progress inside ingest (`stage`: resolve_archive, extract, parse_hcl, rejected) |
| `review_budget_refused` | worker | The request budget refused or bounded the model call (`code`, `cause` class) |
| `runtime_admission_denied` | worker | The AgentCore runtime refused paid work (`code`) |
| `reasoning_unavailable` | worker | The model call failed; the review falls back to rule findings (`kind`) |
| `review_worker_failed` | worker | The catch-all failure (`stage`, `kind`, `code`) |
| `review_scope_dropped` | worker | The P0 scope record was dropped (`reason_code`) |
| `preview_diagram_failed` | worker | The progress-screen diagram wasn't saved (`kind`) |
| `reservation_release_failed` | worker, deeper worker | A reservation refund failed (`operation` or `kind`) |
| `architecture_failed` | rule_engine, finalize | The diagram couldn't be built (`kind`) |
| `review_marked_failed`, `mark_failed_no_review_id` | mark-review-failed | |
| `deeper_job_failed` | deeper worker | (`kind`, `code`) |
| `kill_switch_tripped` | spend-stop | |
| `chat_question` | ask-question | The chat's own allowlisted line ([chat.md](chat.md), `backend/chat/observe.py`) |

The AgentCore runtime's events (`reasoning_input`, `reasoning_call`,
`reasoning_result`, `review_refused`, verifier events) are unchanged and
read by `scripts/analyze_review_logs.py`. Giving them the review ID is phase
2, which needs a runtime rebuild.

## Privacy rules

Enforced in `obs.py` and its tests, not by review:

1. **Never logged:** Terraform contents, file names or paths, resource names,
   the workload brief, baseline answers, chat questions or answers, model
   prompts or outputs, finding text, read or write tokens, request headers or
   bodies, visitor keys, secrets, S3 object contents.
2. **No exception messages.** Only the class name (`error_type`) and an AWS
   error code. Botocore and pydantic messages can echo input.
3. **No IP addresses** or other new personal data.
4. **Allowlist plus code pattern.** A key not in the field dictionary is
   dropped. Free text in a code field becomes `"invalid"`, so even a mistake in
   a handler can't put a sentence, a Terraform snippet or a JSON fragment in a
   line. API error codes must also be snake_case.
5. **Guardrails filter names** go to the logs and the audit row only. The
   public report keeps just the reason code, so nobody can tune input around a
   named filter.
6. Canary tests (`tests/backend/shared/test_obs.py`,
   `tests/backend/lambdas/review_worker/test_step_logging.py`,
   `tests/backend/shared/test_http_step_logging.py`, ingest and chat tests)
   prove Terraform text, the brief, chat text and exception messages never
   reach the output.

Retention: every ArchiBrief log group keeps logs 30 days, except the review
state machine's group (90 days). `tests/backend/test_log_retention.py` keeps
every group between 30 and 90 days, inside the privacy draft's promise.

## Saved Logs Insights queries

The query text is checked in under
[`infra/modules/observability/queries/`](../infra/modules/observability/queries/)
and created by Terraform (`aws_cloudwatch_query_definition`, free) as
`ArchiBrief/archibrief-dev/<file name>` in the CloudWatch console. They search
every ArchiBrief Lambda and Step Functions log group.

They are **off by default** (`saved_log_queries_enabled = false`), so a plan
never needs permissions the deploy role lacks. To turn them on: add the
`LogsInsightsSavedQueries` statement from
`infra/environments/dev/deploy-role-policy.example.json` to the
`ArchiBriefDeploy` permission set and reprovision it, then set
`saved_log_queries_enabled = true` in `terraform.tfvars` and plan and apply.
Until then the same files can be pasted into Logs Insights by hand.

| File | Answers |
|---|---|
| `01-trace-one-review` | Every line for one review, in order (replace `REVIEW_ID`) |
| `02-where-reviews-fail` | Which steps fail, refuse, block or fall back, and why |
| `03-step-duration` | p50, p95 and worst duration per step |
| `04-started-never-finished` | Steps with an entry and no exit: killed or timed out. Empty is healthy |
| `05-review-outcomes-per-day` | Published, rules-only, failed per day |
| `06-guardrails-blocks` | Which Guardrails filter blocked review input |
| `07-lambda-crashes-and-timeouts` | Platform timeouts and runtime exits |
| `08-model-time-and-cost` | Model wait and outcome per review |
| `09-api-refusals` | API refusals by route, status and code |

## Pipeline alarms (off by default)

`pipeline_alarms_enabled = false` in `infra/environments/dev/variables.tf`.
When on, three metric filters in namespace `ArchiBrief/Pipeline` and three
alarms to the budget alerts topic:

| Alarm | Fires when |
|---|---|
| `archibrief-dev-pipeline-reviews-failed` | 2 or more `review.finished` with `outcome=failed` from the worker in 1 hour |
| `archibrief-dev-pipeline-reviews-died` | 1 or more `review.finished` from mark-review-failed in 1 hour (a crash or timeout) |
| `archibrief-dev-pipeline-reviews-rules-only` | 3 or more rules-only reviews in 6 hours |

They need `logs:PutMetricFilter` and `cloudwatch:PutMetricAlarm` on the deploy
role first (the statement in `infra/environments/dev/proposed-chat-iam.md`).
Cost: up to $0.30 per metric and $0.10 per alarm a month, or free inside the
CloudWatch free tier.

## The read-only log reader role

`archibrief-dev-log-reader` is a separate IAM role for debugging, by a person
or by a future log-reading agent. The deploy role is not widened beyond
being able to step down into it. Files:
[`infra/environments/dev/log-reader-role/`](../infra/environments/dev/log-reader-role/).

What it can do:

- Step Functions: list and describe the two ArchiBrief state machines
  (`archibrief-dev-review`, `archibrief-dev-deeper-review`) and read their
  executions and execution history. History is identifiers and statuses only
  by design.
- CloudWatch Logs: read and run Logs Insights queries on
  `/aws/lambda/archibrief-dev-*` and `/aws/states/archibrief-dev-*` only. The
  AgentCore runtime group is excluded until phase 2 (see the scope note at
  the top).
- `logs:DescribeLogGroups`, `DescribeQueryDefinitions` and `GetQueryResults`
  on `*`. The IAM Service Authorization Reference lists no resource type for
  the first two. `GetQueryResults` is also on `*` because it is called with
  only a query ID (sources disagree on whether it can be scoped, and a wrong
  scope would break every query); it only returns results of a query whose
  ID the caller already has.
- No `DescribeQueries` or `StopQuery`: they would show or stop other people's
  queries. The agent keeps the query IDs that `StartQuery` returned to it, and
  a Logs Insights query stops on its own after 60 minutes at most.

What it can't do: anything in DynamoDB, S3, S3 Vectors, Secrets Manager, SSM,
KMS, Bedrock, AgentCore or Lambda; any write to logs or Step Functions; Live
Tail (billed per minute); assuming another role (`sts:*` denied, so no role
chaining). An explicit deny covers these on top of the allowlist.

Safety properties:

- **Trust:** only the owner's `ArchiBriefDeploy` SSO role in the account, by
  two `aws:PrincipalArn` patterns: `.../sso.amazonaws.com/AWSReservedSSO_ArchiBriefDeploy_*`
  (Identity Center in us-east-1) and `.../sso.amazonaws.com/*/AWSReservedSSO_ArchiBriefDeploy_*`
  (the region path segment it adds elsewhere). This is the pattern IAM
  Identity Center documents, and it survives a permission-set reprovision.
  Don't create another permission set whose name starts with
  `ArchiBriefDeploy_`: it would match too. The session name must start with
  `human-` or `agent-` so CloudTrail shows who read what; the caller chooses
  it, so it is attribution, not a control.
- **Short sessions:** maximum session duration 1 hour (the IAM minimum). An
  agent should ask for 15 minutes (`--duration-seconds 900`).
- **Permission boundary:** `archibrief-dev-log-reader-boundary`, the same
  allow and deny statements as the role's policy. If someone later attaches a
  broader policy to the role, the boundary still caps it at read-only. The
  deploy role can't remove or replace a boundary (its explicit denies).

### Owner setup (one time, by hand)

The deploy role may only create roles carrying the runtime boundary, so this
role is created by hand with an IAM administrator session, like the deploy
permission set itself. Replace `123456789012` with the account ID in the three
files first.

```powershell
cd infra/environments/dev/log-reader-role
aws iam create-policy --policy-name archibrief-dev-log-reader-boundary `
  --policy-document file://permissions-boundary.example.json
aws iam create-role --role-name archibrief-dev-log-reader `
  --assume-role-policy-document file://trust-policy.example.json `
  --max-session-duration 3600 `
  --permissions-boundary arn:aws:iam::123456789012:policy/archibrief-dev-log-reader-boundary `
  --description "ArchiBrief read-only log and Step Functions reader (ADR-0068)"
aws iam put-role-policy --role-name archibrief-dev-log-reader `
  --policy-name read-pipeline-logs `
  --policy-document file://permissions-policy.example.json
```

Then add the `StepDownToTheReadOnlyLogReader` statement from
`infra/environments/dev/deploy-role-policy.example.json` to the
`ArchiBriefDeploy` permission set's inline policy in IAM Identity Center and
reprovision it. IAM requires the caller's own `sts:AssumeRole` permission when
a trust policy names the account rather than one role ARN.

### How a person or an agent uses it

> **Important:** an agent only ever receives short-lived log-reader
> credentials that the owner mints for it. Never give an agent the deploy
> profile, an SSO session or any deploy credentials, not even to let it
> assume the reader role itself. With deploy credentials an agent could
> change infrastructure; with reader credentials it can only read logs.

The owner mints the credentials in their own terminal and passes only the
three values (access key, secret, session token) to the agent:

```powershell
aws sts assume-role --profile archibrief-deploy `
  --role-arn arn:aws:iam::123456789012:role/archibrief-dev-log-reader `
  --role-session-name agent-2026-12-11-debug --duration-seconds 900
```

An agent then:

1. Starts from a review ID (or `05-review-outcomes-per-day` to find one).
2. Runs `01-trace-one-review` with `logs:StartQuery` over the ArchiBrief log
   groups, polling `logs:GetQueryResults`.
3. Reads the last `step.exit` with `outcome` not `ok`, or runs
   `04-started-never-finished` for a step that never exited.
4. If needed, reads the execution history of `review-<review_id>` with
   `states:GetExecutionHistory`.
5. Reports the step, `reason_code`, `error_type` and `aws_error_code`. The
   lines hold no customer content, so the report can't leak any.

It should key on `schema = "archibrief.obs/v1"` and ignore fields it doesn't
know: v1 only ever adds fields.
