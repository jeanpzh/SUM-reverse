from __future__ import annotations

import asyncio
from typing import Literal

from langchain_core.messages import AIMessage
import pytest

from assistant.contracts import AssistantTurnResponseV2, ConversationContext
from assistant_agent import AssistantTurnRequest, run_assistant_turn
from models import (
    AdvisorAnalyzeRequest,
    AssignmentOutput,
    CourseInput,
    PendingSessionItem,
    PlanningPolicyInput,
    ReferenceTeacherInput,
    ReviewContextInput,
    ReviewObservationInput,
    RequiredSessionInput,
    RoomInput,
    SectionInput,
    TeacherInput,
    TimeInterval,
    WeeklySessionInput,
)
from normative import NormativeContext
from test_assistant_graph import FakeModel


def _scope(teacher_type: Literal["ordinario", "contratado", "unknown"] = "unknown") -> NormativeContext:
    return NormativeContext(
        facultyId="FISI",
        academicPeriod="2027-I",
        asOf="2026-12-04",
        teacherType=teacher_type,
    )


def _sample_partial_proposal() -> AdvisorAnalyzeRequest:
    windows = [TimeInterval(day=d, startMinute=480, endMinute=1320) for d in range(1, 6)]
    return AdvisorAnalyzeRequest(
        proposalId="prop-synth-1",
        editVersion=2,
        courses=[
            CourseInput(
                courseId="CS701",
                name="Arquitectura Avanzada",
                estimatedDemand=80,
                targetCapacity=40,
                cycle=7,
                deliveryMode="continuous",
                weeklySessions=[
                    WeeklySessionInput(id="ws-1", type="T", durationMinutes=120),
                    WeeklySessionInput(id="ws-2", type="P", durationMinutes=120),
                ],
            )
        ],
        teachers=[
            TeacherInput(
                id="T-01",
                name="Carlos Mendoza",
                courseIds=["CS701"],
                maxWeeklyMinutes=240,
                availability=windows,
                facultyId="FISI",
                qualificationSource="synthetic",
            )
        ],
        rooms=[
            RoomInput(id="R-101", name="Aula 101", capacity=45, kind="classroom", availability=windows),
            RoomInput(id="R-102", name="Aula 102", capacity=45, kind="classroom", availability=windows),
        ],
        sections=[
            SectionInput(id="CS701-S1", courseId="CS701", capacity=40),
            SectionInput(id="CS701-S2", courseId="CS701", capacity=40),
        ],
        requirements=[
            RequiredSessionInput(id="req-1", sectionId="CS701-S1", courseId="CS701", order=0, durationMinutes=120, type="T"),
            RequiredSessionInput(id="req-2", sectionId="CS701-S1", courseId="CS701", order=1, durationMinutes=120, type="P"),
            RequiredSessionInput(id="req-3", sectionId="CS701-S2", courseId="CS701", order=0, durationMinutes=120, type="T"),
            RequiredSessionInput(id="req-4", sectionId="CS701-S2", courseId="CS701", order=1, durationMinutes=120, type="P"),
        ],
        assignments=[],
        pending=[
            PendingSessionItem(sessionId="req-1", sectionId="CS701-S1", courseId="CS701", durationMinutes=120),
            PendingSessionItem(sessionId="req-2", sectionId="CS701-S1", courseId="CS701", durationMinutes=120),
            PendingSessionItem(sessionId="req-3", sectionId="CS701-S2", courseId="CS701", durationMinutes=120),
            PendingSessionItem(sessionId="req-4", sectionId="CS701-S2", courseId="CS701", durationMinutes=120),
        ],
        diagnostics=[],
        windows=windows,
        startStepMinutes=60,
        planningPolicy=PlanningPolicyInput(period="2027-I", allowAfternoon=False, allowSaturday=False),
        referenceTeachers=[],
        referenceRooms=[],
    )


def test_structured_simulate_action_explores_scenarios_and_preserves_immutability():
    req = AssistantTurnRequest(
        question="Simular alternativas",
        intent="simulate",
        normativeScope=_scope(),
        proposal=_sample_partial_proposal(),
    )
    res = asyncio.run(run_assistant_turn(req, env={"SUM_LLM_PROVIDER": "disabled"}))
    assert isinstance(res, AssistantTurnResponseV2)
    assert res.revision == "PA-ASSISTANT-2"
    assert res.proposalId == "prop-synth-1"
    assert res.editVersion == 2
    assert len(res.options) >= 1
    assert any(opt.impact.projectedCompleteSections > opt.impact.currentCompleteSections for opt in res.options)
    assert len(req.proposal.assignments) == 0


