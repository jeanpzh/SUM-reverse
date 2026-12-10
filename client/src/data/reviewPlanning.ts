import type { AcademicInterval, AcademicTeacherReview } from '../../../shared/programacion-academica-api.mjs'
import { formatAvailabilitySummary, formatWeeklyHours } from './academicResources.ts'

export { formatWeeklyHours }

/** One-line teacher context for the review detail: assigned load vs. weekly cap, plus availability. */
export function teacherLoadSummary(input: {
  assignedMinutes: number | null
  maxWeeklyMinutes?: number | null
  availability?: AcademicInterval[] | null
  hasResource: boolean
}) {
  const assigned = input.assignedMinutes === null ? 'Carga asignada no disponible' : `Carga asignada ${formatWeeklyHours(input.assignedMinutes)}`
  const cap = input.hasResource && typeof input.maxWeeklyMinutes === 'number' ? ` de ${formatWeeklyHours(input.maxWeeklyMinutes)}` : ''
  const availability = input.hasResource ? ` · Disponibilidad: ${formatAvailabilitySummary(input.availability)}` : ''
  return `${assigned}${cap}${availability}`
}

export function reviewSubmitLabel(review: Pick<AcademicTeacherReview, 'round'> | null | undefined) {
  return review && review.round >= 1 ? 'Reenviar (nueva ronda)' : 'Enviar a revisión'
}

export type ReviewChecklistStep = {
  id: 'schedule' | 'saved' | 'submit'
  label: string
  ready: boolean
  /** Plain explanation of what is missing; null when the step is done. */
  detail: string | null
  action: { label: string; target: 'horario' } | null
  /** True for the first incomplete step. */
  next: boolean
}

export type ReviewChecklistInput = {
  hasSchedule: boolean
  hasProposal: boolean
  completeSections: number
  totalSections: number
  saved: boolean
  hasDraftId: boolean
}

export function buildReviewChecklist(input: ReviewChecklistInput): ReviewChecklistStep[] {
  const scheduleDetail = input.hasSchedule ? null
    : !input.hasProposal ? 'Aún no hay un horario. Genéralo en Horario.'
    : input.totalSections > 0 && input.completeSections < input.totalSections
      ? `El horario está incompleto: ${input.completeSections} de ${input.totalSections} secciones completas. La revisión docente exige un horario completo.`
    : 'El horario no está completo. Revisa los pendientes en Horario.'
  const savedDetail = input.saved ? null
    : input.hasDraftId ? 'Hay cambios sin guardar. Usa «Guardar borrador» antes de enviar.'
    : 'Aún no hay un borrador guardado. Usa «Guardar borrador» antes de enviar.'
  const steps: Omit<ReviewChecklistStep, 'next'>[] = [
    { id: 'schedule', label: '1. Horario completo generado', ready: input.hasSchedule, detail: scheduleDetail,
      action: input.hasSchedule ? null : { label: input.hasProposal ? 'Ir a pendientes' : 'Ir a Horario', target: 'horario' } },
    { id: 'saved', label: '2. Borrador guardado sin cambios pendientes', ready: input.saved, detail: savedDetail,
      action: input.saved ? null : { label: 'Ir a Horario', target: 'horario' } },
    { id: 'submit', label: '3. Enviar propuesta a revisión docente', ready: false,
      detail: input.hasSchedule && input.saved ? 'Todo listo: pulsa «Enviar a revisión».' : 'Se habilita al completar los pasos anteriores.', action: null },
  ]
  const firstIncomplete = steps.findIndex((step) => !step.ready)
  return steps.map((step, index) => ({ ...step, next: index === firstIncomplete }))
}

type ReviewTeacher = AcademicTeacherReview['teachers'][number]

function normalizeSearch(value: string) {
  return value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLocaleLowerCase('es').trim()
}

/** Status filter plus accent- and case-insensitive name search; keeps the original order. */
export function filterReviewTeachers<T extends Pick<ReviewTeacher, 'teacherName' | 'status'>>(
  teachers: readonly T[], status: 'all' | ReviewTeacher['status'], query: string,
): T[] {
  const needle = normalizeSearch(query)
  return teachers.filter((teacher) => (status === 'all' || teacher.status === status)
    && (!needle || normalizeSearch(teacher.teacherName).includes(needle)))
}

/** Teachers that already have a recorded answer in the current round. */
export function countRespondedTeachers(teachers: readonly Pick<ReviewTeacher, 'status'>[]) {
  return teachers.filter((teacher) => teacher.status === 'conformity' || teacher.status === 'changes-requested').length
}

/**
 * Next (or previous) teacher still pending, cycling through the list and skipping the current one.
 * Returns null when no other teacher is pending.
 */
export function adjacentPendingTeacherId(
  teachers: readonly Pick<ReviewTeacher, 'teacherId' | 'status'>[], currentId: string | undefined, direction: 1 | -1 = 1,
): string | null {
  if (!teachers.length) return null
  const start = teachers.findIndex((teacher) => teacher.teacherId === currentId)
  for (let step = 1; step <= teachers.length; step += 1) {
    const index = (((start === -1 ? (direction === 1 ? -1 : 0) : start) + direction * step) % teachers.length + teachers.length) % teachers.length
    const candidate = teachers[index]
    if (candidate.teacherId !== currentId && candidate.status === 'pending') return candidate.teacherId
  }
  return null
}
