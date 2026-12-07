"""Pure tool functions over the active proposal (PA-ASSISTANT-2).

Shared helpers: cached deterministic analysis, assigned minutes and real/alias name maps.
Every ctx.cache key used here is namespaced with ``assistant:``.
"""
from __future__ import annotations

from collections import defaultdict
from typing import TYPE_CHECKING

from advisor import build_deterministic_analysis
from advisor_agent import _group_requirements_by_section
from models import AdvisorAnalyzeRequest, AdvisorBottleneck, AdvisorRecommendation

if TYPE_CHECKING:
    from assistant.contracts import TurnContext

ANALYSIS_KEY = "assistant:analysis"
SECTION_REQS_KEY = "assistant:section_reqs"
ASSIGNED_KEY = "assistant:assigned_minutes"
NORMATIVE_RETRIEVER_KEY = "assistant:normative_retriever"
DRY_RUN_PREFIX = "assistant:dry_run:"
OPTION_PREFIX = "assistant:option:"
SIMULATOR_MAX_WEEKLY_MINUTES = 2400
REFERENCE_DEFAULT_MAX_MINUTES = 600


def proposal_of(ctx: "TurnContext") -> AdvisorAnalyzeRequest:
    from assistant.contracts import ToolRejected

    if ctx.proposal is None:
        raise ToolRejected("no_proposal", "No hay propuesta activa.")
    return ctx.proposal


def analysis(ctx: "TurnContext") -> tuple[str, list[AdvisorBottleneck], list[AdvisorRecommendation]]:
    cached = ctx.cache.get(ANALYSIS_KEY)
    if cached is None:
        summary, bottlenecks, recommendations, _codec = build_deterministic_analysis(proposal_of(ctx))
        cached = (summary, bottlenecks, recommendations)
        ctx.cache[ANALYSIS_KEY] = cached
    return cached


def section_reqs(ctx: "TurnContext") -> list[list[str]]:
    cached = ctx.cache.get(SECTION_REQS_KEY)
    if cached is None:
        cached = _group_requirements_by_section(proposal_of(ctx))
        ctx.cache[SECTION_REQS_KEY] = cached
    return cached


def assigned_minutes(ctx: "TurnContext") -> dict[str, int]:
    cached = ctx.cache.get(ASSIGNED_KEY)
    if cached is None:
        cached = defaultdict(int)
        for a in proposal_of(ctx).assignments:
            cached[a.teacherId] += a.interval.endMinute - a.interval.startMinute
        cached = dict(cached)
        ctx.cache[ASSIGNED_KEY] = cached
    return cached


def alias(ctx: "TurnContext", teacher_id: str) -> str:
    return ctx.privacy.alias_for(teacher_id) or "DOCENTE_DESCONOCIDO"


def course_names(req: AdvisorAnalyzeRequest) -> dict[str, str]:
    return {c.courseId: (c.name or c.courseId) for c in req.courses}


def teacher_alias_names(ctx: "TurnContext") -> dict[str, str]:
    req = proposal_of(ctx)
    ids = [t.id for t in req.teachers] + [t.id for t in req.referenceTeachers]
    return {t_id: alias(ctx, t_id) for t_id in ids}


def hours_label(minutes: int) -> str:
    hrs = minutes / 60
    return f"{int(hrs)} h/sem" if hrs.is_integer() else f"{hrs:.1f} h/sem"
