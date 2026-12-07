"""Normative tools: the only producer of citations (retriever allowlist only)."""
from __future__ import annotations

import os
import re
from functools import lru_cache
from typing import TYPE_CHECKING, Literal

from pydantic import Field

from assistant.contracts import AuditCheck, NormativeAudit, Strict
from assistant.privacy import fold
from assistant.tools import NORMATIVE_RETRIEVER_KEY, SIMULATOR_MAX_WEEKLY_MINUTES, alias, assigned_minutes, proposal_of, section_reqs
from advisor_agent import _count_complete_sections
from normative import NormativeRequest, NormativeRetriever
from normative_answer import _sentences
from solver import THESIS_COURSE_IDS, is_eligible_for_course

if TYPE_CHECKING:
    from assistant.contracts import TurnContext

TeacherType = Literal["ordinario", "contratado", "unknown"]
_STATUS_RANK = {"supported": 0, "not-determined": 1, "conflict": 2}
_LOAD_CAP_QUESTION = "carga lectiva máxima horas semanales docente {regime} excepciones autorización"
_LOAD_CAP_RE = re.compile(
    r'\b(?:m[aá]xim[oa]|l[ií]mite|tope)\b[^\d.!?;]*?'
    r'(?:\s+|:\s*)(?P<hours>\d+(?:[.,]\d+)?)\s*(?:horas?|h)\b',
    re.I,
)
_AUDIT_LOAD_QUESTION = "carga lectiva máxima 12 horas 20 horas declaración jurada casos especiales autorización VRAP"
_AUDIT_APPROVAL_QUESTION = "aprobación actividades académicas Consejo de Facultad resolución decanal director departamento Plan Anexo II"
_ORDINARY_BASELINE_MAX_MINUTES = 12 * 60
_ORDINARY_EXTENDED_MAX_MINUTES = 20 * 60
_DAY_LABELS = {1: "Lun", 2: "Mar", 3: "Mié", 4: "Jue", 5: "Vie", 6: "Sáb", 7: "Dom"}
_AUDIT_DISCLAIMER = (
    "Auditoría documental local sobre corpus parcial (RR 001380-2026-R) y política FISI-PLANNING-1; "
    "no constituye autorización institucional ni resolución de aprobación."
)


class QueryRegulationsArgs(Strict):
    question: str = Field(min_length=1, max_length=500)
    teacher_type: Literal["ordinario", "contratado", "unknown", "auto"] = "auto"


class GetLoadCapArgs(Strict):
    teacher_type: TeacherType = "unknown"


class AuditProposalArgs(Strict):
    pass


def infer_teacher_regime(text: str, fallback: TeacherType) -> TeacherType:
    low = fold(text)
    if any(k in low for k in ("contratad", "tipo a", "tipo b", "docente a1", "docente b1", "b2", "a2")):
        return "contratado"
    if any(k in low for k in ("ordinari", "principal", "asociad", "auxiliar", "dedicacion exclusiva", "tiempo completo", "nombrad")):
        return "ordinario"
    return fallback


def clean_normative_prose(raw: str) -> str:
    lines = [ln.strip() for ln in raw.splitlines() if ln.strip()]
    kept = [
        ln for ln in lines
        if not re.match(r"^(Respuesta extractiva del documento|Estas citas no conceden autorizaci[oó]n)", ln, re.IGNORECASE)
    ]
    joined = " ".join(kept or lines).strip()
    if len(joined) > 650:
        cut = joined[:647].rsplit(".", 1)[0]
        joined = (cut + ".") if len(cut) > 120 else (joined[:647].rstrip() + "…")
    return joined


@lru_cache(maxsize=1)
def _extractive_retriever() -> NormativeRetriever:
    return NormativeRetriever(env=dict(os.environ) | {"SUM_RAG_GENERATION_MODE": "extractive"})


def _retriever(ctx: "TurnContext"):
    return ctx.cache.get(NORMATIVE_RETRIEVER_KEY) or _extractive_retriever()


