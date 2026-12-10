from datetime import UTC, datetime
from types import SimpleNamespace

import boto3
import pytest
from moto import mock_aws

from backend.shared import admission
from backend.shared.admission import (
    AdmissionDenied,
    release_operation,
    reserve_operation,
)
from backend.shared.clients import DynamoDBClient


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    clock = SimpleNamespace(now=datetime(2026, 12, 31, 23, 59, 59, tzinfo=UTC).timestamp())
    monkeypatch.setattr(admission, "time", SimpleNamespace(time=lambda: clock.now))
    return clock


@pytest.fixture
def counters(monkeypatch):
    with mock_aws():
        monkeypatch.setenv("USAGE_COUNTERS_TABLE_NAME", "paid-counters")
        monkeypatch.setenv("AWS_DEFAULT_REGION", "us-east-1")
        table = boto3.resource("dynamodb").create_table(
            TableName="paid-counters",
            KeySchema=[{"AttributeName": "counterKey", "KeyType": "HASH"}],
            AttributeDefinitions=[
                {"AttributeName": "counterKey", "AttributeType": "S"}
            ],
            BillingMode="PAY_PER_REQUEST",
        )
        yield table


def _review(name="r1", visitor="v1"):
    now = admission.time.time()
    return {"reviewId": name, "visitorKey": visitor, "ttl": int(now) + 3600,
            "createdAt": datetime.fromtimestamp(now, UTC).isoformat()}


def test_replay_does_not_spend_again_and_changed_payload_conflicts(counters):
    assert reserve_operation(_review(), "initial", {"input": "a"}, 400000)
    before = counters.scan()["Items"]
    assert not reserve_operation(_review(), "initial", {"input": "a"}, 400000)
    assert counters.scan()["Items"] == before
    with pytest.raises(AdmissionDenied, match="operation_conflict"):
        reserve_operation(_review(), "initial", {"input": "b"}, 400000)


def test_global_budget_is_shared_across_reviews_visitors_and_paid_paths(counters):
    reserve_operation(_review(), "initial", {}, 400000)
    reserve_operation(_review("r2", "v2"), "deeper:f1", {}, 400000)
    with pytest.raises(AdmissionDenied):
        reserve_operation(_review("r3", "v3"), "clarify:token", {}, 400000)
    assert (
        len(counters.scan()["Items"]) == 8
    )  # 2 claims, month, global, 2 visitors, 2 reviews


def test_stale_preliminary_reads_cannot_overdraw_the_last_slot(counters, monkeypatch):
    # Model four callers whose preliminary operation reads all missed. The
    # service conditions, rather than those reads, must enforce the final slot.
    # Moto is not concurrency-safe; actual parallel AWS testing remains required.
    monkeypatch.setattr(DynamoDBClient, "get_item", lambda *a, **k: None)
    monkeypatch.setenv("PAID_DAILY_MAX_REQUESTS", "1")
    admitted = 0
    for number in range(4):
        try:
            reserve_operation(_review(f"r{number}", f"v{number}"), "initial", {}, 1)
            admitted += 1
        except AdmissionDenied:
            pass
    assert admitted == 1
    global_counter = next(
        row
        for row in counters.scan()["Items"]
        if row["counterKey"].startswith("paid#global")
    )
    assert global_counter["requests"] == 1
    assert global_counter["spent"] == 1


def test_zero_limits_and_expired_reviews_fail_before_any_reservation(
    counters, monkeypatch
):
    monkeypatch.setenv("PAID_REVIEW_MAX_REQUESTS", "0")
    with pytest.raises(AdmissionDenied):
        reserve_operation(_review(), "initial", {}, 1)
    with pytest.raises(AdmissionDenied):
        reserve_operation({**_review(), "ttl": 1}, "initial", {}, 1)
    assert counters.scan()["Items"] == []


def test_release_gives_the_reservation_back_once_and_keeps_the_claim(counters, clock):
    reserve_operation(_review(), "initial", {"input": "a"}, 400000)
    clock.now += 1
    assert release_operation("r1", "initial")
    assert not release_operation("r1", "initial")
    for row in counters.scan()["Items"]:
        if row["counterKey"].startswith("paid#"):
            assert row["spent"] == 0
            assert row["requests"] == 0
    # The claim stays, so the same operation is never dispatched as new.
    with pytest.raises(AdmissionDenied, match="operation_released"):
        reserve_operation(_review(), "initial", {"input": "a"}, 400000)
    assert not release_operation("r1", "missing")


def test_release_is_a_no_op_for_claims_written_before_release_existed(counters):
    counters.put_item(
        Item={"counterKey": "operation#r1#initial", "cost": 400000, "day": "x"}
    )
    assert not release_operation("r1", "initial")
    assert (
        "released"
        not in counters.get_item(Key={"counterKey": "operation#r1#initial"})["Item"]
    )


def test_release_leaves_the_claim_unreleased_if_a_counter_expired(counters):
    reserve_operation(_review(), "initial", {}, 400000)
    expired = next(
        row["counterKey"]
        for row in counters.scan()["Items"]
        if row["counterKey"].startswith("paid#global")
    )
    counters.update_item(Key={"counterKey": expired}, UpdateExpression="SET #ttl = :ttl",
                         ExpressionAttributeNames={"#ttl": "ttl"},
                         ExpressionAttributeValues={":ttl": int(admission.time.time())})
    assert not release_operation("r1", "initial")
    claim = counters.get_item(Key={"counterKey": "operation#r1#initial"})["Item"]
    assert "released" not in claim


