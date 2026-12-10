import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ACADEMIC_REVISION,
  mergeCourseWindowConstraint,
  subtractAcademicIntervals,
  validateAcademicAdvisorPatch,
  validateAcademicAssistantRequest,
  validateAcademicAssistantResponse,
  validateAcademicRequest,
  validateAcademicWorkspace,
} from './programacion-academica-api.mjs'

const request = { question: '¿Qué falta?', normativeScope: { facultyId: 'FISI', academicPeriod: '2027-I', asOf: '2026-12-04', teacherType: 'unknown' } }
const context = { focusedEntities: [{ kind: 'teacher', id: 'T-01' }], lastOptionIds: ['opt-1'], activeConstraints: [{ kind: 'target_teacher_minutes', subject: 'T-01', value: 960 }, { kind: 'avoid_saturday', subject: null, value: null }] }
const response = { revision: 'PA-ASSISTANT-1', question: request.question, answer: 'Hay pendientes.', source: { mode: 'autonomous-deterministic', providerLabel: null }, trace: [{ tool: 'inspect_schedule', label: 'Diagnóstico' }], options: [], bottlenecks: [], citations: [], gaps: [], followUps: [] }
const v2 = { ...response, revision: 'PA-ASSISTANT-2', trace: [{ agent: 'diagnosis', tool: 'list_pending', label: 'Pendientes' }], context, clarification: { question: '¿Qué sección?', candidates: [{ kind: 'section', id: 'CS701-S1', label: 'Sección 1' }, { kind: 'section', id: 'CS701-S2', label: 'Sección 2' }] } }

test('keeps v1 unchanged and accepts v2 plus Python default context and nullable constraints', () => {
  validateAcademicAssistantRequest({ ...request, context })
  validateAcademicAssistantRequest({ ...request, context: {} })
  validateAcademicAssistantRequest({
    ...request,
    context: { focusedEntities: [{ kind: 'teacher', id: '😀'.repeat(120) }] },
  })
  validateAcademicAssistantResponse(response, request)
  validateAcademicAssistantResponse(v2, { ...request, context })
  assert.throws(() => validateAcademicAssistantResponse({ ...response, context }))
  assert.throws(() => validateAcademicAssistantResponse({ ...response, trace: v2.trace }))
})

test('accepts each action as input and in a follow-up alongside legacy strings', () => {
  for (const action of [
    { kind: 'simulate' },
    { kind: 'simulate', constraints: ['avoid_saturday', 'avoid_load_increase'] },
    { kind: 'diagnose_and_simulate' },
    { kind: 'load_cap', teacherType: 'unknown' },
    { kind: 'authorization_rule' },
    { kind: 'audit' },
    { kind: 'read_review' },
    { kind: 'resolve_review' },
    { kind: 'find_eligible_teachers', courseId: 'CS701' },
    { kind: 'simulate_teacher_load', teacherId: 'T-01', deltaMinutes: 120 },
    { kind: 'simulate_teacher_load', teacherId: 'T-01', targetMinutes: 480 },
  ]) {
    const actionRequest = { ...request, action }
    validateAcademicAssistantRequest(actionRequest)
    validateAcademicAssistantResponse({
      ...v2, followUps: ['Pregunta de seguimiento', { label: 'Acción sugerida', action }],
    }, actionRequest)
  }
  validateAcademicAssistantResponse({ ...v2, followUps: ['Pregunta de seguimiento'] }, request)
})

test('rejects invalid action variants in requests and follow-ups', () => {
  for (const action of [
    null,
    { kind: 'drop_tables' },
    { kind: 'audit', extra: 1 },
    { kind: 'read_review', extra: 1 },
    { kind: 'resolve_review', extra: 1 },
    { kind: 'find_eligible_teachers' },
    { kind: 'find_eligible_teachers', courseId: '' },
    { kind: 'find_eligible_teachers', courseId: 'x'.repeat(65) },
    { kind: 'find_eligible_teachers', courseId: 'CS701', extra: 1 },
    { kind: 'load_cap', teacherType: 'otro' },
    { kind: 'simulate', constraints: ['split_course'] },
    { kind: 'simulate', constraints: null },
    { kind: 'simulate_teacher_load', teacherId: 'T-01' },
    { kind: 'simulate_teacher_load', teacherId: 'T-01', targetMinutes: 480, deltaMinutes: 120 },
    { kind: 'simulate_teacher_load', teacherId: 'T-01', targetMinutes: null, deltaMinutes: 120 },
    { kind: 'simulate_teacher_load', teacherId: 'T-01', deltaMinutes: '120' },
  ]) {
    assert.throws(() => validateAcademicAssistantRequest({ ...request, action }))
    assert.throws(() => validateAcademicAssistantResponse({ ...v2, followUps: [{ label: 'Acción sugerida', action }] }))
  }
  assert.throws(() => validateAcademicAssistantResponse({ ...v2, followUps: [{ label: 'Acción sugerida' }] }))
})

