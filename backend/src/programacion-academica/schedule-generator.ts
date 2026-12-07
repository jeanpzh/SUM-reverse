import { compareIds, prepareGeneratorInput } from './generator-input.js'
import { calendarCovers, indexAvailability, validateAcademicSchedule, type DayIntervals } from './schedule-validator.js'
import { createCoverageAuthorityFromPrepared } from './session-coverage.js'
import { validateSectionDelivery } from './section-delivery.js'
import { GENERATOR_LIMITS } from './generator-limits.js'
import type { GeneratorDiagnostic, GeneratorExecutionOptions, GeneratorInput, GeneratorResult, GeneratorSeed, RequiredSession } from './generator.types.js'
import type { AcademicAssignment, AcademicSchedule } from './schedule.types.js'
import { THESIS_COURSE_IDS } from '../../../shared/academic-planning-policy.mjs'

type SearchUnit = { requirements: RequiredSession[], mode: 'continuous' | 'split', blockDuration: number, teacherCount: number }
type SlotEntry = { day: number, start: number, timeRank: number }
type Span = [number, number]

const invalidSeedResult = (code: string, message: string, sessionIds: string[]): GeneratorResult => ({
  status: 'invalid-input', schedule: null, requirements: [], coverage: null,
  exploredCandidates: 0, backtracks: 0, candidateVisits: 0, limitReason: null, rejectionCounts: {},
  diagnostics: [{ code, message, sessionIds }],
})

function validateSeedShape(seed: GeneratorSeed): void {
  const strings = (items: unknown) => Array.isArray(items) && items.every((item) => typeof item === 'string')
  if (!seed || typeof seed !== 'object' || !Array.isArray(seed.fixedAssignments) || !strings(seed.excludedTeacherIds)
    || !Array.isArray(seed.sectionRoomExclusions)
    || seed.fixedAssignments.some((item) => !item || typeof item !== 'object' || typeof item.id !== 'string' || typeof item.sectionId !== 'string')
    || seed.sectionRoomExclusions.some((item) => !item || typeof item !== 'object' || typeof item.sectionId !== 'string' || !strings(item.roomIds))) {
    throw new TypeError('Semilla del generador inválida')
  }
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a), y = Math.abs(b)
  while (y !== 0) { const t = x % y; x = y; y = t }
  return x || 1
}

function spansOverlap(list: Span[] | undefined, start: number, end: number): number {
  if (!list || list.length === 0) return 0
  let count = 0
  for (let i = 0; i < list.length; i++) {
    const seg = list[i]!
    if (seg[0] < end && start < seg[1]) count++
  }
  return count
}

function hasSpanOverlap(list: Span[] | undefined, start: number, end: number): boolean {
  if (!list || list.length === 0) return false
  for (let i = 0; i < list.length; i++) {
    const seg = list[i]!
    if (seg[0] < end && start < seg[1]) return true
  }
  return false
}

