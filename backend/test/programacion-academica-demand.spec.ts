import { describe, expect, it } from 'vitest'
import { createDemoCatalog } from '../src/programacion-academica/demo-catalog.js'
import { createDemandSources } from '../src/programacion-academica/demand-fixtures.js'
import type { DemandLearner } from '../src/programacion-academica/demand-fixtures.js'
import {
  estimateAcademicDemand,
  estimateAggregateDemandRow,
  estimateCourseDemandFromEligibleRow,
  estimateDemandFromEligibleRate,
} from '../src/programacion-academica/demand-estimator.js'
import { calculateRequiredSectionsWithRules, resolveCourseTargetCapacity } from '../src/programacion-academica/section-sizing.js'
import {
  NO_OBSERVED_OFFER_NOTICE_2026_2,
  OBSERVED_AGGREGATE_2026_2_DATASET,
  OBSERVED_AGGREGATE_2026_2_NO_OFFER_COURSE_IDS,
  OBSERVED_AGGREGATE_2026_2_ROWS,
  OBSERVED_AGGREGATE_2026_2_TOTAL_ENROLLMENTS,
  OBSERVED_AGGREGATE_2026_2_TOTAL_OBSERVED_SECTIONS,
  createObservedAggregateDataset,
  resolveObservedAggregateCourseDemand,
  validateObservedAggregateAgainstCatalog,
} from '../../shared/academic-demand-aggregate-2026-2.mjs'
import { THESIS_COURSE_IDS, resolveDefaultTargetCapacity } from '../../shared/academic-planning-policy.mjs'

const catalog = createDemoCatalog()
const sources = createDemandSources(catalog)
const request = (sourceId: 'existing-regular-v1' | 'independent-120-v1' = 'independent-120-v1', targetCapacity = 25) => ({
  revision: 'PA-DEMO-1', sourceId, targetPeriod: '2027-I',
  courses: [{ courseId: '20118104', targetCapacity }],
})
const row = (sourceId: 'existing-regular-v1' | 'independent-120-v1' = 'independent-120-v1', capacity = 25) =>
  estimateAcademicDemand(catalog, sources, request(sourceId, capacity)).rows[0]!

function oneLearner(changes: Partial<DemandLearner> = {}): DemandLearner {
  const original = sources.get('independent-120-v1')!.records[0]!.learner
  return { ...structuredClone(original), identity: 'SYN-TEST-001', attempts: [], equivalentCourseCodes: [], ...changes }
}

function setPopulation(learners: DemandLearner[]): void {
  const source = sources.get('existing-regular-v1')!
  source.records = learners.map((learner, index) => ({ learner, recordId: `test-${index + 1}` }))
  source.metadata.populationSize = learners.length
  source.metadata.recordCount = learners.length
  source.metadata.duplicateRecords = 0
}

