from __future__ import annotations

import re
from pathlib import Path

from assistant import graph

ENGINE_DIR = Path(__file__).resolve().parent
DOC_PATH = ENGINE_DIR / "docs" / "assistant-architecture.md"
FORBIDDEN_STALE_REFERENCES = (
    "Nothing here is implemented yet",
    "state.py",
    "build_patch",
    "get_rule",
)


def check_architecture_doc(doc_text: str, doc_dir: Path) -> list[str]:
    errors: list[str] = []

    assistant_dir = ENGINE_DIR / "assistant"
    modules = sorted(
        p.name for p in assistant_dir.glob("*.py") if p.name != "__init__.py"
    )
    for mod in modules:
        if mod not in doc_text:
            errors.append(f"Missing assistant module in doc: {mod}")

    nodes = sorted(
        name for name in graph._TURN_GRAPH.nodes if not name.startswith("__")
    )
    for node in nodes:
        if node not in doc_text:
            errors.append(f"Missing LangGraph node in doc: {node}")

    for strategy in graph.OUTCOME_STRATEGIES:
        if strategy.name not in doc_text:
            errors.append(f"Missing TurnOutcome strategy in doc: {strategy.name}")

    for stale in FORBIDDEN_STALE_REFERENCES:
        if stale in doc_text:
            errors.append(f"Stale pre-implementation reference in doc: {stale}")

    stripped = re.sub(r"```[\s\S]*?```", "", doc_text)
    for match in re.finditer(r"\[[^\]]+\]\(([^)#\s]+)(?:#[^)\s]*)?\)", stripped):
        target = match.group(1)
        if re.match(r"^(?:https?:|mailto:|#)", target, re.I):
            continue
        resolved = (doc_dir / target).resolve()
        if not resolved.exists():
            errors.append(f"Broken relative link in doc: {target}")

    return errors


def test_assistant_architecture_doc_matches_code():
    assert DOC_PATH.exists(), f"Missing {DOC_PATH}"
    errors = check_architecture_doc(DOC_PATH.read_text(encoding="utf-8"), DOC_PATH.parent)
    assert errors == [], "\n".join(errors)


def test_architecture_doc_sync_fails_on_stale_or_missing_entries():
    stale = "Nothing here is implemented yet. Uses state.py and [missing](./nope.md)."
    errors = check_architecture_doc(stale, DOC_PATH.parent)
    assert any("Missing assistant module" in e for e in errors)
    assert any("Missing LangGraph node" in e for e in errors)
    assert any("Missing TurnOutcome strategy" in e for e in errors)
    assert any("Stale pre-implementation reference" in e for e in errors)
    assert any("Broken relative link" in e for e in errors)
