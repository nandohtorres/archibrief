"""Orchestrate content-bearing calls outside durable Step Functions history.

Only review IDs and a status leave this handler. Submission/context objects live under jobs/<review ID>/ in S3. No
workflow retry is configured for ambiguous paid calls; claims prevent repeats.

Logging (ADR-0068): every stage below writes step.entry and step.exit lines
through backend.shared.obs, child Lambdas get a ``_trace`` block so their
lines carry the review ID, and phase ``initial`` ends with exactly one
review.finished line. Never content, never exception messages.
"""

from __future__ import annotations

import json
import os
import time
import uuid

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

from backend.agent.request_budget import prepare_envelope
from backend.shared import obs
from backend.shared.admission import AdmissionDenied, release_operation, request_digest
from backend.shared.analysis_quality import build_analysis_quality
from backend.shared.architecture_links import link_findings
from backend.shared.clients import AgentCoreRuntimeClient, DynamoDBClient, S3Client
from backend.shared.kill_switch import paid_work_allowed
from backend.shared.model_request_budget import MODEL_ID, RequestBudgetExceeded
from backend.shared.retention import review_is_live
from backend.shared.review_limits import public_scope_failure
from backend.shared.review_scope import finalize_scope, validate_scope
from backend.shared.review_screen import screen_review
from backend.shared.scope_admission import (
    operation_reservation,
    prepare_operation,
    record_request_envelope,
)


def _invoke(stage: str, payload: dict) -> dict:
    # Ingest stores parsed input; Audit writes a new row each time.
    # Other stages are deterministic. Paid screening runs here, without retry.
    attempts = 1 if stage in {"ingest", "audit"} else 3
    review_id = payload.get("review_id") or (payload.get("_trace") or {}).get("review_id")
    if review_id and "_trace" not in payload:
        # IDs only: the child's obs.step reads and removes it.
        payload = {**payload, "_trace": obs.trace(review_id, f"review-{review_id}")}
    response = boto3.client(
        "lambda",
        config=Config(
            connect_timeout=2,
            read_timeout=100,
            retries={"mode": "standard", "total_max_attempts": attempts},
        ),
    ).invoke(
        FunctionName=os.environ[f"{stage.upper()}_FUNCTION_NAME"],
        InvocationType="RequestResponse",
        Payload=json.dumps(payload).encode(),
    )
    obs.note(child_request_id=(response.get("ResponseMetadata") or {}).get("RequestId"))
    if response.get("FunctionError"):
        raise RuntimeError("review stage failed")
    result = json.loads(response["Payload"].read())
    if not isinstance(result, dict):
        raise TypeError("review stage returned an invalid result")
    return result


def _stage(stage: str, payload: dict, summary=None) -> dict:
    """One child Lambda call as a logged sub-step. ``summary(result)``
    returns counts and codes for the exit line."""
    with obs.substep(stage, attempt=1) as span:
        result = _invoke(stage, payload)
        if summary is not None:
            span.fields.update(summary(result))
        return result


def _count(value: object) -> int | None:
    return len(value) if isinstance(value, list) else None


def _write_json(s3: S3Client, key: str, payload: dict) -> None:
    s3.put_object(key, json.dumps(payload).encode())


def _request_envelope(payload: dict, reservation: int) -> dict:
    client = boto3.client(
        "bedrock-runtime",
        config=Config(
            connect_timeout=2,
            read_timeout=15,
            retries={"total_max_attempts": 1},
        ),
    )
    return prepare_envelope(payload, client, reservation)


def _read_json(s3: S3Client, key: str) -> dict:
    value = json.loads(s3.get_object(key))
    if not isinstance(value, dict):
        raise TypeError("invalid stored context")
    return value


def _progress(table: DynamoDBClient, review_id: str, stage: str) -> str:
    table.update_item(
        Key={"reviewId": review_id},
        UpdateExpression="SET currentStage = :stage",
        ConditionExpression="attribute_exists(reviewId)",
        ExpressionAttributeValues={":stage": stage},
    )
    return stage


