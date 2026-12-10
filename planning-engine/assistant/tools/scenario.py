"""Scenario tools: the only producer of options. Every option is a real CP-SAT dry run.

Patches arrive alias-based (PatchSpec); aliases are resolved to real ids before building
AcademicAdvisorPatch objects. Ledger options keep REAL ids (NestJS applies them); tool
results/details use aliases and are rehydrated at egress.
"""
from __future__ import annotations

from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
import hashlib
import json
import re
import threading
from typing import TYPE_CHECKING, Annotated, Literal

from pydantic import Field, model_validator

from advisor_agent import run_cpsat_dry_run
from assistant.contracts import Constraint, ScenarioOption, Strict, ToolRejected
from assistant.privacy import fold
from assistant.review import full_day_review_patch, review_simulation_matches
from assistant.tools import (
    DRY_RUN_PREFIX,
    OPTION_PREFIX,
    SIMULATOR_MAX_WEEKLY_MINUTES,
    alias,
    analysis,
    assigned_minutes,
    course_names,
    hours_label,
    proposal_of,
    section_reqs,
    teacher_alias_names,
)
from models import (
    AcademicAdvisorPatch,
    AdvisorRecommendation,
    AdvisorVerifiedImpact,
    ChangeDeliveryModePatch,
    CourseWindowConstraint,
    EnablePlanningWindowPatch,
    EnableTeacherCoursePatch,
    IncorporateReferenceResourcePatch,
    IncreaseTeacherLoadPatch,
    PreserveExistingAssignmentsPatch,
    RestrictCourseWindowPatch,
    RestrictTeacherAvailabilityPatch,
    TeacherLoadAdjustment,
    TimeInterval,
)
from solver import is_eligible_for_course

if TYPE_CHECKING:
    from assistant.contracts import TurnContext

MAX_SUGGESTED_OPTIONS = 3
_GLOBAL_DRY_RUN_CACHE_MAX = 256
_GLOBAL_DRY_RUN_CACHE: OrderedDict[tuple[str, str], AdvisorVerifiedImpact] = OrderedDict()
_GLOBAL_DRY_RUN_LOCK = threading.Lock()


def clear_dry_run_cache() -> None:
    with _GLOBAL_DRY_RUN_LOCK:
        _GLOBAL_DRY_RUN_CACHE.clear()


def _proposal_fingerprint(ctx: "TurnContext") -> str:
    fp = ctx.cache.get("proposal_fp")
    if fp is not None:
        return fp
    req = proposal_of(ctx)
    payload = json.dumps(
        {
            "id": req.proposalId,
            "v": req.editVersion,
            "policy": req.planningPolicy.model_dump(mode="json") if req.planningPolicy else None,
            "assigned": sorted(
                (a.id, a.teacherId, a.roomId, a.interval.day, a.interval.startMinute, a.interval.endMinute)
                for a in req.assignments
            ),
            "pending": sorted(p.sessionId for p in req.pending),
            "teachers": [
                (
                    t.id,
                    t.maxWeeklyMinutes,
                    [(w.day, w.startMinute, w.endMinute) for w in t.availability],
                )
                for t in req.teachers
            ],
            "courses": [
                (
                    c.courseId,
                    c.deliveryMode,
                    c.windowConstraint.model_dump(mode="json") if c.windowConstraint else None,
                )
                for c in req.courses
            ],
            "rooms": len(req.rooms),
            "review": (
                (req.reviewContext.round, sorted(req.reviewContext.conformingTeacherIds))
                if getattr(req, "reviewContext", None)
                else None
            ),
        },
        sort_keys=True,
    )
    fp = hashlib.blake2b(payload.encode("utf-8"), digest_size=16).hexdigest()
    ctx.cache["proposal_fp"] = fp
    return fp


class IncreaseTeacherLoadSpec(Strict):
    kind: Literal["increase_teacher_load"]
    teacher: str = Field(min_length=1, max_length=40)
    target_minutes: int | None = Field(default=None, ge=60, le=SIMULATOR_MAX_WEEKLY_MINUTES)
    delta_minutes: int | None = Field(default=None, ge=30, le=SIMULATOR_MAX_WEEKLY_MINUTES)

    @model_validator(mode="after")
    def exactly_one_amount(self):
        if (self.target_minutes is None) == (self.delta_minutes is None):
            raise ValueError("Provide exactly one of target_minutes or delta_minutes")
        return self


class EnablePlanningWindowSpec(Strict):
    kind: Literal["enable_planning_window"]
    afternoon: bool = False
    saturday: bool = False

    @model_validator(mode="after")
    def at_least_one(self):
        if not (self.afternoon or self.saturday):
            raise ValueError("Enable afternoon and/or saturday")
        return self


class ChangeDeliveryModeSpec(Strict):
    kind: Literal["change_delivery_mode"]
    course_ids: list[str] = Field(min_length=1, max_length=12)


class IncorporateReferenceResourceSpec(Strict):
    kind: Literal["incorporate_reference_resource"]
    teachers: list[str] = Field(default_factory=list, max_length=8)
    room_ids: list[str] = Field(default_factory=list, max_length=6)

    @model_validator(mode="after")
    def not_empty(self):
        if not self.teachers and not self.room_ids:
            raise ValueError("Provide teachers and/or room_ids")
        return self


class EnableTeacherCourseSpec(Strict):
    kind: Literal["enable_teacher_course"]
    teacher: str = Field(min_length=1, max_length=40)
    course_id: str = Field(min_length=1, max_length=64)


class BlockedSlotSpec(Strict):
    day: int = Field(ge=1, le=7)
    start_minute: int = Field(ge=0, le=1439)
    end_minute: int = Field(ge=1, le=1440)

    @model_validator(mode="after")
    def valid_range(self):
        if self.start_minute >= self.end_minute:
            raise ValueError("start_minute must be less than end_minute")
        return self


class RestrictTeacherAvailabilitySpec(Strict):
    kind: Literal["restrict_teacher_availability"]
    teacher: str = Field(min_length=1, max_length=40)
    blocked_intervals: list[BlockedSlotSpec] = Field(min_length=1, max_length=16)


class RestrictCourseWindowSpec(Strict):
    kind: Literal["restrict_course_window"]
    course_ids: list[str] = Field(min_length=1, max_length=12)
    allowed_days: list[int] | None = Field(default=None, min_length=1, max_length=7)
    min_start_minute: int | None = Field(default=None, ge=0, le=1439)
    max_end_minute: int | None = Field(default=None, ge=1, le=1440)

    @model_validator(mode="after")
    def valid_window(self):
        CourseWindowConstraint(
            allowedDays=self.allowed_days,
            minStartMinute=self.min_start_minute,
            maxEndMinute=self.max_end_minute,
        )
        return self


