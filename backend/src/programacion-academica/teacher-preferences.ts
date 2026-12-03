import type { GeneratorInput, RequiredSession } from './generator.types.js'
import type { AcademicSchedule, TimeInterval } from './schedule.types.js'
import { calendarCovers, indexAvailability } from './schedule-validator.js'

export type TeacherPreferenceReport = {
  policy: NonNullable<GeneratorInput['allocationPolicy']>
  evaluatedSections: number
  withinPreferenceSections: number
  outsidePreferenceSections: number
  withoutPreferenceSections: number
  optimality: 'not-proven'
}

/** Counts only sections whose every required session has a scheduled assignment. */
export function assessTeacherPreferences(
  input: GeneratorInput,
  schedule: Pick<AcademicSchedule, 'sections' | 'teachers' | 'assignments'>,
  requirements: RequiredSession[],
): TeacherPreferenceReport {
  const teachers = new Map(schedule.teachers.map((teacher) => [teacher.id, teacher]))
  const prefCalendars = new Map(
    schedule.teachers.filter((t) => t.preferences?.length).map((t) => [t.id, indexAvailability(t.preferences!)]),
  )
  const assigned = new Map(schedule.assignments.map((assignment) => [assignment.id, assignment]))
  const reqsBySection = new Map<string, RequiredSession[]>()
  for (const item of requirements) {
    let list = reqsBySection.get(item.sectionId)
    if (!list) { list = []; reqsBySection.set(item.sectionId, list) }
    list.push(item)
  }
  let evaluatedSections = 0
  let withinPreferenceSections = 0
  let outsidePreferenceSections = 0
  let withoutPreferenceSections = 0

  for (const section of schedule.sections) {
    const sectionRequirements = reqsBySection.get(section.id)
    if (!sectionRequirements?.length || sectionRequirements.some((item) => !assigned.has(item.id))) continue
    evaluatedSections++
    const sessions = sectionRequirements.map((item) => assigned.get(item.id)!)
    const teacher = teachers.get(sessions[0]!.teacherId)
    const calendar = teacher ? prefCalendars.get(teacher.id) : undefined
    if (!calendar) {
      withoutPreferenceSections++
      continue
    }
    if (sessions.every((session) => calendarCovers(calendar, session.interval.day, session.interval.startMinute, session.interval.endMinute))) {
      withinPreferenceSections++
    } else {
      outsidePreferenceSections++
    }
  }

  return {
    policy: input.allocationPolicy ?? 'preferences',
    evaluatedSections,
    withinPreferenceSections,
    outsidePreferenceSections,
    withoutPreferenceSections,
    optimality: 'not-proven',
  }
}

/** Candidate rank for a proposed block; preferences remain soft and never remove candidates. */
export function preferenceRank(preferences: TimeInterval[] | undefined, intervals: TimeInterval[]): 0 | 1 | 2 {
  if (!preferences?.length) return 1
  const calendar = indexAvailability(preferences)
  return intervals.every((interval) => calendarCovers(calendar, interval.day, interval.startMinute, interval.endMinute)) ? 0 : 2
}
