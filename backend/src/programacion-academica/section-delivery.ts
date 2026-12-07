import type { GeneratorInput, RequiredSession } from './generator.types.js'
import type { AcademicSchedule } from './schedule.types.js'

export type SectionDeliveryIssue = { sectionId: string, message: string }

/** Checks section-wide rules while accepting only coherent partial prefixes. */
export function validateSectionDelivery(
  schedule: Pick<AcademicSchedule, 'sections' | 'assignments'>,
  requirements: RequiredSession[],
  input: Pick<GeneratorInput, 'courses'>,
): SectionDeliveryIssue[] {
  const modes = new Map(input.courses.map((course) => [course.courseId, course.deliveryMode ?? 'continuous']))
  const windowConstraints = new Map(
    input.courses
      .filter((course) => course.windowConstraint !== undefined)
      .map((course) => [course.courseId, course.windowConstraint!]),
  )
  const assignments = new Map(schedule.assignments.map((assignment) => [assignment.id, assignment]))
  const reqsBySection = new Map<string, RequiredSession[]>()
  for (let i = 0; i < requirements.length; i++) {
    const req = requirements[i]!
    let list = reqsBySection.get(req.sectionId)
    if (!list) { list = []; reqsBySection.set(req.sectionId, list) }
    list.push(req)
  }
  const issues: SectionDeliveryIssue[] = []

  for (const section of schedule.sections) {
    const sectionReqs = reqsBySection.get(section.id)
    if (!sectionReqs?.length) continue
    let teacherId: string | undefined
    let teacherMismatch = false
    let windowMismatch = false
    let assignedCount = 0
    const wc = windowConstraints.get(section.courseId)
    for (let i = 0; i < sectionReqs.length; i++) {
      const assignment = assignments.get(sectionReqs[i]!.id)
      if (!assignment) continue
      assignedCount++
      if (teacherId === undefined) teacherId = assignment.teacherId
      else if (teacherId !== assignment.teacherId) teacherMismatch = true
      if (wc) {
        if (wc.allowedDays && !wc.allowedDays.includes(assignment.interval.day)) windowMismatch = true
        if (wc.minStartMinute !== undefined && assignment.interval.startMinute < wc.minStartMinute) windowMismatch = true
        if (wc.maxEndMinute !== undefined && assignment.interval.endMinute > wc.maxEndMinute) windowMismatch = true
      }
    }
    if (assignedCount === 0) continue
    if (teacherMismatch) {
      issues.push({ sectionId: section.id, message: 'Todas las sesiones de la sección deben tener un único docente responsable' })
      continue
    }
    if (windowMismatch) {
      issues.push({ sectionId: section.id, message: 'La sesión queda fuera de la franja horaria restringida para el curso' })
      continue
    }
    if (modes.get(section.courseId) !== 'continuous') continue

    const ordered = sectionReqs.length > 1 ? sectionReqs.slice().sort((a, b) => a.order - b.order) : sectionReqs
    let prefixBroken = false
    let contiguousBroken = false
    let prevDay = -1
    let prevEnd = -1
    for (let i = 0; i < ordered.length; i++) {
      const assignment = assignments.get(ordered[i]!.id)
      if (i < assignedCount) {
        if (!assignment) { prefixBroken = true; break }
        if (i === 0) {
          prevDay = assignment.interval.day
          prevEnd = assignment.interval.endMinute
        } else {
          if (assignment.interval.day !== prevDay || assignment.interval.startMinute !== prevEnd) contiguousBroken = true
          prevEnd = assignment.interval.endMinute
        }
      }
    }
    if (prefixBroken) {
      issues.push({ sectionId: section.id, message: 'Un bloque continuo parcial debe conservar el prefijo del orden declarado de componentes' })
    } else if (contiguousBroken) {
      issues.push({ sectionId: section.id, message: 'Los componentes de la sección deben ser contiguos, en su orden declarado y el mismo día' })
    }
  }
  return issues
}