class PreserveExistingAssignmentsSpec(Strict):
    kind: Literal["preserve_existing_assignments"]
    preserve_manual_only: bool = False


PatchSpec = Annotated[
    IncreaseTeacherLoadSpec
    | EnablePlanningWindowSpec
    | ChangeDeliveryModeSpec
    | IncorporateReferenceResourceSpec
    | EnableTeacherCourseSpec
    | RestrictTeacherAvailabilitySpec
    | RestrictCourseWindowSpec
    | PreserveExistingAssignmentsSpec,
    Field(discriminator="kind"),
]


class ListOperatorsArgs(Strict):
    pass


class SuggestTeacherEnablementArgs(Strict):
    course_id: str | None = Field(default=None, min_length=1, max_length=64)


class SuggestOptionsArgs(Strict):
    constraints: list[Constraint] = Field(default_factory=list, max_length=8)


class SimulateArgs(Strict):
    patches: list[PatchSpec] = Field(min_length=1, max_length=18)


class SimulateReviewResolutionArgs(Strict):
    patches: list[PatchSpec] = Field(default_factory=list, max_length=17)


class TeacherLoadAmountArgs(Strict):
    pass


TEACHER_LOAD_AMOUNT_QUESTION = "¿Cuántas horas quieres agregar a la carga semanal o cuál debe ser el nuevo tope?"


def clarify_teacher_load_amount(ctx: "TurnContext", args: TeacherLoadAmountArgs) -> dict:
    ctx.cache['teacher_load_amount_needed'] = True
    return {'question': TEACHER_LOAD_AMOUNT_QUESTION}


_WORD_AMOUNTS = {
    **{word: value for value, word in enumerate(
        ('una', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez',
         'once', 'doce', 'trece', 'catorce', 'quince', 'dieciseis', 'diecisiete', 'dieciocho', 'diecinueve', 'veinte'),
        start=1,
    )},
    'un': 1, 'uno': 1, 'media': Decimal('0.5'), 'medio': Decimal('0.5'),
}
_LOAD_AMOUNT = re.compile(rf"(?<![\w-])(\d+(?:[.,]\d+)?|{'|'.join(_WORD_AMOUNTS)})\s*(h(?:oras?)?|min(?:utos?)?)(?!\w)")


def validate_requested_load_amount(ctx: "TurnContext", args: SimulateArgs) -> None:
    load_patches = [patch for patch in args.patches if patch.kind == 'increase_teacher_load']
    if not load_patches:
        return
    amounts: set[Decimal] = set()
    for amount, unit in _LOAD_AMOUNT.findall(fold(ctx.question)):
        value = _WORD_AMOUNTS.get(amount)
        if value is None:
            value = Decimal(amount.replace(',', '.'))
        amounts.add(value * (60 if unit.startswith('h') else 1))
    teachers = {t.id: t.maxWeeklyMinutes for t in getattr(ctx.proposal, 'teachers', ()) or ()}
    for patch in load_patches:
        teacher_id = ctx.privacy.resolve_alias(patch.teacher)
        allowed = set(amounts)
        if ctx.incomingContext and teacher_id:
            for constraint in ctx.incomingContext.activeConstraints:
                if (constraint.kind in {'delta_teacher_minutes', 'target_teacher_minutes'}
                        and constraint.value is not None
                        and constraint.subject
                        and ctx.privacy.match_teachers(constraint.subject) == [teacher_id]):
                    allowed.add(Decimal(constraint.value))
        if patch.delta_minutes is not None:
            ok = Decimal(patch.delta_minutes) in allowed
        else:
            current = teachers.get(teacher_id) if teacher_id else None
            ok = (
                Decimal(patch.target_minutes) in allowed
                or (current is not None and Decimal(patch.target_minutes - current) in allowed)
            )
        if not ok:
            ctx.cache['teacher_load_amount_needed'] = True
            raise ToolRejected('unverified_load_amount', TEACHER_LOAD_AMOUNT_QUESTION)
    ctx.cache.pop('teacher_load_amount_needed', None)


class CompareArgs(Strict):
    option_ids: list[str] = Field(min_length=1, max_length=4)


_DAY_SHORT = {1: "Lun", 2: "Mar", 3: "Mié", 4: "Jue", 5: "Vie", 6: "Sáb", 7: "Dom"}


def _fmt_minute(m: int) -> str:
    return f"{m // 60:02d}:{m % 60:02d}"


def _fmt_intervals(intervals: list[TimeInterval]) -> str:
    items = [
        f"{_DAY_SHORT.get(w.day, f'D{w.day}')} {_fmt_minute(w.startMinute)}–{_fmt_minute(w.endMinute)}"
        for w in intervals[:4]
    ]
    extra = f" (+{len(intervals) - 4})" if len(intervals) > 4 else ""
    return ", ".join(items) + extra


def _fmt_course_window(patch: RestrictCourseWindowPatch) -> str:
    parts: list[str] = []
    if patch.allowedDays is not None:
        days = sorted(patch.allowedDays)
        if days == [1, 2, 3, 4, 5]:
            parts.append("Lun–Vie")
        elif days == [1, 2, 3, 4, 5, 6]:
            parts.append("Lun–Sáb")
        else:
            parts.append("/".join(_DAY_SHORT.get(d, f"D{d}") for d in days))
    if patch.minStartMinute is not None and patch.maxEndMinute is not None:
        parts.append(f"{_fmt_minute(patch.minStartMinute)}–{_fmt_minute(patch.maxEndMinute)}")
    elif patch.minStartMinute is not None:
        parts.append(f"desde {_fmt_minute(patch.minStartMinute)}")
    elif patch.maxEndMinute is not None:
        parts.append(f"hasta {_fmt_minute(patch.maxEndMinute)}")
    return " ".join(parts) or "franja restringida"