/** Deterministic partial construction with bounded repair for small domains. */
export function generateAcademicSchedule(value: unknown, options: GeneratorExecutionOptions = {}, seed?: GeneratorSeed): GeneratorResult {
  if (seed !== undefined) validateSeedShape(seed)
  const now = options.now ?? (() => performance.now())
  const maxElapsedMs = options.maxElapsedMs ?? GENERATOR_LIMITS.defaultElapsedMs
  const maxCandidateVisits = options.maxCandidateVisits ?? GENERATOR_LIMITS.candidateVisits
  if (typeof now !== 'function' || !Number.isFinite(maxElapsedMs) || maxElapsedMs < 0 || maxElapsedMs > GENERATOR_LIMITS.maxElapsedMs) {
    throw new TypeError('Opciones de ejecución inválidas: maxElapsedMs debe estar entre 0 y 5000')
  }
  if (!Number.isSafeInteger(maxCandidateVisits) || maxCandidateVisits < 0 || maxCandidateVisits > GENERATOR_LIMITS.candidateVisits) {
    throw new TypeError('maxCandidateVisits debe ser un entero entre 0 y 200000')
  }
  const started = now()
  if (!Number.isFinite(started)) throw new TypeError('El reloj debe devolver milisegundos finitos y monotónicos')
  let prepared: ReturnType<typeof prepareGeneratorInput>
  try { prepared = prepareGeneratorInput(value) } catch (error) {
    if (!(error instanceof TypeError)) throw error
    return {
      status: 'invalid-input', schedule: null, requirements: [], coverage: null,
      exploredCandidates: 0, backtracks: 0, candidateVisits: 0, limitReason: null, rejectionCounts: {}, diagnostics: [
        { code: 'INVALID_INPUT', message: error.message, sessionIds: [] },
      ],
    }
  }
  const { input, schedule, requirements } = prepared
  const hasPolicy = Boolean(input.planningPolicy)
  const fixedAssignments = structuredClone(seed?.fixedAssignments ?? [])
  const excludedTeachers = new Set(seed?.excludedTeacherIds ?? [])
  const excludedRooms = new Map((seed?.sectionRoomExclusions ?? []).map((item) => [item.sectionId, new Set(item.roomIds)]))
  const fixedSectionIds = new Set(fixedAssignments.map((item) => item.sectionId))
  const coursesById = new Map(input.courses.map((course) => [course.courseId, course]))
  const sectionsById = new Map(schedule.sections.map((section) => [section.id, section]))
  const requirementsById = new Map(requirements.map((item) => [item.id, item]))

  if (fixedAssignments.length) {
    const seen = new Set<string>()
    const malformed = fixedAssignments.filter((item) => {
      const duplicate = seen.has(item.id)
      seen.add(item.id)
      return duplicate || !sectionsById.has(item.sectionId) || requirementsById.get(item.id)?.sectionId !== item.sectionId
    })
    if (malformed.length) {
      return invalidSeedResult('FIXED_ASSIGNMENT_INVALID', 'Las asignaciones fijas incluyen sesiones desconocidas, repetidas o de otra sección', malformed.map((item) => item.id))
    }
    const present = new Set(fixedAssignments.map((item) => item.id))
    const missing = requirements.filter((item) => fixedSectionIds.has(item.sectionId) && !present.has(item.id)).map((item) => item.id)
    if (missing.length) {
      return invalidSeedResult('FIXED_SECTION_INCOMPLETE', 'Una sección fija debe incluir todas sus sesiones requeridas entre las asignaciones fijas', missing)
    }
    const fixedSchedule = { ...schedule, assignments: fixedAssignments.slice() }
    const validation = validateAcademicSchedule(fixedSchedule, { planningPolicy: hasPolicy })
    const conflicting = new Set(validation.issues.flatMap((issue) => issue.assignmentIds))
    const delivery = validateSectionDelivery(fixedSchedule, requirements, input)
    for (const issue of delivery) for (const item of fixedAssignments) if (item.sectionId === issue.sectionId) conflicting.add(item.id)
    if (!validation.valid || delivery.length) {
      return invalidSeedResult('FIXED_ASSIGNMENT_INVALID', 'Las asignaciones fijas violan una restricción dura', [...conflicting])
    }
    schedule.assignments = fixedAssignments.slice()
  }

  // Pre-index availability calendars, preferences, teacher limits, and compatible course peers.
  const teacherCalendars = new Map<string, DayIntervals>()
  const teacherPrefCalendars = new Map<string, DayIntervals>()
  const teacherLimitMap = new Map<string, Map<string, number>>()
  for (const teacher of input.teachers) {
    teacherCalendars.set(teacher.id, indexAvailability(teacher.availability))
    if (teacher.preferences?.length) teacherPrefCalendars.set(teacher.id, indexAvailability(teacher.preferences))
    if (teacher.sectionLimits?.length) {
      teacherLimitMap.set(teacher.id, new Map(teacher.sectionLimits.map((lim) => [lim.courseId, lim.maxSections])))
    }
  }
  const roomCalendars = new Map<string, DayIntervals>()
  const validRoomIds = new Set<string>()
  for (const room of input.rooms) {
    roomCalendars.set(room.id, indexAvailability(room.availability))
    validRoomIds.add(room.id)
  }
  const compatPeers = new Map<string, Set<string>>()
  for (const group of input.compatibleGroups) {
    for (const a of group.courseIds) {
      let peers = compatPeers.get(a)
      if (!peers) { peers = new Set<string>(); compatPeers.set(a, peers) }
      for (const b of group.courseIds) if (a !== b) peers.add(b)
    }
  }

  // Pre-index eligible teachers per course in O(T * avgCourses).
  const teachersByCourse = new Map<string, GeneratorInput['teachers'][number][]>()
  for (const course of input.courses) teachersByCourse.set(course.courseId, [])
  for (const teacher of input.teachers) {
    if (excludedTeachers.has(teacher.id)) continue
    for (const courseId of teacher.courseIds) {
      const list = teachersByCourse.get(courseId)
      if (list && isEligibleForCourse(teacher, courseId, hasPolicy)) list.push(teacher)
    }
  }

  const slotsCache = new Map<string, SlotEntry[][]>()
  const getSlotsByTimeRank = (
    senior: boolean,
    duration: number,
    wc?: GeneratorInput['courses'][number]['windowConstraint'],
  ): SlotEntry[][] => {
    const wcKey = wc
      ? `${wc.allowedDays ? [...wc.allowedDays].sort((a, b) => a - b).join(',') : ''}|${wc.minStartMinute ?? ''}|${wc.maxEndMinute ?? ''}`
      : ''
    const key = `${senior ? 1 : 0}:${duration}:${wcKey}`
    const cached = slotsCache.get(key)
    if (cached) return cached
    const flat: SlotEntry[] = []
    for (const window of input.windows) {
      if (wc?.allowedDays && !wc.allowedDays.includes(window.day)) continue
      for (let start = window.startMinute; start + duration <= window.endMinute; start += input.startStepMinutes) {
        if (wc?.minStartMinute !== undefined && start < wc.minStartMinute) continue
        if (wc?.maxEndMinute !== undefined && start + duration > wc.maxEndMinute) continue
        const timeRank = planningTimeRank(senior, start, window.day, input.planningPolicy, duration)
        if (timeRank !== null) flat.push({ day: window.day, start, timeRank })
      }
    }
    flat.sort((a, b) => a.timeRank - b.timeRank || a.day - b.day || a.start - b.start)
    const buckets: SlotEntry[][] = [[], [], []]
    for (let i = 0; i < flat.length; i++) buckets[flat[i]!.timeRank]!.push(flat[i]!)
    slotsCache.set(key, buckets)
    return buckets
  }

  // Precheck fixed teacher loads/counts once in O(F).
  const fixedMinutesByTeacher = new Map<string, number>()
  const fixedCourseSectionsByTeacher = new Map<string, Map<string, Set<string>>>()
  for (const item of fixedAssignments) {
    fixedMinutesByTeacher.set(item.teacherId, (fixedMinutesByTeacher.get(item.teacherId) ?? 0) + item.interval.endMinute - item.interval.startMinute)
    const cid = sectionsById.get(item.sectionId)?.courseId
    if (cid) {
      let byCourse = fixedCourseSectionsByTeacher.get(item.teacherId)
      if (!byCourse) { byCourse = new Map(); fixedCourseSectionsByTeacher.set(item.teacherId, byCourse) }
      let secs = byCourse.get(cid)
      if (!secs) { secs = new Set(); byCourse.set(cid, secs) }
      secs.add(item.sectionId)
    }
  }

  const precheckDiagnostics: GeneratorDiagnostic[] = []
  const excludedSections = new Set<string>()
  const remainingRequirements = requirements.filter((item) => !fixedSectionIds.has(item.sectionId))
  const remainingByCourse = new Map<string, RequiredSession[]>()
  const remainingBySection = new Map<string, RequiredSession[]>()
  for (const req of remainingRequirements) {
    let cl = remainingByCourse.get(req.courseId)
    if (!cl) { cl = []; remainingByCourse.set(req.courseId, cl) }
    cl.push(req)
    let sl = remainingBySection.get(req.sectionId)
    if (!sl) { sl = []; remainingBySection.set(req.sectionId, sl) }
    sl.push(req)
  }
  const sectionsByCourse = new Map<string, AcademicSchedule['sections']>()
  for (const section of schedule.sections) {
    if (!remainingBySection.has(section.id)) continue
    let list = sectionsByCourse.get(section.courseId)
    if (!list) { list = []; sectionsByCourse.set(section.courseId, list) }
    list.push(section)
  }

  for (const course of input.courses) {
    const sections = sectionsByCourse.get(course.courseId)
    if (!sections?.length) continue
    const rows = remainingByCourse.get(course.courseId)!
    const teachers = teachersByCourse.get(course.courseId)!
    const minutes = course.weeklySessions.reduce((sum, item) => sum + item.durationMinutes, 0)
    const availableMinutes = (teacher: GeneratorInput['teachers'][number]) =>
      Math.max(0, teacher.maxWeeklyMinutes - (fixedMinutesByTeacher.get(teacher.id) ?? 0))
    const exclude = (sectionIds: string[], code: string, message: string) => {
      if (!sectionIds.length) return
      const idSet = new Set(sectionIds)
      sectionIds.forEach((id) => excludedSections.add(id))
      precheckDiagnostics.push({ code, message, sessionIds: rows.filter((item) => idSet.has(item.sectionId)).map((item) => item.id) })
    }
    if (!teachers.length) {
      exclude(sections.map((item) => item.id), 'NO_QUALIFIED_TEACHER', `${course.courseId} requiere ${sections.length} secciones de ${minutes} min; hay 0 docentes habilitados`)
      continue
    }
    const senior = (course.cycle ?? 0) >= 7
    for (const section of sections) {
      if (excludedSections.has(section.id)) continue
      const sectionRows = remainingBySection.get(section.id)!
      const excludedForSec = excludedRooms.get(section.id)
      const hasRooms = sectionRows.every((item) => input.rooms.some((room) => room.capacity >= section.capacity
        && !excludedForSec?.has(room.id) && (!hasPolicy || item.type !== 'L' || room.kind === 'laboratory')))
      if (!hasRooms) {
        exclude([section.id], 'NO_COMPATIBLE_ROOM', `${course.courseId}, sección ${section.id}: 0 ambientes compatibles para ${section.capacity} plazas y los tipos requeridos`)
        continue
      }
      const blocks = course.deliveryMode === 'split' ? sectionRows.map((item) => item.durationMinutes) : [minutes]
      const hasWindow = blocks.every((duration) => {
        const buckets = getSlotsByTimeRank(senior, duration, course.windowConstraint)
        return buckets[0]!.length > 0 || buckets[1]!.length > 0 || buckets[2]!.length > 0
      })
      if (!hasWindow) exclude([section.id], 'NO_SCHEDULING_WINDOW', `${course.courseId}, sección ${section.id}: 0 franjas para bloques de ${blocks.join('/')} min`)
    }
    const viableSections = sections.filter((section) => !excludedSections.has(section.id))
    const capacity = teachers.reduce((sum, teacher) => {
      const fixedCount = fixedCourseSectionsByTeacher.get(teacher.id)?.get(course.courseId)?.size ?? 0
      const cap = teacherLimitMap.get(teacher.id)?.get(course.courseId)
      return sum + Math.min(Math.floor(availableMinutes(teacher) / minutes), cap === undefined ? sections.length : Math.max(0, cap - fixedCount))
    }, 0)
    // Only exclude feasible sections beyond teacher capacity (INV-16: infeasible sections never steal teacher capacity).
    // Still report TEACHER_CAPACITY_SHORTFALL on already-excluded tail sections so diagnostics remain complete.
    const shortfallIds = new Set<string>([
      ...viableSections.slice(capacity).map((item) => item.id),
      ...sections.slice(capacity).filter((item) => excludedSections.has(item.id)).map((item) => item.id),
    ])
    if (shortfallIds.size) {
      for (const sectionId of shortfallIds) excludedSections.add(sectionId)
      const sessionIds = remainingRequirements.filter((item) => shortfallIds.has(item.sectionId)).map((item) => item.id)
      if (sessionIds.length) {
        precheckDiagnostics.push({
          code: 'TEACHER_CAPACITY_SHORTFALL',
          message: `${course.courseId} requiere ${sections.length} secciones de ${minutes} min; los docentes habilitados cubren ${capacity} (${teachers.reduce((sum, teacher) => sum + availableMinutes(teacher), 0)} min disponibles)`,
          sessionIds,
        })
      }
    }
  }

  const units = makeUnits(input, remainingRequirements.filter((item) => !excludedSections.has(item.sectionId)), teachersByCourse)
  units.sort((left, right) => left.teacherCount - right.teacherCount
    || right.blockDuration - left.blockDuration
    || compareIds(left.requirements[0]!.sectionId, right.requirements[0]!.sectionId)
    || left.requirements[0]!.order - right.requirements[0]!.order)

  let exploredCandidates = 0
  let backtracks = 0
  let limitReason: GeneratorResult['limitReason'] = null
  let candidateVisits = 0
  let lastTime = started
  const authority = createCoverageAuthorityFromPrepared(prepared, true)
  let best: AcademicAssignment[] = fixedAssignments.slice()
  const rejectionCounts: GeneratorResult['rejectionCounts'] = {}

  for (const diagnostic of precheckDiagnostics) {
    if (diagnostic.code === 'NO_COMPATIBLE_ROOM' && diagnostic.sessionIds.some((id) => {
      const sectionId = requirementsById.get(id)!.sectionId
      const capacity = sectionsById.get(sectionId)!.capacity
      return input.rooms.every((room) => room.capacity < capacity)
    })) rejectionCounts.ROOM_CAPACITY = (rejectionCounts.ROOM_CAPACITY ?? 0) + diagnostic.sessionIds.length
  }

  // Pre-compute integer indices & exact bucket-aligned BigInt bitmasks for O(1) conflict filtering.
  let bucketMin = gcd(30, input.startStepMinutes)
  for (const w of input.windows) { bucketMin = gcd(bucketMin, w.startMinute); bucketMin = gcd(bucketMin, w.endMinute) }
  for (const r of requirements) bucketMin = gcd(bucketMin, r.durationMinutes)
  for (const a of fixedAssignments) { bucketMin = gcd(bucketMin, a.interval.startMinute); bucketMin = gcd(bucketMin, a.interval.endMinute) }
  const teacherIdxById = new Map(input.teachers.map((t, i) => [t.id, i]))
  const roomIdxById = new Map(input.rooms.map((r, i) => [r.id, i]))
  const sectionIdxById = new Map(schedule.sections.map((s, i) => [s.id, i]))
  const teacherMasks = new BigUint64Array(input.teachers.length * 8)
  const roomMasks = new BigUint64Array(input.rooms.length * 8)
  const sectionMasks = new BigUint64Array(schedule.sections.length * 8)
  const useFastMask = 1440 / bucketMin <= 64
  const spanMask = (start: number, end: number): bigint => {
    const bStart = BigInt(start / bucketMin)
    const bLen = BigInt((end - start) / bucketMin)
    return ((1n << bLen) - 1n) << bStart
  }

  // Incremental occupancy indices: O(1) push/pop and conflict checks.
  const teacherMinutes = new Map<string, number>()
  const teacherSectionCounts = new Map<string, Map<string, number>>() // tid -> (sid -> sessionCount)
  const teacherCourseSectionCounts = new Map<string, Map<string, number>>() // tid -> (cid -> distinctSectionCount)
  const sectionTeacher = new Map<string, string>()
  const sectionSessionCount = new Map<string, number>()
  const teacherDaySpans = new Map<string, Span[]>()
  const roomDaySpans = new Map<string, Span[]>()
  const sectionDaySpans = new Map<string, Span[]>()
  const cohortDaySpans = new Map<string, Span[]>()
  const courseDaySpans = new Map<string, Span[]>()
  const validRoomDaySpans: Span[][] = [[], [], [], [], [], [], [], []]

  const addSpan = (map: Map<string, Span[]>, key: string, span: Span) => {
    let list = map.get(key)
    if (!list) { list = []; map.set(key, list) }
    list.push(span)
  }
  const popSpan = (map: Map<string, Span[]>, key: string) => {
    const list = map.get(key)
    if (list && list.length) list.pop()
  }

  function indexPush(items: AcademicAssignment[]): void {
    for (let i = 0; i < items.length; i++) {
      const a = items[i]!
      const span: Span = [a.interval.startMinute, a.interval.endMinute]
      const dur = span[1] - span[0]
      const sec = sectionsById.get(a.sectionId)!
      const day = a.interval.day
      if (useFastMask) {
        const m = spanMask(span[0], span[1])
        const ti = teacherIdxById.get(a.teacherId)
        if (ti !== undefined) teacherMasks[ti * 8 + day] = teacherMasks[ti * 8 + day]! | m
        const ri = roomIdxById.get(a.roomId)
        if (ri !== undefined) roomMasks[ri * 8 + day] = roomMasks[ri * 8 + day]! | m
        const si = sectionIdxById.get(a.sectionId)
        if (si !== undefined) sectionMasks[si * 8 + day] = sectionMasks[si * 8 + day]! | m
      }
      teacherMinutes.set(a.teacherId, (teacherMinutes.get(a.teacherId) ?? 0) + dur)
      let tSecs = teacherSectionCounts.get(a.teacherId)
      if (!tSecs) { tSecs = new Map(); teacherSectionCounts.set(a.teacherId, tSecs) }
      const prevSecCount = tSecs.get(a.sectionId) ?? 0
      tSecs.set(a.sectionId, prevSecCount + 1)
      if (prevSecCount === 0) {
        let tCourseSecs = teacherCourseSectionCounts.get(a.teacherId)
        if (!tCourseSecs) { tCourseSecs = new Map(); teacherCourseSectionCounts.set(a.teacherId, tCourseSecs) }
        tCourseSecs.set(sec.courseId, (tCourseSecs.get(sec.courseId) ?? 0) + 1)
      }
      const prevTotSec = sectionSessionCount.get(a.sectionId) ?? 0
      sectionSessionCount.set(a.sectionId, prevTotSec + 1)
      if (prevTotSec === 0) sectionTeacher.set(a.sectionId, a.teacherId)
      addSpan(teacherDaySpans, `${a.teacherId}:${day}`, span)
      addSpan(roomDaySpans, `${a.roomId}:${day}`, span)
      addSpan(sectionDaySpans, `${a.sectionId}:${day}`, span)
      if (hasPolicy && sec.cycle !== undefined && sec.ordinal !== undefined) {
        addSpan(cohortDaySpans, `${sec.cycle}:${sec.ordinal}:${day}`, span)
      }
      if (compatPeers.has(sec.courseId)) addSpan(courseDaySpans, `${sec.courseId}:${day}`, span)
      if (validRoomIds.has(a.roomId)) validRoomDaySpans[day]!.push(span)
    }
  }

  function indexPop(items: AcademicAssignment[]): void {
    for (let i = items.length - 1; i >= 0; i--) {
      const a = items[i]!
      const dur = a.interval.endMinute - a.interval.startMinute
      const sec = sectionsById.get(a.sectionId)!
      const day = a.interval.day
      if (useFastMask) {
        const m = ~spanMask(a.interval.startMinute, a.interval.endMinute)
        const ti = teacherIdxById.get(a.teacherId)
        if (ti !== undefined) teacherMasks[ti * 8 + day] = teacherMasks[ti * 8 + day]! & m
        const ri = roomIdxById.get(a.roomId)
        if (ri !== undefined) roomMasks[ri * 8 + day] = roomMasks[ri * 8 + day]! & m
        const si = sectionIdxById.get(a.sectionId)
        if (si !== undefined) sectionMasks[si * 8 + day] = sectionMasks[si * 8 + day]! & m
      }
      teacherMinutes.set(a.teacherId, (teacherMinutes.get(a.teacherId) ?? 0) - dur)
      const tSecs = teacherSectionCounts.get(a.teacherId)!
      const nextSecCount = (tSecs.get(a.sectionId) ?? 1) - 1
      if (nextSecCount === 0) {
        tSecs.delete(a.sectionId)
        const tCourseSecs = teacherCourseSectionCounts.get(a.teacherId)!
        tCourseSecs.set(sec.courseId, (tCourseSecs.get(sec.courseId) ?? 1) - 1)
      } else {
        tSecs.set(a.sectionId, nextSecCount)
      }
      const nextTotSec = (sectionSessionCount.get(a.sectionId) ?? 1) - 1
      if (nextTotSec === 0) {
        sectionSessionCount.delete(a.sectionId)
        sectionTeacher.delete(a.sectionId)
      } else {
        sectionSessionCount.set(a.sectionId, nextTotSec)
      }
      popSpan(teacherDaySpans, `${a.teacherId}:${day}`)
      popSpan(roomDaySpans, `${a.roomId}:${day}`)
      popSpan(sectionDaySpans, `${a.sectionId}:${day}`)
      if (hasPolicy && sec.cycle !== undefined && sec.ordinal !== undefined) {
        popSpan(cohortDaySpans, `${sec.cycle}:${sec.ordinal}:${day}`)
      }
      if (compatPeers.has(sec.courseId)) popSpan(courseDaySpans, `${sec.courseId}:${day}`)
      if (validRoomIds.has(a.roomId)) validRoomDaySpans[day]!.pop()
    }
  }

  function indexReset(items: AcademicAssignment[]): void {
    teacherMasks.fill(0n)
    roomMasks.fill(0n)
    sectionMasks.fill(0n)
    teacherMinutes.clear()
    teacherSectionCounts.clear()
    teacherCourseSectionCounts.clear()
    sectionTeacher.clear()
    sectionSessionCount.clear()
    teacherDaySpans.clear()
    roomDaySpans.clear()
    sectionDaySpans.clear()
    cohortDaySpans.clear()
    courseDaySpans.clear()
    for (let d = 1; d <= 7; d++) validRoomDaySpans[d]!.length = 0
    indexPush(items)
  }

  indexReset(schedule.assignments)

  function checkpoint(): boolean {
    const time = now()
    if (!Number.isFinite(time) || time < lastTime) throw new TypeError('El reloj debe devolver milisegundos finitos y monotónicos')
    lastTime = time
    if (time - started >= maxElapsedMs) limitReason = 'time'
    else if (candidateVisits >= maxCandidateVisits) limitReason = 'work'
    return limitReason === null
  }

  const isFirstFeasible = input.allocationPolicy === 'first-feasible'
  const isBalanced = input.allocationPolicy === 'balanced'

  function* candidates(unit: SearchUnit): Generator<AcademicAssignment[]> {
    const { requirements: componentRequirements, mode, blockDuration } = unit
    const first = componentRequirements[0]!
    const section = sectionsById.get(first.sectionId)!
    const course = coursesById.get(first.courseId)!
    const senior = (course.cycle ?? 0) >= 7
    const assignedTeacher = sectionTeacher.get(first.sectionId)
    const baseTeachers = teachersByCourse.get(first.courseId)!
    const eligibleTeachers = assignedTeacher
      ? baseTeachers.filter((teacher) => teacher.id === assignedTeacher)
      : baseTeachers
    if (!eligibleTeachers.length) return

    const hasPreferenceWindows = !isFirstFeasible && eligibleTeachers.some((teacher) => teacherPrefCalendars.has(teacher.id))
    const rankOrder = hasPolicy ? [0, 1, 2, 3, 4, 5, 6, 7, 8] : hasPreferenceWindows ? [0, 1, 2] : [1]
    const duration = mode === 'continuous' ? blockDuration : first.durationMinutes
    const slotsByTimeRank = getSlotsByTimeRank(senior, duration, course.windowConstraint)
    const excludedForSec = excludedRooms.get(first.sectionId)
    const peers = compatPeers.get(section.courseId)
    const hasCohort = hasPolicy && section.cycle !== undefined && section.ordinal !== undefined
    const cohortPrefix = hasCohort ? `${section.cycle}:${section.ordinal}:` : ''

    for (const targetRank of rankOrder) {
      const targetTimeRank = hasPolicy ? Math.floor(targetRank / 3) : 0
      const targetPref = hasPolicy ? targetRank % 3 : targetRank
      if (isFirstFeasible && targetPref !== 1) continue
      const slots = slotsByTimeRank[targetTimeRank]!
      if (!slots.length) continue

      let teachers = eligibleTeachers
      if (isBalanced && teachers.length > 1) {
        teachers = teachers.slice().sort((left, right) => {
          const leftSections = teacherSectionCounts.get(left.id)?.size ?? 0
          const rightSections = teacherSectionCounts.get(right.id)?.size ?? 0
          if (leftSections !== rightSections) return leftSections - rightSections
          const leftMins = teacherMinutes.get(left.id) ?? 0
          const rightMins = teacherMinutes.get(right.id) ?? 0
          if (leftMins !== rightMins) return leftMins - rightMins
          return compareIds(left.id, right.id)
        })
      }

      for (let tIdx = 0; tIdx < teachers.length; tIdx++) {
        const teacher = teachers[tIdx]!
        const prefCal = !isFirstFeasible ? teacherPrefCalendars.get(teacher.id) : undefined
        // Skip teachers that can never produce targetPref: no prefCal => always 1; with prefCal => 0 or 2.
        if (!prefCal && targetPref !== 1) continue
        if (prefCal && targetPref === 1) continue

        const assignedMinutes = teacherMinutes.get(teacher.id) ?? 0
        if (assignedMinutes + blockDuration > teacher.maxWeeklyMinutes) {
          rejectionCounts.TEACHER_LOAD_EXCEEDED = (rejectionCounts.TEACHER_LOAD_EXCEEDED ?? 0) + 1
          continue
        }
        const alreadyAssignedSection = (teacherSectionCounts.get(teacher.id)?.get(first.sectionId) ?? 0) > 0
        const sectionLimit = teacherLimitMap.get(teacher.id)?.get(first.courseId)
        if (!alreadyAssignedSection && sectionLimit !== undefined) {
          const existingCourseSections = teacherCourseSectionCounts.get(teacher.id)?.get(first.courseId) ?? 0
          if (existingCourseSections >= sectionLimit) {
            rejectionCounts.TEACHER_SECTION_LIMIT = (rejectionCounts.TEACHER_SECTION_LIMIT ?? 0) + 1
            continue
          }
        }

        const tCal = teacherCalendars.get(teacher.id)!
        const tMaskBase = (teacherIdxById.get(teacher.id) ?? 0) * 8
        const sMaskBase = (sectionIdxById.get(first.sectionId) ?? 0) * 8
        for (let sIdx = 0; sIdx < slots.length; sIdx++) {
          if (!checkpoint()) return
          candidateVisits++
          const { day, start } = slots[sIdx]!
          const blockEnd = start + blockDuration

          // Check preference rank BEFORE expensive conflict work (exact parity with original).
          if (prefCal) {
            const prefMatch = calendarCovers(prefCal, day, start, blockEnd) ? 0 : 2
            if (prefMatch !== targetPref) continue
          }
          if (!calendarCovers(tCal, day, start, blockEnd)) continue

          const blkMask = useFastMask ? spanMask(start, blockEnd) : 0n
          const tHasConflict = useFastMask ? (teacherMasks[tMaskBase + day]! & blkMask) !== 0n : true
          const tConflictCount = tHasConflict ? spansOverlap(teacherDaySpans.get(`${teacher.id}:${day}`), start, blockEnd) : 0
          if (tConflictCount > 0) {
            rejectionCounts.TEACHER_CONFLICT = (rejectionCounts.TEACHER_CONFLICT ?? 0) + tConflictCount
            const secConflicts = (!useFastMask || (sectionMasks[sMaskBase + day]! & blkMask) !== 0n)
              ? spansOverlap(sectionDaySpans.get(`${first.sectionId}:${day}`), start, blockEnd) : 0
            rejectionCounts.SECTION_CONFLICT = (rejectionCounts.SECTION_CONFLICT ?? 0) + secConflicts
            const roomConflicts = spansOverlap(validRoomDaySpans[day], start, blockEnd)
            rejectionCounts.ROOM_CONFLICT = (rejectionCounts.ROOM_CONFLICT ?? 0) + roomConflicts
            continue
          }

          let blocked = false
          const secOverlap = (!useFastMask || (sectionMasks[sMaskBase + day]! & blkMask) !== 0n)
            ? spansOverlap(sectionDaySpans.get(`${first.sectionId}:${day}`), start, blockEnd) : 0
          if (secOverlap > 0) {
            rejectionCounts.SECTION_CONFLICT = (rejectionCounts.SECTION_CONFLICT ?? 0) + secOverlap
            blocked = true
          }
          if (hasCohort) {
            const cohortOverlap = spansOverlap(cohortDaySpans.get(`${cohortPrefix}${day}`), start, blockEnd)
            const pureCohort = cohortOverlap - secOverlap
            if (pureCohort > 0) {
              rejectionCounts.COHORT_CONFLICT = (rejectionCounts.COHORT_CONFLICT ?? 0) + pureCohort
              blocked = true
            }
          }
          if (peers) {
            for (const peerCourse of peers) {
              const peerOverlap = spansOverlap(courseDaySpans.get(`${peerCourse}:${day}`), start, blockEnd)
              if (peerOverlap > 0) {
                rejectionCounts.COURSE_GROUP_CONFLICT = (rejectionCounts.COURSE_GROUP_CONFLICT ?? 0) + peerOverlap
                blocked = true
              }
            }
          }
          if (blocked) continue

          // Build component intervals once for this slot.
          const compCount = componentRequirements.length
          const compStarts: number[] = []
          const compEnds: number[] = []
          const compMasks: bigint[] = []
          let minute = start
          for (let i = 0; i < compCount; i++) {
            compStarts.push(minute)
            minute += componentRequirements[i]!.durationMinutes
            compEnds.push(minute)
            compMasks.push(useFastMask ? spanMask(compStarts[i]!, compEnds[i]!) : 0n)
          }
          const chosenRoomIds: string[] = []

          function* selectRooms(index: number): Generator<AcademicAssignment[]> {
            if (index === compCount) {
              const candidate: AcademicAssignment[] = []
              for (let i = 0; i < compCount; i++) {
                const req = componentRequirements[i]!
                candidate.push({
                  id: req.id,
                  sectionId: req.sectionId,
                  teacherId: teacher.id,
                  roomId: chosenRoomIds[i]!,
                  interval: { day, startMinute: compStarts[i]!, endMinute: compEnds[i]! },
                  ...(req.type ? { sessionType: req.type } : {}),
                })
              }
              yield candidate
              return
            }
            const req = componentRequirements[index]!
            const cStart = compStarts[index]!
            const cEnd = compEnds[index]!
            const cMask = compMasks[index]!
            const needLab = hasPolicy && req.type === 'L'
            for (let rIdx = 0; rIdx < input.rooms.length; rIdx++) {
              const room = input.rooms[rIdx]!
              if (excludedForSec?.has(room.id)) continue
              if (!checkpoint()) return
              candidateVisits++
              if (needLab && room.kind !== 'laboratory') {
                rejectionCounts.ROOM_KIND_MISMATCH = (rejectionCounts.ROOM_KIND_MISMATCH ?? 0) + 1
                continue
              }
              if (room.capacity < section.capacity) {
                rejectionCounts.ROOM_CAPACITY = (rejectionCounts.ROOM_CAPACITY ?? 0) + 1
                continue
              }
              if (!calendarCovers(roomCalendars.get(room.id)!, day, cStart, cEnd)) {
                rejectionCounts.ROOM_UNAVAILABLE = (rejectionCounts.ROOM_UNAVAILABLE ?? 0) + 1
                continue
              }
              const rConflict = useFastMask
                ? (roomMasks[rIdx * 8 + day]! & cMask) !== 0n
                : hasSpanOverlap(roomDaySpans.get(`${room.id}:${day}`), cStart, cEnd)
              if (rConflict) {
                rejectionCounts.ROOM_CONFLICT = (rejectionCounts.ROOM_CONFLICT ?? 0) + 1
                continue
              }
              chosenRoomIds[index] = room.id
              yield* selectRooms(index + 1)
              if (limitReason) return
            }
          }
          yield* selectRooms(0)
          if (limitReason) return
        }
      }
    }
  }

  function search(index: number): boolean {
    if (index === units.length) return true
    const unit = units[index]!
    for (const candidate of candidates(unit)) {
      if (exploredCandidates >= input.maxExplorations) { limitReason = 'explorations'; return false }
      exploredCandidates++
      schedule.assignments.push(...candidate)
      indexPush(candidate)
      if (schedule.assignments.length > best.length) best = schedule.assignments.slice()
      if (search(index + 1)) return true
      backtracks++
      schedule.assignments.splice(-candidate.length, candidate.length)
      indexPop(candidate)
      if (limitReason || backtracks >= GENERATOR_LIMITS.repairBacktracks) return false
    }
    return false
  }

  // Build a useful partial proposal first: an empty domain never blocks later units.
  for (const unit of units) {
    const candidate = candidates(unit).next().value as AcademicAssignment[] | undefined
    if (candidate) {
      if (exploredCandidates >= input.maxExplorations) { limitReason = 'explorations'; break }
      exploredCandidates++
      schedule.assignments.push(...candidate)
      indexPush(candidate)
      if (schedule.assignments.length > best.length) best = schedule.assignments.slice()
    }
    if (limitReason) break
  }
  // Repair small partial domains only after preserving the useful construction above.
  if (!limitReason && units.length <= GENERATOR_LIMITS.repairUnits && !precheckDiagnostics.length
    && schedule.assignments.length < requirements.length) {
    schedule.assignments = fixedAssignments.slice()
    indexReset(schedule.assignments)
    search(0)
  }
  schedule.assignments = best
  const coverage = authority.check(schedule)
  const status = limitReason ? 'search-limit' : coverage.complete ? 'complete' : 'impossible'
  const diagnostic = getDiagnostic(status, limitReason, input, requirements, rejectionCounts, coverage.missingSessionIds, schedule.sections, teacherCalendars)
  if (diagnostic.code === 'FINITE_DOMAIN_EXHAUSTED' && (units.length > GENERATOR_LIMITS.repairUnits || backtracks >= GENERATOR_LIMITS.repairBacktracks)) {
    diagnostic.code = 'PARTIAL_PROPOSAL'
    diagnostic.message = 'La construcción parcial dejó sesiones pendientes; no se ha demostrado imposibilidad global ni optimalidad.'
  }
  const diagnostics: GeneratorDiagnostic[] = [diagnostic, ...precheckDiagnostics]
  if (status === 'impossible' && units.length <= GENERATOR_LIMITS.repairUnits && !precheckDiagnostics.length && fixedAssignments.length && diagnostic.code === 'FINITE_DOMAIN_EXHAUSTED') {
    const stats = { exploredCandidates, backtracks, candidateVisits }
    const saved = { assignments: schedule.assignments, best, rejections: { ...rejectionCounts } }
    schedule.assignments = []
    best = []
    indexReset([])
    const probeFound = search(0)
    const probeLimited = limitReason !== null
    schedule.assignments = saved.assignments
    best = saved.best
    for (const key of Object.keys(rejectionCounts)) delete rejectionCounts[key as keyof typeof rejectionCounts]
    Object.assign(rejectionCounts, saved.rejections)
    exploredCandidates = stats.exploredCandidates
    backtracks = stats.backtracks
    candidateVisits = stats.candidateVisits
    limitReason = null
    if (probeFound && !probeLimited) {
      diagnostics.push({
        code: 'FIXED_PLACEMENTS_BLOCK',
        message: 'Las secciones no fijas pueden programarse sin las asignaciones fijas; estas últimas son la causa de bloqueo observada. No se ha demostrado una causa única.',
        sessionIds: fixedAssignments.map((item) => item.id),
      })
    }
  }
  return { status, schedule, requirements, coverage, exploredCandidates, backtracks, candidateVisits, limitReason, rejectionCounts, diagnostics }
}

