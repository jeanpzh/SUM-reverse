/**
 * Property-based tests turning every historical backend/shared bugfix commit
 * and Z3 counterexample into universal fast-check properties.
 */
import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { DURATION_BUCKETS_MS as POOL_BUCKETS, LabeledHistogram } from '../src/persistence/postgres.js'
import { DURATION_BUCKETS_MS as STORE_BUCKETS, StoreMetrics, classifyStorageError } from '../src/persistence/store-metrics.js'
import { validateAcademicSchedule, intervalsOverlap } from '../src/programacion-academica/schedule-validator.js'
import { generateAcademicSchedule } from '../src/programacion-academica/schedule-generator.js'
import { validateSectionDelivery } from '../src/programacion-academica/section-delivery.js'
import { evaluateSubmissionRules, REGULAR_CREDIT_LOAD } from '../src/matricula-regular/rules.js'
import { THESIS_COURSE_IDS } from '../../shared/academic-planning-policy.mjs'
import {
  applyRoundOperationToTeacher,
  isRoundReviewReady,
  subtractRoundIntervals,
} from '../../shared/programacion-academica-rounds.mjs'
import {
  proposeReadjustment,
  readjustedEstimatedDemand,
  readjustmentSectionId,
} from '../../shared/programacion-academica-readjustment.mjs'
import {
  evaluateCreditRange,
  evaluateRetakeInclusion,
  resolveEnrollmentRuleProfile,
} from '../../shared/enrollment-rule-profiles.mjs'

const intervalArb = fc.record({
  day: fc.integer({ min: 1, max: 7 }),
  startMinute: fc.integer({ min: 0, max: 1400 }),
  duration: fc.integer({ min: 1, max: 240 }),
}).map(({ day, startMinute, duration }) => ({
  day,
  startMinute,
  endMinute: Math.min(1440, startMinute + duration),
})).filter((w) => w.startMinute < w.endMinute)

