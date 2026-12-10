import io
import json
import os
import tarfile
from pathlib import Path

import pytest

from backend.lambdas.scan import handler as scan
from backend.lambdas.scan.handler import (
    NEUTRALIZED_SOURCE,
    neutralize_ignore_directives,
    neutralize_remote_sources,
    trusted_results,
)


def _write(path: Path, text: str) -> str:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return str(path)


def test_remote_and_escaping_module_sources_are_neutralized(tmp_path):
    main = _write(
        tmp_path / "main.tf",
        'module "registry" {\n  source  = "terraform-aws-modules/vpc/aws"\n}\n'
        'module "git" {\n  source = "git::https://attacker.example/x.git" # comment\n}\n'
        'module "s3" {\n  source = "s3::https://s3.amazonaws.com/bucket/key.zip"\n}\n'
        'module "escape" {\n  source = "../../../etc"\n}\n'
        'module "local" {\n  source = "./child"\n}\n',
    )
    child = _write(tmp_path / "child" / "main.tf", "")

    changed = neutralize_remote_sources([main, child], str(tmp_path))

    text = Path(main).read_text(encoding="utf-8")
    assert changed == 4
    assert text.count(NEUTRALIZED_SOURCE) == 4
    assert 'source = "./child"' in text
    for remote in ("terraform-aws-modules", "attacker.example", "s3::", "../../../etc"):
        assert remote not in text
    assert "# comment" in text  # rest of the line kept, so line numbers don't move


def test_module_source_rewriting_is_structural_and_preserves_provider_sources(tmp_path):
    text = (
        'terraform {\n required_providers {\n aws = {\n source = "hashicorp/aws"\n }\n }\n}\n'
        'locals {\n payload = <<DOC\nmodule "fake" { source = "https://example.invalid/fake" }\nDOC\n}\n'
        'module "one" { source = "git::https://example.invalid/one.git" }\n'
        'module "escaped" { source = "\\u002e\\u002e/escape" }\n'
    )
    path = _write(tmp_path / "main.tf", text)
    assert neutralize_remote_sources([path], str(tmp_path)) == 2
    rewritten = Path(path).read_text(encoding="utf-8")
    assert 'source = "hashicorp/aws"' in rewritten
    assert 'module "fake" { source = "https://example.invalid/fake" }' in rewritten
    assert "example.invalid/one.git" not in rewritten
    assert rewritten.count(NEUTRALIZED_SOURCE) == 2
    assert rewritten.count("\n") == text.count("\n")


def test_malformed_module_source_fails_before_the_scanner_runs(tmp_path, monkeypatch):
    path = _write(tmp_path / "main.tf", 'module "broken" { source = "unterminated')
    invoked = []
    monkeypatch.setattr(scan, "run_trivy", lambda *_a, **_k: invoked.append(True))
    with pytest.raises(ValueError, match="unsupported HCL"):
        scan.scan_files(str(tmp_path), [path], trivy_path=__file__)
    assert invoked == []


def test_trivy_runs_without_aws_credentials_or_network(tmp_path, monkeypatch):
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "secret")
    monkeypatch.setenv("AWS_SESSION_TOKEN", "token")

    env = scan._trivy_env(str(tmp_path))

    assert not any(key.startswith("AWS_") for key in env)
    assert env["HTTPS_PROXY"] == env["HTTP_PROXY"] == "http://127.0.0.1:9"
    assert env["NO_PROXY"] == ""


def _report(target: str, items: list[dict]) -> dict:
    return {"Results": [{"Target": target, "Misconfigurations": items}]}


def _item(check_id: str, resource: str, status: str = "FAIL", line: int = 3) -> dict:
    return {
        "ID": check_id,
        "Status": status,
        "CauseMetadata": {"Resource": resource, "StartLine": line, "EndLine": line + 2},
    }


