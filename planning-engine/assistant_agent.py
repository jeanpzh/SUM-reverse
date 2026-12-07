"""Entry point for the unified HITL Planning Assistant (PA-ASSISTANT-2).

Delegates directly to the routed multi-agent graph in `assistant.graph`.
"""
from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from assistant.contracts import AssistantTurnResponseV2, ConversationContext, FollowUpAction
from assistant.graph import run_graph_turn
from models import AdvisorAnalyzeRequest
from normative import NormativeContext


class StrictAssistantModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class AssistantHistoryTurn(StrictAssistantModel):
    role: Literal["user", "assistant"]
    text: str = Field(min_length=1, max_length=1000)


class AssistantTurnRequest(StrictAssistantModel):
    question: str = Field(min_length=1, max_length=1000)
    intent: Literal["auto", "chat", "diagnose", "simulate"] = "auto"
    normativeScope: NormativeContext
    focusedSectionId: str | None = None
    previousTurns: list[AssistantHistoryTurn] = Field(default_factory=list, max_length=6)
    proposal: AdvisorAnalyzeRequest | None = None
    context: ConversationContext | None = None
    action: FollowUpAction | None = None

    @field_validator("action", mode="before")
    @classmethod
    def action_must_be_an_object(cls, value):
        if value is None:
            raise ValueError("action must be an object when provided")
        return value


async def run_assistant_turn(
    request: AssistantTurnRequest,
    env: dict[str, str] | None = None,
    model_factory=None,
) -> AssistantTurnResponseV2:
    """Execute one PA-ASSISTANT-2 turn via the routed multi-agent graph."""
    return await run_graph_turn(request, env=env, model_factory=model_factory)
