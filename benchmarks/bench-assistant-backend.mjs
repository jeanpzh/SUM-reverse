/** Reproducible benchmark for backend NestJS advisor fallback & payload builder. */
import { performance } from 'node:perf_hooks'
import { createDemoCatalog } from '../backend/dist/programacion-academica/demo-catalog.js'
import { generateAcademicSchedule } from '../backend/dist/programacion-academica/schedule-generator.js'
import { buildLocalDeterministicAdvisor } from '../backend/dist/programacion-academica/planning-engine.client.js'
import { prepareGeneratorInput } from '../backend/dist/programacion-academica/generator-input.js'

const catalog = createDemoCatalog()
const input = {
  courses: catalog.courses.map((c) => ({
    courseId: c.courseId,
    estimatedDemand: (c.cycle ?? 1) % 2 ? 180 : 90,
    targetCapacity: 45,
    cycle: c.cycle,
    weeklySessions: structuredClone(c.planningPatterns?.[0]?.weeklySessions ?? c.weeklySessions),
    deliveryMode: 'continuous',
  })),
  teachers: catalog.teachers.map(({ name: _n, ...t }) => ({ ...t })),
  rooms: catalog.rooms.map(({ name: _n, ...r }) => ({ ...r })),
  compatibleGroups: [],
  windows: catalog.windows,
  startStepMinutes: catalog.startStepMinutes,
  maxExplorations: catalog.maxExplorations,
  allocationPolicy: 'preferences',
  planningPolicy: { revision: 'FISI-PLANNING-1', period: '2026-II', allowAfternoon: false, allowSaturday: false },
}
const prepared = prepareGeneratorInput(input)
const result = generateAcademicSchedule(input)
const assignedIds = new Set(result.schedule.assignments.map((a) => a.id))
const sections = result.schedule.sections.map((s) => ({
  sectionId: s.id,
  courseId: s.courseId,
  courseName: catalog.courses.find((c) => c.courseId === s.courseId).name,
  capacity: s.capacity,
  deliveryMode: 'continuous',
}))
const proposal = {
  proposalId: 'bench-1',
  createdAt: '2026-04-01T00:00:00.000Z',
  expiresAt: '2026-04-01T01:00:00.000Z',
  status: result.status,
  sections,
  assignments: result.schedule.assignments.map((a) => ({
    sessionId: a.id,
    sectionId: a.sectionId,
    courseId: sections.find((s) => s.sectionId === a.sectionId).courseId,
    courseName: sections.find((s) => s.sectionId === a.sectionId).courseName,
    teacherId: a.teacherId,
    teacherName: catalog.teachers.find((t) => t.id === a.teacherId).name,
    roomId: a.roomId,
    roomName: catalog.rooms.find((r) => r.id === a.roomId).name,
    ...a.interval,
  })),
  pending: result.requirements
    .filter((r) => !assignedIds.has(r.id))
    .map((r) => ({ sessionId: r.id, sectionId: r.sectionId, courseId: r.courseId, durationMinutes: r.durationMinutes })),
  diagnostics: result.diagnostics,
  coverageComplete: false,
  counts: { sections: sections.length, requiredSessions: result.requirements.length, scheduledSessions: result.schedule.assignments.length },
  stats: { exploredCandidates: 0, candidateVisits: 0, backtracks: 0, limitReason: null },
}
const resources = { teachers: catalog.teachers, rooms: catalog.rooms }

// Warmup
buildLocalDeterministicAdvisor(proposal, input, resources, catalog)

const t0 = performance.now()
let last
for (let i = 0; i < 500; i++) {
  last = buildLocalDeterministicAdvisor(proposal, input, resources, catalog)
}
const advisor500Ms = performance.now() - t0

console.log(JSON.stringify({
  advisor_backend_500_ms: Number(advisor500Ms.toFixed(2)),
  bottlenecks: last.bottlenecks.length,
  recommendations: last.recommendations.length,
}, null, 2))