describe('Historical bugfixes & Z3 invariants as property tests', () => {
  // @bugfix 08e4b06 & d394c49 — Duration buckets aligned and cumulative histograms monotonic
  it('@bugfix 08e4b06/d394c49: pool and store duration buckets stay aligned and cumulative histograms stay monotonic', () => {
    expect([...POOL_BUCKETS]).toEqual([...STORE_BUCKETS])
    for (let i = 1; i < POOL_BUCKETS.length; i++) {
      expect(POOL_BUCKETS[i]!).toBeGreaterThan(POOL_BUCKETS[i - 1]!)
    }

    fc.assert(
      fc.property(
        fc.array(fc.double({ min: 0, max: 40_000, noNaN: true, noDefaultInfinity: true }), { minLength: 1, maxLength: 60 }),
        (durations) => {
          const hist = new LabeledHistogram(['route_group'], POOL_BUCKETS)
          const store = new StoreMetrics()
          for (const d of durations) {
            hist.observe(['solicitudes'], d)
            store.recordSubmit('accepted', {
              preLock: d * 0.1,
              sectionLockFirst: d * 0.1,
              sectionLockWait: d * 0.2,
              critical: d * 0.4,
              commit: d * 0.1,
              total: d,
              statements: 10,
            })
          }
          const series = hist.snapshot()[0]!
          expect(series.count).toBe(durations.length)
          expect(series.buckets.reduce((a, b) => a + b, 0)).toBe(series.count)
          const snap = store.snapshot()
          expect(snap.submitPhaseMs.total.accepted.count).toBe(durations.length)
          expect(snap.submitPhaseMs.total.accepted.buckets.reduce((a, b) => a + b, 0)).toBe(durations.length)
        },
      ),
      { numRuns: 100 },
    )
  })

  // @bugfix 8af63cc & d394c49 — Storage error classifier always produces allowlisted cause
  it('@bugfix 8af63cc/d394c49: classifyStorageError always maps arbitrary PG/pool errors into bounded causes', () => {
    const allowed = new Set(['lock_timeout', 'deadlock', 'serialization', 'statement_timeout', 'pool_timeout', 'other'])
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant({ code: '55P03', message: 'lock timeout' }),
          fc.constant({ code: '40P01', message: 'deadlock detected' }),
          fc.constant({ code: '40001', message: 'could not serialize' }),
          fc.constant({ code: '57014', message: 'statement timeout' }),
          fc.record({ message: fc.string() }),
          fc.string(),
          fc.constant(null),
        ),
        (err) => {
          const cause = classifyStorageError(err)
          expect(allowed.has(cause)).toBe(true)
        },
      ),
      { numRuns: 100 },
    )
  })

  // @bugfix INV-03 — Half-open interval overlap symmetry & adjacency
  it('@bugfix INV-03: intervalsOverlap is symmetric and adjacent intervals never overlap', () => {
    fc.assert(
      fc.property(intervalArb, intervalArb, (a, b) => {
        expect(intervalsOverlap(a, b)).toBe(intervalsOverlap(b, a))
        if (a.day === b.day && (a.endMinute === b.startMinute || b.endMinute === a.startMinute)) {
          expect(intervalsOverlap(a, b)).toBe(false)
        }
      }),
      { numRuns: 200 },
    )
  })

  // @bugfix INV-11 — Thesis teacher eligibility enforced by validateAcademicSchedule under planningPolicy
  it('@bugfix INV-11: validateAcademicSchedule rejects non-FISI/non-synthetic teachers on THESIS_COURSE_IDS under planningPolicy', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...THESIS_COURSE_IDS),
        fc.constantFrom('EXTERNAL', 'DERECHO', 'MEDICINA', undefined),
        fc.integer({ min: 480, max: 1080 }),
        (thesisCourse, facultyId, start) => {
          const res = validateAcademicSchedule(
            {
              courses: [thesisCourse],
              teachers: [
                {
                  id: 'T1',
                  courseIds: [thesisCourse],
                  availability: [{ day: 1, startMinute: 480, endMinute: 1320 }],
                  maxWeeklyMinutes: 600,
                  ...(facultyId ? { facultyId } : {}),
                },
              ],
              rooms: [{ id: 'R1', capacity: 45, availability: [{ day: 1, startMinute: 480, endMinute: 1320 }], kind: 'classroom' }],
              sections: [{ id: 'S1', courseId: thesisCourse, capacity: 30, cycle: 8, ordinal: 1 }],
              assignments: [{ id: 'A1', sectionId: 'S1', teacherId: 'T1', roomId: 'R1', interval: { day: 1, startMinute: start, endMinute: start + 120 }, sessionType: 'T' }],
              compatibleGroups: [],
            },
            { planningPolicy: true },
          )
          expect(res.valid).toBe(false)
          expect(res.issues.some((i) => i.code === 'TEACHER_NOT_QUALIFIED')).toBe(true)
        },
      ),
      { numRuns: 60 },
    )
  })

  // @bugfix INV-12 & INV-06 & 7f03c55 — Teacher rounds monotonicity & exact interval subtraction
  it('@bugfix INV-12/7f03c55: limit-teacher-load is monotonically non-increasing for all capacities', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 2400 }), fc.integer({ min: 0, max: 2400 }), (curMax, opMax) => {
        const next = applyRoundOperationToTeacher(
          { id: 'T1', maxWeeklyMinutes: curMax, availability: [] },
          { type: 'limit-teacher-load', teacherId: 'T1', maxWeeklyMinutes: opMax },
        )
        expect(next).not.toBeNull()
        expect(next!.maxWeeklyMinutes).toBeLessThanOrEqual(curMax)
        expect(next!.maxWeeklyMinutes).toBe(Math.min(curMax, opMax))
      }),
      { numRuns: 150 },
    )
  })

  it('@bugfix INV-06/7f03c55: subtractRoundIntervals exact minute membership & sorted merged output', () => {
    fc.assert(
      fc.property(
        fc.array(intervalArb, { minLength: 1, maxLength: 5 }),
        fc.array(intervalArb, { minLength: 1, maxLength: 5 }),
        (avail, cuts) => {
          const out = subtractRoundIntervals(avail, cuts)
          // Output must be sorted and non-overlapping/non-adjacent per day
          for (let i = 1; i < out.length; i++) {
            const prev = out[i - 1]!
            const cur = out[i]!
            expect(prev.day <= cur.day).toBe(true)
            if (prev.day === cur.day) expect(prev.endMinute < cur.startMinute).toBe(true)
          }
          // Sample boundary and interior minutes
          const inSet = (list: typeof avail, day: number, m: number) =>
            list.some((w) => w.day === day && w.startMinute <= m && m < w.endMinute)
          for (const w of [...avail, ...cuts]) {
            for (const m of [w.startMinute, Math.floor((w.startMinute + w.endMinute) / 2), w.endMinute - 1]) {
              expect(inSet(out, w.day, m)).toBe(inSet(avail, w.day, m) && !inSet(cuts, w.day, m))
            }
          }
        },
      ),
      { numRuns: 100 },
    )
  })

  // @bugfix INV-08 — Round review readiness never bypasses maxRounds
  it('@bugfix INV-08/7f03c55: isRoundReviewReady is always false before maxRounds when any teacher lacks conformity', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5 }),
        fc.integer({ min: 2, max: 6 }),
        fc.constantFrom('pending', 'changes-requested'),
        (round, maxRounds, nonConfStatus) => {
          if (round >= maxRounds) return
          const review = {
            round,
            teachers: [
              { teacherId: 'T1', status: 'conformity', fingerprint: 'a'.repeat(64) },
              { teacherId: 'T2', status: nonConfStatus, fingerprint: 'b'.repeat(64) },
            ],
          }
          const rounds = {
            profile: { maxRounds: { value: maxRounds } },
            resolutions: [{ teacherId: 'T2', fingerprint: 'b'.repeat(64) }],
          }
          expect(isRoundReviewReady(review, rounds)).toBe(false)
        },
      ),
      { numRuns: 100 },
    )
  })

  // @bugfix INV-01 & INV-02 & b1404e3 — Readjustment formulas
  it('@bugfix INV-01/INV-02/b1404e3: proposeReadjustment & readjustedEstimatedDemand satisfy minimal sufficiency', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 6 }),
        fc.integer({ min: 10, max: 80 }),
        fc.integer({ min: 1, max: 400 }),
        (nSecs, targetCap, excess) => {
          const K = nSecs * targetCap
          const D = K + excess
          const sections = Array.from({ length: nSecs }, (_, idx) => ({
            sectionId: readjustmentSectionId('C1', idx + 1),
            capacity: targetCap,
            rooms: [{ kind: 'classroom', capacity: targetCap }],
          }))
          const prop = proposeReadjustment({
            publicationId: '00000000-0000-4000-8000-000000000001',
            publicationVersion: 1,
            basisFingerprint: 'a'.repeat(64),
            demand: { countedStudents: D, excludedStudents: 0, courses: [{ courseId: 'C1', students: D, sections: [] }] },
            courses: [{ courseId: 'C1', targetCapacity: targetCap, sections }],
          })
          const openAction = prop.actions.find((a: { type: string }) => a.type === 'open-section')
          expect(openAction).toBeDefined()
          const c = openAction.count
          expect(K + c * targetCap).toBeGreaterThanOrEqual(D)
          expect(K + (c - 1) * targetCap).toBeLessThan(D)
          const nextD = readjustedEstimatedDemand({ demand: D, sectionCount: nSecs, count: c, targetCapacity: targetCap })
          expect(Math.ceil(nextD / targetCap)).toBe(nSecs + c)
        },
      ),
      { numRuns: 150 },
    )
  })

  // @bugfix INV-13 & INV-14 & adc7ca7 — Enrollment rules: failures >= 4 and unconditional SECTION_FULL capacity safety
  it('@bugfix INV-13/INV-14: evaluateSubmissionRules handles failures >= 4 and preserves SECTION_FULL capacity invariant', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 4, max: 20 }),
        fc.constantFrom<'unmet' | 'met' | 'unknown'>('unmet', 'met', 'unknown'),
        fc.constantFrom<'applicable' | 'not-applicable' | 'unknown'>('applicable', 'not-applicable', 'unknown'),
        (failures, eligState, capKnowledge) => {
          const actor = {
            actorId: 'SYN-ALU-1',
            profileRevision: 'MR-SYN-SIS-1',
            scope: { facultyId: 'FISI', schoolId: 'SISTEMAS', period: '2026-II', planId: 'SYN-SIS-PLAN', modality: 'regular-virtual' as const },
            rules: capKnowledge === 'applicable' ? [] : [{ ruleId: 'SECTION-CAPACITY', knowledge: capKnowledge, sourceIds: ['SYN-FIXTURE'] }],
            preEnrollmentEnabled: true,
            planKnown: true,
            preEnrollmentComplete: true,
            offerKnown: true,
            historyKnown: true,
            equivalencesKnown: true,
            approvedCourseIds: [],
            institutional: { debt: 'met' as const, health: 'met' as const, eligibility: eligState },
            creditException: { kind: 'none' as const, applicability: 'not-applicable' as const, sourceIds: [] },
            failedCourses: [{ courseId: 'SYN-CUR-1', failures }],
            tutorship: [],
            fourthAttemptAuthorization: [],
          }
          const offer = [
            {
              courseId: 'SYN-CUR-2',
              planId: 'SYN-SIS-PLAN',
              name: 'Curso 2',
              credits: REGULAR_CREDIT_LOAD.min,
              prerequisiteIds: [],
              sections: [{ sectionId: 'SYN-SEC-2', capacity: 10, occupied: 10, schedule: [{ day: 1, startMinute: 480, endMinute: 600 }] }],
            },
          ]
          const res = evaluateSubmissionRules({
            actor,
            offer,
            selection: [{ courseId: 'SYN-CUR-2', sectionId: 'SYN-SEC-2' }],
            now: new Date('2026-08-01T12:00:00.000Z'),
          })
          if (eligState === 'unmet') {
            expect(res.causes.some((c) => c.code === 'ACADEMIC_INELIGIBILITY')).toBe(true)
          } else {
            expect(res.gaps.some((g) => g.code === 'REPETITION_OR_AUTHORIZATION_UNKNOWN')).toBe(true)
          }
          expect(res.causes.some((c) => c.code === 'SECTION_FULL')).toBe(true)
        },
      ),
      { numRuns: 100 },
    )
  })

  // @bugfix b21e485 & INV-07 — Credit range & retake inclusion rules
  it('@bugfix b21e485/INV-07: evaluateCreditRange never permits credits > max and evaluateRetakeInclusion enforces retakes', () => {
    const profile = resolveEnrollmentRuleProfile({ schoolId: 'SISTEMAS', academicPeriod: '2027-I' })!
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 40 }),
        fc.integer({ min: 0, max: 10 }),
        fc.constantFrom('none', 'remaining-for-completion', 'return-after-suspension', 'plan-change-no-offer'),
        fc.constantFrom('applicable', 'not-applicable', 'unknown'),
        (credits, count, kind, applicability) => {
          const issues = evaluateCreditRange({ profile, selectedCredits: credits, selectedCount: count, exception: { kind, applicability } })
          if (count === 0) {
            expect(issues).toEqual([])
          } else if (credits > profile.creditRange.max) {
            expect(issues.map((i: { code: string }) => i.code)).toEqual(['CREDIT_ABOVE_MAX'])
          } else if (credits >= profile.creditRange.min) {
            expect(issues).toEqual([])
          } else if (applicability === 'unknown') {
            expect(issues.map((i: { code: string }) => i.code)).toEqual(['CREDIT_EXCEPTION_UNKNOWN'])
          } else if (kind !== 'none' && applicability === 'applicable') {
            expect(issues).toEqual([])
          } else {
            expect(issues.map((i: { code: string }) => i.code)).toEqual(['CREDIT_BELOW_MIN'])
          }
        },
      ),
      { numRuns: 150 },
    )

    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5 }), fc.boolean(), fc.boolean(), (attempts, offered, selected) => {
        const issues = evaluateRetakeInclusion({
          profile,
          failedCourses: [{ courseId: 'C1', attempts, eligible: true }],
          offeredCourseIds: offered ? ['C1'] : [],
          selectedCourseIds: selected ? ['C1'] : [],
        })
        if (attempts >= 3) expect(issues.map((i: { code: string }) => i.code)).toEqual(['REPETITION_RULE_NOT_EVALUATED'])
        else if (offered && !selected) expect(issues.map((i: { code: string }) => i.code)).toEqual(['RETAKE_REQUIRED'])
        else expect(issues).toEqual([])
      }),
      { numRuns: 60 },
    )
  })

  // @bugfix INV-16 & 0e09464 & 8dd9185 — Schedule generator outputs always satisfy validator & delivery & precheck soundness
  it('@bugfix INV-16/0e09464: generateAcademicSchedule always produces valid schedules and preserves room-feasible sections', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 15, max: 50 }),
        fc.integer({ min: 1, max: 30 }),
        fc.constantFrom<'continuous' | 'split'>('continuous', 'split'),
        fc.constantFrom<'balanced' | 'preferences' | 'first-feasible'>('balanced', 'preferences', 'first-feasible'),
        (roomCap, excess, deliveryMode, allocationPolicy) => {
          const input = {
            courses: [
              {
                courseId: 'C1',
                cycle: 2,
                estimatedDemand: 90,
                targetCapacity: 45,
                deliveryMode,
                sectionCapacities: [
                  { ordinal: 1, capacity: roomCap + excess },
                  { ordinal: 2, capacity: Math.min(roomCap, 45) },
                ],
                weeklySessions: [
                  { id: 't1', durationMinutes: 60, type: 'T' },
                  { id: 'p1', durationMinutes: 60, type: 'P' },
                ],
              },
            ],
            teachers: [
              {
                id: 'T1',
                courseIds: ['C1'],
                maxWeeklyMinutes: 120,
                availability: [{ day: 1, startMinute: 480, endMinute: 720 }],
                facultyId: 'FISI',
                qualificationSource: 'synthetic' as const,
              },
            ],
            rooms: [
              { id: 'R1', capacity: roomCap, kind: 'classroom' as const, availability: [{ day: 1, startMinute: 480, endMinute: 720 }] },
            ],
            compatibleGroups: [],
            windows: [{ day: 1, startMinute: 480, endMinute: 720 }],
            startStepMinutes: 30,
            maxExplorations: 500,
            allocationPolicy,
            planningPolicy: { revision: 'FISI-PLANNING-1' as const, period: '2027-I' as const, allowAfternoon: true, allowSaturday: false },
          }
          const result = generateAcademicSchedule(input)
          expect(result.schedule).not.toBeNull()
          const validation = validateAcademicSchedule(result.schedule, { planningPolicy: true })
          expect(validation.valid).toBe(true)
          const delivery = validateSectionDelivery(result.schedule!, result.requirements, input)
          expect(delivery).toEqual([])
          // Section 2 fits in R1, so teacher T1 (120 min) MUST schedule section 2's 2 sessions!
          expect(result.schedule!.assignments.length).toBe(2)
        },
      ),
      { numRuns: 50 },
    )
  })
})
