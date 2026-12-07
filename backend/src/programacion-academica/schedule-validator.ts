import type { AcademicSchedule, AcademicSection, ScheduleIssue, ScheduleValidation, TimeInterval } from './schedule.types.js'
import { THESIS_COURSE_IDS } from '../../../shared/academic-planning-policy.mjs'
import { readAcademicCohortScope } from '../../../shared/programacion-academica-api.mjs'

type Row = Record<string, unknown>
export type DayIntervals = Array<Array<[number, number]>>

const record = (value: unknown): value is Row => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
const id = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.trim() === value
const integer = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
const interval = (value: unknown): value is TimeInterval => {
  if (!record(value)) return false
  let keyCount = 0
  for (const k in value) {
    if (Object.hasOwn(value, k)) {
      if (k !== 'day' && k !== 'startMinute' && k !== 'endMinute') return false
      keyCount++
    }
  }
  return keyCount === 3
    && integer(value.day, 1, 7)
    && integer(value.startMinute, 0, 1439)
    && integer(value.endMinute, 1, 1440)
    && (value.startMinute as number) < (value.endMinute as number)
}

const SCHEDULE_FIELDS = ['courses', 'teachers', 'rooms', 'sections', 'assignments', 'compatibleGroups'] as const
const SCHEDULE_ALLOWED = new Set<string>(SCHEDULE_FIELDS)
const LIMIT_FIELDS = ['courseId', 'maxSections'] as const
const LIMIT_ALLOWED = new Set<string>(LIMIT_FIELDS)
const CATALOG_DEFS: ReadonlyArray<{
  key: 'teachers' | 'rooms' | 'sections' | 'assignments' | 'compatibleGroups'
  required: readonly string[]
  allowed: ReadonlySet<string>
  idFields: readonly string[]
  hasCourseIds: boolean
  hasAvailability: boolean
  hasCapacity: boolean
  hasMaxWeeklyMinutes: boolean
  hasInterval: boolean
}> = [
  {
    key: 'teachers',
    required: ['id', 'courseIds', 'availability', 'maxWeeklyMinutes'],
    allowed: new Set(['id', 'courseIds', 'availability', 'maxWeeklyMinutes', 'preferences', 'sectionLimits', 'facultyId', 'category', 'qualificationSource']),
    idFields: ['id'],
    hasCourseIds: true, hasAvailability: true, hasCapacity: false, hasMaxWeeklyMinutes: true, hasInterval: false,
  },
  {
    key: 'rooms',
    required: ['id', 'capacity', 'availability'],
    allowed: new Set(['id', 'capacity', 'availability', 'kind']),
    idFields: ['id'],
    hasCourseIds: false, hasAvailability: true, hasCapacity: true, hasMaxWeeklyMinutes: false, hasInterval: false,
  },
  {
    key: 'sections',
    required: ['id', 'courseId', 'capacity'],
    allowed: new Set(['id', 'courseId', 'capacity', 'cycle', 'ordinal', 'schoolId', 'planId']),
    idFields: ['id', 'courseId'],
    hasCourseIds: false, hasAvailability: false, hasCapacity: true, hasMaxWeeklyMinutes: false, hasInterval: false,
  },
  {
    key: 'assignments',
    required: ['id', 'sectionId', 'teacherId', 'roomId', 'interval'],
    allowed: new Set(['id', 'sectionId', 'teacherId', 'roomId', 'interval', 'sessionType']),
    idFields: ['id', 'sectionId', 'teacherId', 'roomId'],
    hasCourseIds: false, hasAvailability: false, hasCapacity: false, hasMaxWeeklyMinutes: false, hasInterval: true,
  },
  {
    key: 'compatibleGroups',
    required: ['id', 'courseIds'],
    allowed: new Set(['id', 'courseIds']),
    idFields: ['id'],
    hasCourseIds: true, hasAvailability: false, hasCapacity: false, hasMaxWeeklyMinutes: false, hasInterval: false,
  },
]

/** Half-open intervals: an end at 10:00 does not overlap a start at 10:00. */
export function intervalsOverlap(left: unknown, right: unknown): boolean {
  if (!interval(left) || !interval(right)) throw new TypeError('interval: día o minutos inválidos')
  return overlaps(left, right)
}

export function sectionCohortKey(section: AcademicSection): string | undefined {
  const { cycle, ordinal, schoolId, planId } = section
  if (cycle === undefined || ordinal === undefined) return undefined
  return schoolId === undefined
    ? `${cycle}:${ordinal}`
    : JSON.stringify([schoolId, planId, cycle, ordinal])
}

