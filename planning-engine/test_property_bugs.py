"""Property-based tests turning every historical planning-engine bug and Z3 counterexample into universal properties.

Each property test cites the originating git commit SHA or Z3 invariant ID.
"""
from __future__ import annotations

import logging
import os
import re
import tempfile
from pathlib import Path

from hypothesis import HealthCheck, example, given, settings, strategies as st

from advisor import AdvisorPrivacyCodec, MAX_WEEKLY_MINUTES, build_deterministic_analysis
from bedrock_credentials import BedrockCredentialError, resolve_bedrock_bearer
from models import AdvisorAnalyzeRequest, SolveScheduleRequest
from normative import NormativeRequest, NormativeRetriever, URLS
from normative_relevance import ambiguous_followup, contextual_question, facets, focus_documents
from rag_diagnostics import RETRIEVAL_GAPS, log_retrieval_failure, retrieval_failure
from solver import solve_academic_schedule
from test_solver_scale import assert_hard_constraints


# ---------------------------------------------------------------------------
# @bugfix 457dafd — Safe RAG degradation reasons & honest retrieval mode
# ---------------------------------------------------------------------------
@given(raw_code=st.one_of(st.none(), st.integers(), st.text(max_size=120)))
@settings(max_examples=120)
def test_prop_457dafd_retrieval_failure_always_allowlisted_and_no_secret_leak(raw_code):
    safe = retrieval_failure(raw_code)
    assert safe in RETRIEVAL_GAPS
    if isinstance(raw_code, str) and raw_code not in RETRIEVAL_GAPS:
        assert safe == "search_failed"


@given(secret_payload=st.text(min_size=12, max_size=60, alphabet=st.characters(whitelist_categories=("L", "N"))))
@settings(max_examples=50, suppress_health_check=[HealthCheck.function_scoped_fixture])
def test_prop_457dafd_log_never_emits_arbitrary_payload(secret_payload, caplog):
    if secret_payload in RETRIEVAL_GAPS:
        return
    with caplog.at_level(logging.WARNING, logger="planning.rag"):
        caplog.clear()
        log_retrieval_failure(f"postgres://user:{secret_payload}@db:5432/sum")
        assert all(secret_payload not in rec.getMessage() for rec in caplog.records)
        assert any("reason=search_failed" in rec.getMessage() for rec in caplog.records)


# ---------------------------------------------------------------------------
# @bugfix 1fb2e7e — Shared mounted Bedrock bearer credentials safety
# ---------------------------------------------------------------------------
_VALID_TOKEN_CHARS = st.characters(whitelist_categories=(), whitelist_characters="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._~+/-")


@given(
    direct=st.text(min_size=1, max_size=80, alphabet=_VALID_TOKEN_CHARS),
    file_tok=st.text(min_size=1, max_size=80, alphabet=_VALID_TOKEN_CHARS),
)
@settings(max_examples=60)
def test_prop_1fb2e7e_direct_bearer_takes_precedence_and_env_unchanged(direct, file_tok):
    env_before = dict(os.environ)
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", delete=False) as fh:
        fh.write(file_tok)
        fpath = fh.name
    try:
        res_direct = resolve_bedrock_bearer({"AWS_BEARER_TOKEN_BEDROCK": direct, "AWS_BEARER_TOKEN_BEDROCK_FILE": fpath})
        assert res_direct == direct.strip()
        res_file = resolve_bedrock_bearer({"AWS_BEARER_TOKEN_BEDROCK_FILE": fpath})
        assert res_file == file_tok.strip()
        assert dict(os.environ) == env_before
    finally:
        Path(fpath).unlink(missing_ok=True)


@given(bad_tok=st.text(min_size=1, max_size=40).filter(
    lambda s: any(c in s.strip() for c in " !@#$%^&*()[]{}\"'<>?\\|;:")
))
@example(bad_tok="a b")
@settings(max_examples=60)
def test_prop_1fb2e7e_invalid_bearer_rejected_without_leaking_secret(bad_tok):
    try:
        resolve_bedrock_bearer({"AWS_BEARER_TOKEN_BEDROCK": bad_tok})
        assert False, "Expected BedrockCredentialError"
    except BedrockCredentialError as err:
        if len(bad_tok.strip()) >= 4:
            assert bad_tok.strip() not in str(err)


@given(bad_tok=st.just("0 "))
@example(bad_tok="0 ")
def test_prop_1fb2e7e_bearer_strips_surrounding_whitespace(bad_tok):
    assert resolve_bedrock_bearer({"AWS_BEARER_TOKEN_BEDROCK": bad_tok}) == "0"


