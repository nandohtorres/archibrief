"""Check docs/feature-map.md against the repository.

Fails (exit 1) when the map is missing, has no feature tables, or a
backticked path in a Code or Proof column doesn't exist.

With --base REF it also compares the change against REF: if files under a
mapped Code path changed but the map didn't, it prints a warning (exit 0).
The warning is skipped when "Feature map: no change needed" appears in a
commit message since REF, in --note, or in the FEATURE_MAP_NOTE environment
variable (CI passes the pull request body there).

Standard library only, so CI can run it before installing anything:

    python scripts/check_feature_map.py
    python scripts/check_feature_map.py --base origin/master
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MAP_PATH = "docs/feature-map.md"
ACK_PHRASE = "feature map: no change needed"
CHECKED_COLUMNS = ("code", "proof")
BACKTICKED = re.compile(r"`([^`]+)`")


@dataclass(frozen=True)
class MappedPath:
    line: int
    column: str
    path: str


def _cells(line: str) -> list[str]:
    return [cell.strip() for cell in line.strip().strip("|").split("|")]


def mapped_paths(text: str) -> list[MappedPath]:
    """Backticked paths in the Code and Proof columns of every table."""
    found: list[MappedPath] = []
    columns: dict[str, int] = {}
    for number, line in enumerate(text.splitlines(), start=1):
        if not line.lstrip().startswith("|"):
            columns = {}
            continue
        cells = _cells(line)
        if not columns:
            columns = {
                name.lower(): index
                for index, name in enumerate(cells)
                if name.lower() in CHECKED_COLUMNS
            }
            continue
        if all(set(cell) <= set("-: ") for cell in cells):
            continue
        for name, index in columns.items():
            if index < len(cells):
                for token in BACKTICKED.findall(cells[index]):
                    found.append(MappedPath(number, name, token.strip()))
    return found


def missing_paths(paths: list[MappedPath], root: Path) -> list[MappedPath]:
    return [entry for entry in paths if not (root / entry.path.rstrip("/")).exists()]


def _git(root: Path, *args: str) -> str | None:
    result = subprocess.run(["git", *args], cwd=root, capture_output=True, text=True, check=False)
    return result.stdout if result.returncode == 0 else None


def changed_files(root: Path, base: str) -> list[str] | None:
    """Files changed since the merge base with REF (or REF itself if shallow)."""
    for spec in (f"{base}...HEAD", base):
        output = _git(root, "diff", "--name-only", spec)
        if output is not None:
            return [line for line in output.splitlines() if line]
    return None


def acknowledged(root: Path, base: str, note: str) -> bool:
    messages = _git(root, "log", "--format=%B", f"{base}..HEAD") or ""
    text = " ".join([note, os.environ.get("FEATURE_MAP_NOTE", ""), messages])
    return ACK_PHRASE in text.lower()


def stale_map_paths(changed: list[str], code_paths: list[str]) -> list[str]:
    """Changed files under a mapped Code path, when the map itself didn't change."""
    if MAP_PATH in changed:
        return []
    prefixes = {path.rstrip("/") for path in code_paths}
    return sorted(
        {
            file
            for file in changed
            for prefix in prefixes
            if file == prefix or file.startswith(prefix + "/")
        }
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--base", help="git ref to compare against, e.g. origin/master")
    parser.add_argument("--note", default="", help='e.g. "Feature map: no change needed"')
    args = parser.parse_args(argv)

    map_file = args.root / MAP_PATH
    if not map_file.is_file():
        print(f"FAIL: {MAP_PATH} is missing.", file=sys.stderr)
        return 1
    paths = mapped_paths(map_file.read_text(encoding="utf-8"))
    if not paths:
        print(f"FAIL: {MAP_PATH} has no backticked Code/Proof paths.", file=sys.stderr)
        return 1
    missing = missing_paths(paths, args.root)
    for entry in missing:
        print(
            f"FAIL: {MAP_PATH}:{entry.line} {entry.column} path does not exist: {entry.path}",
            file=sys.stderr,
        )
    if missing:
        return 1
    print(f"OK: {len(paths)} Code/Proof paths in {MAP_PATH} exist.")

    if args.base:
        changed = changed_files(args.root, args.base)
        if changed is None:
            print(f"WARN: could not diff against {args.base}; skipped the staleness check.")
            return 0
        code_paths = [entry.path for entry in paths if entry.column == "code"]
        stale = stale_map_paths(changed, code_paths)
        if stale and not acknowledged(args.root, args.base, args.note):
            prefix = "::warning::" if os.environ.get("GITHUB_ACTIONS") else "WARN: "
            print(
                f"{prefix}{len(stale)} file(s) under mapped feature code changed but "
                f"{MAP_PATH} did not. Update the feature's row, or say "
                f'"Feature map: no change needed" in a commit message or the PR body.'
            )
            for file in stale:
                print(f"  {file}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
