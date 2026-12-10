from __future__ import annotations

import json
import re
import time

import pytest

from advisor_agent import run_cpsat_dry_run
from assistant.contracts import Budget, Constraint, ConversationContext, ToolRejected, TurnContext
from assistant.deterministic import run_structured_action
from assistant.privacy import build_privacy_gate, fold
from assistant.registry import REGISTRY, invoke, tools_for
from assistant.tools import NORMATIVE_RETRIEVER_KEY
from assistant.tools.scenario import adhoc_recommendations
from models import (
    AdvisorAnalyzeRequest,
    CourseInput,
    IncreaseTeacherLoadPatch,
    PendingSessionItem,
    PlanningPolicyInput,
    ReferenceRoomInput,
    ReferenceTeacherInput,
    RequiredSessionInput,
    RoomInput,
    SectionInput,
    TeacherInput,
    TeacherLoadAdjustment,
    TimeInterval,
    WeeklySessionInput,
)
from normative import NormativeContext, NormativeRetriever

MENDOZA = "TCH-K11"
HERRERA = "TCH-K12"
QUISPE_DRAFT = "TCH-K13"
QUISPE_REF = "TCH-R21"
TEACHER_NAMES = {
    MENDOZA: "Carlos Mendoza",
    HERRERA: "Ana Herrera Salas",
    QUISPE_DRAFT: "Luis Quispe Rojas",
    QUISPE_REF: "María Quispe Torres",
}


def _course(cid: str, name: str, cycle: int) -> CourseInput:
    return CourseInput(
        courseId=cid, name=name, estimatedDemand=80, targetCapacity=40, cycle=cycle, deliveryMode="continuous",
        weeklySessions=[
            WeeklySessionInput(id=f"{cid}-ws-1", type="T", durationMinutes=120),
            WeeklySessionInput(id=f"{cid}-ws-2", type="P", durationMinutes=120),
        ],
    )


def synthetic_proposal() -> AdvisorAnalyzeRequest:
    windows = [TimeInterval(day=d, startMinute=480, endMinute=1320) for d in range(1, 6)]
    plan = {"CS701": ("Arquitectura Avanzada", 7, 2), "CS301": ("Estructuras Discretas", 3, 2), "CS905": ("Seminario de Tesis", 9, 1)}
    courses, sections, requirements, pending = [], [], [], []
    for cid, (name, cycle, n_sections) in plan.items():
        courses.append(_course(cid, name, cycle))
        for s in range(1, n_sections + 1):
            sid = f"{cid}-S{s}"
            sections.append(SectionInput(id=sid, courseId=cid, capacity=40, ordinal=s))
            for order, kind in enumerate(("T", "P")):
                rid = f"{sid}-c{order}"
                requirements.append(RequiredSessionInput(id=rid, sectionId=sid, courseId=cid, order=order, durationMinutes=120, type=kind))
                pending.append(PendingSessionItem(sessionId=rid, sectionId=sid, courseId=cid, durationMinutes=120))

    def teacher(t_id: str, course_ids: list[str], max_minutes: int) -> TeacherInput:
        return TeacherInput(id=t_id, name=TEACHER_NAMES[t_id], courseIds=course_ids, maxWeeklyMinutes=max_minutes,
                            availability=windows, facultyId="FISI", qualificationSource="synthetic")

    return AdvisorAnalyzeRequest(
        proposalId="prop-synth-tools",
        editVersion=3,
        courses=courses,
        teachers=[teacher(MENDOZA, ["CS701"], 240), teacher(HERRERA, ["CS301"], 240), teacher(QUISPE_DRAFT, ["CS301"], 120)],
        rooms=[
            RoomInput(id="R-101", name="Aula 101", capacity=45, kind="classroom", availability=windows),
            RoomInput(id="R-102", name="Aula 102", capacity=45, kind="classroom", availability=windows),
        ],
        sections=sections,
        requirements=requirements,
        assignments=[],
        pending=pending,
        diagnostics=[],
        windows=windows,
        startStepMinutes=60,
        planningPolicy=PlanningPolicyInput(period="2027-I", allowAfternoon=False, allowSaturday=False),
        referenceTeachers=[ReferenceTeacherInput(id=QUISPE_REF, name=TEACHER_NAMES[QUISPE_REF], courseIds=["CS905", "CS701"])],
        referenceRooms=[ReferenceRoomInput(id="RR-LAB-1", name="Laboratorio Referencia", capacity=40, kind="laboratory")],
    )