# ---------------------------------------------------------------------------
# @bugfix 3be0b57 & 6923cae & INV-09 — Normative RAG relevance, honesty & allowlist
# ---------------------------------------------------------------------------
_RETRIEVER = NormativeRetriever(env={"SUM_RAG_GENERATION_MODE": "extractive"})


@given(
    question=st.sampled_from([
        "¿Cuál es la carga lectiva máxima de un docente ordinario?",
        "¿Cuánto dura una hora académica?",
        "¿Cuál es la escala salarial y fecha de pago de un profesor?",
        "¿Y en ese caso quién aprueba eso?",
        "¿Las horas de posgrado cuentan como carga?",
        "¿Qué pasa con investigadores RENACYT?",
        "¿Qué estudios de maestría o doctorado aplican?",
    ]),
    teacher_type=st.sampled_from(["ordinario", "contratado", "unknown"]),
    period=st.sampled_from(["2026-I", "2026-II", "2027-I", "2027-II"]),
    as_of=st.sampled_from(["2026-01-01", "2026-04-15", "2029-12-31"]),
    prev_q=st.one_of(st.none(), st.just("¿Cuál es la carga lectiva máxima de un docente ordinario?")),
)
@settings(max_examples=80)
def test_prop_3be0b57_normative_honesty_and_allowlist(question, teacher_type, period, as_of, prev_q):
    req_kwargs = dict(question=question, facultyId="FISI", academicPeriod=period, asOf=as_of, teacherType=teacher_type)
    if prev_q is not None:
        req_kwargs["previousQuestion"] = prev_q
    res = _RETRIEVER.query(NormativeRequest(**req_kwargs))
    assert len(res.citations) <= 8
    for cit in res.citations:
        assert cit.url in URLS
        assert cit.page >= 1
    if teacher_type != "ordinario":
        assert res.status != "supported"
    if ambiguous_followup(question) and prev_q is None:
        assert res.citations == []
        assert res.status == "not-determined"
    # Without vector repository configured, degraded retrieval NEVER claims hybrid.
    assert res.retrievalMode != "hybrid"
    assert res.nextStep is not None and len(res.nextStep) > 0


@given(prev=st.text(min_size=5, max_size=80))
@settings(max_examples=40)
def test_prop_3be0b57_contextual_question_only_resolves_anaphora(prev):
    resolved, used_prev = contextual_question("¿Y en ese caso?", prev)
    assert used_prev is True and resolved == prev
    explicit_q = "¿Cuál es la carga lectiva máxima de un docente?"
    resolved2, used_prev2 = contextual_question(explicit_q, prev)
    assert used_prev2 is False and resolved2 == explicit_q
    assert facets("¿Cuál es la escala salarial y fecha de pago de un profesor?") == "salary"
    assert len(focus_documents([], None)) == 0


# ---------------------------------------------------------------------------
# @bugfix e317895 & INV-15 & INV-16 — Solver hard constraints, multi-room & precheck order
# ---------------------------------------------------------------------------
@given(
    n_rooms=st.integers(min_value=2, max_value=4),
    n_sections=st.integers(min_value=2, max_value=4),
    start_step=st.sampled_from([30, 60]),
)
@settings(max_examples=40, deadline=None)
def test_prop_e317895_inv15_bounded_room_selection_solves_feasible_instances(n_rooms, n_sections, start_step):
    k = min(n_rooms, n_sections)
    win = [dict(day=1, startMinute=480, endMinute=540)]
    courses = [
        dict(courseId=f"C{i}", cycle=1 + (i % 5), estimatedDemand=30, targetCapacity=30,
             weeklySessions=[dict(id="w1", durationMinutes=60, type="T")])
        for i in range(k)
    ]
    sections = [dict(id=f"S{i}", courseId=f"C{i}", capacity=30, cycle=1 + (i % 5), ordinal=1) for i in range(k)]
    reqs = [dict(id=f"S{i}:0", sectionId=f"S{i}", courseId=f"C{i}", order=0, durationMinutes=60, type="T") for i in range(k)]
    teachers = [dict(id=f"T{i}", courseIds=[f"C{i}"], maxWeeklyMinutes=600, availability=win) for i in range(k)]
    rooms = [dict(id=f"R{j}", capacity=40, kind="classroom", availability=win) for j in range(n_rooms)]
    req = SolveScheduleRequest.model_validate(dict(
        courses=courses, sections=sections, requirements=reqs, teachers=teachers,
        rooms=rooms, windows=win, startStepMinutes=start_step, maxTimeSeconds=1.0,
    ))
    sol = solve_academic_schedule(req)
    assert_hard_constraints(req, sol)
    assert sol.status == "complete"
    assert len(sol.assignments) == k


