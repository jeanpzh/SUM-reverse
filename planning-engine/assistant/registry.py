"""Tool registry and the single validated entry point for tool calls (PA-ASSISTANT-2).

invoke() check order: unknown_tool -> not_allowed -> invalid_args -> budget -> no_proposal.
Budget.tool_calls is incremented only after every pre-check passes. Budget.dry_runs is
enforced inside the scenario core at the solver call, so cache hits never consume it.
"""
from __future__ import annotations

import json
from typing import Any, Literal

from pydantic import BaseModel, ValidationError

from assistant.contracts import AgentName, ToolRecord, ToolRejected, ToolSpec, TurnContext
from assistant.tools import entities, normative, scenario, schedule


def _n(result: Any, key: str) -> int:
    value = result.get(key) if isinstance(result, dict) else None
    return len(value) if isinstance(value, list) else int(value or 0)


def _spec(name, description, args_model, owners, effect, fn, label, *, requires_proposal: bool = True) -> ToolSpec:
    return ToolSpec(
        name=name,
        description=description,
        args_model=args_model,
        owners=frozenset(owners),
        effect=effect,
        fn=fn,
        label=label,
        requires_proposal=requires_proposal,
    )


def _teacher_label(args, result) -> str:
    if isinstance(result, dict) and result.get("ambiguous"):
        return f"Encontró {_n(result, 'candidates')} docentes posibles"
    return f"Consultó carga de {getattr(args, 'alias', 'docente')}"


