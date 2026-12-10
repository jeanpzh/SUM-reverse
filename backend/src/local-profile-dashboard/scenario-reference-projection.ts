import type { ActorProfile } from '../matricula-regular/profile.types.js'
import type { RunSnapshot } from '../matricula-regular/store.types.js'
import type { ProgramacionEnvelope, ProgramacionRow } from '../programacion/programacion.types.js'
import { projectStudent } from './profile-projection.js'

const time = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
const days = ['', 'LUNES', 'MARTES', 'MIERCOLES', 'JUEVES', 'VIERNES', 'SABADO', 'DOMINGO']

const fullName = (row: Pick<ProgramacionRow, 'nomDocente' | 'apePatDocente' | 'apeMatDocente'>) =>
  [row.nomDocente, row.apePatDocente, row.apeMatDocente].filter(Boolean).join(' ').trim()

function splitTeacher(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length >= 3) return { nomDocente: parts.slice(0, -2).join(' '), apePatDocente: parts.at(-2)!, apeMatDocente: parts.at(-1)! }
  return { nomDocente: parts[0] ?? '', apePatDocente: parts[1] ?? '', apeMatDocente: '' }
}

/**
 * An activated offer comes from a published schedule, whose sections do not match the reference
 * rows one to one. Rows are rebuilt from the published sections; the reference row of the same
 * course only supplies the wire format (cycle, credits, hour types).
 */
function projectPublishedProgramming(actor: ActorProfile, snapshot: RunSnapshot): ProgramacionRow[] {
  const source = actor.scenarioData!
  const codeByCourse = source.courseCodes
  const teacherCodes = new Map(source.programming.map((row) => [fullName(row), row.codDocente]))
  const rows: ProgramacionRow[] = []
  for (const course of snapshot.offer) {
    if (course.planId !== actor.scope.planId) continue
    const code = codeByCourse[course.courseId]
    const templates = source.programming.filter((row) => row.codAsignatura === code)
    if (!code || templates.length === 0) throw new TypeError('Curso publicado sin programación de referencia')
    for (const section of course.sections) {
      const seccion = Number(section.label)
      if (!Number.isSafeInteger(seccion) || seccion < 1) throw new TypeError('Sección publicada sin número')
      const template = templates.find((row) => row.codSeccion === seccion) ?? templates[0]!
      const teacherName = section.teacher?.trim() ?? ''
      const teacher = teacherName ? splitTeacher(teacherName) : { nomDocente: '', apePatDocente: '', apeMatDocente: '' }
      const codDocente = teacherCodes.get(teacherName) ?? '--'
      const rooms = (section.room ?? '').split(' / ').filter(Boolean)
      const horarios = (section.schedule ?? []).map((meeting, index) => ({
        ...structuredClone(template.horarios[index % template.horarios.length]!),
        codSeccion: seccion, codDocente, horario: index + 1,
        dia: days[meeting.day]!, horaInicio: time(meeting.startMinute), horaFin: time(meeting.endMinute),
        codAula: rooms[index % Math.max(1, rooms.length)] ?? '--',
      }))
      rows.push({ ...structuredClone(template), desAsignatura: course.name ?? template.desAsignatura, ciclo: course.cycle ?? template.ciclo,
        creditos: course.credits ?? template.creditos, codSeccion: seccion, codDocente, ...teacher,
        topeAlumnos: section.capacity, matriculados: section.occupied, horarios })
    }
  }
  return rows.sort((left, right) => left.ciclo - right.ciclo || left.codAsignatura.localeCompare(right.codAsignatura) || left.codSeccion - right.codSeccion)
}

export function projectScenarioProgramming(actor: ActorProfile, snapshot: RunSnapshot): ProgramacionEnvelope {
  if (!actor.scenarioData) throw new TypeError('Falta programación del escenario')
  const source = actor.scenarioData
  if (source.sectionOrigins?.length) {
    const rows = projectPublishedProgramming(actor, snapshot)
    for (const row of rows) for (const meeting of row.horarios) meeting.codEscuela = actor.scope.schoolId === 'SISTEMAS' ? 1 : 2
    return { message: null, codError: null, data: { alumno: projectStudent(actor), programacion: rows } }
  }
  const rows = structuredClone(source.programming)
  for (const row of rows) {
    const course = snapshot.offer.find((item) => item.planId === actor.scope.planId && source.courseCodes[item.courseId] === row.codAsignatura)
    const section = course?.sections.find((item) => item.label === String(row.codSeccion))
    if (!section) throw new TypeError('Sección de programación sin oferta equivalente')
    row.matriculados = section.occupied
    row.topeAlumnos = section.capacity
    // Preserve the reference's teacher, room, class types and schedule metadata.
    // Only the first section of scenario courses has deliberate schedule variations.
    const number = Number(course!.courseId.slice(-2))
    if (number >= 7 && number <= 14 && section === course!.sections[0]) {
      row.horarios = (section.schedule ?? []).map((meeting, index) => ({
        ...row.horarios[index % row.horarios.length]!,
        dia: days[meeting.day]!, horaInicio: time(meeting.startMinute), horaFin: time(meeting.endMinute),
      }))
    }
    for (const meeting of row.horarios) meeting.codEscuela = actor.scope.schoolId === 'SISTEMAS' ? 1 : 2
  }
  return { message: null, codError: null, data: { alumno: projectStudent(actor), programacion: rows } }
}
