"""Every ArchiBrief log group keeps logs 30 to 90 days (ADR-0068).

The privacy draft promises "7 to 90 days"; ADR-0068 raised every group to
at least 30 so a failed review can still be traced weeks later.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
_BLOCK = re.compile(r'resource "aws_cloudwatch_log_group" "(\w+)" \{(.*?)\n\}', re.S)


def _groups() -> list[tuple[str, str]]:
    found = []
    for path in sorted((ROOT / "infra" / "modules").rglob("*.tf")):
        for name, body in _BLOCK.findall(path.read_text(encoding="utf-8")):
            found.append((f"{path.parent.name}/{path.name}:{name}", body))
    return found


GROUPS = _groups()


def test_the_log_groups_are_found():
    assert len(GROUPS) >= 7


@pytest.mark.parametrize("label,body", GROUPS, ids=[label for label, _ in GROUPS])
def test_retention_is_between_30_and_90_days(label, body):
    match = re.search(r"retention_in_days\s*=\s*(\S+)", body)
    assert match, f"{label} has no retention (CloudWatch would keep it forever)"
    value = match.group(1)
    if value == "var.lambda_log_retention_days":
        return
    assert 30 <= int(value) <= 90, f"{label}: {value} days"


@pytest.mark.parametrize("module", ["step-functions-lambda", "api-gateway"])
def test_lambda_log_retention_defaults_to_30_days(module):
    text = (ROOT / "infra" / "modules" / module / "variables.tf").read_text(encoding="utf-8")
    block = text[text.index('variable "lambda_log_retention_days"') :]
    assert re.search(r"default\s*=\s*30\b", block.split("}")[0])
