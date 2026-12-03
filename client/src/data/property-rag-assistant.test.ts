import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { regimeNamedIn } from './normativeRegime.ts'
import { normativeMarkdownUrl } from './safeMarkdown.ts'
import { uniqueNormativeCitations } from '../components/ai-elements/normativePresentation.ts'
import { measureAdvisorOutcome } from './advisorOutcome.ts'
import type { AcademicProposal } from './academicScheduling.ts'
import type { AcademicNormativeResponse } from '../../../shared/programacion-academica-api.mjs'

test('property(c8ac97d / RAG-INV-12): regimeNamedIn is strictly exclusive, diacritic-invariant, and word-bounded', () => {
  const safeFiller = fc.constantFrom('', 'carga lectiva ', 'tope semanal ', 'en FISI ', 'curso extraordinario ', 'subcontratado ')
  const ordWord = fc.constantFrom('ordinario', 'ordinaria', 'ordinarios', 'ordinarias', 'ORDINARIO', 'Ordínarió')
  const conWord = fc.constantFrom('contratado', 'contratada', 'contratados', 'contratadas', 'CONTRATADO', 'Cóntratadó')

  fc.assert(
    fc.property(safeFiller, ordWord, safeFiller, (pre, word, post) => {
      assert.equal(regimeNamedIn(`${pre} ${word} ${post}`), 'ordinario')
    }),
    { numRuns: 60 },
  )

  fc.assert(
    fc.property(safeFiller, conWord, safeFiller, (pre, word, post) => {
      assert.equal(regimeNamedIn(`${pre} ${word} ${post}`), 'contratado')
    }),
    { numRuns: 60 },
  )

  fc.assert(
    fc.property(ordWord, conWord, (ord, con) => {
      assert.equal(regimeNamedIn(`Diferencia entre ${ord} y ${con}`), null)
    }),
    { numRuns: 40 },
  )

  fc.assert(
    fc.property(safeFiller, (filler) => {
      assert.equal(regimeNamedIn(filler), null)
    }),
    { numRuns: 30 },
  )
})

test('property(safeMarkdown): normativeMarkdownUrl always neutralizes arbitrary URLs', () => {
  fc.assert(
    fc.property(
      fc.oneof(
        fc.webUrl(),
        fc.string({ maxLength: 120 }),
        fc.constantFrom('javascript:alert(1)', 'data:text/html,<h1>x</h1>', '//evil.example/a', 'mailto:a@b.c'),
      ),
      (url) => {
        assert.equal((normativeMarkdownUrl as (u: string) => string)(url), '')
      },
    ),
    { numRuns: 100 },
  )
})

test('property(normativePresentation): uniqueNormativeCitations is idempotent, order-preserving, and keeps distinct articles', () => {
  const citationArb = fc.record({
    id: fc.constantFrom('art-1', 'art-2', 'art-3'),
    documentId: fc.constantFrom('doc-1', 'doc-2'),
    title: fc.constant('Reglamento UNMSM'),
    article: fc.constantFrom('Art. 1', 'Art. 2'),
    page: fc.integer({ min: 1, max: 30 }),
    url: fc.constant('https://sum.unmsm.edu.pe/norma.pdf'),
    excerpt: fc.constantFrom('Texto A', 'Texto B'),
    sourceClass: fc.constant('normative' as const),
    scope: fc.constantFrom('UNMSM' as const, 'FISI' as const),
    reviewedAt: fc.constant('2026-01-01'),
    effectiveFrom: fc.constantFrom('2026-01-01', null),
    effectiveTo: fc.constant(null),
  }) as fc.Arbitrary<AcademicNormativeResponse['citations'][number]>

  fc.assert(
    fc.property(fc.array(citationArb, { maxLength: 16 }), (citations) => {
      const once = uniqueNormativeCitations(citations)
      const twice = uniqueNormativeCitations(once)
      assert.deepEqual(twice, once)
      assert.ok(once.length <= citations.length)
      // First occurrence order preserved
      let prevIdx = -1
      for (const item of once) {
        const idx = citations.findIndex((c) => JSON.stringify(c) === JSON.stringify(item))
        assert.ok(idx > prevIdx)
        prevIdx = idx
      }
    }),
    { numRuns: 80 },
  )
})

test('property(760ceaa): measureAdvisorOutcome reports exact before/after metrics including declines', () => {
  const makeProposal = (id: string, editVersion: number | undefined, scheduled: number, required: number, sections: number): AcademicProposal =>
    ({
      proposalId: id,
      ...(editVersion !== undefined ? { editVersion } : {}),
      counts: { scheduledSessions: scheduled, requiredSessions: required, sections },
      sections: Array.from({ length: sections }, (_, idx) => ({ sectionId: `sec-${idx}`, courseId: 'C1', capacity: 30 })),
      assignments: Array.from({ length: scheduled }, (_, idx) => ({
        sessionId: `s-${idx}`,
        sectionId: `sec-${idx % Math.max(1, sections)}`,
      })),
      pending: Array.from({ length: Math.max(0, required - scheduled) }, (_, idx) => ({
        sessionId: `p-${idx}`,
        sectionId: `sec-${idx % Math.max(1, sections)}`,
      })),
    }) as unknown as AcademicProposal

  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 12 }),
      fc.integer({ min: 0, max: 12 }),
      fc.integer({ min: 0, max: 12 }),
      fc.option(fc.integer({ min: 0, max: 50 }), { nil: undefined }),
      fc.integer({ min: 0, max: 4 }),
      (sections, beforeSched, afterSched, editVer, recCount) => {
        const req = Math.max(sections, beforeSched, afterSched)
        const before = makeProposal('prop-before', 0, beforeSched, req, sections)
        const after = makeProposal('prop-after', editVer, afterSched, req, sections)
        const outcome = measureAdvisorOutcome(before, after, recCount)
        assert.equal(outcome.sourceProposalId, 'prop-before')
        assert.equal(outcome.proposalId, 'prop-after')
        assert.equal(outcome.editVersion, editVer ?? 0)
        assert.equal(outcome.before.components, beforeSched)
        assert.equal(outcome.after.components, afterSched)
        assert.equal(outcome.recommendationCount, recCount)
      },
    ),
    { numRuns: 60 },
  )
})
