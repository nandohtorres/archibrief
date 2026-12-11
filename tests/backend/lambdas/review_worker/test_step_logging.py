"""The review worker's step logs (ADR-0068): every stage writes an entry and
an exit line, phase ``initial`` ends with exactly one review.finished line
on every path, child payloads carry ``_trace``, and no customer content or
exception message ever reaches the logs."""

from __future__ import annotations

import io
import json
from types import SimpleNamespace

import boto3
import pytest

from backend.lambdas.review_worker import handler as worker
from backend.shared.clients import GuardrailVerdict
from tests.backend.lambdas.review_worker.test_handler import prepared  # noqa: F401
from tests.backend.lambdas.submit_review.test_handler import env  # noqa: F401

# The submitted workload brief (tests/backend/lambdas/submit_review).
BRIEF_CANARY = "A payments API"
TERRAFORM_CANARY = "TERRAFORM-CANARY-5512"
MODEL_CANARY = "MODEL-OUTPUT-CANARY-9043"
ERROR_CANARY = "EXCEPTION-MESSAGE-CANARY-2208"
CANARIES = (BRIEF_CANARY, TERRAFORM_CANARY, MODEL_CANARY, ERROR_CANARY)
PIPELINE_STAGES = (
    "admission",
    "ingest",
    "scan",
    "rule_engine",
    "preview",
    "budget_envelope",
    "input_screen",
    "reasoning",
    "validate",
    "audit",
    "finalize",
)


def _lines(capsys) -> tuple[str, list[dict]]:
    out = capsys.readouterr().out
    return out, [json.loads(line) for line in out.splitlines()]


def _finished(lines: list[dict]) -> dict:
    (finished,) = [line for line in lines if line["event"] == "review.finished"]
    return finished


def _exits(lines: list[dict]) -> dict[str, dict]:
    return {line["step"]: line for line in lines if line["event"] == "step.exit"}


def test_a_published_review_logs_every_stage_and_one_finished_line(
    prepared,  # noqa: F811
    monkeypatch,
    capsys,
):
    review_id, _s3, calls, replies, _agent = prepared
    replies[0]["findings"] = []
    replies[0]["unverified_findings"] = [{"finding": MODEL_CANARY}]
    original = worker._invoke

    def stage(name, payload):
        result = original(name, payload)
        if name == "scan":
            # Scanner results quote the customer's Terraform.
            result = {"status": "complete", "results": [{"code": TERRAFORM_CANARY}]}
        return result

    monkeypatch.setattr(worker, "_invoke", stage)
    assert worker.handler({"review_id": review_id, "phase": "initial"}, None) == {
        "status": "complete"
    }
    out, lines = _lines(capsys)
    for canary in CANARIES:
        assert canary not in out
    entries = {line["step"] for line in lines if line["event"] == "step.entry"}
    exits = _exits(lines)
    for name in (*PIPELINE_STAGES, "review_worker"):
        assert name in entries, name
        assert name in exits, name
    assert all(line["review_id"] == review_id for line in lines)
    assert exits["reasoning"]["model_outcome"] == "completed"
    assert exits["reasoning"]["model_id"]
    finished = _finished(lines)
    assert finished["outcome"] == "published"
    assert finished["step"] == "review"
    assert set(PIPELINE_STAGES) <= set(finished["stage_ms"])
    assert isinstance(finished["duration_ms"], int)
    # The audit row now records which model the request was admitted for.
    audit_payload = dict(calls)["audit"]
    assert audit_payload["model_id"] == exits["reasoning"]["model_id"]


