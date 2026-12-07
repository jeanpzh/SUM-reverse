from __future__ import annotations

import asyncio
import json
import re
import time
from types import SimpleNamespace
from typing import Literal

from hypothesis import HealthCheck, given, settings, strategies as st
from langchain_core.messages import AIMessage
from pydantic import BaseModel, ConfigDict

from assistant.agents import run_specialist
from assistant.contracts import (
    Budget,
    Clarification,
    Constraint,
    ConstraintKind,
    ConversationContext,
    EntityRef,
    RoutePlan,
    ScenarioOption,
    ToolRecord,
    ToolSpec,
    TurnContext,
)
from assistant.followups import select_followups
from assistant.guard import _violates_avoid, guard
from assistant.privacy import AssistantPrivacyGate, build_privacy_gate
from assistant.tools.scenario import (
    SuggestOptionsArgs,
    clear_dry_run_cache,
    dry_run,
    suggest_options,
)
from assistant.writer import _UNSUPPORTED_PHRASES_RE, _allowed_numbers, write
from models import (
    AdvisorRecommendation,
    AdvisorVerifiedImpact,
    ChangeDeliveryModePatch,
    EnablePlanningWindowPatch,
    IncreaseTeacherLoadPatch,
    TeacherLoadAdjustment,
)
from normative import NormativeContext
from test_assistant_agent import _sample_partial_proposal, _scope

_SENTINEL_RE = re.compile(r"DOCENTE_(?:AMBIGUO_)?\d+")

_NAME_TOKEN = st.sampled_from([
    "PABLO", "CARLOS", "MARIA", "ELENA", "JOSE", "LUIS", "ANA", "ROSA",
    "ROMERO", "HERRERA", "MENDOZA", "QUISPE", "ALVAREZ", "SALAZAR", "TORRES", "CASTRO",
    "NAUPARI", "VILLANUEVA", "CORONEL", "HUAMAN", "MONTOYA", "PAREDES",
])


@given(
    pairs=st.lists(st.tuples(_NAME_TOKEN, _NAME_TOKEN), min_size=1, max_size=8),
    extra_sentinels=st.lists(
        st.one_of(
            st.integers(1, 20).map(lambda n: f"DOCENTE_{n:03d}"),
            st.integers(1, 10).map(lambda n: f"DOCENTE_AMBIGUO_{n}"),
        ),
        min_size=1,
        max_size=5,
    ),
)
@settings(max_examples=80)
def test_prop_bugfix_t01_t11_zero_sentinel_leak_in_rehydrate(pairs, extra_sentinels):
    teacher_map = {f"T-{i:03d}": f"{a} {b}" for i, (a, b) in enumerate(pairs, start=1)}
    gate = AssistantPrivacyGate(teacher_map)
    sample_query = " ".join(f"{a} {b}" for a, b in pairs[:3])
    pseudo = gate.pseudonymize_text(sample_query)
    dirty_prose = f"Resultado para {pseudo} y {' '.join(extra_sentinels)}."
    clean = gate.rehydrate_text(dirty_prose)
    assert not _SENTINEL_RE.search(clean), f"Leaked sentinel in: {clean}"


@given(
    target_first=st.sampled_from(["PABLO", "CARLOS", "MARIA", "ELENA"]),
    target_last=st.sampled_from(["ROMERO", "HERRERA", "MENDOZA", "QUISPE"]),
    other_first=st.sampled_from(["BENIGNO", "TEODORO", "LUIS", "JORGE"]),
    other_last=st.sampled_from(["ALARCON", "LOPEZ", "CORONEL", "SALAZAR"]),
)
@settings(max_examples=60)
def test_prop_bugfix_t01_adjacent_ambiguous_tokens_collapse_uniquely(
    target_first, target_last, other_first, other_last
):
    teacher_map = {
        "T-TARGET": f"{target_first} {target_last} NAUPARI",
        "T-SHARE-FIRST": f"{target_first} {other_last} VELAZCO",
        "T-SHARE-LAST": f"{other_first} {target_last} HILARIO",
    }
    gate = AssistantPrivacyGate(teacher_map)
    query = f"Sube la carga de {target_first.title()} {target_last.title()} a 18 horas"
    masked = gate.pseudonymize_text(query)
    expected_alias = gate.alias_for("T-TARGET")
    assert expected_alias in masked
    assert "DOCENTE_AMBIGUO_" not in masked
    assert target_first.lower() not in masked.lower()
    assert target_last.lower() not in masked.lower()


