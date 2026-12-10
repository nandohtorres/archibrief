"""Atomic estimated-cost admission shared by every paid review path.

Reservations are conservative estimates, not an AWS billing ceiling. Ambiguous
failures retain their allowance; a failure known to happen before any paid call
can release it (release_operation). The caller supplies an idempotent claim in
the same transaction; no paid work may happen before that transaction succeeds.
"""

from __future__ import annotations

import hashlib
import json
import os
import random
import time
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any

from botocore.exceptions import BotoCoreError, ClientError

from backend.shared.clients import DynamoDBClient, DynamoDBTransactionClient, TransactionCanceled
from backend.shared.retention import review_expires_at, review_is_live


class AdmissionDenied(Exception):
    def __init__(self, code: str = "paid_limit_reached"):
        self.code = code
        super().__init__(code)


def admission_response_status(code: str) -> int:
    if code in {"admission_busy", "admission_unavailable", "challenge_unavailable"}:
        return 503
    if code.startswith("operation_"):
        return 409
    if code == "upload_expired":
        return 410
    if code in {"public_access_closed", "challenge_required", "challenge_rejected"}:
        return 403
    return 429


def write_reservation(actions: list[dict]) -> None:
    """Retry a known rollback caused only by concurrent counter writes."""
    transactions = DynamoDBTransactionClient()
    for delay in (0, 0.04, 0.12):
        if delay:
            time.sleep(random.uniform(delay / 2, delay))
        try:
            transactions.transact_write(actions)
            return
        except TransactionCanceled as exc:
            if set(exc.reasons) - {"None"} != {"TransactionConflict"}:
                raise
        except (BotoCoreError, ClientError):
            raise AdmissionDenied("admission_unavailable") from None
    raise AdmissionDenied("admission_busy")


def positive_setting(name: str, default: int) -> int:
    try:
        value = int(os.environ.get(name, default))
    except (TypeError, ValueError):
        raise AdmissionDenied("admission_unavailable") from None
    if value <= 0:
        raise AdmissionDenied("paid_limit_reached")
    return value


