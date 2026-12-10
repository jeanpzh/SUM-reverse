import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  adjacentPendingTeacherId, buildReviewChecklist, countRespondedTeachers, filterReviewTeachers,
  formatWeeklyHours, reviewSubmitLabel, teacherLoadSummary,
} from './reviewPlanning.ts'

type Status = 'pending' | 'conformity' | 'changes-requested' | 'outdated'
const t = (teacherId: string, teacherName: string, status: Status) => ({ teacherId, teacherName, status })
const list = [t('a', 'Ángela Ríos', 'conformity'), t('b', 'Luis Pérez', 'pending'), t('c', 'Marta Soto', 'changes-requested'), t('d', 'Pedro Luna', 'pending'), t('e', 'Rosa Gil', 'outdated')]

describe('reviewPlanning', () => {
  it('counts responded teachers (conformity or changes requested only)', () => {
    assert.equal(countRespondedTeachers(list), 2)
    assert.equal(countRespondedTeachers([]), 0)
  })

  it('finds next and previous pending teacher, cycling and skipping the current one', () => {
    assert.equal(adjacentPendingTeacherId(list, 'a', 1), 'b')
    assert.equal(adjacentPendingTeacherId(list, 'b', 1), 'd')
    assert.equal(adjacentPendingTeacherId(list, 'd', 1), 'b')
    assert.equal(adjacentPendingTeacherId(list, 'b', -1), 'd')
    assert.equal(adjacentPendingTeacherId(list, 'd', -1), 'b')
    assert.equal(adjacentPendingTeacherId(list, 'unknown', 1), 'b')
  })

  it('returns null when nothing else is pending or the list is empty', () => {
    assert.equal(adjacentPendingTeacherId([t('a', 'A', 'pending')], 'a'), null)
    assert.equal(adjacentPendingTeacherId([t('a', 'A', 'conformity')], 'a'), null)
    assert.equal(adjacentPendingTeacherId([], undefined), null)
  })

  it('filters by status and accent/case-insensitive name', () => {
    assert.deepEqual(filterReviewTeachers(list, 'all', 'angela').map((x) => x.teacherId), ['a'])
    assert.deepEqual(filterReviewTeachers(list, 'pending', '').map((x) => x.teacherId), ['b', 'd'])
    assert.deepEqual(filterReviewTeachers(list, 'pending', ' LU ').map((x) => x.teacherId), ['b', 'd'])
    assert.deepEqual(filterReviewTeachers(list, 'conformity', 'luis'), [])
    assert.equal(filterReviewTeachers(list, 'all', '').length, 5)
  })

  it('labels the submit button by round', () => {
    assert.equal(reviewSubmitLabel(undefined), 'Enviar a revisión')
    assert.equal(reviewSubmitLabel({ round: 1 }), 'Reenviar (nueva ronda)')
  })

  it('summarizes load and availability', () => {
    assert.equal(formatWeeklyHours(360), '6 h/sem')
    assert.equal(formatWeeklyHours(90), '1.5 h/sem')
    assert.equal(teacherLoadSummary({ assignedMinutes: 360, maxWeeklyMinutes: 720, availability: null, hasResource: true }),
      'Carga asignada 6 h/sem de 12 h/sem · Disponibilidad: Sin configurar')
    assert.equal(teacherLoadSummary({ assignedMinutes: 120, hasResource: false }), 'Carga asignada 2 h/sem')
    assert.equal(teacherLoadSummary({ assignedMinutes: null, hasResource: false }), 'Carga asignada no disponible')
  })

  it('builds the checklist with the partial-schedule count and the first incomplete step as next', () => {
    const partial = buildReviewChecklist({ hasSchedule: false, hasProposal: true, saved: true, hasDraftId: true, completeSections: 105, totalSections: 121 })
    assert.match(partial[0].detail ?? '', /105 de 121 secciones completas/)
    assert.equal(partial[0].action?.label, 'Ir a pendientes')
    assert.deepEqual(partial.map((s) => s.next), [true, false, false])
    const unsaved = buildReviewChecklist({ hasSchedule: true, hasProposal: true, saved: false, hasDraftId: true, completeSections: 121, totalSections: 121 })
    assert.deepEqual(unsaved.map((s) => s.next), [false, true, false])
    assert.match(unsaved[1].detail ?? '', /Guardar borrador/)
    const ready = buildReviewChecklist({ hasSchedule: true, hasProposal: true, saved: true, hasDraftId: true, completeSections: 121, totalSections: 121 })
    assert.deepEqual(ready.map((s) => s.next), [false, false, true])
    assert.equal(ready[0].detail, null)
    const none = buildReviewChecklist({ hasSchedule: false, hasProposal: false, saved: false, hasDraftId: false, completeSections: 0, totalSections: 0 })
    assert.equal(none[0].action?.label, 'Ir a Horario')
  })
})
