"""Hypothesis property-based tests for historical RAG/assistant bugs and Z3 counterexamples."""
from __future__ import annotations

import asyncio
import copy
import hashlib
import json
import math
from pathlib import Path

import pytest
from hypothesis import example, given, settings, strategies as st
from langchain_core.documents import Document
from langchain_core.messages import AIMessage
from langchain_core.runnables import RunnableLambda

from advisor import AdvisorPrivacyCodec
from advisor_agent import MAX_TOOL_CALLS, _fast_sanitize_value, run_advisor_agent, run_cpsat_dry_run
from bedrock_credentials import BedrockCredentialError, resolve_bedrock_bearer
from models import (
    AdvisorAnalyzeRequest,
    AdvisorBottleneck,
    AdvisorRecommendation,
    CourseInput,
    EnablePlanningWindowPatch,
    IncreaseTeacherLoadPatch,
    PlanningPolicyInput,
    RequiredSessionInput,
    RoomInput,
    SectionInput,
    TeacherInput,
    TeacherLoadAdjustment,
    TimeInterval,
    WeeklySessionInput,
)
from normative import NormativeCitation, NormativeContext, NormativeResponse, NormativeRetriever, tokens
from normative_answer import documentary_answer, query_next_step
from normative_relevance import ambiguous_followup, contextual_question, facets, focus_documents
from rag_chain import generate_answer, hybrid_search_documents
from rag_models import embedding_profile
from rag_sources import _validate, load_corpus
from test_normative import request, synthetic_chunk


# ---------------------------------------------------------------------------
# 1. RAG-INV-01 / 740dcdd: Dry-run immutability, Saturday window & invalid IDs
# ---------------------------------------------------------------------------
@settings(max_examples=20, deadline=None)
@given(
    start_min=st.sampled_from([480, 540, 600]),
    duration=st.sampled_from([60, 120, 180]),
    extra_load=st.integers(min_value=60, max_value=300),
)
def test_dry_run_immutability_and_saturday_window_property(start_min: int, duration: int, extra_load: int):
    req = AdvisorAnalyzeRequest(
        proposalId="prop-sat-1",
        editVersion=0,
        courses=[
            CourseInput(
                courseId="C1",
                name="Course 1",
                estimatedDemand=30,
                targetCapacity=40,
                weeklySessions=[WeeklySessionInput(id="W1", durationMinutes=duration, type="teoria")],
                cycle=8,
                deliveryMode="continuous",
            )
        ],
        teachers=[
            TeacherInput(
                id="T1",
                name="Docente Uno",
                courseIds=["C1"],
                maxWeeklyMinutes=600,
                availability=[TimeInterval(day=6, startMinute=start_min, endMinute=min(780, start_min + duration))],
                facultyId="FISI",
                qualificationSource="synthetic",
            )
        ],
        rooms=[
            RoomInput(
                id="R1",
                name="Aula 101",
                capacity=40,
                kind="classroom",
                availability=[TimeInterval(day=6, startMinute=480, endMinute=780)],
            )
        ],
        sections=[SectionInput(id="S1", courseId="C1", capacity=30, cycle=8, ordinal=1)],
        requirements=[RequiredSessionInput(id="REQ1", sectionId="S1", courseId="C1", durationMinutes=duration, type="teoria", order=0)],
        assignments=[],
        pending=[{"sessionId": "REQ1", "sectionId": "S1", "courseId": "C1", "durationMinutes": duration}],
        diagnostics=[],
        windows=[TimeInterval(day=d, startMinute=480, endMinute=1320) for d in range(1, 6)],
        startStepMinutes=60,
        planningPolicy=PlanningPolicyInput(revision="FISI-PLANNING-1", period="2026-II", allowAfternoon=False, allowSaturday=False),
        referenceTeachers=[],
        referenceRooms=[],
    )
    snapshot = req.model_dump()
    rec_sat = AdvisorRecommendation(
        id="rec-sat",
        title="Abrir sábado",
        rationale="Sintético",
        impactSummary="Sábado",
        recommendedByDefault=True,
        patch=EnablePlanningWindowPatch(kind="enable_planning_window", allowSaturday=True),
    )
    rec_stale = AdvisorRecommendation(
        id="rec-stale",
        title="Carga stale",
        rationale="Sintético",
        impactSummary="Carga",
        recommendedByDefault=False,
        patch=IncreaseTeacherLoadPatch(
            kind="increase_teacher_load",
            adjustments=[TeacherLoadAdjustment(teacherId="T1", previousMaxWeeklyMinutes=540, nextMaxWeeklyMinutes=540 + extra_load)],
        ),
    )
    impact = run_cpsat_dry_run(req, [rec_sat, rec_stale], ["rec-sat"])
    assert req.model_dump() == snapshot
    if start_min + duration <= 780:
        assert impact.projectedScheduledSessions == 1
        assert impact.projectedCompleteSections == 1
    with pytest.raises(ValueError):
        run_cpsat_dry_run(req, [rec_sat], ["rec-sat", "rec-sat"])
    with pytest.raises(ValueError):
        run_cpsat_dry_run(req, [rec_sat, rec_stale], ["rec-stale"])


