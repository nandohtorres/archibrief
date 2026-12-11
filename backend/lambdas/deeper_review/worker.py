"""Identifier-only durable deeper jobs. No automatic retry of model calls."""

from __future__ import annotations

import json
import os
import time

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

from backend.agent.request_budget import prepare_envelope
from backend.lambdas.validate.handler import validate_findings
from backend.shared import obs
from backend.shared.admission import AdmissionDenied, release_operation
from backend.shared.analysis_quality import build_analysis_quality, public_analysis_quality
from backend.shared.clients import (
    AgentCoreRuntimeClient,
    DynamoDBClient,
    DynamoDBTransactionClient,
    S3Client,
)
from backend.shared.deeper_jobs import job_id_for, job_key, public_job
from backend.shared.kill_switch import paid_work_allowed
from backend.shared.model_request_budget import RequestBudgetExceeded
from backend.shared.models.finding import DepthLevel, Finding
from backend.shared.retention import review_expires_at, review_is_live
from backend.shared.review_screen import screen_review
from backend.shared.scope_admission import (
    eligible_parent,
    operation_reservation,
    prepare_operation,
    record_request_envelope,
)
from backend.shared.unverified import unverified_finding, unverified_findings

AGENT_READ_TIMEOUT_SECONDS = 300
# Kept back from the Lambda's remaining time to record the outcome.
POST_AGENT_RESERVE_SECONDS = 20
# Below this, a deeper model call can't finish, so the job fails cleanly
# instead of letting the Lambda time out mid-call.
MIN_AGENT_SECONDS = 90


def _request_envelope(payload: dict, reservation: int) -> dict:
    return prepare_envelope(
        payload,
        boto3.client(
            "bedrock-runtime",
            config=Config(
                connect_timeout=2,
                read_timeout=15,
                retries={"total_max_attempts": 1},
            ),
        ),
        reservation,
    )


def agent_read_timeout(context: object) -> int | None:
    """How long to wait for the runtime, or None when there isn't time."""
    remaining = getattr(context, "get_remaining_time_in_millis", None)
    if not callable(remaining):
        return AGENT_READ_TIMEOUT_SECONDS
    left = int(remaining() / 1000) - POST_AGENT_RESERVE_SECONDS
    if left < MIN_AGENT_SECONDS:
        return None
    return min(AGENT_READ_TIMEOUT_SECONDS, left)


def existing_result(
    table: DynamoDBClient, review_id: str, finding_id: str
) -> tuple[list[Finding], dict, bool]:
    items = table.query_all(
        KeyConditionExpression="reviewId = :rid",
        FilterExpression="parent_finding_id = :pid",
        ExpressionAttributeValues={":rid": review_id, ":pid": finding_id},
        ConsistentRead=True,
        Limit=50,
    )
    items = [item for item in items if review_is_live(item) and item.get("kind") != "deeper-job"]
    marker = next((item for item in items if item.get("kind") == "deeper-result"), None)
    records = [item for item in items if item.get("kind") != "deeper-result"]
    if marker:
        expected = set(marker["finding_ids"])
        records = [item for item in records if item.get("finding_id") in expected]
        if {item.get("finding_id") for item in records} != expected:
            raise ValueError("incomplete stored deeper result")
    findings = [Finding.model_validate(item) for item in records]
    if any(f.review_id != review_id or f.parent_finding_id != finding_id for f in findings):
        raise ValueError("invalid stored deeper context")
    return (
        findings,
        public_analysis_quality(
            (marker or (records[0] if records else {})).get("analysis_quality")
        ),
        marker is not None or bool(records),
    )


def _fail(table: DynamoDBClient, review_id: str, finding_id: str, job_id: str, code: str) -> dict:
    try:
        table.update_item(
            Key=job_key(review_id, finding_id),
            UpdateExpression="SET #s = :failed, failure_code = :code",
            ConditionExpression="job_id = :job AND (#s = :pending OR #s = :running)",
            ExpressionAttributeNames={"#s": "status"},
            ExpressionAttributeValues={
                ":job": job_id,
                ":pending": "pending",
                ":running": "running",
                ":failed": "failed",
                ":code": code,
            },
        )
    except ClientError as exc:
        if exc.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
    obs.note(reason_code=code)
    return {"status": "failed"}


def _exit_fields(result: object) -> dict:
    status = result.get("status") if isinstance(result, dict) else None
    return {"outcome": "failed" if status == "failed" else "ok", "status": status}


