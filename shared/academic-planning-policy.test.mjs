import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_SECTION_OPENING_RULES,
  PLANNING_LIMITS,
  THESIS_COURSE_IDS,
  calculateOpenedSections,
  estimateDemandFromEligibleRate,
  fitCapacityToObservedSections,
  planningDefaults,
  resolveCourseTargetCapacity,
  resolveDefaultTargetCapacity,
  syntheticTeachingMetadata,
  validatePlanningPolicy,
  validateSectionOpeningRules,
} from './academic-planning-policy.mjs'
import { ACADEMIC_REVISION, validateAcademicRequest, validateAcademicResources } from './programacion-academica-api.mjs'

test('semester parity supplies editable 180/90 demand with 45 seats for all ten cycles', () => {
  for (let cycle = 1; cycle <= 10; cycle++) {
    assert.deepEqual(planningDefaults(cycle, '2027-I'), { estimatedDemand: cycle % 2 ? 180 : 90, targetCapacity: 45 })
    assert.deepEqual(planningDefaults(cycle, '2026-II'), { estimatedDemand: cycle % 2 ? 90 : 180, targetCapacity: 45 })
  }
  for (const cycle of [0, 11, 1.5, '1']) assert.throws(() => planningDefaults(cycle, '2027-I'))
  for (const period of ['2027-1', '27-I', '2027-III']) assert.throws(() => planningDefaults(1, period))
})

test('planning policy is optional and validated exactly when supplied', () => {
  const policy = { revision: 'FISI-PLANNING-1', period: '2027-I', allowAfternoon: false, allowSaturday: false }
  const request = { revision: ACADEMIC_REVISION, demands: [] }
  assert.doesNotThrow(() => validateAcademicRequest(request))
  assert.doesNotThrow(() => validateAcademicRequest({ ...request, planningPolicy: policy }))
  for (const change of [{ revision: 'unknown' }, { allowSaturday: 1 }, { period: '2027-1' }, { unknown: true }]) {
    assert.throws(() => validatePlanningPolicy({ ...policy, ...change }))
  }
})

test('whole synthetic inventory fits the new bounds without removing request limits', () => {
  const availability = [{ day: 1, startMinute: 480, endMinute: 1320 }]
  const resources = {
    teachers: Array.from({ length: 128 }, (_, index) => ({ id: `T${index}`, name: `Sintético ${index}`, courseIds: ['C1'], maxWeeklyMinutes: 2400, availability, ...syntheticTeachingMetadata(index) })),
    rooms: Array.from({ length: 128 }, (_, index) => ({ id: `R${index}`, name: `Aula ${index}`, kind: 'classroom', capacity: 45, availability })),
  }
  assert.doesNotThrow(() => validateAcademicResources(resources))
  const request = { revision: ACADEMIC_REVISION, demands: Array.from({ length: PLANNING_LIMITS.courses }, (_, index) => ({ courseId: `C${index}`, estimatedDemand: 180, targetCapacity: 45 })), resources }
  assert.doesNotThrow(() => validateAcademicRequest(request))
  for (const key of ['teachers', 'rooms']) {
    const overflow = structuredClone(resources)
    overflow[key].push({ ...overflow[key][0], id: 'OVERFLOW' })
    assert.throws(() => validateAcademicResources(overflow))
  }
})

test('configurable section opening rules assign thesis capacity 15, standard 45, and enforce boundaries without silent fallback', () => {
  for (const thesisId of THESIS_COURSE_IDS) {
    assert.equal(resolveCourseTargetCapacity(thesisId), 15)
  }
  assert.equal(resolveCourseTargetCapacity('20118104'), 45)
  assert.equal(resolveCourseTargetCapacity('20118104', DEFAULT_SECTION_OPENING_RULES, 30), 30)
  assert.equal(resolveCourseTargetCapacity('20118101', DEFAULT_SECTION_OPENING_RULES, 30), 15)

  const customRules = {
    defaultTargetCapacity: 40,
    thesisTargetCapacity: 12,
    thesisCourseIds: ['20118101'],
    minimumSectionsWhenPositiveDemand: 1,
  }
  assert.equal(resolveCourseTargetCapacity('20118101', customRules), 12)
  assert.equal(resolveCourseTargetCapacity('20118081', customRules), 40)

  assert.equal(calculateOpenedSections(0, 45), 0)
  assert.equal(calculateOpenedSections(1, 45), 1)
  assert.equal(calculateOpenedSections(45, 45), 1)
  assert.equal(calculateOpenedSections(46, 45), 2)
  assert.equal(calculateOpenedSections(15, 15), 1)
  assert.equal(calculateOpenedSections(16, 15), 2)
  assert.equal(calculateOpenedSections(1, 45, { ...customRules, minimumSectionsWhenPositiveDemand: 2 }), 2)

  for (const badRules of [
    null,
    {},
    { ...DEFAULT_SECTION_OPENING_RULES, defaultTargetCapacity: 0 },
    { ...DEFAULT_SECTION_OPENING_RULES, thesisTargetCapacity: -1 },
    { ...DEFAULT_SECTION_OPENING_RULES, minimumSectionsWhenPositiveDemand: 0 },
    { ...DEFAULT_SECTION_OPENING_RULES, thesisCourseIds: [''] },
    { ...DEFAULT_SECTION_OPENING_RULES, extra: true },
  ]) {
    assert.throws(() => validateSectionOpeningRules(badRules))
  }
})