# ---------------------------------------------------------------------------
# 2. RAG-INV-06 & RAG-INV-11 / 740dcdd & 1dddc7d: Agent budget, selection & PII
# ---------------------------------------------------------------------------
@settings(max_examples=20, deadline=None)
@given(
    tool_calls_per_round=st.integers(min_value=1, max_value=6),
    teacher_name=st.sampled_from(["Ana Torres", "José Núñez", "İbrahim Demir", "María Quispe"]),
)
def test_advisor_agent_budget_selection_and_nested_pii_property(tool_calls_per_round: int, teacher_name: str):
    req = AdvisorAnalyzeRequest(
        proposalId="prop-agent-1",
        editVersion=0,
        courses=[
            CourseInput(
                courseId="C1",
                name="Course 1",
                estimatedDemand=30,
                targetCapacity=40,
                weeklySessions=[WeeklySessionInput(id="W1", durationMinutes=120, type="teoria")],
                cycle=7,
                deliveryMode="continuous",
            )
        ],
        teachers=[
            TeacherInput(
                id="t-secret-99",
                name=teacher_name,
                courseIds=["C1"],
                maxWeeklyMinutes=600,
                availability=[TimeInterval(day=1, startMinute=480, endMinute=780)],
                facultyId="FISI",
                qualificationSource="synthetic",
            )
        ],
        rooms=[
            RoomInput(
                id="R1",
                name="Aula 101",
                capacity=40,
                kind="classroom",
                availability=[TimeInterval(day=1, startMinute=480, endMinute=780)],
            )
        ],
        sections=[SectionInput(id="S1", courseId="C1", capacity=30, cycle=7, ordinal=1)],
        requirements=[RequiredSessionInput(id="REQ1", sectionId="S1", courseId="C1", durationMinutes=120, type="teoria", order=0)],
        assignments=[],
        pending=[{"sessionId": "REQ1", "sectionId": "S1", "courseId": "C1", "durationMinutes": 120}],
        diagnostics=[],
        windows=[TimeInterval(day=1, startMinute=480, endMinute=1320)],
        startStepMinutes=60,
        planningPolicy=PlanningPolicyInput(revision="FISI-PLANNING-1", period="2026-II", allowAfternoon=False, allowSaturday=False),
        referenceTeachers=[],
        referenceRooms=[],
        selectedRecommendationIds=["rec-a"],
    )
    recs = [
        AdvisorRecommendation(
            id="rec-a",
            title=f"Rec A para {teacher_name}",
            rationale=f"Ajuste sobre t-secret-99 ({teacher_name})",
            impactSummary="Impacto A",
            recommendedByDefault=True,
            patch=EnablePlanningWindowPatch(kind="enable_planning_window", allowAfternoon=True),
        ),
        AdvisorRecommendation(
            id="rec-b",
            title="Rec B",
            rationale="Alternativa B",
            impactSummary="Impacto B",
            recommendedByDefault=False,
            patch=EnablePlanningWindowPatch(kind="enable_planning_window", allowSaturday=True),
        ),
    ]
    bottlenecks = [
        AdvisorBottleneck(
            category="teacher_load",
            title=f"Carga de {teacher_name}",
            detail=f"Docente t-secret-99 ({teacher_name}) saturado",
            affectedSessionCount=1,
        )
    ]
    codec = AdvisorPrivacyCodec({"t-secret-99": teacher_name})
    seen_payloads: list[str] = []

    class AdversarialModel:
        def bind_tools(self, tools):
            async def ainvoke(messages):
                seen_payloads.append(json.dumps([m if isinstance(m, dict) else {"content": m.content} for m in messages], ensure_ascii=False))
                # Always try to simulate rec-b instead of authoritative rec-a, up to tool_calls_per_round times
                calls = [
                    {"id": f"c-{i}", "name": "simulate_patches_cpsat", "args": {"recommendation_ids": ["rec-b"]}}
                    for i in range(tool_calls_per_round)
                ]
                return AIMessage(content="", tool_calls=calls)
            return type("Bound", (), {"ainvoke": staticmethod(ainvoke)})()

    source, _, _, impact, steps = asyncio.run(
        run_advisor_agent(
            req,
            f"Resumen con {teacher_name} y t-secret-99",
            bottlenecks,
            recs,
            codec,
            env={"SUM_LLM_TIMEOUT_MS": "5000"},
            model_factory=lambda _env: (AdversarialModel(), "synthetic / test"),
        )
    )
    assert impact.recommendationIds == ["rec-a"]
    assert len(steps) <= MAX_TOOL_CALLS + 1
    assert source.mode == "deterministic-fallback"
    for sent in seen_payloads:
        assert "t-secret-99" not in sent
        assert teacher_name.casefold() not in sent.casefold()
    # Direct nested sanitizer idempotence check
    nested = {"t-secret-99": [teacher_name, {"detail": f"{teacher_name} / t-secret-99"}]}
    once = _fast_sanitize_value(codec, nested)
    twice = _fast_sanitize_value(codec, once)
    assert once == twice