_SPECS: list[ToolSpec] = [
    _spec(
        "get_schedule_summary",
        "Resumen de cobertura de la propuesta: componentes programados/requeridos, secciones pendientes y política de ventanas.",
        schedule.EmptyArgs, {"diagnosis"}, "read", schedule.get_schedule_summary,
        lambda a, r: f"Revisó cobertura: {r.get('scheduledSessions', 0)}/{r.get('requiredSessions', 0)} componentes",
    ),
    _spec(
        "list_pending",
        "Lista secciones con componentes pendientes, opcionalmente de un curso (course_id).",
        schedule.ListPendingArgs, {"diagnosis"}, "read", schedule.list_pending,
        lambda a, r: f"Listó {r.get('total', 0)} sección(es) pendientes",
    ),
    _spec(
        "explain_pending",
        "Explica por qué una sección (section_id, o un código de curso) sigue pendiente: docentes habilitados, holgura, ventanas, modalidad y aulas.",
        schedule.ExplainPendingArgs, {"diagnosis"}, "read", schedule.explain_pending,
        lambda a, r: f"Explicó la sección {r.get('sectionId')}" if r.get("found") else f"No encontró la sección {a.section_id}",
    ),
    _spec(
        "get_bottlenecks",
        "Cuellos de botella deterministas y acciones disponibles del catálogo.",
        schedule.EmptyArgs, {"diagnosis"}, "read", schedule.get_bottlenecks,
        lambda a, r: f"Detectó {_n(r, 'bottlenecks')} cuello(s) de botella",
    ),
    _spec(
        "list_review_observations",
        "Lista observaciones vigentes de Revisión Docente (alias DOCENTE_NNN, texto y bloques asignados) más cantidad de docentes conformes.",
        schedule.EmptyArgs, {"diagnosis", "scenario"}, "read", schedule.list_review_observations,
        lambda a, r: (
            f"Leyó {r.get('observationCount', 0)} observación(es) de revisión docente (ronda {r.get('round')})"
            if r.get("hasReview")
            else "No hay observaciones pendientes en revisión docente"
        ),
    ),
    _spec(
        "search_entities",
        "Busca docentes (alias DOCENTE_NNN o DOCENTE_AMBIGUO_n), cursos, secciones o ambientes. Tolera títulos, tildes y erratas.",
        entities.SearchEntitiesArgs, {"entity"}, "read", entities.search_entities,
        lambda a, r: (
            f"Encontró {_n(r, 'candidates')} docentes posibles" if r.get("ambiguous")
            else f"Buscó {a.kind}: {r.get('total', 0)} resultado(s)"
        ),
    ),
    _spec(
        "get_teacher",
        "Carga, holgura, cursos y disponibilidad de un docente por alias DOCENTE_NNN.",
        entities.GetTeacherArgs, {"entity"}, "read", entities.get_teacher, _teacher_label,
    ),
    _spec(
        "get_course",
        "Detalle de un curso por courseId: secciones, pendientes, docentes habilitados y holgura.",
        entities.GetCourseArgs, {"entity"}, "read", entities.get_course,
        lambda a, r: f"Inspeccionó {r.get('name', a.course_id)}" if r.get("found") else f"No encontró el curso {a.course_id}",
    ),
    _spec(
        "find_eligible_teachers",
        "Docentes asignados, habilitados y de referencia para course_id. Usa exclude_assigned=true para buscar otros docentes; la carga del catálogo no está verificada.",
        entities.FindEligibleTeachersArgs, {"entity"}, "read", entities.find_eligible_teachers,
        lambda a, r: f"Encontró {r.get('total', 0)} docente(s) habilitados para {a.course_id}",
    ),
    _spec(
        "get_room_usage",
        "Ocupación semanal de un ambiente por roomId.",
        entities.GetRoomUsageArgs, {"entity"}, "read", entities.get_room_usage,
        lambda a, r: f"Revisó ocupación de {r.get('name', a.room_id)}" if r.get("found") else f"No encontró el ambiente {a.room_id}",
    ),
    _spec(
        "list_operators",
        "Operadores de cambio soportados (8 tipos de patch) y la forma de sus argumentos.",
        scenario.ListOperatorsArgs, {"scenario"}, "read", scenario.list_operators,
        lambda a, r: "Revisó operadores disponibles",
        requires_proposal=False,
    ),
    _spec(
        "suggest_options",
        "Genera hasta 3 opciones verificadas con CP-SAT desde el catálogo determinista, respetando restricciones (avoid_saturday, avoid_afternoon, avoid_load_increase, avoid_split, preserve_existing).",
        scenario.SuggestOptionsArgs, {"scenario"}, "simulate", scenario.suggest_options,
        lambda a, r: f"Probó escenarios en CP-SAT: {_n(r, 'options')} opción(es) verificada(s)",
    ),
    _spec(
        "suggest_teacher_enablement",
        "Habilita otro docente del borrador para un curso (course_id opcional: si hay un solo curso pendiente se usa ese). "
        "Elige candidatos con carga libre, los verifica con CP-SAT y devuelve solo opciones que mejoran la cobertura.",
        scenario.SuggestTeacherEnablementArgs, {"scenario"}, "simulate", scenario.suggest_teacher_enablement,
        lambda a, r: (
            f"Probó habilitar {len(r.get('evaluatedTeachers', []))} docente(s) en {r.get('courseId')}: {_n(r, 'options')} opción(es) mejoran la cobertura"
            if r.get("courseId") else "Necesita el curso para habilitar otro docente"
        ),
    ),
    _spec(
        "simulate",
        "Simula en CP-SAT un conjunto de patches (aliases de docentes, restricciones horarias y preservación) y devuelve una opción verificada.",
        scenario.SimulateArgs, {"scenario"}, "simulate", scenario.simulate,
        lambda a, r: (
            f"Simuló «{r.get('label') or 'escenario'}»: {r['impact']['currentCompleteSections']} → "
            f"{r['impact']['projectedCompleteSections']}/{r['impact']['totalSections']} secciones"
        ),
    ),
    _spec(
        "simulate_review_resolution",
        "Simula una resolución de la ronda de revisión docente en CP-SAT, con mínima perturbación y preservando conformidades. "
        "Recibe los patches derivados de list_review_observations; sin patches solo aplica indisponibilidades verificables de día completo.",
        scenario.SimulateReviewResolutionArgs, {"scenario"}, "simulate", scenario.simulate_review_resolution,
        lambda a, r: (
            "Simuló la resolución con las conformidades preservadas" if r.get("optionId")
            else "Revisó si se pueden simular las observaciones"
        ),
    ),
    _spec(
        "clarify_teacher_load_amount",
        "Pide el aumento o tope semanal cuando falta un importe explícito. No simula opciones.",
        scenario.TeacherLoadAmountArgs, {"scenario"}, "read", scenario.clarify_teacher_load_amount,
        lambda a, r: "Pidió confirmar el importe de la carga docente",
        requires_proposal=False,
    ),
    _spec(
        "compare",
        "Compara opciones ya simuladas del turno por optionId.",
        scenario.CompareArgs, {"scenario"}, "read", scenario.compare,
        lambda a, r: f"Comparó {_n(r, 'options')} opción(es)",
        requires_proposal=False,
    ),
    _spec(
        "query_regulations",
        "Consulta la normativa (RAG con citas permitidas). teacher_type: ordinario|contratado|unknown|auto.",
        normative.QueryRegulationsArgs, {"normative"}, "read", normative.query_regulations,
        lambda a, r: f"Consultó normativa ({_n(r, 'citations')} cita(s))" if r.get("citations") else "Consultó normativa (sin citas suficientes)",
        requires_proposal=False,
    ),
    _spec(
        "get_load_cap",
        "Tope de carga lectiva según régimen docente, con citas.",
        normative.GetLoadCapArgs, {"normative"}, "read", normative.get_load_cap,
        lambda a, r: f"Consultó tope de carga ({a.teacher_type}): {_n(r, 'citations')} cita(s)",
        requires_proposal=False,
    ),
    _spec(
        "audit_proposal_normative",
        "Auditoría normativa y de política previa a aprobación sobre la propuesta activa: cobertura, cargas >12h/>20h, sábado/tarde VII–X, tesis, revisión docente y citas RR 001380-2026-R.",
        normative.AuditProposalArgs, {"normative", "diagnosis"}, "read", normative.audit_proposal_normative,
        lambda a, r: (
            f"Auditó normativa: {r.get('blockingCount', 0)} bloqueo(s), "
            f"{r.get('authorizationCount', 0)} autorización(es), {r.get('compliantCount', 0)} conforme(s)"
        ),
    ),
]

