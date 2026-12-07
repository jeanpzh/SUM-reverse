"""Entity tools: teachers (aliases only), courses, sections and rooms (read-only)."""
from __future__ import annotations

import difflib
from collections import defaultdict
from typing import TYPE_CHECKING

from pydantic import Field

from assistant.contracts import (
    Clarification,
    ClarificationCandidate,
    EntityKind,
    EntityRef,
    Strict,
    ToolRejected,
)
from assistant.privacy import fold
from assistant.tools import REFERENCE_DEFAULT_MAX_MINUTES, alias, assigned_minutes, proposal_of
from solver import is_eligible_for_course

if TYPE_CHECKING:
    from assistant.contracts import TurnContext


class SearchEntitiesArgs(Strict):
    kind: EntityKind
    query: str | None = Field(default=None, max_length=120)
    only_pending: bool = False
    include_reference: bool = True
    limit: int = Field(default=5, ge=1, le=8)


class GetTeacherArgs(Strict):
    alias: str = Field(min_length=1, max_length=40)


class GetCourseArgs(Strict):
    course_id: str = Field(min_length=1, max_length=64)


class FindEligibleTeachersArgs(Strict):
    course_id: str = Field(min_length=1, max_length=64)
    min_free_minutes: int | None = Field(default=None, ge=0, le=2400)
    include_reference: bool = True
    exclude_assigned: bool = False
    limit: int = Field(default=5, ge=1, le=8)


class GetRoomUsageArgs(Strict):
    room_id: str = Field(min_length=1, max_length=64)


def _focus(ctx: "TurnContext", kind: EntityKind, real_id: str) -> None:
    ref = EntityRef(kind=kind, id=real_id)
    if ref not in ctx.ledger.focusedEntities:
        ctx.ledger.focusedEntities.append(ref)


def _clarify(ctx: "TurnContext", teacher_ids: list[str]) -> list[dict]:
    ids = list(dict.fromkeys(teacher_ids))[:6]
    ctx.ledger.clarification = Clarification(
        question="¿A qué docente te refieres?",
        candidates=[ClarificationCandidate(kind="teacher", id=t_id, label=alias(ctx, t_id)) for t_id in ids],
    )
    return [{"teacher": alias(ctx, t_id)} for t_id in ids]


def _text_match(query: str, *fields: str | None) -> bool:
    q = fold(query).strip()
    if not q:
        return True
    hay = [fold(f) for f in fields if f]
    if any(q in h for h in hay):
        return True
    q_tokens = [t for t in q.split() if len(t) >= 4]
    if not q_tokens:
        return False
    words = {w for h in hay for w in h.replace("-", " ").split() if len(w) >= 4}
    return all(
        any(w.startswith(t) or difflib.SequenceMatcher(None, t, w).ratio() >= 0.85 for w in words)
        for t in q_tokens
    )


def _pending_by_course(req) -> dict[str, list]:
    out: dict[str, list] = defaultdict(list)
    for p in req.pending:
        out[p.courseId].append(p)
    return out


def _teacher_row(ctx: "TurnContext", t_id: str) -> dict:
    req = proposal_of(ctx)
    used = assigned_minutes(ctx)
    pending = _pending_by_course(req)
    draft = next((t for t in req.teachers if t.id == t_id), None)
    if draft is not None:
        courses = list(draft.courseIds)
        return {
            "teacher": alias(ctx, t_id),
            "inReferenceOnly": False,
            "assignedMinutes": used.get(t_id, 0),
            "maxWeeklyMinutes": draft.maxWeeklyMinutes,
            "spareMinutes": max(0, draft.maxWeeklyMinutes - used.get(t_id, 0)),
            "courseIds": courses,
            "pendingCourseIds": [c for c in courses if c in pending],
        }
    ref = next(rt for rt in req.referenceTeachers if rt.id == t_id)
    courses = list(ref.courseIds)
    return {
        "teacher": alias(ctx, t_id),
        "inReferenceOnly": True,
        "assignedMinutes": 0,
        "maxWeeklyMinutes": None,
        "spareMinutes": None,
        "courseIds": courses,
        "pendingCourseIds": [c for c in courses if c in pending],
    }


