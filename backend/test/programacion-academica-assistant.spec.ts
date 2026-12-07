import { afterEach, describe, expect, it, vi } from 'vitest'
import { DemoProposalService } from '../src/programacion-academica/demo-proposal.service.js'
import { runAcademicAssistantTurn } from '../src/programacion-academica/assistant.client.js'
import type { AcademicAssistantRequest, AcademicAssistantResponseV1, AcademicAssistantResponseV2 } from '../../shared/programacion-academica-api.mjs'

const SCOPE = {
  facultyId: 'FISI' as const,
  academicPeriod: '2027-I' as const,
  asOf: '2026-12-04',
  teacherType: 'unknown' as const,
}

function makeMockAssistantResponse(
  question: string,
  overrides: Partial<AcademicAssistantResponseV1> = {},
): AcademicAssistantResponseV1 {
  return {
    revision: 'PA-ASSISTANT-1',
    question,
    answer: 'Se detectaron 2 secciones pendientes por falta de franja horaria. Puedes habilitar tarde y sábado.',
    trace: [
      { tool: 'inspect_schedule', label: 'Diagnóstico', summary: 'Analizó 2 secciones pendientes' },
      { tool: 'explore_scenarios', label: 'CP-SAT', summary: 'Probó 2 escenarios en CP-SAT' },
    ],
    options: [
      {
        id: 'opt-windows',
        label: 'Habilitar ventanas de tarde y sábado',
        summary: 'Desbloquea 2 secciones sin aumentar carga docente.',
        recommended: true,
        requiresAuthorization: false,
        recommendationIds: ['enable-window'],
        patches: [{ kind: 'enable_planning_window', allowAfternoon: true, allowSaturday: true }],
        details: ['Habilitar franja tarde (14:00–22:00) y sábado (08:00–13:00)'],
        impact: {
          recommendationIds: ['enable-window'],
          currentScheduledSessions: 2,
          projectedScheduledSessions: 6,
          requiredSessions: 6,
          currentCompleteSections: 1,
          projectedCompleteSections: 3,
          totalSections: 3,
          solverStatus: 'complete',
        },
      },
    ],
    bottlenecks: [],
    citations: [],
    gaps: [],
    followUps: ['Sin usar sábados'],
    source: { mode: 'autonomous-deterministic', providerLabel: null },
    ...overrides,
  }
}

