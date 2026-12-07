from __future__ import annotations

import math
import time
from collections import defaultdict
from functools import lru_cache
from typing import Literal
from ortools.sat.python import cp_model

from models import (
    AssignmentOutput,
    CourseInput,
    CourseWindowConstraint,
    DiagnosticOutput,
    PlanningPolicyInput,
    RequiredSessionInput,
    RoomInput,
    SectionInput,
    SolveScheduleRequest,
    SolveScheduleResponse,
    TeacherInput,
    TimeInterval,
)

THESIS_COURSE_IDS = {
    "20118081",
    "20118091",
    "20118101",
}


def availability_covers(
    availability: list[TimeInterval], day: int, start: int, end: int
) -> bool:
    covered = start
    day_windows = sorted(
        (w for w in availability if w.day == day), key=lambda w: w.startMinute
    )
    for w in day_windows:
        if w.endMinute <= covered:
            continue
        if w.startMinute > covered:
            return False
        covered = max(covered, w.endMinute)
        if covered >= end:
            return True
    return False


def is_eligible_for_course(
    teacher: TeacherInput, course_id: str, has_planning_policy: bool
) -> bool:
    if course_id not in teacher.courseIds:
        return False
    if course_id not in THESIS_COURSE_IDS or not has_planning_policy:
        return True
    return (
        teacher.facultyId == "FISI"
        and teacher.qualificationSource == "synthetic"
    )


def planning_time_rank(
    cycle: int | None,
    start: int,
    day: int,
    duration: int,
    policy: PlanningPolicyInput | None,
) -> int | None:
    if policy is None:
        return 0
    senior = (cycle or 0) >= 7
    if day == 7:
        return None
    if day == 6:
        if policy.allowSaturday and start >= 8 * 60 and start + duration <= 13 * 60:
            return 2 if senior else 1
        return None
    if day < 1 or day > 5 or start + duration > 22 * 60:
        return None
    if senior:
        if start >= 18 * 60 and start < 22 * 60:
            return 0
        if policy.allowAfternoon and start >= 14 * 60 and start < 22 * 60:
            return 1
        return None
    return 0 if (start >= 8 * 60 and start < 22 * 60) else None


def intervals_overlap(
    day_a: int, start_a: int, end_a: int, day_b: int, start_b: int, end_b: int
) -> bool:
    return day_a == day_b and start_a < end_b and start_b < end_a


def _merge_availability(availability: list[TimeInterval]) -> tuple[tuple[int, int, int], ...]:
    merged: list[tuple[int, int, int]] = []
    for w in sorted(availability, key=lambda w: (w.day, w.startMinute)):
        if merged and merged[-1][0] == w.day and merged[-1][2] >= w.startMinute:
            d, start, end = merged[-1]
            merged[-1] = (d, start, max(end, w.endMinute))
        else:
            merged.append((w.day, w.startMinute, w.endMinute))
    return tuple(merged)


def _window_constraint_key(
    wc: CourseWindowConstraint | None,
) -> tuple[tuple[int, ...] | None, int | None, int | None]:
    if wc is None:
        return (None, None, None)
    days = tuple(sorted(set(wc.allowedDays))) if wc.allowedDays is not None else None
    return (days, wc.minStartMinute, wc.maxEndMinute)


def _interval_matches_window_constraint(
    wc_key: tuple[tuple[int, ...] | None, int | None, int | None],
    day: int,
    start: int,
    end: int,
) -> bool:
    allowed_days, min_start, max_end = wc_key
    if allowed_days is not None and day not in allowed_days:
        return False
    if min_start is not None and start < min_start:
        return False
    if max_end is not None and end > max_end:
        return False
    return True


def _calendar_day_masks(calendar: tuple[tuple[int, int, int], ...], step: int) -> dict[int, int]:
    masks: dict[int, int] = {}
    for d, start, end in calendar:
        b_start = start // step
        b_end = end // step
        if b_end > b_start:
            masks[d] = masks.get(d, 0) | (((1 << (b_end - b_start)) - 1) << b_start)
    return masks


