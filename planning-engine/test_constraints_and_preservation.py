from __future__ import annotations

import json
import time
import pytest
from hypothesis import given, settings, strategies as st
from pydantic import ValidationError

from advisor_agent import run_cpsat_dry_run
from assistant.contracts import Budget, Constraint, ConversationContext, ToolRejected, TurnContext
from assistant.privacy import build_privacy_gate
from assistant.registry import REGISTRY, invoke
from assistant.tools.scenario import clear_dry_run_cache
from models import (
    AdvisorAnalyzeRequest,
    AdvisorRecommendation,
    AssignmentOutput,
    CourseInput,
    CourseWindowConstraint,
    PendingSessionItem,
    PlanningPolicyInput,
    PreserveExistingAssignmentsPatch,
    RequiredSessionInput,
    RestrictCourseWindowPatch,
    RestrictTeacherAvailabilityPatch,
    ReviewContextInput,
    ReviewObservationInput,
    RoomInput,
    SectionInput,
    SolveScheduleRequest,
    TeacherInput,
    TimeInterval,
    WeeklySessionInput,
    merge_course_window_constraint,
    subtract_intervals,
)
from normative import NormativeContext
from solver import solve_academic_schedule


def _interval_strategy() -> st.SearchStrategy[TimeInterval]:
    return st.integers(min_value=1, max_value=7).flatmap(
        lambda d: st.integers(min_value=0, max_value=23).flatmap(
            lambda s: st.integers(min_value=s + 1, max_value=24).map(
                lambda e: TimeInterval(day=d, startMinute=s * 60, endMinute=e * 60)
            )
        )
    )