describe('Unified Academic Assistant (PA-ASSISTANT-1)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    delete process.env.SUM_PLANNING_ENGINE_URL
  })

  it('forwards pure normative turn and validates PA-ASSISTANT-1 contract', async () => {
    process.env.SUM_PLANNING_ENGINE_URL = 'http://127.0.0.1:3999'
    const req: AcademicAssistantRequest = {
      question: '¿Carga máxima docente ordinario?',
      intent: 'chat',
      normativeScope: SCOPE,
    }
    const mockRes = makeMockAssistantResponse(req.question, {
      options: [],
      normativeStatus: 'supported',
      trace: [{ tool: 'query_regulations', label: 'Normativa', summary: 'Consultó normativa FISI (régimen ordinario)' }],
    })
    const fetchSpy = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      if (typeof init?.body !== 'string') throw new TypeError('Expected a JSON request body')
      const sent = JSON.parse(init.body)
      expect(sent.proposal).toBeNull()
      expect(sent.question).toBe(req.question)
      expect(sent).not.toHaveProperty('context')
      return new Response(JSON.stringify(mockRes), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })

    const result = await runAcademicAssistantTurn(req, null, fetchSpy as unknown as typeof fetch)
    expect(result.revision).toBe('PA-ASSISTANT-1')
    expect(result.options).toEqual([])
    expect(fetchSpy).toHaveBeenCalledOnce()
  })

  it('passes structured context and action through the service and accepts v2 follow-ups', async () => {
    process.env.SUM_PLANNING_ENGINE_URL = 'http://127.0.0.1:3999'
    const context = {
      focusedEntities: [{ kind: 'teacher' as const, id: 'T-01' }],
      lastOptionIds: ['opt-previous'],
      activeConstraints: [{ kind: 'avoid_saturday' as const }],
    }
    const question = '¿Y sin sábados?'
    const action: AcademicAssistantRequest['action'] = { kind: 'simulate', constraints: ['avoid_saturday'] }
    const response: AcademicAssistantResponseV2 = {
      ...makeMockAssistantResponse(question), revision: 'PA-ASSISTANT-2', context,
      trace: [{ agent: 'scenario', tool: 'simulate', label: 'Simulación' }],
      followUps: [
        'Otra consulta',
        { label: '¿Quién más puede dictar CS701?', action: { kind: 'find_eligible_teachers', courseId: 'CS701' } },
      ],
    }
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (typeof init?.body !== 'string') throw new TypeError('Expected a JSON request body')
      expect(JSON.parse(init.body)).toMatchObject({ question, context, action })
      return new Response(JSON.stringify(response), { status: 200 })
    })
    const service = new DemoProposalService()
    const result = await service.runAssistantTurn({ question, normativeScope: SCOPE, context, action })
    expect(result).toEqual(response)
    expect(fetchSpy).toHaveBeenCalledOnce()
  })

  it.each([
    { kind: 'read_review' as const },
    { kind: 'resolve_review' as const },
    { kind: 'find_eligible_teachers' as const, courseId: 'CS701' },
  ])('forwards typed review and staffing action %j through the service', async (action) => {
    process.env.SUM_PLANNING_ENGINE_URL = 'http://127.0.0.1:3999'
    const question = 'Acción estructurada'
    const response: AcademicAssistantResponseV2 = {
      ...makeMockAssistantResponse(question),
      revision: 'PA-ASSISTANT-2',
      options: [],
      trace: [{ agent: 'entity', tool: 'find_eligible_teachers', label: 'Elegibles' }],
      followUps: [],
    }
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (typeof init?.body !== 'string') throw new TypeError('Expected a JSON request body')
      expect(JSON.parse(init.body)).toMatchObject({ question, action })
      return new Response(JSON.stringify(response), { status: 200 })
    })
    const service = new DemoProposalService()
    const result = await service.runAssistantTurn({ question, normativeScope: SCOPE, action })
    expect(result).toEqual(response)
    expect(fetchSpy).toHaveBeenCalledOnce()
  })

  it.each([
    { kind: 'drop_tables' },
    { kind: 'audit', extra: true },
    { kind: 'read_review', extra: true },
    { kind: 'resolve_review', extra: true },
    { kind: 'find_eligible_teachers' },
    { kind: 'find_eligible_teachers', courseId: '' },
    { kind: 'simulate_teacher_load', teacherId: 'T-01' },
  ])('rejects invalid action %j with HTTP 400 before contacting the engine', async (action) => {
    process.env.SUM_PLANNING_ENGINE_URL = 'http://127.0.0.1:3999'
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected engine call'))
    const service = new DemoProposalService()
    await expect(service.runAssistantTurn({ question: 'Acción sugerida', normativeScope: SCOPE, action }))
      .rejects.toMatchObject({ status: 400, response: { error: { code: 'INVALID_REQUEST' } } })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('forwards Stage 4 reviewContext with empty observations and validates PA-ASSISTANT-2 audit responses', async () => {
    process.env.SUM_PLANNING_ENGINE_URL = 'http://127.0.0.1:3999'
    const service = new DemoProposalService()
    const catalog = service.getCatalog()
    const course = catalog.courses.find((c) => catalog.teachers.some((t) => t.courseIds.includes(c.courseId)))!
    const proposal = service.createProposal({
      revision: catalog.revision,
      demands: [{ courseId: course.courseId, estimatedDemand: 1 }],
    })
    const teacherId = proposal.assignments[0]?.teacherId ?? catalog.teachers[0]!.id
    const question = 'Audita la programación contra la normativa antes de aprobar'
    const citation = {
      id: 'art-7',
      documentId: 'rr-001380-2026-anexo',
      title: 'Reglamento general para la actividad académica docente UNMSM',
      article: 'Artículo 7',
      page: 2,
      url: 'https://medicina.unmsm.edu.pe/wp-content/uploads/2026/03/RESOLUCION-RECTORAL-001380-2026-R-ANEXO.pdf',
      excerpt: 'Artículo 7. Para el docente ordinario (TC, DE), la actividad lectiva tiene un máximo de 12 horas semanales.',
      sourceClass: 'normative' as const,
      scope: 'UNMSM' as const,
      reviewedAt: '2026-11-08',
      effectiveFrom: null,
      effectiveTo: null,
    }
    const auditResponse: AcademicAssistantResponseV2 = {
      ...makeMockAssistantResponse(question),
      revision: 'PA-ASSISTANT-2',
      proposalId: proposal.proposalId,
      editVersion: proposal.editVersion ?? 0,
      options: [],
      citations: [citation],
      trace: [{ agent: 'normative', tool: 'audit_proposal_normative', label: 'Auditó normativa' }],
      audit: {
        overallStatus: 'compliant',
        readyForApproval: true,
        checkedTeachers: 1,
        checkedSections: proposal.sections.length,
        checkedAssignments: proposal.assignments.length,
        blockingCount: 0,
        authorizationCount: 0,
        compliantCount: 1,
        checks: [
          {
            id: 'teacher_load',
            category: 'teacher_load',
            status: 'compliant',
            title: 'Carga lectiva dentro del tope ordinario (≤ 12 h/sem)',
            detail: 'Sin excesos detectados.',
            affectedCount: 0,
            items: [],
            citationIds: ['art-7'],
          },
        ],
        disclaimer: 'Auditoría documental local; no constituye autorización institucional.',
      },
    }
    const reviewContext = { round: 1, observations: [], conformingTeacherIds: [teacherId] }
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const sent = JSON.parse(String(init?.body ?? '{}'))
      expect(sent.proposal.reviewContext).toEqual(reviewContext)
      return new Response(JSON.stringify(auditResponse), { status: 200 })
    })
    const result = await service.runAssistantTurn({
      question,
      proposalId: proposal.proposalId,
      expectedEditVersion: proposal.editVersion ?? 0,
      normativeScope: SCOPE,
      reviewContext,
    })
    expect(result.revision === 'PA-ASSISTANT-2' && result.audit?.overallStatus).toBe('compliant')
    expect(fetchSpy).toHaveBeenCalledOnce()

    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ ...auditResponse, citations: [] }), { status: 200 }),
    )
    await expect(
      service.runAssistantTurn({
        question,
        proposalId: proposal.proposalId,
        expectedEditVersion: proposal.editVersion ?? 0,
        normativeScope: SCOPE,
        reviewContext,
      }),
    ).rejects.toMatchObject({ status: 502 })
  })

  it('enforces proposal existence, editVersion match and input validation in DemoProposalService', async () => {
    const service = new DemoProposalService()
    const catalog = service.getCatalog()
    const course = catalog.courses.find((c) => catalog.teachers.some((t) => t.courseIds.includes(c.courseId)))!
    const proposal = service.createProposal({
      revision: catalog.revision,
      demands: [{ courseId: course.courseId, estimatedDemand: 1 }],
    })

    await expect(service.runAssistantTurn({ question: '' })).rejects.toMatchObject({ status: 400 })
    await expect(
      service.runAssistantTurn({
        question: 'Resolver pendientes',
        proposalId: 'prop-missing',
        expectedEditVersion: 0,
        normativeScope: SCOPE,
      }),
    ).rejects.toMatchObject({ status: 404 })
    await expect(
      service.runAssistantTurn({
        question: 'Resolver pendientes',
        proposalId: proposal.proposalId,
        expectedEditVersion: (proposal.editVersion ?? 0) + 1,
        normativeScope: SCOPE,
      }),
    ).rejects.toMatchObject({ status: 409 })

    process.env.SUM_PLANNING_ENGINE_URL = 'disabled'
    await expect(
      service.runAssistantTurn({
        question: 'Resolver pendientes',
        proposalId: proposal.proposalId,
        expectedEditVersion: proposal.editVersion ?? 0,
        normativeScope: SCOPE,
      }),
    ).rejects.toMatchObject({ status: 503 })
  })
})