export function overlaps(left: TimeInterval, right: TimeInterval): boolean {
  return left.day === right.day && left.startMinute < right.endMinute && right.startMinute < left.endMinute
}

/** Pre-merges per-day availability intervals so coverage checks are allocation-free. */
export function indexAvailability(windows: readonly TimeInterval[]): DayIntervals {
  const byDay: DayIntervals = [[], [], [], [], [], [], [], []]
  for (let i = 0; i < windows.length; i++) {
    const w = windows[i]!
    byDay[w.day]!.push([w.startMinute, w.endMinute])
  }
  for (let day = 1; day <= 7; day++) {
    const list = byDay[day]!
    if (list.length <= 1) continue
    list.sort((a, b) => a[0] - b[0] || a[1] - b[1])
    let write = 0
    for (let read = 1; read < list.length; read++) {
      const cur = list[read]!
      const prev = list[write]!
      if (cur[0] <= prev[1]) {
        if (cur[1] > prev[1]) prev[1] = cur[1]
      } else {
        write++
        list[write] = cur
      }
    }
    list.length = write + 1
  }
  return byDay
}

export function calendarCovers(byDay: DayIntervals, day: number, start: number, end: number): boolean {
  const list = byDay[day]
  if (!list || list.length === 0) return false
  for (let i = 0; i < list.length; i++) {
    const seg = list[i]!
    if (seg[0] > start) return false
    if (seg[1] >= end) return true
  }
  return false
}