def test_fast_path_normative_and_constraint_followups_work_without_llm():
    norm_res = asyncio.run(run_assistant_turn(
        AssistantTurnRequest(
            question="¿Y para un docente ordinario?", intent="auto", normativeScope=_scope(),
            action={"kind": "load_cap", "teacherType": "ordinario"},
        ),
        env={"SUM_LLM_PROVIDER": "disabled"},
    ))
    assert norm_res.citations and "12 horas semanales" in norm_res.answer
    assert any(c.id in norm_res.answer or "Artículo" in norm_res.answer for c in norm_res.citations)

    auth_res = asyncio.run(run_assistant_turn(
        AssistantTurnRequest(
            question="¿Cuándo requiere autorización ampliar la carga?", intent="auto", normativeScope=_scope(),
            action={"kind": "authorization_rule"},
        ),
        env={"SUM_LLM_PROVIDER": "disabled"},
    ))
    assert auth_res.answer.startswith("Falta evidencia normativa") and "12" not in auth_res.answer

    teacher_res = asyncio.run(run_assistant_turn(
        AssistantTurnRequest(
            question="Simular subir carga de Carlos Mendoza",
            intent="auto",
            normativeScope=_scope(),
            proposal=_sample_partial_proposal(),
            action={"kind": "simulate_teacher_load", "teacherId": "T-01", "deltaMinutes": 240},
        ),
        env={"SUM_LLM_PROVIDER": "disabled"},
    ))
    assert len(teacher_res.options) == 1
    assert teacher_res.options[0].requiresAuthorization is True
    assert teacher_res.options[0].patches[0].kind == "increase_teacher_load"
    assert teacher_res.options[0].patches[0].adjustments[0].teacherId == "T-01"


def _staffing_proposal():
    proposal = _sample_partial_proposal()
    proposal.teachers.append(proposal.teachers[0].model_copy(update={
        "id": "T-02", "name": "Eva Prueba",
    }))
    proposal.referenceTeachers.append(ReferenceTeacherInput(id="T-03", name="Ana Referencia", courseIds=["CS701"]))
    proposal.assignments.append(AssignmentOutput(
        id="req-1", sectionId="CS701-S1", teacherId="T-01", roomId="R-101", sessionType="T",
        interval=TimeInterval(day=1, startMinute=480, endMinute=600),
    ))
    proposal.pending.pop(0)
    return proposal


def test_course_staffing_followup_uses_verified_candidates_without_changing_proposal():
    proposal = _staffing_proposal()
    before = proposal.model_dump()
    question = "por que cs701 solo tiene a Carlos Mendoza _"

    class StaffingEntityModel(FakeModel):
        def bind_tools(self, _tools):
            class _Bound:
                def __init__(self):
                    self.done = False

                async def ainvoke(self, _messages):
                    if not self.done:
                        self.done = True
                        return AIMessage(content="", tool_calls=[
                            {"name": "get_course", "args": {"course_id": "CS701"}, "id": "c1"},
                            {"name": "find_eligible_teachers", "args": {"course_id": "CS701", "exclude_assigned": True}, "id": "c2"},
                        ])
                    return AIMessage(content="Finalizado")

            return _Bound()

    diagnosis_model = StaffingEntityModel({"kind": "plan", "steps": [{"agent": "entity", "task": "Inspeccionar CS701 y docentes habilitados"}]})
    diagnosis = asyncio.run(run_assistant_turn(
        AssistantTurnRequest(question=question, normativeScope=_scope(), proposal=proposal),
        env={}, model_factory=lambda _: (diagnosis_model, "fake"),
    ))
    assert "Carlos Mendoza" in diagnosis.answer
    assert "Eva Prueba" in diagnosis.answer
    assert "240 min" in diagnosis.answer
    assert "franja" in diagnosis.answer
    assert diagnosis.context.focusedEntities[0].id == "CS701"

    normative_model = FakeModel({"kind": "plan", "steps": [{"agent": "normative", "task": "Consultar régimen"}]})
    followup = asyncio.run(run_assistant_turn(
        AssistantTurnRequest(
            question="¿Quién más puede dictar CS701?", normativeScope=_scope(),
            proposal=proposal, context=diagnosis.context,
            action={"kind": "find_eligible_teachers", "courseId": "CS701"},
        ),
        env={}, model_factory=lambda _: (normative_model, "fake"),
    ))
    assert "CS701" in followup.answer
    assert "Eva Prueba" in followup.answer and "Ana Referencia" in followup.answer
    assert "simular" in followup.answer.lower()
    assert len(followup.citations) == len(followup.options) == 0
    assert not followup.gaps
    assert normative_model.routing == 0
    assert proposal.model_dump() == before