test('rejects invalid v2 trace actors, tools and bounds', () => {
  for (const trace of [
    [{ ...v2.trace[0], agent: 'admin' }], [{ ...v2.trace[0], tool: 'move-block' }],
    [{ ...v2.trace[0], tool: 'x'.repeat(49) }], [{ ...v2.trace[0], label: 'x'.repeat(201) }],
    [{ ...v2.trace[0], summary: 'x'.repeat(301) }], Array(17).fill(v2.trace[0]),
  ]) assert.throws(() => validateAcademicAssistantResponse({ ...v2, trace }))
  validateAcademicAssistantResponse({ ...v2, trace: Array(16).fill(v2.trace[0]) })
})

test('rejects malformed clarification and context in both directions', () => {
  for (const clarification of [null, { question: '¿Quién?', candidates: [] }, { ...v2.clarification, candidates: [v2.clarification.candidates[0]] }, { ...v2.clarification, candidates: Array(7).fill(v2.clarification.candidates[0]) }, { ...v2.clarification, question: 'x'.repeat(301) }, { ...v2.clarification, candidates: [{ kind: 'user', id: '1', label: 'Uno' }, v2.clarification.candidates[1]] }]) assert.throws(() => validateAcademicAssistantResponse({ ...v2, clarification }))
  for (const invalidContext of [null, { extra: [] }, { focusedEntities: Array(9).fill(context.focusedEntities[0]) }, { focusedEntities: [{ kind: 'teacher', id: '' }] }, { focusedEntities: [{ kind: 'teacher', id: 'x'.repeat(121) }] }, { lastOptionIds: [1] }, { lastOptionIds: Array(5).fill('x') }, { activeConstraints: Array(9).fill({ kind: 'avoid_split' }) }, { activeConstraints: [{ kind: 'move' }] }, { activeConstraints: [{ kind: 'target_teacher_minutes', value: 3601 }] }, { activeConstraints: [{ kind: 'target_teacher_minutes', value: 0.5 }] }, { activeConstraints: [{ kind: 'target_teacher_minutes', value: -1 }] }, { activeConstraints: [{ kind: 'avoid_split', subject: 'x'.repeat(121) }] }]) {
    assert.throws(() => validateAcademicAssistantRequest({ ...request, context: invalidContext }))
    assert.throws(() => validateAcademicAssistantResponse({ ...v2, context: invalidContext }))
  }
})

test('checks question and proposal edit version for v2', () => {
  const boundRequest = { ...request, proposalId: 'prop-synth-1', expectedEditVersion: 2 }
  assert.throws(() => validateAcademicAssistantResponse({ ...v2, proposalId: 'prop-synth-1', editVersion: 1 }, boundRequest))
  validateAcademicAssistantResponse({ ...v2, proposalId: 'prop-synth-1', editVersion: 2 }, boundRequest)
})

test('subtracts teacher availability intervals and merges course window constraints cleanly', () => {
  const remaining = subtractAcademicIntervals(
    [{ day: 1, startMinute: 480, endMinute: 1320 }, { day: 2, startMinute: 480, endMinute: 1320 }],
    [{ day: 1, startMinute: 600, endMinute: 780 }, { day: 2, startMinute: 480, endMinute: 780 }],
  )
  assert.deepEqual(remaining, [
    { day: 1, startMinute: 480, endMinute: 600 },
    { day: 1, startMinute: 780, endMinute: 1320 },
    { day: 2, startMinute: 780, endMinute: 1320 },
  ])
  assert.deepEqual(
    subtractAcademicIntervals([{ day: 1, startMinute: 480, endMinute: 720 }], [{ day: 1, startMinute: 420, endMinute: 900 }]),
    [],
  )
  assert.deepEqual(
    mergeCourseWindowConstraint({ minStartMinute: 480, maxEndMinute: 780 }, { allowedDays: [3, 1] }),
    { allowedDays: [1, 3], minStartMinute: 480, maxEndMinute: 780 },
  )
  assert.deepEqual(
    mergeCourseWindowConstraint({ minStartMinute: 480, maxEndMinute: 780 }, { minStartMinute: 840 }),
    { minStartMinute: 840 },
  )
})