/** Shape validation precedes resource/rule checks; no coercion or input mutation. */
export function validateAcademicSchedule(value: unknown, options: { planningPolicy?: boolean } = {}): ScheduleValidation {
  const issues: ScheduleIssue[] = []
  const add = (code: ScheduleIssue['code'], resourceType: ScheduleIssue['resourceType'], resourceId: string | null,
    assignmentIds: string[], message: string, field: string | null = null) => {
    issues.push({ code, resourceType, resourceId, assignmentIds, field, message })
  }
  const invalid = (field: string, message: string) => add('INVALID_INPUT', 'input', null, [], message, field)
  const exact = (item: unknown, required: readonly string[], allowed: ReadonlySet<string>, path: string): item is Row => {
    if (!record(item)) { invalid(path, 'Se esperaba un objeto plano'); return false }
    for (let i = 0; i < required.length; i++) {
      const k = required[i]!
      if (!Object.hasOwn(item, k)) invalid(`${path}.${k}`, 'Campo obligatorio')
    }
    for (const k in item) {
      if (Object.hasOwn(item, k) && !allowed.has(k)) invalid(`${path}.${k}`, 'Campo no permitido')
    }
    return true
  }
  const ids = (item: unknown, path: string) => {
    if (!Array.isArray(item)) { invalid(path, 'Se esperaba una lista de identificadores no vacíos'); return }
    const len = item.length
    if (len === 0) return
    if (len === 1) {
      if (!Object.hasOwn(item, 0) || !id(item[0])) invalid(path, 'Se esperaba una lista de identificadores no vacíos')
      return
    }
    const seenIds = new Set<string>()
    let hasBad = false
    let hasDup = false
    for (let i = 0; i < len; i++) {
      const v = Object.hasOwn(item, i) ? item[i] : undefined
      if (!id(v)) { hasBad = true; break }
      if (seenIds.has(v)) hasDup = true
      else seenIds.add(v)
    }
    if (hasBad) invalid(path, 'Se esperaba una lista de identificadores no vacíos')
    else if (hasDup) invalid(path, 'Identificadores repetidos')
  }
  const availability = (item: unknown, path: string) => {
    if (!Array.isArray(item)) { invalid(path, 'Se esperaba una lista de disponibilidades'); return }
    for (let i = 0; i < item.length; i++) {
      if (!Object.hasOwn(item, i) || !interval(item[i])) invalid(`${path}[${i}]`, 'Intervalo inválido')
    }
  }
  if (!exact(value, SCHEDULE_FIELDS, SCHEDULE_ALLOWED, 'schedule')) return { valid: false, issues }
  ids(value.courses, 'courses')
  for (let cIdx = 0; cIdx < CATALOG_DEFS.length; cIdx++) {
    const def = CATALOG_DEFS[cIdx]!
    const key = def.key
    const rows = value[key]
    if (!Array.isArray(rows)) { invalid(key, 'Se esperaba una lista'); continue }
    const seen = new Set<string>()
    for (let index = 0; index < rows.length; index++) {
      const row: unknown = Object.hasOwn(rows, index) ? rows[index] : undefined
      const path = `${key}[${index}]`
      if (!exact(row, def.required, def.allowed, path)) continue
      for (let fIdx = 0; fIdx < def.idFields.length; fIdx++) {
        const field = def.idFields[fIdx]!
        if (!id(row[field])) invalid(`${path}.${field}`, 'Identificador inválido')
      }
      if (id(row.id)) {
        if (seen.has(row.id)) invalid(`${path}.id`, 'Identificador repetido')
        seen.add(row.id)
      }
      if (def.hasCourseIds) ids(row.courseIds, `${path}.courseIds`)
      if (def.hasAvailability) availability(row.availability, `${path}.availability`)
      if (key === 'teachers') {
        if (row.facultyId !== undefined && !id(row.facultyId)) invalid(`${path}.facultyId`, 'Facultad inválida')
        if (row.category !== undefined && row.category !== 'principal' && row.category !== 'asociado' && row.category !== 'auxiliar') invalid(`${path}.category`, 'Categoría docente inválida')
        if (row.qualificationSource !== undefined && row.qualificationSource !== 'synthetic') invalid(`${path}.qualificationSource`, 'Procedencia de habilitación inválida')
        if (row.preferences !== undefined) {
          if (!Array.isArray(row.preferences) || row.preferences.length > 32) invalid(`${path}.preferences`, 'Se requieren hasta 32 preferencias')
          else availability(row.preferences, `${path}.preferences`)
        }
        if (row.sectionLimits !== undefined) {
          if (!Array.isArray(row.sectionLimits) || row.sectionLimits.length > 128) invalid(`${path}.sectionLimits`, 'Se requieren hasta 128 límites por curso')
          else {
            const seenCourses = new Set<string>()
            for (let limitIndex = 0; limitIndex < row.sectionLimits.length; limitIndex++) {
              const limit: unknown = row.sectionLimits[limitIndex]
              const limitPath = `${path}.sectionLimits[${limitIndex}]`
              if (!exact(limit, LIMIT_FIELDS, LIMIT_ALLOWED, limitPath)) continue
              if (!id(limit.courseId)) invalid(`${limitPath}.courseId`, 'Identificador inválido')
              if (!integer(limit.maxSections, 0, 128)) invalid(`${limitPath}.maxSections`, 'El límite debe ser un entero entre 0 y 128')
              if (id(limit.courseId)) {
                if (seenCourses.has(limit.courseId)) invalid(`${limitPath}.courseId`, 'Límite de curso repetido')
                seenCourses.add(limit.courseId)
              }
            }
          }
        }
      }
      if (key === 'rooms' && row.kind !== undefined && row.kind !== 'classroom' && row.kind !== 'laboratory') invalid(`${path}.kind`, 'Tipo de ambiente inválido')
      if (def.hasCapacity && !integer(row.capacity, 1)) invalid(`${path}.capacity`, 'Capacidad entera mayor que cero requerida')
      if (key === 'sections') {
        if (row.cycle !== undefined && !integer(row.cycle, 1, 10)) invalid(`${path}.cycle`, 'Ciclo entre 1 y 10 requerido')
        if (row.ordinal !== undefined && !integer(row.ordinal, 1, 128)) invalid(`${path}.ordinal`, 'Ordinal de sección inválido')
        if ((row.cycle === undefined) !== (row.ordinal === undefined)) invalid(path, 'Ciclo y ordinal deben declararse juntos')
        try { readAcademicCohortScope(row, path) }
        catch (error) { invalid(path, error instanceof Error ? error.message : 'Ámbito de cohorte inválido') }
      }
      if (def.hasMaxWeeklyMinutes && !integer(row.maxWeeklyMinutes, 0)) invalid(`${path}.maxWeeklyMinutes`, 'Carga máxima entera no negativa requerida')
      if (def.hasInterval && !interval(row.interval)) invalid(`${path}.interval`, 'Intervalo inválido')
      if (key === 'assignments' && row.sessionType !== undefined && (typeof row.sessionType !== 'string' || !row.sessionType.trim())) invalid(`${path}.sessionType`, 'Tipo de sesión inválido')
    }
  }
  if (issues.length) return { valid: false, issues }

  const schedule = value as unknown as AcademicSchedule
  const courses = new Set(schedule.courses)
  const teachers = new Map<string, AcademicSchedule['teachers'][number]>()
  const teacherCourses = new Map<string, Set<string>>()
  const teacherCalendars = new Map<string, DayIntervals>()
  for (const t of schedule.teachers) {
    teachers.set(t.id, t)
    teacherCourses.set(t.id, new Set(t.courseIds))
    teacherCalendars.set(t.id, indexAvailability(t.availability))
  }
  const rooms = new Map<string, AcademicSchedule['rooms'][number]>()
  const roomCalendars = new Map<string, DayIntervals>()
  for (const r of schedule.rooms) {
    rooms.set(r.id, r)
    roomCalendars.set(r.id, indexAvailability(r.availability))
  }
  const sections = new Map(schedule.sections.map((item) => [item.id, item]))
  const cohortKeys = new Map(options.planningPolicy ? schedule.sections.map((item) => [item.id, sectionCohortKey(item)]) : [])
  const missing = (type: ScheduleIssue['resourceType'], resourceId: string, assignments: string[], field: string) =>
    add('RESOURCE_NOT_FOUND', type, resourceId, assignments, 'La referencia no existe en el catálogo', field)

  for (const section of schedule.sections) {
    if (!courses.has(section.courseId)) missing('course', section.courseId, [], `sections.${section.id}.courseId`)
  }
  for (const owner of [...schedule.teachers, ...schedule.compatibleGroups]) {
    for (const courseId of owner.courseIds) if (!courses.has(courseId)) missing('course', courseId, [], `${owner.id}.courseIds`)
  }
  for (const teacher of schedule.teachers) for (const limit of teacher.sectionLimits ?? []) {
    if (!courses.has(limit.courseId)) missing('course', limit.courseId, [], `${teacher.id}.sectionLimits.${limit.courseId}`)
  }

  const sessionsByTeacher = new Map<string, AcademicSchedule['assignments']>()
  const byDay: Array<Array<{ assignment: AcademicSchedule['assignments'][number]; index: number }>> = [[], [], [], [], [], [], [], []]

  for (let i = 0; i < schedule.assignments.length; i++) {
    const assignment = schedule.assignments[i]!
    const { id: assignmentId, sectionId, teacherId, roomId, interval: slot } = assignment
    const section = sections.get(sectionId)
    const teacher = teachers.get(teacherId)
    const room = rooms.get(roomId)
    if (!section) missing('section', sectionId, [assignmentId], `assignments.${assignmentId}.sectionId`)
    if (!teacher) missing('teacher', teacherId, [assignmentId], `assignments.${assignmentId}.teacherId`)
    if (!room) missing('room', roomId, [assignmentId], `assignments.${assignmentId}.roomId`)
    if (room && section && room.capacity < section.capacity) add('ROOM_CAPACITY', 'room', roomId, [assignmentId], 'El aula tiene menos plazas que la sección')
    if (options.planningPolicy && room && section && assignment.sessionType === 'L' && room.kind !== 'laboratory') {
      add('ROOM_KIND_MISMATCH', 'room', roomId, [assignmentId], 'Las sesiones de laboratorio requieren un ambiente de laboratorio')
    }
    if (teacher && !calendarCovers(teacherCalendars.get(teacherId)!, slot.day, slot.startMinute, slot.endMinute)) {
      add('TEACHER_UNAVAILABLE', 'teacher', teacherId, [assignmentId], 'La sesión no está cubierta por la disponibilidad docente')
    }
    if (room && !calendarCovers(roomCalendars.get(roomId)!, slot.day, slot.startMinute, slot.endMinute)) {
      add('ROOM_UNAVAILABLE', 'room', roomId, [assignmentId], 'La sesión no está cubierta por la disponibilidad del aula')
    }
    if (teacher && section && (
      !teacherCourses.get(teacherId)!.has(section.courseId)
      || (options.planningPolicy && THESIS_COURSE_IDS.includes(section.courseId)
        && (teacher.facultyId !== 'FISI' || teacher.qualificationSource !== 'synthetic'))
    )) {
      add('TEACHER_NOT_QUALIFIED', 'teacher', teacherId, [assignmentId], 'El docente no está habilitado para este curso')
    }
    if (teacher) {
      let list = sessionsByTeacher.get(teacherId)
      if (!list) { list = []; sessionsByTeacher.set(teacherId, list) }
      list.push(assignment)
    }
    byDay[slot.day]!.push({ assignment, index: i })
  }

  for (const teacher of schedule.teachers) {
    const sessions = sessionsByTeacher.get(teacher.id)
    if (!sessions || sessions.length === 0) continue
    let minutes = 0
    for (let i = 0; i < sessions.length; i++) {
      const s = sessions[i]!
      minutes += s.interval.endMinute - s.interval.startMinute
    }
    if (minutes > teacher.maxWeeklyMinutes) {
      add('TEACHER_LOAD_EXCEEDED', 'teacher', teacher.id, sessions.map((item) => item.id), `Carga semanal ${minutes} minutos; máximo ${teacher.maxWeeklyMinutes}`)
    }
    if (teacher.sectionLimits?.length) {
      const sectionIdsByCourse = new Map<string, Set<string>>()
      for (const session of sessions) {
        const courseId = sections.get(session.sectionId)?.courseId
        if (!courseId) continue
        let courseSections = sectionIdsByCourse.get(courseId)
        if (!courseSections) { courseSections = new Set<string>(); sectionIdsByCourse.set(courseId, courseSections) }
        courseSections.add(session.sectionId)
      }
      for (const limit of teacher.sectionLimits) {
        const count = sectionIdsByCourse.get(limit.courseId)?.size ?? 0
        if (count > limit.maxSections) {
          add('TEACHER_SECTION_LIMIT', 'teacher', teacher.id,
            sessions.filter((item) => sections.get(item.sectionId)?.courseId === limit.courseId).map((item) => item.id),
            `Secciones de ${limit.courseId}: ${count}; máximo ${limit.maxSections}`)
        }
      }
    }
  }

  // Index compatible groups by course for O(1) conflict lookup during sweep-line.
  const groupsByCourse = new Map<string, Array<{ id: string; courseSet: Set<string> }>>()
  if (schedule.compatibleGroups.length) {
    for (const group of schedule.compatibleGroups) {
      const entry = { id: group.id, courseSet: new Set(group.courseIds) }
      for (const cid of group.courseIds) {
        let list = groupsByCourse.get(cid)
        if (!list) { list = []; groupsByCourse.set(cid, list) }
        list.push(entry)
      }
    }
  }

  // Sweep-line per day: O(A log A + K) instead of O(A^2 * G).
  for (let day = 1; day <= 7; day++) {
    const dayItems = byDay[day]!
    if (dayItems.length < 2) continue
    dayItems.sort((a, b) => a.assignment.interval.startMinute - b.assignment.interval.startMinute || a.index - b.index)
    for (let left = 0; left < dayItems.length; left++) {
      const leftEntry = dayItems[left]!
      const a = leftEntry.assignment
      const aEnd = a.interval.endMinute
      const aSection = sections.get(a.sectionId)
      const aCourse = aSection?.courseId
      const aCohort = cohortKeys.get(a.sectionId)
      const aGroups = aCourse ? groupsByCourse.get(aCourse) : undefined
      for (let right = left + 1; right < dayItems.length; right++) {
        const rightEntry = dayItems[right]!
        const b = rightEntry.assignment
        if (b.interval.startMinute >= aEnd) break
        const pair = leftEntry.index < rightEntry.index ? [a.id, b.id] : [b.id, a.id]
        if (a.teacherId === b.teacherId && teachers.has(a.teacherId)) add('TEACHER_CONFLICT', 'teacher', a.teacherId, pair, 'El docente tiene sesiones simultáneas')
        if (a.roomId === b.roomId && rooms.has(a.roomId)) add('ROOM_CONFLICT', 'room', a.roomId, pair, 'El aula tiene sesiones simultáneas')
        if (a.sectionId === b.sectionId && sections.has(a.sectionId)) add('SECTION_CONFLICT', 'section', a.sectionId, pair, 'La sección tiene sesiones simultáneas')
        const bSection = sections.get(b.sectionId)
        const bCourse = bSection?.courseId
        if (aCohort !== undefined && aCourse !== bCourse && aCohort === cohortKeys.get(b.sectionId)) {
          add('COHORT_CONFLICT', 'group', `cohort:${aCohort}`, pair, 'Cursos de la misma cohorte no pueden cruzarse')
        }
        if (aGroups && bCourse && aCourse !== bCourse) {
          for (let g = 0; g < aGroups.length; g++) {
            const group = aGroups[g]!
            if (group.courseSet.has(bCourse)) add('COURSE_GROUP_CONFLICT', 'group', group.id, pair, 'Los cursos del grupo compatible tienen sesiones simultáneas')
          }
        }
      }
    }
  }
  return { valid: issues.length === 0, issues }
}