def request_digest(payload: Any) -> str:
    return hashlib.sha256(
        json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def budget_day(now: float) -> str:
    return datetime.fromtimestamp(now, UTC).strftime("%Y%m%d")


def review_budget_day(review: dict, now: float, table: DynamoDBClient) -> str:
    """Anchor later paid work to the day the initial review was reserved."""
    try:
        claim = table.get_item(
            {"counterKey": f"operation#{review['reviewId']}#initial"}, consistent=True
        )
        day = (claim or {}).get("day")
        # Older saved reviews can predate stored reservation days.
        if day is None:
            created = datetime.fromisoformat(review["createdAt"])
            if created.tzinfo is None:
                raise ValueError("review date has no timezone")
            day = budget_day(created.timestamp())
        if datetime.strptime(day, "%Y%m%d").replace(tzinfo=UTC).strftime(
            "%Y%m%d"
        ) != day or day > budget_day(now):
            raise ValueError("invalid review budget day")
    except (BotoCoreError, ClientError, KeyError, TypeError, ValueError, OverflowError):
        raise AdmissionDenied("admission_unavailable") from None
    return day


def budget_actions(
    review: dict,
    cost: int,
    *,
    count_request: bool = True,
    now: float | None = None,
    table_name: str | None = None,
    day: str | None = None,
) -> list[dict]:
    """Conditional updates; append to the transaction containing the operation claim."""
    now = time.time() if now is None else now
    if not review_is_live(review, now) or type(cost) is not int or cost <= 0:
        raise AdmissionDenied("review_not_found")
    table_name = table_name or os.environ.get("USAGE_COUNTERS_TABLE_NAME")
    if not table_name:
        raise AdmissionDenied("admission_unavailable")
    today = budget_day(now)
    day = today if day is None else day
    visitor = review.get("visitorKey", "legacy")
    actions = []
    for key, budget_name, default_budget, count_name, default_count, expiry in _public_scopes(
        review, visitor, day, now
    ):
        budget = positive_setting(budget_name, default_budget)
        if cost >= budget:
            raise AdmissionDenied()
        condition = (
            "attribute_not_exists(counterKey) OR (spent >= :zero AND spent < :room AND #ttl > :now)"
        )
        values = {
            ":zero": 0,
            ":cost": cost,
            ":room": budget - cost,
            ":ttl": expiry,
            ":now": int(now),
        }
        if day != today:
            # Never recreate an expired accounting period for a review.
            condition = "spent >= :zero AND spent < :room AND #ttl > :now"
        update = "SET spent = if_not_exists(spent, :zero) + :cost, #ttl = if_not_exists(#ttl, :ttl)"
        if count_request:
            maximum = positive_setting(count_name, default_count)
            condition += " AND (attribute_not_exists(requests) OR requests < :maximum)"
            update += ", requests = if_not_exists(requests, :zero) + :one"
            values.update({":one": 1, ":maximum": maximum})
        actions.append(
            {
                "Update": {
                    "TableName": table_name,
                    "Key": {"counterKey": key},
                    "UpdateExpression": update,
                    "ConditionExpression": condition,
                    "ExpressionAttributeNames": {"#ttl": "ttl"},
                    "ExpressionAttributeValues": values,
                }
            }
        )
    return actions


def _public_scopes(review: dict, visitor: str, day: str, now: float) -> list[tuple]:
    return [
        # The month's hard ceiling on reserved spend, across every paid path.
        # Kept 40 days so it outlives the UTC month it counts.
        (
            f"paid#month#{day[:6]}",
            "PAID_MONTHLY_BUDGET_MICRO_USD",
            75_000_000,
            "PAID_MONTHLY_MAX_REQUESTS",
            1000,
            int(now) + 3456000,
        ),
        (
            f"paid#global#{day}",
            "PAID_DAILY_BUDGET_MICRO_USD",
            1_000_000,
            "PAID_DAILY_MAX_REQUESTS",
            100,
            int(now) + 172800,
        ),
        (
            f"paid#visitor#{visitor}#{day}",
            "PAID_VISITOR_BUDGET_MICRO_USD",
            1_000_000,
            "PAID_VISITOR_MAX_REQUESTS",
            30,
            int(now) + 172800,
        ),
        (
            f"paid#review#{review['reviewId']}",
            "PAID_REVIEW_BUDGET_MICRO_USD",
            1_000_000,
            "PAID_REVIEW_MAX_REQUESTS",
            20,
            review_expires_at(review),
        ),
    ]


def reserve_operation(review: dict, operation: str, payload: Any, cost: int) -> bool:
    """True for a new claim; False for a digest-identical retry. No automatic refund.

    Retrying an existing claim is permitted only for intrinsically idempotent
    dispatch (same Standard execution name/input or the same one-use task token).
    Other callers must serve their saved result or return in-progress.
    """
    table_name = os.environ.get("USAGE_COUNTERS_TABLE_NAME")
    now = time.time()
    if not table_name or not review_is_live(review, now):
        raise AdmissionDenied("admission_unavailable")
    key = {"counterKey": f"operation#{review['reviewId']}#{operation}"}
    digest = request_digest(payload)
    table = DynamoDBClient(table_name=table_name)
    try:
        existing = table.get_item(key, consistent=True)
    except (BotoCoreError, ClientError):
        raise AdmissionDenied("admission_unavailable") from None
    if existing:
        if existing.get("digest") != digest:
            raise AdmissionDenied("operation_conflict")
        if existing.get("released"):
            raise AdmissionDenied("operation_released")
        if not receipt_funding_live(table, existing, now):
            raise AdmissionDenied("operation_expired")
        return False
    day = budget_day(now) if operation == "initial" else review_budget_day(review, now, table)
    budget = budget_actions(review, cost, now=now, table_name=table_name, day=day)
    actions = [
        {
            "Put": {
                "TableName": table_name,
                "Item": {
                    **key,
                    "digest": digest,
                    "day": day,
                    "ttl": review_expires_at(review),
                    "cost": cost,
                    # What release_operation must give back.
                    "counterKeys": [a["Update"]["Key"]["counterKey"] for a in budget],
                    "requestKeys": [
                        a["Update"]["Key"]["counterKey"]
                        for a in budget
                        if ":one" in a["Update"]["ExpressionAttributeValues"]
                    ],
                },
                "ConditionExpression": "attribute_not_exists(counterKey)",
            }
        },
        *budget,
    ]
    try:
        write_reservation(actions)
    except TransactionCanceled as exc:
        if exc.reasons and exc.reasons[0] == "ConditionalCheckFailed":
            raise AdmissionDenied("operation_in_progress") from None
        if "ConditionalCheckFailed" in exc.reasons[1:]:
            raise AdmissionDenied("paid_limit_reached") from None
        raise AdmissionDenied("admission_unavailable") from None
    return True


def receipt_funding_live(table: DynamoDBClient, receipt: dict, now: float) -> bool:
    ttl = receipt.get("ttl")
    cost = receipt.get("cost")
    if (
        type(ttl) not in (int, Decimal)
        or not ttl > now
        or type(cost) not in (int, Decimal)
        or not cost > 0
    ):
        return False
    day = receipt.get("day")
    if day is None:
        # Legacy receipts used the operation TTL before recording a day.
        return True
    keys = receipt.get("counterKeys")
    if not isinstance(keys, list) or len(keys) != 4 or any(not isinstance(k, str) for k in keys):
        return False
    if len(set(keys)) != 4:
        return False
    try:
        for key in keys:
            counter = table.get_item({"counterKey": key}, consistent=True) or {}
            if counter.get("ttl", 0) <= now or counter.get("spent", 0) < cost:
                return False
    except (BotoCoreError, ClientError, TypeError, ArithmeticError):
        return False
    return True


def release_operation(review_id: str, operation: str) -> bool:
    """Give back a claim's reservation, at most once.

    Only for failures known to happen before any paid call (paused, rejected
    input). The claim itself stays, so the operation can't be
    dispatched again. True if this call released it.
    """
    table_name = os.environ.get("USAGE_COUNTERS_TABLE_NAME")
    if not table_name:
        return False
    key = {"counterKey": f"operation#{review_id}#{operation}"}
    try:
        claim = DynamoDBClient(table_name=table_name).get_item(key, consistent=True)
    except (BotoCoreError, ClientError):
        return False
    if not claim or claim.get("released"):
        return False
    cost = claim.get("cost")
    keys = claim.get("counterKeys")
    request_keys = claim.get("requestKeys", [])
    if (
        type(cost) not in (int, Decimal)
        or not 0 < cost
        or int(cost) != cost
        or not isinstance(keys, list)
        or len(keys) != 4
        or not isinstance(request_keys, list)
        or any(not isinstance(key, str) for key in [*keys, *request_keys])
        or len(set(keys)) != 4
        or not set(request_keys) <= set(keys)
    ):
        return False
    now = int(time.time())
    actions: list[dict] = [
        {
            "Update": {
                "TableName": table_name,
                "Key": key,
                "UpdateExpression": "SET released = :yes",
                "ConditionExpression": (
                    "attribute_exists(counterKey) AND attribute_not_exists(released) "
                    "AND attribute_not_exists(screen_status) AND #ttl > :now AND cost = :cost"
                ),
                "ExpressionAttributeNames": {"#ttl": "ttl"},
                "ExpressionAttributeValues": {":yes": True, ":now": now, ":cost": cost},
            }
        }
    ]
    for counter in keys:
        update = "SET spent = spent - :cost"
        condition = "spent >= :cost AND #ttl > :now"
        values: dict[str, Any] = {":cost": cost, ":now": now}
        if counter in request_keys:
            update += ", requests = requests - :one"
            values[":one"] = 1
            condition += " AND requests >= :one"
        actions.append(
            {
                "Update": {
                    "TableName": table_name,
                    "Key": {"counterKey": counter},
                    "UpdateExpression": update,
                    "ConditionExpression": condition,
                    "ExpressionAttributeNames": {"#ttl": "ttl"},
                    "ExpressionAttributeValues": values,
                }
            }
        )
    try:
        DynamoDBTransactionClient().transact_write(actions)
    except (TransactionCanceled, BotoCoreError, ClientError):
        return False
    return True
