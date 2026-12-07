"""Structured follow-ups through the local graph and shared wire validator."""
import asyncio
from pathlib import Path
import subprocess
import time

import pytest
from pydantic import ValidationError

from assistant import registry
from assistant.assemble import assemble
from assistant.contracts import AssistantTurnResponseV2, Budget, ConversationContext, EntityRef, TurnContext
from assistant.privacy import build_privacy_gate
from assistant_agent import AssistantTurnRequest, run_assistant_turn
from models import ReviewContextInput, ReviewObservationInput
from test_assistant_agent import _sample_partial_proposal, _scope, _staffing_proposal
from test_assistant_fastpath import retrieve
from test_assistant_graph import FakeModel


class NoCallsModel(FakeModel):
    def __init__(self):
        super().__init__({"kind": "unsupported"})

    def with_structured_output(self, *_):
        pytest.fail("An action must not call a model")

    def bind_tools(self, *_):
        pytest.fail("An action must not call a model")


def run(request, model=None, env=None):
    if model is None:
        model = NoCallsModel()
    return asyncio.run(run_assistant_turn(request, env=env if env is not None else {}, model_factory=lambda _: (model, "synthetic")))


@pytest.mark.parametrize(("label", "action", "tool", "check"), [
    ("Simular alternativas", {"kind": "simulate"}, "suggest_options",
     lambda r: bool(r.options) and "4 sesiones pendientes" in r.answer),
    ("Completar sin sábados", {"kind": "simulate", "constraints": ["avoid_saturday"]}, "suggest_options",
     lambda r: bool(r.options) and all(not (p.kind == "enable_planning_window" and p.allowSaturday) for o in r.options for p in o.patches)),
    ("Sin subir carga", {"kind": "simulate", "constraints": ["avoid_load_increase"]}, "suggest_options",
     lambda r: bool(r.options) and all(p.kind != "increase_teacher_load" for o in r.options for p in o.patches)),
    ("Analiza los pendientes y propón escenarios para completar el horario",
     {"kind": "diagnose_and_simulate"}, "get_schedule_summary",
     lambda r: bool(r.options) and "4 sesiones pendientes" in r.answer),
    ("¿Cuál es la carga máxima docente?", {"kind": "load_cap", "teacherType": "ordinario"}, "get_load_cap",
     lambda r: "10 horas semanales" in r.answer and "Artículo 9" in r.answer and bool(r.citations)),
    ("¿Y para un docente ordinario?", {"kind": "load_cap", "teacherType": "ordinario"}, "get_load_cap",
     lambda r: "docente ordinario" in r.answer and "10 horas semanales" in r.answer),
    ("¿Y para un docente contratado?", {"kind": "load_cap", "teacherType": "contratado"}, "get_load_cap",
     lambda r: "docente contratado" in r.answer and "10 horas semanales" in r.answer),
    ("¿Cuándo requiere autorización ampliar la carga?", {"kind": "authorization_rule"}, "query_regulations",
     lambda r: "autorización del Consejo" in r.answer and "Artículo 9" in r.answer),
    ("Auditar normativa antes de aprobar", {"kind": "audit"}, "audit_proposal_normative",
     lambda r: r.audit is not None and r.audit.overallStatus == "blocking"),
    ("Simular subir carga de Carlos Mendoza",
     {"kind": "simulate_teacher_load", "teacherId": "T-01", "deltaMinutes": 120}, "simulate",
     lambda r: len(r.options) == 1 and r.options[0].patches[0].adjustments[0].nextMaxWeeklyMinutes == 360),
    ("Simular subir carga de Carlos Mendoza",
     {"kind": "simulate_teacher_load", "teacherId": "T-01", "targetMinutes": 480}, "simulate",
     lambda r: len(r.options) == 1 and r.options[0].patches[0].adjustments[0].nextMaxWeeklyMinutes == 480),
])
def test_typed_action_runs_without_model_and_grounds_result(retrieve, label, action, tool, check):
    retrieve({
        ("FISI", "2027-I", regime):
            f"Para el docente {regime}, la carga lectiva tiene un máximo de 10 horas semanales. "
            "Para superar el máximo de 10 horas semanales se requiere autorización del Consejo."
        for regime in ("ordinario", "contratado")
    })
    payload = dict(question=label, proposal=_sample_partial_proposal(), normativeScope=_scope("ordinario"))
    result = run(AssistantTurnRequest(**payload, action=action))
    assert result.question == label
    assert check(result), result.answer
    assert tool in [step.tool for step in result.trace]
    assert all(step.agent not in {"router", "writer"} for step in result.trace)
    assert result.source.fallbackReason is None