function makeUnits(
  input: GeneratorInput,
  requirements: RequiredSession[],
  teachersByCourse: Map<string, GeneratorInput['teachers'][number][]>,
): SearchUnit[] {
  const modes = new Map(input.courses.map((course) => [course.courseId, course.deliveryMode ?? 'continuous']))
  const sections = new Map<string, RequiredSession[]>()
  for (const requirement of requirements) {
    let sectionRequirements = sections.get(requirement.sectionId)
    if (!sectionRequirements) { sectionRequirements = []; sections.set(requirement.sectionId, sectionRequirements) }
    sectionRequirements.push(requirement)
  }
  const units: SearchUnit[] = []
  for (const sectionRequirements of sections.values()) {
    if (sectionRequirements.length > 1) sectionRequirements.sort((a, b) => a.order - b.order)
    const courseId = sectionRequirements[0]!.courseId
    const mode = modes.get(courseId) ?? 'continuous'
    const teacherCount = teachersByCourse.get(courseId)!.length
    if (mode === 'continuous') {
      const blockDuration = sectionRequirements.reduce((sum, item) => sum + item.durationMinutes, 0)
      units.push({ requirements: sectionRequirements, mode, blockDuration, teacherCount })
    } else {
      for (const requirement of sectionRequirements) {
        units.push({ requirements: [requirement], mode, blockDuration: requirement.durationMinutes, teacherCount })
      }
    }
  }
  return units
}

