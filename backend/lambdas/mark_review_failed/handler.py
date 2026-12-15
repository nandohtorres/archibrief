"""ArchiBrief Lambda: mark-review-failed.

Triggered by EventBridge on the review state machine's "Execution Status
Change" events (FAILED / TIMED_OUT / ABORTED), so a dead run doesn't stay
"pending" forever, indistinguishable from a slow one. One listener covers
every failure path (Fail states, uncaught Lambda errors, timeouts, manual
aborts) without a Catch on every state.

Writes only a short public failure code, never the raw error or cause
(those can carry internal stage names, paths, or input fragments; they
stay in the execution history for debugging).
"""

from __future__ import annotations

import json
import os
from datetime import UTC, datetime
from typing import Any

import boto3
from botocore.exceptions import ClientError

from backend.shared import obs

# Step Functions error name -> public failure code the frontend maps to a
# friendly message. Anything unlisted is "internal_error".
FAILURE_CODES: dict[str, str] = {
    "IngestRejected": "invalid_archive",
    "IngestBlocked": "input_blocked",
    "KillSwitchActive": "paused",
    "AgentInvocationTimedOut": "timed_out",
    "States.Timeout": "timed_out",
    "ClarificationTimedOut": "clarification_expired",
    "ClarificationLimitReached": "clarification_limit",
}

_TERMINAL_FAILURE_STATUSES = {"FAILED", "TIMED_OUT", "ABORTED"}


def failure_code_for(status: str, error: str | None) -> str:
    if status == "TIMED_OUT":
        return "timed_out"
    if status == "ABORTED":
        return "cancelled"
    return FAILURE_CODES.get(error or "", "internal_error")


def _review_id_from(detail: dict[str, Any]) -> str | None:
    try:
        review_id = json.loads(detail.get("input") or "{}").get("review_id")
    except (json.JSONDecodeError, AttributeError):
        return None
    return review_id if isinstance(review_id, str) and review_id else None


def _exit_fields(result: object) -> dict:
    updated = isinstance(result, dict) and result.get("updated") is True
    return {"outcome": "ok" if updated else "skipped"}


@obs.step("mark_review_failed", result_fields=_exit_fields)
def handler(event: dict, _context: object, table: Any | None = None) -> dict:
    detail = event.get("detail") or {}
    status = detail.get("status")
    # The execution's status only; never its error or cause text.
    obs.note(status=status if status in _TERMINAL_FAILURE_STATUSES else "other")
    if status not in _TERMINAL_FAILURE_STATUSES:
        obs.note(reason_code="ignored_status")
        return {"updated": False, "reason": f"ignored status {status!r}"}

    review_id = _review_id_from(detail)
    if review_id is None:
        obs.event("mark_failed_no_review_id", status=status)
        obs.note(reason_code="no_review_id")
        return {"updated": False, "reason": "no review_id in execution input"}
    obs.bind(review_id=review_id, execution_name=f"review-{review_id}")

    code = failure_code_for(status, detail.get("error"))
    table = table or boto3.resource("dynamodb").Table(os.environ["REVIEWS_TABLE_NAME"])
    try:
        # Only an existing, not-yet-complete review is marked: never
        # overwrite a finished report, never create a stray item.
        table.update_item(
            Key={"reviewId": review_id},
            UpdateExpression="SET #status = :failed, failureCode = :code, failedAt = :at",
            ConditionExpression="attribute_exists(reviewId) AND #status <> :complete AND #status <> :failed",
            ExpressionAttributeNames={"#status": "status"},
            ExpressionAttributeValues={
                ":failed": "failed",
                ":code": code,
                ":at": datetime.now(UTC).isoformat(),
                ":complete": "complete",
            },
        )
    except ClientError as exc:
        if exc.response.get("Error", {}).get("Code") == "ConditionalCheckFailedException":
            # The worker already finished this review (and wrote its own
            # review.finished line), or it no longer exists.
            obs.note(reason_code="already_final")
            return {"updated": False, "reason": "review missing or already complete"}
        raise

    obs.event("review_marked_failed", code=code)
    # The execution itself died (timeout, crash, abort): this is the only
    # review.finished line this review gets.
    obs.review_finished(outcome="failed", reason_code=code, status=status)
    obs.note(reason_code=code)
    return {"updated": True, "review_id": review_id, "failure_code": code}
