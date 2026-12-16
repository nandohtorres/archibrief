"""api_handler's step logs (ADR-0068): status and error code, never a body."""

from __future__ import annotations

import json

import pytest

from backend.lambdas.get_review import handler as get_review
from backend.lambdas.submit_review import handler as submit_review
from backend.shared.http import api_handler
from backend.shared.obs import StepFailed

CANARY = "PRIVATE-CONTENT-CANARY"


def _lines(capsys) -> list[dict]:
    return [json.loads(line) for line in capsys.readouterr().out.splitlines()]


def _respond(status: int, body: dict):
    @api_handler
    def handler(event, context):
        return {"statusCode": status, "body": json.dumps(body)}

    return handler


def test_entry_and_exit_carry_status_and_error_code(capsys):
    _respond(409, {"error": "operation_conflict", "detail": CANARY})(
        {"body": json.dumps({"workload_brief": CANARY}), "headers": {}}, None
    )
    entry, exit_ = _lines(capsys)
    assert entry["event"] == "step.entry"
    assert exit_["http_status"] == 409
    assert exit_["outcome"] == "refused"
    assert exit_["reason_code"] == "operation_conflict"
    assert CANARY not in json.dumps([entry, exit_])


def test_a_free_text_error_is_logged_as_invalid(capsys):
    # create-upload returns ValueError text, which could echo input.
    _respond(400, {"error": f"Expecting value: {CANARY}"})({"headers": {}}, None)
    exit_ = _lines(capsys)[-1]
    assert exit_["reason_code"] == "invalid"
    assert CANARY not in json.dumps(exit_)


def test_a_server_error_is_a_failure(capsys):
    _respond(503, {"error": "dispatch_unavailable"})({"headers": {}}, None)
    exit_ = _lines(capsys)[-1]
    assert exit_["outcome"] == "failed" and exit_["reason_code"] == "dispatch_unavailable"


def test_an_untrusted_origin_is_logged_by_code(monkeypatch, capsys):
    monkeypatch.setenv("CORS_ALLOWED_ORIGINS", '["https://archibrief.dev"]')
    _respond(200, {})({"headers": {"Origin": "https://evil.example"}}, None)
    exit_ = _lines(capsys)[-1]
    assert exit_["http_status"] == 403
    assert exit_["reason_code"] == "origin_not_allowed"
    assert "evil.example" not in json.dumps(exit_)


def test_get_review_logs_its_exit_only_and_validates_the_path_id(capsys):
    get_review.handler({"pathParameters": {"reviewId": ""}, "headers": {}}, None)
    (line,) = _lines(capsys)
    assert line["event"] == "step.exit" and line["step"] == "get_review"
    assert line["http_status"] == 400


def test_a_forged_path_id_is_logged_as_invalid(monkeypatch, capsys):
    monkeypatch.setenv("REVIEWS_TABLE_NAME", "reviews")

    def missing(*args, **kwargs):
        raise LookupError("no table in this test")

    monkeypatch.setattr(get_review, "DynamoDBClient", missing)
    with pytest.raises(StepFailed, match="LookupError"):
        get_review.handler({"pathParameters": {"reviewId": f'x" {CANARY}'}, "headers": {}}, None)
    (line,) = _lines(capsys)
    assert line["review_id"] == "invalid"
    assert line["outcome"] == "failed" and line["error_type"] == "LookupError"
    assert CANARY not in json.dumps(line)


def test_submit_review_never_logs_the_submission(capsys):
    body = {"review_id": "not-a-uuid", "workload_brief": CANARY, "terraform_repo_ref": CANARY}
    response = submit_review.handler({"body": json.dumps(body), "headers": {}}, None)
    assert response["statusCode"] == 400
    out = capsys.readouterr().out
    assert CANARY not in out
    exit_ = json.loads(out.splitlines()[-1])
    assert exit_["step"] == "submit_review"
    assert exit_["reason_code"] == "invalid_submission"
