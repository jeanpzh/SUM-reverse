"""Fixed interfaces for the routed multi-agent assistant (PA-ASSISTANT-2).

Design: planning-engine/docs/assistant-architecture.md
"""
from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Annotated, Any, Callable, Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from models import AcademicAdvisorPatch, AdvisorAnalyzeRequest, AdvisorBottleneck, AdvisorVerifiedImpact
from normative import NormativeCitation, NormativeContext

ASSISTANT_REVISION_V2 = "PA-ASSISTANT-2"

AgentName = Literal["diagnosis", "entity", "scenario", "normative"]
TraceActor = Literal["router", "diagnosis", "entity", "scenario", "normative", "guard", "writer"]
ToolEffect = Literal["read", "simulate"]
EntityKind = Literal["teacher", "course", "section", "room"]
FallbackReason = Literal["not_configured", "timeout", "rate_limited", "upstream_error", "invalid_llm_output", "disabled"]


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Mention(Strict):
    type: EntityKind
    text: str = Field(min_length=1, max_length=120)


ConstraintKind = Literal[
    "avoid_saturday",
    "avoid_afternoon",
    "avoid_load_increase",
    "avoid_split",
    "target_teacher_minutes",
    "delta_teacher_minutes",
    "split_course",
    "incorporate_reference",
    "block_teacher_time",
    "restrict_course_window",
    "preserve_existing",
]


class Constraint(Strict):
    kind: ConstraintKind
    subject: str | None = Field(default=None, max_length=120)
    value: int | None = Field(default=None, ge=0, le=60 * 60)


class RouteStep(Strict):
    agent: AgentName
    task: str = Field(min_length=1, max_length=300)
    dependsOn: list[int] = Field(default_factory=list, max_length=2)


class RoutePlan(Strict):
    kind: Literal["plan", "clarify", "unsupported", "out_of_scope"]
    steps: list[RouteStep] = Field(default_factory=list, max_length=3)
    mentions: list[Mention] = Field(default_factory=list, max_length=8)
    constraints: list[Constraint] = Field(default_factory=list, max_length=8)
    unsupportedReason: str | None = Field(default=None, max_length=300)


class EntityRef(Strict):
    kind: EntityKind
    id: str = Field(min_length=1, max_length=120)


class ConversationContext(Strict):
    """Structured follow-up state; request and response carry the same shape."""
    focusedEntities: list[EntityRef] = Field(default_factory=list, max_length=8)
    lastOptionIds: list[str] = Field(default_factory=list, max_length=4)
    activeConstraints: list[Constraint] = Field(default_factory=list, max_length=8)


class SimulateAction(Strict):
    kind: Literal["simulate"] = "simulate"
    constraints: list[Literal["avoid_saturday", "avoid_load_increase"]] = Field(
        default_factory=list, max_length=2, exclude_if=lambda value: not value,
    )


class DiagnoseAndSimulateAction(Strict):
    kind: Literal["diagnose_and_simulate"] = "diagnose_and_simulate"


class LoadCapAction(Strict):
    kind: Literal["load_cap"] = "load_cap"
    teacherType: Literal["ordinario", "contratado", "unknown"]


class AuthorizationRuleAction(Strict):
    kind: Literal["authorization_rule"] = "authorization_rule"


class AuditAction(Strict):
    kind: Literal["audit"] = "audit"


class SimulateTeacherLoadAction(Strict):
    kind: Literal["simulate_teacher_load"] = "simulate_teacher_load"
    teacherId: str = Field(min_length=1, max_length=120)
    deltaMinutes: int | None = Field(default=None, ge=30, le=2400, exclude_if=lambda value: value is None)
    targetMinutes: int | None = Field(default=None, ge=60, le=2400, exclude_if=lambda value: value is None)

    @field_validator("deltaMinutes", "targetMinutes", mode="before")
    @classmethod
    def number_required(cls, value):
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError("Load adjustment minutes must be a JSON number")
        return value

    @model_validator(mode="after")
    def exactly_one_adjustment(self) -> SimulateTeacherLoadAction:
        amounts = self.model_fields_set & {"deltaMinutes", "targetMinutes"}
        if len(amounts) != 1:
            raise ValueError("Provide exactly one of deltaMinutes or targetMinutes")
        return self