def patch_details(patches: list[AcademicAdvisorPatch], teacher_names: dict[str, str], names: dict[str, str]) -> list[str]:
    lines: list[str] = []
    for p in patches:
        if p.kind == "enable_planning_window":
            parts = []
            if p.allowAfternoon:
                parts.append("turno tarde (14:00–22:00)")
            if p.allowSaturday:
                parts.append("sábado mañana (08:00–13:00)")
            if parts:
                lines.append("Habilitar " + " y ".join(parts))
        elif p.kind == "change_delivery_mode":
            sample = ", ".join(names.get(cid, cid) for cid in p.courseIds[:3])
            extra = f" (+{len(p.courseIds) - 3})" if len(p.courseIds) > 3 else ""
            lines.append(f"Dividir {len(p.courseIds)} curso(s) continuos: {sample}{extra}")
        elif p.kind == "incorporate_reference_resource":
            parts = []
            if p.teacherIds:
                who = ", ".join(teacher_names.get(t, "DOCENTE_DESCONOCIDO") for t in p.teacherIds[:3])
                parts.append(f"{len(p.teacherIds)} docente(s) ({who})")
            if p.roomIds:
                parts.append(f"{len(p.roomIds)} ambiente(s)")
            lines.append("Incorporar del catálogo: " + " y ".join(parts))
        elif p.kind == "increase_teacher_load":
            sample = ", ".join(
                f"{teacher_names.get(adj.teacherId, 'DOCENTE_DESCONOCIDO')} ({hours_label(adj.previousMaxWeeklyMinutes)} → {hours_label(adj.nextMaxWeeklyMinutes)})"
                for adj in p.adjustments[:3]
            )
            extra = f" (+{len(p.adjustments) - 3})" if len(p.adjustments) > 3 else ""
            lines.append(f"Ampliar tope a {len(p.adjustments)} docente(s): {sample}{extra} · Requiere autorización externa")
        elif p.kind == "enable_teacher_course":
            who = teacher_names.get(p.teacherId, "DOCENTE_DESCONOCIDO")
            what = ", ".join(names.get(cid, cid) for cid in p.courseIds)
            lines.append(f"Habilitar a {who} para {what} · Confirmar idoneidad con la escuela")
        elif p.kind == "restrict_teacher_availability":
            who = teacher_names.get(p.teacherId, "DOCENTE_DESCONOCIDO")
            lines.append(f"Bloquear disponibilidad de {who}: {_fmt_intervals(p.blockedIntervals)}")
        elif p.kind == "restrict_course_window":
            sample = ", ".join(names.get(cid, cid) for cid in p.courseIds[:3])
            extra = f" (+{len(p.courseIds) - 3})" if len(p.courseIds) > 3 else ""
            lines.append(f"Restringir franja de {sample}{extra} a {_fmt_course_window(p)}")
        elif p.kind == "preserve_existing_assignments":
            lines.append("Preservar secciones válidas ya programadas (solo reubicar invalidadas y pendientes)")
    return lines


def compact_option_summary(patches: list[AcademicAdvisorPatch]) -> str:
    tags: list[str] = []
    teacher_blocks = [p for p in patches if p.kind == "restrict_teacher_availability"]
    course_windows = [p for p in patches if p.kind == "restrict_course_window"]
    for p in patches:
        if p.kind == "enable_planning_window":
            if p.allowAfternoon and p.allowSaturday:
                tags.append("Turno tarde y sábado")
            elif p.allowAfternoon:
                tags.append("Turno tarde (sin sábados)")
            elif p.allowSaturday:
                tags.append("Sábado mañana")
        elif p.kind == "incorporate_reference_resource":
            tags.append(f"+{len(p.teacherIds) + len(p.roomIds)} recurso(s) de referencia")
        elif p.kind == "change_delivery_mode":
            tags.append(f"dividir {len(p.courseIds)} cursos largos")
        elif p.kind == "increase_teacher_load":
            tags.append(f"ampliar tope a {len(p.adjustments)} docente(s)")
        elif p.kind == "enable_teacher_course":
            tags.append(f"habilitar docente en {len(p.courseIds)} curso(s)")
        elif p.kind == "restrict_teacher_availability":
            if len(teacher_blocks) == 1:
                tags.append(f"bloquear {_fmt_intervals(p.blockedIntervals)}")
            elif p is teacher_blocks[0]:
                tags.append(f"ajustar disponibilidad de {len(teacher_blocks)} docentes")
        elif p.kind == "restrict_course_window":
            if len(course_windows) == 1:
                tags.append(f"franja {_fmt_course_window(p)} ({len(p.courseIds)} curso(s))")
            elif p is course_windows[0]:
                tags.append(f"restringir franja de {len(course_windows)} cursos")
        elif p.kind == "preserve_existing_assignments":
            tags.append("preservar asignaciones vigentes")
    if not tags:
        return "Sin cambios adicionales"
    return tags[0] + (" + " + " + ".join(tags[1:]) if len(tags) > 1 else "")


def patch_key(patches: list[AcademicAdvisorPatch]) -> str:
    return json.dumps(sorted(json.dumps(p.model_dump(mode="json"), sort_keys=True) for p in patches))


def adhoc_recommendations(patches: list[AcademicAdvisorPatch]) -> list[AdvisorRecommendation]:
    """Deterministic ad-hoc catalog for a simulate() patch set: ids sim-1..sim-n."""
    return [
        AdvisorRecommendation(
            id=f"sim-{i}",
            title=f"Escenario simulado ({p.kind})",
            rationale="Patch construido por el asistente y verificado con CP-SAT.",
            impactSummary="Ver impacto verificado.",
            recommendedByDefault=False,
            patch=p,
        )
        for i, p in enumerate(patches, start=1)
    ]


def dry_run(ctx: "TurnContext", recommendations: list[AdvisorRecommendation], rec_ids: list[str]) -> tuple[AdvisorVerifiedImpact, bool]:
    """Cached CP-SAT dry run (per-turn + process LRU); only cache misses consume Budget.dry_runs."""
    catalog = {r.id: r for r in recommendations}
    patches = [catalog[i].patch for i in rec_ids]
    pkey = patch_key(patches)
    turn_key = DRY_RUN_PREFIX + pkey
    cached = ctx.cache.get(turn_key)
    if cached is not None:
        return cached.model_copy(update={"recommendationIds": list(rec_ids)}), True

    global_key = (_proposal_fingerprint(ctx), pkey)
    with _GLOBAL_DRY_RUN_LOCK:
        global_hit = _GLOBAL_DRY_RUN_CACHE.get(global_key)
        if global_hit is not None:
            _GLOBAL_DRY_RUN_CACHE.move_to_end(global_key)
    if global_hit is not None:
        if ctx.budget.dry_runs >= ctx.budget.max_dry_runs:
            raise ToolRejected("budget", "Límite de simulaciones CP-SAT del turno alcanzado.")
        ctx.budget.dry_runs += 1
        ctx.cache[turn_key] = global_hit
        return global_hit.model_copy(update={"recommendationIds": list(rec_ids)}), False

    if ctx.budget.dry_runs >= ctx.budget.max_dry_runs:
        raise ToolRejected("budget", "Límite de simulaciones CP-SAT del turno alcanzado.")
    try:
        impact = run_cpsat_dry_run(proposal_of(ctx), recommendations, rec_ids, _section_reqs=section_reqs(ctx))
    except ValueError as exc:
        raise ToolRejected("invalid_args", str(exc)) from exc
    ctx.budget.dry_runs += 1
    ctx.cache[turn_key] = impact
    with _GLOBAL_DRY_RUN_LOCK:
        _GLOBAL_DRY_RUN_CACHE[global_key] = impact
        _GLOBAL_DRY_RUN_CACHE.move_to_end(global_key)
        while len(_GLOBAL_DRY_RUN_CACHE) > _GLOBAL_DRY_RUN_CACHE_MAX:
            _GLOBAL_DRY_RUN_CACHE.popitem(last=False)
    return impact, False


