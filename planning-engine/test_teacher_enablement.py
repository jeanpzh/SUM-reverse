"""Section-granular load shortfall and the enable_teacher_course lever (synthetic data only)."""
from __future__ import annotations

import json
import time

import pytest

from advisor import build_deterministic_analysis
from advisor_agent import run_cpsat_dry_run
from assistant.contracts import Budget, TurnContext
from assistant.deterministic import run_structured_action
from assistant.privacy import build_privacy_gate
from assistant.registry import invoke
from assistant.tools.scenario import adhoc_recommendations, clear_dry_run_cache
from models import (
    AdvisorAnalyzeRequest,
    AssignmentOutput,
    CourseInput,
    EnableTeacherCoursePatch,
    PendingSessionItem,
    PlanningPolicyInput,
    RequiredSessionInput,
    RoomInput,
    SectionInput,
    TeacherInput,
    TimeInterval,
    WeeklySessionInput,
)
from normative import NormativeContext

WINDOWS = [TimeInterval(day=d, startMinute=480, endMinute=1320) for d in range(1, 6)]
A, B, FREE, BUSY = "TCH-A", "TCH-B", "TCH-FREE", "TCH-BUSY"


def _teacher(t_id: str, courses: list[str], max_minutes: int) -> TeacherInput:
    return TeacherInput(id=t_id, name=f"Docente {t_id}", courseIds=courses, maxWeeklyMinutes=max_minutes,
                        availability=WINDOWS, facultyId="FISI", qualificationSource="synthetic")


def shortfall_proposal(*, with_free_teacher: bool = True) -> AdvisorAnalyzeRequest:
    """3 sections of 240 min; A and B each teach one and keep 120 min spare; section 3 is pending."""
    course = CourseInput(
        courseId="INO201", name="Investigación Operativa", estimatedDemand=120, targetCapacity=40, cycle=5,
        deliveryMode="continuous",
        weeklySessions=[WeeklySessionInput(id="ws-1", type="T", durationMinutes=120),
                        WeeklySessionInput(id="ws-2", type="P", durationMinutes=120)],
    )
    other = CourseInput(
        courseId="CS999", name="Otro curso", estimatedDemand=40, targetCapacity=40, cycle=5, deliveryMode="continuous",
        weeklySessions=[WeeklySessionInput(id="ws-o", type="T", durationMinutes=120)],
    )
    sections, requirements, assignments, pending = [], [], [], []
    for s, owner in ((1, A), (2, B), (3, None)):
        sid = f"INO201-S{s}"
        sections.append(SectionInput(id=sid, courseId="INO201", capacity=40, ordinal=s))
        for order in range(2):
            rid = f"{sid}-c{order}"
            requirements.append(RequiredSessionInput(id=rid, sectionId=sid, courseId="INO201", order=order,
                                                     durationMinutes=120, type="TP"[order]))
            if owner is None:
                pending.append(PendingSessionItem(sessionId=rid, sectionId=sid, courseId="INO201", durationMinutes=120))
            else:
                start = 480 + order * 120
                assignments.append(AssignmentOutput(id=rid, sectionId=sid, teacherId=owner, roomId="R-1",
                                                    interval=TimeInterval(day=s, startMinute=start, endMinute=start + 120)))
    sections.append(SectionInput(id="CS999-S1", courseId="CS999", capacity=40, ordinal=1))
    requirements.append(RequiredSessionInput(id="CS999-S1-c0", sectionId="CS999-S1", courseId="CS999", order=0,
                                             durationMinutes=120, type="T"))
    assignments.append(AssignmentOutput(id="CS999-S1-c0", sectionId="CS999-S1", teacherId=BUSY, roomId="R-1",
                                        interval=TimeInterval(day=4, startMinute=480, endMinute=600)))
    teachers = [_teacher(A, ["INO201"], 360), _teacher(B, ["INO201"], 360), _teacher(BUSY, ["CS999"], 240)]
    if with_free_teacher:
        teachers.append(_teacher(FREE, ["CS999"], 600))
    return AdvisorAnalyzeRequest(
        proposalId="prop-enable", editVersion=1, courses=[course, other], teachers=teachers,
        rooms=[RoomInput(id="R-1", name="Aula 1", capacity=45, kind="classroom", availability=WINDOWS)],
        sections=sections, requirements=requirements, assignments=assignments, pending=pending, diagnostics=[],
        windows=WINDOWS, startStepMinutes=60,
        planningPolicy=PlanningPolicyInput(period="2027-I", allowAfternoon=True, allowSaturday=False),
    )


def make_ctx(proposal: AdvisorAnalyzeRequest) -> TurnContext:
    return TurnContext(
        question="", intent="auto",
        normativeScope=NormativeContext(facultyId="FISI", academicPeriod="2027-I", asOf="2026-12-09", teacherType="unknown"),
        focusedSectionId=None, previousTurns=[], incomingContext=None, proposal=proposal,
        privacy=build_privacy_gate(proposal), budget=Budget(deadline_monotonic=time.monotonic() + 120), env={},
    )