class ReadReviewAction(Strict):
    kind: Literal["read_review"] = "read_review"


class ResolveReviewAction(Strict):
    kind: Literal["resolve_review"] = "resolve_review"


class FindEligibleTeachersAction(Strict):
    kind: Literal["find_eligible_teachers"] = "find_eligible_teachers"
    courseId: str = Field(min_length=1, max_length=64)


FollowUpAction = Annotated[
    SimulateAction | DiagnoseAndSimulateAction | LoadCapAction | AuthorizationRuleAction | AuditAction
    | SimulateTeacherLoadAction | ReadReviewAction | ResolveReviewAction | FindEligibleTeachersAction,
    Field(discriminator="kind"),
]


class ActionChip(Strict):
    label: str = Field(min_length=1, max_length=2048)
    action: FollowUpAction


FollowUp = str | ActionChip


class ClarificationCandidate(Strict):
    kind: EntityKind
    id: str = Field(min_length=1, max_length=120)
    label: str = Field(min_length=1, max_length=200)


class Clarification(Strict):
    question: str = Field(min_length=1, max_length=300)
    candidates: list[ClarificationCandidate] = Field(min_length=2, max_length=6)


class TraceStepV2(Strict):
    agent: TraceActor
    tool: str = Field(pattern=r"^[a-z_]{1,48}$")
    label: str = Field(min_length=1, max_length=200)
    summary: str | None = Field(default=None, max_length=300, exclude_if=lambda v: v is None)


class ScenarioOption(Strict):
    """Only `simulate` may create one; `id` doubles as the ledger key."""
    id: str
    label: str
    summary: str
    recommended: bool | None = Field(default=None, exclude_if=lambda v: v is None)
    requiresAuthorization: bool | None = Field(default=None, exclude_if=lambda v: v is None)
    recommendationIds: list[str]
    patches: list[AcademicAdvisorPatch] = Field(min_length=1, max_length=10)
    impact: AdvisorVerifiedImpact
    details: list[str]


class SourceV2(Strict):
    mode: Literal["llm-assisted", "autonomous-deterministic"]
    providerLabel: str | None = None
    fallbackReason: FallbackReason | None = Field(default=None, exclude_if=lambda v: v is None)


AuditStatus = Literal["compliant", "requires-authorization", "blocking"]
AuditCategory = Literal[
    "coverage",
    "teacher_load",
    "planning_window",
    "thesis_eligibility",
    "delivery_mode",
    "teacher_review",
    "governance",
]


class AuditCheck(Strict):
    id: str = Field(min_length=1, max_length=64)
    category: AuditCategory
    status: AuditStatus
    title: str = Field(min_length=1, max_length=160)
    detail: str = Field(min_length=1, max_length=400)
    affectedCount: int = Field(default=0, ge=0)
    items: list[str] = Field(default_factory=list, max_length=12)
    citationIds: list[str] = Field(default_factory=list, max_length=8)


class NormativeAudit(Strict):
    overallStatus: AuditStatus
    readyForApproval: bool
    checkedTeachers: int = Field(ge=0)
    checkedSections: int = Field(ge=0)
    checkedAssignments: int = Field(ge=0)
    blockingCount: int = Field(ge=0, le=12)
    authorizationCount: int = Field(ge=0, le=12)
    compliantCount: int = Field(ge=0, le=12)
    checks: list[AuditCheck] = Field(min_length=1, max_length=12)
    disclaimer: str = Field(min_length=1, max_length=300)