def test_only_trusted_failing_checks_are_kept(tmp_path):
    files = [_write(tmp_path / "main.tf", "")]
    report = _report(
        "main.tf",
        [
            _item("AWS-0107", "aws_security_group.app"),
            _item("AWS-0132", "aws_s3_bucket.data"),  # CMK noise, not trusted
            _item("AWS-0086", "aws_s3_bucket.data", status="PASS"),
        ],
    )

    results = trusted_results(report, str(tmp_path), files)

    assert results == [
        {
            "check_id": "AWS-0107",
            "resource_type": "aws_security_group",
            "resource_key": "app",
            "file": "main.tf",
            "start_line": 3,
            "end_line": 5,
        }
    ]


def test_results_are_module_scoped_and_unsafe_names_dropped(tmp_path):
    files = [
        _write(tmp_path / "modules" / "a" / "main.tf", ""),
        _write(tmp_path / "modules" / "b" / "main.tf", ""),
    ]
    report = {
        "Results": [
            {
                "Target": "modules/b/main.tf",
                "Misconfigurations": [_item("AWS-0090", "aws_s3_bucket.logs")],
            },
            {
                "Target": "modules/a/main.tf",
                "Misconfigurations": [
                    _item("AWS-0090", 'aws_s3_bucket.bad"name'),
                    _item("AWS-0090", "module.x.aws_s3_bucket.inner"),
                ],
            },
        ]
    }

    results = trusted_results(report, str(tmp_path), files)

    assert [r["resource_key"] for r in results] == ["b/logs", "a/inner"]


@pytest.mark.parametrize(
    "address, key",
    [
        ("module.edge_lab", "edge_lab"),
        ("module.outer[0].module.inner[0]", "outer/inner"),
        ('module.outer["a.b"].module.inner["x.y"]', "outer/inner"),
    ],
)
def test_module_only_cause_is_reported_at_module_scope_without_a_phantom_resource(
    tmp_path, address, key
):
    from backend.lambdas.rule_engine.handler import run_rules

    files = [_write(tmp_path / "main.tf", "")]
    results = trusted_results(
        _report("main.tf", [_item("AWS-0107", address)]), str(tmp_path), files
    )
    assert results[0]["scope"] == "module"
    assert results[0]["resource_key"] == key
    findings = run_rules(
        {"resources": {}}, "module-cause", {"status": "ok", "results": results}
    )
    relevant = [f for f in findings if key in f.finding]
    assert relevant
    assert all('resource "module"' not in f.evidence for f in relevant)
    assert any("attribution" in f.evidence for f in relevant)
    assert any(
        f.type.value == "not-observable" and "attribut" in f.finding for f in findings
    )


def test_counted_and_for_each_resources_keep_their_results(tmp_path):
    # Trivy reports count/for_each instances as name[0] / name["key"].
    # These were dropped as unsafe names, so e.g. FEC's publicly
    # accessible Aurora instances (count = 3) produced no finding.
    files = [_write(tmp_path / "main.tf", "")]
    report = {
        "Results": [
            {
                "Target": "main.tf",
                "Misconfigurations": [
                    _item("AWS-0180", "aws_rds_cluster_instance.prod[0]"),
                    _item("AWS-0180", "aws_rds_cluster_instance.prod[1]"),
                    _item("AWS-0090", 'aws_s3_bucket.logs["eu"]'),
                    _item("AWS-0090", 'aws_s3_bucket.bad"name[0]'),
                ],
            }
        ]
    }

    results = trusted_results(report, str(tmp_path), files)

    assert [r["resource_key"] for r in results] == ["prod", "prod", "logs"]


def test_results_over_the_legacy_cap_are_preserved(tmp_path, monkeypatch):
    monkeypatch.setattr(scan, "MAX_RESULTS", 3)
    files = [_write(tmp_path / "main.tf", "")]
    report = _report(
        "main.tf", [_item("AWS-0090", f"aws_s3_bucket.b{i}") for i in range(10)]
    )

    assert len(trusted_results(report, str(tmp_path), files)) == 10


