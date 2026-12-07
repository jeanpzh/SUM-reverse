from __future__ import annotations

import asyncio
import json
import re
import time
from types import SimpleNamespace

import pytest
from langchain_core.messages import AIMessage

from assistant.contracts import (
    AssistantTurnResponseV2,
    Budget,
    TurnContext,
)
from assistant.contracts import AuditAction
from assistant.graph import _run_graph_turn
from assistant.privacy import build_privacy_gate, fold
from assistant.registry import invoke
from assistant.tools import NORMATIVE_RETRIEVER_KEY
from models import (
    AdvisorAnalyzeRequest,
    AssignmentOutput,
    CourseInput,
    PendingSessionItem,
    PlanningPolicyInput,
    RequiredSessionInput,
    ReviewContextInput,
    ReviewObservationInput,
    RoomInput,
    SectionInput,
    TeacherInput,
    TimeInterval,
    WeeklySessionInput,
)
from normative import NormativeContext, NormativeRetriever

TEACHER_A = "TCH-AUD-01"
TEACHER_B = "TCH-AUD-02"
TEACHER_NAMES = {
    TEACHER_A: "Elena Vargas Quispe",
    TEACHER_B: "Roberto Paredes León",
}


@pytest.fixture(scope="module")
def retriever():
    return NormativeRetriever(env={"SUM_RAG_GENERATION_MODE": "extractive"})


def _scope() -> NormativeContext:
    return NormativeContext(facultyId="FISI", academicPeriod="2027-I", asOf="2026-12-06", teacherType="unknown")