def store_option(
    ctx: "TurnContext",
    label: str,
    patches: list[AcademicAdvisorPatch],
    rec_ids: list[str],
    impact: AdvisorVerifiedImpact,
    recommended: bool | None = None,
) -> ScenarioOption:
    """Store a verified option once per canonical patch set (id O{n})."""
    key = OPTION_PREFIX + patch_key(patches)
    existing_id = ctx.cache.get(key)
    if existing_id is not None and existing_id in ctx.ledger.options:
        option = ctx.ledger.options[existing_id]
        if recommended and not option.recommended:
            option = option.model_copy(update={"recommended": True})
            ctx.ledger.options[existing_id] = option
        return option
    req = proposal_of(ctx)
    option_id = f"O{len(ctx.ledger.options) + 1}"
    requires_auth = any(p.kind in ("increase_teacher_load", "enable_teacher_course") for p in patches)
    option = ScenarioOption(
        id=option_id,
        label=label,
        summary=compact_option_summary(patches),
        recommended=True if recommended else None,
        requiresAuthorization=True if requires_auth else None,
        recommendationIds=list(rec_ids),
        patches=list(patches),
        impact=impact,
        details=patch_details(patches, teacher_alias_names(ctx), course_names(req)),
    )
    ctx.ledger.options[option_id] = option
    ctx.cache[key] = option_id
    return option


def option_view(option: ScenarioOption, cached: bool | None = None) -> dict:
    """Model-facing view: no patches (they carry real ids), aliases only in details."""
    imp = option.impact
    view = {
        "optionId": option.id,
        "label": option.label,
        "summary": option.summary,
        "requiresAuthorization": bool(option.requiresAuthorization),
        "recommended": bool(option.recommended),
        "patchKinds": [p.kind for p in option.patches],
        "details": list(option.details),
        "impact": {
            "currentScheduledSessions": imp.currentScheduledSessions,
            "projectedScheduledSessions": imp.projectedScheduledSessions,
            "requiredSessions": imp.requiredSessions,
            "currentCompleteSections": imp.currentCompleteSections,
            "projectedCompleteSections": imp.projectedCompleteSections,
            "totalSections": imp.totalSections,
            "solverStatus": imp.solverStatus,
            **({"preservedSections": imp.preservedSections} if imp.preservedSections is not None else {}),
            **({"movedSections": imp.movedSections} if imp.movedSections is not None else {}),
            **({"preservedConformities": imp.preservedConformities} if imp.preservedConformities is not None else {}),
            **({"totalConformities": imp.totalConformities} if imp.totalConformities is not None else {}),
        },
    }
    if cached is not None:
        view["cached"] = cached
    return view


_OPERATORS = [
    {
        "kind": "increase_teacher_load",
        "args": {"teacher": "DOCENTE_NNN (docente del borrador)", "target_minutes": "int 60–2400", "delta_minutes": "int 30–2400"},
        "rule": "Exactamente uno de target_minutes o delta_minutes. Requiere autorización externa.",
    },
    {
        "kind": "enable_planning_window",
        "args": {"afternoon": "bool", "saturday": "bool"},
        "rule": "Al menos uno en true. Tarde 14:00–22:00, sábado 08:00–13:00.",
    },
    {
        "kind": "change_delivery_mode",
        "args": {"course_ids": "list[courseId]"},
        "rule": "Permite dividir teoría/práctica en días u horas distintas (modo split).",
    },
    {
        "kind": "incorporate_reference_resource",
        "args": {"teachers": "list[DOCENTE_NNN] del catálogo de referencia", "room_ids": "list[roomId] de referencia"},
        "rule": "Al menos un docente o ambiente que aún no esté en el borrador.",
    },
    {
        "kind": "enable_teacher_course",
        "args": {"teacher": "DOCENTE_NNN (docente del borrador)", "course_id": "courseId"},
        "rule": "Habilita a un docente del borrador para dictar un curso que hoy no tiene habilitado. Requiere confirmar idoneidad.",
    },
    {
        "kind": "restrict_teacher_availability",
        "args": {"teacher": "DOCENTE_NNN", "blocked_intervals": "list[{day: 1..7, start_minute, end_minute}]"},
        "rule": "Resta los bloques bloqueados de la disponibilidad del docente.",
    },
    {
        "kind": "restrict_course_window",
        "args": {"course_ids": "list[courseId]", "allowed_days": "list[1..7] opcional", "min_start_minute": "int opcional", "max_end_minute": "int opcional"},
        "rule": "Restringe los días y/o franja horaria permitida de los cursos indicados.",
    },
    {
        "kind": "preserve_existing_assignments",
        "args": {"preserve_manual_only": "bool opcional (default false)"},
        "rule": "Congela las secciones vigentes válidas y reoptimiza solo pendientes e invalidadas.",
    },
]


def list_operators(ctx: "TurnContext", args: ListOperatorsArgs) -> dict:
    return {
        "operators": _OPERATORS,
        "unsupported": "Fijar un bloque individual a una hora/aula exacta manual no tiene operador; usa restricciones horarias o preservación.",
    }