test('validates restriction and preservation patches, request fields, and preservation impact counters', () => {
  validateAcademicAdvisorPatch({
    kind: 'restrict_teacher_availability',
    teacherId: 'T-01',
    blockedIntervals: [{ day: 2, startMinute: 480, endMinute: 780 }],
  })
  validateAcademicAdvisorPatch({
    kind: 'restrict_course_window',
    courseIds: ['20W0301'],
    allowedDays: [1, 3, 5],
    minStartMinute: 480,
    maxEndMinute: 780,
  })
  validateAcademicAdvisorPatch({ kind: 'preserve_existing_assignments' })
  validateAcademicAdvisorPatch({ kind: 'preserve_existing_assignments', preserveManualOnly: true })

  for (const bad of [
    { kind: 'restrict_teacher_availability', teacherId: 'T-01', blockedIntervals: [] },
    { kind: 'restrict_course_window', courseIds: ['20W0301'] },
    { kind: 'restrict_course_window', courseIds: ['20W0301'], minStartMinute: 780, maxEndMinute: 480 },
    { kind: 'restrict_course_window', courseIds: ['20W0301'], allowedDays: [1, 1] },
    { kind: 'preserve_existing_assignments', preserveManualOnly: 'yes' },
  ]) {
    assert.throws(() => validateAcademicAdvisorPatch(bad))
  }

  const reqWithConstraints = {
    revision: ACADEMIC_REVISION,
    demands: [{
      courseId: '20W0301',
      estimatedDemand: 40,
      targetCapacity: 40,
      windowConstraint: { allowedDays: [1, 2, 3, 4, 5], minStartMinute: 480, maxEndMinute: 780 },
    }],
    preserveExistingAssignments: true,
    existingAssignments: [{
      sessionId: 'S-1',
      sectionId: 'SEC-1',
      teacherId: 'T-01',
      roomId: 'R-01',
      day: 1,
      startMinute: 480,
      endMinute: 600,
    }],
  }
  validateAcademicRequest(reqWithConstraints)

  assert.throws(() => validateAcademicWorkspace({
    schoolId: 'SISTEMAS',
    academicPeriod: '2027-I',
    request: { ...reqWithConstraints, resources: { teachers: [], rooms: [] } },
    demandSourceId: 'existing-regular-v1',
    demandBaseRequest: null,
  }))

  const withOption = {
    ...v2,
    context: {
      activeConstraints: [
        { kind: 'block_teacher_time', subject: 'T-01', value: null },
        { kind: 'restrict_course_window', subject: '20W0301', value: null },
        { kind: 'preserve_existing', subject: null, value: null },
      ],
    },
    options: [{
      id: 'opt-preserve',
      label: 'Bloquear martes mañana y preservar horario',
      summary: 'Mueve 1 sección y preserva 9.',
      recommendationIds: [],
      patches: [
        { kind: 'restrict_teacher_availability', teacherId: 'T-01', blockedIntervals: [{ day: 2, startMinute: 480, endMinute: 780 }] },
        { kind: 'preserve_existing_assignments' },
      ],
      impact: {
        currentScheduledSessions: 20,
        projectedScheduledSessions: 20,
        requiredSessions: 20,
        currentCompleteSections: 10,
        projectedCompleteSections: 10,
        totalSections: 10,
        recommendationIds: [],
        solverStatus: 'complete',
        preservedSections: 9,
        movedSections: 1,
      },
      details: ['Bloquea martes 08:00–13:00', 'Preserva secciones válidas'],
    }],
  }
  validateAcademicAssistantResponse(withOption, request)
  assert.throws(() => validateAcademicAssistantResponse({
    ...withOption,
    options: [{
      ...withOption.options[0],
      impact: { ...withOption.options[0].impact, preservedSections: 8, movedSections: 4 },
    }],
  }, request))

  const reviewRequest = {
    ...request,
    reviewContext: {
      round: 1,
      observations: [{ teacherId: 'T-01', observation: 'No puedo los martes en la mañana.' }],
      conformingTeacherIds: ['T-02', 'T-03'],
    },
  }
  validateAcademicAssistantRequest(reviewRequest)
  assert.throws(() => validateAcademicAssistantRequest({
    ...request,
    reviewContext: { round: 0, observations: [], conformingTeacherIds: [] },
  }))
  assert.throws(() => validateAcademicAssistantRequest({
    ...request,
    reviewContext: { round: 1, observations: [{ teacherId: 'T-01', observation: '   ' }], conformingTeacherIds: [] },
  }))
  validateAcademicAssistantResponse({
    ...withOption,
    options: [{
      ...withOption.options[0],
      impact: { ...withOption.options[0].impact, preservedConformities: 2, totalConformities: 2 },
    }],
  }, reviewRequest)
  assert.throws(() => validateAcademicAssistantResponse({
    ...withOption,
    options: [{
      ...withOption.options[0],
      impact: { ...withOption.options[0].impact, preservedConformities: 3, totalConformities: 2 },
    }],
  }, reviewRequest))
})