_AVOID_ALL: tuple[ConstraintKind, ...] = (
    "avoid_saturday",
    "avoid_afternoon",
    "avoid_load_increase",
    "avoid_split",
)


@given(
    avoid_subset=st.lists(st.sampled_from(_AVOID_ALL), unique=True),
    pass_in_args=st.booleans(),
)
@settings(max_examples=32, deadline=None)
def test_prop_bugfix_t06_avoid_constraints_never_violated(avoid_subset: list[ConstraintKind], pass_in_args: bool):
    proposal = _sample_partial_proposal()
    ctx = TurnContext(
        question="Completa el horario",
        intent="auto",
        normativeScope=_scope(),
        focusedSectionId=None,
        previousTurns=[],
        incomingContext=ConversationContext(
            activeConstraints=[Constraint(kind=k) for k in avoid_subset]
        ),
        proposal=proposal,
        privacy=build_privacy_gate(proposal),
        budget=Budget(deadline_monotonic=time.monotonic() + 10.0),
        env={"SUM_LLM_PROVIDER": "disabled"},
    )
    ctx.cache["constraints"] = [{"kind": k} for k in avoid_subset]
    arg_constraints = [Constraint(kind=k) for k in avoid_subset] if pass_in_args else []
    suggest_options(ctx, SuggestOptionsArgs(constraints=arg_constraints))

    if "avoid_load_increase" in avoid_subset:
        ctx.ledger.options["O-ROGUE"] = ScenarioOption(
            id="O-ROGUE",
            label="Rogue load increase",
            summary="Should be pruned",
            recommendationIds=["r-rogue"],
            patches=[
                IncreaseTeacherLoadPatch(
                    adjustments=[TeacherLoadAdjustment(teacherId="T-01", previousMaxWeeklyMinutes=240, nextMaxWeeklyMinutes=480)]
                )
            ],
            impact=AdvisorVerifiedImpact(
                recommendationIds=["r-rogue"],
                currentScheduledSessions=0,
                projectedScheduledSessions=4,
                requiredSessions=4,
                currentCompleteSections=0,
                projectedCompleteSections=2,
                totalSections=2,
                solverStatus="complete",
            ),
            details=["Rogue"],
        )

    class _NoopRegistry:
        def invoke(self, *_, **__):
            return "{}"

    guard(ctx, _NoopRegistry())
    avoid_set = set(avoid_subset)
    for opt in ctx.ledger.options.values():
        assert not _violates_avoid(opt, avoid_set), f"Option {opt.id} violated {avoid_set}"
        for patch in opt.patches:
            if "avoid_load_increase" in avoid_set:
                assert patch.kind != "increase_teacher_load"
            if "avoid_split" in avoid_set:
                assert patch.kind != "change_delivery_mode"
            if "avoid_saturday" in avoid_set and patch.kind == "enable_planning_window":
                assert not patch.allowSaturday
            if "avoid_afternoon" in avoid_set and patch.kind == "enable_planning_window":
                assert not patch.allowAfternoon