def _resolve_specs(ctx: "TurnContext", specs: list) -> list[AcademicAdvisorPatch]:
    req = proposal_of(ctx)
    draft = {t.id: t for t in req.teachers}
    reference_ids = {rt.id for rt in req.referenceTeachers}
    course_ids = {c.courseId for c in req.courses}
    reference_rooms = {r.id for r in req.referenceRooms}
    workspace_rooms = {r.id for r in req.rooms}

    def teacher_id(alias: str) -> str:
        t_id = ctx.privacy.resolve_alias(alias)
        if t_id is None:
            raise ToolRejected("invalid_args", f"Alias desconocido: {alias}")
        return t_id

    adjustments: list[TeacherLoadAdjustment] = []
    afternoon = saturday = False
    split: list[str] = []
    ref_teachers: list[str] = []
    ref_rooms: list[str] = []
    blocked_by_teacher: dict[str, list[TimeInterval]] = {}
    enable_by_teacher: dict[str, list[str]] = {}
    course_windows: list[RestrictCourseWindowPatch] = []
    preserve_existing = False
    preserve_manual_only = False
    for spec in specs:
        if spec.kind == "increase_teacher_load":
            t_id = teacher_id(spec.teacher)
            teacher = draft.get(t_id)
            if teacher is None:
                raise ToolRejected("invalid_args", "El docente solo está en el catálogo de referencia; usa incorporate_reference_resource.")
            if any(a.teacherId == t_id for a in adjustments):
                raise ToolRejected("invalid_args", "Ajuste de carga duplicado para el mismo docente.")
            current = teacher.maxWeeklyMinutes
            nxt = spec.target_minutes if spec.target_minutes is not None else current + (spec.delta_minutes or 0)
            if nxt <= current or nxt > SIMULATOR_MAX_WEEKLY_MINUTES:
                raise ToolRejected("invalid_args", f"El nuevo tope debe ser mayor que {current} y no superar {SIMULATOR_MAX_WEEKLY_MINUTES} min.")
            adjustments.append(TeacherLoadAdjustment(teacherId=t_id, previousMaxWeeklyMinutes=current, nextMaxWeeklyMinutes=nxt))
        elif spec.kind == "enable_planning_window":
            afternoon = afternoon or spec.afternoon
            saturday = saturday or spec.saturday
        elif spec.kind == "change_delivery_mode":
            unknown = [c for c in spec.course_ids if c not in course_ids]
            if unknown:
                raise ToolRejected("invalid_args", f"Curso desconocido: {unknown[0]}")
            split += [c for c in spec.course_ids if c not in split]
        elif spec.kind == "restrict_teacher_availability":
            t_id = teacher_id(spec.teacher)
            if t_id not in draft:
                raise ToolRejected("invalid_args", "El docente debe pertenecer al borrador para restringir su disponibilidad.")
            bucket = blocked_by_teacher.setdefault(t_id, [])
            for slot in spec.blocked_intervals:
                bucket.append(TimeInterval(day=slot.day, startMinute=slot.start_minute, endMinute=slot.end_minute))
        elif spec.kind == "restrict_course_window":
            unknown = [c for c in spec.course_ids if c not in course_ids]
            if unknown:
                raise ToolRejected("invalid_args", f"Curso desconocido: {unknown[0]}")
            uniq_courses = list(dict.fromkeys(spec.course_ids))
            days = sorted(set(spec.allowed_days)) if spec.allowed_days is not None else None
            course_windows.append(
                RestrictCourseWindowPatch(
                    courseIds=uniq_courses,
                    allowedDays=days,
                    minStartMinute=spec.min_start_minute,
                    maxEndMinute=spec.max_end_minute,
                )
            )
        elif spec.kind == "preserve_existing_assignments":
            preserve_existing = True
            preserve_manual_only = preserve_manual_only or spec.preserve_manual_only
        elif spec.kind == "enable_teacher_course":
            t_id = teacher_id(spec.teacher)
            teacher = draft.get(t_id)
            if teacher is None:
                raise ToolRejected("invalid_args", "El docente debe pertenecer al borrador; para docentes de referencia usa incorporate_reference_resource.")
            if spec.course_id not in course_ids:
                raise ToolRejected("invalid_args", f"Curso desconocido: {spec.course_id}")
            if spec.course_id in teacher.courseIds:
                raise ToolRejected("invalid_args", "El docente ya está habilitado para ese curso.")
            bucket = enable_by_teacher.setdefault(t_id, [])
            if spec.course_id not in bucket:
                bucket.append(spec.course_id)
        else:
            for alias in spec.teachers:
                t_id = teacher_id(alias)
                if t_id not in reference_ids or t_id in draft:
                    raise ToolRejected("invalid_args", "Solo se incorporan docentes del catálogo de referencia que no estén en el borrador.")
                if t_id not in ref_teachers:
                    ref_teachers.append(t_id)
            for room_id in spec.room_ids:
                if room_id not in reference_rooms or room_id in workspace_rooms:
                    raise ToolRejected("invalid_args", f"Ambiente de referencia desconocido: {room_id}")
                if room_id not in ref_rooms:
                    ref_rooms.append(room_id)

    patches: list[AcademicAdvisorPatch] = []
    if adjustments:
        patches.append(IncreaseTeacherLoadPatch(adjustments=adjustments))
    if afternoon or saturday:
        patches.append(EnablePlanningWindowPatch(allowAfternoon=True if afternoon else None, allowSaturday=True if saturday else None))
    if split:
        patches.append(ChangeDeliveryModePatch(courseIds=split))
    if ref_teachers or ref_rooms:
        patches.append(IncorporateReferenceResourcePatch(teacherIds=ref_teachers, roomIds=ref_rooms))
    for t_id, enabled in enable_by_teacher.items():
        patches.append(EnableTeacherCoursePatch(teacherId=t_id, courseIds=enabled))
    for t_id, blocked in blocked_by_teacher.items():
        patches.append(RestrictTeacherAvailabilityPatch(teacherId=t_id, blockedIntervals=blocked))
    patches.extend(course_windows)
    if preserve_existing:
        patches.append(PreserveExistingAssignmentsPatch(preserveManualOnly=True if preserve_manual_only else None))
    return patches


def _simulate_label(ctx: "TurnContext", patches: list[AcademicAdvisorPatch]) -> str:
    req = proposal_of(ctx)
    names = course_names(req)
    teacher_blocks = [p for p in patches if isinstance(p, RestrictTeacherAvailabilityPatch)]
    course_windows = [p for p in patches if isinstance(p, RestrictCourseWindowPatch)]
    if len(teacher_blocks) + len(course_windows) >= 2:
        total_restrictions = len(teacher_blocks) + len(course_windows)
        if getattr(req, "reviewContext", None) and req.reviewContext.observations:
            return f"Resolver en lote {total_restrictions} observaciones de revisión docente"
        return f"Aplicar {total_restrictions} restricciones horarias en lote"
    parts: list[str] = []
    has_preserve = False
    for patch in patches:
        if isinstance(patch, IncreaseTeacherLoadPatch):
            parts += [
                f"subir tope de {ctx.privacy.alias_for(a.teacherId) or 'docente'} a {hours_label(a.nextMaxWeeklyMinutes)}"
                for a in patch.adjustments
            ]
        elif isinstance(patch, EnablePlanningWindowPatch):
            windows = [w for w, on in (("turno tarde", patch.allowAfternoon), ("sábado", patch.allowSaturday)) if on]
            parts.append("habilitar " + " y ".join(windows))
        elif isinstance(patch, ChangeDeliveryModePatch):
            parts.append("dividir " + ", ".join(patch.courseIds))
        elif isinstance(patch, IncorporateReferenceResourcePatch):
            parts.append("incorporar recursos de referencia")
        elif isinstance(patch, EnableTeacherCoursePatch):
            who = ctx.privacy.alias_for(patch.teacherId) or "docente"
            parts.append(f"habilitar a {who} en {', '.join(patch.courseIds)}")
        elif isinstance(patch, RestrictTeacherAvailabilityPatch):
            who = ctx.privacy.alias_for(patch.teacherId) or "docente"
            parts.append(f"bloquear {_fmt_intervals(patch.blockedIntervals)} · {who}")
        elif isinstance(patch, RestrictCourseWindowPatch):
            sample = ", ".join(names.get(cid, cid) for cid in patch.courseIds[:2])
            parts.append(f"restringir {sample} a {_fmt_course_window(patch)}")
        elif isinstance(patch, PreserveExistingAssignmentsPatch):
            has_preserve = True
    if not parts and has_preserve:
        parts.append("reoptimizar preservando asignaciones")
    text = " + ".join(parts) or "simulación"
    text = text[0].upper() + text[1:]
    return text if len(text) <= 80 else text[:79] + "…"