def _save_preview_diagram(
    s3: S3Client, table: DynamoDBClient, review_id: str, graph: object
) -> None:
    """The report's diagram, saved as soon as RuleEngine builds it so the
    progress screen can show it while the model runs. Best effort: a
    failure here only means no preview."""
    if not isinstance(graph, dict):
        return
    key = f"jobs/{review_id}/architecture.json"
    try:
        _write_json(s3, key, link_findings(graph, []))
        table.update_item(
            Key={"reviewId": review_id},
            UpdateExpression="SET previewArchitectureKey = :key",
            ConditionExpression="attribute_exists(reviewId)",
            ExpressionAttributeValues={":key": key},
        )
    except Exception as exc:  # noqa: BLE001 - the review continues without a preview
        obs.note(outcome="failed", **obs.error_fields(exc))
        obs.event("preview_diagram_failed", kind=type(exc).__name__)


def _fail(table: DynamoDBClient, review_id: str, code: str, scope_failure: object = None) -> dict:
    detail = public_scope_failure(scope_failure) if code == "resource_limit_exceeded" else None
    update = "SET #s = :failed, failureCode = :code"
    values = {":failed": "failed", ":code": code, ":complete": "complete"}
    if detail is not None:
        update += ", scopeFailure = :scope"
        values[":scope"] = detail
    table.update_item(
        Key={"reviewId": review_id},
        UpdateExpression=update,
        ConditionExpression="attribute_exists(reviewId) AND #s <> :complete",
        ExpressionAttributeNames={"#s": "status"},
        ExpressionAttributeValues=values,
    )
    obs.review_note(outcome="failed", reason_code=code)
    return {"status": "failed"}


def _fail_unpaid(
    table: DynamoDBClient, review_id: str, code: str, operation: str, scope_failure: object = None
) -> dict:
    """Fail a review before any billed call (model or Guardrails) and give back its reservation."""
    result = _fail(table, review_id, code, scope_failure)
    try:
        release_operation(review_id, operation)
    except Exception:  # noqa: BLE001 - the review is already marked failed
        obs.event("reservation_release_failed", operation=operation)
    return result


# The longest the worker waits for the reasoning runtime, which bounds its
# own model call below this (backend/agent/runtime_entrypoint.py).
AGENT_READ_TIMEOUT_SECONDS = 600
# Kept back from the Lambda's remaining time for Validate, Audit and
# Finalize after the runtime returns or times out.
POST_AGENT_RESERVE_SECONDS = 90
# Below this, a model call can't finish (the fastest measured took 20 s,
# plus retrieval), so the review publishes its rule findings instead.
MIN_AGENT_SECONDS = 120


def _agent_read_timeout(context: object) -> int | None:
    """How long to wait for the runtime, or None when there isn't time to
    call it. Never more than the Lambda has left after the reserve: a wait
    longer than that would let the Lambda time out before the rule
    findings are published."""
    remaining = getattr(context, "get_remaining_time_in_millis", None)
    if not callable(remaining):
        return AGENT_READ_TIMEOUT_SECONDS
    left = int(remaining() / 1000) - POST_AGENT_RESERVE_SECONDS
    if left < MIN_AGENT_SECONDS:
        return None
    return min(AGENT_READ_TIMEOUT_SECONDS, left)


def _final_scope(rules: dict, model_outcome: str) -> dict | None:
    """The finalized review scope (P0), or None when it is dropped. A
    dropped scope never fails the review: the report is still published,
    without the scope record."""
    pending = rules.get("review_scope")
    reason = "missing"
    if isinstance(pending, dict):
        try:
            final = finalize_scope(pending, rules.get("summary_members"), model_outcome)
            reason = "invalid" if validate_scope(final) else None
        except Exception:  # noqa: BLE001 - a scope problem never fails the review
            reason = "finalize_failed"
        if reason is None:
            return final
    obs.event("review_scope_dropped", reason_code=reason)
    return None


