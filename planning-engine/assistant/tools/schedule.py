"""Diagnosis tools: coverage, pending sections and bottlenecks (read-only)."""
from __future__ import annotations

from collections import defaultdict
from typing import TYPE_CHECKING

from pydantic import Field

from assistant.contracts import Strict
from assistant.tools import alias, analysis, assigned_minutes, proposal_of, section_reqs
from advisor_agent import _count_complete_sections
from solver import is_eligible_for_course

if TYPE_CHECKING:
    from assistant.contracts import TurnContext

_ROOM_CODES = ("NO_COMPATIBLE_ROOM", "ROOM_CAPACITY")


class EmptyArgs(Strict):
    pass


class ListPendingArgs(Strict):
    course_id: str | None = Field(default=None, max_length=64)
    limit: int = Field(default=10, ge=1, le=20)


class ExplainPendingArgs(Strict):
    section_id: str = Field(min_length=1, max_length=64)


def get_schedule_summary(ctx: "TurnContext", args: EmptyArgs) -> dict:
    req = proposal_of(ctx)
    names = {c.courseId: (c.name or c.courseId) for c in req.courses}
    by_course: dict[str, list] = defaultdict(list)
    for p in req.pending:
        by_course[p.courseId].append(p)
    top = sorted(by_course.items(), key=lambda kv: (-len(kv[1]), kv[0]))[:8]
    policy = req.planningPolicy
    return {
        "proposalId": req.proposalId,
        "editVersion": req.editVersion,
        "scheduledSessions": len(req.assignments),
        "requiredSessions": len(req.requirements),
        "pendingSessions": len(req.pending),
        "pendingSections": len({p.sectionId for p in req.pending}),
        "completeSections": _count_complete_sections(section_reqs(ctx), req.assignments),
        "totalSections": len(req.sections),
        "teacherCount": len(req.teachers),
        "roomCount": len(req.rooms),
        "policy": {
            "allowAfternoon": bool(policy and policy.allowAfternoon),
            "allowSaturday": bool(policy and policy.allowSaturday),
        } if policy else None,
        "pendingByCourse": [
            {
                "courseId": cid,
                "name": names.get(cid, cid),
                "pendingComponents": len(items),
                "pendingSections": len({p.sectionId for p in items}),
            }
            for cid, items in top
        ],
    }


def list_pending(ctx: "TurnContext", args: ListPendingArgs) -> dict:
    req = proposal_of(ctx)
    names = {c.courseId: (c.name or c.courseId) for c in req.courses}
    by_section: dict[str, list] = defaultdict(list)
    for p in req.pending:
        if args.course_id is None or p.courseId == args.course_id:
            by_section[p.sectionId].append(p)
    items = [
        {
            "sectionId": sid,
            "courseId": ps[0].courseId,
            "courseName": names.get(ps[0].courseId, ps[0].courseId),
            "pendingComponents": len(ps),
            "pendingMinutes": sum(p.durationMinutes for p in ps),
        }
        for sid, ps in sorted(by_section.items())
    ]
    return {
        "courseId": args.course_id,
        "total": len(items),
        "items": items[: args.limit],
        "truncated": len(items) > args.limit,
    }