def _scope() -> NormativeContext:
    return NormativeContext(facultyId="FISI", academicPeriod="2027-I", asOf="2026-12-04", teacherType="unknown")


@pytest.fixture(scope="module")
def retriever():
    return NormativeRetriever(env={"SUM_RAG_GENERATION_MODE": "extractive"})


def make_ctx(retriever, proposal="default", **budget) -> TurnContext:
    prop = synthetic_proposal() if proposal == "default" else proposal
    ctx = TurnContext(
        question="", intent="auto", normativeScope=_scope(), focusedSectionId=None, previousTurns=[],
        incomingContext=None, proposal=prop, privacy=build_privacy_gate(prop),
        budget=Budget(deadline_monotonic=time.monotonic() + 120, **budget), env={},
    )
    ctx.cache[NORMATIVE_RETRIEVER_KEY] = retriever
    return ctx


def _alias(ctx, t_id):
    return ctx.privacy.alias_for(t_id)


def _all_tool_calls(ctx) -> list[tuple[str, dict]]:
    mendoza = _alias(ctx, MENDOZA)
    return [
        ("get_schedule_summary", {}),
        ("list_pending", {"course_id": "CS701", "limit": 5}),
        ("explain_pending", {"section_id": "CS701-S1"}),
        ("get_bottlenecks", {}),
        ("search_entities", {"kind": "teacher", "query": "doctor mendoza"}),
        ("search_entities", {"kind": "course", "query": "arquitectura avanzda"}),
        ("search_entities", {"kind": "section", "query": "CS301", "only_pending": True}),
        ("search_entities", {"kind": "room", "query": "laboratorio"}),
        ("get_teacher", {"alias": mendoza}),
        ("get_course", {"course_id": "CS301"}),
        ("find_eligible_teachers", {"course_id": "CS701", "include_reference": True}),
        ("get_room_usage", {"room_id": "R-101"}),
        ("list_operators", {}),
        ("simulate", {"patches": [{"kind": "increase_teacher_load", "teacher": mendoza, "target_minutes": 480}]}),
        ("simulate", {"patches": [{"kind": "incorporate_reference_resource", "teachers": [_alias(ctx, QUISPE_REF)], "room_ids": ["RR-LAB-1"]}]}),
        ("compare", {"option_ids": ["O1", "O2"]}),
        ("search_entities", {"kind": "teacher", "query": ctx.privacy.pseudonymize_text("profesor quispe")}),
        ("search_entities", {"kind": "teacher", "query": "quispe"}),
        ("search_entities", {"kind": "teacher", "query": "Ana Herrera Salas"}),
        ("get_teacher", {"alias": ctx.privacy.pseudonymize_text("quispe")}),
        ("get_teacher", {"alias": _alias(ctx, QUISPE_REF)}),
        ("suggest_options", {"constraints": [{"kind": "avoid_saturday"}]}),
        ("query_regulations", {"question": "carga lectiva máxima docente contratado", "teacher_type": "auto"}),
        ("get_load_cap", {"teacher_type": "ordinario"}),
        ("audit_proposal_normative", {}),
    ]


def test_registry_owners_and_names():
    assert {s.name for s in tools_for("diagnosis")} == {"get_schedule_summary", "list_pending", "explain_pending", "get_bottlenecks", "list_review_observations", "audit_proposal_normative"}
    assert {s.name for s in tools_for("entity")} == {"search_entities", "get_teacher", "get_course", "find_eligible_teachers", "get_room_usage"}
    assert {s.name for s in tools_for("scenario")} == {
        "list_operators", "suggest_options", "suggest_teacher_enablement", "simulate", "simulate_review_resolution",
        "clarify_teacher_load_amount", "compare", "list_review_observations",
    }
    assert {s.name for s in tools_for("normative")} == {"query_regulations", "get_load_cap", "audit_proposal_normative"}
    for spec in REGISTRY.values():
        assert spec.args_model.model_config.get("extra") == "forbid"