@given(
    room_cap=st.integers(min_value=15, max_value=60),
    excess=st.integers(min_value=1, max_value=40),
    small_cap=st.integers(min_value=5, max_value=60),
)
@settings(max_examples=40, deadline=None)
def test_prop_inv16_precheck_never_drops_room_feasible_section_for_infeasible(room_cap, excess, small_cap):
    if small_cap > room_cap:
        small_cap = room_cap
    big_cap = room_cap + excess
    win = [dict(day=1, startMinute=480, endMinute=600)]
    req = SolveScheduleRequest.model_validate(dict(
        courses=[dict(courseId="C0", cycle=1, estimatedDemand=60, targetCapacity=30,
                      weeklySessions=[dict(id="w1", durationMinutes=60, type="T")])],
        sections=[
            dict(id="S1", courseId="C0", capacity=big_cap, cycle=1, ordinal=1),
            dict(id="S2", courseId="C0", capacity=small_cap, cycle=1, ordinal=2),
        ],
        requirements=[
            dict(id="S1:0", sectionId="S1", courseId="C0", order=0, durationMinutes=60, type="T"),
            dict(id="S2:0", sectionId="S2", courseId="C0", order=0, durationMinutes=60, type="T"),
        ],
        teachers=[dict(id="T0", courseIds=["C0"], maxWeeklyMinutes=60, availability=win)],
        rooms=[dict(id="R0", capacity=room_cap, kind="classroom", availability=win)],
        windows=win, startStepMinutes=60, maxTimeSeconds=1.0,
    ))
    sol = solve_academic_schedule(req)
    assert_hard_constraints(req, sol)
    assert len(sol.assignments) == 1
    assert sol.assignments[0].sectionId == "S2"


# ---------------------------------------------------------------------------
# @bugfix advisor-privacy & INV-17 — Privacy codec & bounded load recommendations
# ---------------------------------------------------------------------------
@given(
    names=st.lists(
        st.text(min_size=4, max_size=18, alphabet=st.characters(whitelist_categories=("Lu", "Ll"))),
        min_size=1, max_size=8, unique_by=str.casefold,
    )
)
@example(names=["DOCE"])
@settings(max_examples=60)
def test_prop_advisor_privacy_codec_removes_names_and_is_idempotent(names):
    teacher_map = {f"T_{i:02d}": nm for i, nm in enumerate(names)}
    codec = AdvisorPrivacyCodec(teacher_map)
    text = " | ".join(f"Docente {nm} ({tid}) tiene carga" for tid, nm in teacher_map.items())
    sanitized = codec.sanitize_text(text)
    for tid, nm in teacher_map.items():
        assert tid.casefold() not in sanitized.casefold()
        assert re.search(rf"(?<!\w){re.escape(nm)}(?!\w)", sanitized, re.IGNORECASE) is None
    # Idempotence: sanitizing already-sanitized text produces identical output
    assert codec.sanitize_text(sanitized) == sanitized
    # Rehydration restores every name
    rehydrated = codec.rehydrate_text(sanitized)
    for nm in names:
        assert nm in rehydrated


@given(
    cur_max=st.integers(min_value=60, max_value=2340),
    pending_dur=st.integers(min_value=60, max_value=1200),
)
@settings(max_examples=50)
def test_prop_inv17_advisor_load_patch_bounded_and_not_default(cur_max, pending_dur):
    win = [dict(day=1, startMinute=480, endMinute=1200)]
    req = AdvisorAnalyzeRequest.model_validate(dict(
        proposalId="p1", editVersion=0,
        courses=[dict(courseId="C1", cycle=1, estimatedDemand=90, targetCapacity=45,
                      weeklySessions=[dict(id="w1", durationMinutes=min(pending_dur, 600), type="T")])],
        sections=[dict(id="S1", courseId="C1", capacity=45, cycle=1, ordinal=1)],
        requirements=[dict(id="S1:0", sectionId="S1", courseId="C1", order=0, durationMinutes=min(pending_dur, 600), type="T")],
        teachers=[dict(id="T1", name="Prof Uno", courseIds=["C1"], maxWeeklyMinutes=cur_max, availability=win)],
        rooms=[dict(id="R1", capacity=45, kind="classroom", availability=win)],
        windows=win,
        assignments=[],
        diagnostics=[],
        pending=[dict(sessionId="S1:0", sectionId="S1", courseId="C1", durationMinutes=pending_dur + cur_max)],
    ))
    _, _, recs, _ = build_deterministic_analysis(req)
    load_recs = [r for r in recs if r.patch.kind == "increase_teacher_load"]
    assert len(load_recs) == 1
    assert load_recs[0].recommendedByDefault is False
    for adj in load_recs[0].patch.adjustments:
        assert cur_max < adj.nextMaxWeeklyMinutes <= MAX_WEEKLY_MINUTES