function getDiagnostic(
  status: GeneratorResult['status'],
  limitReason: GeneratorResult['limitReason'],
  input: GeneratorInput,
  requirements: RequiredSession[],
  rejections: GeneratorResult['rejectionCounts'],
  missingSessionIds: string[],
  sections: AcademicSchedule['sections'],
  teacherCalendars: Map<string, DayIntervals>,
) {
  if (status === 'complete') return { code: 'COMPLETE', message: 'Todas las sesiones requeridas están programadas y validadas', sessionIds: [] }
  if (status === 'search-limit') {
    const messages = {
      time: 'Se alcanzó el límite temporal cooperativo; no se ha demostrado imposibilidad',
      work: 'Se alcanzó el presupuesto de trabajo del generador; no se ha demostrado imposibilidad',
      explorations: 'Se alcanzó el límite de exploración; no se ha demostrado imposibilidad',
    }
    return { code: 'SEARCH_LIMIT', message: messages[limitReason!], sessionIds: missingSessionIds }
  }
  const proof = proveNecessaryConstraint(input, requirements, sections, teacherCalendars)
  if (proof) return { ...proof, sessionIds: missingSessionIds }
  const labels: Partial<Record<keyof NonNullable<GeneratorResult['rejectionCounts']>, string>> = {
    RESOURCE_NOT_FOUND: 'referencias de recursos', TEACHER_CONFLICT: 'cruces de docente', ROOM_CONFLICT: 'cruces de ambiente',
    SECTION_CONFLICT: 'cruces de sección', COURSE_GROUP_CONFLICT: 'cruces de grupo compatible', ROOM_CAPACITY: 'capacidad de ambiente',
    COHORT_CONFLICT: 'cruces de cohorte', ROOM_KIND_MISMATCH: 'tipo de ambiente',
    TEACHER_UNAVAILABLE: 'disponibilidad docente', ROOM_UNAVAILABLE: 'disponibilidad de ambiente',
    TEACHER_NOT_QUALIFIED: 'habilitación docente', TEACHER_LOAD_EXCEEDED: 'carga docente', INVALID_INPUT: 'forma de asignación',
  }
  const observed = Object.entries(rejections).filter((entry) => entry[1] && labels[entry[0] as keyof typeof labels])
    .sort((a, b) => b[1]! - a[1]!).map(([code, count]) => `${labels[code as keyof typeof labels]} (${count})`)
  const observation = observed.length ? ` Durante la búsqueda se observaron ${observed.join(', ')}; esto no establece una causa única.` : ''
  return {
    code: 'FINITE_DOMAIN_EXHAUSTED',
    message: `Se agotó el dominio finito de aulas, docentes y franjas de esta cuadrícula sin completar la programación.${observation}`,
    sessionIds: missingSessionIds,
  }
}