def _query(ctx: "TurnContext", question: str, regime: TeacherType) -> dict:
    scope = ctx.normativeScope
    res = _retriever(ctx).query(NormativeRequest(
        question=question.strip(),
        facultyId=scope.facultyId,
        academicPeriod=scope.academicPeriod,
        asOf=scope.asOf,
        teacherType=regime,
    ))
    for citation in res.citations:
        ctx.ledger.citations[citation.id] = citation
    current = ctx.ledger.normativeStatus
    if current is None or _STATUS_RANK[res.status] > _STATUS_RANK[current]:
        ctx.ledger.normativeStatus = res.status
    for gap in res.gaps[:3]:
        if gap not in ctx.ledger.gaps:
            ctx.ledger.gaps.append(gap)
    return {
        "status": res.status,
        "teacherType": regime,
        "answer": clean_normative_prose(res.answer),
        "citations": [{"id": c.id, "article": c.article, "title": c.title} for c in res.citations],
        "gaps": list(res.gaps[:3]),
        "nextStep": res.nextStep,
    }


def query_regulations(ctx: "TurnContext", args: QueryRegulationsArgs) -> dict:
    regime = args.teacher_type if args.teacher_type != "auto" else infer_teacher_regime(args.question, ctx.normativeScope.teacherType)
    return _query(ctx, args.question, regime)


def get_load_cap(ctx: "TurnContext", args: GetLoadCapArgs) -> dict:
    regime_word = {"ordinario": "ordinario", "contratado": "contratado", "unknown": ""}[args.teacher_type]
    result = _query(ctx, _LOAD_CAP_QUESTION.format(regime=regime_word).replace("  ", " "), args.teacher_type)
    if args.teacher_type != 'unknown' and result['status'] != 'conflict':
        for ref in result['citations']:
            citation = ctx.ledger.citations[ref['id']]
            for sentence in _sentences(citation.excerpt):
                if match := _LOAD_CAP_RE.search(sentence):
                    result['loadCap'] = {
                        'hours': match['hours'], 'statement': sentence, 'citationId': citation.id,
                    }
                    break
            if 'loadCap' in result:
                break
    result["simulatorCapMinutes"] = SIMULATOR_MAX_WEEKLY_MINUTES
    result["simulatorCapIsRegulatory"] = False
    return result


def _hours_label(minutes: int) -> str:
    hours = minutes / 60
    return f"{int(hours)} h/sem" if hours.is_integer() else f"{hours:.1f} h/sem"


def _fmt_minute(minute: int) -> str:
    return f"{minute // 60:02d}:{minute % 60:02d}"


def _section_display(sec, fallback_id: str) -> str:
    if sec is not None and sec.ordinal is not None:
        return f"Sec. {sec.ordinal}"
    m = re.match(r'^section:\["[^"]+",(\d+)\]$', fallback_id)
    if m:
        return f"Sec. {m.group(1)}"
    return fallback_id


def _merge_window_blocks(raw: list[tuple[str, str, int, int, int, str, int]]) -> list[tuple[str, str, int, int, int, str, int]]:
    if not raw:
        return []
    ordered = sorted(raw, key=lambda r: (r[2], r[3], r[0]))
    merged: list[tuple[str, str, int, int, int, str, int]] = []
    for item in ordered:
        sid, label, day, start, end, teacher_id, cycle = item
        if merged:
            psid, plabel, pday, pstart, pend, ptid, pcycle = merged[-1]
            if psid == sid and pday == day and ptid == teacher_id and pend == start:
                merged[-1] = (psid, plabel, pday, pstart, end, ptid, pcycle)
                continue
        merged.append(item)
    return merged


def _pick_citations(available: dict, preferred: tuple[str, ...], fallback: list[str], limit: int = 3) -> list[str]:
    picked = [cid for cid in preferred if cid in available]
    if not picked:
        picked = [cid for cid in fallback if cid in available]
    return list(dict.fromkeys(picked))[:limit]


