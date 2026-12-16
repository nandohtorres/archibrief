"""Every deployed Lambda handler writes step.entry and step.exit (ADR-0068).

The handler list is read from Terraform, so a new Lambda can't ship
without step logging. Each handler is then called with an empty event: it
must write one entry line (exit only for the polled GET /reviews/{id}) and
one exit line, and an exception must still propagate.
"""

from __future__ import annotations

import importlib
import json
import re
from pathlib import Path
from types import SimpleNamespace

import pytest
from moto import mock_aws

ROOT = Path(__file__).resolve().parents[2]
EXIT_ONLY = {"backend.lambdas.get_review.handler.handler"}


def _terraform_handlers() -> list[str]:
    found: set[str] = set()
    for path in (ROOT / "infra" / "modules").rglob("*.tf"):
        text = path.read_text(encoding="utf-8")
        found.update(re.findall(r'handler\s*=\s*"(backend\.[A-Za-z0-9_.]+)"', text))
    return sorted(found)


HANDLERS = _terraform_handlers()


def _load(dotted: str):
    module, _, name = dotted.rpartition(".")
    return getattr(importlib.import_module(module), name)


def test_terraform_lists_every_lambda():
    # 16 zips, 17 functions (deeper_review ships two entry points).
    assert len(HANDLERS) >= 17


@pytest.mark.parametrize("dotted", HANDLERS)
def test_every_deployed_handler_is_wrapped(dotted):
    handler = _load(dotted)
    assert getattr(handler, "_obs_step", None), f"{dotted} is not wrapped by obs.step"
    assert handler._obs_entry is (dotted not in EXIT_ONLY)


@pytest.mark.parametrize("dotted", HANDLERS)
def test_every_handler_writes_entry_and_exit_even_when_it_fails(
    dotted, monkeypatch, capsys
):
    for key in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"):
        monkeypatch.setenv(key, "testing")
    monkeypatch.setenv("AWS_DEFAULT_REGION", "us-east-1")
    context = SimpleNamespace(
        aws_request_id="req-under-test", function_name="archibrief-dev-x"
    )
    handler = _load(dotted)
    raised = None
    with mock_aws():
        try:
            handler({}, context)
        except Exception as exc:  # noqa: BLE001 - either outcome is fine here
            raised = exc
    lines = [
        json.loads(line)
        for line in capsys.readouterr().out.splitlines()
        if line.startswith("{")
    ]
    ours = [
        line for line in lines if line.get("function_request_id") == "req-under-test"
    ]
    step = handler._obs_step
    entries = [x for x in ours if x["event"] == "step.entry" and x["step"] == step]
    exits = [x for x in ours if x["event"] == "step.exit" and x["step"] == step]
    assert len(entries) == (0 if dotted in EXIT_ONLY else 1)
    assert len(exits) == 1
    assert isinstance(exits[0]["duration_ms"], int)
    if raised is not None:
        assert exits[0]["outcome"] == "failed"
        if handler._obs_redacts:
            # Re-raised by class name only, with no message or cause.
            assert type(raised).__name__ == "StepFailed"
            assert str(raised) == exits[0]["error_type"]
            assert raised.__cause__ is None
        else:
            assert exits[0]["error_type"] == type(raised).__name__