def _build_proposal(
    *,
    teacher_a_sessions: int = 2,
    teacher_a_max: int = 600,
    saturday_block: bool = False,
    senior_afternoon: bool = False,
    allow_saturday: bool = False,
    allow_afternoon: bool = False,
    pending_count: int = 0,
    include_thesis: bool = False,
    thesis_non_fisi: bool = False,
    review_context: ReviewContextInput | None = None,
) -> AdvisorAnalyzeRequest:
    windows = [TimeInterval(day=d, startMinute=480, endMinute=1320) for d in range(1, 6)]
    if allow_saturday or saturday_block:
        windows.append(TimeInterval(day=6, startMinute=480, endMinute=780))

    courses = [
        CourseInput(
            courseId="CS701",
            name="Arquitectura de Software",
            estimatedDemand=40,
            targetCapacity=40,
            cycle=7,
            deliveryMode="continuous",
            weeklySessions=[WeeklySessionInput(id="CS701-ws-1", type="T", durationMinutes=120)],
        ),
        CourseInput(
            courseId="CS301",
            name="Estructuras de Datos",
            estimatedDemand=40,
            targetCapacity=40,
            cycle=3,
            deliveryMode="continuous",
            weeklySessions=[WeeklySessionInput(id="CS301-ws-1", type="T", durationMinutes=120)],
        ),
    ]
    if include_thesis:
        courses.append(
            CourseInput(
                courseId="20118081",
                name="Taller de Tesis I",
                estimatedDemand=25,
                targetCapacity=40,
                cycle=8,
                deliveryMode="continuous",
                weeklySessions=[WeeklySessionInput(id="20118081-ws-1", type="T", durationMinutes=120)],
            )
        )

    sections = []
    requirements = []
    assignments = []
    pending = []

    for i in range(teacher_a_sessions):
        cid = "CS701" if i == 0 else "CS301"
        sid = f"{cid}-S{i + 1}"
        rid = f"{sid}-c0"
        sections.append(SectionInput(id=sid, courseId=cid, capacity=40, ordinal=i + 1))
        requirements.append(RequiredSessionInput(id=rid, sectionId=sid, courseId=cid, order=0, durationMinutes=120, type="T"))
        day = (i % 5) + 1
        start = 1080 if cid == "CS701" else 480 + (i // 5) * 120
        if i == 0 and senior_afternoon:
            start = 840
        if i == 1 and saturday_block:
            day = 6
            start = 480
        assignments.append(
            AssignmentOutput(
                id=rid,
                sectionId=sid,
                teacherId=TEACHER_A,
                roomId="R-101",
                interval=TimeInterval(day=day, startMinute=start, endMinute=start + 120),
                sessionType="T",
            )
        )

    if include_thesis:
        sid = "20118081-S1"
        rid = f"{sid}-c0"
        sections.append(SectionInput(id=sid, courseId="20118081", capacity=40, ordinal=1))
        requirements.append(RequiredSessionInput(id=rid, sectionId=sid, courseId="20118081", order=0, durationMinutes=120, type="T"))
        assignments.append(
            AssignmentOutput(
                id=rid,
                sectionId=sid,
                teacherId=TEACHER_B,
                roomId="R-101",
                interval=TimeInterval(day=4, startMinute=1080, endMinute=1200),
                sessionType="T",
            )
        )

    for p in range(pending_count):
        sid = f"CS301-SP{p + 1}"
        rid = f"{sid}-c0"
        sections.append(SectionInput(id=sid, courseId="CS301", capacity=40, ordinal=10 + p))
        requirements.append(RequiredSessionInput(id=rid, sectionId=sid, courseId="CS301", order=0, durationMinutes=120, type="T"))
        pending.append(PendingSessionItem(sessionId=rid, sectionId=sid, courseId="CS301", durationMinutes=120))

    teachers = [
        TeacherInput(
            id=TEACHER_A,
            name=TEACHER_NAMES[TEACHER_A],
            courseIds=["CS701", "CS301"],
            maxWeeklyMinutes=teacher_a_max,
            availability=windows,
            facultyId="FISI",
            category="principal",
            qualificationSource="synthetic",
        ),
        TeacherInput(
            id=TEACHER_B,
            name=TEACHER_NAMES[TEACHER_B],
            courseIds=["20118081", "CS301"],
            maxWeeklyMinutes=600,
            availability=windows,
            facultyId="EXTERNAL" if thesis_non_fisi else "FISI",
            category="asociado",
            qualificationSource="synthetic",
        ),
    ]

    return AdvisorAnalyzeRequest(
        proposalId="prop-audit-test",
        editVersion=4,
        courses=courses,
        teachers=teachers,
        rooms=[RoomInput(id="R-101", name="Aula 101", capacity=45, kind="classroom", availability=windows)],
        sections=sections,
        requirements=requirements,
        assignments=assignments,
        pending=pending,
        diagnostics=[],
        windows=windows,
        startStepMinutes=60,
        planningPolicy=PlanningPolicyInput(period="2027-I", allowAfternoon=allow_afternoon, allowSaturday=allow_saturday),
        reviewContext=review_context,
    )


def _ctx(retriever, prop: AdvisorAnalyzeRequest) -> TurnContext:
    ctx = TurnContext(
        question="Audita la programación contra la normativa antes de aprobar",
        intent="auto",
        normativeScope=_scope(),
        focusedSectionId=None,
        previousTurns=[],
        incomingContext=None,
        proposal=prop,
        privacy=build_privacy_gate(prop),
        budget=Budget(deadline_monotonic=time.monotonic() + 60, max_tool_calls=12, max_dry_runs=4),
        env={},
    )
    ctx.cache[NORMATIVE_RETRIEVER_KEY] = retriever
    return ctx


def test_clean_proposal_audits_compliant_with_real_citations(retriever):
    prop = _build_proposal(
        teacher_a_sessions=2,
        teacher_a_max=600,
        include_thesis=True,
        review_context=ReviewContextInput(round=1, observations=[], conformingTeacherIds=[TEACHER_A, TEACHER_B]),
    )
    ctx = _ctx(retriever, prop)
    raw = json.loads(invoke(ctx, "normative", "audit_proposal_normative", {}))
    assert raw["overallStatus"] == "compliant"
    assert raw["readyForApproval"] is True
    assert raw["blockingCount"] == 0
    assert raw["authorizationCount"] == 0
    assert ctx.ledger.audit is not None
    assert ctx.ledger.citations
    citation_ids = set(ctx.ledger.citations.keys())
    assert "art-7" in citation_ids
    assert any(cid in citation_ids for cid in ("art-6", "art-25", "art-26"))
    for chk in ctx.ledger.audit.checks:
        assert set(chk.citationIds) <= citation_ids


def test_exceptions_proposal_flags_load_saturday_and_afternoon_without_name_leak(retriever):
    prop = _build_proposal(
        teacher_a_sessions=7,
        teacher_a_max=960,
        saturday_block=True,
        senior_afternoon=True,
        allow_saturday=True,
        allow_afternoon=True,
        review_context=ReviewContextInput(round=1, observations=[], conformingTeacherIds=[TEACHER_A]),
    )
    ctx = _ctx(retriever, prop)
    out = invoke(ctx, "normative", "audit_proposal_normative", {})
    parsed = json.loads(out)
    assert parsed["overallStatus"] == "requires-authorization"
    assert parsed["readyForApproval"] is True
    assert parsed["blockingCount"] == 0
    assert parsed["authorizationCount"] == 2
    by_id = {c["id"]: c for c in parsed["checks"]}
    assert by_id["teacher_load"]["status"] == "requires-authorization"
    assert "art-7" in by_id["teacher_load"]["citationIds"]
    assert by_id["planning_window"]["status"] == "requires-authorization"
    assert by_id["planning_window"]["affectedCount"] == 2
    blob = fold(out + json.dumps(ctx.ledger.audit.model_dump(mode="json"), ensure_ascii=False))
    for tid, name in TEACHER_NAMES.items():
        assert fold(tid) not in blob
        for token in fold(name).split():
            assert not re.search(rf"\b{token}\b", blob)


def test_blocking_proposal_with_pending_and_open_observations(retriever):
    prop = _build_proposal(
        teacher_a_sessions=2,
        pending_count=1,
        review_context=ReviewContextInput(
            round=1,
            observations=[ReviewObservationInput(teacherId=TEACHER_A, observation="Elena Vargas pide mover lunes.")],
            conformingTeacherIds=[],
        ),
    )
    ctx = _ctx(retriever, prop)
    parsed = json.loads(invoke(ctx, "normative", "audit_proposal_normative", {}))
    assert parsed["overallStatus"] == "blocking"
    assert parsed["readyForApproval"] is False
    assert parsed["blockingCount"] == 2
    blob = fold(json.dumps(parsed, ensure_ascii=False))
    assert "elena" not in blob and "vargas" not in blob


def test_fast_path_audit_rehydrates_names_at_egress():
    prop = _build_proposal(
        teacher_a_sessions=7,
        teacher_a_max=960,
        saturday_block=True,
        allow_saturday=True,
        review_context=ReviewContextInput(round=1, observations=[], conformingTeacherIds=[TEACHER_A]),
    )
    req = SimpleNamespace(
        question="Audita la programación contra la normativa antes de aprobar",
        intent="auto",
        normativeScope=_scope(),
        focusedSectionId=None,
        previousTurns=[],
        context=None,
        proposal=prop,
        action=AuditAction(),
    )
    response = asyncio.run(_run_graph_turn(req, env={"SUM_LLM_PROVIDER": "disabled"}))
    assert AssistantTurnResponseV2.model_validate(response.model_dump()) == response
    assert response.audit is not None
    assert response.audit.overallStatus == "requires-authorization"
    assert response.audit.readyForApproval is True
    assert response.citations
    load_check = next(c for c in response.audit.checks if c.id == "teacher_load")
    assert any("Elena Vargas Quispe" in item for item in load_check.items)
    assert all("DOCENTE_" not in item for item in load_check.items)
    wire_citation_ids = {c.id for c in response.citations}
    for chk in response.audit.checks:
        assert set(chk.citationIds) <= wire_citation_ids


def test_free_form_llm_graph_audit_turn():
    prop = _build_proposal(
        teacher_a_sessions=7,
        teacher_a_max=960,
        review_context=ReviewContextInput(round=1, observations=[], conformingTeacherIds=[TEACHER_A]),
    )

    class AuditFakeModel:
        def __init__(self):
            self.called = 0

        def with_structured_output(self, schema):
            class Structured:
                async def ainvoke(self, messages):
                    if schema.__name__ == "RoutePlan":
                        return {
                            "kind": "plan",
                            "steps": [{"agent": "normative", "task": "Auditar la propuesta contra la normativa antes de aprobar"}],
                        }
                    return {
                        "answer": "**Requiere autorización en 1 punto**: DOCENTE_001 supera las 12 h/sem (14 h/sem) según Artículo 7.",
                        "followUps": [],
                        "usedRefs": ["F1", "art-7"],
                    }

            return Structured()

        def bind_tools(self, tools):
            parent = self

            class Bound:
                async def ainvoke(self, messages):
                    parent.called += 1
                    if parent.called == 1:
                        return AIMessage(
                            content="",
                            tool_calls=[{"name": "audit_proposal_normative", "args": {}, "id": "call-audit-1"}],
                        )
                    return AIMessage(content="Auditoría normativa completada.")

            return Bound()

    req = SimpleNamespace(
        question="¿Qué excepciones requiere aprobar esta programación?",
        intent="auto",
        normativeScope=_scope(),
        focusedSectionId=None,
        previousTurns=[],
        context=None,
        proposal=prop,
    )
    response = asyncio.run(
        _run_graph_turn(req, env={}, model_factory=lambda _: (AuditFakeModel(), "fake-audit"))
    )
    assert response.source.mode == "llm-assisted"
    assert response.audit is not None
    assert response.audit.overallStatus == "requires-authorization"
    assert "Elena Vargas Quispe" in response.answer
    assert "DOCENTE_" not in response.answer
    assert any(step.tool == "audit_proposal_normative" for step in response.trace)


def test_over_20h_vrap_unpermitted_window_thesis_and_missing_review(retriever):
    prop = _build_proposal(
        teacher_a_sessions=11,
        teacher_a_max=1440,
        saturday_block=True,
        allow_saturday=False,
        include_thesis=True,
        thesis_non_fisi=True,
        review_context=None,
    )
    ctx = _ctx(retriever, prop)
    parsed = json.loads(invoke(ctx, "normative", "audit_proposal_normative", {}))
    by_id = {c["id"]: c for c in parsed["checks"]}
    assert parsed["overallStatus"] == "blocking"
    assert parsed["readyForApproval"] is False
    assert by_id["teacher_load"]["status"] == "requires-authorization"
    assert "VRAP" in by_id["teacher_load"]["detail"]
    assert "final-tercera" in by_id["teacher_load"]["citationIds"]
    assert by_id["planning_window"]["status"] == "blocking"
    assert by_id["thesis_eligibility"]["status"] == "blocking"
    assert by_id["teacher_review"]["status"] == "requires-authorization"


def test_generic_clarify_mention_preserves_normative_plan_steps():
    prop = _build_proposal(
        teacher_a_sessions=2,
        teacher_a_max=600,
        review_context=ReviewContextInput(round=1, observations=[], conformingTeacherIds=[TEACHER_A]),
    )

    class SpuriousClarifyModel:
        def __init__(self):
            self.called = 0

        def with_structured_output(self, schema):
            class Structured:
                async def ainvoke(self, messages):
                    if schema.__name__ == "RoutePlan":
                        return {
                            "kind": "clarify",
                            "steps": [{"agent": "normative", "task": "Auditar excepciones normativas"}],
                            "mentions": [{"type": "teacher", "text": "docente"}],
                        }
                    return {
                        "answer": "**Sin excepciones normativas detectadas** en 2 secciones y 1 docente.",
                        "followUps": [],
                        "usedRefs": ["F1"],
                    }

            return Structured()

        def bind_tools(self, tools):
            parent = self

            class Bound:
                async def ainvoke(self, messages):
                    parent.called += 1
                    if parent.called == 1:
                        return AIMessage(
                            content="",
                            tool_calls=[{"name": "audit_proposal_normative", "args": {}, "id": "call-audit-clar"}],
                        )
                    return AIMessage(content="Listo")

            return Bound()

    req = SimpleNamespace(
        question="¿Qué excepciones requiere aprobar esta programación según la normativa?",
        intent="auto",
        normativeScope=_scope(),
        focusedSectionId=None,
        previousTurns=[{"role": "assistant", "text": "Sin excepciones en 2 secciones y 1 docente."}],
        context=None,
        proposal=prop,
    )
    response = asyncio.run(
        _run_graph_turn(req, env={}, model_factory=lambda _: (SpuriousClarifyModel(), "fake-clarify"))
    )
    assert response.audit is not None
    assert response.audit.overallStatus == "compliant"
    assert any(step.tool == "audit_proposal_normative" for step in response.trace)