def _teacher_pool(req, include_reference: bool) -> list[str]:
    ids = [t.id for t in req.teachers]
    if include_reference:
        active = set(ids)
        ids += [rt.id for rt in req.referenceTeachers if rt.id not in active]
    return ids


def search_entities(ctx: "TurnContext", args: SearchEntitiesArgs) -> dict:
    req = proposal_of(ctx)
    pending = _pending_by_course(req)
    query = (args.query or "").strip()

    if args.kind == "teacher":
        pool = _teacher_pool(req, args.include_reference)
        if query:
            matched = [t for t in ctx.privacy.match_teachers(query) if t in pool]
        else:
            matched = pool
        if args.only_pending:
            matched = [t for t in matched if _teacher_row(ctx, t)["pendingCourseIds"]]
        if query and len(matched) >= 2:
            return {"kind": "teacher", "ambiguous": True, "candidates": _clarify(ctx, matched), "total": len(matched)}
        items = [_teacher_row(ctx, t) for t in matched[: args.limit]]
        if query and len(matched) == 1:
            _focus(ctx, "teacher", matched[0])
        return {"kind": "teacher", "ambiguous": False, "items": items, "total": len(matched)}

    if args.kind == "course":
        sections_by_course: dict[str, int] = defaultdict(int)
        for s in req.sections:
            sections_by_course[s.courseId] += 1
        found = [
            c for c in req.courses
            if (not query or _text_match(query, c.courseId, c.name))
            and (not args.only_pending or c.courseId in pending)
        ]
        items = [
            {
                "courseId": c.courseId,
                "name": c.name or c.courseId,
                "cycle": c.cycle,
                "deliveryMode": c.deliveryMode,
                "sectionCount": sections_by_course.get(c.courseId, 0),
                "pendingComponents": len(pending.get(c.courseId, [])),
                "pendingSections": len({p.sectionId for p in pending.get(c.courseId, [])}),
            }
            for c in found[: args.limit]
        ]
        if query and len(found) == 1:
            _focus(ctx, "course", found[0].courseId)
        return {"kind": "course", "items": items, "total": len(found)}

    if args.kind == "section":
        names = {c.courseId: (c.name or c.courseId) for c in req.courses}
        pending_secs: dict[str, int] = defaultdict(int)
        for p in req.pending:
            pending_secs[p.sectionId] += 1
        found = [
            s for s in req.sections
            if (not query or _text_match(query, s.id, s.courseId, names.get(s.courseId)))
            and (not args.only_pending or s.id in pending_secs)
        ]
        items = [
            {
                "sectionId": s.id,
                "courseId": s.courseId,
                "courseName": names.get(s.courseId, s.courseId),
                "ordinal": s.ordinal,
                "capacity": s.capacity,
                "pendingComponents": pending_secs.get(s.id, 0),
                "complete": s.id not in pending_secs,
            }
            for s in found[: args.limit]
        ]
        if query and len(found) == 1:
            _focus(ctx, "section", found[0].id)
        return {"kind": "section", "items": items, "total": len(found)}

    rows: list[dict] = []
    room_ids = {r.id for r in req.rooms}
    for r in req.rooms:
        if not query or _text_match(query, r.id, r.name):
            rows.append({"roomId": r.id, "name": r.name or r.id, "capacity": r.capacity, "kind": r.kind, "inReferenceOnly": False})
    if args.include_reference:
        for rr in req.referenceRooms:
            if rr.id not in room_ids and (not query or _text_match(query, rr.id, rr.name)):
                rows.append({"roomId": rr.id, "name": rr.name, "capacity": rr.capacity, "kind": rr.kind, "inReferenceOnly": True})
    if query and len(rows) == 1:
        _focus(ctx, "room", rows[0]["roomId"])
    return {"kind": "room", "items": rows[: args.limit], "total": len(rows)}