describe('synthetic academic demand estimation', () => {
  it('uses only two regular SIS profiles and isolates the independent 120-profile formula', () => {
    const regular = row('existing-regular-v1')
    expect(sources.get('existing-regular-v1')!.metadata.populationSize).toBe(2)
    expect(regular.eligible + regular.nonEligible + regular.insufficient).toBe(2)
    expect(sources.get('independent-120-v1')!.metadata.populationSize).toBe(120)
    expect(sources.get('independent-120-v1')!.metadata.recordCount).toBe(132)
    expect(sources.get('independent-120-v1')!.metadata.duplicateRecords).toBe(12)
    expect(row()).toMatchObject({ eligible: 60, retakeEligible: 24, nonEligible: 36, insufficient: 24, baseDemand: 60 })
  })

  it('counts each stable identity once despite duplicate records and multiple failed attempts', () => {
    const result = row()
    expect(result.eligible).toBe(60)
    expect(result.retakeEligible).toBe(24)
    expect(result.reasons.find((reason) => reason.code === 'PREREQUISITE_NOT_MET')?.count).toBe(12)
  })

  it('marks contradictory duplicate identities insufficient without merging their approvals', () => {
    const source = sources.get('existing-regular-v1')!
    const original = source.records[0]!
    const conflict = structuredClone(original)
    conflict.recordId = 'conflict-copy'
    conflict.learner.attempts.push({ courseCode: '20118104', period: '2026-1', result: 'approved' })
    source.records.push(conflict)
    source.metadata.recordCount++
    source.metadata.duplicateRecords++
    const result = row('existing-regular-v1')
    expect(result.insufficient).toBe(1)
    expect(result.reasons.find((reason) => reason.code === 'INVALID_RECORD')?.count).toBe(1)
    source.records.pop()
    source.metadata.recordCount--
    source.metadata.duplicateRecords--
  })

  it('treats reordered identical duplicate projections as the same record', () => {
    const source = sources.get('existing-regular-v1')!
    const duplicate = structuredClone(source.records[0]!)
    duplicate.recordId = 'reordered-copy'
    duplicate.learner.courses.reverse()
    duplicate.learner.attempts.reverse()
    source.records.push(duplicate)
    source.metadata.recordCount++
    source.metadata.duplicateRecords++
    expect(row('existing-regular-v1').insufficient).toBe(0)
    source.records.pop()
    source.metadata.recordCount--
    source.metadata.duplicateRecords--
  })

  it('filters attempts after cutoff and recognizes a later approval at or before cutoff', () => {
    const learner = oneLearner({ attempts: [
      { courseCode: '20118095', period: '2026-1', result: 'approved' },
      { courseCode: '20118104', period: '2025-1', result: 'failed' },
      { courseCode: '20118104', period: '2026-2', result: 'approved' },
    ] })
    setPopulation([learner])
    expect(row('existing-regular-v1')).toMatchObject({ eligible: 1, retakeEligible: 1 })
    learner.attempts.push({ courseCode: '20118104', period: '2026-1', result: 'approved' })
    expect(row('existing-regular-v1')).toMatchObject({ eligible: 0, nonEligible: 1, retakeEligible: 0 })
  })

  it('requires all prerequisites and accepts an explicit equivalence for the course or its prerequisite', () => {
    const learner = oneLearner({
      courses: [
        { courseCode: '20118104', name: 'ERP', prerequisiteIds: ['P1', 'P2'] },
        { courseCode: 'P1', name: 'Prerequisite one', prerequisiteIds: [] },
        { courseCode: 'P2', name: 'Prerequisite two', prerequisiteIds: [] },
      ],
      attempts: [{ courseCode: 'P1', period: '2026-1', result: 'approved' }],
    })
    setPopulation([learner])
    expect(row('existing-regular-v1')).toMatchObject({ eligible: 0, nonEligible: 1 })
    learner.equivalentCourseCodes = ['P2']
    expect(row('existing-regular-v1')).toMatchObject({ eligible: 1, nonEligible: 0 })
    learner.equivalentCourseCodes = ['20118104']
    expect(row('existing-regular-v1')).toMatchObject({ eligible: 0, nonEligible: 1 })
  })

  it('keeps unknown plan, mapping, history and equivalence states out of eligible counts', () => {
    const learner = oneLearner({ attempts: [{ courseCode: '20118095', period: '2026-1', result: 'approved' }], planKnown: false })
    setPopulation([learner])
    expect(row('existing-regular-v1').reasons).toContainEqual(expect.objectContaining({ category: 'insufficient', code: 'UNKNOWN_PLAN', count: 1 }))
    learner.planKnown = true
    learner.historyKnown = false
    expect(row('existing-regular-v1').reasons).toContainEqual(expect.objectContaining({ code: 'UNKNOWN_HISTORY', count: 1 }))
    learner.historyKnown = true
    learner.equivalencesKnown = false
    learner.equivalentCourseCodes = ['20118104']
    expect(row('existing-regular-v1').reasons).toContainEqual(expect.objectContaining({ code: 'UNKNOWN_EQUIVALENCES', count: 1 }))
    learner.equivalentCourseCodes = []
    learner.equivalencesKnown = true
    learner.courses.find((course) => course.courseCode === '20118104')!.prerequisiteIds = ['UNMAPPED']
    expect(row('existing-regular-v1').reasons).toContainEqual(expect.objectContaining({ code: 'INVALID_MAPPING', count: 1 }))
  })

  it('uses the existing section-sizing calculation for zero, exact and rounded capacities', () => {
    const learners = Array.from({ length: 3 }, (_, index) => oneLearner({
      identity: `SYN-SECTION-${index + 1}`,
      attempts: [{ courseCode: '20118095', period: '2026-1', result: 'approved' }],
    }))
    setPopulation(learners)
    expect(estimateAcademicDemand(catalog, sources, { ...request('existing-regular-v1'), courses: [{ courseId: '20118104', targetCapacity: 3 }] }).rows[0]!.suggestedSections).toBe(1)
    expect(estimateAcademicDemand(catalog, sources, { ...request('existing-regular-v1'), courses: [{ courseId: '20118104', targetCapacity: 2 }] }).rows[0]!.suggestedSections).toBe(2)
    expect(estimateAcademicDemand(catalog, sources, { ...request('existing-regular-v1'), courses: [{ courseId: '20118104', targetCapacity: 4 }] }).rows[0]!.suggestedSections).toBe(1)
    for (const learner of learners) learner.attempts.push({ courseCode: '20118104', period: '2025-1', result: 'approved' })
    expect(estimateAcademicDemand(catalog, sources, request('existing-regular-v1')).rows[0]!.suggestedSections).toBe(0)
  })

  it('keeps malformed dates and courses outside a learner plan out of the eligible total', () => {
    const outsidePlan = oneLearner({ identity: 'SYN-OUTSIDE-001', courses: oneLearner().courses.filter((course) => course.courseCode !== '20118104'), attempts: [] })
    const malformed = oneLearner({ identity: 'SYN-MALFORMED-001', attempts: [{ courseCode: '20118095', period: '2026-1', result: 'approved' }] })
    Reflect.set(malformed.attempts[0]!, 'period', '20X6-1')
    setPopulation([outsidePlan, malformed])
    const result = row('existing-regular-v1')
    expect(result.eligible).toBe(0)
    expect(result.nonEligible).toBe(1)
    expect(result.insufficient).toBe(1)
    expect(result.reasons).toContainEqual(expect.objectContaining({ code: 'COURSE_NOT_IN_PLAN', count: 1 }))
    expect(result.reasons).toContainEqual(expect.objectContaining({ code: 'INVALID_RECORD', count: 1 }))
  })

  it('counts a stable identity with missing projection fields as insufficient instead of throwing', () => {
    setPopulation([oneLearner({ identity: 'SYN-MISSING-PROJECTION-001' })])
    sources.get('existing-regular-v1')!.records[0]!.learner.courses = undefined as unknown as DemandLearner['courses']
    const result = row('existing-regular-v1')
    expect(result.insufficient).toBe(1)
    expect(result.reasons).toContainEqual(expect.objectContaining({ category: 'insufficient', code: 'INVALID_RECORD', count: 1 }))
  })

  it('rejects invalid capacities, unknown course IDs, stale revisions and client-supplied authority', () => {
    expect(() => estimateAcademicDemand(catalog, sources, { ...request(), extra: 'authority' })).toThrow()
    expect(() => estimateAcademicDemand(catalog, sources, { ...request(), revision: 'OLD' })).toThrow()
    expect(() => estimateAcademicDemand(catalog, sources, { ...request(), courses: [{ courseId: 'UNKNOWN', targetCapacity: 1 }] })).toThrow()
    expect(() => estimateAcademicDemand(catalog, sources, { ...request(), courses: [{ courseId: '20118104', targetCapacity: 0 }] })).toThrow()
    expect(() => estimateAcademicDemand(catalog, sources, { ...request(), courses: [{ courseId: '20118104', targetCapacity: Number.MAX_SAFE_INTEGER + 1 }] })).toThrow()
  })
})

