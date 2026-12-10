import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ACADEMIC_API } from '../../../shared/programacion-academica-api.mjs'
import type { AcademicAdvisorResponse } from './academicScheduling.ts'
import { defaultAcademicAdvisorSelection, fetchAcademicProposalAdvice, hasCurrentAdvisorImpact } from './academicScheduling.ts'
import { createPlanningSession, buildPlanningWorkspace, initialPlanningSessionState, reducePlanningSession } from './planningSession.ts'

// Independently constructed synthetic advisor records. No services or private datasets.
const advice: AcademicAdvisorResponse = {
  proposalId: 'synthetic-proposal', editVersion: 2,
  source: { mode: 'deterministic-fallback', providerLabel: null, fallbackReason: 'not_configured' },
  summary: '**Análisis sintético**', bottlenecks: [],
  recommendations: [{ id: 'enable-afternoon', title: 'Habilitar tardes', rationale: 'Más franjas disponibles',
    impactSummary: 'Más alternativas', recommendedByDefault: true,
    patch: { kind: 'enable_planning_window', allowAfternoon: true } }],
  verifiedImpact: { currentScheduledSessions: 0, projectedScheduledSessions: 1, requiredSessions: 1,
    currentCompleteSections: 0, projectedCompleteSections: 1, totalSections: 1,
    recommendationIds: ['enable-afternoon'], solverStatus: 'complete' },
  reasoningSteps: [{ toolName: 'simulate_patches_cpsat', inputSummary: 'Un parche sintético', outputSummary: 'Una sección completa' }],
}

