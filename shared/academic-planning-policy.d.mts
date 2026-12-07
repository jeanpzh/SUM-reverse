export const PLANNING_LIMITS: Readonly<{ courses: 96; teachers: 128; rooms: 128; sessions: 1024 }>
export const THESIS_COURSE_IDS: readonly string[]
export type SectionOpeningRules = {
  defaultTargetCapacity: number
  thesisTargetCapacity: number
  thesisCourseIds: readonly string[]
  minimumSectionsWhenPositiveDemand: number
}
export const DEFAULT_SECTION_OPENING_RULES: Readonly<SectionOpeningRules>
export function validateSectionOpeningRules(value: unknown): asserts value is SectionOpeningRules
export function resolveCourseTargetCapacity(courseId: string, rules?: SectionOpeningRules, catalogTargetCapacity?: number): number
export function fitCapacityToObservedSections(enrolled: number, observedSections: number, maxCapacity: number): number
export function resolveDefaultTargetCapacity(courseId: string, demandMeta?: { estimationBasis: string; baseDemand: number; observedSections: number | null } | null, rules?: SectionOpeningRules): number
export function calculateOpenedSections(estimatedDemand: number, targetCapacity: number, rules?: SectionOpeningRules): number
export type EligibleChoiceRateRounding = 'round' | 'ceil' | 'floor'
export type EligibleChoiceRateInput = {
  courseId: string
  eligibleCount: number
  historicalChoiceRate: number
  targetCapacity: number
  rounding?: EligibleChoiceRateRounding
}
export type EligibleChoiceRateEstimate = {
  courseId: string
  model: 'eligible-x-choice-rate'
  eligibleCount: number
  historicalChoiceRate: number
  rawDemand: number
  estimatedDemand: number
  targetCapacity: number
  requiredSections: number
}
export function validateEligibleChoiceRateInput(value: unknown): asserts value is EligibleChoiceRateInput
export function estimateDemandFromEligibleRate(input: EligibleChoiceRateInput, rules?: SectionOpeningRules): EligibleChoiceRateEstimate
export type PlanningPeriod = `${number}-${'I' | 'II'}`
export type PlanningPolicy = { revision: 'FISI-PLANNING-1'; period: PlanningPeriod; allowAfternoon: boolean; allowSaturday: boolean }
export function isPlanningPeriod(value: unknown): value is PlanningPeriod
export function validatePlanningPolicy(value: unknown): asserts value is PlanningPolicy
export function planningDefaults(cycle: number, period: PlanningPeriod): { estimatedDemand: number; targetCapacity: number }
export function syntheticTeachingMetadata(index?: number): { facultyId: 'FISI'; category: 'principal' | 'asociado' | 'auxiliar'; qualificationSource: 'synthetic' }