@given(
    assigned=st.sampled_from([120, 240, 360, 480, 540]),
    max_mins=st.sampled_from([600, 720, 960]),
    bad_claim=st.sampled_from([
        "**{a} h/año**; hasta {m} h.",
        "**{a} min**; hasta {m} min con declaración jurada.",
        "Ver https://evil.test con {a} minutos.",
        "<b>{a} minutos</b> disponibles.",
    ]),
)
@settings(max_examples=40)
def test_prop_bugfix_f4a_writer_rejects_unit_and_law_hallucinations(assigned, max_mins, bad_claim):
    proposal = _sample_partial_proposal()
    ctx = TurnContext(
        question="¿Cuántas horas tiene Carlos Mendoza?",
        intent="auto",
        normativeScope=_scope(),
        focusedSectionId=None,
        previousTurns=[],
        incomingContext=None,
        proposal=proposal,
        privacy=build_privacy_gate(proposal),
        budget=Budget(deadline_monotonic=time.monotonic() + 10.0),
        env={},
    )
    ctx.ledger.facts["F1"] = {"teacher": "DOCENTE_001", "assignedMinutes": assigned, "maxWeeklyMinutes": max_mins}
    prose = bad_claim.format(a=assigned, m=max_mins)

    class _FakeModel:
        def with_structured_output(self, _schema):
            class _S:
                async def ainvoke(self, _msgs):
                    return {"answer": prose, "followUps": [], "usedRefs": ["F1"]}
            return _S()

    rejected = False
    try:
        asyncio.run(write(ctx, _FakeModel()))
    except ValueError:
        rejected = True
    assert rejected, f"Writer failed to reject hallucinated prose: {prose}"


@given(
    has_clarification=st.booleans(),
    has_options=st.booleans(),
    plan_kind=st.sampled_from([None, "plan", "unsupported", "out_of_scope"]),
    has_citations=st.booleans(),
    has_teacher_focus=st.booleans(),
    has_course_focus=st.booleans(),
    asked_who=st.booleans(),
)
@settings(max_examples=80)
def test_prop_bugfix_followups_contract_invariants(
    has_clarification: bool,
    has_options: bool,
    plan_kind: Literal["plan", "clarify", "unsupported", "out_of_scope"] | None,
    has_citations: bool,
    has_teacher_focus: bool,
    has_course_focus: bool,
    asked_who: bool,
):
    proposal = _sample_partial_proposal()
    q = "¿Quiénes pueden dictar CS701?" if asked_who else "Estado de CS701"
    ctx = TurnContext(
        question=q,
        intent="auto",
        normativeScope=_scope(),
        focusedSectionId=None,
        previousTurns=[],
        incomingContext=None,
        proposal=proposal,
        privacy=build_privacy_gate(proposal),
        budget=Budget(deadline_monotonic=time.monotonic() + 10.0),
        env={},
    )
    if has_clarification:
        ctx.ledger.clarification = Clarification(
            question="¿Cuál?",
            candidates=[
                {"kind": "teacher", "id": "T-01", "label": "Carlos Mendoza"},
                {"kind": "teacher", "id": "T-02", "label": "Elena Mendoza"},
            ],
        )
    if has_citations:
        ctx.ledger.normativeStatus = "supported"
    if has_teacher_focus:
        ctx.ledger.focusedEntities.append(EntityRef(kind="teacher", id="T-01"))
    elif has_course_focus:
        ctx.ledger.focusedEntities.append(EntityRef(kind="course", id="CS701"))
        if asked_who:
            ctx.ledger.records.append(ToolRecord(
                callId="T1", agent="entity", tool="find_eligible_teachers",
                args={"course_id": "CS701", "exclude_assigned": False},
                result={"found": True, "courseId": "CS701", "items": [], "total": 0},
                label="Elegibles",
            ))

    opts: list[ScenarioOption] = []
    if has_options:
        opts.append(
            ScenarioOption(
                id="O1",
                label="Ventanas",
                summary="Turno tarde",
                recommendationIds=["r1"],
                patches=[EnablePlanningWindowPatch(allowAfternoon=True)],
                impact=AdvisorVerifiedImpact(
                    recommendationIds=["r1"],
                    currentScheduledSessions=0,
                    projectedScheduledSessions=2,
                    requiredSessions=4,
                    currentCompleteSections=0,
                    projectedCompleteSections=1,
                    totalSections=2,
                    solverStatus="impossible",
                ),
                details=["Tarde"],
            )
        )
    plan = RoutePlan(kind=plan_kind) if plan_kind else None
    chosen = select_followups(ctx, plan, opts, ConversationContext())
    chips = [c if isinstance(c, str) else c.label for c in chosen]

    assert len(chips) <= 2
    assert len(chips) == len(set(chips))
    assert all(not _SENTINEL_RE.search(c) for c in chips)
    if has_clarification or has_options or plan_kind == "out_of_scope":
        assert chips == []
    if has_course_focus and asked_who and not has_clarification and not has_options and not has_citations:
        assert all("quién más puede dictar" not in c.lower() for c in chips)


