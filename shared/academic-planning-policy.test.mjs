import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_SECTION_OPENING_RULES,
  PLANNING_LIMITS,
  THESIS_COURSE_IDS,
  calculateOpenedSections,
  estimateDemandFromEligibleRate,
  planningDefaults,
  resolveCourseTargetCapacity,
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