test('eligible x historical choice rate model computes demand and sections cleanly and rejects invalid inputs', () => {
  assert.deepEqual(
    estimateDemandFromEligibleRate({ courseId: '20118104', eligibleCount: 60, historicalChoiceRate: 0.5, targetCapacity: 45 }),
    {
      courseId: '20118104',
      model: 'eligible-x-choice-rate',
      eligibleCount: 60,
      historicalChoiceRate: 0.5,
      rawDemand: 30,
      estimatedDemand: 30,
      targetCapacity: 45,
      requiredSections: 1,
    },
  )
  assert.equal(
    estimateDemandFromEligibleRate({ courseId: '20118101', eligibleCount: 40, historicalChoiceRate: 0.5, targetCapacity: 15 }).requiredSections,
    2,
  )
  assert.equal(
    estimateDemandFromEligibleRate({ courseId: '20118104', eligibleCount: 10, historicalChoiceRate: 0.25, targetCapacity: 45, rounding: 'ceil' }).estimatedDemand,
    3,
  )
  assert.equal(
    estimateDemandFromEligibleRate({ courseId: '20118104', eligibleCount: 10, historicalChoiceRate: 0.25, targetCapacity: 45, rounding: 'floor' }).estimatedDemand,
    2,
  )
  assert.equal(
    estimateDemandFromEligibleRate({ courseId: '20118104', eligibleCount: 0, historicalChoiceRate: 0.8, targetCapacity: 45 }).requiredSections,
    0,
  )
  assert.equal(
    estimateDemandFromEligibleRate({ courseId: '20118104', eligibleCount: 50, historicalChoiceRate: 0, targetCapacity: 45 }).requiredSections,
    0,
  )
  for (const invalid of [
    { courseId: '20118104', eligibleCount: -1, historicalChoiceRate: 0.5, targetCapacity: 45 },
    { courseId: '20118104', eligibleCount: 10, historicalChoiceRate: 1.1, targetCapacity: 45 },
    { courseId: '20118104', eligibleCount: 10, historicalChoiceRate: -0.1, targetCapacity: 45 },
    { courseId: '20118104', eligibleCount: 10, historicalChoiceRate: Number.NaN, targetCapacity: 45 },
    { courseId: '20118104', eligibleCount: 10, historicalChoiceRate: 0.5, targetCapacity: 0 },
    { courseId: '20118104', eligibleCount: 10, historicalChoiceRate: 0.5, targetCapacity: 45, rounding: 'truncate' },
    { courseId: '20118104', eligibleCount: 10, historicalChoiceRate: 0.5, targetCapacity: 45, extra: 1 },
  ]) {
    assert.throws(() => estimateDemandFromEligibleRate(invalid))
  }
})

test('fitted capacity reproduces observed sections, prefers the larger capacity on ties and stays within the rule cap', () => {
  assert.equal(fitCapacityToObservedSections(106, 3, 45), 45)
  assert.equal(fitCapacityToObservedSections(16, 6, 45), 3)
  assert.equal(calculateOpenedSections(16, fitCapacityToObservedSections(16, 6, 45)), 6)
  assert.equal(fitCapacityToObservedSections(126, 10, 15), 13)
  assert.equal(fitCapacityToObservedSections(1, 1, 45), 45)
  // 23 students in 7 groups has no exact integer capacity: 4 gives 6, 3 gives 8; the larger wins the tie.
  assert.equal(fitCapacityToObservedSections(23, 7, 15), 4)
  // More observed groups than students cannot be reproduced: capacity 1 is the closest.
  assert.equal(fitCapacityToObservedSections(2, 5, 45), 1)
  for (const [enrolled, sections, max] of [[0, 1, 45], [10, 0, 45], [10, 1, 0], [1.5, 1, 45]]) {
    assert.throws(() => fitCapacityToObservedSections(enrolled, sections, max))
  }
})

test('default capacity is fitted only for observed course history; other bases keep the rule capacity', () => {
  const history = { estimationBasis: 'course-history', baseDemand: 16, observedSections: 6 }
  assert.equal(resolveDefaultTargetCapacity('INO206', history), 3)
  assert.equal(resolveDefaultTargetCapacity('20118101', { estimationBasis: 'course-history', baseDemand: 126, observedSections: 10 }), 13)
  assert.equal(resolveDefaultTargetCapacity('INO104', { estimationBasis: 'no-observed-offer', baseDemand: 0, observedSections: null }), 45)
  assert.equal(resolveDefaultTargetCapacity('SYN-1', { estimationBasis: 'cycle-average-fallback', baseDemand: 30, observedSections: null }), 45)
  assert.equal(resolveDefaultTargetCapacity('20118081', undefined), 15)
  assert.equal(resolveDefaultTargetCapacity('INO206', { ...history, baseDemand: 0 }), 45)
})