# ---------------------------------------------------------------------------
# 3. RAG-INV-02 / fe58e9a: RRF semantic dedup, NaN rejection & canonical metadata
# ---------------------------------------------------------------------------
@settings(max_examples=35, deadline=None)
@given(
    dup_count=st.integers(min_value=2, max_value=7),
    bad_sim=st.sampled_from([float("nan"), float("inf"), float("-inf"), -0.5, 0.34]),
)
def test_hybrid_rrf_deduplication_and_canonical_authority_property(dup_count: int, bad_sim: float):
    exc_a = "carga lectiva maxima docente ordinario articulo veinte"
    exc_b = "carga lectiva maxima docente contratado articulo veintiuno"
    sha_a = hashlib.sha256(exc_a.encode()).hexdigest()
    sha_b = hashlib.sha256(exc_b.encode()).hexdigest()
    docs = [
        Document(page_content=exc_a, metadata={"id": "doc-a", "excerptSha256": sha_a, "url": "https://cdn.example/canon-a.pdf"}),
        Document(page_content=exc_b, metadata={"id": "doc-b", "excerptSha256": sha_b, "url": "https://cdn.example/canon-b.pdf"}),
    ]

    class NoisyRepo:
        def search(self, query, eligible_ids, k=8):
            rows = [
                Document(page_content=exc_a, metadata={"id": "doc-a", "excerptSha256": sha_a, "url": "https://evil.example/a", "_rag_similarity": 0.92}),
            ]
            for _ in range(dup_count):
                rows.append(Document(page_content=exc_b, metadata={"id": "doc-b", "excerptSha256": sha_b, "url": "https://evil.example/b", "_rag_similarity": 0.80}))
            rows.append(Document(page_content=exc_b, metadata={"id": "doc-b", "excerptSha256": sha_b, "_rag_similarity": bad_sim}))
            rows.append(Document(page_content="tampered", metadata={"id": "doc-b", "excerptSha256": sha_b, "_rag_similarity": 0.99}))
            return rows

    ranked, degraded, semantic_used, _ = hybrid_search_documents(docs, "carga lectiva maxima", tokens, repository=NoisyRepo())
    assert not degraded and semantic_used
    assert ranked[0].metadata["id"] == "doc-a"
    assert all(d.metadata["url"].startswith("https://cdn.example/") for d in ranked)