def audit_proposal_normative(ctx: "TurnContext", args: AuditProposalArgs) -> dict:
    """Deterministic pre-approval audit of the active proposal grounded in retrieved citations."""
    req = proposal_of(ctx)
    courses_by_id = {c.courseId: c for c in req.courses}
    sections_by_id = {s.id: s for s in req.sections}
    teachers_by_id = {t.id: t for t in req.teachers}
    used = assigned_minutes(ctx)
    policy = req.planningPolicy
    complete_sections = _count_complete_sections(section_reqs(ctx), req.assignments)
    total_sections = len(req.sections)

    load_res = _query(ctx, _AUDIT_LOAD_QUESTION, "ordinario")
    approval_res = _query(ctx, _AUDIT_APPROVAL_QUESTION, "ordinario")
    load_retrieved = [c["id"] for c in load_res.get("citations", [])]
    approval_retrieved = [c["id"] for c in approval_res.get("citations", [])]

    checks: list[AuditCheck] = []

    pending_sessions = len(req.pending)
    if pending_sessions > 0:
        pending_by_section: dict[str, list] = {}
        for p in req.pending:
            pending_by_section.setdefault(p.sectionId, []).append(p)
        pending_items = []
        for sid, items in sorted(pending_by_section.items())[:8]:
            cid = items[0].courseId
            sec = sections_by_id.get(sid)
            cname = (courses_by_id.get(cid).name if cid in courses_by_id else None) or cid
            pending_items.append(f"{_section_display(sec, sid)} · {cname} ({len(items)} comp. pendiente(s))")
        checks.append(AuditCheck(
            id="coverage",
            category="coverage",
            status="blocking",
            title=f"Cobertura incompleta ({pending_sessions} componente(s) pendiente(s))",
            detail=(
                f"{complete_sections}/{total_sections} secciones completas; "
                f"{len(pending_by_section)} sección(es) siguen sin programación completa antes de aprobar."
            ),
            affectedCount=len(pending_by_section),
            items=pending_items,
            citationIds=[],
        ))
    else:
        checks.append(AuditCheck(
            id="coverage",
            category="coverage",
            status="compliant",
            title="Cobertura completa de secciones",
            detail=f"{complete_sections}/{total_sections} secciones y {len(req.assignments)}/{len(req.requirements)} componentes programados sin pendientes.",
            affectedCount=0,
            items=[],
            citationIds=[],
        ))

    active_teachers = [t for t in req.teachers if used.get(t.id, 0) > 0]
    over_configured = [(t, used.get(t.id, 0)) for t in active_teachers if used.get(t.id, 0) > t.maxWeeklyMinutes]
    over_20h = [(t, used.get(t.id, 0)) for t in active_teachers if used.get(t.id, 0) > _ORDINARY_EXTENDED_MAX_MINUTES]
    over_12h = [
        (t, used.get(t.id, 0))
        for t in active_teachers
        if _ORDINARY_BASELINE_MAX_MINUTES < used.get(t.id, 0) <= _ORDINARY_EXTENDED_MAX_MINUTES
    ]
    load_cits = _pick_citations(ctx.ledger.citations, ("art-7", "final-tercera", "art-5"), load_retrieved)
    if over_configured:
        checks.append(AuditCheck(
            id="teacher_load",
            category="teacher_load",
            status="blocking",
            title=f"Carga excede el límite configurado en {len(over_configured)} docente(s)",
            detail="Hay docentes con minutos asignados por encima de su máximo configurado en el borrador; corrige antes de aprobar.",
            affectedCount=len(over_configured),
            items=[
                f"{alias(ctx, t.id)}: {_hours_label(m)} (tope configurado {_hours_label(t.maxWeeklyMinutes)})"
                for t, m in sorted(over_configured, key=lambda pair: (-pair[1], pair[0].id))[:10]
            ],
            citationIds=load_cits,
        ))
    elif over_20h or over_12h:
        flagged = sorted(over_20h + over_12h, key=lambda pair: (-pair[1], pair[0].id))
        items = []
        for t, m in flagged[:10]:
            note = "> 20 h/sem (requiere autorización VRAP)" if m > _ORDINARY_EXTENDED_MAX_MINUTES else "> 12 h/sem (declaración jurada al departamento)"
            items.append(f"{alias(ctx, t.id)}: {_hours_label(m)} · {note}")
        extra_vrap = f" ({len(over_20h)} supera(n) incluso las 20 h/sem: Final TERCERA exige autorización VRAP)" if over_20h else ""
        checks.append(AuditCheck(
            id="teacher_load",
            category="teacher_load",
            status="requires-authorization",
            title=f"{len(flagged)} docente(s) superan las 12 h/sem de referencia",
            detail=(
                "RR 001380-2026-R Art. 7 fija 12 h lectivas/sem para ordinario (TC/DE), ampliables hasta 20 h "
                f"con solicitud al departamento y declaración jurada{extra_vrap}. "
                "Verificar régimen/dedicación real y equivalencia horaria FISI (Art. 8)."
            ),
            affectedCount=len(flagged),
            items=items,
            citationIds=load_cits,
        ))
    else:
        max_assigned = max((used.get(t.id, 0) for t in active_teachers), default=0)
        checks.append(AuditCheck(
            id="teacher_load",
            category="teacher_load",
            status="compliant",
            title="Carga lectiva dentro del tope ordinario (≤ 12 h/sem)",
            detail=(
                f"Carga máxima asignada: {_hours_label(max_assigned)} entre {len(active_teachers)} docente(s) con bloques. "
                "Confirmar dedicación/contrato individual y acuerdo FISI de duración de hora (Art. 8)."
            ),
            affectedCount=0,
            items=[],
            citationIds=_pick_citations(ctx.ledger.citations, ("art-7", "art-5", "art-8"), load_retrieved),
        ))

    sat_raw: list[tuple[str, str, int, int, int, str, int]] = []
    afternoon_raw: list[tuple[str, str, int, int, int, str, int]] = []
    policy_violations = []
    for a in req.assignments:
        sec = sections_by_id.get(a.sectionId)
        course = courses_by_id.get(sec.courseId) if sec else None
        cycle = (course.cycle if course and course.cycle is not None else (sec.cycle if sec else None)) or 0
        cname = (course.name if course else None) or (sec.courseId if sec else a.sectionId)
        sec_lbl = _section_display(sec, a.sectionId)
        day_lbl = _DAY_LABELS.get(a.interval.day, f"Día {a.interval.day}")
        slot_lbl = f"{sec_lbl} · {cname} · {day_lbl} {_fmt_minute(a.interval.startMinute)}–{_fmt_minute(a.interval.endMinute)} ({alias(ctx, a.teacherId)})"
        if a.interval.day == 7:
            policy_violations.append(f"{slot_lbl} · domingo no permitido")
        elif a.interval.day == 6:
            if policy is not None and (not policy.allowSaturday or a.interval.startMinute < 480 or a.interval.endMinute > 780):
                policy_violations.append(f"{slot_lbl} · sábado fuera de política habilitada")
            else:
                sat_raw.append((a.sectionId, f"{sec_lbl} · {cname}", a.interval.day, a.interval.startMinute, a.interval.endMinute, a.teacherId, cycle))
        elif cycle >= 7 and a.interval.startMinute < 18 * 60:
            if policy is not None and (not policy.allowAfternoon or a.interval.startMinute < 14 * 60):
                policy_violations.append(f"{slot_lbl} · ciclo {cycle} en tarde no habilitada")
            else:
                afternoon_raw.append((a.sectionId, f"{sec_lbl} · {cname}", a.interval.day, a.interval.startMinute, a.interval.endMinute, a.teacherId, cycle))

    sat_blocks = [
        f"{lbl} · {_DAY_LABELS.get(day, f'Día {day}')} {_fmt_minute(s)}–{_fmt_minute(e)} ({alias(ctx, tid)})"
        for _sid, lbl, day, s, e, tid, _cyc in _merge_window_blocks(sat_raw)
    ]
    afternoon_blocks = [
        f"{lbl} · {_DAY_LABELS.get(day, f'Día {day}')} {_fmt_minute(s)}–{_fmt_minute(e)} · ciclo {cyc} tarde ({alias(ctx, tid)})"
        for _sid, lbl, day, s, e, tid, cyc in _merge_window_blocks(afternoon_raw)
    ]

    if policy_violations:
        checks.append(AuditCheck(
            id="planning_window",
            category="planning_window",
            status="blocking",
            title=f"Bloques fuera de ventana permitida ({len(policy_violations)})",
            detail="Existen bloques asignados fuera de las ventanas habilitadas por la política local FISI-PLANNING-1.",
            affectedCount=len(policy_violations),
            items=policy_violations[:10],
            citationIds=[],
        ))
    elif sat_blocks or afternoon_blocks:
        parts = []
        if sat_blocks:
            parts.append(f"{len(sat_blocks)} bloque(s) en sábado")
        if afternoon_blocks:
            parts.append(f"{len(afternoon_blocks)} bloque(s) en turno tarde de ciclos VII–X")
        checks.append(AuditCheck(
            id="planning_window",
            category="planning_window",
            status="requires-authorization",
            title="Ventanas horarias excepcionales activas (FISI-PLANNING-1)",
            detail=f"La programación utiliza {' y '.join(parts)}; confirmar visto bueno operativo de la escuela antes de aprobar.",
            affectedCount=len(sat_blocks) + len(afternoon_blocks),
            items=(sat_blocks + afternoon_blocks)[:10],
            citationIds=[],
        ))
    else:
        checks.append(AuditCheck(
            id="planning_window",
            category="planning_window",
            status="compliant",
            title="Sin excepciones de sábado ni tarde en ciclos VII–X",
            detail="Todos los bloques respetan lunes a viernes (ciclos VII–X en turno noche desde las 18:00 según FISI-PLANNING-1).",
            affectedCount=0,
            items=[],
            citationIds=[],
        ))

    thesis_assignments = [
        a for a in req.assignments
        if (sections_by_id.get(a.sectionId) and sections_by_id[a.sectionId].courseId in THESIS_COURSE_IDS)
    ]
    if thesis_assignments:
        has_policy = policy is not None
        thesis_bad = []
        seen_pairs: set[tuple[str, str]] = set()
        for a in thesis_assignments:
            sec = sections_by_id[a.sectionId]
            t = teachers_by_id.get(a.teacherId)
            key = (sec.id, a.teacherId)
            if key in seen_pairs:
                continue
            seen_pairs.add(key)
            if t is None or not is_eligible_for_course(t, sec.courseId, has_policy):
                thesis_bad.append(f"{sec.id} ({sec.courseId}) · {alias(ctx, a.teacherId)} sin habilitación FISI verificada")
        if thesis_bad:
            checks.append(AuditCheck(
                id="thesis_eligibility",
                category="thesis_eligibility",
                status="blocking",
                title=f"Elegibilidad pendiente en cursos de tesis ({len(thesis_bad)})",
                detail="Los cursos de tesis requieren docente con adscripción FISI y calificación sintética válida en FISI-PLANNING-1.",
                affectedCount=len(thesis_bad),
                items=thesis_bad[:8],
                citationIds=[],
            ))
        else:
            checks.append(AuditCheck(
                id="thesis_eligibility",
                category="thesis_eligibility",
                status="compliant",
                title=f"Elegibilidad verificada en tesis ({len(seen_pairs)} sección(es))",
                detail="Los docentes asignados a cursos de tesis cumplen la adscripción FISI exigida por FISI-PLANNING-1.",
                affectedCount=0,
                items=[],
                citationIds=[],
            ))

    adjusted_courses = [
        c for c in req.courses
        if c.deliveryMode == "split" or c.windowConstraint is not None
    ]
    if adjusted_courses:
        adj_items = []
        for c in adjusted_courses[:8]:
            tags = []
            if c.deliveryMode == "split":
                tags.append("sesiones divididas")
            if c.windowConstraint is not None:
                tags.append("franja restringida")
            adj_items.append(f"{c.courseId} · {c.name or c.courseId} ({', '.join(tags)})")
        checks.append(AuditCheck(
            id="delivery_mode",
            category="delivery_mode",
            status="compliant",
            title=f"Ajustes de modalidad o franja aplicados ({len(adjusted_courses)} curso(s))",
            detail="Configuraciones locales de modalidad dividida o restricción horaria por curso verificadas en la propuesta.",
            affectedCount=len(adjusted_courses),
            items=adj_items,
            citationIds=[],
        ))

    rc = getattr(req, "reviewContext", None)
    assigned_teacher_ids = {a.teacherId for a in req.assignments}
    if rc is not None:
        if rc.observations:
            checks.append(AuditCheck(
                id="teacher_review",
                category="teacher_review",
                status="blocking",
                title=f"Observaciones docentes pendientes ({len(rc.observations)})",
                detail=f"Ronda {rc.round}: {len(rc.observations)} docente(s) solicitaron cambios y {len(rc.conformingTeacherIds)} registraron conformidad.",
                affectedCount=len(rc.observations),
                items=[
                    f"{alias(ctx, obs.teacherId)}: {ctx.privacy.pseudonymize_text(obs.observation).strip()[:140]}"
                    for obs in rc.observations[:8]
                ],
                citationIds=[],
            ))
        else:
            conforming_set = set(rc.conformingTeacherIds)
            missing_conf = sorted(assigned_teacher_ids - conforming_set)
            if missing_conf:
                checks.append(AuditCheck(
                    id="teacher_review",
                    category="teacher_review",
                    status="blocking",
                    title=f"Conformidades docentes faltantes ({len(missing_conf)})",
                    detail=(
                        f"Ronda {rc.round}: {len(assigned_teacher_ids) - len(missing_conf)}/{len(assigned_teacher_ids)} "
                        "docentes asignados registraron conformidad."
                    ),
                    affectedCount=len(missing_conf),
                    items=[f"{alias(ctx, tid)} sin respuesta registrada" for tid in missing_conf[:8]],
                    citationIds=[],
                ))
            else:
                conforming_assigned = len(conforming_set & assigned_teacher_ids)
                checks.append(AuditCheck(
                    id="teacher_review",
                    category="teacher_review",
                    status="compliant",
                    title=f"Revisión docente conforme (ronda {rc.round})",
                    detail=f"{conforming_assigned}/{len(assigned_teacher_ids)} docente(s) asignados conformes y 0 observaciones abiertas.",
                    affectedCount=0,
                    items=[],
                    citationIds=[],
                ))
    else:
        checks.append(AuditCheck(
            id="teacher_review",
            category="teacher_review",
            status="requires-authorization",
            title="Revisión docente sin ronda registrada",
            detail="Aún no se registra una ronda de conformidades docentes (Etapa 3); complétala antes de emitir la aprobación final.",
            affectedCount=len(assigned_teacher_ids),
            items=[],
            citationIds=[],
        ))

    gov_cits = _pick_citations(ctx.ledger.citations, ("art-6", "art-25", "art-26", "art-20"), approval_retrieved)
    checks.append(AuditCheck(
        id="governance",
        category="governance",
        status="compliant",
        title="Trámite formal ante Consejo de Facultad",
        detail=(
            "RR 001380-2026-R (Art. 6, Art. 25 y Art. 26): el Director de Departamento eleva el Plan (Anexo II) al Decano "
            "para aprobación por el Consejo de Facultad y publicación de la resolución decanal."
        ),
        affectedCount=0,
        items=[],
        citationIds=gov_cits,
    ))

    referenced_ids: list[str] = []
    for chk in checks:
        for cid in chk.citationIds:
            if cid not in referenced_ids and cid in ctx.ledger.citations:
                referenced_ids.append(cid)
    ordered_citations = {}
    for cid in referenced_ids:
        ordered_citations[cid] = ctx.ledger.citations[cid]
    for cid, cit in ctx.ledger.citations.items():
        if cid not in ordered_citations:
            ordered_citations[cid] = cit
    ctx.ledger.citations = ordered_citations
    top_eight_ids = set(list(ordered_citations.keys())[:8])
    checks = [
        chk.model_copy(update={
            "title": ctx.privacy.pseudonymize_text(chk.title)[:160],
            "detail": ctx.privacy.pseudonymize_text(chk.detail)[:400],
            "items": [ctx.privacy.pseudonymize_text(item)[:200] for item in chk.items[:12]],
            "citationIds": [cid for cid in chk.citationIds if cid in top_eight_ids],
        })
        for chk in checks
    ]

    severity_order = {"blocking": 0, "requires-authorization": 1, "compliant": 2}
    checks.sort(key=lambda chk: severity_order[chk.status])

    blocking_count = sum(1 for c in checks if c.status == "blocking")
    auth_count = sum(1 for c in checks if c.status == "requires-authorization")
    compliant_count = sum(1 for c in checks if c.status == "compliant")
    overall: Literal["compliant", "requires-authorization", "blocking"] = (
        "blocking" if blocking_count > 0
        else "requires-authorization" if auth_count > 0
        else "compliant"
    )

    audit = NormativeAudit(
        overallStatus=overall,
        readyForApproval=(blocking_count == 0),
        checkedTeachers=len(active_teachers),
        checkedSections=total_sections,
        checkedAssignments=len(req.assignments),
        blockingCount=blocking_count,
        authorizationCount=auth_count,
        compliantCount=compliant_count,
        checks=checks,
        disclaimer=_AUDIT_DISCLAIMER,
    )
    ctx.ledger.audit = audit
    return audit.model_dump(mode="json")