def explain_pending(ctx: "TurnContext", args: ExplainPendingArgs) -> dict:
    req = proposal_of(ctx)
    section = next((s for s in req.sections if s.id == args.section_id), None)
    if section is None:
        pending_sections = {p.sectionId for p in req.pending}
        of_course = [s for s in req.sections if s.courseId == args.section_id]
        section = next((s for s in of_course if s.id in pending_sections), of_course[0] if of_course else None)
    if section is None:
        return {"found": False, "sectionId": args.section_id}
    course = next((c for c in req.courses if c.courseId == section.courseId), None)
    pending = [p for p in req.pending if p.sectionId == section.id]
    pending_ids = {p.sessionId for p in pending}
    has_policy = req.planningPolicy is not None
    used = assigned_minutes(ctx)
    eligible = [t for t in req.teachers if is_eligible_for_course(t, section.courseId, has_policy)]
    spare = sum(max(0, t.maxWeeklyMinutes - used.get(t.id, 0)) for t in eligible)
    pending_minutes = sum(p.durationMinutes for p in pending)
    active_ids = {t.id for t in req.teachers}
    reference = [rt for rt in req.referenceTeachers if rt.id not in active_ids and section.courseId in rt.courseIds]
    diagnostics = [d for d in req.diagnostics if pending_ids & set(d.sessionIds)]

    reasons: list[str] = []
    if pending:
        if not eligible:
            reasons.append("no_eligible_teacher")
        elif spare < pending_minutes:
            reasons.append("teacher_load")
        policy = req.planningPolicy
        if course is not None and (course.cycle or 0) >= 7 and policy is not None and not policy.allowAfternoon:
            reasons.append("planning_window")
        if course is not None and course.deliveryMode == "continuous" and len(course.weeklySessions) > 1 and sum(
            ws.durationMinutes for ws in course.weeklySessions
        ) >= 240:
            reasons.append("delivery_mode")
        if any(d.code in _ROOM_CODES for d in diagnostics):
            reasons.append("room")
        if not reasons:
            reasons.append("other")
    return {
        "found": True,
        "sectionId": section.id,
        "courseId": section.courseId,
        "courseName": (course.name if course else None) or section.courseId,
        "cycle": course.cycle if course else None,
        "deliveryMode": course.deliveryMode if course else None,
        "capacity": section.capacity,
        "complete": not pending,
        "pendingComponents": [
            {"sessionId": p.sessionId, "durationMinutes": p.durationMinutes} for p in pending
        ],
        "pendingMinutes": pending_minutes,
        "eligibleTeachers": [
            {
                "teacher": alias(ctx, t.id),
                "assignedMinutes": used.get(t.id, 0),
                "maxWeeklyMinutes": t.maxWeeklyMinutes,
                "spareMinutes": max(0, t.maxWeeklyMinutes - used.get(t.id, 0)),
            }
            for t in eligible[:6]
        ],
        "eligibleTeacherCount": len(eligible),
        "spareTeacherMinutes": spare,
        "referenceTeachers": [alias(ctx, rt.id) for rt in reference[:6]],
        "diagnostics": [{"code": d.code, "message": d.message} for d in diagnostics[:5]],
        "reasons": reasons,
    }


def get_bottlenecks(ctx: "TurnContext", args: EmptyArgs) -> dict:
    _summary, bottlenecks, recommendations = analysis(ctx)
    ctx.ledger.bottlenecks = list(bottlenecks)
    return {
        "bottlenecks": [b.model_dump(mode="json") for b in bottlenecks],
        "availableActions": [
            {
                "id": r.id,
                "kind": r.patch.kind,
                "recommendedByDefault": r.recommendedByDefault,
                "impactSummary": r.impactSummary,
            }
            for r in recommendations
        ],
    }


def list_review_observations(ctx: "TurnContext", args: EmptyArgs) -> dict:
    """List teacher review observations with aliases, pseudonymized text and assigned slots."""
    req = proposal_of(ctx)
    rc = getattr(req, "reviewContext", None)
    if rc is None or not rc.observations:
        return {
            "hasReview": False,
            "round": rc.round if rc else None,
            "conformingTeachersCount": len(rc.conformingTeacherIds) if rc else 0,
            "observationCount": 0,
            "observations": [],
        }

    course_names = {c.courseId: (c.name or c.courseId) for c in req.courses}
    section_course = {s.id: s.courseId for s in req.sections}
    teachers_by_id = {t.id: t for t in req.teachers}
    used = assigned_minutes(ctx)
    slots_by_teacher: dict[str, list[dict]] = defaultdict(list)
    for a in req.assignments:
        cid = section_course.get(a.sectionId, "")
        slots_by_teacher[a.teacherId].append({
            "courseId": cid,
            "courseName": course_names.get(cid, cid),
            "sectionId": a.sectionId,
            "day": a.interval.day,
            "startMinute": a.interval.startMinute,
            "endMinute": a.interval.endMinute,
        })
    for slots in slots_by_teacher.values():
        slots.sort(key=lambda s: (s["day"], s["startMinute"], s["sectionId"]))

    items = []
    for obs in rc.observations:
        teacher = teachers_by_id.get(obs.teacherId)
        items.append({
            "teacher": alias(ctx, obs.teacherId),
            "observation": ctx.privacy.pseudonymize_text(obs.observation),
            "assignedMinutes": used.get(obs.teacherId, 0),
            "maxWeeklyMinutes": teacher.maxWeeklyMinutes if teacher else None,
            "assignedSlots": slots_by_teacher.get(obs.teacherId, [])[:8],
        })
    return {
        "hasReview": True,
        "round": rc.round,
        "conformingTeachersCount": len(rc.conformingTeacherIds),
        "observationCount": len(items),
        "observations": items,
    }