@given(repeat_rounds=st.integers(min_value=2, max_value=5), query_text=st.text(min_size=3, max_size=20, alphabet="abcdef "))
@settings(max_examples=25)
def test_prop_bugfix_duplicate_parameterized_tool_calls_deduplicated(repeat_rounds, query_text):
    class _Args(BaseModel):
        model_config = ConfigDict(extra="forbid")
        query: str

    invocations = 0

    class _Reg:
        def tools_for(self, _agent):
            return [ToolSpec("search_entities", "Search", _Args, frozenset(["entity"]), "read", lambda *_: {}, lambda *_: "Buscar")]

        def invoke(self, ctx, agent, name, args):
            nonlocal invocations
            invocations += 1
            ctx.budget.tool_calls += 1
            return json.dumps({"ok": True, "query": args["query"]})

    class _LoopingModel:
        def __init__(self):
            self.calls = 0

        def bind_tools(self, _tools):
            parent = self

            class _B:
                async def ainvoke(self, _msgs):
                    parent.calls += 1
                    return AIMessage(content="", tool_calls=[{"name": "search_entities", "args": {"query": query_text}, "id": f"c{parent.calls}"}])
            return _B()

    proposal = _sample_partial_proposal()
    ctx = TurnContext(
        question="Buscar",
        intent="auto",
        normativeScope=_scope(),
        focusedSectionId=None,
        previousTurns=[],
        incomingContext=None,
        proposal=proposal,
        privacy=build_privacy_gate(proposal),
        budget=Budget(deadline_monotonic=time.monotonic() + 10.0),
        env={},
    )
    model = _LoopingModel()
    asyncio.run(run_specialist(ctx, model, _Reg(), "entity", "Test", "Buscar", {}))
    assert invocations == 1
    assert model.calls == 2
    assert "specialist_model_limit: entity" not in ctx.ledger.gaps


@given(v1=st.integers(0, 50), v2=st.integers(51, 100))
@settings(max_examples=10, deadline=None, suppress_health_check=[HealthCheck.too_slow])
def test_prop_cpsat_cross_turn_cache_sound_and_version_isolated(v1, v2):
    clear_dry_run_cache()
    p1 = _sample_partial_proposal().model_copy(update={"editVersion": v1})
    p2 = _sample_partial_proposal().model_copy(update={"editVersion": v2})
    rec = AdvisorRecommendation(
        id="r-afternoon",
        title="Turno tarde",
        rationale="Test",
        impactSummary="Test",
        recommendedByDefault=True,
        patch=EnablePlanningWindowPatch(allowAfternoon=True),
    )

    def _ctx(prop):
        return TurnContext(
            question="Simular",
            intent="simulate",
            normativeScope=_scope(),
            focusedSectionId=None,
            previousTurns=[],
            incomingContext=None,
            proposal=prop,
            privacy=build_privacy_gate(prop),
            budget=Budget(deadline_monotonic=time.monotonic() + 10.0),
            env={},
        )

    c1a = _ctx(p1)
    imp_cold, cached_cold = dry_run(c1a, [rec], ["r-afternoon"])
    assert cached_cold is False

    c1b = _ctx(p1)
    t0 = time.perf_counter()
    imp_warm, _ = dry_run(c1b, [rec], ["r-afternoon"])
    warm_ms = (time.perf_counter() - t0) * 1000
    assert imp_warm == imp_cold
    assert warm_ms < 5.0

    c2 = _ctx(p2)
    imp_v2, _ = dry_run(c2, [rec], ["r-afternoon"])
    assert imp_v2.totalSections == imp_cold.totalSections