def solve_academic_schedule(req: SolveScheduleRequest) -> SolveScheduleResponse:
    deadline = time.monotonic() + req.maxTimeSeconds
    incumbent: list[AssignmentOutput] = []
    incumbent_visits = 0

    def generation_timeout() -> SolveScheduleResponse:
        complete = len(incumbent) == len(req.requirements)
        inc_ids = {a.id for a in incumbent}
        return SolveScheduleResponse(
            status="complete" if complete else "search-limit",
            assignments=incumbent,
            exploredCandidates=0,
            candidateVisits=incumbent_visits,
            backtracks=0,
            limitReason=None if complete else "time",
            diagnostics=[
                DiagnosticOutput(
                    code="COMPLETE" if complete else "SEARCH_LIMIT",
                    message=(
                        "Construcción factible completa"
                        if complete
                        else "Se agotó el presupuesto durante la preparación CP-SAT; se conserva el mejor horario factible"
                    ),
                    sessionIds=[r.id for r in req.requirements if r.id not in inc_ids],
                )
            ],
        )

    courses_by_id: dict[str, CourseInput] = {c.courseId: c for c in req.courses}
    sections_by_id: dict[str, SectionInput] = {s.id: s for s in req.sections}
    sections_by_course: dict[str, list[SectionInput]] = defaultdict(list)
    for s in req.sections:
        sections_by_course[s.courseId].append(s)

    reqs_by_section: dict[str, list[RequiredSessionInput]] = defaultdict(list)
    reqs_by_course: dict[str, list[RequiredSessionInput]] = defaultdict(list)
    for r in req.requirements:
        reqs_by_section[r.sectionId].append(r)
        reqs_by_course[r.courseId].append(r)
    for s_reqs in reqs_by_section.values():
        if len(s_reqs) > 1:
            s_reqs.sort(key=lambda r: r.order)

    has_policy = req.planningPolicy is not None
    teachers_by_id = {t.id: t for t in req.teachers}
    teacher_limits: dict[tuple[str, str], int] = {}
    teachers_by_course: dict[str, list[TeacherInput]] = defaultdict(list)
    has_any_preferences = False
    for t in req.teachers:
        if t.preferences:
            has_any_preferences = True
        for lim in t.sectionLimits or ():
            teacher_limits[(t.id, lim.courseId)] = lim.maxSections
        for cid in t.courseIds:
            if cid in courses_by_id and is_eligible_for_course(t, cid, has_policy):
                teachers_by_course[cid].append(t)

    bucket_minutes = math.gcd(30, req.startStepMinutes)
    for w in req.windows:
        bucket_minutes = math.gcd(bucket_minutes, w.startMinute)
        bucket_minutes = math.gcd(bucket_minutes, w.endMinute)
    for r in req.requirements:
        bucket_minutes = math.gcd(bucket_minutes, r.durationMinutes)
    if req.preserveExistingAssignments and req.existingAssignments:
        for existing in req.existingAssignments:
            bucket_minutes = math.gcd(bucket_minutes, existing.interval.startMinute)
            bucket_minutes = math.gcd(bucket_minutes, existing.interval.endMinute)
    avail_step = bucket_minutes
    for res in (*req.teachers, *req.rooms):
        for w in res.availability:
            avail_step = math.gcd(avail_step, w.startMinute)
            avail_step = math.gcd(avail_step, w.endMinute)

    # Pre-merge calendars and precompute exact bitmasks per day.
    windows_calendar = _merge_availability(req.windows)
    course_wc_keys: dict[str, tuple[tuple[int, ...] | None, int | None, int | None]] = {
        c.courseId: _window_constraint_key(c.windowConstraint) for c in req.courses
    }
    rooms_by_id = {r.id: r for r in req.rooms}
    availability_keys: dict[tuple[str, str], tuple[tuple[int, int, int], ...]] = {}
    avail_day_masks: dict[tuple[str, str], dict[int, int]] = {}
    pref_calendars: dict[str, tuple[tuple[int, int, int], ...]] = {}
    for kind, resources in (("teacher", req.teachers), ("room", req.rooms)):
        for resource in resources:
            cal = _merge_availability(resource.availability)
            availability_keys[(kind, resource.id)] = cal
            avail_day_masks[(kind, resource.id)] = _calendar_day_masks(cal, avail_step)
            if kind == "teacher" and resource.preferences:
                pref_calendars[resource.id] = _merge_availability(resource.preferences)

    @lru_cache(maxsize=None)
    def covers_calendar(calendar: tuple[tuple[int, int, int], ...], day: int, start: int, end: int) -> bool:
        return any(d == day and begin <= start and end <= finish for d, begin, finish in calendar)

    def covers(kind: str, resource_id: str, day: int, start: int, end: int) -> bool:
        dmask = avail_day_masks[(kind, resource_id)].get(day, 0)
        if not dmask:
            return False
        b_start = start // avail_step
        b_len = (end - start) // avail_step
        req_mask = ((1 << b_len) - 1) << b_start
        return (dmask & req_mask) == req_mask

    @lru_cache(maxsize=None)
    def slots_for(
        senior: bool,
        duration: int,
        wc_key: tuple[tuple[int, ...] | None, int | None, int | None] = (None, None, None),
    ) -> tuple[tuple[int, int, int], ...]:
        cycle_rep = 7 if senior else 1
        allowed_days, min_start, max_end = wc_key
        slots = set()
        for w in req.windows:
            if allowed_days is not None and w.day not in allowed_days:
                continue
            for start in range(w.startMinute, w.endMinute - duration + 1, req.startStepMinutes):
                if min_start is not None and start < min_start:
                    continue
                if max_end is not None and start + duration > max_end:
                    continue
                rank = planning_time_rank(cycle_rep, start, w.day, duration, req.planningPolicy)
                if rank is not None:
                    slots.add((rank, w.day, start))
        by_day: dict[int, list[tuple[int, int, int]]] = defaultdict(list)
        for slot in sorted(slots):
            by_day[slot[1]].append(slot)
        max_len = max((len(v) for v in by_day.values()), default=0)
        ordered_days = sorted(by_day)
        return tuple(
            by_day[day][i]
            for i in range(max_len)
            for day in ordered_days
            if i < len(by_day[day])
        )

    preserved_sids: set[str] = set()
    preserved_by_section: dict[str, list[AssignmentOutput]] = {}
    preserved_occupied: dict[tuple, int] = defaultdict(int)
    preserved_loads: dict[str, int] = defaultdict(int)
    preserved_course_counts: dict[tuple[str, str], int] = defaultdict(int)
    if req.preserveExistingAssignments and req.existingAssignments:
        existing_by_section: dict[str, list[AssignmentOutput]] = defaultdict(list)
        for item in req.existingAssignments:
            existing_by_section[item.sectionId].append(item)

        priority_teachers = set(req.priorityPreserveTeacherIds or ())
        ordered_existing_sids = sorted(
            existing_by_section,
            key=lambda s: (0 if existing_by_section[s][0].teacherId in priority_teachers else 1, s),
        )
        for sid in ordered_existing_sids:
            sec = sections_by_id.get(sid)
            if sec is None:
                continue
            course = courses_by_id.get(sec.courseId)
            s_reqs = reqs_by_section.get(sid)
            if course is None or not s_reqs:
                continue
            items = existing_by_section[sid]
            by_req_id = {a.id: a for a in items}
            if len(items) != len(s_reqs) or len(by_req_id) != len(s_reqs):
                continue
            ordered_placed: list[AssignmentOutput] = []
            valid_section = True
            for r in s_reqs:
                a = by_req_id.get(r.id)
                if a is None or a.sectionId != sid or (a.interval.endMinute - a.interval.startMinute) != r.durationMinutes:
                    valid_section = False
                    break
                ordered_placed.append(a)
            if not valid_section:
                continue

            tid = ordered_placed[0].teacherId
            if any(a.teacherId != tid for a in ordered_placed):
                continue
            teacher = teachers_by_id.get(tid)
            if teacher is None or not is_eligible_for_course(teacher, sec.courseId, has_policy):
                continue

            sec_duration = sum(r.durationMinutes for r in s_reqs)
            if preserved_loads[tid] + sec_duration > teacher.maxWeeklyMinutes:
                continue
            lim = teacher_limits.get((tid, sec.courseId))
            if lim is not None and preserved_course_counts[(tid, sec.courseId)] + 1 > lim:
                continue

            wc_key = course_wc_keys.get(sec.courseId, (None, None, None))
            if course.deliveryMode != "split" and len(ordered_placed) > 1:
                first_w = ordered_placed[0].interval
                for idx_p in range(1, len(ordered_placed)):
                    prev_w = ordered_placed[idx_p - 1].interval
                    cur_w = ordered_placed[idx_p].interval
                    if cur_w.day != first_w.day or cur_w.startMinute != prev_w.endMinute:
                        valid_section = False
                        break
                if not valid_section:
                    continue
                if planning_time_rank(course.cycle, first_w.startMinute, first_w.day, sec_duration, req.planningPolicy) is None:
                    continue

            cohort = (sec.cycle, sec.ordinal) if has_policy and sec.cycle is not None and sec.ordinal is not None else None
            local_occ: dict[tuple, int] = defaultdict(int)
            for r, a in zip(s_reqs, ordered_placed):
                w = a.interval
                dur = w.endMinute - w.startMinute
                if not covers_calendar(windows_calendar, w.day, w.startMinute, w.endMinute):
                    valid_section = False
                    break
                if not _interval_matches_window_constraint(wc_key, w.day, w.startMinute, w.endMinute):
                    valid_section = False
                    break
                if planning_time_rank(course.cycle, w.startMinute, w.day, dur, req.planningPolicy) is None:
                    valid_section = False
                    break
                if not covers("teacher", tid, w.day, w.startMinute, w.endMinute):
                    valid_section = False
                    break
                room = rooms_by_id.get(a.roomId)
                if room is None or room.capacity < sec.capacity:
                    valid_section = False
                    break
                if has_policy and r.type == "L" and room.kind != "laboratory":
                    valid_section = False
                    break
                if not covers("room", room.id, w.day, w.startMinute, w.endMinute):
                    valid_section = False
                    break
                b_start = w.startMinute // bucket_minutes
                b_len = dur // bucket_minutes
                mask = ((1 << b_len) - 1) << b_start
                keys = [("teacher", tid, w.day), ("room", room.id, w.day)]
                if cohort is not None:
                    keys.append(("cohort", cohort, w.day))
                if any((preserved_occupied[k] | local_occ[k]) & mask for k in keys):
                    valid_section = False
                    break
                for k in keys:
                    local_occ[k] |= mask
            if not valid_section:
                continue

            preserved_sids.add(sid)
            preserved_by_section[sid] = [
                AssignmentOutput(
                    id=r.id,
                    sectionId=sid,
                    teacherId=tid,
                    roomId=a.roomId,
                    interval=TimeInterval(day=a.interval.day, startMinute=a.interval.startMinute, endMinute=a.interval.endMinute),
                    sessionType=r.type,
                )
                for r, a in zip(s_reqs, ordered_placed)
            ]
            preserved_loads[tid] += sec_duration
            preserved_course_counts[(tid, sec.courseId)] += 1
            for k, mask in local_occ.items():
                preserved_occupied[k] |= mask

    precheck_diagnostics: list[DiagnosticOutput] = []
    excluded_sections: set[str] = set()

    for course in req.courses:
        if time.monotonic() >= deadline:
            return generation_timeout()
        c_sections = sections_by_course.get(course.courseId)
        if not c_sections:
            continue
        c_reqs = reqs_by_course[course.courseId]
        eligible_teachers = teachers_by_course.get(course.courseId, [])
        minutes = sum(ws.durationMinutes for ws in course.weeklySessions)

        def exclude_secs(sec_ids: list[str], code: str, message: str) -> None:
            if not sec_ids:
                return
            excluded_sections.update(sec_ids)
            s_set = set(sec_ids)
            precheck_diagnostics.append(
                DiagnosticOutput(
                    code=code,
                    message=message,
                    sessionIds=[r.id for r in c_reqs if r.sectionId in s_set],
                )
            )

        if not eligible_teachers:
            exclude_secs(
                [s.id for s in c_sections],
                "NO_QUALIFIED_TEACHER",
                f"{course.courseId} requiere {len(c_sections)} secciones de {minutes} min; hay 0 docentes habilitados",
            )
            continue

        senior = (course.cycle or 0) >= 7
        for sec in c_sections:
            if sec.id in excluded_sections:
                continue
            s_reqs = reqs_by_section[sec.id]
            has_rooms = all(
                any(
                    rm.capacity >= sec.capacity
                    and (not has_policy or r.type != "L" or rm.kind == "laboratory")
                    for rm in req.rooms
                )
                for r in s_reqs
            )
            if not has_rooms:
                exclude_secs(
                    [sec.id],
                    "NO_COMPATIBLE_ROOM",
                    f"{course.courseId}, sección {sec.id}: 0 ambientes compatibles para {sec.capacity} plazas y los tipos requeridos",
                )
                continue
            blocks = (
                [r.durationMinutes for r in s_reqs]
                if course.deliveryMode == "split"
                else [minutes]
            )
            wc_key = course_wc_keys[course.courseId]
            has_window = all(bool(slots_for(senior, dur, wc_key)) for dur in blocks)
            if not has_window and sec.id not in preserved_sids:
                b_str = "/".join(str(b) for b in blocks)
                exclude_secs(
                    [sec.id],
                    "NO_SCHEDULING_WINDOW",
                    f"{course.courseId}, sección {sec.id}: 0 franjas para bloques de {b_str} min",
                )

        viable_sections = [s for s in c_sections if s.id not in excluded_sections]
        if not viable_sections:
            continue

        total_cap = 0
        for t in eligible_teachers:
            cap_limit = teacher_limits.get((t.id, course.courseId))
            by_mins = t.maxWeeklyMinutes // minutes if minutes > 0 else len(viable_sections)
            total_cap += (
                min(by_mins, cap_limit)
                if cap_limit is not None
                else min(by_mins, len(viable_sections))
            )

        if total_cap < len(viable_sections):
            avail_sum = sum(t.maxWeeklyMinutes for t in eligible_teachers)
            preserved_viable = [s for s in viable_sections if s.id in preserved_sids]
            other_viable = [s for s in viable_sections if s.id not in preserved_sids]
            ordered_viable = preserved_viable + other_viable
            exclude_secs(
                [s.id for s in ordered_viable[total_cap:]],
                "TEACHER_CAPACITY_SHORTFALL",
                f"{course.courseId} requiere {len(viable_sections)} secciones de {minutes} min; los docentes habilitados cubren {total_cap} ({avail_sum} min disponibles)",
            )

    @lru_cache(maxsize=None)
    def compatible_rooms_static(capacity: int, session_type: str | None) -> tuple[RoomInput, ...]:
        need_lab = has_policy and session_type == "L"
        return tuple(
            r for r in req.rooms
            if r.capacity >= capacity and (not need_lab or r.kind == "laboratory")
        )

    @lru_cache(maxsize=None)
    def rooms_for(capacity: int, session_type: str | None, day: int, start: int, end: int) -> tuple[RoomInput, ...]:
        b_start = start // avail_step
        b_len = (end - start) // avail_step
        req_mask = ((1 << b_len) - 1) << b_start
        return tuple(
            r for r in compatible_rooms_static(capacity, session_type)
            if (avail_day_masks[("room", r.id)].get(day, 0) & req_mask) == req_mask
        )

    # Fast scaled bitmask construction + 1-step ejection-chain repair for scale instances.
    incumbent_by_section: dict[str, list[AssignmentOutput]] = {}
    incumbent_ranks: dict[str, int] = {}
    if len(req.sections) >= 32:
        occupied: dict[tuple, int] = defaultdict(int)
        owner_by_bucket: dict[tuple, dict[int, str]] = defaultdict(dict)
        loads: dict[str, int] = defaultdict(int)
        counts: dict[tuple[str, str], int] = defaultdict(int)
        construction_deadline = min(deadline, time.monotonic() + req.maxTimeSeconds * 0.25)

        def section_keys_and_masks(sec: SectionInput, placed: list[AssignmentOutput]) -> list[tuple[tuple, int]]:
            cohort = (sec.cycle, sec.ordinal) if has_policy and sec.cycle is not None and sec.ordinal is not None else None
            out: list[tuple[tuple, int]] = []
            for a in placed:
                day = a.interval.day
                b_start = a.interval.startMinute // bucket_minutes
                b_len = (a.interval.endMinute - a.interval.startMinute) // bucket_minutes
                mask = ((1 << b_len) - 1) << b_start
                out.append((("teacher", a.teacherId, day), mask))
                out.append((("room", a.roomId, day), mask))
                if cohort is not None:
                    out.append((("cohort", cohort, day), mask))
            return out

        def commit_section(sec: SectionInput, placed: list[AssignmentOutput], max_rank: int) -> None:
            sid = sec.id
            tid = placed[0].teacherId
            dur = sum(a.interval.endMinute - a.interval.startMinute for a in placed)
            incumbent_by_section[sid] = placed
            incumbent_ranks[sid] = max_rank
            loads[tid] += dur
            counts[(tid, sec.courseId)] += 1
            for key, mask in section_keys_and_masks(sec, placed):
                occupied[key] |= mask
                bmap = owner_by_bucket[key]
                m = mask
                while m:
                    lsb = m & -m
                    bmap[lsb.bit_length() - 1] = sid
                    m ^= lsb

        def uncommit_section(sec: SectionInput) -> tuple[list[AssignmentOutput], int]:
            sid = sec.id
            placed = incumbent_by_section.pop(sid)
            max_rank = incumbent_ranks.pop(sid)
            tid = placed[0].teacherId
            dur = sum(a.interval.endMinute - a.interval.startMinute for a in placed)
            loads[tid] -= dur
            counts[(tid, sec.courseId)] -= 1
            for key, mask in section_keys_and_masks(sec, placed):
                occupied[key] &= ~mask
                bmap = owner_by_bucket[key]
                m = mask
                while m:
                    lsb = m & -m
                    bmap.pop(lsb.bit_length() - 1, None)
                    m ^= lsb
            return placed, max_rank

        def try_place_section(sec: SectionInput) -> tuple[list[AssignmentOutput], int] | None:
            nonlocal incumbent_visits
            course = courses_by_id[sec.courseId]
            items = reqs_by_section[sec.id]
            if not items:
                return None
            duration = sum(r.durationMinutes for r in items)
            senior = (course.cycle or 0) >= 7
            cohort = (sec.cycle, sec.ordinal) if has_policy and sec.cycle is not None and sec.ordinal is not None else None
            blocks = [[r] for r in items] if course.deliveryMode == "split" else [items]
            for teacher in sorted(teachers_by_course[sec.courseId], key=lambda t: (loads[t.id], t.id)):
                if loads[teacher.id] + duration > teacher.maxWeeklyMinutes:
                    continue
                limit = teacher_limits.get((teacher.id, sec.courseId))
                if limit is not None and counts[(teacher.id, sec.courseId)] >= limit:
                    continue
                local: dict[tuple, int] = defaultdict(int)
                placements: list[AssignmentOutput] = []
                max_rank = 0
                t_avail = avail_day_masks[("teacher", teacher.id)]
                for block in blocks:
                    block_duration = sum(r.durationMinutes for r in block)
                    b_len = block_duration // bucket_minutes
                    b_base = (1 << b_len) - 1
                    a_len = block_duration // avail_step
                    a_base = (1 << a_len) - 1
                    wc_key = course_wc_keys[sec.courseId]
                    found = False
                    for rank, day, start in slots_for(senior, block_duration, wc_key):
                        incumbent_visits += 1
                        if time.monotonic() >= construction_deadline:
                            break
                        a_mask = a_base << (start // avail_step)
                        if (t_avail.get(day, 0) & a_mask) != a_mask:
                            continue
                        mask = b_base << (start // bucket_minutes)
                        t_key = ("teacher", teacher.id, day)
                        if (occupied[t_key] | local[t_key]) & mask:
                            continue
                        if cohort is not None:
                            c_key = ("cohort", cohort, day)
                            if (occupied[c_key] | local[c_key]) & mask:
                                continue
                        chosen = []
                        cur = start
                        for r in block:
                            end = cur + r.durationMinutes
                            rmask = ((1 << (r.durationMinutes // bucket_minutes)) - 1) << (cur // bucket_minutes)
                            room = None
                            for cand in rooms_for(sec.capacity, r.type, day, cur, end):
                                r_key = ("room", cand.id, day)
                                if not ((occupied[r_key] | local[r_key]) & rmask):
                                    room = cand
                                    break
                            if room is None:
                                break
                            chosen.append((r, cur, end, room.id, rmask))
                            cur = end
                        if len(chosen) != len(block):
                            continue
                        local[t_key] |= mask
                        if cohort is not None:
                            local[("cohort", cohort, day)] |= mask
                        for r, begin, end, room_id, rmask in chosen:
                            local[("room", room_id, day)] |= rmask
                            placements.append(
                                AssignmentOutput(
                                    id=r.id,
                                    sectionId=sec.id,
                                    teacherId=teacher.id,
                                    roomId=room_id,
                                    interval=TimeInterval(day=day, startMinute=begin, endMinute=end),
                                    sessionType=r.type,
                                )
                            )
                        if rank > max_rank:
                            max_rank = rank
                        found = True
                        break
                    if not found:
                        break
                if len(placements) == len(items):
                    return placements, max_rank
            return None

        for p_sid in sorted(preserved_sids):
            commit_section(sections_by_id[p_sid], preserved_by_section[p_sid], 0)

        ordered = sorted(
            req.sections,
            key=lambda sec: (
                len(teachers_by_course.get(sec.courseId, [])),
                -sum(r.durationMinutes for r in reqs_by_section[sec.id]),
                -(sec.cycle or 0),
                sec.ordinal or 0,
                sec.id,
            ),
        )
        unplaced_secs: list[SectionInput] = []
        for sec in ordered:
            if time.monotonic() >= construction_deadline:
                break
            if sec.id in excluded_sections or sec.id in preserved_sids:
                continue
            res = try_place_section(sec)
            if res is not None:
                commit_section(sec, res[0], res[1])
            else:
                unplaced_secs.append(sec)

        if unplaced_secs and time.monotonic() < construction_deadline:
            for sec in unplaced_secs:
                if time.monotonic() >= construction_deadline:
                    break
                course = courses_by_id[sec.courseId]
                items = reqs_by_section[sec.id]
                if not items:
                    continue
                duration = sum(r.durationMinutes for r in items)
                senior = (course.cycle or 0) >= 7
                cohort = (sec.cycle, sec.ordinal) if has_policy and sec.cycle is not None and sec.ordinal is not None else None
                blocks = [[r] for r in items] if course.deliveryMode == "split" else [items]
                repaired = False
                candidate_blockers: list[str] = []
                seen_blockers: set[str] = set()
                for teacher in teachers_by_course[sec.courseId]:
                    for day in range(1, 7):
                        for b_sid in owner_by_bucket.get(("teacher", teacher.id, day), {}).values():
                            if b_sid not in seen_blockers and b_sid not in preserved_sids:
                                seen_blockers.add(b_sid)
                                candidate_blockers.append(b_sid)
                if cohort is not None:
                    for day in range(1, 7):
                        for b_sid in owner_by_bucket.get(("cohort", cohort, day), {}).values():
                            if b_sid not in seen_blockers and b_sid not in preserved_sids:
                                seen_blockers.add(b_sid)
                                candidate_blockers.append(b_sid)
                for b_sid in candidate_blockers:
                    if time.monotonic() >= construction_deadline:
                        break
                    blocker_sec = sections_by_id[b_sid]
                    saved_placed, saved_rank = uncommit_section(blocker_sec)
                    res_new = try_place_section(sec)
                    if res_new is not None:
                        commit_section(sec, res_new[0], res_new[1])
                        res_blocker = try_place_section(blocker_sec)
                        if res_blocker is not None:
                            commit_section(blocker_sec, res_blocker[0], res_blocker[1])
                            repaired = True
                            break
                        uncommit_section(sec)
                    commit_section(blocker_sec, saved_placed, saved_rank)
                if repaired:
                    continue

        for placed in incumbent_by_section.values():
            incumbent.extend(placed)

    # Determine which sections to include in CP-SAT:
    # - Small instances (<32 sections) or teacher preferences: full CP-SAT.
    # - Scale instances (>=32 sections) without preferences: Focused LNS CP-SAT over
    #   unplaced non-excluded sections + their 1-hop teacher/cohort neighborhood, keeping
    #   unaffected incumbent sections fixed as exact bitmask constraints.
    non_excluded_sections = [s for s in req.sections if s.id not in excluded_sections and reqs_by_section[s.id]]
    unplaced_non_excluded = [s for s in non_excluded_sections if s.id not in incumbent_by_section]
    if (
        len(incumbent) == len(req.requirements)
        and len(req.sections) >= 32
        and not has_any_preferences
    ):
        return SolveScheduleResponse(
            status="complete",
            assignments=incumbent,
            exploredCandidates=len(incumbent_by_section),
            candidateVisits=incumbent_visits,
            backtracks=0,
            limitReason=None,
            diagnostics=[
                DiagnosticOutput(
                    code="COMPLETE",
                    message="Todas las sesiones requeridas están programadas (construcción factible)",
                    sessionIds=[],
                )
            ],
        )

    use_focused_lns = len(req.sections) >= 32 and not has_any_preferences
    fixed_incumbent_sids: set[str] = set()
    active_cp_sids: set[str] | None = None
    fixed_occupied: dict[tuple, int] = defaultdict(int)
    fixed_loads: dict[str, int] = defaultdict(int)
    fixed_course_counts: dict[tuple[str, str], int] = defaultdict(int)

    if use_focused_lns:
        unlocked: set[str] = {s.id for s in unplaced_non_excluded}
        target_teachers: set[str] = set()
        target_cohorts: set[tuple[int, int]] = set()
        for s in unplaced_non_excluded:
            for t in teachers_by_course.get(s.courseId, ()):
                target_teachers.add(t.id)
            if has_policy and s.cycle is not None and s.ordinal is not None:
                target_cohorts.add((s.cycle, s.ordinal))
        # Cap neighborhood size so CP-SAT finishes in milliseconds while exploring real swaps.
        MAX_LNS_NEIGHBORS = 6
        neighbors_added = 0
        for sid, placed in incumbent_by_section.items():
            if sid in preserved_sids:
                continue
            if neighbors_added >= MAX_LNS_NEIGHBORS:
                break
            sec = sections_by_id[sid]
            tid = placed[0].teacherId
            cohort = (sec.cycle, sec.ordinal) if has_policy and sec.cycle is not None and sec.ordinal is not None else None
            if tid in target_teachers or (cohort is not None and cohort in target_cohorts):
                unlocked.add(sid)
                neighbors_added += 1
        active_cp_sids = unlocked
        for sid, placed in incumbent_by_section.items():
            if sid not in unlocked:
                fixed_incumbent_sids.add(sid)
                sec = sections_by_id[sid]
                tid = placed[0].teacherId
                fixed_loads[tid] += sum(a.interval.endMinute - a.interval.startMinute for a in placed)
                fixed_course_counts[(tid, sec.courseId)] += 1
                cohort = (sec.cycle, sec.ordinal) if has_policy and sec.cycle is not None and sec.ordinal is not None else None
                for a in placed:
                    day = a.interval.day
                    b_start = a.interval.startMinute // bucket_minutes
                    b_len = (a.interval.endMinute - a.interval.startMinute) // bucket_minutes
                    mask = ((1 << b_len) - 1) << b_start
                    fixed_occupied[("teacher", tid, day)] |= mask
                    fixed_occupied[("room", a.roomId, day)] |= mask
                    if cohort is not None:
                        fixed_occupied[("cohort", cohort, day)] |= mask
    elif preserved_sids:
        for p_sid in preserved_sids:
            incumbent_by_section[p_sid] = preserved_by_section[p_sid]
        if not incumbent:
            for p_sid in sorted(preserved_sids):
                incumbent.extend(preserved_by_section[p_sid])
        fixed_incumbent_sids.update(preserved_sids)
        fixed_occupied.update(preserved_occupied)
        fixed_loads.update(preserved_loads)
        fixed_course_counts.update(preserved_course_counts)
        active_cp_sids = {s.id for s in non_excluded_sections if s.id not in preserved_sids}

    model = cp_model.CpModel()
    MAX_PLACEMENTS_PER_TEACHER_SECTION = 6 if use_focused_lns else 24

    section_options: dict[str, list[tuple]] = defaultdict(list)
    teacher_options: dict[str, list[tuple[cp_model.IntVar, int, str, str]]] = defaultdict(list)
    room_slot_vars: dict[tuple[str, int, int], list[cp_model.IntVar]] = defaultdict(list)
    teacher_slot_vars: dict[tuple[str, int, int], list[cp_model.IntVar]] = defaultdict(list)
    cohort_slot_vars: dict[tuple[int, int, int, int], list[cp_model.IntVar]] = defaultdict(list)

    split_components: list[tuple] = []
    candidates_truncated = use_focused_lns
    candidate_visits = 0

    for sid, placed in incumbent_by_section.items():
        if sid in fixed_incumbent_sids:
            continue
        if time.monotonic() >= deadline:
            return generation_timeout()
        sec = sections_by_id[sid]
        tid = placed[0].teacherId
        duration = sum(r.durationMinutes for r in reqs_by_section[sid])
        var = model.new_bool_var(f"incumbent_{sid}")
        placements = [
            (a.id, a.interval.day, a.interval.startMinute, a.interval.endMinute, a.roomId, a.sessionType)
            for a in placed
        ]
        section_options[sid].append((var, sid, tid, placements, 3, duration))
        teacher_options[tid].append((var, duration, sec.courseId, sid))
        model.add_hint(var, 1)
        for a in placed:
            w = a.interval
            for bucket in range(w.startMinute // bucket_minutes, w.endMinute // bucket_minutes):
                teacher_slot_vars[(tid, w.day, bucket)].append(var)
                room_slot_vars[(a.roomId, w.day, bucket)].append(var)
                if has_policy and sec.cycle is not None and sec.ordinal is not None:
                    cohort_slot_vars[(sec.cycle, sec.ordinal, w.day, bucket)].append(var)

    # Ensure at least one bool var is constructed when LNS had 0 unplaced sections (preserves deadline hook).
    if use_focused_lns and not active_cp_sids and incumbent_by_section:
        first_sid = next(iter(incumbent_by_section))
        _ = model.new_bool_var(f"fixed_probe_{first_sid}")
        if time.monotonic() >= deadline:
            return generation_timeout()

    for sec_idx, sec in enumerate(req.sections):
        if time.monotonic() >= deadline:
            return generation_timeout()
        if sec.id in excluded_sections:
            continue
        if active_cp_sids is not None and sec.id not in active_cp_sids:
            continue
        course = courses_by_id[sec.courseId]
        s_reqs = reqs_by_section[sec.id]
        if not s_reqs:
            continue
        block_duration = sum(r.durationMinutes for r in s_reqs)
        eligible_teachers = teachers_by_course.get(sec.courseId, [])
        is_split = course.deliveryMode == "split" and len(s_reqs) > 1
        senior = (course.cycle or 0) >= 7
        cohort = (sec.cycle, sec.ordinal) if has_policy and sec.cycle is not None and sec.ordinal is not None else None

        wc_key = course_wc_keys[sec.courseId]
        interleaved_slots = list(slots_for(senior, block_duration, wc_key))
        if interleaved_slots:
            rot = sec_idx % len(interleaved_slots)
            interleaved_slots = interleaved_slots[rot:] + interleaved_slots[:rot]
        split_slots_by_req = {r.id: slots_for(senior, r.durationMinutes, wc_key) for r in s_reqs} if is_split else {}

        for t_idx, teacher in enumerate(eligible_teachers):
            if teacher.maxWeeklyMinutes - fixed_loads[teacher.id] < block_duration:
                continue
            lim = teacher_limits.get((teacher.id, sec.courseId))
            if lim is not None and fixed_course_counts[(teacher.id, sec.courseId)] >= lim:
                continue
            placed_for_teacher = 0

            if is_split:
                teacher_sec = model.new_bool_var(f"teacher_{sec.id}_{teacher.id}")
                section_options[sec.id].append((teacher_sec, sec.id, teacher.id, [], 3, block_duration))
                teacher_options[teacher.id].append((teacher_sec, block_duration, sec.courseId, sec.id))
                for r_idx, r in enumerate(s_reqs):
                    component_vars = []
                    component_count = 0
                    component_slots = split_slots_by_req[r.id]
                    rot = (sec_idx + r_idx * 7 + t_idx) % max(1, len(component_slots))
                    component_slots = component_slots[rot:] + component_slots[:rot]
                    r_blen = r.durationMinutes // bucket_minutes
                    r_bbase = (1 << r_blen) - 1
                    for rank, day, start in component_slots:
                        if component_count >= MAX_PLACEMENTS_PER_TEACHER_SECTION:
                            candidates_truncated = True
                            break
                        if time.monotonic() >= deadline:
                            return generation_timeout()
                        end = start + r.durationMinutes
                        if not covers("teacher", teacher.id, day, start, end):
                            continue
                        if fixed_incumbent_sids:
                            mask = r_bbase << (start // bucket_minutes)
                            if fixed_occupied[("teacher", teacher.id, day)] & mask:
                                continue
                            if cohort is not None and (fixed_occupied[("cohort", cohort, day)] & mask):
                                continue
                            compatible = tuple(
                                rm for rm in rooms_for(sec.capacity, r.type, day, start, end)
                                if not (fixed_occupied[("room", rm.id, day)] & mask)
                            )
                        else:
                            compatible = rooms_for(sec.capacity, r.type, day, start, end)
                        candidate_visits += 1
                        if len(compatible) > 1:
                            candidates_truncated = True
                        if compatible:
                            room = compatible[(sec_idx + t_idx + r_idx + component_count) % len(compatible)]
                            component_count += 1
                            var = model.new_bool_var(
                                f"component_{sec.id}_{teacher.id}_{r.id}_{day}_{start}_{room.id}"
                            )
                            component_vars.append(var)
                            placement = (r.id, day, start, end, room.id, r.type)
                            split_components.append((var, sec.id, teacher.id, placement))
                            for bucket in range(start // bucket_minutes, end // bucket_minutes):
                                teacher_slot_vars[(teacher.id, day, bucket)].append(var)
                                room_slot_vars[(room.id, day, bucket)].append(var)
                                if cohort is not None:
                                    cohort_slot_vars[(sec.cycle, sec.ordinal, day, bucket)].append(var)
                    model.add(sum(component_vars) == teacher_sec)
                continue

            pref_cal = pref_calendars.get(teacher.id)
            blk_blen = block_duration // bucket_minutes
            blk_bbase = (1 << blk_blen) - 1
            for rank, day, start in interleaved_slots:
                if time.monotonic() >= deadline:
                    return generation_timeout()
                if placed_for_teacher >= MAX_PLACEMENTS_PER_TEACHER_SECTION:
                    candidates_truncated = True
                    break
                candidate_visits += 1
                if not covers("teacher", teacher.id, day, start, start + block_duration):
                    continue
                if fixed_incumbent_sids:
                    bmask = blk_bbase << (start // bucket_minutes)
                    if fixed_occupied[("teacher", teacher.id, day)] & bmask:
                        continue
                    if cohort is not None and (fixed_occupied[("cohort", cohort, day)] & bmask):
                        continue

                # Evaluate up to 4 rotated room alternatives per slot on small contiguous instances
                # so two sections with congruent indices do not collide on a single modulo room.
                first_compat_len = 1
                comp_room_lists: list[tuple[RoomInput, ...]] = []
                comp_spans: list[tuple[RequiredSessionInput, int, int]] = []
                cur = start
                possible = True
                for r in s_reqs:
                    c_start, c_end = cur, cur + r.durationMinutes
                    cur = c_end
                    if fixed_incumbent_sids:
                        rmask = ((1 << (r.durationMinutes // bucket_minutes)) - 1) << (c_start // bucket_minutes)
                        compat_rooms = tuple(
                            rm for rm in rooms_for(sec.capacity, r.type, day, c_start, c_end)
                            if not (fixed_occupied[("room", rm.id, day)] & rmask)
                        )
                    else:
                        compat_rooms = rooms_for(sec.capacity, r.type, day, c_start, c_end)
                    if not compat_rooms:
                        possible = False
                        break
                    comp_room_lists.append(compat_rooms)
                    comp_spans.append((r, c_start, c_end))
                if not possible:
                    continue

                max_room_choices = min(max(len(rl) for rl in comp_room_lists), 1 if use_focused_lns else 4)
                if any(len(rl) > max_room_choices for rl in comp_room_lists):
                    candidates_truncated = True

                in_pref = bool(pref_cal and covers_calendar(pref_cal, day, start, start + block_duration))
                pref_bonus = 20 if in_pref else (5 if rank == 0 else 1)

                slot_room_offset = sec_idx + placed_for_teacher + t_idx
                for room_alt in range(max_room_choices):
                    if placed_for_teacher >= MAX_PLACEMENTS_PER_TEACHER_SECTION:
                        candidates_truncated = True
                        break
                    comp_placements: list[tuple[str, int, int, int, str, str | None]] = []
                    for r_idx, ((r, c_start, c_end), compat_rooms) in enumerate(zip(comp_spans, comp_room_lists)):
                        chosen_room = compat_rooms[
                            (slot_room_offset + r_idx + room_alt) % len(compat_rooms)
                        ]
                        comp_placements.append((r.id, day, c_start, c_end, chosen_room.id, r.type))

                    var = model.new_bool_var(f"opt_{sec.id}_{teacher.id}_{day}_{start}_{placed_for_teacher}")
                    section_options[sec.id].append((var, sec.id, teacher.id, comp_placements, pref_bonus, block_duration))
                    teacher_options[teacher.id].append((var, block_duration, sec.courseId, sec.id))

                    for _req_id, c_day, c_start, c_end, rm_id, _stype in comp_placements:
                        for bucket in range(c_start // bucket_minutes, c_end // bucket_minutes):
                            teacher_slot_vars[(teacher.id, c_day, bucket)].append(var)
                            room_slot_vars[(rm_id, c_day, bucket)].append(var)
                            if cohort is not None:
                                cohort_slot_vars[(sec.cycle, sec.ordinal, c_day, bucket)].append(var)

                    placed_for_teacher += 1

    # 1. At most 1 option per section
    for opts in section_options.values():
        if time.monotonic() >= deadline:
            return generation_timeout()
        if len(opts) > 1:
            model.add_at_most_one(o[0] for o in opts)

    # 2. Exact common-grid occupancy with duplicate-clique elimination.
    seen_cliques: set[tuple[int, ...]] = set()
    for slot_map in (teacher_slot_vars, room_slot_vars, cohort_slot_vars):
        for vars_in_bucket in slot_map.values():
            if time.monotonic() >= deadline:
                return generation_timeout()
            if len(vars_in_bucket) > 1:
                uniq = {v.index: v for v in vars_in_bucket}
                if len(uniq) > 1:
                    sig = tuple(sorted(uniq))
                    if sig not in seen_cliques:
                        seen_cliques.add(sig)
                        model.add_at_most_one(uniq.values())

    # 3. Teacher weekly minute limit & per-course section limit (accounting for fixed LNS sections).
    for t_id, t_opts in teacher_options.items():
        teacher = teachers_by_id[t_id]
        rem_mins = teacher.maxWeeklyMinutes - fixed_loads[t_id]
        model.add(sum(var * dur for var, dur, _cid, _sid in t_opts) <= rem_mins)
        for lim in teacher.sectionLimits or ():
            c_vars = [var for var, _dur, cid, _sid in t_opts if cid == lim.courseId]
            if c_vars:
                rem_secs = max(0, lim.maxSections - fixed_course_counts[(t_id, lim.courseId)])
                model.add(sum(c_vars) <= rem_secs)

    objective_terms = []
    for sec_id, opts in section_options.items():
        num_sessions = len(reqs_by_section[sec_id])
        for var, _sid, _tid, _placements, pref_bonus, _dur in opts:
            objective_terms.append(var * (num_sessions * 1000 + pref_bonus))

    if objective_terms:
        model.maximize(sum(objective_terms))

    solver = cp_model.CpSolver()
    if time.monotonic() >= deadline:
        return generation_timeout()
    rem_budget = max(0.001, deadline - time.monotonic() - min(0.05, req.maxTimeSeconds * 0.1))
    lns_cap = 0.25 if preserved_sids else 0.015
    solver.parameters.max_time_in_seconds = min(rem_budget, lns_cap) if use_focused_lns else rem_budget
    solver.parameters.num_search_workers = 1 if use_focused_lns else 4
    status_code = solver.solve(model)

    if status_code == cp_model.MODEL_INVALID:
        raise ValueError("Invalid CP-SAT model")

    assignments: list[AssignmentOutput] = []
    if fixed_incumbent_sids:
        for sid in fixed_incumbent_sids:
            assignments.extend(incumbent_by_section[sid])
    if status_code in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        for sec_id, opts in section_options.items():
            for var, _sid, t_id, placements, _pref, _dur in opts:
                if solver.value(var) == 1:
                    for req_id, c_day, c_start, c_end, rm_id, stype in placements:
                        assignments.append(
                            AssignmentOutput(
                                id=req_id,
                                sectionId=sec_id,
                                teacherId=t_id,
                                roomId=rm_id,
                                interval=TimeInterval(day=c_day, startMinute=c_start, endMinute=c_end),
                                sessionType=stype,
                            )
                        )
                    break
        for var, sec_id, t_id, placement in split_components:
            if solver.value(var):
                req_id, day, start, end, room_id, stype = placement
                assignments.append(
                    AssignmentOutput(
                        id=req_id,
                        sectionId=sec_id,
                        teacherId=t_id,
                        roomId=room_id,
                        interval=TimeInterval(day=day, startMinute=start, endMinute=end),
                        sessionType=stype,
                    )
                )

    used_incumbent = len(incumbent) > len(assignments)
    if used_incumbent:
        assignments = incumbent
        candidates_truncated = True

    assigned_ids = {a.id for a in assignments}
    missing_ids = [r.id for r in req.requirements if r.id not in assigned_ids]
    complete = len(missing_ids) == 0

    diagnostics: list[DiagnosticOutput] = []
    status_str: Literal["complete", "partial", "impossible", "search-limit"]
    if complete:
        status_str = "complete"
        diagnostics.append(
            DiagnosticOutput(
                code="COMPLETE",
                message=(
                    "Todas las sesiones requeridas están programadas (construcción factible)"
                    if used_incumbent
                    else "Todas las sesiones requeridas están programadas y validadas (OR-Tools CP-SAT)"
                ),
                sessionIds=[],
            )
        )
    else:
        status_str = (
            "search-limit"
            if status_code in (cp_model.UNKNOWN, cp_model.FEASIBLE) or candidates_truncated
            else "impossible"
        )
        diagnostics.append(
            DiagnosticOutput(
                code="PARTIAL_PROPOSAL",
                message="Quedan sesiones sin programar en esta ejecución CP-SAT; consultar el estado y límite de búsqueda antes de concluir imposibilidad.",
                sessionIds=missing_ids,
            )
        )
    diagnostics.extend(precheck_diagnostics)

    return SolveScheduleResponse(
        status=status_str,
        assignments=assignments,
        exploredCandidates=int(solver.num_booleans),
        candidateVisits=max(candidate_visits, int(solver.num_branches)),
        backtracks=int(solver.num_conflicts),
        limitReason=(
            "time"
            if not complete and status_code in (cp_model.UNKNOWN, cp_model.FEASIBLE)
            else "explorations"
            if not complete and candidates_truncated
            else None
        ),
        diagnostics=diagnostics,
    )