def test_find_eligible_teachers_action_handles_course_without_other_candidates():
    proposal = _staffing_proposal()
    proposal.courses.append(proposal.courses[0].model_copy(update={"courseId": "CS702"}))
    response = asyncio.run(run_assistant_turn(AssistantTurnRequest(
        question="¿Quién más puede dictar CS702?", proposal=proposal, normativeScope=_scope(),
        action={"kind": "find_eligible_teachers", "courseId": "CS702"},
    ), env={"SUM_LLM_PROVIDER": "disabled"}))
    assert "CS702" in response.answer and "No encontré otros docentes" in response.answer
    assert response.context.focusedEntities[0].id == "CS702"


def test_pending_analysis_and_scenarios_reports_only_verified_projections():
    proposal = _sample_partial_proposal()
    before = proposal.model_dump()
    response = asyncio.run(run_assistant_turn(AssistantTurnRequest(
        question='Analiza los pendientes y propón escenarios para completar el horario',
        normativeScope=_scope(), proposal=proposal,
        action={'kind': 'diagnose_and_simulate'},
    ), env={'SUM_LLM_PROVIDER': 'disabled'}))
    assert '4 sesiones' in response.answer and '2 secciones' in response.answer
    assert response.options and any(o.impact.projectedCompleteSections > 0 for o in response.options)
    assert {'get_schedule_summary', 'get_bottlenecks', 'suggest_options'} <= {step.tool for step in response.trace}
    assert proposal.model_dump() == before


def test_simulation_chip_explains_when_no_proposal_or_nothing_is_pending():
    proposal = _sample_partial_proposal()
    proposal.pending = []
    proposal.sections = []
    proposal.requirements = []
    for current, expected in [(None, 'Abre una propuesta'), (proposal, 'no tiene sesiones pendientes')]:
        response = asyncio.run(run_assistant_turn(AssistantTurnRequest(
            question='Simular alternativas', normativeScope=_scope(), proposal=current,
            action={'kind': 'simulate'},
        ), env={'SUM_LLM_PROVIDER': 'disabled'}))
        assert expected in response.answer
        assert not response.options and 'Simular alternativas' not in response.followUps


def test_simulation_with_pending_sessions_and_no_applicable_actions_does_not_offer_a_retry():
    proposal = _staffing_proposal()
    proposal.courses[0].cycle = 3
    proposal.courses[0].deliveryMode = 'split'
    proposal.referenceTeachers = []
    proposal.planningPolicy.allowAfternoon = True
    proposal.planningPolicy.allowSaturday = True
    response = asyncio.run(run_assistant_turn(AssistantTurnRequest(
        question='Simular alternativas', normativeScope=_scope(), proposal=proposal,
        action={'kind': 'simulate'},
    ), env={'SUM_LLM_PROVIDER': 'disabled'}))
    assert '3 sesiones pendientes' in response.answer and 'No hay ajustes aplicables' in response.answer
    assert not response.options and not response.followUps