def test_every_reservation_uses_the_global_visitor_and_review_scopes(counters):
    reserve_operation(_review(), "initial", {}, 400000)
    keys = {row["counterKey"].split("#")[1] for row in counters.scan()["Items"]}
    assert keys == {"r1", "month", "global", "visitor", "review"}


def test_monthly_ceiling_refuses_paid_work_once_the_month_is_spent(
    counters, monkeypatch
):
    monkeypatch.setenv("PAID_MONTHLY_BUDGET_MICRO_USD", "800000")
    reserve_operation(_review(), "initial", {}, 400000)
    reserve_operation(_review("r2", "v2"), "initial", {}, 399999)
    # Day, visitor and review allowances all have room; only the month is full.
    with pytest.raises(AdmissionDenied, match="paid_limit_reached"):
        reserve_operation(_review("r3", "v3"), "initial", {}, 400000)
    month = admission.budget_day(admission.time.time())[:6]
    row = counters.get_item(Key={"counterKey": f"paid#month#{month}"})["Item"]
    assert row["spent"] == 799999


def test_release_gives_the_month_its_reservation_back(counters):
    reserve_operation(_review(), "initial", {}, 400000)
    assert release_operation("r1", "initial")
    month = admission.budget_day(admission.time.time())[:6]
    row = counters.get_item(Key={"counterKey": f"paid#month#{month}"})["Item"]
    assert row["spent"] == 0


@pytest.mark.parametrize("scope", ["MONTHLY", "DAILY", "VISITOR", "REVIEW"])
@pytest.mark.parametrize("extra", [0, 1])
def test_each_scope_refuses_at_or_above_cap(counters, monkeypatch, scope, extra):
    monkeypatch.setenv(f"PAID_{scope}_BUDGET_MICRO_USD", "100")
    review = _review()
    assert reserve_operation(review, "initial", {}, 60)
    with pytest.raises(AdmissionDenied, match="paid_limit_reached"):
        reserve_operation(review, "deeper:one", {}, 40 + extra)
    assert reserve_operation(review, "deeper:one", {}, 39)


def test_post_midnight_replay_and_new_dispatch_stay_in_original_day(counters, clock):
    review = _review()
    assert reserve_operation(review, "initial", {}, 40)
    clock.now += 1
    assert not reserve_operation(review, "initial", {}, 40)
    assert reserve_operation(review, "deeper:one", {}, 10)
    assert counters.get_item(Key={"counterKey": "paid#global#20261231"})["Item"]["spent"] == 50
    assert counters.get_item(Key={"counterKey": "paid#month#202612"})["Item"]["spent"] == 50
    assert not any("202701" in row["counterKey"] for row in counters.scan()["Items"])
    clock.now += 172800
    with pytest.raises(AdmissionDenied):
        reserve_operation({**review, "ttl": int(clock.now) + 3600}, "deeper:two", {}, 10)


def test_review_conflict_retries_same_reservation_once_and_charges_once(counters, monkeypatch):
    from backend.shared.clients import DynamoDBTransactionClient, TransactionCanceled

    attempts, delays = [], []
    write = DynamoDBTransactionClient.transact_write
    monkeypatch.setattr(admission.time, "sleep", delays.append, raising=False)

    def conflict_once(client, actions):
        attempts.append(actions)
        if len(attempts) == 1:
            raise TransactionCanceled(["None", "None", "TransactionConflict", "None", "None"])
        write(client, actions)

    monkeypatch.setattr(DynamoDBTransactionClient, "transact_write", conflict_once)
    assert reserve_operation(_review(), "initial", {"input": "a"}, 450000)
    assert len(attempts) == 2 and attempts[0] is attempts[1]
    assert len(delays) == 1 and 0 < delays[0] <= 0.04
    global_counter = counters.get_item(Key={"counterKey": "paid#global#20261231"})["Item"]
    assert global_counter["spent"] == 450000
    assert global_counter["requests"] == 1


@pytest.mark.parametrize(
    "reason,expected,attempt_count",
    [
        ("TransactionConflict", "admission_busy", 3),
        ("ConditionalCheckFailed", "paid_limit_reached", 1),
        ("Unknown", "admission_unavailable", 1),
    ],
)
def test_failed_transaction_does_not_charge_or_confuse_quota(
    counters, monkeypatch, reason, expected, attempt_count
):
    from backend.shared.clients import DynamoDBTransactionClient, TransactionCanceled

    attempts = []
    monkeypatch.setattr(admission.time, "sleep", lambda _delay: None, raising=False)

    def fail(client, actions):
        attempts.append(actions)
        raise TransactionCanceled(["None", "None", reason, "None", "None"])

    monkeypatch.setattr(DynamoDBTransactionClient, "transact_write", fail)
    with pytest.raises(AdmissionDenied, match=expected):
        reserve_operation(_review(), "initial", {}, 450000)
    assert len(attempts) == attempt_count
    assert counters.scan()["Items"] == []
