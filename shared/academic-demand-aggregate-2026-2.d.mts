import type { AcademicCatalog } from './programacion-academica-api.mjs'

export const OBSERVED_AGGREGATE_2026_2_SOURCE_ID: 'observed-aggregate-2026-2'
export const OBSERVED_AGGREGATE_2026_2_REVISION: 'DEMAND-AGG-2026-2-V1'
export const OBSERVED_AGGREGATE_2026_2_CUTOFF_PERIOD: '2026-2'
export const OBSERVED_AGGREGATE_2026_2_PLAN_ID: 'PLAN-2018'
export const OBSERVED_AGGREGATE_2026_2_LABEL: string
export const OBSERVED_AGGREGATE_2026_2_REFERENCE: string
export const OBSERVED_AGGREGATE_2026_2_LIMITATIONS: readonly string[]
export const NO_OBSERVED_OFFER_NOTICE_2026_2: string

export type ObservedAggregateCourseRecord = Readonly<{
  courseId: string
  cycle: number
  enrolled: number
  observedSections: number
  observedTotalCap: number
}>

export type CycleAggregateSummary = Readonly<{
  cycle: number
  courseCount: number
  totalEnrolled: number
  averageDemand: number
  exactAverage: number
}>

export type ObservedAggregateDataset = {
  label: string
  evidenceClass: 'observed'
  rowsByCourse: Map<string, ObservedAggregateCourseRecord>
  noObservedOfferCourseIds: Set<string>
  cycleAverages: Map<number, CycleAggregateSummary>
  totalEnrollments: number
  totalObservedSections: number
}

export type DemandEstimationBasis = 'course-history' | 'cycle-average-fallback' | 'no-observed-offer'

export type ResolvedAggregateCourseDemand = {
  courseId: string
  baseDemand: number
  estimationBasis: DemandEstimationBasis
  isFallback: boolean
  observedSections: number | null
  observedTotalCap: number | null
  notice: string | null
}

export const OBSERVED_AGGREGATE_2026_2_ROWS: readonly ObservedAggregateCourseRecord[]
export const OBSERVED_AGGREGATE_2026_2_NO_OFFER_COURSE_IDS: readonly string[]
export const OBSERVED_AGGREGATE_2026_2_TOTAL_ENROLLMENTS: number
export const OBSERVED_AGGREGATE_2026_2_TOTAL_OBSERVED_SECTIONS: number
export const OBSERVED_AGGREGATE_2026_2_DATASET: ObservedAggregateDataset

export function createObservedAggregateDataset(
  rows?: readonly ObservedAggregateCourseRecord[],
  noObservedOfferCourseIds?: readonly string[],
  label?: string,
): ObservedAggregateDataset

export function resolveObservedAggregateCourseDemand(
  course: { courseId: string; cycle?: number },
  dataset?: ObservedAggregateDataset,
): ResolvedAggregateCourseDemand

export function validateObservedAggregateAgainstCatalog(
  catalog: Pick<AcademicCatalog, 'courses'>,
  dataset?: ObservedAggregateDataset,
): void
