"""backend.shared.obs: the step-logging schema and its safety rules (ADR-0068)."""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from backend.shared import obs

REVIEW_ID = "0b6f9a5e-8d1c-4f7e-9a51-1f2b3c4d5e6f"
CANARY = "PRIVATE-CONTENT-CANARY"
CONTEXT = SimpleNamespace(
    aws_request_id="req-1",
    function_name="archibrief-dev-test",
    get_remaining_time_in_millis=lambda: 5000,
)


def _lines(capsys) -> list[dict]:
    return [json.loads(line) for line in capsys.readouterr().out.splitlines()]


@pytest.fixture(params=["powertools", "plain"])
def writer(request, monkeypatch):
    """Run each test through Powertools and through the plain fallback."""
    if request.param == "plain":
        monkeypatch.setattr(obs, "_logger", None)
        monkeypatch.setattr(obs, "_logger_ready", True)
    return request.param


def test_powertools_is_the_writer_when_bundled():
    from aws_lambda_powertools import Logger

    assert isinstance(obs._powertools_logger(), Logger)


def test_uncaught_exceptions_and_events_are_never_logged_by_powertools(
    monkeypatch, capsys
):
    # A traceback or a logged event could echo customer text. obs never uses
    # inject_lambda_context, so POWERTOOLS_LOGGER_LOG_EVENT has no effect.
    assert obs._powertools_logger().log_uncaught_exceptions is False
    monkeypatch.setenv("POWERTOOLS_LOGGER_LOG_EVENT", "true")

    @obs.step("demo")
    def handler(event, context):
        return {}

    handler({"workload_brief": CANARY}, CONTEXT)
    assert CANARY not in capsys.readouterr().out


def test_every_line_carries_the_versioned_schema(writer, capsys):
    obs.event("demo.event", review_id=REVIEW_ID)
    (line,) = _lines(capsys)
    assert line["schema"] == "archibrief.obs/v1"
    assert line["event"] == "demo.event"
    assert line["review_id"] == REVIEW_ID


def test_allowlist_drops_unknown_fields(writer, capsys):
    obs.event(
        "demo.event",
        outcome="ok",
        workload_brief=CANARY,
        terraform=CANARY,
        question=CANARY,
        message=CANARY,
        exception=CANARY,
    )
    (line,) = _lines(capsys)
    assert line["outcome"] == "ok"
    for key in ("workload_brief", "terraform", "question", "exception"):
        assert key not in line
    assert CANARY not in json.dumps(line)


@pytest.mark.parametrize(
    "value",
    [
        f"resource aws_s3_bucket {CANARY}",
        'x" , "injected": "1',
        "line\nbreak",
        "a" * 129,
        "",
        "ünïcode",
        {"nested": CANARY},
    ],
)
def test_free_text_in_a_code_field_becomes_invalid(writer, capsys, value):
    obs.event("demo.event", reason_code=value)
    (line,) = _lines(capsys)
    assert line["reason_code"] == "invalid"
    assert "injected" not in line


def test_ids_must_be_uuids(writer, capsys):
    obs.event("demo.event", review_id="r-9; DROP TABLE")
    (line,) = _lines(capsys)
    assert line["review_id"] == "invalid"


def test_typed_fields_reject_the_wrong_type(writer, capsys):
    obs.event(
        "demo.event",
        duration_ms="12",
        files=True,
        accepted="yes",
        guardrail_filters=["PROMPT_ATTACK", "a sentence with spaces"],
        stage_ms={"ingest": 10, "scan": "slow"},
    )
    (line,) = _lines(capsys)
    assert "duration_ms" not in line
    assert "files" not in line
    assert line["guardrail_filters"] == ["PROMPT_ATTACK", "invalid"]
    assert line["stage_ms"] == {"ingest": 10}


def test_lists_are_capped(writer, capsys):
    obs.event("demo.event", reason_codes=[f"code_{i}" for i in range(50)])
    (line,) = _lines(capsys)
    assert len(line["reason_codes"]) == obs.MAX_LIST_ITEMS


def test_guardrail_filters_are_capped_at_ten(writer, capsys):
    obs.event("demo.event", guardrail_filters=[f"topic:t{i}" for i in range(15)])
    (line,) = _lines(capsys)
    assert len(line["guardrail_filters"]) == obs.MAX_FILTERS


def test_a_line_never_exceeds_two_kilobytes(writer, capsys):
    obs.event(
        "demo.event",
        review_id=REVIEW_ID,
        outcome="failed",
        reason_codes=["x" * 128] * 20,
        stage_ms={f"{'s' * 120}{i}": i for i in range(20)},
        guardrail_filters=["f" * 128] * 10,
    )
    raw = capsys.readouterr().out.splitlines()
    assert len(raw) == 1
    assert len(raw[0].encode("utf-8")) <= obs.MAX_LINE_BYTES
    line = json.loads(raw[0])
    assert line["truncated"] is True
    # The envelope, ID and outcome survive truncation.
    assert line["review_id"] == REVIEW_ID
    assert line["outcome"] == "failed"
    assert line["schema"] == "archibrief.obs/v1"