def test_read_review_resolve_review_and_find_eligible_teachers_actions_use_zero_model_calls():
    from test_constraints_and_preservation import _build_advisor_proposal_from_solve

    staffing = _staffing_proposal()
    staffing.reviewContext = ReviewContextInput(
        round=2,
        observations=[ReviewObservationInput(teacherId="T-01", observation="No tengo disponibilidad el lunes. Necesito cambiar mi bloque.")],
        conformingTeacherIds=["T-02"],
    )
    read_res = run(AssistantTurnRequest(
        question="Ver observaciones de revisión", normativeScope=_scope(), proposal=staffing,
        action={"kind": "read_review"},
    ), env={"SUM_LLM_PROVIDER": "disabled"})
    assert [step.tool for step in read_res.trace] == ["list_review_observations"]
    assert "Ronda 2" in read_res.answer and "Carlos Mendoza" in read_res.answer and "CS701-S1" in read_res.answer
    assert read_res.source.fallbackReason is None

    eligible_res = run(AssistantTurnRequest(
        question="¿Quién más puede dictar CS701?", normativeScope=_scope(), proposal=staffing,
        action={"kind": "find_eligible_teachers", "courseId": "CS701"},
    ), env={"SUM_LLM_PROVIDER": "disabled"})
    assert [step.tool for step in eligible_res.trace] == ["find_eligible_teachers"]
    assert "Eva Prueba" in eligible_res.answer and "Ana Referencia" in eligible_res.answer
    assert "Carlos Mendoza" not in eligible_res.answer
    assert not eligible_res.options and not eligible_res.gaps
    assert eligible_res.source.fallbackReason is None

    review_prop = _build_advisor_proposal_from_solve(6)
    assigned = next(a for a in review_prop.assignments if a.teacherId == "T-1")
    weekday = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"][assigned.interval.day - 1]
    review_prop.reviewContext = ReviewContextInput(
        round=2,
        observations=[ReviewObservationInput(teacherId="T-1", observation=f"No tengo disponibilidad el {weekday}. Necesito cambiar mi bloque.")],
        conformingTeacherIds=[f"T-{i}" for i in range(2, 7)],
    )
    resolve_res = run(AssistantTurnRequest(
        question="Resolver observaciones de revisión", normativeScope=_scope(), proposal=review_prop,
        action={"kind": "resolve_review"},
    ), env={"SUM_LLM_PROVIDER": "disabled"})
    assert "simulate_review_resolution" in [step.tool for step in resolve_res.trace]
    assert all(step.agent not in {"router", "writer"} for step in resolve_res.trace)
    assert len(resolve_res.options) == 1
    assert resolve_res.options[0].impact.preservedConformities == 5
    assert "pendiente de aplicar" in resolve_res.answer
    assert resolve_res.source.fallbackReason is None


def test_disabled_provider_rejects_free_text_honestly_while_actions_succeed(retrieve):
    retrieve({("FISI", "2027-I", "ordinario"): "La carga lectiva tiene un máximo de 10 horas semanales."})
    free_text = run(
        AssistantTurnRequest(question="¿Y para un docente ordinario?", normativeScope=_scope("ordinario")),
        env={"SUM_LLM_PROVIDER": "disabled"},
    )
    assert free_text.source.fallbackReason == "disabled"
    assert "proveedor" in free_text.answer.lower()
    assert not free_text.trace

    typed = run(
        AssistantTurnRequest(
            question="¿Y para un docente ordinario?", normativeScope=_scope("ordinario"),
            action={"kind": "load_cap", "teacherType": "ordinario"},
        ),
        env={"SUM_LLM_PROVIDER": "disabled"},
    )
    assert typed.source.fallbackReason is None
    assert "10 horas semanales" in typed.answer


def test_paraphrased_chip_without_action_routes_once():
    question = "¿Cuál es el máximo de horas para un ordinario?"
    model = FakeModel({"kind": "unsupported", "unsupportedReason": "Respuesta sintética"})
    result = run(AssistantTurnRequest(question=question, normativeScope=_scope()), model)
    assert model.routing == 1
    assert [step.agent for step in result.trace] == ["router"]


