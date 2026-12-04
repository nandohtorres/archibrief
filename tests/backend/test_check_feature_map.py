"""scripts/check_feature_map.py: path checks and the staleness warning."""

from pathlib import Path

from scripts.check_feature_map import MAP_PATH, main, mapped_paths, stale_map_paths

MAP = """# Map

| Feature | Status | Code | Proof | Public description | Notes |
| --- | --- | --- | --- | --- | --- |
| Rules | live #69 | `backend/rules.py`, `backend/rules/` | `tests/test_rules.py` | Rules. | `not/checked.py` |
| Gone | dropped | none | none | don't claim | |

Prose with `outside/a/table.py` is ignored.
"""


def _repo(tmp_path: Path, text: str = MAP, *, create: tuple[str, ...] = ()) -> Path:
    (tmp_path / "docs").mkdir()
    (tmp_path / MAP_PATH).write_text(text, encoding="utf-8")
    for relative in create:
        target = tmp_path / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        if relative.endswith("/"):
            target.mkdir(exist_ok=True)
        else:
            target.write_text("", encoding="utf-8")
    return tmp_path


def test_reads_only_code_and_proof_columns() -> None:
    found = [(entry.column, entry.path) for entry in mapped_paths(MAP)]
    assert found == [
        ("code", "backend/rules.py"),
        ("code", "backend/rules/"),
        ("proof", "tests/test_rules.py"),
    ]


def test_passes_when_every_path_exists(tmp_path: Path) -> None:
    root = _repo(tmp_path, create=("backend/rules.py", "backend/rules/", "tests/test_rules.py"))
    assert main(["--root", str(root)]) == 0


def test_fails_on_a_missing_path(tmp_path: Path, capsys) -> None:
    root = _repo(tmp_path, create=("backend/rules.py", "backend/rules/"))
    assert main(["--root", str(root)]) == 1
    assert "tests/test_rules.py" in capsys.readouterr().err


def test_fails_when_the_map_is_missing(tmp_path: Path) -> None:
    assert main(["--root", str(tmp_path)]) == 1


def test_warns_only_for_mapped_code_when_the_map_is_unchanged() -> None:
    changed = ["backend/rules/new.py", "backend/rulesets.py", "README.md"]
    assert stale_map_paths(changed, ["backend/rules/"]) == ["backend/rules/new.py"]
    assert stale_map_paths([*changed, MAP_PATH], ["backend/rules/"]) == []
