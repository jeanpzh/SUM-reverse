"""LLM-free pipeline for structured UI actions (design §3.3); fills ctx.ledger via registry.invoke."""
from __future__ import annotations

from typing import Literal

from assistant.contracts import ToolRejected, TurnContext
from assistant.registry import invoke

_AVOID_KINDS = frozenset({"avoid_saturday", "avoid_afternoon", "avoid_load_increase", "avoid_split"})


def _gap(ctx: TurnContext, text: str) -> None:
    if text not in ctx.ledger.gaps:
        ctx.ledger.gaps.append(text)


def run_structured_action(ctx: TurnContext, action: Literal["diagnose", "simulate"]) -> None:
    if ctx.proposal is None:
        _gap(ctx, "No hay propuesta activa; genera una propuesta para diagnosticar o simular.")
        return
    try:
        invoke(ctx, "deterministic", "get_schedule_summary", {})
        invoke(ctx, "deterministic", "get_bottlenecks", {})
        if ctx.focusedSectionId:
            invoke(ctx, "deterministic", "explain_pending", {"section_id": ctx.focusedSectionId})
        if action != "simulate":
            return
        incoming = ctx.incomingContext.activeConstraints if ctx.incomingContext else []
        constraints = [c.model_dump(mode="json") for c in incoming if c.kind in _AVOID_KINDS]
        invoke(ctx, "deterministic", "suggest_options", {"constraints": constraints})
        if any(o.requiresAuthorization for o in ctx.ledger.options.values()):
            invoke(ctx, "deterministic", "get_load_cap", {"teacher_type": ctx.normativeScope.teacherType})
    except ToolRejected as exc:
        if exc.reason != "budget":
            raise
        _gap(ctx, "Se alcanzó el límite de herramientas del turno; el resultado es parcial.")
