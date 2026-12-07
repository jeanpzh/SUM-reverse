"""Deterministic, grounded follow-up selection and zero-LLM fast-path dispatch."""
from __future__ import annotations

import json
import re
from pydantic import ValidationError

from assistant.contracts import (
    ActionChip, AuditAction, AuthorizationRuleAction, ConversationContext, DiagnoseAndSimulateAction,
    FindEligibleTeachersAction, FollowUp, FollowUpAction, ReadReviewAction, ResolveReviewAction, LoadCapAction, RoutePlan, ScenarioOption, SimulateAction,
    SimulateTeacherLoadAction, ToolRejected, TurnContext,
)
from assistant.privacy import fold
from assistant.review import review_answer, review_resolution_answer
from assistant.staffing import staffing_answer
from normative_answer import _sentences

MAX_FOLLOWUPS = 2

_AUTHORIZATION_RE = re.compile(r'\b(?:autoriz\w*|solicit\w*|declaracion jurada)\b')
_LOAD_EXCEPTION_RE = re.compile(r'\b(?:carga (?:lectiva|docente)|maxim[oa]|tope|exced\w*)\b')


def _resolve_entity_label(ctx: TurnContext, kind: str, entity_id: str) -> str:
    proposal = ctx.proposal
    if proposal is None:
        return entity_id
    if kind == "teacher":
        for teacher in getattr(proposal, "teachers", ()) or ():
            if teacher.id == entity_id:
                return teacher.name or entity_id
        for ref in getattr(proposal, "referenceTeachers", ()) or ():
            if ref.id == entity_id:
                return ref.name or entity_id
        alias = ctx.privacy.alias_for(entity_id)
        if alias:
            return alias
    elif kind == "course":
        for course in getattr(proposal, "courses", ()) or ():
            if course.courseId == entity_id:
                return course.name or entity_id
    elif kind == "section":
        for section in getattr(proposal, "sections", ()) or ():
            if section.id == entity_id:
                return section.courseId
    return entity_id


def _queried_teacher_type(ctx: TurnContext) -> str:
    for record in reversed(ctx.ledger.records):
        if record.tool in {"get_load_cap", "search_normative", "query_regulations"}:
            ttype = record.args.get("teacher_type")
            if ttype in {"ordinario", "contratado"}:
                return ttype
    low = ctx.question.lower()
    if "contratad" in low:
        return "contratado"
    if "ordinari" in low:
        return "ordinario"
    return ctx.normativeScope.teacherType


def _has_pending(ctx: TurnContext) -> bool:
    return bool(ctx.proposal and getattr(ctx.proposal, "pending", None))


def _dedupe(items: list[FollowUp]) -> list[FollowUp]:
    seen: set[str] = set()
    out: list[FollowUp] = []
    for item in items:
        text = item.strip() if isinstance(item, str) else item.label
        if not text or text in seen:
            continue
        seen.add(text)
        out.append(text if isinstance(item, str) else item)
        if len(out) >= MAX_FOLLOWUPS:
            break
    return out