def _exit_fields(result: object) -> dict:
    status = result.get("status") if isinstance(result, dict) else None
    return {"outcome": "failed" if status == "failed" else "ok", "status": status}


# Its own exceptions are fixed-message envelope checks; everything after
# them is caught inside _initial. So no redaction is needed.
@obs.step("review_worker", result_fields=_exit_fields, redact_errors=False)
def handler(event: dict, context: object) -> dict:
    # API admission always constructs this envelope, never forwards the body.
    if set(event) - {"review_id", "phase"}:
        raise ValueError("invalid workflow envelope")
    review_id = str(uuid.UUID(event["review_id"]))
    phase = event.get("phase", "initial")
    if phase not in {"initial", "poll"}:
        raise ValueError("invalid workflow phase")
    obs.bind(execution_name=f"review-{review_id}")
    table = DynamoDBClient(table_name=os.environ["REVIEWS_TABLE_NAME"])
    review = table.get_item({"reviewId": review_id}, consistent=True)
    if not review or not review_is_live(review):
        return {"status": "failed"}
    if review.get("status") == "complete":
        return {"status": "complete"}
    if phase == "poll":
        return {
            "status": review["status"]
            if review.get("status") in {"complete", "failed"}
            else "in_progress"
        }
    started = time.monotonic()
    # An exception here fails the execution, and mark-review-failed writes
    # this review's only review.finished line instead.
    result = _initial(review_id, review, table, context)
    _review_finished(result, started)
    return result


def _review_finished(result: object, started: float) -> None:
    """Exactly one review.finished line per phase ``initial`` run."""
    status = result.get("status") if isinstance(result, dict) else None
    if status == "in_progress":
        # Another run holds the claim (ConditionalCheckFailedException).
        obs.review_note(outcome="skipped", reason_code="claim_held")
    elif status != "complete":
        obs.review_note(outcome="failed")
    obs.review_finished(duration_ms=int((time.monotonic() - started) * 1000))