def test_a_blocked_input_names_the_filter_in_logs_and_audit_but_not_the_report(
    prepared,  # noqa: F811
    monkeypatch,
    capsys,
):
    from backend.shared.review_screen import screen_review

    review_id, s3, calls, _replies, agent_calls = prepared
    monkeypatch.setattr(
        worker,
        "screen_review",
        lambda payload: screen_review(
            payload,
            SimpleNamespace(
                assess=lambda *a, **kw: GuardrailVerdict(
                    blocked=True, filters=["PROMPT_ATTACK"]
                )
            ),
        ),
    )
    assert worker.handler({"review_id": review_id}, None) == {"status": "complete"}
    assert agent_calls == []
    _out, lines = _lines(capsys)
    screen = _exits(lines)["input_screen"]
    assert screen["outcome"] == "blocked"
    assert screen["reason_code"] == "input_screen_blocked"
    assert screen["guardrail_filters"] == ["PROMPT_ATTACK"]
    finished = _finished(lines)
    assert finished["outcome"] == "rules_only"
    assert finished["reason_code"] == "input_screen_blocked"
    assert finished["guardrail_filters"] == ["PROMPT_ATTACK"]
    assert dict(calls)["audit"]["guardrails_decisions"] == [
        {"stage": "pre_retrieval", "allowed": False, "filters": ["PROMPT_ATTACK"]}
    ]
    assert dict(calls)["audit"]["model_id"] is None
    ledger = s3.get_object(
        Bucket="reports", Key=f"reports/{review_id}/evidence-ledger.json"
    )
    assert "PROMPT_ATTACK" not in ledger["Body"].read().decode()


def test_a_model_failure_logs_a_fallback_and_a_rules_only_finish(
    prepared,  # noqa: F811
    monkeypatch,
    capsys,
):
    review_id, *_ = prepared

    def invoke(**kwargs):
        raise TimeoutError(ERROR_CANARY)

    monkeypatch.setattr(
        worker,
        "AgentCoreRuntimeClient",
        lambda **kwargs: SimpleNamespace(invoke=invoke),
    )
    assert worker.handler({"review_id": review_id}, None) == {"status": "complete"}
    out, lines = _lines(capsys)
    assert ERROR_CANARY not in out
    reasoning = _exits(lines)["reasoning"]
    assert reasoning["outcome"] == "fallback"
    assert reasoning["error_type"] == "TimeoutError"
    assert reasoning["model_outcome"] == "unknown"
    assert _finished(lines)["outcome"] == "rules_only"


def test_an_unpaid_refusal_finishes_failed_with_its_code(
    prepared,  # noqa: F811
    monkeypatch,
    capsys,
):
    review_id, *_ = prepared
    monkeypatch.setattr(worker, "paid_work_allowed", lambda: False)
    assert worker.handler({"review_id": review_id}, None) == {"status": "failed"}
    _out, lines = _lines(capsys)
    admission = _exits(lines)["admission"]
    assert admission["outcome"] == "refused" and admission["reason_code"] == "paused"
    finished = _finished(lines)
    assert finished["outcome"] == "failed" and finished["reason_code"] == "paused"


def test_a_crashing_stage_finishes_failed_without_its_message(
    prepared,  # noqa: F811
    monkeypatch,
    capsys,
):
    review_id, *_ = prepared

    def fail(name, payload):
        raise RuntimeError(ERROR_CANARY)

    monkeypatch.setattr(worker, "_invoke", fail)
    assert worker.handler({"review_id": review_id}, None) == {"status": "failed"}
    out, lines = _lines(capsys)
    assert ERROR_CANARY not in out
    ingest = _exits(lines)["ingest"]
    assert ingest["outcome"] == "failed" and ingest["error_type"] == "RuntimeError"
    failed = next(line for line in lines if line["event"] == "review_worker_failed")
    # The catch-all line now carries the review ID (it had none before).
    assert failed["review_id"] == review_id and failed["stage"] == "ingest"
    finished = _finished(lines)
    assert finished["outcome"] == "failed"
    assert finished["reason_code"] == "internal_error"
    assert finished["error_type"] == "RuntimeError"