# Its own exceptions are fixed-message envelope checks (the catch-all below
# handles the rest), so no redaction is needed.
@obs.step("deeper_worker", result_fields=_exit_fields, redact_errors=False)
def run_job(event: dict, context: object) -> dict:
    if set(event) != {"review_id", "finding_id", "job_id", "phase"} or event["phase"] not in {
        "run",
        "fail",
    }:
        raise ValueError("invalid deeper job envelope")
    rid, fid, jid = event["review_id"], event["finding_id"], event["job_id"]
    if not all(
        isinstance(value, str) and 0 < len(value) <= 128 for value in (rid, fid, jid)
    ) or jid != job_id_for(rid, fid):
        raise ValueError("invalid deeper job identity")
    table = DynamoDBClient(table_name=os.environ["FINDINGS_TABLE_NAME"])
    job = table.get_item(job_key(rid, fid), consistent=True)
    if not job or job.get("job_id") != jid:
        return {"status": "failed"}
    if event["phase"] == "fail":
        return _fail(table, rid, fid, jid, "timed_out")
    if job["status"] in {"complete", "failed"}:
        return {"status": job["status"]}
    if public_job(job)["status"] == "failed":
        return _fail(table, rid, fid, jid, "timed_out")
    try:
        table.update_item(
            Key=job_key(rid, fid),
            UpdateExpression="SET #s = :running",
            ConditionExpression="job_id = :job AND #s = :pending AND deadline > :now",
            ExpressionAttributeNames={"#s": "status"},
            ExpressionAttributeValues={
                ":job": jid,
                ":pending": "pending",
                ":running": "running",
                ":now": int(time.time()),
            },
        )
    except ClientError as exc:
        if exc.response["Error"]["Code"] == "ConditionalCheckFailedException":
            return {"status": "in_progress"}
        raise
    paid_started = False
    try:
        review = DynamoDBClient(table_name=os.environ["REVIEWS_TABLE_NAME"]).get_item(
            {"reviewId": rid}, consistent=True
        )
        if not review or not review_is_live(review) or not paid_work_allowed():
            return _fail(table, rid, fid, jid, "unavailable")
        ledger = json.loads(
            S3Client(bucket=os.environ["REPORTS_BUCKET_NAME"]).get_object(review["reportS3Key"])
        )
        parent = next((f for f in ledger.get("findings", []) if f.get("finding_id") == fid), None)
        if parent is None or not ledger.get("workload_brief"):
            return _fail(table, rid, fid, jid, "invalid_context")
        eligible_parent(rid, ledger.get("review_scope"), review=review)
        agent_wait = agent_read_timeout(context)
        if agent_wait is None:
            return _fail(table, rid, fid, jid, "timed_out")
        payload = prepare_operation(
            review,
            ledger.get("review_scope"),
            {
                "mode": "deeper",
                "analysis_seconds": min(240, agent_wait - 10),
                "review_id": rid,
                "parent_finding_id": fid,
                "parent_finding": parent,
                "workload_brief": ledger["workload_brief"],
                "retrieval_query": f"{parent.get('category', '')}: {parent.get('finding', '')}",
                "terraform_resources": ledger.get("terraform_resources") or {},
                "preflight_fields": {
                    a["field"]: {
                        "value": a.get("value"),
                        "outcome": a.get("outcome"),
                        "is_assumption": a.get("outcome") == "assumption",
                    }
                    for a in ledger.get("baseline_answers") or []
                    if isinstance(a, dict) and isinstance(a.get("field"), str)
                },
                "corpus_version": parent.get("corpus_version", "unknown"),
                "deterministic_rule_version": parent.get("deterministic_rule_version"),
            },
            operation=f"deeper:{fid}",
            job_id=jid,
        )
        envelope = _request_envelope(payload, operation_reservation(payload))
        record_request_envelope(payload, envelope)
        paid_started = True
        with obs.substep("input_screen") as span:
            verdict = screen_review(payload)
            if not verdict:
                span.outcome(
                    "blocked",
                    reason_code="input_screen_blocked",
                    guardrail_filters=list(getattr(verdict, "filters", ()) or ()),
                )
        if not verdict:
            return _fail(table, rid, fid, jid, "input_blocked")
        agent_wait = agent_read_timeout(context)
        if agent_wait is None:
            return _fail(table, rid, fid, jid, "timed_out")
        with obs.substep("reasoning") as span:
            result = AgentCoreRuntimeClient(
                agent_runtime_arn=os.environ["AGENTCORE_RUNTIME_ARN"],
                read_timeout_seconds=agent_wait,
            ).invoke(
                payload=payload,
                runtime_session_id=f"archibrief-deeper-review-session-{jid}",
            )
            findings = result.get("findings") if isinstance(result, dict) else None
            span.outcome(
                "ok",
                model_outcome=result.get("model_outcome") if isinstance(result, dict) else None,
                findings_out=len(findings) if isinstance(findings, list) else None,
            )
        if result.get("status") == "admission_denied":
            return _fail(table, rid, fid, jid, "scope_manifest_required")
        if result.get("budget_reason"):
            return _fail(table, rid, fid, jid, result["budget_reason"])
        raw = result["findings"]
        valid, rejected = validate_findings(raw)
        unverified = unverified_findings(result.get("unverified_findings"))
        unverified.extend(
            unverified_finding(
                item["raw"],
                item.get("reason_code", "invalid_fields"),
                checks=[{"name": "format", "status": "failed"}],
            )
            for item in rejected
        )
        quality = build_analysis_quality(
            result.get("model_output_counts"),
            raw,
            [f.model_dump(mode="json") for f in valid],
            model_findings_capped=bool(result.get("model_findings_capped")),
        )
        if result.get("retrieval_omitted_count"):
            quality["reason_codes"].append("evidence_budget_limited")
        findings = [
            f.model_copy(
                update={"review_id": rid, "parent_finding_id": fid, "depth_level": DepthLevel.DEEP}
            )
            for f in valid
        ]
        # A transaction has room for 98 children plus its result marker and job.
        # Preserve overflow and colliding IDs without overwriting existing rows.
        publishable = []
        parent_ids = {p["finding_id"] for p in ledger["findings"]}
        for finding in findings:
            collision = finding.finding_id in parent_ids or finding.finding_id.startswith(
                ("JOB#", "RESULT#")
            )
            if collision or len(publishable) >= 98:
                unverified.append(
                    unverified_finding(
                        finding.model_dump(mode="json"),
                        "duplicate_finding" if collision else "model_limit",
                        checks=[
                            {"name": "duplicate" if collision else "limit", "status": "failed"}
                        ],
                    )
                )
            else:
                publishable.append(finding)
        findings = publishable
        now = int(time.time())
        if min(review_expires_at(review), int(job["deadline"])) <= now:
            return _fail(table, rid, fid, jid, "timed_out")
        ttl = review_expires_at(review)
        rows = [
            {
                "reviewId": rid,
                "findingId": f.finding_id,
                **f.model_dump(mode="json"),
                "ttl": ttl,
                "analysis_quality": quality,
            }
            for f in findings
        ]
        rows.append(
            {
                "reviewId": rid,
                "findingId": f"RESULT#{fid}",
                "kind": "deeper-result",
                "unverified_findings": unverified,
                "disproved_findings": unverified_findings(result.get("disproved_findings")),
                "parent_finding_id": fid,
                "finding_ids": [f.finding_id for f in findings],
                "analysis_quality": quality,
                "ttl": ttl,
            }
        )
        actions = [
            {"Put": {"TableName": os.environ["FINDINGS_TABLE_NAME"], "Item": row}} for row in rows
        ]
        actions.append(
            {
                "Update": {
                    "TableName": os.environ["FINDINGS_TABLE_NAME"],
                    "Key": job_key(rid, fid),
                    "UpdateExpression": "SET #s = :complete",
                    "ConditionExpression": "job_id = :job AND #s = :running AND deadline > :now AND #ttl > :now",
                    "ExpressionAttributeNames": {"#s": "status", "#ttl": "ttl"},
                    "ExpressionAttributeValues": {
                        ":job": jid,
                        ":running": "running",
                        ":complete": "complete",
                        ":now": now,
                    },
                }
            }
        )
        DynamoDBTransactionClient().transact_write(actions)
        return {"status": "complete"}
    except AdmissionDenied as exc:
        return _fail(table, rid, fid, jid, exc.code)
    except RequestBudgetExceeded as exc:
        return _fail(table, rid, fid, jid, exc.code)
    except Exception as exc:  # noqa: BLE001 - no payloads/errors in durable history
        failure = {"kind": type(exc).__name__}
        if isinstance(exc, ClientError):
            # The AWS error code only: a message can echo request content.
            failure["code"] = exc.response["Error"]["Code"]
        obs.event("deeper_job_failed", **failure)
        obs.note(**obs.error_fields(exc))
        return _fail(table, rid, fid, jid, "analysis_failed")

    finally:
        if not paid_started:
            try:
                release_operation(rid, f"deeper:{fid}")
            except Exception as exc:  # noqa: BLE001 - preserve the original job result.
                obs.event("reservation_release_failed", kind=type(exc).__name__)
