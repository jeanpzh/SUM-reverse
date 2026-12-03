import { performance } from 'node:perf_hooks'
import { createDemoCatalog } from '../backend/dist/programacion-academica/demo-catalog.js'
import { generateAcademicSchedule } from '../backend/dist/programacion-academica/schedule-generator.js'
import { validateAcademicSchedule } from '../backend/dist/programacion-academica/schedule-validator.js'

const catalog = createDemoCatalog()

function buildGeneratorInput(courseCount, deliveryMode = 'continuous', allocationPolicy = 'balanced') {
  const courses = catalog.courses.slice(0, courseCount).map((course) => ({
    courseId: course.courseId,
    cycle: course.cycle,
    weeklySessions: course.weeklySessions,
    deliveryMode,
    estimatedDemand: course.cycle % 2 ? 135 : 90,
    targetCapacity: 45,
  }))
  const courseIds = new Set(courses.map((c) => c.courseId))
  const teachers = catalog.referenceTeachers
    .filter((t) => t.courseIds.some((id) => courseIds.has(id)))
    .map((t) => ({
      id: t.id,
      courseIds: t.courseIds.filter((id) => courseIds.has(id)),
      maxWeeklyMinutes: 1200,
      availability: catalog.windows,
      facultyId: 'FISI',
      qualificationSource: 'synthetic',
    }))
  const rooms = catalog.referenceRooms.map((r) => ({
    id: r.id,
    capacity: r.capacity,
    kind: r.kind,
    availability: catalog.windows,
  }))
  return {
    courses,
    teachers,
    rooms,
    windows: catalog.windows,
    compatibleGroups: [],
    startStepMinutes: 30,
    maxExplorations: 5000,
    allocationPolicy,
    planningPolicy: { revision: 'FISI-PLANNING-1', period: '2027-I', allowAfternoon: true, allowSaturday: true },
  }
}

// 1. Medium realistic schedule generation (20 courses, balanced + planningPolicy)
const input20 = buildGeneratorInput(20, 'continuous', 'balanced')
const t0 = performance.now()
const res20 = generateAcademicSchedule(input20, { maxElapsedMs: 5000 })
const gen20Ms = performance.now() - t0

// 2. Full 56-course FISI catalog generation (continuous + balanced + planningPolicy)
const input56 = buildGeneratorInput(56, 'continuous', 'balanced')
const t1 = performance.now()
const res56 = generateAcademicSchedule(input56, { maxElapsedMs: 5000 })
const gen56Ms = performance.now() - t1

// 3. Split-mode 25-course generation
const inputSplit = buildGeneratorInput(25, 'split', 'balanced')
const t2 = performance.now()
const resSplit = generateAcademicSchedule(inputSplit, { maxElapsedMs: 5000 })
const genSplitMs = performance.now() - t2

// 4. validateAcademicSchedule on large generated schedule (50 iterations)
const largeSchedule = res56.schedule
const t3 = performance.now()
let validCount = 0
for (let i = 0; i < 50; i++) {
  if (validateAcademicSchedule(largeSchedule, { planningPolicy: true }).valid) validCount++
}
const validate50Ms = performance.now() - t3

console.log(JSON.stringify({
  gen20_ms: Number(gen20Ms.toFixed(2)),
  gen20_assigned: res20.schedule?.assignments.length ?? 0,
  gen20_total: res20.requirements.length,
  gen20_status: res20.status,
  gen56_ms: Number(gen56Ms.toFixed(2)),
  gen56_assigned: res56.schedule?.assignments.length ?? 0,
  gen56_total: res56.requirements.length,
  gen56_status: res56.status,
  genSplit25_ms: Number(genSplitMs.toFixed(2)),
  genSplit25_assigned: resSplit.schedule?.assignments.length ?? 0,
  genSplit25_total: resSplit.requirements.length,
  genSplit25_status: resSplit.status,
  validate50_ms: Number(validate50Ms.toFixed(2)),
  validate50_valid: validCount,
}, null, 2))