def _resolve_teacher(ctx: "TurnContext", token: str) -> str | dict:
    candidates_fn = getattr(ctx.privacy, "ambiguous_candidates", None)
    ambiguous = candidates_fn(token) if candidates_fn else []
    if len(ambiguous) >= 2:
        return {"ambiguous": True, "candidates": _clarify(ctx, ambiguous)}
    t_id = ctx.privacy.resolve_alias(token)
    if t_id is None:
        raise ToolRejected("invalid_args", "Alias de docente desconocido.")
    return t_id


def get_teacher(ctx: "TurnContext", args: GetTeacherArgs) -> dict:
    req = proposal_of(ctx)
    resolved = _resolve_teacher(ctx, args.alias)
    if isinstance(resolved, dict):
        return resolved
    if resolved not in _teacher_pool(req, True):
        raise ToolRejected("invalid_args", "Alias de docente desconocido.")
    row = _teacher_row(ctx, resolved)
    names = {c.courseId: (c.name or c.courseId) for c in req.courses}
    pending = _pending_by_course(req)
    section_course = {s.id: s.courseId for s in req.sections}
    own = [a for a in req.assignments if a.teacherId == resolved]
    draft = next((t for t in req.teachers if t.id == resolved), None)
    available = sum(i.endMinute - i.startMinute for i in draft.availability) if draft else None
    _focus(ctx, "teacher", resolved)
    return {
        **row,
        "courses": [
            {
                "courseId": cid,
                "name": names.get(cid, cid),
                "pendingComponents": len(pending.get(cid, [])),
                "pendingMinutes": sum(p.durationMinutes for p in pending.get(cid, [])),
            }
            for cid in row["courseIds"]
        ],
        "assignedSessions": len(own),
        "assignedSections": sorted({a.sectionId for a in own}),
        "assignedCourseIds": sorted({section_course.get(a.sectionId, "") for a in own} - {""}),
        "availabilityMinutes": available,
        "availabilityDays": sorted({i.day for i in draft.availability}) if draft else [],
        "category": draft.category if draft else None,
        "referenceDefaultMaxMinutes": REFERENCE_DEFAULT_MAX_MINUTES if draft is None else None,
    }


def _assigned_teacher_ids(req, course_id: str) -> set[str]:
    sections = {section.id for section in req.sections if section.courseId == course_id}
    return {assignment.teacherId for assignment in req.assignments if assignment.sectionId in sections}


def get_course(ctx: "TurnContext", args: GetCourseArgs) -> dict:
    req = proposal_of(ctx)
    course = next((c for c in req.courses if c.courseId == args.course_id), None)
    if course is None:
        return {"found": False, "courseId": args.course_id}
    has_policy = req.planningPolicy is not None
    used = assigned_minutes(ctx)
    pending = [p for p in req.pending if p.courseId == course.courseId]
    pending_by_section: dict[str, int] = defaultdict(int)
    for p in pending:
        pending_by_section[p.sectionId] += 1
    eligible = [t for t in req.teachers if is_eligible_for_course(t, course.courseId, has_policy)]
    active = {t.id for t in req.teachers}
    reference = [rt for rt in req.referenceTeachers if rt.id not in active and course.courseId in rt.courseIds]
    assigned = _assigned_teacher_ids(req, course.courseId)
    _focus(ctx, "course", course.courseId)
    return {
        "found": True,
        "courseId": course.courseId,
        "name": course.name or course.courseId,
        "cycle": course.cycle,
        "deliveryMode": course.deliveryMode,
        "estimatedDemand": course.estimatedDemand,
        "weeklySessions": [{"type": ws.type, "durationMinutes": ws.durationMinutes} for ws in course.weeklySessions],
        "sections": [
            {"sectionId": s.id, "pendingComponents": pending_by_section.get(s.id, 0), "complete": s.id not in pending_by_section}
            for s in req.sections if s.courseId == course.courseId
        ],
        "pendingComponents": len(pending),
        "pendingMinutes": sum(p.durationMinutes for p in pending),
        "assignedTeacherCount": len(assigned),
        "assignedTeachers": [alias(ctx, teacher_id) for teacher_id in sorted(assigned)[:5]],
        "eligibleTeachers": [
            {"teacher": alias(ctx, t.id), "spareMinutes": max(0, t.maxWeeklyMinutes - used.get(t.id, 0)), "maxWeeklyMinutes": t.maxWeeklyMinutes}
            for t in eligible[:6]
        ],
        "eligibleTeacherCount": len(eligible),
        "spareTeacherMinutes": sum(max(0, t.maxWeeklyMinutes - used.get(t.id, 0)) for t in eligible),
        "referenceTeachers": [alias(ctx, rt.id) for rt in reference[:6]],
    }