def test_scan_cap_keeps_more_severe_results_and_discloses_the_count(tmp_path, monkeypatch):
    from backend.lambdas.rule_engine.handler import run_rules

    monkeypatch.setattr(scan, "MAX_RESULTS", 3)
    files = [_write(tmp_path / "main.tf", "")]
    report = _report(
        "main.tf",
        [
            *[
                {**_item("AWS-0090", f"aws_s3_bucket.b{i}"), "Severity": "LOW"}
                for i in range(4)
            ],
            {**_item("AWS-0180", "aws_db_instance.ledger"), "Severity": "HIGH"},
        ],
    )
    monkeypatch.setattr(scan, "run_trivy", lambda *_a, **_k: report)
    result = scan.scan_files(str(tmp_path), files, trivy_path=__file__)
    assert result["truncated"] is True
    assert result["results_total"] == 5
    assert result["results_dropped"] == 2
    assert [item["resource_key"] for item in result["results"]] == ["ledger", "b0", "b1"]
    parsed = {
        "resources": {
            "aws_db_instance": {"ledger": {"publicly_accessible": True}},
        }
    }
    findings = run_rules(parsed, "partial", scanner=result)
    assert any(
        "ledger" in f.finding and "publicly accessible" in f.finding for f in findings
    )
    assert any(
        f.type.value == "not-observable" and f.finding == "2 scanner results not shown"
        for f in findings
    )


def test_scan_caps_serialized_bytes_below_the_count_limit(tmp_path, monkeypatch):
    monkeypatch.setattr(scan, "MAX_RESULTS_BYTES", 512)
    files = [_write(tmp_path / "main.tf", "")]
    report = _report(
        "main.tf",
        [
            {**_item("AWS-0090", "aws_s3_bucket." + "b" * 450), "Severity": "CRITICAL"},
            {**_item("AWS-0180", "aws_db_instance.ledger"), "Severity": "HIGH"},
            _item("AWS-0090", "aws_s3_bucket.backup"),
        ],
    )
    monkeypatch.setattr(scan, "run_trivy", lambda *_a, **_k: report)

    result = scan.scan_files(str(tmp_path), files, trivy_path=__file__)

    assert len(json.dumps(result["results"]).encode()) <= scan.MAX_RESULTS_BYTES
    assert [item["resource_key"] for item in result["results"]] == ["ledger", "backup"]
    assert result["results_total"] == 3
    assert result["results_dropped"] == 1
    assert result["truncated"] is True


def test_missing_binary_reports_unavailable(tmp_path):
    files = [_write(tmp_path / "main.tf", "")]

    result = scan.scan_files(
        str(tmp_path), files, trivy_path=str(tmp_path / "no-trivy")
    )

    assert result == {
        "status": "unavailable",
        "tool": "trivy",
        "reason": "scanner_not_installed",
    }


class _FakeS3:
    def __init__(self, body: bytes) -> None:
        self.body = body

    def get_object(self, key: str) -> bytes:
        assert key == "uploads/r1.tar"
        return self.body


def _archive(files: dict[str, str]) -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as archive:
        for name, text in files.items():
            data = text.encode("utf-8")
            info = tarfile.TarInfo(name)
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


def test_handler_never_fails_the_review(monkeypatch):
    monkeypatch.setattr(
        scan, "scan_files", lambda *a, **k: (_ for _ in ()).throw(RuntimeError())
    )
    event = {
        "review_id": "r1",
        "archive_s3_key": "uploads/r1.tar",
        "report_bucket": "b",
    }

    result = scan.handler(event, None, s3_client=_FakeS3(_archive({"main.tf": ""})))

    assert result["status"] == "unavailable"
    assert result["reason"] == "RuntimeError"


def test_handler_reports_a_rejected_archive_as_unavailable():
    event = {
        "review_id": "r1",
        "archive_s3_key": "uploads/r1.tar",
        "report_bucket": "b",
    }

    result = scan.handler(
        event, None, s3_client=_FakeS3(_archive({"../escape.tf": ""}))
    )

    assert result == {
        "status": "unavailable",
        "tool": "trivy",
        "reason": "archive_rejected",
    }