def test_a_held_claim_finishes_skipped(
    prepared,  # noqa: F811
    capsys,
):
    review_id, *_ = prepared
    assert worker.handler({"review_id": review_id}, None) == {"status": "complete"}
    capsys.readouterr()
    table = boto3.resource("dynamodb").Table("reviews")
    table.update_item(
        Key={"reviewId": review_id},
        UpdateExpression="SET #s = :p",
        ExpressionAttributeNames={"#s": "status"},
        ExpressionAttributeValues={":p": "pending"},
    )
    # pipelineStarted is already set, so the claim's condition fails.
    assert worker.handler({"review_id": review_id}, None) == {"status": "in_progress"}
    _out, lines = _lines(capsys)
    assert _finished(lines)["outcome"] == "skipped"


def test_poll_phase_writes_no_review_finished(
    prepared,  # noqa: F811
    capsys,
):
    review_id, *_ = prepared
    worker.handler({"review_id": review_id, "phase": "poll"}, None)
    _out, lines = _lines(capsys)
    assert [line["event"] for line in lines] == ["step.entry", "step.exit"]
    assert lines[-1]["phase"] == "poll"


def test_invoke_adds_trace_and_logs_the_child_request_id(monkeypatch, capsys):
    review_id = "0b6f9a5e-8d1c-4f7e-9a51-1f2b3c4d5e6f"
    sent = {}

    class FakeLambda:
        def invoke(self, **kwargs):
            sent.update(json.loads(kwargs["Payload"]))
            return {
                "ResponseMetadata": {"RequestId": "child-req-1"},
                "Payload": io.BytesIO(b'{"status": "complete"}'),
            }

    monkeypatch.setattr(worker.boto3, "client", lambda *a, **kw: FakeLambda())
    monkeypatch.setenv("VALIDATE_FUNCTION_NAME", "archibrief-dev-validate")
    with worker.obs.substep("validate"):
        worker._invoke("validate", {"review_id": review_id, "findings": []})
    assert sent["_trace"]["review_id"] == review_id
    assert sent["_trace"]["execution_name"] == f"review-{review_id}"
    assert sent["_trace"]["attempt"] == 1
    _out, lines = _lines(capsys)
    assert _exits(lines)["validate"]["child_request_id"] == "child-req-1"


@pytest.mark.parametrize(
    "stage", ["ingest", "scan", "rule_engine", "validate", "audit", "finalize"]
)
def test_every_child_stage_strips_and_reads_the_trace(stage, monkeypatch, capsys):
    """The child's obs.step reads the review ID from _trace and removes the
    block before the handler runs; a child that raises still logs its exit."""
    import importlib

    module = importlib.import_module(f"backend.lambdas.{stage}.handler")
    seen = {}
    review_id = "0b6f9a5e-8d1c-4f7e-9a51-1f2b3c4d5e6f"

    def boom(event, *args, **kwargs):
        seen.update(event)
        raise RuntimeError(ERROR_CANARY)

    wrapped = worker.obs.step(module.handler._obs_step)(boom)
    with pytest.raises(worker.obs.StepFailed, match="RuntimeError"):
        wrapped({"_trace": {"review_id": review_id, "parent_request_id": "w-1"}}, None)
    assert "_trace" not in seen
    out, lines = _lines(capsys)
    assert ERROR_CANARY not in out
    assert all(line["review_id"] == review_id for line in lines)
    assert all(line["parent_request_id"] == "w-1" for line in lines)


def test_a_worker_crash_leaves_review_finished_to_mark_review_failed(
    prepared,  # noqa: F811
    monkeypatch,
    capsys,
):
    # The execution fails, and mark-review-failed writes the only line;
    # writing one here too would count the review twice.
    review_id, *_ = prepared
    monkeypatch.delenv("REPORTS_BUCKET_NAME")
    with pytest.raises(KeyError):
        worker.handler({"review_id": review_id}, None)
    _out, lines = _lines(capsys)
    assert not [line for line in lines if line["event"] == "review.finished"]
    assert _exits(lines)["review_worker"]["error_type"] == "KeyError"