REGISTRY: dict[str, ToolSpec] = {spec.name: spec for spec in _SPECS}


def tools_for(agent: AgentName) -> list[ToolSpec]:
    return [spec for spec in _SPECS if agent in spec.owners]


def _jsonable(value: Any) -> Any:
    if isinstance(value, BaseModel):
        return value.model_dump(mode="json")
    if isinstance(value, dict):
        return {k: _jsonable(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_jsonable(v) for v in value]
    return value


def _safe_args(privacy, args: BaseModel) -> dict:
    dumped = privacy.sanitize(args.model_dump(mode="json"))
    deep = getattr(privacy, "pseudonymize_value", None)
    return deep(dumped) if deep else dumped


def invoke(ctx: TurnContext, agent: AgentName | Literal["deterministic", "guard"], name: str, raw_args: dict) -> str:
    spec = REGISTRY.get(name)
    if spec is None:
        raise ToolRejected("unknown_tool", name)
    if agent not in {"deterministic", "guard"} and agent not in spec.owners:
        raise ToolRejected("not_allowed", f"{agent} cannot call {name}")
    try:
        args = spec.args_model.model_validate(raw_args or {})
    except ValidationError as exc:
        raise ToolRejected("invalid_args", exc.errors(include_url=False, include_input=False).__repr__()[:500]) from exc
    budget = ctx.budget
    if budget.tool_calls >= budget.max_tool_calls or budget.expired():
        raise ToolRejected("budget", "Límite de herramientas o tiempo del turno alcanzado.")
    if spec.requires_proposal and ctx.proposal is None:
        raise ToolRejected("no_proposal", "No hay propuesta activa.")
    budget.tool_calls += 1

    result = _jsonable(spec.fn(ctx, args))
    if not isinstance(result, dict):
        result = {"items": result}
    privacy = ctx.privacy
    safe = privacy.sanitize(result)
    if spec.effect == "read":
        fact_id = f"F{len(ctx.ledger.facts) + 1}"
        safe = {"factId": fact_id, **safe}
        ctx.ledger.facts[fact_id] = safe
    label = privacy.pseudonymize_text(spec.label(args, result))[:200] or spec.name
    ctx.ledger.records.append(ToolRecord(
        callId=f"T{len(ctx.ledger.records) + 1}",
        agent=agent,
        tool=name,
        args=_safe_args(privacy, args),
        result=safe,
        label=label,
    ))
    return json.dumps(safe, ensure_ascii=False, separators=(",", ":"))