def test_every_tool_callable_and_never_leaks_names_or_ids(retriever):
    ctx = make_ctx(retriever, max_tool_calls=40, max_dry_runs=12)
    outputs = []
    calls = _all_tool_calls(ctx) + [("suggest_options", {"constraints": []})]
    for name, args in calls:
        out = invoke(ctx, "deterministic", name, args)
        parsed = json.loads(out)
        assert isinstance(parsed, dict)
        if REGISTRY[name].effect == "read":
            assert parsed["factId"] in ctx.ledger.facts
        outputs.append(out)
    assert [r.tool for r in ctx.ledger.records] == [n for n, _ in calls]
    assert [r.callId for r in ctx.ledger.records] == [f"T{i}" for i in range(1, len(calls) + 1)]
    blob = fold("\n".join(outputs) + json.dumps([r.model_dump(mode="json") for r in ctx.ledger.records], ensure_ascii=False)
                + json.dumps(ctx.ledger.facts, ensure_ascii=False))
    for t_id, name in TEACHER_NAMES.items():
        assert fold(t_id) not in blob, t_id
        for token in fold(name).split():
            assert not re.search(rf"\b{token}\b", blob), token
    o1 = ctx.ledger.options["O1"]
    assert o1.patches[0].adjustments[0].teacherId == MENDOZA
    assert o1.requiresAuthorization is True
    assert ctx.ledger.citations and ctx.ledger.normativeStatus is not None
    assert ctx.ledger.bottlenecks


def test_rejections(retriever):
    ctx = make_ctx(retriever)
    with pytest.raises(ToolRejected) as exc:
        invoke(ctx, "diagnosis", "drop_table", {})
    assert exc.value.reason == "unknown_tool"
    with pytest.raises(ToolRejected) as exc:
        invoke(ctx, "diagnosis", "simulate", {"patches": [{"kind": "enable_planning_window", "afternoon": True}]})
    assert exc.value.reason == "not_allowed"
    for name, args in [
        ("list_pending", {"limit": 99}),
        ("list_pending", {"unexpected": 1}),
        ("simulate", {"label": "x", "patches": [{"kind": "enable_planning_window", "afternoon": True}]}),
        ("simulate", {"patches": [{"kind": "increase_teacher_load", "teacher": "DOCENTE_001", "target_minutes": 480, "delta_minutes": 60}]}),
        ("simulate", {"patches": [{"kind": "enable_planning_window"}]}),
        ("simulate", {"patches": [{"kind": "increase_teacher_load", "teacher": "DOCENTE_999", "target_minutes": 480}]}),
        ("simulate", {"patches": [{"kind": "increase_teacher_load", "teacher": _alias(ctx, QUISPE_REF), "target_minutes": 480}]}),
        ("simulate", {"patches": [{"kind": "increase_teacher_load", "teacher": _alias(ctx, MENDOZA), "target_minutes": 120}]}),
        ("get_teacher", {"alias": "DOCENTE_999"}),
    ]:
        with pytest.raises(ToolRejected) as exc:
            invoke(ctx, "scenario" if name == "simulate" else "deterministic", name, args)
        assert exc.value.reason == "invalid_args", (name, args)
    assert ctx.budget.dry_runs == 0

    exhausted = make_ctx(retriever, max_tool_calls=0)
    with pytest.raises(ToolRejected) as exc:
        invoke(exhausted, "diagnosis", "get_schedule_summary", {})
    assert exc.value.reason == "budget"

    empty = make_ctx(retriever, proposal=None)
    with pytest.raises(ToolRejected) as exc:
        invoke(empty, "diagnosis", "get_schedule_summary", {})
    assert exc.value.reason == "no_proposal"
    assert json.loads(invoke(empty, "normative", "get_load_cap", {"teacher_type": "contratado"}))["simulatorCapIsRegulatory"] is False
    assert empty.budget.tool_calls == 1
    assert len(empty.ledger.records) == 1


def test_simulate_matches_direct_dry_run_and_caches(retriever):
    ctx = make_ctx(retriever, max_dry_runs=1)
    args = {"patches": [{"kind": "increase_teacher_load", "teacher": _alias(ctx, MENDOZA), "target_minutes": 480}]}
    first = json.loads(invoke(ctx, "scenario", "simulate", args))
    assert first["cached"] is False and first["optionId"] == "O1"
    assert ctx.budget.dry_runs == 1

    patch = IncreaseTeacherLoadPatch(adjustments=[TeacherLoadAdjustment(teacherId=MENDOZA, previousMaxWeeklyMinutes=240, nextMaxWeeklyMinutes=480)])
    recs = adhoc_recommendations([patch])
    direct = run_cpsat_dry_run(ctx.proposal, recs, [r.id for r in recs])
    assert ctx.ledger.options["O1"].impact.model_dump() == direct.model_dump()

    second = json.loads(invoke(ctx, "scenario", "simulate", args))
    assert second["cached"] is True and second["optionId"] == "O1"
    assert ctx.budget.dry_runs == 1 and len(ctx.ledger.options) == 1

    with pytest.raises(ToolRejected) as exc:
        invoke(ctx, "scenario", "simulate", {"patches": [{"kind": "enable_planning_window", "afternoon": True}]})
    assert exc.value.reason == "budget"


