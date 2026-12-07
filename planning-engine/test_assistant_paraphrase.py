from __future__ import annotations

import asyncio
import re

from langchain_core.messages import AIMessage
import pytest

from assistant.contracts import RoutePlan
from assistant.registry import REGISTRY
from assistant.tools.scenario import TEACHER_LOAD_AMOUNT_QUESTION
from assistant_agent import AssistantTurnRequest, run_assistant_turn
from models import ReviewContextInput, ReviewObservationInput
from test_assistant_agent import _sample_partial_proposal, _scope, _staffing_proposal
from test_assistant_fastpath import retrieve


class ScriptedModel:
    def __init__(self, plan, tool_calls=(), *, answer=None):
        self.plan = plan
        self.tool_calls = list(tool_calls)
        self.answer = answer or {"answer": "Consulta completada.", "followUps": [], "usedRefs": []}
        self.router_messages: list[list[dict]] = []
        self.specialist_messages: list[list] = []
        self.routing = 0
        self.writer_calls = 0

    def with_structured_output(self, schema):
        parent = self

        class _Structured:
            async def ainvoke(self, messages):
                if schema is RoutePlan:
                    parent.routing += 1
                    parent.router_messages.append(messages)
                    return parent.plan
                parent.writer_calls += 1
                return parent.answer

        return _Structured()

    def bind_tools(self, _tools):
        parent = self
        calls = list(parent.tool_calls)

        class _Bound:
            def __init__(self):
                self.turn = 0

            async def ainvoke(self, messages):
                parent.specialist_messages.append(list(messages))
                self.turn += 1
                if self.turn == 1 and calls:
                    return AIMessage(
                        content="",
                        tool_calls=[
                            {"name": name, "args": args, "id": f"call-{index}"}
                            for index, (name, args) in enumerate(calls, start=1)
                        ],
                    )
                return AIMessage(content="Finalizado")

        return _Bound()


def _run(request: AssistantTurnRequest, model: ScriptedModel):
    return asyncio.run(run_assistant_turn(request, env={}, model_factory=lambda _: (model, "synthetic")))


def _review_proposal():
    proposal = _staffing_proposal()
    proposal.reviewContext = ReviewContextInput(
        round=2,
        observations=[
            ReviewObservationInput(
                teacherId="T-01",
                observation="No tengo disponibilidad el lunes por la mañana. Necesito cambiar mi bloque.",
            ),
        ],
        conformingTeacherIds=["T-02"],
    )
    return proposal


def test_router_catalog_lists_review_and_staffing_tools_with_descriptions():
    model = ScriptedModel({"kind": "unsupported", "unsupportedReason": "Prueba de catálogo"})
    _run(
        AssistantTurnRequest(
            question="¿Qué observaciones hay en revisión docente?",
            normativeScope=_scope(),
            proposal=_review_proposal(),
        ),
        model,
    )
    assert model.routing == 1
    system_prompt = model.router_messages[0][0]["content"]
    for tool_name in (
        "list_review_observations",
        "find_eligible_teachers",
        "simulate_review_resolution",
        "clarify_teacher_load_amount",
    ):
        assert tool_name in system_prompt
        assert REGISTRY[tool_name].description in system_prompt


@pytest.mark.parametrize("question", [
    "¿Qué observaciones dejaron los docentes en la ronda de revisión?",
    "Muéstrame los comentarios pendientes de revisión docente",
    "¿Qué cambios pidieron los profesores en la revisión?",
])
def test_paraphrase_review_read_routes_and_grounds(question):
    model = ScriptedModel(
        {"kind": "plan", "steps": [{"agent": "diagnosis", "task": "Listar observaciones de revisión docente"}]},
        tool_calls=[("list_review_observations", {})],
    )
    response = _run(
        AssistantTurnRequest(question=question, normativeScope=_scope(), proposal=_review_proposal()),
        model,
    )
    assert model.routing == 1
    assert any(step.agent == "diagnosis" and step.tool == "list_review_observations" for step in response.trace)
    assert "Ronda 2" in response.answer
    assert "Carlos Mendoza" in response.answer
    assert "CS701-S1" in response.answer
    assert "lunes" in response.answer
    assert not response.gaps
    assert response.source.fallbackReason is None