describe('observed-aggregate-2026-2 demand estimator and configurable section rules', () => {
  it('validates that every observed and no-offer courseId exists in PA-DEMO catalog and rejects missing courses', () => {
    expect(OBSERVED_AGGREGATE_2026_2_ROWS).toHaveLength(50)
    expect(OBSERVED_AGGREGATE_2026_2_NO_OFFER_COURSE_IDS).toHaveLength(6)
    expect(OBSERVED_AGGREGATE_2026_2_TOTAL_ENROLLMENTS).toBe(1320)
    expect(OBSERVED_AGGREGATE_2026_2_TOTAL_OBSERVED_SECTIONS).toBe(123)
    expect(() => validateObservedAggregateAgainstCatalog(catalog, OBSERVED_AGGREGATE_2026_2_DATASET)).not.toThrow()

    const brokenDataset = createObservedAggregateDataset([
      ...OBSERVED_AGGREGATE_2026_2_ROWS,
      { courseId: 'NO-EXISTE-999', cycle: 1, enrolled: 5, observedSections: 1, observedTotalCap: 10 },
    ], OBSERVED_AGGREGATE_2026_2_NO_OFFER_COURSE_IDS)
    expect(() => validateObservedAggregateAgainstCatalog(catalog, brokenDataset)).toThrow(/NO-EXISTE-999/)
  })

  it('uses observed 2026-2 enrolled counts, thesis capacity 15, standard 45, and computes 72 sections across the catalog', () => {
    const courses = catalog.courses.map((course) => ({
      courseId: course.courseId,
      targetCapacity: resolveCourseTargetCapacity(course.courseId),
    }))
    const estimate = estimateAcademicDemand(catalog, sources, {
      revision: 'PA-DEMO-1',
      sourceId: 'observed-aggregate-2026-2',
      targetPeriod: '2027-I',
      courses,
    })

    expect(estimate.source).toMatchObject({
      id: 'observed-aggregate-2026-2',
      kind: 'synthetic',
      evidenceClass: 'observed',
      cutoffPeriod: '2026-2',
      planId: 'PLAN-2018',
      populationSize: 0,
      recordCount: 1320,
      duplicateRecords: 0,
    })
    expect(estimate.source.limitations.some((item) => item.includes('plan 2023'))).toBe(true)

    const byId = new Map(estimate.rows.map((item) => [item.courseId, item]))
    // Thesis courses: 15 per group by default
    for (const thesisId of THESIS_COURSE_IDS) {
      expect(byId.get(thesisId)!.targetCapacity).toBe(15)
    }
    expect(byId.get('20118081')).toMatchObject({ baseDemand: 23, targetCapacity: 15, suggestedSections: 2, estimationBasis: 'course-history', isFallback: false })
    expect(byId.get('20118091')).toMatchObject({ baseDemand: 52, targetCapacity: 15, suggestedSections: 4, estimationBasis: 'course-history', isFallback: false })
    expect(byId.get('20118101')).toMatchObject({ baseDemand: 126, targetCapacity: 15, suggestedSections: 9, estimationBasis: 'course-history', isFallback: false })
    expect(byId.get('20118104')).toMatchObject({ baseDemand: 106, targetCapacity: 45, suggestedSections: 3, estimationBasis: 'course-history', isFallback: false, observedSections: 3, observedTotalCap: 117 })

    // Courses without observed offer: demand 0, sections 0, explicit notice
    for (const noOfferId of OBSERVED_AGGREGATE_2026_2_NO_OFFER_COURSE_IDS) {
      expect(byId.get(noOfferId)).toMatchObject({
        baseDemand: 0,
        suggestedSections: 0,
        estimationBasis: 'no-observed-offer',
        isFallback: false,
        observedSections: null,
        observedTotalCap: null,
        notice: NO_OBSERVED_OFFER_NOTICE_2026_2,
      })
    }

    const totalNewSections = estimate.rows.reduce((sum, item) => sum + item.suggestedSections, 0)
    expect(totalNewSections).toBe(72)
  })

  it('fitted default capacities reproduce the observed 2026-2 groups and approach the 123 observed sections', () => {
    expect(estimateAggregateDemandRow({ courseId: 'INO206', cycle: 2 })).toMatchObject({ targetCapacity: 3, suggestedSections: 6 })
    const estimate = estimateAcademicDemand(catalog, sources, {
      revision: 'PA-DEMO-1',
      sourceId: 'observed-aggregate-2026-2',
      targetPeriod: '2027-I',
      courses: catalog.courses.map((course) => ({
        courseId: course.courseId,
        targetCapacity: resolveDefaultTargetCapacity(course.courseId, resolveObservedAggregateCourseDemand(course)),
      })),
    })
    const byId = new Map(estimate.rows.map((item) => [item.courseId, item]))
    expect(byId.get('20118104')).toMatchObject({ baseDemand: 106, targetCapacity: 45, suggestedSections: 3, observedSections: 3 })
    expect(byId.get('20118101')).toMatchObject({ baseDemand: 126, targetCapacity: 13, suggestedSections: 10, observedSections: 10 })
    expect(byId.get('INO206')).toMatchObject({ baseDemand: 16, targetCapacity: 3, suggestedSections: 6, observedSections: 6 })
    for (const noOfferId of OBSERVED_AGGREGATE_2026_2_NO_OFFER_COURSE_IDS) {
      expect(byId.get(noOfferId)).toMatchObject({ targetCapacity: 45, suggestedSections: 0 })
    }
    const observed = estimate.rows.filter((row) => row.estimationBasis === 'course-history')
    const exact = observed.filter((row) => row.suggestedSections === row.observedSections)
    expect(observed.reduce((sum, row) => sum + (row.observedSections ?? 0), 0)).toBe(123)
    expect(estimate.rows.reduce((sum, item) => sum + item.suggestedSections, 0)).toBe(121)
    expect(exact).toHaveLength(48)
  })

  it('uses explicit cycle-average fallback when a course lacks history and is not marked no-observed-offer', () => {
    const fallbackRow = estimateAggregateDemandRow({ courseId: 'SYN-NEW-CYCLE-6', cycle: 6 }, 45, OBSERVED_AGGREGATE_2026_2_DATASET)
    // Cycle 6 observed: [10, 6, 12, 4, 12, 11, 13] -> sum=68 / 7 = 9.714 -> round=10
    expect(fallbackRow).toMatchObject({
      courseId: 'SYN-NEW-CYCLE-6',
      baseDemand: 10,
      targetCapacity: 45,
      suggestedSections: 1,
      estimationBasis: 'cycle-average-fallback',
      isFallback: true,
      observedSections: null,
      observedTotalCap: null,
    })
    expect(fallbackRow.notice).toMatch(/Respaldo por ciclo.*ciclo 6.*10/)

    // When even the cycle has no observed courses, never invent demand
    const emptyDataset = createObservedAggregateDataset(
      [{ courseId: 'C1', cycle: 1, enrolled: 20, observedSections: 1, observedTotalCap: 45 }],
      [],
    )
    const noCycleRow = estimateAggregateDemandRow({ courseId: 'C-NO-CYCLE', cycle: 9 }, 45, emptyDataset)
    expect(noCycleRow).toMatchObject({
      baseDemand: 0,
      suggestedSections: 0,
      estimationBasis: 'no-observed-offer',
      isFallback: false,
    })
    expect(noCycleRow.notice).toContain(NO_OBSERVED_OFFER_NOTICE_2026_2)
  })

  it('handles demand 0, 1, exact capacity, and capacity + 1 boundaries with configurable section rules', () => {
    expect(calculateRequiredSectionsWithRules({ courseId: '20118104', estimatedDemand: 0 })).toMatchObject({ targetCapacity: 45, requiredSections: 0 })
    expect(calculateRequiredSectionsWithRules({ courseId: '20118104', estimatedDemand: 1 })).toMatchObject({ targetCapacity: 45, requiredSections: 1 })
    expect(calculateRequiredSectionsWithRules({ courseId: '20118104', estimatedDemand: 45 })).toMatchObject({ targetCapacity: 45, requiredSections: 1 })
    expect(calculateRequiredSectionsWithRules({ courseId: '20118104', estimatedDemand: 46 })).toMatchObject({ targetCapacity: 45, requiredSections: 2 })
    expect(calculateRequiredSectionsWithRules({ courseId: '20118081', estimatedDemand: 15 })).toMatchObject({ targetCapacity: 15, requiredSections: 1 })
    expect(calculateRequiredSectionsWithRules({ courseId: '20118081', estimatedDemand: 16 })).toMatchObject({ targetCapacity: 15, requiredSections: 2 })
  })

  it('prepares the eligible x historical choice rate model on top of learner eligibility rows', () => {
    const learnerRow = row('independent-120-v1', 45)
    expect(learnerRow.eligible).toBe(60)
    const projected = estimateCourseDemandFromEligibleRow(learnerRow, 0.75)
    expect(projected).toEqual({
      courseId: '20118104',
      model: 'eligible-x-choice-rate',
      eligibleCount: 60,
      historicalChoiceRate: 0.75,
      rawDemand: 45,
      estimatedDemand: 45,
      targetCapacity: 45,
      requiredSections: 1,
    })
    expect(estimateDemandFromEligibleRate({ courseId: '20118081', eligibleCount: 60, historicalChoiceRate: 0.5, targetCapacity: 15 })).toMatchObject({
      estimatedDemand: 30,
      requiredSections: 2,
    })
  })
})

