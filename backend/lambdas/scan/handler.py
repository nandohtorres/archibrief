"""ArchiBrief Lambda: scan (ADR-0048).

Runs Trivy, an established open-source IaC scanner, over the submitted
Terraform and returns only the results for checks ArchiBrief trusts
(backend/shared/trivy_checks.py). The rule engine turns those into
findings alongside its own rules.

This is the one place ArchiBrief runs a subprocess on submitted content,
so it is boxed in on every side:
- It is its own Lambda with read-only access to uploads/ and nothing else.
- Trivy runs with a clean environment: no AWS credentials, and HTTP(S)
  proxies pointed at a closed local port, so it can't reach the network.
- Before scanning, every `source = "..."` that isn't a local path inside
  the archive is rewritten. Trivy otherwise downloads remote modules named
  by the submitter, which would let them make this service fetch
  arbitrary URLs.
- Inline `trivy:ignore` / `tfsec:ignore` comments are defused in the scan
  copy. Trivy honors them, and a suppressed trusted check would also turn
  off ArchiBrief's own rule for that concern (audit F02).
- Trivy only parses and evaluates HCL statically. It never runs terraform,
  providers, or provisioners.
- Any failure returns status "unavailable": the review continues on
  ArchiBrief's own rules and the report says the scanner didn't run.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path, PurePosixPath

import hcl2

from backend.shared import obs
from backend.shared.archive import IngestRejected, extract_archive
from backend.shared.clients import S3Client
from backend.shared.terraform_scope import scoped_key
from backend.shared.trivy_checks import TRUSTED_CHECK_IDS, TRUSTED_CHECKS

DEFAULT_TRIVY_PATH = "/opt/bin/trivy"
SCAN_TIMEOUT_SECONDS = 60
MAX_RESULTS = 200
# Leave room inside the 6 MiB synchronous Lambda payload in both hops.
MAX_RESULTS_BYTES = 256 * 1024
_SEVERITY_RANK = {"CRITICAL": 0, "HIGH": 1, "MEDIUM": 2, "LOW": 3}
NEUTRALIZED_SOURCE = "./.archibrief-remote-module-removed"
# A port nothing listens on: any HTTP(S) request Trivy attempts fails fast.
_DEAD_PROXY = "http://127.0.0.1:9"

# Trivy 0.76.0 honors these in any comment style, anywhere in the comment,
# with or without :exp: dates. Matching is case-insensitive here so a
# future, laxer Trivy can't reopen the bypass.
_IGNORE_DIRECTIVE = re.compile(rb"(?i)(?:trivy|tfsec):ignore")
# Same length as the directive, so line and column numbers don't move.
_DEFUSED_DIRECTIVE = b"removed-hint"

_RESOURCE_TYPE = re.compile(r"^[a-z0-9_]+$")
_RESOURCE_NAME = re.compile(r"^[A-Za-z0-9_-]+$")
# count / for_each instances: name[0] or name["key"]. The findings are
# about the resource block, so the index is dropped.
_INSTANCE_INDEX = re.compile(r'\[(?:\d+|"(?:[^"\\]|\\.)*")\]')


def _is_local_inside(source: str, file_dir: Path, root: Path) -> bool:
    if not source.startswith(("./", "../")):
        return False
    target = (file_dir / source).resolve()
    return target == root or root in target.parents


def neutralize_remote_sources(files: list[str], root: str) -> int:
    """Rewrite non-local `source` attributes in place. Returns how many changed."""
    root_path = Path(root).resolve()
    changed = 0
    for file in files:
        path = Path(file)
        if path.suffix != ".tf":
            continue
        file_dir = path.parent.resolve()
        with path.open(encoding="utf-8-sig", newline="") as fh:
            text = fh.read()
        # Positions come from the real grammar: braces in comments, strings
        # and heredocs are not blocks. An unparseable source fails before
        # Trivy starts, rather than trusting incomplete sanitization.
        try:
            tree = hcl2.parses(text).to_lark()
        except Exception:  # noqa: BLE001 - parser failures must stop scanning without echoing input
            raise ValueError("unsupported HCL for isolated scanning") from None
        replacements = []
        for block in tree.find_data("block"):
            if str(block.children[0].children[0]) != "module":
                continue
            body = next(child for child in block.children if getattr(child, "data", None) == "body")
            attributes = [
                child
                for child in body.children
                if getattr(child, "data", None) == "attribute"
                and str(child.children[0].children[0]) == "source"
            ]
            if len(attributes) != 1:
                raise ValueError("module source cannot be neutralized safely")
            expression = attributes[0].children[-1]
            start, end = expression.meta.start_pos, expression.meta.end_pos
            raw = text[start:end]
            try:
                source = json.loads(raw)
            except (ValueError, TypeError):
                source = None
            if (
                isinstance(source, str)
                and "${" not in source
                and "%{" not in source
                and _is_local_inside(source, file_dir, root_path)
            ):
                continue
            replacement = json.dumps(NEUTRALIZED_SOURCE) + "\n" * raw.count("\n")
            replacements.append((start, end, replacement))
        new_text = text
        for start, end, replacement in sorted(replacements, reverse=True):
            new_text = new_text[:start] + replacement + new_text[end:]
        changed += len(replacements)
        if new_text != text:
            with path.open("w", encoding="utf-8", newline="") as fh:
                fh.write(new_text)
    return changed


def neutralize_ignore_directives(files: list[str]) -> int:
    """Defuse inline scanner suppressions in place. Returns how many changed.

    Submitted Terraform must not be able to switch off a trusted check: the
    scan would still report "ok", so the rule engine would also skip its
    own rule for that concern and the issue would vanish from the report.
    """
    changed = 0
    for file in files:
        path = Path(file)
        if path.suffix != ".tf":
            continue
        data = path.read_bytes()
        new_data, count = _IGNORE_DIRECTIVE.subn(_DEFUSED_DIRECTIVE, data)
        if count:
            path.write_bytes(new_data)
            changed += count
    return changed


def _trivy_env(cache_dir: str) -> dict[str, str]:
    env = {
        "HOME": cache_dir,
        "TMPDIR": cache_dir,
        "TMP": cache_dir,
        "TEMP": cache_dir,
        "HTTP_PROXY": _DEAD_PROXY,
        "HTTPS_PROXY": _DEAD_PROXY,
        "http_proxy": _DEAD_PROXY,
        "https_proxy": _DEAD_PROXY,
        "NO_PROXY": "",
        "no_proxy": "",
    }
    # Windows needs these to start a process at all (local test runs only).
    for name in ("SYSTEMROOT", "SystemRoot", "PATH"):
        if name in os.environ:
            env[name] = os.environ[name]
    return env


def run_trivy(scan_dir: str, trivy_path: str, timeout: int = SCAN_TIMEOUT_SECONDS) -> dict:
    cache_dir = tempfile.mkdtemp(prefix="archibrief-trivy-cache-")
    try:
        completed = subprocess.run(
            [
                trivy_path,
                "config",
                "--skip-check-update",
                "--skip-version-check",
                "--disable-telemetry",
                "--misconfig-scanners",
                "terraform",
                "--cache-dir",
                cache_dir,
                "--format",
                "json",
                "--quiet",
                "--exit-code",
                "0",
                scan_dir,
            ],
            capture_output=True,
            timeout=timeout,
            env=_trivy_env(cache_dir),
            check=False,
        )
    finally:
        shutil.rmtree(cache_dir, ignore_errors=True)
    if completed.returncode != 0:
        raise RuntimeError(f"trivy exited with {completed.returncode}")
    return json.loads(completed.stdout)


def _module_for(target: Path, root: Path) -> str:
    relative = os.path.relpath(target.parent, root)
    return "" if relative == "." else PurePosixPath(*Path(relative).parts).as_posix()


def _scanner_candidates(report: dict, scan_dir: str, files: list[str]) -> list[tuple[int, dict]]:
    """Extract trusted failures and keep severity only for ordering."""
    directories = [os.path.dirname(os.path.abspath(f)) for f in files]
    module_root = Path(os.path.commonpath(directories)) if directories else Path(scan_dir)
    results: list[tuple[int, dict]] = []
    for result in report.get("Results") or []:
        target = Path(scan_dir) / result.get("Target", "")
        for item in result.get("Misconfigurations") or []:
            check_id = item.get("ID")
            if item.get("Status") != "FAIL" or check_id not in TRUSTED_CHECK_IDS:
                continue
            cause = item.get("CauseMetadata") or {}
            address = _INSTANCE_INDEX.sub("", str(cause.get("Resource", "")))
            rank = _SEVERITY_RANK.get(str(item.get("Severity", "")).upper(), 4)
            if re.fullmatch(r"module\.[A-Za-z0-9_-]+(?:\.module\.[A-Za-z0-9_-]+)*", address):
                results.append(
                    (
                        rank,
                        {
                            "check_id": check_id,
                            "scope": "module",
                            "resource_key": "/".join(address.split(".")[1::2]),
                            "file": PurePosixPath(*Path(result.get("Target", "")).parts).as_posix(),
                            "start_line": int(cause.get("StartLine") or 0),
                            "end_line": int(cause.get("EndLine") or 0),
                        },
                    )
                )
                continue
            resource_type, _, name = address.rpartition(".")
            # Module-called resources come back as module.x.type.name; the
            # last two segments identify the resource.
            resource_type = resource_type.rpartition(".")[2]
            if not (_RESOURCE_TYPE.match(resource_type) and _RESOURCE_NAME.match(name)):
                continue
            module = _module_for(target.resolve(), module_root.resolve())
            results.append(
                (
                    rank,
                    {
                        "check_id": check_id,
                        "resource_type": resource_type,
                        "resource_key": scoped_key(module, name),
                        "file": PurePosixPath(*Path(result.get("Target", "")).parts).as_posix(),
                        "start_line": int(cause.get("StartLine") or 0),
                        "end_line": int(cause.get("EndLine") or 0),
                        **({"module_origin": True} if address.startswith("module.") else {}),
                    },
                )
            )
    return results


def trusted_results(report: dict, scan_dir: str, files: list[str]) -> list[dict]:
    return [result for _, result in _scanner_candidates(report, scan_dir, files)]


def _cap_results(candidates: list[tuple[int, dict]]) -> list[dict]:
    # Match the worker's JSON serialization. Count the list brackets and
    # conservatively allow two delimiter bytes per entry.
    sized = [(rank, result, len(json.dumps(result)) + 2) for rank, result in candidates]
    if len(sized) <= MAX_RESULTS and 2 + sum(size for _, _, size in sized) <= MAX_RESULTS_BYTES:
        return [result for _, result, _ in sized]
    # At the same severity, keep one result per concern before repeats.
    seen: set[tuple[int, str]] = set()

    def priority(item: tuple[int, dict, int]) -> tuple[int, bool]:
        rank, result, _ = item
        key = (rank, TRUSTED_CHECKS[result["check_id"]].concern)
        repeated = key in seen
        seen.add(key)
        return rank, repeated

    kept: list[dict] = []
    used = 2
    for _, result, size in sorted(sized, key=priority):
        if len(kept) == MAX_RESULTS:
            break
        if used + size > MAX_RESULTS_BYTES:
            continue
        kept.append(result)
        used += size
    return kept


def scan_files(scan_dir: str, files: list[str], trivy_path: str | None = None) -> dict:
    """Neutralize, run Trivy, and filter. Used by the handler and the trap suite."""
    trivy_path = trivy_path or os.environ.get("TRIVY_PATH", DEFAULT_TRIVY_PATH)
    if not os.path.exists(trivy_path):
        return {"status": "unavailable", "tool": "trivy", "reason": "scanner_not_installed"}
    neutralized = neutralize_remote_sources(files, scan_dir)
    defused = neutralize_ignore_directives(files)
    report = run_trivy(scan_dir, trivy_path)
    candidates = _scanner_candidates(report, scan_dir, files)
    results = _cap_results(candidates)
    dropped = len(candidates) - len(results)
    return {
        "status": "ok",
        "tool": "trivy",
        "version": os.environ.get("TRIVY_VERSION", "unknown"),
        "neutralized_sources": neutralized,
        "neutralized_ignores": defused,
        "results": results,
        "results_total": len(candidates),
        "results_dropped": dropped,
        "truncated": dropped > 0,
    }


def _exit_fields(result: object) -> dict:
    if not isinstance(result, dict):
        return {}
    status = result.get("status")
    results = result.get("results")
    return {
        # The review continues without the scanner, so "unavailable" is a
        # fallback, not a failure.
        "outcome": "ok" if status == "complete" else "fallback",
        "scanner_status": status,
        "scanner_results": len(results) if isinstance(results, list) else None,
        "reason_code": result.get("reason"),
    }


@obs.step("scan", result_fields=_exit_fields)
def handler(event: dict, _context: object, s3_client: S3Client | None = None) -> dict:
    work_dir = tempfile.mkdtemp(prefix="archibrief-scan-")
    try:
        client = s3_client or S3Client(bucket=event["report_bucket"])
        archive_path = os.path.join(work_dir, "archive.tar")
        with open(archive_path, "wb") as fh:
            version = event.get("archive_s3_version")
            fh.write(
                client.get_object(event["archive_s3_key"], version_id=version)
                if version
                else client.get_object(event["archive_s3_key"])
            )
        scan_dir = os.path.join(work_dir, "files")
        files = extract_archive(archive_path, scan_dir)
        result = scan_files(scan_dir, files)
    except IngestRejected:
        # Ingest already rejects these; the scanner has nothing to add.
        result = {"status": "unavailable", "tool": "trivy", "reason": "archive_rejected"}
    except subprocess.TimeoutExpired:
        result = {"status": "unavailable", "tool": "trivy", "reason": "timeout"}
    except Exception as exc:  # noqa: BLE001 — the review continues without the scanner
        result = {"status": "unavailable", "tool": "trivy", "reason": type(exc).__name__}
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)
    return result