def _initial(review_id: str, review: dict, table: DynamoDBClient, context: object) -> dict:
    bucket = os.environ["REPORTS_BUCKET_NAME"]
    s3 = S3Client(bucket=bucket)
    # The claim submit_review reserved for this run.
    operation = "initial"
    stage = "admission"
    claimed = paid_started = False
    try:
        with obs.substep("admission") as span:
            if not paid_work_allowed():
                span.outcome("refused", reason_code="paused")
                return _fail_unpaid(table, review_id, "paused", operation)
            if review.get("inputKey") != f"jobs/{review_id}/submission.json":
                span.outcome("refused", reason_code="invalid_submission")
                return _fail_unpaid(table, review_id, "invalid_submission", operation)
            table.update_item(
                Key={"reviewId": review_id},
                UpdateExpression="SET pipelineStarted = :yes",
                ConditionExpression="attribute_not_exists(pipelineStarted) AND inputDigest = :digest AND #s = :pending",
                ExpressionAttributeNames={"#s": "status"},
                ExpressionAttributeValues={
                    ":yes": True,
                    ":digest": review["inputDigest"],
                    ":pending": "pending",
                },
            )
            claimed = True
            submission = _read_json(s3, review["inputKey"])
            if request_digest(submission) != review["inputDigest"]:
                span.outcome("refused", reason_code="invalid_submission")
                return _fail_unpaid(table, review_id, "invalid_submission", operation)
        stage = _progress(table, review_id, "ingest")
        ingest = _stage(
            "ingest",
            {**submission, "report_bucket": bucket},
            lambda r: {
                "status": r.get("status"),
                "resources": r.get("resource_count"),
                "reason_code": r.get("code"),
            },
        )
        if ingest.get("status") == "rejected":
            code = ingest.get("code")
            if code not in {
                "malformed_configuration",
                "resource_limit_exceeded",
                "scope_manifest_required",
            }:
                code = "invalid_archive"
            return _fail_unpaid(table, review_id, code, operation, ingest.get("scope_failure"))
        if ingest.get("status") == "blocked":
            paid_started = True
            # Guardrails, which is billed, has already run.
            return _fail(table, review_id, "input_blocked")
        if ingest.get("status") != "parsed":
            return _fail(table, review_id, "internal_error")
        scanner = _stage(
            "scan",
            {
                "review_id": review_id,
                "archive_s3_key": submission["archive_s3_key"],
                "archive_s3_version": submission["archive_s3_version"],
                "report_bucket": bucket,
            },
            lambda r: {
                "scanner_status": r.get("status"),
                "scanner_results": _count(r.get("results")),
            },
        )
        stage = _progress(table, review_id, "rule_engine")
        rules = _stage(
            "rule_engine",
            {
                "review_id": review_id,
                "parsed_s3_key": ingest["parsed_s3_key"],
                "report_bucket": bucket,
                "scanner": scanner,
            },
            lambda r: {
                "findings_out": _count(r.get("findings")),
                "unverified": _count(r.get("unverified_findings")),
            },
        )
        with obs.substep("preview"):
            _save_preview_diagram(s3, table, review_id, rules.get("architecture"))
        state = {
            "submission": submission,
            "ingest": ingest,
            "rules": rules,
            "workload_brief": submission["workload_brief"],
            "baseline_answers": submission["baseline_answers"],
        }
        if not review_is_live(table.get_item({"reviewId": review_id}, consistent=True) or {}):
            obs.review_note(reason_code="review_expired")
            return {"status": "failed"}
        stage = _progress(table, review_id, "reasoning")
        rules = state["rules"]
        model_unavailable = False
        agent_wait = _agent_read_timeout(context)
        # P0 review scope: whether the model could have received the summary.
        # Set to "unknown" before invoking: once the call starts, a failure
        # does not prove nothing was sent.
        model_outcome = "not_invoked"
        budget_reason = None
        screen_reason = None
        runtime_payload = None
        budget_fallback = False
        if agent_wait is not None:
            with obs.substep("budget_envelope") as span:
                try:
                    runtime_payload = prepare_operation(
                        review,
                        rules.get("review_scope"),
                        {
                            "review_id": review_id,
                            "workload_brief": state["workload_brief"],
                            "baseline_answers": state["baseline_answers"],
                            "retrieval_query": state["submission"]["retrieval_query"],
                            "rule_findings": rules["findings"],
                            "deterministic_rule_version": rules["rule_version"],
                            "terraform_resources": rules.get("resource_summary", {}),
                            "analysis_seconds": min(400, agent_wait - 10),
                        },
                        operation="initial",
                        job_id=review_id,
                    )
                    reservation = operation_reservation(runtime_payload)
                    envelope = _request_envelope(runtime_payload, reservation)
                    record_request_envelope(runtime_payload, envelope)
                except RequestBudgetExceeded as exc:
                    # The cause's class name only: its message can echo input.
                    obs.event(
                        "review_budget_refused",
                        code=exc.code,
                        cause=type(exc.__cause__).__name__ if exc.__cause__ else None,
                        reservation=locals().get("reservation"),
                    )
                    if exc.code not in {"token_count_unavailable", "analysis_cost_limit_exceeded"}:
                        span.outcome("refused", reason_code=exc.code)
                        return _fail_unpaid(table, review_id, exc.code, operation)
                    span.outcome("fallback", reason_code=exc.code)
                    budget_fallback = model_unavailable = True
                    budget_reason = exc.code
                    agent = {"status": "complete", "findings": rules["findings"]}
                except AdmissionDenied as exc:
                    span.outcome("refused", reason_code=exc.code)
                    return _fail_unpaid(table, review_id, exc.code, operation)
            if not budget_fallback:
                # From this point a screen may have billed. Never refund on error.
                paid_started = True
                with obs.substep("input_screen") as span:
                    try:
                        verdict = screen_review(runtime_payload)
                        allowed = bool(verdict)
                    except Exception as exc:  # noqa: BLE001 - no reasoning without a completed screen
                        allowed = False
                        screen_reason = "input_screen_unavailable"
                        span.outcome("failed", reason_code=screen_reason, **obs.error_fields(exc))
                    else:
                        filters = list(getattr(verdict, "filters", ()) or ())
                        decision = {"stage": "pre_retrieval", "allowed": allowed}
                        if filters:
                            # Filter type names only. The audit row keeps
                            # them; the public report never does.
                            decision["filters"] = filters
                        state["ingest"]["guardrails_decisions"] = [decision]
                        if not allowed:
                            span.outcome(
                                "blocked",
                                reason_code="input_screen_blocked",
                                guardrail_filters=filters,
                            )
                            obs.review_note(guardrail_filters=filters)
                if not allowed:
                    budget_fallback = model_unavailable = True
                    screen_reason = screen_reason or "input_screen_blocked"
                    agent = {"status": "complete", "findings": rules["findings"]}
        if not budget_fallback:
            with obs.substep("reasoning") as span:
                try:
                    agent_wait = _agent_read_timeout(context)
                    if agent_wait is None:
                        raise TimeoutError("not enough Lambda time left for the model")
                    model_outcome = "unknown"
                    agent = AgentCoreRuntimeClient(
                        agent_runtime_arn=os.environ["AGENTCORE_RUNTIME_ARN"],
                        read_timeout_seconds=agent_wait,
                    ).invoke(
                        payload=runtime_payload,
                        runtime_session_id=f"archibrief-review-session-{review_id}-0",
                    )
                    if agent.get("status") == "admission_denied":
                        # Log why, so a denied paid call is never silent again.
                        obs.event("runtime_admission_denied", code=agent.get("code"))
                        code = agent.get("code") or "analysis_budget_unavailable"
                        span.outcome("refused", reason_code=code, model_outcome=model_outcome)
                        # Keep the runtime's own reason (for example
                        # analysis_budget_unavailable) instead of a scope message.
                        return _fail(table, review_id, code)
                    model_outcome = agent.get("model_outcome", "completed")
                    budget_reason = agent.get("budget_reason")
                    span.outcome(
                        "ok",
                        model_outcome=model_outcome,
                        model_id=agent.get("model_id") or MODEL_ID,
                        findings_out=_count(agent.get("findings")),
                        unverified=_count(agent.get("unverified_findings")),
                        disproved=_count(agent.get("disproved_findings")),
                        reason_code=budget_reason,
                    )
                except AdmissionDenied as exc:
                    span.outcome("refused", reason_code=exc.code)
                    return _fail(table, review_id, exc.code)
                except Exception as exc:  # noqa: BLE001 - any model failure falls back to the rules
                    # The rule and scanner findings are final before the model
                    # starts, so a model timeout or error still yields a report,
                    # marked as deterministic findings only, instead of nothing.
                    # Never retried: a second attempt would be a second paid call.
                    obs.event("reasoning_unavailable", kind=type(exc).__name__)
                    span.outcome(
                        "fallback",
                        reason_code="model_unavailable",
                        model_outcome=model_outcome,
                        **obs.error_fields(exc),
                    )
                    model_unavailable = True
                    agent = {"status": "complete", "findings": rules["findings"]}
        if agent.get("status") == "needs_clarification":
            # No field pauses any more (submit_review requires the
            # regulatory answer), so this would be a preflight policy bug.
            return _fail(table, review_id, "internal_error")
        stage = _progress(table, review_id, "validate")
        validated = _stage(
            "validate",
            {
                "review_id": review_id,
                "findings": agent["findings"],
                "unverified_findings": [
                    *rules.get("unverified_findings", []),
                    *agent.get("unverified_findings", []),
                ],
                "disproved_findings": agent.get("disproved_findings", []),
            },
            lambda r: {
                "findings_in": _count(agent.get("findings")),
                "findings_out": _count(r.get("valid_findings")),
                "rejected": r.get("rejected_count"),
                "unverified": _count(r.get("unverified_findings")),
            },
        )
        quality = build_analysis_quality(
            agent.get("model_output_counts"),
            agent["findings"],
            validated["valid_findings"],
            model_unavailable=model_unavailable,
            model_findings_capped=bool(agent.get("model_findings_capped")),
        )
        if budget_reason:
            quality["reason_codes"].append("request_budget_exceeded")
        if screen_reason:
            quality["outcome"] = "rules-only"
            quality["reason_codes"].remove("model_unavailable")
            quality["reason_codes"].append(screen_reason)
        if agent.get("retrieval_omitted_count"):
            quality["reason_codes"].append("evidence_budget_limited")
        verification = agent.get("additional_verification")
        if isinstance(verification, dict):
            quality["additional_verification"] = verification
            quality["reason_codes"].append(
                "additional_verification_checks"
                if verification.get("status") == "complete"
                else "additional_verification_incomplete"
            )
        stage = _progress(table, review_id, "audit")
        model_invoked = model_outcome != "not_invoked"
        _stage(
            "audit",
            {
                "review_id": review_id,
                "review_created_at": review["createdAt"],
                "baseline_answers": state["baseline_answers"],
                "guardrails_decisions": state["ingest"].get("guardrails_decisions", []),
                "deterministic_rule_version": rules["rule_version"],
                # The model this review's request was admitted for; None
                # when no model call was attempted.
                "model_id": (agent.get("model_id") or MODEL_ID) if model_invoked else None,
            },
        )
        review_scope = _final_scope(rules, model_outcome)
        stage = _progress(table, review_id, "finalize")
        _stage(
            "finalize",
            {
                "review_id": review_id,
                "findings": validated["valid_findings"],
                "unverified_findings": validated.get("unverified_findings", []),
                "disproved_findings": validated.get("disproved_findings", []),
                "analysis_quality": quality,
                "workload_brief": state["workload_brief"],
                "preflight_fields": agent.get("preflight_fields", {}),
                "defaults_version": agent.get("defaults_version"),
                "resource_count": state["ingest"].get("resource_count", 0),
                "terraform_resources": rules.get("resource_summary", {}),
                "architecture": rules.get("architecture"),
                "report_bucket": bucket,
                "reviews_table_name": os.environ["REVIEWS_TABLE_NAME"],
                **({"review_scope": review_scope} if review_scope is not None else {}),
            },
            lambda r: {"findings_in": _count(validated.get("valid_findings"))},
        )
        # rules_only: the report has rule findings only because the model was
        # skipped (budget, input screen) or failed.
        obs.review_note(
            outcome="rules_only" if model_unavailable else "published",
            reason_code=screen_reason
            or budget_reason
            or ("model_unavailable" if model_unavailable else None),
            quality_outcome=quality.get("outcome"),
            reason_codes=quality.get("reason_codes"),
            model_outcome=model_outcome,
            findings_out=_count(validated.get("valid_findings")),
            unverified=_count(validated.get("unverified_findings")),
            disproved=_count(validated.get("disproved_findings")),
        )
        return {"status": "complete"}
    except ClientError as exc:
        code = exc.response["Error"]["Code"]
        if code == "ConditionalCheckFailedException":
            return {"status": "in_progress"}
        # Error type and code only: a stage's message can echo its payload.
        obs.event("review_worker_failed", stage=stage, kind=type(exc).__name__, code=code)
        obs.review_note(error_type=type(exc).__name__, aws_error_code=code)
        return _fail(table, review_id, "internal_error")
    except Exception as exc:  # noqa: BLE001 - never put stage payloads/errors into workflow history
        obs.event("review_worker_failed", stage=stage, kind=type(exc).__name__)
        obs.review_note(error_type=type(exc).__name__)
        return _fail(table, review_id, "internal_error")

    finally:
        if claimed and not paid_started:
            try:
                release_operation(review_id, operation)
            except Exception as exc:  # noqa: BLE001 - cleanup must not hide the report result.
                obs.event("reservation_release_failed", kind=type(exc).__name__)
