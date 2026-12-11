import pytest

from backend.shared.obs import StepFailed

import backend.lambdas.audit.handler as handler_module
from backend.lambdas.audit.handler import (
    AuditTableNotConfigured,
    build_audit_entry,
    handler,
)


class _FakeDynamoDBClient:
    PUT_ITEMS: list = []

    def __init__(self, table_name: str):
        self.table_name = table_name

    def put_item(self, item: dict) -> None:
        # Mirror the AuditLog table's key schema (infra/modules/dynamodb).
        if "auditId" not in item:
            raise ValueError("Missing the key auditId in the item")
        _FakeDynamoDBClient.PUT_ITEMS.append((self.table_name, item))


@pytest.fixture(autouse=True)
def _fake_dynamodb(monkeypatch):
    _FakeDynamoDBClient.PUT_ITEMS = []
    monkeypatch.setattr(handler_module, "DynamoDBClient", _FakeDynamoDBClient)


def test_handler_writes_audit_row_to_configured_table(monkeypatch):
    monkeypatch.setenv("AUDIT_TABLE_NAME", "archibrief-dev-audit-log")
    result = handler({"review_id": "r-1", "baseline_answers": {"traffic": "low"}}, None)

    assert result["status"] == "recorded"
    [(table, item)] = _FakeDynamoDBClient.PUT_ITEMS
    assert table == "archibrief-dev-audit-log"
    assert item["auditId"] == result["audit_id"]
    assert item["reviewId"] == "r-1"
    assert item["baselineAnswers"] == {"traffic": "low"}


def test_handler_fails_instead_of_claiming_success_without_a_table(monkeypatch):
    # Without a table it must fail, not return "recorded" and write nothing.
    monkeypatch.delenv("AUDIT_TABLE_NAME", raising=False)
    # obs.step re-raises it by class name only (ADR-0068).
    with pytest.raises(StepFailed, match=AuditTableNotConfigured.__name__):
        handler({"review_id": "r-1"}, None)
    assert _FakeDynamoDBClient.PUT_ITEMS == []


def test_build_audit_entry_defaults_optional_fields():
    entry = build_audit_entry({"review_id": "r-2"})
    assert entry.baseline_answers == {}
    assert entry.guardrails_decisions == []
    assert entry.to_item()["reviewId"] == "r-2"


def test_audit_expiry_is_bound_to_the_original_workflow_creation():
    from backend.shared.retention import review_expires_at

    created = "2026-10-01T00:00:00Z"
    entry = build_audit_entry({"review_id": "r1", "review_created_at": created})
    assert entry.to_item()["ttl"] == review_expires_at({"createdAt": created})