@pytest.mark.parametrize("question", [
    "¿quiénes más pueden enseñar CS701?",
    "otro profe para CS701",
    "¿Qué docentes habilitados hay además del asignado para Arquitectura Avanzada?",
])
def test_paraphrase_staffing_routes_and_grounds(question):
    model = ScriptedModel(
        {"kind": "plan", "steps": [{"agent": "entity", "task": "Buscar otros docentes habilitados para CS701"}]},
        tool_calls=[("find_eligible_teachers", {"course_id": "CS701", "exclude_assigned": True})],
    )
    response = _run(
        AssistantTurnRequest(question=question, normativeScope=_scope(), proposal=_staffing_proposal()),
        model,
    )
    assert model.routing == 1
    assert any(step.agent == "entity" and step.tool == "find_eligible_teachers" for step in response.trace)
    assert "Eva Prueba" in response.answer and "240 min" in response.answer
    assert "Ana Referencia" in response.answer
    assert "Carlos Mendoza" not in response.answer
    assert not response.options and not response.gaps
    assert response.source.fallbackReason is None


@pytest.mark.parametrize(("question", "regime"), [
    ("¿Cuál es el tope de horas semanales para un docente ordinario?", "ordinario"),
    ("¿Cuántas horas lectivas como máximo dicta un profesor nombrado?", "ordinario"),
    ("Límite de carga semanal del régimen contratado", "contratado"),
])
def test_paraphrase_load_cap_routes_and_grounds(retrieve, question, regime):
    retrieve({
        ("FISI", "2027-I", regime):
            f"Para el docente {regime}, la carga lectiva tiene un máximo de 10 horas semanales.",
    })
    model = ScriptedModel(
        {"kind": "plan", "steps": [{"agent": "normative", "task": f"Consultar tope de carga para {regime}"}]},
        tool_calls=[("get_load_cap", {"teacher_type": regime})],
    )
    response = _run(
        AssistantTurnRequest(question=question, normativeScope=_scope(regime)),
        model,
    )
    assert model.routing == 1
    assert any(step.agent == "normative" and step.tool == "get_load_cap" for step in response.trace)
    assert "10 horas semanales" in response.answer and "Artículo 9" in response.answer
    assert not re.search(r"\b(?:12|20)\b", response.answer)
    assert [citation.id for citation in response.citations] == ["synthetic-cap"]
    assert not response.gaps
    assert response.source.fallbackReason is None


@pytest.mark.parametrize("question", [
    "¿Cuándo se necesita permiso para ampliar la carga lectiva?",
    "¿Qué requisito aplica para exceder el tope de horas docentes?",
    "¿Quién autoriza superar las horas máximas de un docente?",
])
def test_paraphrase_authorization_rule_routes_and_grounds(retrieve, question):
    retrieve({
        ("FISI", "2027-I", "contratado"):
            "Para superar el máximo de 10 horas semanales se requiere autorización del Consejo.",
    })
    model = ScriptedModel(
        {"kind": "plan", "steps": [{"agent": "normative", "task": "Consultar requisitos de autorización de carga"}]},
        tool_calls=[("query_regulations", {"question": question, "teacher_type": "contratado"})],
        answer={
            "answer": "**Requiere autorización del Consejo** para superar el máximo de 10 horas semanales (Artículo 9).",
            "followUps": [],
            "usedRefs": ["synthetic-cap"],
        },
    )
    response = _run(
        AssistantTurnRequest(question=question, normativeScope=_scope("contratado")),
        model,
    )
    assert model.routing == 1
    assert any(step.agent == "normative" and step.tool == "query_regulations" for step in response.trace)
    assert "10 horas semanales" in response.answer and "autorización del Consejo" in response.answer
    assert [citation.id for citation in response.citations] == ["synthetic-cap"]
    assert not response.gaps
    assert response.source.fallbackReason is None