def find_eligible_teachers(ctx: "TurnContext", args: FindEligibleTeachersArgs) -> dict:
    req = proposal_of(ctx)
    if not any(c.courseId == args.course_id for c in req.courses):
        return {"found": False, "courseId": args.course_id, "items": []}
    has_policy = req.planningPolicy is not None
    used = assigned_minutes(ctx)
    assigned = _assigned_teacher_ids(req, args.course_id)
    excluded = assigned if args.exclude_assigned else set()
    rows: list[dict] = []
    for t in req.teachers:
        if t.id in excluded or not is_eligible_for_course(t, args.course_id, has_policy):
            continue
        spare = max(0, t.maxWeeklyMinutes - used.get(t.id, 0))
        if args.min_free_minutes is not None and spare < args.min_free_minutes:
            continue
        rows.append({"teacher": alias(ctx, t.id), "inReferenceOnly": False, "spareMinutes": spare,
                     "assignedMinutes": used.get(t.id, 0), "maxWeeklyMinutes": t.maxWeeklyMinutes})
    rows.sort(key=lambda r: -r["spareMinutes"])
    if args.include_reference:
        active = {t.id for t in req.teachers}
        for rt in req.referenceTeachers:
            if rt.id in active or rt.id in excluded or args.course_id not in rt.courseIds:
                continue
            if args.min_free_minutes is not None and REFERENCE_DEFAULT_MAX_MINUTES < args.min_free_minutes:
                continue
            rows.append({"teacher": alias(ctx, rt.id), "inReferenceOnly": True, "spareMinutes": REFERENCE_DEFAULT_MAX_MINUTES,
                         "assignedMinutes": 0, "maxWeeklyMinutes": None, "assumedDefault": True})
    _focus(ctx, "course", args.course_id)
    return {
        "found": True, "courseId": args.course_id,
        "assignedTeachers": [alias(ctx, teacher_id) for teacher_id in sorted(assigned)[:8]],
        "items": rows[: args.limit], "total": len(rows),
    }


def get_room_usage(ctx: "TurnContext", args: GetRoomUsageArgs) -> dict:
    req = proposal_of(ctx)
    room = next((r for r in req.rooms if r.id == args.room_id), None)
    if room is None:
        ref = next((r for r in req.referenceRooms if r.id == args.room_id), None)
        if ref is None:
            return {"found": False, "roomId": args.room_id}
        _focus(ctx, "room", ref.id)
        return {"found": True, "roomId": ref.id, "name": ref.name, "capacity": ref.capacity, "kind": ref.kind,
                "inReferenceOnly": True, "usedMinutes": 0, "assignedSessions": 0, "minutesByDay": {}}
    own = [a for a in req.assignments if a.roomId == room.id]
    by_day: dict[str, int] = defaultdict(int)
    for a in own:
        by_day[str(a.interval.day)] += a.interval.endMinute - a.interval.startMinute
    available = sum(i.endMinute - i.startMinute for i in room.availability)
    used = sum(by_day.values())
    _focus(ctx, "room", room.id)
    return {
        "found": True,
        "roomId": room.id,
        "name": room.name or room.id,
        "capacity": room.capacity,
        "kind": room.kind,
        "inReferenceOnly": False,
        "usedMinutes": used,
        "availableMinutes": available,
        "occupancy": round(used / available, 3) if available else None,
        "assignedSessions": len(own),
        "minutesByDay": dict(sorted(by_day.items())),
    }