function proveNecessaryConstraint(
  input: GeneratorInput,
  requirements: RequiredSession[],
  sections: AcademicSchedule['sections'],
  teacherCalendars: Map<string, DayIntervals>,
) {
  const hasPolicy = Boolean(input.planningPolicy)
  const courseIds = new Set(requirements.map((item) => item.courseId))
  for (const courseId of courseIds) {
    const courseRequirements = requirements.filter((item) => item.courseId === courseId)
    const teacherPool = input.teachers.filter((teacher) => teacher.courseIds.includes(courseId) && isEligibleForCourse(teacher, courseId, hasPolicy))
    if (!teacherPool.length) return { code: 'NO_QUALIFIED_TEACHER', message: `No hay docente habilitado para el curso ${courseId}` }
    const requiredCourseMinutes = courseRequirements.reduce((sum, item) => sum + item.durationMinutes, 0)
    const totalQualifiedLoad = teacherPool.reduce((sum, teacher) => sum + teacher.maxWeeklyMinutes, 0)
    if (totalQualifiedLoad < requiredCourseMinutes) return {
      code: 'INSUFFICIENT_COURSE_TEACHER_LOAD',
      message: `La carga total máxima de docentes habilitados para ${courseId} es ${totalQualifiedLoad} minutos; se requieren ${requiredCourseMinutes}`,
    }
    const requiredSections = new Set(courseRequirements.map((item) => item.sectionId)).size
    const limits = teacherPool.map((teacher) => teacher.sectionLimits?.find((item) => item.courseId === courseId)?.maxSections)
    if (limits.every((limit) => limit !== undefined) && limits.reduce((sum, limit) => sum + (limit ?? 0), 0) < requiredSections) return {
      code: 'INSUFFICIENT_TEACHER_SECTION_CAP',
      message: `Los límites explícitos de docentes habilitados para ${courseId} permiten menos de ${requiredSections} secciones`,
    }
    const sectionLoad = courseRequirements.filter((item) => item.sectionId === courseRequirements[0]!.sectionId)
      .reduce((sum, item) => sum + item.durationMinutes, 0)
    if (teacherPool.every((teacher) => teacher.maxWeeklyMinutes < sectionLoad)) {
      return { code: 'INSUFFICIENT_TEACHER_LOAD', message: `La carga máxima de cada docente habilitado es menor que los ${sectionLoad} minutos requeridos por sección` }
    }
    const mode = input.courses.find((item) => item.courseId === courseId)?.deliveryMode ?? 'continuous'
    if (mode === 'continuous') {
      const duration = sectionLoad
      const hasTeacherWindow = teacherPool.some((teacher) => {
        const cal = teacherCalendars.get(teacher.id)!
        return input.windows.some((window) => {
          for (let start = window.startMinute; start + duration <= window.endMinute; start += input.startStepMinutes) {
            if (calendarCovers(cal, window.day, start, start + duration)) return true
          }
          return false
        })
      })
      if (!hasTeacherWindow) return { code: 'NO_CONTINUOUS_TEACHER_WINDOW', message: `No existe una franja docente continua de ${duration} minutos dentro de las ventanas declaradas` }
    }
  }
  if (!input.rooms.length) return { code: 'NO_ROOM_SELECTED', message: 'No hay ambientes seleccionados para programar las secciones' }
  const sectionIds = new Set(requirements.map((item) => item.sectionId))
  const largestCapacity = Math.max(...sections.filter((section) => sectionIds.has(section.id)).map((section) => section.capacity))
  if (input.rooms.every((room) => room.capacity < largestCapacity)) {
    return { code: 'ROOM_CAPACITY', message: `Ningún ambiente seleccionado alcanza las ${largestCapacity} plazas requeridas` }
  }
  return null
}

function isEligibleForCourse(teacher: GeneratorInput['teachers'][number], courseId: string, hasPolicy: boolean): boolean {
  if (!THESIS_COURSE_IDS.includes(courseId)) return true
  if (!hasPolicy) return true
  return teacher.facultyId === 'FISI' && teacher.qualificationSource === 'synthetic' && teacher.courseIds.includes(courseId)
}

function planningTimeRank(senior: boolean, start: number, day: number, policy: GeneratorInput['planningPolicy'], duration = 1): number | null {
  if (!policy) return 0
  if (day === 7) return null
  if (day === 6) return policy.allowSaturday && start >= 8 * 60 && start + duration <= 13 * 60 ? (senior ? 2 : 1) : null
  if (day < 1 || day > 5 || start + duration > 22 * 60) return null
  if (senior) {
    if (start >= 18 * 60 && start < 22 * 60) return 0
    if (policy.allowAfternoon && start >= 14 * 60 && start < 22 * 60) return 1
    return null
  }
  return start >= 8 * 60 && start < 22 * 60 ? 0 : null
}