@settings(max_examples=120)
@given(
    avail=st.lists(_interval_strategy(), max_size=12),
    blocked=st.lists(_interval_strategy(), max_size=12),
)
def test_subtract_intervals_exact_set_difference_property(
    avail: list[TimeInterval],
    blocked: list[TimeInterval],
) -> None:
    result = subtract_intervals(avail, blocked)

    for prev, cur in zip(result, result[1:]):
        assert prev.startMinute < prev.endMinute
        assert cur.startMinute < cur.endMinute
        assert (prev.day, prev.startMinute) < (cur.day, cur.startMinute)
        if prev.day == cur.day:
            assert prev.endMinute < cur.startMinute

    def covered_slots(intervals: list[TimeInterval]) -> set[tuple[int, int]]:
        slots: set[tuple[int, int]] = set()
        for w in intervals:
            for h in range(w.startMinute // 60, w.endMinute // 60):
                slots.add((w.day, h))
        return slots

    assert covered_slots(result) == covered_slots(avail) - covered_slots(blocked)


def test_merge_course_window_constraint_combines_and_revises_cleanly() -> None:
    morning = CourseWindowConstraint(minStartMinute=480, maxEndMinute=780)
    combined = merge_course_window_constraint(morning, allowedDays=[3, 1, 3])
    assert combined.allowedDays == [1, 3]
    assert combined.minStartMinute == 480
    assert combined.maxEndMinute == 780

    revised = merge_course_window_constraint(combined, minStartMinute=840)
    assert revised.allowedDays == [1, 3]
    assert revised.minStartMinute == 840
    assert revised.maxEndMinute is None


def _build_small_solve_request(num_sections: int = 6) -> SolveScheduleRequest:
    windows = [TimeInterval(day=d, startMinute=480, endMinute=1320) for d in range(1, 6)]
    courses: list[CourseInput] = []
    sections: list[SectionInput] = []
    requirements: list[RequiredSessionInput] = []
    teachers: list[TeacherInput] = []
    rooms = [
        RoomInput(id=f"R-{i}", name=f"Aula {i}", capacity=45, kind="classroom", availability=windows)
        for i in range(1, 5)
    ]
    for i in range(1, num_sections + 1):
        cid = f"SYN{100 + i}"
        cycle = ((i - 1) % 6) + 1
        ordinal = ((i - 1) // 6) + 1
        courses.append(
            CourseInput(
                courseId=cid,
                name=f"Curso Sintético {i}",
                estimatedDemand=40,
                targetCapacity=40,
                cycle=cycle,
                deliveryMode="continuous",
                weeklySessions=[WeeklySessionInput(id=f"{cid}-t", durationMinutes=120, type="T")],
            )
        )
        sid = f"{cid}-S1"
        sections.append(SectionInput(id=sid, courseId=cid, capacity=40, cycle=cycle, ordinal=ordinal))
        requirements.append(
            RequiredSessionInput(id=f"{sid}-t", sectionId=sid, courseId=cid, durationMinutes=120, type="T", order=0)
        )
        teachers.append(
            TeacherInput(
                id=f"T-{i}",
                name=f"Docente Sintético {i}",
                courseIds=[cid],
                maxWeeklyMinutes=480,
                availability=windows,
                facultyId="FISI",
                qualificationSource="synthetic",
            )
        )
    return SolveScheduleRequest(
        courses=courses,
        teachers=teachers,
        rooms=rooms,
        sections=sections,
        requirements=requirements,
        windows=windows,
        startStepMinutes=60,
        allocationPolicy="preferences",
        planningPolicy=PlanningPolicyInput(period="2027-I", allowAfternoon=False, allowSaturday=False),
        maxTimeSeconds=2.0,
    )


_cohort_scope = st.none() | st.tuples(
    st.sampled_from(["SIS", "ISW", "SIS:ISW"]),
    st.sampled_from(["2018", "2023", "ISW:2018"]),
)


@pytest.mark.parametrize("scope", [
    {"schoolId": "SIS"},
    {"schoolId": " SIS", "planId": "2023"},
    {"schoolId": None, "planId": None},
])
def test_section_requires_two_valid_scope_ids(scope) -> None:
    with pytest.raises(ValidationError):
        SectionInput.model_validate({"id": "S1", "courseId": "C1", "capacity": 40, **scope})


@settings(max_examples=60, deadline=None)
@given(
    left=_cohort_scope, right=_cohort_scope, same_cycle=st.booleans(),
    shared_resource=st.sampled_from(["none", "teacher", "room"]),
    delivery_mode=st.sampled_from(["continuous", "split"]), preserve=st.booleans(),
)
def test_solver_only_blocks_same_cohort_or_shared_resource(
    left, right, same_cycle, shared_resource, delivery_mode, preserve,
) -> None:
    request = _build_small_solve_request(2)
    interval = TimeInterval(day=1, startMinute=540, endMinute=660)
    request.windows = [interval]
    request.rooms = request.rooms[:1 if shared_resource == "room" else 2]
    for room in request.rooms:
        room.availability = [interval]
    for teacher in request.teachers:
        teacher.availability = [interval]
    if shared_resource == "teacher":
        request.teachers = request.teachers[:1]
        request.teachers[0].courseIds = [course.courseId for course in request.courses]

    for index, (scope, section, course) in enumerate(zip((left, right), request.sections, request.courses)):
        section.cycle = course.cycle = 3 if index == 0 or same_cycle else 4
        course.deliveryMode = delivery_mode
        if scope is not None:
            section.schoolId, section.planId = scope
            course.schoolId, course.planId = scope

    if preserve:
        first = request.requirements[0]
        request.preserveExistingAssignments = True
        request.existingAssignments = [AssignmentOutput(
            id=first.id, sectionId=first.sectionId, teacherId=request.teachers[0].id,
            roomId=request.rooms[0].id, interval=interval, sessionType=first.type,
        )]

    result = solve_academic_schedule(request)
    cohort_conflict = same_cycle and left == right
    assert len(result.assignments) == (1 if cohort_conflict or shared_resource != "none" else 2)
    if preserve:
        assert result.assignments[0] == request.existingAssignments[0]


def test_solver_enforces_course_window_constraint() -> None:
    req = _build_small_solve_request(4)
    req.courses[0].windowConstraint = CourseWindowConstraint(
        allowedDays=[2, 4],
        minStartMinute=480,
        maxEndMinute=780,
    )
    res = solve_academic_schedule(req)
    assert res.status == "complete"
    c0_assignments = [a for a in res.assignments if a.sectionId == "SYN101-S1"]
    assert len(c0_assignments) == 1
    w = c0_assignments[0].interval
    assert w.day in (2, 4)
    assert w.startMinute >= 480 and w.endMinute <= 780


def test_solver_preserve_existing_unlocks_only_invalidated_section_small_and_scale() -> None:
    for count in (6, 36):
        req = _build_small_solve_request(count)
        initial = solve_academic_schedule(req)
        assert initial.status == "complete"
        assert len(initial.assignments) == count

        t1_assign = next(a for a in initial.assignments if a.teacherId == "T-1")
        blocked = [TimeInterval(day=t1_assign.interval.day, startMinute=480, endMinute=1320)]
        next_teachers = [
            t.model_copy(update={"availability": subtract_intervals(t.availability, blocked)})
            if t.id == "T-1"
            else t
            for t in req.teachers
        ]
        reopt_req = req.model_copy(
            update={
                "teachers": next_teachers,
                "existingAssignments": initial.assignments,
                "preserveExistingAssignments": True,
            }
        )
        reopt = solve_academic_schedule(reopt_req)
        assert reopt.status == "complete"

        by_sec_before = {a.sectionId: a for a in initial.assignments}
        by_sec_after = {a.sectionId: a for a in reopt.assignments}

        assert by_sec_after[t1_assign.sectionId].interval.day != t1_assign.interval.day

        for sid, before_a in by_sec_before.items():
            if sid == t1_assign.sectionId:
                continue
            after_a = by_sec_after[sid]
            assert (after_a.teacherId, after_a.roomId, after_a.interval.day, after_a.interval.startMinute, after_a.interval.endMinute) == (
                before_a.teacherId, before_a.roomId, before_a.interval.day, before_a.interval.startMinute, before_a.interval.endMinute
            )


def _make_turn_ctx(proposal: AdvisorAnalyzeRequest, constraints: list[Constraint] | None = None) -> TurnContext:
    privacy = build_privacy_gate(proposal)
    ctx = TurnContext(
        question="Prueba sintética",
        intent="auto",
        proposal=proposal,
        focusedSectionId=None,
        previousTurns=[],
        normativeScope=NormativeContext(
            facultyId="FISI",
            academicPeriod="2027-I",
            asOf="2026-12-06",
            teacherType="unknown",
        ),
        privacy=privacy,
        budget=Budget(deadline_monotonic=time.monotonic() + 10.0),
        env={},
        incomingContext=ConversationContext(activeConstraints=constraints or []),
    )
    if constraints:
        ctx.cache["constraints"] = [c.model_dump(mode="json") for c in constraints]
    return ctx


def _build_advisor_proposal_from_solve(num_sections: int = 5, leave_last_pending: bool = False) -> AdvisorAnalyzeRequest:
    solve_req = _build_small_solve_request(num_sections)
    if leave_last_pending:
        last_course = solve_req.courses[-1]
        solve_req.courses[-1] = last_course.model_copy(update={"cycle": 7})
        solve_req.sections[-1] = solve_req.sections[-1].model_copy(update={"cycle": 7})
        solve_req.teachers[-1] = solve_req.teachers[-1].model_copy(
            update={"availability": [TimeInterval(day=d, startMinute=840, endMinute=1080) for d in range(1, 6)]}
        )
    solved = solve_academic_schedule(solve_req)
    assigned_ids = {a.id for a in solved.assignments}
    pending = [
        PendingSessionItem(sessionId=r.id, sectionId=r.sectionId, courseId=r.courseId, durationMinutes=r.durationMinutes)
        for r in solve_req.requirements
        if r.id not in assigned_ids
    ]
    return AdvisorAnalyzeRequest(
        proposalId="prop-preserve-synth",
        editVersion=0,
        courses=solve_req.courses,
        teachers=solve_req.teachers,
        rooms=solve_req.rooms,
        sections=solve_req.sections,
        requirements=solve_req.requirements,
        assignments=solved.assignments,
        pending=pending,
        diagnostics=[],
        planningPolicy=solve_req.planningPolicy,
        windows=solve_req.windows,
        startStepMinutes=solve_req.startStepMinutes,
    )


def test_assistant_simulate_teacher_block_and_course_window_with_preservation() -> None:
    clear_dry_run_cache()
    proposal = _build_advisor_proposal_from_solve(5)
    ctx = _make_turn_ctx(proposal)
    t1_alias = ctx.privacy.alias_for("T-1")
    assert t1_alias is not None and t1_alias.startswith("DOCENTE_")

    t1_day = next(a.interval.day for a in proposal.assignments if a.teacherId == "T-1")
    raw_view = invoke(
        ctx,
        "scenario",
        "simulate",
        {
            "patches": [
                {
                    "kind": "restrict_teacher_availability",
                    "teacher": t1_alias,
                    "blocked_intervals": [{"day": t1_day, "start_minute": 480, "end_minute": 1320}],
                },
                {"kind": "preserve_existing_assignments"},
            ]
        },
    )
    view = json.loads(raw_view)
    assert view["impact"]["solverStatus"] == "complete"
    assert view["impact"]["preservedSections"] == 4
    assert view["impact"]["movedSections"] == 1
    assert "Docente Sintético 1" not in raw_view

    opt = ctx.ledger.options[view["optionId"]]
    assert any(p.kind == "restrict_teacher_availability" and p.teacherId == "T-1" for p in opt.patches)
    assert any(p.kind == "preserve_existing_assignments" for p in opt.patches)

    c2_day = next(a.interval.day for a in proposal.assignments if a.sectionId == "SYN102-S1")
    other_day = 2 if c2_day != 2 else 3
    view2 = json.loads(invoke(
        ctx,
        "scenario",
        "simulate",
        {
            "patches": [
                {
                    "kind": "restrict_course_window",
                    "course_ids": ["SYN102"],
                    "allowed_days": [other_day],
                    "min_start_minute": 480,
                    "max_end_minute": 780,
                },
                {"kind": "preserve_existing_assignments"},
            ]
        },
    ))
    assert view2["impact"]["solverStatus"] == "complete"
    assert view2["impact"]["preservedSections"] == 4
    assert view2["impact"]["movedSections"] == 1


def test_assistant_suggest_options_honors_preserve_existing_constraint() -> None:
    clear_dry_run_cache()
    proposal = _build_advisor_proposal_from_solve(5, leave_last_pending=True)
    assert len(proposal.pending) == 1
    ctx = _make_turn_ctx(proposal, constraints=[Constraint(kind="preserve_existing")])

    out = json.loads(invoke(ctx, "scenario", "suggest_options", {"constraints": []}))
    assert out["options"], "Expected at least one option when afternoon resolves pending section"
    assert "preserve_existing" in out["appliedConstraints"]
    first = out["options"][0]
    assert first["impact"]["projectedCompleteSections"] == 5
    assert first["impact"]["preservedSections"] == 4
    assert first["impact"]["movedSections"] == 0
    stored = ctx.ledger.options[first["optionId"]]
    assert any(p.kind == "preserve_existing_assignments" for p in stored.patches)


def test_assistant_simulate_rejects_unknown_alias_and_course() -> None:
    proposal = _build_advisor_proposal_from_solve(3)
    ctx = _make_turn_ctx(proposal)
    with pytest.raises(ToolRejected):
        invoke(
            ctx,
            "scenario",
            "simulate",
            {
                "patches": [
                    {
                        "kind": "restrict_teacher_availability",
                        "teacher": "DOCENTE_999",
                        "blocked_intervals": [{"day": 1, "start_minute": 480, "end_minute": 780}],
                    }
                ]
            },
        )
    with pytest.raises(ToolRejected):
        invoke(
            ctx,
            "scenario",
            "simulate",
            {
                "patches": [
                    {
                        "kind": "restrict_course_window",
                        "course_ids": ["UNKNOWN999"],
                        "min_start_minute": 480,
                        "max_end_minute": 780,
                    }
                ]
            },
        )


def test_batch_review_observations_tool_pseudonymizes_and_preserves_conformities() -> None:
    clear_dry_run_cache()
    base = _build_advisor_proposal_from_solve(6)
    t1_day = next(a.interval.day for a in base.assignments if a.teacherId == "T-1")
    t2_day = next(a.interval.day for a in base.assignments if a.teacherId == "T-2")
    conforming = ["T-3", "T-4", "T-5", "T-6"]

    proposal = base.model_copy(
        update={
            "reviewContext": ReviewContextInput(
                round=1,
                observations=[
                    ReviewObservationInput(
                        teacherId="T-1",
                        observation="Docente Sintético 1 no puede en su día actual, favor reubicar.",
                    ),
                    ReviewObservationInput(
                        teacherId="T-2",
                        observation="No puedo el día asignado por reunión con Docente Sintético 3.",
                    ),
                ],
                conformingTeacherIds=conforming,
            )
        }
    )
    ctx = _make_turn_ctx(proposal)

    raw_obs = invoke(ctx, "scenario", "list_review_observations", {})
    assert "Docente Sintético 1" not in raw_obs
    assert "Docente Sintético 3" not in raw_obs
    obs_data = json.loads(raw_obs)
    assert obs_data["hasReview"] is True
    assert obs_data["round"] == 1
    assert obs_data["conformingTeachersCount"] == 4
    assert obs_data["observationCount"] == 2
    t1_alias = obs_data["observations"][0]["teacher"]
    t2_alias = obs_data["observations"][1]["teacher"]
    assert t1_alias.startswith("DOCENTE_") and t2_alias.startswith("DOCENTE_")
    assert len(obs_data["observations"][0]["assignedSlots"]) == 1

    batch_view = json.loads(
        invoke(
            ctx,
            "scenario",
            "simulate",
            {
                "patches": [
                    {
                        "kind": "restrict_teacher_availability",
                        "teacher": t1_alias,
                        "blocked_intervals": [{"day": t1_day, "start_minute": 480, "end_minute": 1320}],
                    },
                    {
                        "kind": "restrict_teacher_availability",
                        "teacher": t2_alias,
                        "blocked_intervals": [{"day": t2_day, "start_minute": 480, "end_minute": 1320}],
                    },
                    {"kind": "preserve_existing_assignments"},
                ]
            },
        )
    )
    assert batch_view["impact"]["solverStatus"] == "complete"
    assert batch_view["impact"]["preservedSections"] == 4
    assert batch_view["impact"]["movedSections"] == 2
    assert batch_view["impact"]["preservedConformities"] == 4
    assert batch_view["impact"]["totalConformities"] == 4
    assert "Resolver en lote 2 observaciones" in batch_view["label"]