test('validates PA-ASSISTANT-2 normative audit payload and enforces grounded citations and status invariants', () => {
  const citation = {
    id: 'art-7',
    documentId: 'rr-001380-2026-anexo',
    title: 'Reglamento general para la actividad académica docente UNMSM',
    article: 'Artículo 7',
    page: 2,
    url: 'https://medicina.unmsm.edu.pe/wp-content/uploads/2026/03/RESOLUCION-RECTORAL-001380-2026-R-ANEXO.pdf',
    excerpt: 'Artículo 7. Para el docente ordinario (TC, DE), la actividad lectiva tiene un máximo de 12 horas semanales.',
    sourceClass: 'normative',
    scope: 'UNMSM',
    reviewedAt: '2026-11-08',
    effectiveFrom: null,
    effectiveTo: null,
  }
  const validAudit = {
    overallStatus: 'requires-authorization',
    readyForApproval: true,
    checkedTeachers: 4,
    checkedSections: 6,
    checkedAssignments: 12,
    blockingCount: 0,
    authorizationCount: 1,
    compliantCount: 1,
    checks: [
      {
        id: 'coverage',
        category: 'coverage',
        status: 'compliant',
        title: 'Cobertura completa',
        detail: '6/6 secciones completas.',
        affectedCount: 0,
        items: [],
        citationIds: [],
      },
      {
        id: 'teacher_load',
        category: 'teacher_load',
        status: 'requires-authorization',
        title: '1 docente supera 12 h/sem',
        detail: 'Requiere solicitud al departamento y declaración jurada (Art. 7).',
        affectedCount: 1,
        items: ['Docente Sintético: 14 h/sem'],
        citationIds: ['art-7'],
      },
    ],
    disclaimer: 'Auditoría documental local sobre corpus parcial; no constituye autorización institucional.',
  }
  validateAcademicAssistantResponse({ ...v2, citations: [citation], audit: validAudit }, request)

  assert.throws(() => validateAcademicAssistantResponse({ ...v2, citations: [], audit: validAudit }, request))
  assert.throws(() => validateAcademicAssistantResponse({ ...response, citations: [citation], audit: validAudit }, request))
  assert.throws(() => validateAcademicAssistantResponse({
    ...v2,
    citations: [citation],
    audit: { ...validAudit, overallStatus: 'compliant' },
  }, request))
  assert.throws(() => validateAcademicAssistantResponse({
    ...v2,
    citations: [citation],
    audit: {
      ...validAudit,
      overallStatus: 'blocking',
      readyForApproval: true,
      blockingCount: 1,
      authorizationCount: 0,
      checks: [
        validAudit.checks[0],
        { ...validAudit.checks[1], status: 'blocking' },
      ],
    },
  }, request))
})

test('validates course enablement patches', () => {
  validateAcademicAdvisorPatch({ kind: 'enable_teacher_course', teacherId: 'SYN-T1', courseIds: ['SYN1'] })
  for (const invalid of [
    { kind: 'enable_teacher_course', teacherId: 'SYN-T1', courseIds: [] },
    { kind: 'enable_teacher_course', teacherId: 'SYN-T1', courseIds: ['SYN1', 'SYN1'] },
    { kind: 'enable_teacher_course', teacherId: ' ', courseIds: ['SYN1'] },
    { kind: 'enable_teacher_course', courseIds: ['SYN1'] },
    { kind: 'enable_teacher_course', teacherId: 'SYN-T1', courseIds: ['SYN1'], extra: true },
  ]) assert.throws(() => validateAcademicAdvisorPatch(invalid), TypeError)
})