def test_step_writes_one_entry_and_one_exit_with_correlation(writer, capsys):
    @obs.step(
        "demo", result_fields=lambda result: {"findings_out": len(result["items"])}
    )
    def handler(event, context):
        assert "_trace" not in event  # the trace block never reaches the handler
        obs.note(files=3)
        return {"items": [1, 2]}

    handler(
        {
            "review_id": REVIEW_ID,
            "workload_brief": CANARY,
            "_trace": {"parent_request_id": "parent-1", "attempt": 1},
        },
        CONTEXT,
    )
    entry, exit_ = _lines(capsys)
    assert entry["event"] == "step.entry" and exit_["event"] == "step.exit"
    for line in (entry, exit_):
        assert line["step"] == "demo"
        assert line["review_id"] == REVIEW_ID
        assert line["function_request_id"] == "req-1"
        assert line["parent_request_id"] == "parent-1"
    assert exit_["outcome"] == "ok"
    assert exit_["files"] == 3
    assert exit_["findings_out"] == 2
    assert isinstance(exit_["duration_ms"], int)
    assert CANARY not in json.dumps([entry, exit_])


def test_exit_only_steps_skip_the_entry_line(writer, capsys):
    @obs.step("polled", entry=False)
    def handler(event, context):
        return {}

    handler({}, CONTEXT)
    (line,) = _lines(capsys)
    assert line["event"] == "step.exit"


def test_a_failing_step_logs_the_class_name_only_and_reraises(writer, capsys):
    from botocore.exceptions import ClientError

    @obs.step("demo")
    def handler(event, context):
        raise ClientError(
            {"Error": {"Code": "AccessDeniedException", "Message": CANARY}}, "PutItem"
        )

    # Re-raised without its message or cause: the Lambda runtime would
    # print both to CloudWatch, and Step Functions would keep them.
    with pytest.raises(obs.StepFailed) as raised:
        handler({"review_id": REVIEW_ID}, CONTEXT)
    assert str(raised.value) == "ClientError"
    assert raised.value.__cause__ is None and raised.value.__suppress_context__
    out = capsys.readouterr().out
    assert CANARY not in out
    exit_ = [json.loads(line) for line in out.splitlines()][-1]
    assert exit_["outcome"] == "failed"
    assert exit_["error_type"] == "ClientError"
    assert exit_["aws_error_code"] == "AccessDeniedException"


def test_substep_records_outcome_and_stage_duration(writer, capsys):
    @obs.step("worker")
    def handler(event, context):
        with obs.substep("input_screen") as span:
            span.outcome(
                "blocked",
                reason_code="input_screen_blocked",
                guardrail_filters=["PROMPT_ATTACK"],
            )
        obs.review_finished(outcome="rules_only")
        return {}

    handler({"review_id": REVIEW_ID}, CONTEXT)
    lines = _lines(capsys)
    screen_exit = next(
        line
        for line in lines
        if line["event"] == "step.exit" and line["step"] == "input_screen"
    )
    assert screen_exit["outcome"] == "blocked"
    assert screen_exit["guardrail_filters"] == ["PROMPT_ATTACK"]
    finished = next(line for line in lines if line["event"] == "review.finished")
    assert finished["outcome"] == "rules_only"
    assert "input_screen" in finished["stage_ms"]


def test_a_substep_exception_is_logged_and_reraised(writer, capsys):
    with pytest.raises(RuntimeError), obs.substep("reasoning"):
        raise RuntimeError(CANARY)
    out = capsys.readouterr().out
    assert CANARY not in out
    exit_ = json.loads(out.splitlines()[-1])
    assert exit_["outcome"] == "failed" and exit_["error_type"] == "RuntimeError"


def test_logging_failures_never_fail_the_step(monkeypatch):
    def broken(_record):
        raise OSError("disk full")

    monkeypatch.setattr(obs, "_write", broken)

    @obs.step("demo")
    def handler(event, context):
        obs.event("demo.event")
        obs.note(files=1)
        with obs.substep("inner"):
            pass
        obs.review_finished()
        return {"status": "ok"}

    assert handler({"review_id": REVIEW_ID}, None) == {"status": "ok"}


def test_works_with_no_lambda_context(writer, capsys):
    @obs.step("demo")
    def handler(event, context):
        return {}

    handler("not-a-dict", None)
    entry, exit_ = _lines(capsys)
    assert entry["step"] == exit_["step"] == "demo"


def test_state_does_not_leak_between_invocations(writer, capsys):
    @obs.step("demo")
    def handler(event, context):
        return {}

    handler({"review_id": REVIEW_ID}, CONTEXT)
    handler({}, CONTEXT)
    lines = _lines(capsys)
    assert all("review_id" not in line for line in lines[2:])
    assert lines[2]["cold_start"] is False


def test_no_field_collides_with_a_logging_record_attribute():
    # logging raises on an `extra` key that shadows a LogRecord attribute,
    # and obs would then drop the whole line silently.
    import logging

    record = logging.LogRecord("x", logging.INFO, __file__, 1, "msg", None, None)
    reserved = set(vars(record)) | {"message", "asctime"}
    assert not reserved & set(obs.FIELDS)


def test_a_line_never_propagates_to_the_root_logger():
    # The Lambda runtime's root handler would print every line twice.
    import logging

    obs._powertools_logger()
    assert logging.getLogger(obs.SERVICE).propagate is False


def test_redaction_can_be_turned_off_for_fixed_message_handlers(capsys):
    @obs.step("worker", redact_errors=False)
    def handler(event, context):
        raise ValueError("invalid workflow envelope")

    with pytest.raises(ValueError, match="invalid workflow envelope"):
        handler({}, None)
    assert json.loads(capsys.readouterr().out.splitlines()[-1])["error_type"] == "ValueError"