def select_followups(
    ctx: TurnContext,
    plan: RoutePlan | None,
    options: list[ScenarioOption],
    context: ConversationContext,
    preset: list[FollowUp] | None = None,
) -> list[FollowUp]:
    """Pick up to 2 guaranteed-runnable follow-ups strictly from verified turn results."""
    if ctx.ledger.clarification is not None:
        return []

    if options:
        return []

    if any(record.tool == 'find_eligible_teachers' and record.args.get('exclude_assigned')
           for record in ctx.ledger.records):
        return []

    if preset and not ctx.ledger.records and plan is None:
        return _dedupe(preset)

    if plan is not None:
        if plan.kind == "out_of_scope":
            return []
        if plan.kind == "unsupported":
            if _has_pending(ctx):
                return [ActionChip(label="Simular alternativas disponibles", action=SimulateAction())]
            return []

    tools_used = {record.tool for record in ctx.ledger.records}
    if ('suggest_options' in tools_used or 'simulate_review_resolution' in tools_used
            or 'list_review_observations' in tools_used or ctx.cache.get('teacher_load_amount_needed')):
        return []

    simulate = ActionChip(label="Simular alternativas", action=SimulateAction())
    no_saturday = ActionChip(label="Completar sin sábados", action=SimulateAction(constraints=["avoid_saturday"]))
    load_cap = ActionChip(label="¿Cuál es la carga máxima docente?", action=LoadCapAction(teacherType=ctx.normativeScope.teacherType))
    ordinary_cap = ActionChip(label="¿Carga máxima para un docente ordinario?", action=LoadCapAction(teacherType="ordinario"))
    contracted_cap = ActionChip(label="¿Y para un docente contratado?", action=LoadCapAction(teacherType="contratado"))
    authorization = ActionChip(label="¿Cuándo requiere autorización ampliar la carga?", action=AuthorizationRuleAction())
    suggestions: list[FollowUp] = []

    if ctx.ledger.audit is not None or "audit_proposal_normative" in tools_used:
        audit = ctx.ledger.audit
        if audit is not None and audit.overallStatus == "blocking" and _has_pending(ctx):
            suggestions.append(simulate)
            suggestions.append(no_saturday)
            return _dedupe(suggestions)
        if audit is not None and any(c.category == "teacher_load" and c.status != "compliant" for c in audit.checks):
            suggestions.append(authorization)
            suggestions.append(contracted_cap)
            return _dedupe(suggestions)
        suggestions.append(load_cap)
        suggestions.append(contracted_cap)
        return _dedupe(suggestions)

    if ctx.ledger.focusedEntities and not ctx.ledger.citations:
        first = ctx.ledger.focusedEntities[0]
        label = _resolve_entity_label(ctx, first.kind, first.id)
        if first.kind == "teacher":
            if ctx.proposal is not None:
                suggestions.append(_teacher_load_chip(ctx, context, first.id, label))
            suggestions.append(load_cap)
            return _dedupe(suggestions)
        if first.kind in {"course", "section"}:
            if _has_pending(ctx):
                suggestions.append(simulate)
            course_id = first.id if first.kind == "course" else next(
                (section.courseId for section in ctx.proposal.sections if section.id == first.id), None,
            )
            if course_id and "find_eligible_teachers" not in tools_used:
                suggestions.append(ActionChip(
                    label=f"¿Quién más puede dictar {label}?",
                    action=FindEligibleTeachersAction(courseId=course_id),
                ))
            elif _has_pending(ctx):
                suggestions.append(no_saturday)
            return _dedupe(suggestions)

    if ctx.ledger.citations or ctx.ledger.normativeStatus is not None or tools_used & {"get_load_cap", "search_normative", "query_regulations"}:
        queried = _queried_teacher_type(ctx)
        if queried == "ordinario":
            suggestions.append(contracted_cap)
        elif queried == "contratado":
            suggestions.append(ActionChip(label="¿Y para un docente ordinario?", action=ordinary_cap.action))
        else:
            suggestions.append(ordinary_cap)
        if "autoriz" not in ctx.question.lower():
            suggestions.append(authorization)
        return _dedupe(suggestions)

    if tools_used & {"get_schedule_summary", "get_bottlenecks", "list_pending", "explain_pending"}:
        if _has_pending(ctx):
            suggestions.append(simulate)
            suggestions.append(no_saturday)
        else:
            suggestions.append(ordinary_cap)
        return _dedupe(suggestions)

    if _has_pending(ctx):
        return [simulate]
    return []


def _normative_gap(ctx: TurnContext, subject: str) -> str:
    gap = f'Falta evidencia normativa para {subject} en el régimen, la facultad y el periodo consultados.'
    ctx.ledger.gaps.append(gap)
    return gap


def _load_cap_answer(ctx: TurnContext, result: dict) -> str:
    cap = result.get('loadCap')
    citation = ctx.ledger.citations.get(cap['citationId']) if cap else None
    if citation is None:
        return _normative_gap(ctx, 'determinar el tope de carga lectiva')
    return f'«{cap["statement"]}» ({citation.article})'


def _authorization_answer(ctx: TurnContext, result: dict) -> str:
    if result['status'] != 'conflict' and result['teacherType'] != 'unknown':
        for ref in result['citations']:
            citation = ctx.ledger.citations.get(ref['id'])
            if citation is None:
                continue
            for sentence in _sentences(citation.excerpt):
                folded = fold(sentence)
                if _AUTHORIZATION_RE.search(folded) and _LOAD_EXCEPTION_RE.search(folded):
                    return f'«{sentence}» ({citation.article})'
    return _normative_gap(ctx, 'determinar cuándo se requiere autorización para ampliar la carga')


def _matching_load_adjustment(ctx: TurnContext, context: ConversationContext, teacher_id: str):
    for constraint in reversed(context.activeConstraints):
        if constraint.kind not in {"delta_teacher_minutes", "target_teacher_minutes"} or constraint.value is None:
            continue
        subjects = (ctx.privacy.match_teachers(constraint.subject) if constraint.subject else
                    [entity.id for entity in context.focusedEntities if entity.kind == "teacher"])
        if subjects == [teacher_id]:
            return constraint
    return None


def _teacher_load_chip(ctx: TurnContext, context: ConversationContext, teacher_id: str, label: str) -> FollowUp:
    label = f"Simular subir carga de {label}"
    adjustment = _matching_load_adjustment(ctx, context, teacher_id)
    alias = ctx.privacy.alias_for(teacher_id)
    if alias and adjustment:
        amount = "deltaMinutes" if adjustment.kind == "delta_teacher_minutes" else "targetMinutes"
        try:
            action = SimulateTeacherLoadAction(teacherId=alias, **{amount: adjustment.value})
            return ActionChip(label=label, action=action)
        except ValidationError:
            pass
    return label