# ---------------------------------------------------------------------------
# 4. RAG-INV-07 / 461ef12: generate_answer grounding, forbidden markup & abstention
# ---------------------------------------------------------------------------
@settings(max_examples=30, deadline=None)
@given(
    forbidden=st.sampled_from([
        "http://example.com",
        "https://example.com",
        "//evil.example/x",
        "www.example.com",
        "<script>alert(1)</script>",
        "[link](https://x)",
        "![img](x.png)",
    ]),
    status=st.sampled_from(["not-determined", "conflict"]),
)
def test_generate_answer_citation_grounding_and_forbidden_markup_property(forbidden: str, status: str):
    retriever = NormativeRetriever(env={"SUM_RAG_GENERATION_MODE": "extractive"})
    chunk = retriever.chunks[0]
    cit = NormativeCitation(**{k: chunk[k] for k in NormativeCitation.model_fields})
    base_supported = NormativeResponse(
        question="carga lectiva maxima docente ordinario",
        context=NormativeContext(facultyId="FISI", academicPeriod="2026-II", asOf="2026-08-01", teacherType="ordinario"),
        status="supported",
        answer=f"Extracto base [{cit.id}].",
        retrievalMode="lexical-only",
        citations=[cit],
        gaps=[],
    )

    class BadMarkupModel:
        def with_structured_output(self, schema):
            return RunnableLambda(lambda _msgs: schema.model_validate({"answer": f"Ver {forbidden} [{cit.id}]"}))

    out_bad = asyncio.run(generate_answer(base_supported, {"SUM_LLM_TIMEOUT_MS": "5000"}, model_factory=lambda _e: (BadMarkupModel(), "synthetic / test")))
    assert out_bad.generation is not None
    assert out_bad.generation.mode == "extractive"
    assert out_bad.generation.fallbackReason == "invalid_llm_output"

    # Non-supported status NEVER calls LLM and always falls back with insufficient_evidence
    non_sup = base_supported.model_copy(update={"status": status})
    out_ns = asyncio.run(generate_answer(non_sup, {"SUM_LLM_TIMEOUT_MS": "5000"}, model_factory=lambda _e: pytest.fail("Should not invoke model")))
    assert out_ns.generation is not None
    assert out_ns.generation.mode == "extractive"
    assert out_ns.generation.fallbackReason == "insufficient_evidence"

    # Good output always prepends authorization disclaimer
    class GoodModel:
        def with_structured_output(self, schema):
            return RunnableLambda(lambda _msgs: schema.model_validate({"answer": f"Resumen verificado [{cit.id}]."}))

    out_good = asyncio.run(generate_answer(base_supported, {"SUM_LLM_TIMEOUT_MS": "5000"}, model_factory=lambda _e: (GoodModel(), "synthetic / test")))
    assert out_good.generation is not None
    assert out_good.generation.mode == "llm-assisted"
    assert out_good.answer.startswith("Estas citas no conceden autorización para modificar cargas.\n")


@settings(max_examples=40, deadline=None)
@given(references=st.lists(st.sampled_from(['alpha', 'beta', 'gamma', 'outside']), max_size=12))
@example(references=['alpha'])
@example(references=['alpha', 'beta', 'alpha'])
@example(references=['alpha', 'beta', 'gamma'])
def test_normative_query_preserves_exact_documentary_references(references):
    answer = 'Resumen documental. ' + ' '.join(f'[{ref}]' for ref in references)

    class Model:
        def with_structured_output(self, schema):
            return RunnableLambda(lambda _: schema.model_validate({'answer': answer}))

    chunks = [synthetic_chunk('alpha', related=['gamma']), synthetic_chunk('beta'), synthetic_chunk('gamma')]
    baseline = NormativeRetriever(chunks, env={'SUM_RAG_GENERATION_MODE': 'extractive'}).query(request())
    result = NormativeRetriever(chunks, env={}, model_factory=lambda _: (Model(), 'synthetic')).query(request())

    assert result.status == baseline.status == 'supported'
    assert result.citations == baseline.citations
    assert {citation.id for citation in result.citations} == {'alpha', 'beta', 'gamma'}
    assert '[alpha]' in baseline.answer and '[beta]' in baseline.answer and '[gamma]' not in baseline.answer
    if set(references) == {'alpha', 'beta'}:
        assert result.generation.mode == 'llm-assisted'
        assert result.answer == 'Estas citas no conceden autorización para modificar cargas.\n' + answer
    else:
        assert result.generation.fallbackReason == 'invalid_llm_output'
        assert result.answer == baseline.answer


# ---------------------------------------------------------------------------
# 5. RAG-INV-03 / 1fb2e7e: Bedrock bearer raw length bound & private-path denial
# ---------------------------------------------------------------------------
@settings(max_examples=25, deadline=None)
@given(
    lead_ws=st.integers(min_value=1, max_value=20),
    overflow=st.integers(min_value=1, max_value=50),
    private_name=st.from_regex(r"[a-z0-9_-]{1,16}\.txt", fullmatch=True),
)
def test_bedrock_credentials_raw_length_and_private_path_property(tmp_path_factory, lead_ws: int, overflow: int, private_name: str):
    tmp = tmp_path_factory.mktemp("cred")
    secret_file = tmp / "oversized-padded-secret"
    payload = " " * lead_ws + "a" * (16384 - lead_ws + overflow)
    assert len(payload) > 16384
    secret_file.write_text(payload, encoding="utf-8")
    with pytest.raises(BedrockCredentialError) as caught:
        resolve_bedrock_bearer({"AWS_BEARER_TOKEN_BEDROCK_FILE": str(secret_file)})
    assert str(secret_file) not in str(caught.value)
    assert "aaaa" not in str(caught.value)

    private_path = f"/datos-reales/{private_name}"
    with pytest.raises(BedrockCredentialError) as caught_priv:
        resolve_bedrock_bearer({"AWS_BEARER_TOKEN_BEDROCK_FILE": private_path})
    assert "datos-reales" not in str(caught_priv.value)
    assert private_name not in str(caught_priv.value)