function fakeFetch(response: unknown, inspect?: (url: string, init?: RequestInit) => void): typeof fetch {
  return async (input, init) => {
    inspect?.(String(input), init)
    return new Response(JSON.stringify(response), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
}

test('advisor uses existing route and distinguishes omitted selection from empty selection', async () => {
  for (const selected of [undefined, [], ['enable-afternoon']]) {
    await fetchAcademicProposalAdvice(advice.proposalId, 2, fakeFetch(advice, (url, init) => {
      assert.equal(url, `${ACADEMIC_API}/propuestas/synthetic-proposal/consejero`)
      assert.equal(init?.method, 'POST')
      assert.equal(init?.credentials, 'omit')
      const body = JSON.parse(String(init?.body))
      assert.deepEqual(body, selected === undefined ? { expectedEditVersion: 2 }
        : { expectedEditVersion: 2, selectedRecommendationIds: selected })
    }), undefined, selected)
  }
})

test('advisor rejects stale versions, different proposals and malformed impact at the data boundary', async () => {
  for (const response of [{ ...advice, editVersion: 1 }, { ...advice, proposalId: 'other-synthetic' },
    { ...advice, verifiedImpact: { ...advice.verifiedImpact, projectedCompleteSections: -1 } }]) {
    await assert.rejects(fetchAcademicProposalAdvice(advice.proposalId, 2, fakeFetch(response)))
  }
})

test('verified preview requires exact selected IDs and current proposal version; legacy response has no preview', () => {
  assert.equal(hasCurrentAdvisorImpact(advice, advice.proposalId, 2, ['enable-afternoon']), true)
  for (const ids of [[], ['other'], ['enable-afternoon', 'other'], ['enable-afternoon', 'enable-afternoon']]) {
    assert.equal(hasCurrentAdvisorImpact(advice, advice.proposalId, 2, ids), false)
  }
  assert.equal(hasCurrentAdvisorImpact(advice, advice.proposalId, 3, ['enable-afternoon']), false)
  assert.equal(hasCurrentAdvisorImpact(advice, 'other', 2, ['enable-afternoon']), false)
  assert.equal(hasCurrentAdvisorImpact({ ...advice, verifiedImpact: undefined }, advice.proposalId, 2, ['enable-afternoon']), false)
  assert.equal(hasCurrentAdvisorImpact(null, advice.proposalId, 2, []), false)
})

test('advisor preview respects abort signal and does not turn transport failure into fallback success', async () => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(fetchAcademicProposalAdvice(advice.proposalId, 2, async (_input, init) => {
    assert.equal(init?.signal, controller.signal)
    throw new DOMException('Cancelled', 'AbortError')
  }, controller.signal), { name: 'AbortError' })
})

test('stale advisor application is rejected before mutating workspace or invoking generation', async () => {
  const session = createPlanningSession()
  const before = session.getState()
  await assert.rejects(session.commands.applyAdvisorPatchesAndRegenerate([advice.recommendations[0].patch],
    { proposalId: advice.proposalId, editVersion: 2 }), /propuesta cambió/)
  assert.equal(session.getState(), before)
  session.dispose()
})

test('preparation keeps cold selection empty and selects the current catalog without sending requests', () => {
  const catalog = { revision: 'PA-DEMO-1', courses: [1, 2, 3].map((n) => ({
    courseId: `SYN${n}`, name: `Curso sintético ${n}`, estimatedDemand: 20, targetCapacity: 20,
    weeklySessions: [{ id: `SYN${n}-T`, durationMinutes: 60 }],
  })), teachers: [], rooms: [], windows: [], startStepMinutes: 30, maxExplorations: 100 }
  const cold = reducePlanningSession(initialPlanningSessionState(), { type: 'catalog/succeeded', catalog })
  assert.deepEqual(cold.selectedCourses, [])
  const selected = reducePlanningSession(cold, { type: 'selectCourses', courseIds: catalog.courses.map((course) => course.courseId) })
  assert.deepEqual(selected.selectedCourses, ['SYN1', 'SYN2', 'SYN3'])
  assert.equal(selected.dirty, true)
  assert.equal(selected.proposal, null)
  assert.equal(selected.busy.generate, false)
})

test('current advisor patches update the local policy and regenerate once with synthetic resources', async () => {
  const catalog = { revision: 'PA-DEMO-1', courses: [], teachers: [], rooms: [], windows: [], startStepMinutes: 30, maxExplorations: 100 }
  const initial = reducePlanningSession(initialPlanningSessionState(), { type: 'catalog/succeeded', catalog })
  initial.proposal = {
    proposalId: advice.proposalId, editVersion: 2, createdAt: '2026-11-08T00:00:00.000Z', expiresAt: '2026-11-08T01:00:00.000Z',
    status: 'search-limit', sections: [], assignments: [], pending: [], diagnostics: [], coverageComplete: false,
    counts: { sections: 0, requiredSessions: 0, scheduledSessions: 0 },
    stats: { exploredCandidates: 0, candidateVisits: 0, backtracks: 0, limitReason: 'time' },
  }
  const nextProposal = { ...initial.proposal, proposalId: 'synthetic-regenerated' }
  let calls = 0
  const { defaultPlanningSessionClient } = await import('./planningSession.ts')
  const session = createPlanningSession({ ...defaultPlanningSessionClient, createProposal: async (request) => {
    calls++
    assert.equal(request.planningPolicy?.allowAfternoon, true)
    assert.deepEqual(request.resources, { teachers: [], rooms: [] })
    return nextProposal
  } }, initial)
  assert.equal(await session.commands.applyAdvisorPatchesAndRegenerate([advice.recommendations[0].patch],
    { proposalId: advice.proposalId, editVersion: 2 }), true)
  assert.equal(calls, 1)
  assert.equal(session.getState().policy?.allowAfternoon, true)
  assert.equal(session.getState().proposal, nextProposal)
  assert.equal(session.getState().advisorOutcome?.proposalId, nextProposal.proposalId)
  assert.equal(session.getState().advisorOutcome?.recommendationCount, 1)
  assert.equal(session.getState().dirty, true)
  const outcome = session.getState().advisorOutcome!
  session.commands.edit({ type: 'updateResources', value: { teachers: [], rooms: [] } })
  assert.equal(session.getState().advisorOutcome, null)
  assert.equal(reducePlanningSession(session.getState(), { type: 'advisor/applied', outcome }).advisorOutcome, null)
  session.dispose()
  const failed = createPlanningSession({ ...defaultPlanningSessionClient, createProposal: async () => { throw new Error('Synthetic regeneration failure') } }, initial)
  assert.equal(await failed.commands.applyAdvisorPatchesAndRegenerate([advice.recommendations[0].patch],
    { proposalId: advice.proposalId, editVersion: 2 }), false)
  assert.equal(failed.getState().advisorOutcome, null)
  assert.equal(failed.getState().proposal, null)
  assert.match(failed.getState().errors.proposal ?? '', /Synthetic regeneration failure/)
  failed.dispose()
})

test('non-policy advisor patches preserve an absent policy; explicit window patch creates one', () => {
  const before = { ...initialPlanningSessionState(), policy: null }
  const next = reducePlanningSession(before, { type: 'applyAdvisorPatches', patches: [
    { kind: 'change_delivery_mode', courseIds: ['SYN1'], deliveryMode: 'split' },
  ] })
  assert.equal(next.policy, null)
  assert.equal(next.deliveryModes.SYN1, 'split')
  const window = reducePlanningSession(before, { type: 'applyAdvisorPatches', patches: [
    { kind: 'enable_planning_window', allowSaturday: true },
  ] })
  assert.equal(window.policy?.allowSaturday, true)
  assert.equal(window.policy?.allowAfternoon, false)
})

test('teacher load increase is never selected by default even in a legacy response', () => {
  const legacy: AcademicAdvisorResponse = { ...advice, recommendations: [...advice.recommendations, {
    id: 'synthetic-load', title: 'Escenario sintético', rationale: 'Prueba', impactSummary: 'Prueba', recommendedByDefault: true,
    patch: { kind: 'increase_teacher_load', adjustments: [{ teacherId: 'SYN', previousMaxWeeklyMinutes: 60, nextMaxWeeklyMinutes: 120 }] },
  }] }
  assert.deepEqual(defaultAcademicAdvisorSelection(legacy), ['enable-afternoon'])
})

test('restrict_teacher_availability, restrict_course_window, and preserve_existing_assignments flow cleanly into regeneration without polluting saved workspace', async () => {
  const catalog = {
    revision: 'PA-DEMO-1',
    courses: [{
      courseId: 'SYN1',
      name: 'Algorítmica Sintética',
      estimatedDemand: 40,
      targetCapacity: 40,
      weeklySessions: [{ id: 'SYN1-T', durationMinutes: 120 }],
    }],
    teachers: [{
      id: 'T-1',
      name: 'Docente Sintético Uno',
      courseIds: ['SYN1'],
      maxWeeklyMinutes: 600,
      availability: [{ day: 1, startMinute: 480, endMinute: 1320 }, { day: 2, startMinute: 480, endMinute: 1320 }],
    }],
    rooms: [{
      id: 'R-1',
      name: 'Aula 101',
      capacity: 45,
      availability: [{ day: 1, startMinute: 480, endMinute: 1320 }, { day: 2, startMinute: 480, endMinute: 1320 }],
    }],
    windows: [{ day: 1, startMinute: 480, endMinute: 1320 }, { day: 2, startMinute: 480, endMinute: 1320 }],
    startStepMinutes: 60,
    maxExplorations: 100,
  }
  let state = reducePlanningSession(initialPlanningSessionState(), { type: 'catalog/succeeded', catalog })
  state = reducePlanningSession(state, { type: 'selectCourses', courseIds: ['SYN1'] })
  state = reducePlanningSession(state, {
    type: 'updateResources',
    value: { teachers: catalog.teachers, rooms: catalog.rooms },
  })
  state.proposal = {
    proposalId: 'prop-1',
    editVersion: 1,
    createdAt: '2026-12-06T00:00:00.000Z',
    expiresAt: '2026-12-06T01:00:00.000Z',
    status: 'complete',
    sections: [{ sectionId: 'SYN1-S1', courseId: 'SYN1', courseName: 'Algorítmica Sintética', capacity: 40, deliveryMode: 'continuous' }],
    assignments: [{
      sessionId: 'SYN1-S1-T',
      sectionId: 'SYN1-S1',
      courseId: 'SYN1',
      courseName: 'Algorítmica Sintética',
      teacherId: 'T-1',
      teacherName: 'Docente Sintético Uno',
      roomId: 'R-1',
      roomName: 'Aula 101',
      day: 1,
      startMinute: 480,
      endMinute: 600,
    }],
    pending: [],
    diagnostics: [],
    coverageComplete: true,
    counts: { sections: 1, requiredSessions: 1, scheduledSessions: 1 },
    stats: { exploredCandidates: 1, candidateVisits: 1, backtracks: 0, limitReason: null },
  }

  state.draft = {
    ...state.draft,
    review: {
      round: 1,
      submittedVersion: 1,
      submittedAt: '2026-12-06T00:00:00.000Z',
      teachers: [{
        teacherId: 'T-1',
        teacherName: 'Docente Sintético Uno',
        fingerprint: 'a'.repeat(64),
        status: 'conformity',
        observation: '',
        decisionVersion: 2,
        decidedAt: '2026-12-06T00:01:00.000Z',
      }],
      history: [{
        type: 'submitted',
        version: 1,
        round: 1,
        at: '2026-12-06T00:00:00.000Z',
        teacherId: null,
        decision: null,
        observation: '',
        fingerprint: null,
      }],
    },
  }
  const capturedRequests: import('./academicScheduling.ts').AcademicRequest[] = []
  const { defaultPlanningSessionClient } = await import('./planningSession.ts')
  const session = createPlanningSession({
    ...defaultPlanningSessionClient,
    createProposal: async (request) => {
      capturedRequests.push(request)
      return { ...state.proposal!, proposalId: 'prop-2', editVersion: 0 }
    },
  }, state)

  const applied = await session.commands.applyAdvisorPatchesAndRegenerate([
    { kind: 'restrict_teacher_availability', teacherId: 'T-1', blockedIntervals: [{ day: 1, startMinute: 480, endMinute: 780 }] },
    { kind: 'restrict_course_window', courseIds: ['SYN1'], allowedDays: [2], minStartMinute: 480, maxEndMinute: 780 },
    { kind: 'preserve_existing_assignments' },
  ], { proposalId: 'prop-1', editVersion: 1 })

  assert.equal(applied, true)
  const capturedRequest = capturedRequests[0]
  assert.ok(capturedRequest)
  assert.equal(capturedRequest.preserveExistingAssignments, true)
  assert.deepEqual(capturedRequest.priorityPreserveTeacherIds, ['T-1'])
  assert.equal(capturedRequest.existingAssignments?.length, 1)
  assert.equal(capturedRequest.existingAssignments?.[0]?.sessionId, 'SYN1-S1-T')
  assert.deepEqual(capturedRequest.demands[0]?.windowConstraint, { allowedDays: [2], minStartMinute: 480, maxEndMinute: 780 })
  assert.deepEqual(capturedRequest.resources?.teachers[0]?.availability, [
    { day: 1, startMinute: 780, endMinute: 1320 },
    { day: 2, startMinute: 480, endMinute: 1320 },
  ])

  const workspace = buildPlanningWorkspace(session.getState())
  assert.deepEqual(workspace.request.demands[0]?.windowConstraint, { allowedDays: [2], minStartMinute: 480, maxEndMinute: 780 })
  assert.equal('preserveExistingAssignments' in workspace.request, false)
  assert.equal('existingAssignments' in workspace.request, false)
  assert.equal('priorityPreserveTeacherIds' in workspace.request, false)
  session.dispose()
})

test('course enablement patch adds the course to one teacher once and leaves others untouched', () => {
  const teacher = (id: string, courseIds: string[]) => ({ id, name: id, courseIds, maxWeeklyMinutes: 600,
    availability: [{ day: 1, startMinute: 480, endMinute: 1320 }] })
  const before = { ...initialPlanningSessionState(), resources: { teachers: [teacher('SYN-T1', ['SYN1']), teacher('SYN-T2', ['SYN2'])], rooms: [] } }
  const next = reducePlanningSession(before, { type: 'applyAdvisorPatches', patches: [
    { kind: 'enable_teacher_course', teacherId: 'SYN-T2', courseIds: ['SYN1', 'SYN2'] },
  ] })
  assert.deepEqual(next.resources.teachers.map((t) => t.courseIds), [['SYN1'], ['SYN2', 'SYN1']])
  assert.deepEqual(next.resources.teachers[0], before.resources.teachers[0])
  const missing = reducePlanningSession(before, { type: 'applyAdvisorPatches', patches: [
    { kind: 'enable_teacher_course', teacherId: 'SYN-NOPE', courseIds: ['SYN1'] },
  ] })
  assert.deepEqual(missing.resources.teachers.map((t) => t.courseIds), [['SYN1'], ['SYN2']])
})