def _active_constraint_kinds(ctx: "TurnContext") -> set[str]:
    active_kinds = {
        c["kind"]
        for c in ctx.cache.get("constraints", [])
        if isinstance(c, dict) and isinstance(c.get("kind"), str)
    }
    if ctx.incomingContext:
        active_kinds |= {c.kind for c in ctx.incomingContext.activeConstraints}
    return active_kinds


def simulate(ctx: "TurnContext", args: SimulateArgs) -> dict:
    return _simulate_specs(ctx, args.patches)


def simulate_review_resolution(ctx: "TurnContext", args: SimulateReviewResolutionArgs) -> dict:
    review = getattr(proposal_of(ctx), 'reviewContext', None)
    if review is None or not review.observations:
        return {'status': 'no_observations', 'round': review.round if review else None}
    patches = args.patches
    if not patches:
        observed = [full_day_review_patch(ctx, observation) for observation in review.observations]
        if len(observed) > 17 or any(patch is None for patch in observed):
            return {'status': 'needs_interpretation'}
        patches = SimulateReviewResolutionArgs(patches=observed).patches
    elif all(patch.kind == 'preserve_existing_assignments' for patch in patches):
        return {'status': 'needs_interpretation'}
    return _simulate_specs(ctx, patches, review=True)


def _simulate_specs(ctx: "TurnContext", specs: list[PatchSpec], *, review: bool = False) -> dict:
    patches = _resolve_specs(ctx, [
        spec for spec in specs if not review or spec.kind != 'preserve_existing_assignments'
    ])
    if (review or "preserve_existing" in _active_constraint_kinds(ctx)) and not any(
        isinstance(p, PreserveExistingAssignmentsPatch) for p in patches
    ):
        patches.append(PreserveExistingAssignmentsPatch())
    recs = adhoc_recommendations(patches)
    rec_ids = [r.id for r in recs]
    impact, cached = dry_run(ctx, recs, rec_ids)
    if review and not review_simulation_matches(ctx, patches, impact):
        return {'status': 'unverified'}
    option = store_option(ctx, _simulate_label(ctx, patches), patches, rec_ids, impact)
    return option_view(option, cached)


def _effective_catalog(ctx: "TurnContext", kinds: set[str]) -> list[AdvisorRecommendation]:
    avoid_saturday = "avoid_saturday" in kinds
    avoid_afternoon = "avoid_afternoon" in kinds
    effective: list[AdvisorRecommendation] = []
    for rec in analysis(ctx)[2]:
        kind = rec.patch.kind
        if "avoid_load_increase" in kinds and kind == "increase_teacher_load":
            continue
        if "avoid_split" in kinds and kind == "change_delivery_mode":
            continue
        if kind == "enable_planning_window" and (avoid_saturday or avoid_afternoon):
            keep_afternoon = bool(rec.patch.allowAfternoon) and not avoid_afternoon
            keep_saturday = bool(rec.patch.allowSaturday) and not avoid_saturday
            if keep_afternoon and not keep_saturday:
                effective.append(rec.model_copy(update={
                    "id": "rec-enable-afternoon-only",
                    "title": "Habilitar excepción de turno tarde (14:00–22:00) sin sábado",
                    "patch": EnablePlanningWindowPatch(allowAfternoon=True),
                }))
            elif keep_saturday and not keep_afternoon:
                effective.append(rec.model_copy(update={
                    "id": "rec-enable-saturday-only",
                    "title": "Habilitar sábado (08:00–13:00) sin turno tarde",
                    "patch": EnablePlanningWindowPatch(allowSaturday=True),
                }))
            elif keep_afternoon and keep_saturday:
                effective.append(rec)
            continue
        effective.append(rec)
    return effective