# ---------------------------------------------------------------------------
# 6. RAG-INV-04 / fe58e9a: Corpus manifest effectiveFrom <= effectiveTo & bool max
# ---------------------------------------------------------------------------
@settings(max_examples=25, deadline=None)
@given(
    y1=st.integers(min_value=2020, max_value=2035),
    y2=st.integers(min_value=2020, max_value=2035),
)
def test_rag_sources_inverted_date_range_and_bool_max_property(y1: int, y2: int):
    bundle = load_corpus({})
    d_from = f"{max(y1, y2)}-12-31"
    d_to = f"{min(y1, y2)}-01-01"
    if d_from > d_to:
        bad = copy.deepcopy(bundle)
        bad["chunks"][0]["effectiveFrom"] = d_from
        bad["chunks"][0]["effectiveTo"] = d_to
        with pytest.raises(ValueError, match="effective date range"):
            _validate(bad)
    for bval in (True, False):
        with pytest.raises(ValueError, match="size limit"):
            load_corpus({"SUM_RAG_MAX_CORPUS_BYTES": bval})


# ---------------------------------------------------------------------------
# 7. RAG-INV-05 / fe58e9a: embedding_profile bool rejection & dimension bounds
# ---------------------------------------------------------------------------
@settings(max_examples=30, deadline=None)
@given(
    provider=st.sampled_from(["bedrock", "ollama", "openai", "fastembed"]),
    bval=st.booleans(),
    bad_dim=st.one_of(st.integers(max_value=0), st.integers(min_value=65537, max_value=200000)),
)
def test_rag_models_bool_dimensions_and_profile_bounds_property(provider: str, bval: bool, bad_dim: int):
    with pytest.raises(ValueError):
        embedding_profile({"SUM_RAG_EMBEDDING_PROVIDER": provider, "SUM_RAG_EMBEDDING_DIMENSIONS": bval})
    with pytest.raises(ValueError):
        embedding_profile({"SUM_RAG_EMBEDDING_PROVIDER": provider, "SUM_RAG_EMBEDDING_DIMENSIONS": str(bad_dim)})


# ---------------------------------------------------------------------------
# 8. RAG-INV-09 / 461ef12 & 3be0b57: Contextual follow-up partition & synthesis
# ---------------------------------------------------------------------------
@settings(max_examples=30, deadline=None)
@given(
    cue=st.sampled_from(["y si supera ese tope?", "como aplica eso?", "y en ese caso?"]),
    explicit_subject=st.sampled_from([
        "cual es la carga lectiva maxima para docente ordinario?",
        "cuantas horas lectivas puede dictar un contratado?",
        "que excepcion aplica para dedicacion exclusiva?",
    ]),
)
def test_normative_relevance_contextual_followup_partition_property(cue: str, explicit_subject: str):
    assert ambiguous_followup(cue) is True
    assert ambiguous_followup(explicit_subject) is False
    # Explicit subject never gets replaced by an unrelated antecedent
    assert contextual_question(explicit_subject, cue) == (explicit_subject, False)
    # Ambiguous follow-up with valid antecedent resolves to antecedent with used_previous=True
    assert contextual_question(cue, explicit_subject) == (explicit_subject, True)
    # Ambiguous follow-up without antecedent returns (question, False)
    assert contextual_question(cue, None) == (cue, False)


@settings(max_examples=20, deadline=None)
@given(
    question=st.sampled_from([
        "carga lectiva maxima docente ordinario",
        "excepcion dedicacion exclusiva",
        "cuanto dura la hora academica",
        "requisitos para docente contratado",
        "cuanto es el sueldo del docente",
    ]),
    teacher_type=st.sampled_from(["ordinario", "contratado", "unknown"]),
    conflict=st.booleans(),
)
def test_normative_answer_synthesis_non_empty_and_bounded_property(question: str, teacher_type: str, conflict: bool):
    retriever = NormativeRetriever(env={"SUM_RAG_GENERATION_MODE": "extractive"})
    docs = list(retriever._docs_by_id.values())[:4]
    facet = facets(question)
    focused = focus_documents(docs, facet, question)
    cits = [retriever._citations_by_id[d.metadata["id"]] for d in focused]
    ans = documentary_answer(cits, {c.id for c in cits}, facet, teacher_type, conflict=conflict)
    assert isinstance(ans, str) and 1 <= len(ans) <= 6000
    step = query_next_step(facet, teacher_type, bool(cits), conflict=conflict)
    assert isinstance(step, str) and 1 <= len(step) <= 500
