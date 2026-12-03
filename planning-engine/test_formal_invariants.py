"""Pytest entrypoint for Z3 SMT formal invariant verification."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "formal"))
from verify_invariants import verify_all


def test_all_formal_z3_invariants_proved_and_counterexamples_fixed():
    results = verify_all()
    assert len(results) == 18
    for item in results:
        assert "PROVED (UNSAT)" in item.status, f"{item.id} failed: {item}"
        if item.live_fixed is not None:
            assert item.live_fixed is True, f"{item.id} counterexample not fixed live"