def test_handler_cleans_up_its_work_directory(monkeypatch, tmp_path):
    created: list[str] = []
    real_mkdtemp = scan.tempfile.mkdtemp

    def tracking_mkdtemp(*args, **kwargs):
        path = real_mkdtemp(*args, dir=str(tmp_path), **kwargs)
        created.append(path)
        return path

    monkeypatch.setattr(scan.tempfile, "mkdtemp", tracking_mkdtemp)
    monkeypatch.setattr(
        scan, "scan_files", lambda *a, **k: {"status": "ok", "results": []}
    )
    event = {
        "review_id": "r1",
        "archive_s3_key": "uploads/r1.tar",
        "report_bucket": "b",
    }

    scan.handler(event, None, s3_client=_FakeS3(_archive({"main.tf": ""})))

    assert created and not any(os.path.exists(p) for p in created)


# Every spelling Trivy 0.76.0 was observed honoring (audit F02), plus an
# upper-case one it currently ignores, defused in case a later version doesn't.
IGNORE_COMMENTS = [
    "#trivy:ignore:AVD-AWS-0107",
    "# trivy:ignore:AWS-0107",
    "//trivy:ignore:*",
    "/* trivy:ignore:* */",
    "#trivy:ignore:*:exp:2099-01-01",
    "# note trivy:ignore:*",
    "#tfsec:ignore:aws-ec2-no-public-ingress-sgr",
    "#TRIVY:IGNORE:*",
]


def test_ignore_directives_are_defused_without_moving_lines(tmp_path):
    text = "\n".join(
        f'{c}\nresource "aws_sns_topic" "t{i}" {{}}'
        for i, c in enumerate(IGNORE_COMMENTS)
    )
    path = _write(tmp_path / "main.tf", text)
    tfvars = _write(tmp_path / "terraform.tfvars", 'note = "trivy:ignore:*"\n')

    changed = neutralize_ignore_directives([path, tfvars])

    defused = Path(path).read_text(encoding="utf-8")
    assert changed == len(IGNORE_COMMENTS)
    assert "ignore:" not in defused.lower().replace("removed-hint", "")
    assert len(defused) == len(text) and defused.count("\n") == text.count("\n")
    assert Path(tfvars).read_text(encoding="utf-8") == 'note = "trivy:ignore:*"\n'


def test_a_file_without_directives_is_not_rewritten(tmp_path):
    path = _write(tmp_path / "main.tf", 'resource "aws_sns_topic" "t" {}\n')
    before = os.stat(path).st_mtime_ns

    assert neutralize_ignore_directives([path]) == 0
    assert os.stat(path).st_mtime_ns == before


@pytest.mark.skipif(not os.environ.get("TRIVY_PATH"), reason="needs a Trivy binary")
@pytest.mark.parametrize("comment", IGNORE_COMMENTS)
def test_submitted_ignore_comments_cannot_hide_a_trusted_check(tmp_path, comment):
    """Audit F02: one comment line used to drop the scanner finding and, because
    the scan still reported ok, the rule engine's own fallback rule too."""
    from dataclasses import asdict

    from backend.lambdas.ingest.handler import parse_terraform_files
    from backend.lambdas.rule_engine.handler import run_rules

    files = [
        _write(
            tmp_path / "main.tf",
            f"{comment}\n"
            'resource "aws_security_group" "admin" {\n'
            "  ingress {\n"
            "    from_port   = 22\n"
            "    to_port     = 22\n"
            '    protocol    = "tcp"\n'
            '    cidr_blocks = ["0.0.0.0/0"]\n'
            "  }\n"
            "}\n",
        )
    ]
    parsed = asdict(parse_terraform_files(files))

    result = scan.scan_files(str(tmp_path), files, os.environ["TRIVY_PATH"])

    assert result["status"] == "ok"
    assert any(r["check_id"] == "AWS-0107" for r in result["results"])
    concerns = {f.concern for f in run_rules(parsed, "f02", scanner=result)}
    assert "sg_admin_ingress" in concerns


@pytest.mark.skipif(not os.environ.get("TRIVY_PATH"), reason="needs a Trivy binary")
def test_real_trivy_finds_a_trusted_check(tmp_path):
    files = [
        _write(
            tmp_path / "main.tf",
            'resource "aws_db_instance" "orders" {\n  publicly_accessible = true\n}\n',
        )
    ]

    result = scan.scan_files(str(tmp_path), files, os.environ["TRIVY_PATH"])

    assert result["status"] == "ok"
    assert any(r["check_id"] == "AWS-0180" for r in result["results"])