def _available_tools(registry):
    return {spec.name for agent in ("diagnosis", "entity", "scenario", "normative") for spec in registry.tools_for(agent)}


def _simulate(ctx, registry, action: SimulateAction | DiagnoseAndSimulateAction):
    if ctx.proposal is None:
        return "Abre una propuesta de horario para simular alternativas."
    if action.kind == "diagnose_and_simulate" and {"get_schedule_summary", "get_bottlenecks"} <= _available_tools(registry):
        registry.invoke(ctx, "deterministic", "get_schedule_summary", {})
        registry.invoke(ctx, "deterministic", "get_bottlenecks", {})
    existing = [c.model_dump(mode="json") for c in ctx.incomingContext.activeConstraints] if ctx.incomingContext else []
    seen = {constraint["kind"] for constraint in existing}
    if action.kind == "simulate":
        for kind in action.constraints:
            if kind not in seen:
                existing.append({"kind": kind})
                seen.add(kind)
    ctx.cache["constraints"] = existing
    registry.invoke(ctx, "deterministic", "suggest_options", {"constraints": existing})
    return None


def _load_cap(ctx, registry, action: LoadCapAction):
    result = registry.invoke(ctx, "deterministic", "get_load_cap", {"teacher_type": action.teacherType})
    return _load_cap_answer(ctx, json.loads(result))


def _audit(ctx, registry, _action: AuditAction):
    if ctx.proposal is None:
        return "Abre una propuesta para auditarla contra la normativa."
    registry.invoke(ctx, "deterministic", "audit_proposal_normative", {})
    return None


def _authorization_rule(ctx, registry, _action: AuthorizationRuleAction):
    result = registry.invoke(ctx, "deterministic", "query_regulations", {
        "question": "autorización superar carga lectiva máxima declaración jurada departamento",
        "teacher_type": ctx.normativeScope.teacherType,
    })
    return _authorization_answer(ctx, json.loads(result))


def _simulate_teacher_patch(ctx, registry, alias, field, value):
    registry.invoke(ctx, "deterministic", "simulate", {
        "patches": [{"kind": "increase_teacher_load", "teacher": alias, field: value}],
    })


def _simulate_teacher_load(ctx, registry, action: SimulateTeacherLoadAction):
    matched = ctx.privacy.match_teachers(action.teacherId)
    if ctx.proposal is None or matched != [action.teacherId] or not (alias := ctx.privacy.alias_for(matched[0])):
        gap = "El docente indicado no está en la propuesta actual."
        ctx.ledger.gaps.append(gap)
        return gap
    if action.deltaMinutes is not None:
        _simulate_teacher_patch(ctx, registry, alias, "delta_minutes", action.deltaMinutes)
    else:
        _simulate_teacher_patch(ctx, registry, alias, "target_minutes", action.targetMinutes)
    return None


def _read_review(ctx, registry, _action: ReadReviewAction):
    if ctx.proposal is None:
        return "Abre una propuesta para consultar su revisión docente."
    return review_answer(json.loads(registry.invoke(ctx, "deterministic", "list_review_observations", {})))


def _resolve_review(ctx, registry, _action: ResolveReviewAction):
    if ctx.proposal is None:
        return "Abre una propuesta para consultar su revisión docente."
    result = registry.invoke(ctx, "deterministic", "simulate_review_resolution", {})
    parsed = json.loads(result)
    return None if 'optionId' in parsed else review_resolution_answer(ctx, parsed)


def _find_eligible_teachers(ctx, registry, action: FindEligibleTeachersAction):
    if ctx.proposal is None:
        return "Abre una propuesta para consultar qué docentes están habilitados por curso."
    result = registry.invoke(ctx, "deterministic", "find_eligible_teachers", {
        "course_id": action.courseId, "exclude_assigned": True,
    })
    return staffing_answer(json.loads(result), exclude_assigned=True)


ACTION_HANDLERS = {
    "simulate": _simulate,
    "diagnose_and_simulate": _simulate,
    "load_cap": _load_cap,
    "audit": _audit,
    "authorization_rule": _authorization_rule,
    "simulate_teacher_load": _simulate_teacher_load,
    "read_review": _read_review,
    "resolve_review": _resolve_review,
    "find_eligible_teachers": _find_eligible_teachers,
}


def run_follow_up_action(ctx: TurnContext, registry, action: FollowUpAction) -> str | None:
    try:
        return ACTION_HANDLERS[action.kind](ctx, registry, action)
    except ToolRejected as exc:
        if exc.reason == "budget":
            raise TimeoutError("turn deadline") from exc
        gap = "No se pudo verificar la acción solicitada para la propuesta actual."
        ctx.ledger.gaps.append(gap)
        return gap