def suggest_options(ctx: "TurnContext", args: SuggestOptionsArgs) -> dict:
    """Port of explore_scenarios: up to 3 verified options from the deterministic catalog."""
    req = proposal_of(ctx)
    kinds = {c.kind for c in args.constraints} | _active_constraint_kinds(ctx)
    avoid_saturday = "avoid_saturday" in kinds
    avoid_load = "avoid_load_increase" in kinds
    preserve_existing = "preserve_existing" in kinds
    if not req.pending:
        return {"options": [], "reason": "no_pending", "gaps": []}
    effective = _effective_catalog(ctx, kinds)
    if not effective:
        return {"options": [], "reason": "no_applicable_actions", "gaps": []}

    preserve_rec_id = "rec-preserve-existing"
    if preserve_existing:
        effective = [
            *effective,
            AdvisorRecommendation(
                id=preserve_rec_id,
                title="Preservar asignaciones vigentes válidas",
                rationale="Mantiene fijas las secciones ya programadas y optimiza únicamente pendientes.",
                impactSummary="Preserva el horario vigente",
                recommendedByDefault=False,
                patch=PreserveExistingAssignmentsPatch(),
            ),
        ]

    by_id = {r.id: r for r in effective}
    base_effective = [r for r in effective if r.id != preserve_rec_id]
    safe_ids = [r.id for r in base_effective if r.patch.kind != "increase_teacher_load"]
    window_ref_ids = [r.id for r in base_effective if r.patch.kind in ("enable_planning_window", "incorporate_reference_resource")]
    all_ids = [r.id for r in base_effective]
    suffix = " (preservando horario)" if preserve_existing else ""
    extra = [preserve_rec_id] if preserve_existing else []
    specs: list[tuple[str, list[str]]] = []
    if window_ref_ids:
        specs.append((("Solo turno tarde (sin sábados)" if avoid_saturday else "Ajuste mínimo de ventanas") + suffix, window_ref_ids + extra))
    if safe_ids and safe_ids != window_ref_ids:
        specs.append((("Sin sábados ni cambios de carga" if avoid_saturday else "Sin cambios de carga") + suffix, safe_ids + extra))
    if all_ids and all_ids != safe_ids and not avoid_load:
        specs.append((("Máxima cobertura (sin sábados)" if avoid_saturday else "Máxima cobertura") + suffix, all_ids + extra))
    if not specs:
        specs.append(("Mejor ajuste disponible" + suffix, all_ids + extra))

    # Pre-check cache hits and execute remaining CP-SAT dry-runs in parallel threads (OR-Tools releases GIL).
    selected_specs = specs[:MAX_SUGGESTED_OPTIONS]
    fp = _proposal_fingerprint(ctx)
    sreqs = section_reqs(ctx)
    results_map: dict[int, tuple[AdvisorVerifiedImpact, bool]] = {}
    to_solve: list[tuple[int, list[str], str]] = []
    gaps: list[str] = []

    for idx, (_label, rec_ids) in enumerate(selected_specs):
        patches = [by_id[i].patch for i in rec_ids]
        pkey = patch_key(patches)
        turn_key = DRY_RUN_PREFIX + pkey
        hit = ctx.cache.get(turn_key)
        if hit is None:
            with _GLOBAL_DRY_RUN_LOCK:
                hit = _GLOBAL_DRY_RUN_CACHE.get((fp, pkey))
                if hit is not None:
                    _GLOBAL_DRY_RUN_CACHE.move_to_end((fp, pkey))
                    ctx.cache[turn_key] = hit
        if hit is not None:
            results_map[idx] = (hit.model_copy(update={"recommendationIds": list(rec_ids)}), True)
        else:
            if ctx.budget.dry_runs + len(to_solve) >= ctx.budget.max_dry_runs:
                gaps.append("Se alcanzó el límite de simulaciones CP-SAT del turno; no se evaluaron todas las alternativas.")
                break
            to_solve.append((idx, rec_ids, pkey))

    if len(to_solve) == 1:
        idx, rec_ids, pkey = to_solve[0]
        impact, cached = dry_run(ctx, effective, rec_ids)
        results_map[idx] = (impact, cached)
    elif len(to_solve) > 1:
        def _solve_one(item: tuple[int, list[str], str]) -> tuple[int, list[str], str, AdvisorVerifiedImpact]:
            i, rids, pk = item
            return i, rids, pk, run_cpsat_dry_run(req, effective, rids, _section_reqs=sreqs)

        with ThreadPoolExecutor(max_workers=min(3, len(to_solve))) as pool:
            for i, rids, pk, impact in pool.map(_solve_one, to_solve):
                ctx.budget.dry_runs += 1
                ctx.cache[DRY_RUN_PREFIX + pk] = impact
                with _GLOBAL_DRY_RUN_LOCK:
                    _GLOBAL_DRY_RUN_CACHE[(fp, pk)] = impact
                    _GLOBAL_DRY_RUN_CACHE.move_to_end((fp, pk))
                    while len(_GLOBAL_DRY_RUN_CACHE) > _GLOBAL_DRY_RUN_CACHE_MAX:
                        _GLOBAL_DRY_RUN_CACHE.popitem(last=False)
                results_map[i] = (impact, False)

    evaluated: list[tuple[str, list[str], AdvisorVerifiedImpact, bool]] = []
    seen: set[tuple[int, int, bool]] = set()
    runs = 0
    for idx, (label, rec_ids) in enumerate(selected_specs):
        if idx not in results_map:
            continue
        impact, cached = results_map[idx]
        runs += 0 if cached else 1
        req_auth = any(by_id[i].patch.kind == "increase_teacher_load" for i in rec_ids)
        sig = (impact.projectedCompleteSections, impact.projectedScheduledSessions, req_auth)
        if sig in seen:
            continue
        seen.add(sig)
        evaluated.append((label, rec_ids, impact, req_auth))

    evaluated.sort(key=lambda e: (
        -(e[2].projectedCompleteSections - e[2].currentCompleteSections),
        -(e[2].projectedScheduledSessions - e[2].currentScheduledSessions),
        1 if e[3] else 0,
    ))

    def improves(imp: AdvisorVerifiedImpact) -> bool:
        return imp.projectedCompleteSections > imp.currentCompleteSections or imp.projectedScheduledSessions > imp.currentScheduledSessions

    recommended_idx = next((i for i, e in enumerate(evaluated) if not e[3] and improves(e[2])), None)
    if recommended_idx is None and evaluated and evaluated[0][2].projectedCompleteSections > evaluated[0][2].currentCompleteSections:
        recommended_idx = 0

    options = [
        store_option(ctx, label, [by_id[i].patch for i in rec_ids], rec_ids, impact, recommended=(idx == recommended_idx))
        for idx, (label, rec_ids, impact, _auth) in enumerate(evaluated[:MAX_SUGGESTED_OPTIONS])
    ]
    if not any(improves(o.impact) for o in options):
        shortfall_courses = list(dict.fromkeys(p.courseId for p in req.pending))
        if len(shortfall_courses) == 1 and ctx.budget.dry_runs < ctx.budget.max_dry_runs:
            enabled, _ = enablement_options(ctx, shortfall_courses[0], limit=max(1, min(MAX_ENABLEMENT_CANDIDATES, ctx.budget.max_dry_runs - ctx.budget.dry_runs)))
            if enabled:
                options = [*enabled, *options]
    ctx.ledger.gaps.extend(g for g in gaps if g not in ctx.ledger.gaps)
    return {
        "options": [option_view(o) for o in options],
        "optionIds": [o.id for o in options],
        "simulatedRuns": runs,
        "appliedConstraints": sorted(kinds & {"avoid_saturday", "avoid_afternoon", "avoid_load_increase", "avoid_split", "preserve_existing"}),
        "gaps": gaps,
    }


MAX_ENABLEMENT_CANDIDATES = 2


def _improves(imp: AdvisorVerifiedImpact) -> bool:
    return imp.projectedCompleteSections > imp.currentCompleteSections or imp.projectedScheduledSessions > imp.currentScheduledSessions


