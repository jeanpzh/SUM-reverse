import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  analyzeProposalAdvisor,
  buildLocalDeterministicAdvisor,
  engineUrl,
} from '../src/programacion-academica/planning-engine.client'
import { createDemoCatalog } from '../src/programacion-academica/demo-catalog'
import { prepareGeneratorInput } from '../src/programacion-academica/generator-input'
import { generateAcademicSchedule } from '../src/programacion-academica/schedule-generator'
import type { AcademicProposal } from '../../shared/programacion-academica-api.mjs'

describe('Property-based tests for RAG/assistant backend fallback & client safety', () => {
  const catalog = createDemoCatalog()
  const baseResources = {
    teachers: catalog.teachers,
    rooms: catalog.rooms,
  }
  const baseInput = {
    courses: catalog.courses.map((c) => ({
      courseId: c.courseId,
      estimatedDemand: (c.cycle ?? 1) % 2 ? 180 : 90,
      targetCapacity: 45,
      weeklySessions: structuredClone(c.planningPatterns?.[0]?.weeklySessions ?? c.weeklySessions),
      deliveryMode: 'continuous' as const,
      cycle: c.cycle,
    })),
    teachers: baseResources.teachers.map(({ name: _name, ...t }) => t),
    rooms: baseResources.rooms.map(({ name: _name, ...r }) => r),
    compatibleGroups: [],
    windows: catalog.windows,
    startStepMinutes: catalog.startStepMinutes,
    maxExplorations: catalog.maxExplorations,
    allocationPolicy: 'preferences' as const,
    planningPolicy: {
      revision: 'FISI-PLANNING-1' as const,
      period: '2026-II',
      allowAfternoon: false,
      allowSaturday: false,
    },
  }
  const prepared = prepareGeneratorInput(baseInput)
  const generated = generateAcademicSchedule(baseInput)
  const assignedIds = new Set(generated.schedule.assignments.map((a) => a.id))
  const pending = prepared.requirements
    .filter((r) => !assignedIds.has(r.id))
    .map((r) => ({ sessionId: r.id, sectionId: r.sectionId, courseId: r.courseId, durationMinutes: r.durationMinutes }))
  const baseProposal = {
    proposalId: 'prop-fc-1',
    editVersion: 0,
    status: generated.status,
    counts: {
      sections: prepared.schedule.sections.length,
      requiredSessions: prepared.requirements.length,
      scheduledSessions: generated.schedule.assignments.length,
    },
    assignments: generated.schedule.assignments.map((a) => ({
      sessionId: a.id,
      sectionId: a.sectionId,
      courseId: prepared.requirements.find((r) => r.id === a.id)?.courseId ?? '',
      teacherId: a.teacherId,
      roomId: a.roomId,
      day: a.interval.day,
      startMinute: a.interval.startMinute,
      endMinute: a.interval.endMinute,
    })),
    pending,
    diagnostics: generated.diagnostics,
  } as unknown as AcademicProposal

  it('engineUrl allows only loopback http URLs without credentials/query and rejects remote/non-http hosts', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant('https://evil.example.com:8000'),
          fc.constant('https://127.0.0.1:8443'),
          fc.constant('http://169.254.169.254/latest/meta-data'),
          fc.constant('http://user:pass@127.0.0.1:8000'),
          fc.constant('http://127.0.0.1:8000/?inject=1'),
          fc.constant('file:///etc/passwd'),
          fc.constant('ftp://127.0.0.1:8000'),
          fc.constant('not-a-url'),
          fc.constant('off'),
          fc.constant('disabled'),
          fc.constant('0'),
        ),
        (badUrl) => {
          expect(engineUrl({ SUM_PLANNING_ENGINE_URL: badUrl })).toBeNull()
        },
      ),
      { numRuns: 40 },
    )
    for (const goodUrl of ['http://127.0.0.1:8000', 'http://localhost:8000/', 'http://[::1]:8443']) {
      const resolved = engineUrl({ SUM_PLANNING_ENGINE_URL: goodUrl })
      expect(resolved).not.toBeNull()
      expect(resolved?.endsWith('/')).toBe(false)
    }
  })

  it('buildLocalDeterministicAdvisor preserves load cap (<= 2400), strict monotonicity, default safety, and determinism', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 120, max: 2400 }),
        fc.boolean(),
        fc.boolean(),
        (loadCap, allowAfternoon, allowSaturday) => {
          const input = {
            ...baseInput,
            teachers: baseInput.teachers.map((t) => ({ ...t, maxWeeklyMinutes: Math.min(t.maxWeeklyMinutes, loadCap) })),
            planningPolicy: {
              ...baseInput.planningPolicy,
              allowAfternoon,
              allowSaturday,
            },
          }
          const r1 = buildLocalDeterministicAdvisor(baseProposal, input, baseResources, catalog)
          const r2 = buildLocalDeterministicAdvisor(baseProposal, input, baseResources, catalog)
          expect(r1).toEqual(r2)

          const ids = r1.recommendations.map((rec) => rec.id)
          expect(new Set(ids).size).toBe(ids.length)

          const teacherSet = new Set(input.teachers.map((t) => t.id))
          for (const rec of r1.recommendations) {
            if (rec.patch.kind === 'increase_teacher_load') {
              expect(rec.recommendedByDefault).toBe(false)
              for (const adj of rec.patch.adjustments) {
                expect(teacherSet.has(adj.teacherId)).toBe(true)
                expect(adj.nextMaxWeeklyMinutes).toBeGreaterThan(adj.previousMaxWeeklyMinutes)
                expect(adj.nextMaxWeeklyMinutes).toBeLessThanOrEqual(2400)
              }
            }
          }
        },
      ),
      { numRuns: 25 },
    )
  })

  it('analyzeProposalAdvisor rejects stale/mismatched engine responses and falls back cleanly', async () => {
    const prev = process.env.SUM_PLANNING_ENGINE_URL
    process.env.SUM_PLANNING_ENGINE_URL = 'http://127.0.0.1:18999'
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.oneof(
            fc.constant({ proposalId: 'wrong-proposal-id', editVersion: baseProposal.editVersion ?? 0 }),
            fc.constant({ proposalId: baseProposal.proposalId, editVersion: (baseProposal.editVersion ?? 0) + 99 }),
            fc.constant({ unexpected: true }),
          ),
          async (badPayload) => {
            const fakeFetch: typeof fetch = async () =>
              new Response(JSON.stringify(badPayload), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              })
            const result = await analyzeProposalAdvisor(
              baseProposal,
              baseInput,
              baseResources,
              prepared.requirements,
              catalog,
              fakeFetch,
              ['rec-enable-planning-window'],
            )
            expect(result.proposalId).toBe(baseProposal.proposalId)
            expect(result.editVersion).toBe(baseProposal.editVersion ?? 0)
            expect(result.source.mode).toBe('deterministic-fallback')
          },
        ),
        { numRuns: 10 },
      )
    } finally {
      if (prev === undefined) delete process.env.SUM_PLANNING_ENGINE_URL
      else process.env.SUM_PLANNING_ENGINE_URL = prev
    }
  })
})
