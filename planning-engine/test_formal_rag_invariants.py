"""Pytest harness running the Z3 SMT formal proofs for the RAG & assistant stack."""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "formal"))

from verify_rag_invariants import verify_all


def test_all_rag_formal_invariants_proved_unsat():
    results = verify_all()
    assert len(results) == 12
    for item in results:
        assert "PROVED (UNSAT)" in item.status, f"{item.id} failed: {item}"
        if item.live_fixed is not None:
            assert item.live_fixed is True, f"{item.id} live check failed"