def test_action_takes_precedence_over_legacy_label_and_intent(retrieve):
    retrieve({})
    request = AssistantTurnRequest(
        question="Auditar normativa antes de aprobar", intent="simulate",
        normativeScope=_scope(), action={"kind": "load_cap", "teacherType": "contratado"},
    )
    result = run(request)
    assert result.question == request.question
    assert [step.tool for step in result.trace] == ["get_load_cap"]


@pytest.mark.parametrize("action", [
    None,
    {"kind": "drop_tables"},
    {"kind": "audit", "unexpected": True},
    {"kind": "read_review", "unexpected": True},
    {"kind": "resolve_review", "unexpected": True},
    {"kind": "find_eligible_teachers"},
    {"kind": "find_eligible_teachers", "courseId": ""},
    {"kind": "find_eligible_teachers", "courseId": "CS701", "unexpected": True},
    {"kind": "simulate", "constraints": ["block_teacher_time"]},
    {"kind": "simulate", "constraints": None},
    {"kind": "simulate_teacher_load", "teacherId": "T-01"},
    {"kind": "simulate_teacher_load", "teacherId": "T-01", "deltaMinutes": 120, "targetMinutes": 480},
    {"kind": "simulate_teacher_load", "teacherId": "T-01", "deltaMinutes": 120, "targetMinutes": None},
    {"kind": "simulate_teacher_load", "teacherId": "T-01", "deltaMinutes": "120"},
])
def test_action_rejected_at_engine_boundary(action):
    with pytest.raises(ValidationError):
        AssistantTurnRequest(question="Simulación", normativeScope=_scope(), action=action)


@pytest.mark.parametrize("teacher_id", ["T-999", "Carlos Mendoza", "DOCENTE_001"])
def test_unknown_teacher_id_returns_gap_without_simulating(teacher_id):
    result = run(AssistantTurnRequest(
        question="Simular carga", normativeScope=_scope(), proposal=_sample_partial_proposal(),
        action={"kind": "simulate_teacher_load", "teacherId": teacher_id, "deltaMinutes": 120},
    ))
    assert result.gaps and not result.options
    assert not result.trace


def test_teacher_chip_rehydrates_id_and_round_trips_through_both_validators(retrieve):
    retrieve({})
    request = AssistantTurnRequest(
        question="Consulta docente sintético", normativeScope=_scope(), proposal=_sample_partial_proposal(),
        context={"activeConstraints": [{"kind": "delta_teacher_minutes", "subject": "T-01", "value": 120}]},
    )
    ctx = TurnContext(
        question=request.question, intent=request.intent, normativeScope=request.normativeScope,
        focusedSectionId=None, previousTurns=[], incomingContext=request.context, proposal=request.proposal,
        privacy=build_privacy_gate(request.proposal), budget=Budget(deadline_monotonic=time.monotonic() + 10), env={},
    )
    ctx.ledger.focusedEntities.append(EntityRef(kind="teacher", id="T-01"))
    result = assemble(ctx, request, "Se encontró un docente.", [], {
        "mode": "autonomous-deterministic", "providerLabel": None,
    }, None, registry)
    wire = result.model_dump_json()
    assert "DOCENTE_" not in wire
    restored = AssistantTurnResponseV2.model_validate_json(wire)
    assert restored == result
    chip = restored.followUps[0]
    assert chip.model_dump() == {
        "label": "Simular subir carga de Carlos Mendoza",
        "action": {"kind": "simulate_teacher_load", "teacherId": "T-01", "deltaMinutes": 120},
    }
    clicked = run(AssistantTurnRequest(
        question=chip.label, action=chip.action, normativeScope=request.normativeScope, proposal=request.proposal,
    ))
    assert clicked.options and all(step.agent != "router" for step in clicked.trace)
    subprocess.run(
        ["node", "--input-type=module", "-e", """
          import { readFileSync } from 'node:fs'
          import { validateAcademicAssistantResponse } from './shared/programacion-academica-api.mjs'
          const result = JSON.parse(readFileSync(0, 'utf8'))
          validateAcademicAssistantResponse(result)
          validateAcademicAssistantResponse({ ...result, followUps: result.followUps.map(chip => chip.label) })
        """],
        input=wire, text=True, check=True, cwd=Path(__file__).resolve().parent.parent,
    )
