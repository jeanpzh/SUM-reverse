from __future__ import annotations

from typing import Literal
from pydantic import BaseModel, Field, model_validator
from normative import NormativeResponse


class TimeInterval(BaseModel):
    day: int = Field(ge=1, le=7)
    startMinute: int = Field(ge=0, le=1439)
    endMinute: int = Field(ge=1, le=1440)


class CourseWindowConstraint(BaseModel):
    allowedDays: list[int] | None = Field(default=None, exclude_if=lambda value: value is None)
    minStartMinute: int | None = Field(default=None, ge=0, le=1439, exclude_if=lambda value: value is None)
    maxEndMinute: int | None = Field(default=None, ge=1, le=1440, exclude_if=lambda value: value is None)

    @model_validator(mode="after")
    def _validate_bounds(self) -> CourseWindowConstraint:
        if self.allowedDays is None and self.minStartMinute is None and self.maxEndMinute is None:
            raise ValueError("CourseWindowConstraint requires at least one bound")
        if self.allowedDays is not None:
            if not self.allowedDays or any(d < 1 or d > 7 for d in self.allowedDays):
                raise ValueError("allowedDays must be a non-empty list of days 1..7")
            if len(set(self.allowedDays)) != len(self.allowedDays):
                raise ValueError("allowedDays must not contain duplicates")
        if (
            self.minStartMinute is not None
            and self.maxEndMinute is not None
            and self.minStartMinute >= self.maxEndMinute
        ):
            raise ValueError("minStartMinute must be less than maxEndMinute")
        return self


def subtract_intervals(
    availability: list[TimeInterval],
    blocked: list[TimeInterval],
) -> list[TimeInterval]:
    """Exact half-open [startMinute, endMinute) subtraction per day, sorted and merged."""
    segments: list[tuple[int, int, int]] = [
        (w.day, w.startMinute, w.endMinute) for w in availability if w.startMinute < w.endMinute
    ]
    for b in blocked:
        if b.startMinute >= b.endMinute:
            continue
        next_segs: list[tuple[int, int, int]] = []
        for day, start, end in segments:
            if day != b.day or end <= b.startMinute or start >= b.endMinute:
                next_segs.append((day, start, end))
                continue
            if start < b.startMinute:
                next_segs.append((day, start, b.startMinute))
            if end > b.endMinute:
                next_segs.append((day, b.endMinute, end))
        segments = next_segs
    segments.sort()
    merged: list[tuple[int, int, int]] = []
    for day, start, end in segments:
        if merged and merged[-1][0] == day and start <= merged[-1][2]:
            d, s, e = merged[-1]
            merged[-1] = (d, s, max(e, end))
        else:
            merged.append((day, start, end))
    return [TimeInterval(day=d, startMinute=s, endMinute=e) for d, s, e in merged]


def merge_course_window_constraint(
    previous: CourseWindowConstraint | None,
    *,
    allowedDays: list[int] | None = None,
    minStartMinute: int | None = None,
    maxEndMinute: int | None = None,
) -> CourseWindowConstraint:
    days = (
        sorted(set(allowedDays))
        if allowedDays is not None
        else (list(previous.allowedDays) if previous and previous.allowedDays is not None else None)
    )
    min_s = minStartMinute if minStartMinute is not None else (previous.minStartMinute if previous else None)
    max_e = maxEndMinute if maxEndMinute is not None else (previous.maxEndMinute if previous else None)
    if min_s is not None and max_e is not None and min_s >= max_e:
        if minStartMinute is not None and maxEndMinute is None:
            max_e = None
        elif maxEndMinute is not None and minStartMinute is None:
            min_s = None
    return CourseWindowConstraint(allowedDays=days, minStartMinute=min_s, maxEndMinute=max_e)


class SectionLimit(BaseModel):
    courseId: str
    maxSections: int = Field(ge=0, le=128)


class TeacherInput(BaseModel):
    id: str
    name: str | None = None
    courseIds: list[str]
    maxWeeklyMinutes: int = Field(ge=0)
    availability: list[TimeInterval]
    preferences: list[TimeInterval] | None = None
    sectionLimits: list[SectionLimit] | None = None
    facultyId: str | None = None
    category: Literal["principal", "asociado", "auxiliar"] | None = None
    qualificationSource: Literal["synthetic"] | None = None


class RoomInput(BaseModel):
    id: str
    name: str | None = None
    capacity: int = Field(ge=1)
    availability: list[TimeInterval]
    kind: Literal["classroom", "laboratory"] | None = None


class WeeklySessionInput(BaseModel):
    id: str
    durationMinutes: int = Field(ge=1, le=1440)
    type: str | None = None


class SectionCapacityOverride(BaseModel):
    ordinal: int = Field(ge=1)
    capacity: int = Field(ge=1)