def _dry_run_many(ctx: "TurnContext", patch_sets: list[list[AcademicAdvisorPatch]]) -> list[tuple[AdvisorVerifiedImpact, bool] | None]:
    """Dry-run several patch sets, in parallel on cache misses; None when the turn budget ran out."""
    req = proposal_of(ctx)
    fp = _proposal_fingerprint(ctx)
    sreqs = section_reqs(ctx)
    results: list[tuple[AdvisorVerifiedImpact, bool] | None] = [None] * len(patch_sets)
    misses: list[tuple[int, list[AdvisorRecommendation], str]] = []
    for idx, patches in enumerate(patch_sets):
        recs = adhoc_recommendations(patches)
        pkey = patch_key(patches)
        hit = ctx.cache.get(DRY_RUN_PREFIX + pkey)
        if hit is None:
            with _GLOBAL_DRY_RUN_LOCK:
                hit = _GLOBAL_DRY_RUN_CACHE.get((fp, pkey))
                if hit is not None:
                    _GLOBAL_DRY_RUN_CACHE.move_to_end((fp, pkey))
                    ctx.cache[DRY_RUN_PREFIX + pkey] = hit
        if hit is not None:
            results[idx] = (hit.model_copy(update={"recommendationIds": [r.id for r in recs]}), True)
        elif ctx.budget.dry_runs + len(misses) < ctx.budget.max_dry_runs:
            misses.append((idx, recs, pkey))

    def _solve(item):
        i, recs, pk = item
        return i, pk, run_cpsat_dry_run(req, recs, [r.id for r in recs], _section_reqs=sreqs)

    if misses:
        with ThreadPoolExecutor(max_workers=min(3, len(misses))) as pool:
            for i, pk, impact in pool.map(_solve, misses):
                ctx.budget.dry_runs += 1
                ctx.cache[DRY_RUN_PREFIX + pk] = impact
                with _GLOBAL_DRY_RUN_LOCK:
                    _GLOBAL_DRY_RUN_CACHE[(fp, pk)] = impact
                    _GLOBAL_DRY_RUN_CACHE.move_to_end((fp, pk))
                    while len(_GLOBAL_DRY_RUN_CACHE) > _GLOBAL_DRY_RUN_CACHE_MAX:
                        _GLOBAL_DRY_RUN_CACHE.popitem(last=False)
                results[i] = (impact, False)
    return results


def _enablement_course(ctx: "TurnContext", course_id: str | None) -> str | None:
    req = proposal_of(ctx)
    known = {c.courseId for c in req.courses}
    if course_id:
        if course_id not in known:
            raise ToolRejected("invalid_args", f"Curso desconocido: {course_id}")
        return course_id
    pending_courses = list(dict.fromkeys(p.courseId for p in req.pending))
    if len(pending_courses) == 1:
        return pending_courses[0]
    refs = [*(getattr(ctx.incomingContext, "focusedEntities", None) or []), *ctx.ledger.focusedEntities]
    focused = [e.id for e in refs if e.kind == "course"]
    return focused[-1] if focused and focused[-1] in known else None


def enablement_candidates(ctx: "TurnContext", course_id: str, limit: int) -> list[str]:
    """Active teachers not yet enabled for the course, with room for a whole pending section."""
    req = proposal_of(ctx)
    course = next(c for c in req.courses if c.courseId == course_id)
    has_policy = req.planningPolicy is not None
    pending_by_section: dict[str, int] = {}
    for p in req.pending:
        if p.courseId == course_id:
            pending_by_section[p.sectionId] = pending_by_section.get(p.sectionId, 0) + p.durationMinutes
    need = max(pending_by_section.values(), default=sum(ws.durationMinutes for ws in course.weeklySessions))
    used = assigned_minutes(ctx)
    cycle_by_course = {c.courseId: c.cycle for c in req.courses}
    ranked: list[tuple[int, int, int, str]] = []
    for t in req.teachers:
        if course_id in t.courseIds:
            continue
        if not is_eligible_for_course(t.model_copy(update={"courseIds": [*t.courseIds, course_id]}), course_id, has_policy):
            continue
        spare = t.maxWeeklyMinutes - used.get(t.id, 0)
        if spare < need:
            continue
        affinity = sum(1 for cid in t.courseIds if course.cycle is not None and cycle_by_course.get(cid) == course.cycle)
        available = sum(w.endMinute - w.startMinute for w in t.availability)
        ranked.append((-spare, -affinity, -available, t.id))
    ranked.sort()
    return [row[3] for row in ranked[:limit]]


def enablement_options(ctx: "TurnContext", course_id: str, limit: int = MAX_ENABLEMENT_CANDIDATES) -> tuple[list[ScenarioOption], list[str]]:
    """Verified options that enable one extra teacher for the course; returns (improving options, evaluated ids)."""
    candidates = enablement_candidates(ctx, course_id, limit)
    if not candidates:
        return [], []
    preserve = "preserve_existing" in _active_constraint_kinds(ctx)
    patch_sets: list[list[AcademicAdvisorPatch]] = [
        [EnableTeacherCoursePatch(teacherId=t_id, courseIds=[course_id]), *([PreserveExistingAssignmentsPatch()] if preserve else [])]
        for t_id in candidates
    ]
    results = _dry_run_many(ctx, patch_sets)
    names = course_names(proposal_of(ctx))
    options: list[ScenarioOption] = []
    evaluated: list[str] = []
    for t_id, patches, result in zip(candidates, patch_sets, results):
        if result is None:
            continue
        evaluated.append(t_id)
        impact, _cached = result
        if not _improves(impact):
            continue
        label = f"Habilitar a {alias(ctx, t_id)} en {names.get(course_id, course_id)}"
        rec_ids = [r.id for r in adhoc_recommendations(patches)]
        options.append(store_option(ctx, label[:80], patches, rec_ids, impact, recommended=not options))
    if len(results) > len(evaluated):
        gap = "Se alcanzó el límite de simulaciones CP-SAT del turno; no se evaluaron todos los docentes candidatos."
        if gap not in ctx.ledger.gaps:
            ctx.ledger.gaps.append(gap)
    return options, evaluated


def suggest_teacher_enablement(ctx: "TurnContext", args: SuggestTeacherEnablementArgs) -> dict:
    course_id = _enablement_course(ctx, args.course_id)
    if course_id is None:
        return {"options": [], "reason": "course_required", "pendingCourses": sorted({p.courseId for p in proposal_of(ctx).pending})[:8]}
    options, evaluated = enablement_options(ctx, course_id)
    return {
        "courseId": course_id,
        "options": [option_view(o) for o in options],
        "optionIds": [o.id for o in options],
        "evaluatedTeachers": [alias(ctx, t_id) for t_id in evaluated],
        **({} if options else {"reason": "no_candidates" if not evaluated else "no_improvement"}),
        "note": "Cada opción habilita a un solo docente; son alternativas excluyentes, no se habilita a todos. Habilitar un curso requiere confirmar la idoneidad del docente con la escuela.",
    }


def compare(ctx: "TurnContext", args: CompareArgs) -> dict:
    rows = []
    missing = []
    for oid in args.option_ids:
        option = ctx.ledger.options.get(oid)
        if option is None:
            missing.append(oid)
            continue
        view = option_view(option)
        imp = option.impact
        view["deltaCompleteSections"] = imp.projectedCompleteSections - imp.currentCompleteSections
        view["deltaScheduledSessions"] = imp.projectedScheduledSessions - imp.currentScheduledSessions
        rows.append(view)
    best = max(rows, key=lambda r: (r["deltaCompleteSections"], r["deltaScheduledSessions"], not r["requiresAuthorization"]), default=None)
    return {"options": rows, "missing": missing, "bestOptionId": best["optionId"] if best else None}