@pytest.fixture(autouse=True)
def _fresh_cache():
    clear_dry_run_cache()
    yield
    clear_dry_run_cache()


def test_pooled_spare_that_fits_no_single_teacher_yields_load_recommendation():
    _summary, _bottlenecks, recs, _codec = build_deterministic_analysis(shortfall_proposal())
    load = next(r for r in recs if r.id == "rec-increase-teacher-load")
    [adjustment] = load.patch.adjustments
    assert adjustment.previousMaxWeeklyMinutes == 360
    assert adjustment.nextMaxWeeklyMinutes == 480  # completes one whole 240-min section, not a pooled share


def test_load_recommendation_absent_when_one_teacher_already_fits():
    proposal = shortfall_proposal()
    proposal.teachers[0] = proposal.teachers[0].model_copy(update={"maxWeeklyMinutes": 600})
    _summary, _bottlenecks, recs, _codec = build_deterministic_analysis(proposal)
    assert all(r.id != "rec-increase-teacher-load" for r in recs)


def test_dry_run_applies_course_enablement():
    proposal = shortfall_proposal()
    patches = [EnableTeacherCoursePatch(teacherId=FREE, courseIds=["INO201"])]
    recs = adhoc_recommendations(patches)
    impact = run_cpsat_dry_run(proposal, recs, [r.id for r in recs])
    assert impact.projectedCompleteSections == impact.totalSections
    assert impact.projectedCompleteSections > impact.currentCompleteSections


def test_dry_run_rejects_unknown_teacher_or_course():
    proposal = shortfall_proposal()
    for patch in (EnableTeacherCoursePatch(teacherId="TCH-NOPE", courseIds=["INO201"]),
                  EnableTeacherCoursePatch(teacherId=FREE, courseIds=["NOPE"])):
        recs = adhoc_recommendations([patch])
        with pytest.raises(ValueError):
            run_cpsat_dry_run(proposal, recs, [r.id for r in recs])


def test_suggest_teacher_enablement_defaults_to_single_pending_course_and_verifies():
    ctx = make_ctx(shortfall_proposal())
    result = json.loads(invoke(ctx, "scenario", "suggest_teacher_enablement", {}))
    assert result["courseId"] == "INO201"
    assert result["options"], result
    best = result["options"][0]
    assert best["patchKinds"] == ["enable_teacher_course"]
    assert best["requiresAuthorization"] is True
    assert best["impact"]["projectedCompleteSections"] == best["impact"]["totalSections"]
    option = ctx.ledger.options[best["optionId"]]
    assert option.patches[0].teacherId == FREE  # most spare load; A/B already teach it, BUSY lacks room
    assert any("idoneidad" in line for line in option.details)
    assert ctx.privacy.alias_for(FREE) in best["label"]


def test_suggest_teacher_enablement_without_candidates_reports_reason():
    ctx = make_ctx(shortfall_proposal(with_free_teacher=False))
    result = json.loads(invoke(ctx, "scenario", "suggest_teacher_enablement", {"course_id": "INO201"}))
    assert result["options"] == []
    assert result["reason"] == "no_candidates"


def test_suggest_teacher_enablement_rejects_unknown_course():
    ctx = make_ctx(shortfall_proposal())
    from assistant.contracts import ToolRejected
    with pytest.raises(ToolRejected):
        invoke(ctx, "scenario", "suggest_teacher_enablement", {"course_id": "XX000"})


def test_simulate_accepts_named_enable_teacher_course():
    ctx = make_ctx(shortfall_proposal())
    view = json.loads(invoke(ctx, "scenario", "simulate", {"patches": [
        {"kind": "enable_teacher_course", "teacher": ctx.privacy.alias_for(FREE), "course_id": "INO201"},
    ]}))
    assert view["patchKinds"] == ["enable_teacher_course"]
    assert view["impact"]["projectedCompleteSections"] == view["impact"]["totalSections"]


def test_structured_resolve_offers_an_improving_option():
    ctx = make_ctx(shortfall_proposal())
    run_structured_action(ctx, "simulate")
    improving = [o for o in ctx.ledger.options.values()
                 if o.impact.projectedCompleteSections > o.impact.currentCompleteSections]
    assert improving, [o.label for o in ctx.ledger.options.values()]


def test_router_payload_lists_pending_courses_without_teacher_data():
    import asyncio

    from assistant.contracts import RoutePlan
    from assistant.router import route

    captured: list = []

    class Model:
        def with_structured_output(self, schema):
            class Structured:
                async def ainvoke(self, messages):
                    captured.append(messages)
                    return {"kind": "plan", "steps": [{"agent": "scenario", "task": "Habilitar otro docente"}]}
            return Structured()

    ctx = make_ctx(shortfall_proposal())
    ctx.question = "Habilita otro docente para el curso"
    plan = asyncio.run(route(ctx, Model()))
    assert isinstance(plan, RoutePlan) and plan.steps[0].agent == "scenario"
    payload = json.loads(captured[0][1]["content"])
    assert payload["pendingCourses"] == ["INO201"]
    assert "Docente TCH" not in captured[0][1]["content"]