class CohortScopeInput(BaseModel):
    schoolId: str | None = Field(default=None, min_length=1, max_length=80, exclude_if=lambda value: value is None)
    planId: str | None = Field(default=None, min_length=1, max_length=80, exclude_if=lambda value: value is None)

    @model_validator(mode="after")
    def _validate_cohort_scope(self) -> CohortScopeInput:
        if not self.model_fields_set.isdisjoint({"schoolId", "planId"}):
            if any(value is None or value.strip() != value for value in (self.schoolId, self.planId)):
                raise ValueError("schoolId and planId require identifiers without surrounding whitespace")
        return self


class CourseInput(CohortScopeInput):
    courseId: str
    name: str | None = None
    estimatedDemand: int = Field(ge=0)
    targetCapacity: int = Field(ge=1)
    weeklySessions: list[WeeklySessionInput]
    deliveryMode: Literal["continuous", "split"] = "continuous"
    cycle: int | None = None
    sectionCapacities: list[SectionCapacityOverride] | None = None
    windowConstraint: CourseWindowConstraint | None = Field(default=None, exclude_if=lambda value: value is None)


class PlanningPolicyInput(BaseModel):
    revision: str = "FISI-PLANNING-1"
    period: str
    allowAfternoon: bool = False
    allowSaturday: bool = False


class SectionInput(CohortScopeInput):
    id: str
    courseId: str
    capacity: int
    cycle: int | None = None
    ordinal: int | None = None


class RequiredSessionInput(BaseModel):
    id: str
    sectionId: str
    courseId: str
    durationMinutes: int
    type: str | None = None
    order: int


class AssignmentOutput(BaseModel):
    id: str
    sectionId: str
    teacherId: str
    roomId: str
    interval: TimeInterval
    sessionType: str | None = None


class DiagnosticOutput(BaseModel):
    code: str
    message: str
    sessionIds: list[str]


class SolveScheduleRequest(BaseModel):
    courses: list[CourseInput]
    teachers: list[TeacherInput]
    rooms: list[RoomInput]
    sections: list[SectionInput]
    requirements: list[RequiredSessionInput]
    windows: list[TimeInterval]
    startStepMinutes: int = 60
    allocationPolicy: Literal["preferences", "balanced", "first-feasible"] = "preferences"
    planningPolicy: PlanningPolicyInput | None = None
    maxTimeSeconds: float = Field(default=3.0, gt=0.1, le=10.0)
    existingAssignments: list[AssignmentOutput] | None = None
    preserveExistingAssignments: bool = False
    priorityPreserveTeacherIds: list[str] | None = None


class SolveScheduleResponse(BaseModel):
    status: Literal["complete", "impossible", "search-limit"]
    assignments: list[AssignmentOutput]
    exploredCandidates: int
    candidateVisits: int
    backtracks: int
    limitReason: Literal["explorations", "work", "time"] | None = None
    diagnostics: list[DiagnosticOutput]


class ReferenceTeacherInput(BaseModel):
    id: str
    name: str
    courseIds: list[str]


class ReferenceRoomInput(BaseModel):
    id: str
    name: str
    capacity: int
    kind: Literal["classroom", "laboratory"]


class TeacherLoadAdjustment(BaseModel):
    teacherId: str
    previousMaxWeeklyMinutes: int
    nextMaxWeeklyMinutes: int


class IncreaseTeacherLoadPatch(BaseModel):
    kind: Literal["increase_teacher_load"] = "increase_teacher_load"
    adjustments: list[TeacherLoadAdjustment]


class EnablePlanningWindowPatch(BaseModel):
    kind: Literal["enable_planning_window"] = "enable_planning_window"
    allowAfternoon: Literal[True] | None = Field(default=None, exclude_if=lambda value: value is None)
    allowSaturday: Literal[True] | None = Field(default=None, exclude_if=lambda value: value is None)


class ChangeDeliveryModePatch(BaseModel):
    kind: Literal["change_delivery_mode"] = "change_delivery_mode"
    courseIds: list[str]
    deliveryMode: Literal["split"] = "split"


class IncorporateReferenceResourcePatch(BaseModel):
    kind: Literal["incorporate_reference_resource"] = "incorporate_reference_resource"
    teacherIds: list[str]
    roomIds: list[str]


class EnableTeacherCoursePatch(BaseModel):
    kind: Literal["enable_teacher_course"] = "enable_teacher_course"
    teacherId: str
    courseIds: list[str] = Field(min_length=1, max_length=8)


class RestrictTeacherAvailabilityPatch(BaseModel):
    kind: Literal["restrict_teacher_availability"] = "restrict_teacher_availability"
    teacherId: str
    blockedIntervals: list[TimeInterval] = Field(min_length=1, max_length=32)