@pytest.mark.parametrize(("question", "constraints", "check"), [
    (
        "Prueba completar las secciones pendientes sin usar sábados",
        [{"kind": "avoid_saturday"}],
        lambda opts: all(not (p.kind == "enable_planning_window" and p.allowSaturday) for o in opts for p in o.patches),
    ),
    (
        "Genera escenarios para cubrir lo que falta sin tocar la carga docente",
        [{"kind": "avoid_load_increase"}],
        lambda opts: all(p.kind != "increase_teacher_load" for o in opts for p in o.patches),
    ),
    (
        "Simula opciones para cerrar las sesiones sin asignar",
        [],
        lambda opts: any(o.impact.projectedCompleteSections > o.impact.currentCompleteSections for o in opts),
    ),
])
def test_paraphrase_simulate_routes_and_grounds(retrieve, question, constraints, check):
    retrieve({})
    model = ScriptedModel(
        {
            "kind": "plan",
            "steps": [{"agent": "scenario", "task": "Simular opciones para completar pendientes"}],
            "constraints": constraints,
        },
        tool_calls=[("suggest_options", {"constraints": constraints})],
    )
    response = _run(
        AssistantTurnRequest(question=question, normativeScope=_scope(), proposal=_sample_partial_proposal()),
        model,
    )
    assert model.routing == 1
    assert any(step.agent == "scenario" and step.tool == "suggest_options" for step in response.trace)
    assert response.options and check(response.options)
    assert "4 sesiones pendientes" in response.answer
    assert not response.gaps
    assert response.source.fallbackReason is None


@pytest.mark.parametrize(("question", "tool_calls"), [
    (
        "Simular subir carga de Carlos Mendoza",
        [("clarify_teacher_load_amount", {})],
    ),
    (
        "Sube la carga de Carlos Mendoza",
        [("simulate", {"patches": [{"kind": "increase_teacher_load", "teacher": "DOCENTE_001", "delta_minutes": 120}]})],
    ),
    (
        "Amplíale el tope semanal a Carlos Mendoza",
        [("simulate", {"patches": [{"kind": "increase_teacher_load", "teacher": "DOCENTE_001", "target_minutes": 480}]})],
    ),
])
def test_teacher_load_without_amount_never_simulates_invented_delta(question, tool_calls):
    model = ScriptedModel(
        {"kind": "plan", "steps": [{"agent": "scenario", "task": "Atender solicitud de carga docente"}]},
        tool_calls=tool_calls,
    )
    response = _run(
        AssistantTurnRequest(question=question, normativeScope=_scope(), proposal=_sample_partial_proposal()),
        model,
    )
    assert model.routing == 1
    assert response.answer == TEACHER_LOAD_AMOUNT_QUESTION
    assert response.options == []
    assert not any(
        patch.kind == "increase_teacher_load"
        for option in response.options
        for patch in option.patches
    )
    assert response.source.fallbackReason is None


def test_teacher_load_with_explicit_amount_simulates_exact_requested_delta():
    model = ScriptedModel(
        {"kind": "plan", "steps": [{"agent": "scenario", "task": "Simular aumento de 2 horas para DOCENTE_001"}]},
        tool_calls=[("simulate", {"patches": [{"kind": "increase_teacher_load", "teacher": "DOCENTE_001", "delta_minutes": 120}]})],
        answer={
            "answer": "**+1 sección completa** al subir la carga de DOCENTE_001 en 2 horas (360 min).",
            "followUps": [],
            "usedRefs": ["O1"],
        },
    )
    response = _run(
        AssistantTurnRequest(
            question="Sube 2 horas la carga de Carlos Mendoza",
            normativeScope=_scope(),
            proposal=_sample_partial_proposal(),
        ),
        model,
    )
    assert len(response.options) == 1
    adj = response.options[0].patches[0].adjustments[0]
    assert adj.teacherId == "T-01"
    assert adj.nextMaxWeeklyMinutes - adj.previousMaxWeeklyMinutes == 120