def test_search_entities_ambiguous_teacher_sets_clarification(retriever):
    ctx = make_ctx(retriever)
    token = ctx.privacy.pseudonymize_text("profesor quispe")
    assert token.startswith("DOCENTE_AMBIGUO_")
    for query in (token, "quispe"):
        ctx.ledger.clarification = None
        out = json.loads(invoke(ctx, "entity", "search_entities", {"kind": "teacher", "query": query}))
        assert out["ambiguous"] is True
        clar = ctx.ledger.clarification
        assert clar is not None and len(clar.candidates) >= 2
        assert {c.id for c in clar.candidates} == {QUISPE_DRAFT, QUISPE_REF}
        assert all(c.label.startswith("DOCENTE_") for c in clar.candidates)
    ctx.ledger.clarification = None
    out = json.loads(invoke(ctx, "entity", "get_teacher", {"alias": token}))
    assert out["ambiguous"] is True and ctx.ledger.clarification is not None


def test_search_entities_tolerates_titles_and_typos(retriever):
    ctx = make_ctx(retriever)
    out = json.loads(invoke(ctx, "entity", "search_entities", {"kind": "teacher", "query": "dr. herera"}))
    assert out["ambiguous"] is False and out["items"][0]["teacher"] == _alias(ctx, HERRERA)
    assert any(e.kind == "teacher" and e.id == HERRERA for e in ctx.ledger.focusedEntities)
    assert ctx.ledger.clarification is None


def test_structured_simulate_avoid_saturday(retriever):
    ctx = make_ctx(retriever)
    ctx.incomingContext = ConversationContext(activeConstraints=[Constraint(kind="avoid_saturday")])
    run_structured_action(ctx, "simulate")
    tools = [r.tool for r in ctx.ledger.records]
    assert tools[:3] == ["get_schedule_summary", "get_bottlenecks", "suggest_options"]
    assert ctx.ledger.options
    for option in ctx.ledger.options.values():
        assert not any(p.kind == "enable_planning_window" and p.allowSaturday for p in option.patches)
        assert option.impact.solverStatus in ("complete", "impossible", "search-limit")
        assert option.impact.requiredSessions == len(ctx.proposal.requirements)
    assert any(o.requiresAuthorization for o in ctx.ledger.options.values())
    assert "get_load_cap" in tools and ctx.ledger.normativeStatus is not None
    assert any("rec-enable-afternoon-only" in o.recommendationIds for o in ctx.ledger.options.values())
    assert not ctx.ledger.gaps or all("límite de simulaciones" not in g for g in ctx.ledger.gaps)

    control = make_ctx(retriever)
    run_structured_action(control, "simulate")
    assert any(
        p.kind == "enable_planning_window" and p.allowSaturday for o in control.ledger.options.values() for p in o.patches
    )


def test_structured_diagnose_with_focus(retriever):
    ctx = make_ctx(retriever)
    ctx.focusedSectionId = "CS905-S1"
    run_structured_action(ctx, "diagnose")
    assert [r.tool for r in ctx.ledger.records] == ["get_schedule_summary", "get_bottlenecks", "explain_pending"]
    explain = ctx.ledger.records[-1].result
    assert "no_eligible_teacher" in explain["reasons"]
    assert ctx.ledger.bottlenecks and not ctx.ledger.options


def test_simulate_label_is_spanish_and_rejects_model_label(retriever):
    ctx = make_ctx(retriever)
    alias = _alias(ctx, MENDOZA)
    invoke(ctx, "scenario", "simulate", {
        "patches": [{"kind": "increase_teacher_load", "teacher": alias, "target_minutes": 480},
                    {"kind": "enable_planning_window", "afternoon": True}],
    })
    assert ctx.ledger.options["O1"].label == f"Subir tope de {alias} a 8 h/sem + habilitar turno tarde"
    with pytest.raises(ToolRejected) as exc:
        invoke(ctx, "scenario", "simulate", {
            "label": "Increase load avoiding Saturdays",
            "patches": [{"kind": "enable_planning_window", "afternoon": True}],
        })
    assert exc.value.reason == "invalid_args"


def test_explain_pending_accepts_course_code(retriever):
    ctx = make_ctx(retriever)
    result = json.loads(invoke(ctx, "diagnosis", "explain_pending", {"section_id": "CS701"}))
    assert result["found"] is True and result["courseId"] == "CS701"