def test_review_questions_use_current_review_and_ground_the_simulation_followup():
    proposal = _staffing_proposal()
    proposal.reviewContext = ReviewContextInput(round=2, observations=[ReviewObservationInput(
        teacherId="T-01", observation="No tengo disponibilidad el lunes por la mañana. Necesito cambiar mi bloque.",
    )], conformingTeacherIds=["T-02"])
    before = proposal.model_dump()
    question = "¿Qué observaciones tengo pendientes de la revisión docente y a qué sección afectan?"
    first = asyncio.run(run_assistant_turn(AssistantTurnRequest(
        question=question, normativeScope=_scope(), proposal=proposal,
        action={"kind": "read_review"},
    ), env={"SUM_LLM_PROVIDER": "disabled"}))
    assert [step.tool for step in first.trace] == ["list_review_observations"]
    assert "Carlos Mendoza" in first.answer and "CS701-S1" in first.answer
    assert "lunes" in first.answer and "ronda 2" in first.answer.lower()

    class ReviewScenarioModel(FakeModel):
        def bind_tools(self, _tools):
            parent = self

            class _Bound:
                def __init__(self):
                    self.step = 0

                async def ainvoke(self, messages):
                    parent.messages.append(list(messages))
                    self.step += 1
                    if self.step == 1:
                        return AIMessage(content="", tool_calls=[{"name": "list_review_observations", "args": {}, "id": "r1"}])
                    if self.step == 2:
                        parent.agent_inputs.append(messages[-1].content)
                        return AIMessage(content="", tool_calls=[{
                            "name": "simulate_review_resolution", "id": "r2",
                            "args": {"patches": [{"kind": "enable_planning_window", "afternoon": True}]},
                        }])
                    return AIMessage(content="Finalizado")

            return _Bound()

    model = ReviewScenarioModel({"kind": "plan", "steps": [{"agent": "scenario", "task": "Resolver observaciones de revisión docente"}]})
    second = asyncio.run(run_assistant_turn(AssistantTurnRequest(
        question="¿Puedes simular atender esa observación sin mover los demás bloques?",
        normativeScope=_scope(), proposal=proposal, context=first.context,
        previousTurns=[{"role": "user", "text": question}, {"role": "assistant", "text": first.answer}],
    ), env={}, model_factory=lambda _: (model, "fake")))
    assert model.routing == 1
    assert "No tengo disponibilidad el lunes" in model.agent_inputs[0]
    assert "CS701-S1" in model.agent_inputs[0] and "Carlos Mendoza" not in model.agent_inputs[0]
    assert not second.options
    assert "no pude verificar" in second.answer.lower()
    assert proposal.model_dump() == before


@pytest.mark.parametrize('start,end,direct,verified', [(480, 600, False, False), (0, 1440, False, True), (0, 1440, True, True)])
def test_a_review_simulation_must_cover_the_full_day_and_preserve_conformities(start, end, direct, verified):
    from test_constraints_and_preservation import _build_advisor_proposal_from_solve

    proposal = _build_advisor_proposal_from_solve(6)
    assigned = next(a for a in proposal.assignments if a.teacherId == 'T-1')
    day = assigned.interval.day
    weekday = ['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'][day - 1]
    note = 'Necesito cambiar mi bloque.' if direct else 'Necesito una alternativa para mi sección.'
    proposal.reviewContext = ReviewContextInput(round=2, observations=[ReviewObservationInput(
        teacherId='T-1', observation=f'No tengo disponibilidad el {weekday}. {note}',
    )], conformingTeacherIds=[f'T-{i}' for i in range(2, 7)])

    class ScenarioModel(FakeModel):
        def bind_tools(self, tools):
            assert 'simulate_review_resolution' in [tool.name for tool in tools]

            class _Bound:
                async def ainvoke(self, messages):
                    if len(messages) > 2:
                        return AIMessage(content='Se aplicó el cambio.')
                    return AIMessage(content='', tool_calls=[{
                        'name': 'simulate_review_resolution', 'id': 'day-off', 'args': {'patches': [{
                            'kind': 'restrict_teacher_availability', 'teacher': 'DOCENTE_001',
                            'blocked_intervals': [{'day': day, 'start_minute': start, 'end_minute': end}],
                        }]},
                    }])

            return _Bound()

    req = AssistantTurnRequest(
        question='Simula atender las observaciones de revisión docente y conserva las conformidades.',
        normativeScope=_scope(), proposal=proposal,
        **({'action': {'kind': 'resolve_review'}} if direct else {}),
    )
    model = ScenarioModel({'kind': 'plan', 'steps': [{'agent': 'scenario', 'task': 'Resolver revisión docente'}]})
    response = asyncio.run(run_assistant_turn(
        req,
        env={'SUM_LLM_PROVIDER': 'disabled'} if direct else {},
        model_factory=lambda _: (model, 'fake'),
    ))
    assert any(step.tool == 'simulate_review_resolution' and step.label != 'Herramienta rechazada' for step in response.trace)
    assert bool(response.options) is verified
    if verified:
        assert 'pendiente de aplicar' in response.answer
        assert response.options[0].impact.preservedConformities == 5
    else:
        assert 'No pude verificar' in response.answer
