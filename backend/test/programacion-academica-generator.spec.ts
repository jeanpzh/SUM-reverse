import { expect, it } from 'vitest'
import fc from 'fast-check'
import { prepareGeneratorInput } from '../src/programacion-academica/generator-input.js'
import type { DeliveryMode, GeneratorInput } from '../src/programacion-academica/generator.types.js'
import { generateAcademicSchedule } from '../src/programacion-academica/schedule-generator.js'
import { validateAcademicSchedule } from '../src/programacion-academica/schedule-validator.js'
import { registerGeneratorTests } from './programacion-academica-generator.cases.mjs'

registerGeneratorTests((name, run) => { it(name, run) })

it('generator and validator agree on one-slot conflicts across schools and plans', () => {
  const scope = fc.option(fc.record({
    schoolId: fc.constantFrom('SIS', 'ISW', 'SIS:ISW'),
    planId: fc.constantFrom('2018', '2023', 'ISW:2018'),
  }))
  fc.assert(fc.property(scope, scope, fc.boolean(), fc.constantFrom('none', 'teacher', 'room'),
    fc.constantFrom<DeliveryMode>('continuous', 'split'), (left, right, sameCycle, sharedResource, deliveryMode) => {
      const interval = { day: 1, startMinute: 540, endMinute: 600 }
      const courseIds = ['A', 'B']
      const input: GeneratorInput = {
        courses: [left, right].map((cohort, index) => ({
          ...cohort, courseId: courseIds[index]!, cycle: index === 0 || sameCycle ? 3 : 4,
          estimatedDemand: 1, targetCapacity: 1, deliveryMode,
          weeklySessions: [{ id: 'weekly', durationMinutes: 60 }],
        })),
        teachers: sharedResource === 'teacher'
          ? [{ id: 'T0', courseIds, maxWeeklyMinutes: 120, availability: [interval] }]
          : courseIds.map((courseId, i) => ({ id: `T${i}`, courseIds: [courseId], maxWeeklyMinutes: 120, availability: [interval] })),
        rooms: Array.from({ length: sharedResource === 'room' ? 1 : 2 }, (_, i) => ({ id: `R${i}`, capacity: 1, availability: [interval] })),
        compatibleGroups: [], windows: [interval], startStepMinutes: 60, maxExplorations: 100,
        planningPolicy: { revision: 'FISI-PLANNING-1', period: '2027-I', allowAfternoon: false, allowSaturday: false },
      }
      const cohortConflict = sameCycle && left?.schoolId === right?.schoolId && left?.planId === right?.planId
      const { schedule, requirements } = prepareGeneratorInput(input)
      schedule.assignments = requirements.map(({ id, sectionId }, i) => ({
        id, sectionId, interval, teacherId: sharedResource === 'teacher' ? 'T0' : `T${i}`,
        roomId: sharedResource === 'room' ? 'R0' : `R${i}`,
      }))

      const validation = validateAcademicSchedule(schedule, { planningPolicy: true })
      expect(validation.issues.map(({ code }) => code).sort()).toEqual([
        ...(cohortConflict ? ['COHORT_CONFLICT'] : []),
        ...(sharedResource === 'room' ? ['ROOM_CONFLICT'] : []),
        ...(sharedResource === 'teacher' ? ['TEACHER_CONFLICT'] : []),
      ])
      expect(generateAcademicSchedule(input).schedule?.assignments.length)
        .toBe(cohortConflict || sharedResource !== 'none' ? 1 : 2)
    }))
})