class AssistantTurnResponseV2(Strict):
    revision: Literal["PA-ASSISTANT-2"] = ASSISTANT_REVISION_V2
    question: str
    proposalId: str | None = Field(default=None, exclude_if=lambda v: v is None)
    editVersion: int | None = Field(default=None, exclude_if=lambda v: v is None)
    answer: str = Field(min_length=1, max_length=4000)
    source: SourceV2
    trace: list[TraceStepV2] = Field(max_length=16)
    options: list[ScenarioOption] = Field(max_length=4)
    bottlenecks: list[AdvisorBottleneck] = Field(max_length=12)
    citations: list[NormativeCitation] = Field(max_length=8)
    normativeStatus: Literal["supported", "not-determined", "conflict"] | None = Field(default=None, exclude_if=lambda v: v is None)
    gaps: list[str]
    followUps: list[FollowUp] = Field(max_length=4)
    clarification: Clarification | None = Field(default=None, exclude_if=lambda v: v is None)
    context: ConversationContext | None = Field(default=None, exclude_if=lambda v: v is None)
    audit: NormativeAudit | None = Field(default=None, exclude_if=lambda v: v is None)


class ToolRecord(Strict):
    callId: str
    agent: AgentName | Literal["deterministic", "guard"]
    tool: str
    args: dict[str, Any]
    result: Any
    label: str
    summary: str | None = None


@dataclass
class Ledger:
    """Single source of truth for the assembler. Writer prose may only cite these."""
    records: list[ToolRecord] = field(default_factory=list)
    facts: dict[str, Any] = field(default_factory=dict)
    options: dict[str, ScenarioOption] = field(default_factory=dict)
    citations: dict[str, NormativeCitation] = field(default_factory=dict)
    bottlenecks: list[AdvisorBottleneck] = field(default_factory=list)
    normativeStatus: Literal["supported", "not-determined", "conflict"] | None = None
    clarification: Clarification | None = None
    focusedEntities: list[EntityRef] = field(default_factory=list)
    gaps: list[str] = field(default_factory=list)
    audit: NormativeAudit | None = None


@dataclass
class Budget:
    deadline_monotonic: float
    max_model_calls: int = 8
    max_tool_calls: int = 12
    max_dry_runs: int = 4
    model_calls: int = 0
    tool_calls: int = 0
    dry_runs: int = 0

    def remaining(self) -> float:
        return self.deadline_monotonic - time.monotonic()

    def expired(self) -> bool:
        return self.remaining() <= 0


class PrivacyGate(Protocol):
    def pseudonymize_text(self, text: str) -> str: ...
    def sanitize(self, value: Any) -> Any: ...
    def resolve_alias(self, alias: str) -> str | None: ...
    def alias_for(self, teacher_id: str) -> str | None: ...
    def match_teachers(self, text: str) -> list[str]: ...
    def rehydrate_text(self, text: str) -> str: ...


@dataclass
class TurnContext:
    question: str
    intent: Literal["auto", "chat", "diagnose", "simulate"]
    normativeScope: NormativeContext
    focusedSectionId: str | None
    previousTurns: list[dict[str, str]]
    incomingContext: ConversationContext | None
    proposal: AdvisorAnalyzeRequest | None
    privacy: PrivacyGate
    budget: Budget
    env: dict[str, str]
    ledger: Ledger = field(default_factory=Ledger)
    cache: dict[str, Any] = field(default_factory=dict)


class ToolRejected(Exception):
    """Raised by registry.invoke: unknown tool, not allowlisted, bad args, budget exhausted."""

    def __init__(self, reason: Literal["unknown_tool", "not_allowed", "invalid_args", "budget", "no_proposal", "unverified_load_amount"], detail: str = "") -> None:
        super().__init__(f"{reason}: {detail}")
        self.reason = reason
        self.detail = detail


@dataclass(frozen=True)
class ToolSpec:
    name: str
    description: str
    args_model: type[BaseModel]
    owners: frozenset[AgentName]
    effect: ToolEffect
    fn: Callable[[TurnContext, BaseModel], Any]
    label: Callable[[BaseModel, Any], str]
    requires_proposal: bool = True