class RestrictCourseWindowPatch(BaseModel):
    kind: Literal["restrict_course_window"] = "restrict_course_window"
    courseIds: list[str] = Field(min_length=1)
    allowedDays: list[int] | None = Field(default=None, exclude_if=lambda value: value is None)
    minStartMinute: int | None = Field(default=None, ge=0, le=1439, exclude_if=lambda value: value is None)
    maxEndMinute: int | None = Field(default=None, ge=1, le=1440, exclude_if=lambda value: value is None)

    @model_validator(mode="after")
    def _validate_window(self) -> RestrictCourseWindowPatch:
        CourseWindowConstraint(
            allowedDays=self.allowedDays,
            minStartMinute=self.minStartMinute,
            maxEndMinute=self.maxEndMinute,
        )
        return self


class PreserveExistingAssignmentsPatch(BaseModel):
    kind: Literal["preserve_existing_assignments"] = "preserve_existing_assignments"
    preserveManualOnly: bool | None = Field(default=None, exclude_if=lambda value: value is None)


AcademicAdvisorPatch = (
    IncreaseTeacherLoadPatch
    | EnablePlanningWindowPatch
    | ChangeDeliveryModePatch
    | IncorporateReferenceResourcePatch
    | EnableTeacherCoursePatch
    | RestrictTeacherAvailabilityPatch
    | RestrictCourseWindowPatch
    | PreserveExistingAssignmentsPatch
)


class AdvisorBottleneck(BaseModel):
    category: Literal[
        "teacher_load",
        "planning_window",
        "missing_resource",
        "delivery_mode",
        "other",
    ]
    title: str
    detail: str
    affectedSessionCount: int = Field(ge=0)


class AdvisorRecommendation(BaseModel):
    id: str
    title: str
    rationale: str
    impactSummary: str
    recommendedByDefault: bool
    patch: AcademicAdvisorPatch


class AdvisorSource(BaseModel):
    mode: Literal["llm-assisted", "deterministic-fallback"]
    providerLabel: str | None
    fallbackReason: (
        Literal[
            "not_configured",
            "timeout",
            "rate_limited",
            "upstream_error",
            "invalid_llm_output",
        ]
        | None
    ) = Field(default=None, exclude_if=lambda value: value is None)


class PendingSessionItem(BaseModel):
    sessionId: str
    sectionId: str
    courseId: str
    durationMinutes: int


class ReviewObservationInput(BaseModel):
    teacherId: str
    observation: str


class ReviewContextInput(BaseModel):
    round: int = Field(ge=1, le=100)
    observations: list[ReviewObservationInput] = Field(default_factory=list, max_length=64)
    conformingTeacherIds: list[str] = Field(default_factory=list, max_length=256)


class AdvisorAnalyzeRequest(BaseModel):
    proposalId: str
    editVersion: int = Field(ge=0)
    courses: list[CourseInput]
    teachers: list[TeacherInput]
    rooms: list[RoomInput]
    sections: list[SectionInput]
    requirements: list[RequiredSessionInput]
    assignments: list[AssignmentOutput]
    pending: list[PendingSessionItem]
    diagnostics: list[DiagnosticOutput]
    planningPolicy: PlanningPolicyInput | None = None
    windows: list[TimeInterval] = Field(default_factory=lambda: [TimeInterval(day=d, startMinute=480, endMinute=1320) for d in range(1, 7)])
    startStepMinutes: int = Field(default=60, ge=1)
    selectedRecommendationIds: list[str] | None = None
    referenceTeachers: list[ReferenceTeacherInput] = Field(default_factory=list)
    referenceRooms: list[ReferenceRoomInput] = Field(default_factory=list)
    reviewContext: ReviewContextInput | None = None


class AdvisorVerifiedImpact(BaseModel):
    currentScheduledSessions: int = Field(ge=0)
    projectedScheduledSessions: int = Field(ge=0)
    requiredSessions: int = Field(ge=0)
    currentCompleteSections: int = Field(ge=0)
    projectedCompleteSections: int = Field(ge=0)
    totalSections: int = Field(ge=0)
    recommendationIds: list[str]
    solverStatus: Literal["complete", "impossible", "search-limit"]
    preservedSections: int | None = Field(default=None, ge=0, exclude_if=lambda value: value is None)
    movedSections: int | None = Field(default=None, ge=0, exclude_if=lambda value: value is None)
    preservedConformities: int | None = Field(default=None, ge=0, exclude_if=lambda value: value is None)
    totalConformities: int | None = Field(default=None, ge=0, exclude_if=lambda value: value is None)


class AdvisorReasoningStep(BaseModel):
    toolName: str
    inputSummary: str
    outputSummary: str


class AcademicAdvisorResponse(BaseModel):
    normativeContext: NormativeResponse | None = Field(default=None, exclude_if=lambda value: value is None)
    proposalId: str
    editVersion: int
    source: AdvisorSource
    summary: str
    bottlenecks: list[AdvisorBottleneck]
    recommendations: list[AdvisorRecommendation]

    verifiedImpact: AdvisorVerifiedImpact | None = Field(default=None, exclude_if=lambda value: value is None)
    reasoningSteps: list[AdvisorReasoningStep] = Field(default_factory=list)
