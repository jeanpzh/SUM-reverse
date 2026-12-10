import assert from 'node:assert/strict'
import { describe, it, test } from 'node:test'
import {
  buildDisambiguatedQuestion,
  capitalizeFirst,
  extractMiniChatPillText,
  formatHumanEntityLabel,
  formatNormativeAuditSummary,
  isNoGainOption,
  nextMiniChatCorner,
  resolveDodgedCorner,
  resolveMiniChatDropCorner,
  shouldTreatPointerAsDrag,
} from './miniChatLogic.ts'

describe('MiniChat physics, keyboard and pill status logic', () => {
  it('moves corners with arrow keys respecting LTR and RTL direction', () => {
    assert.equal(nextMiniChatCorner('bottom-end', 'ArrowUp', false), 'top-end')
    assert.equal(nextMiniChatCorner('top-end', 'ArrowLeft', false), 'top-start')
    assert.equal(nextMiniChatCorner('top-start', 'ArrowRight', false), 'top-end')
    assert.equal(nextMiniChatCorner('top-end', 'ArrowLeft', true), 'top-end')
    assert.equal(nextMiniChatCorner('top-end', 'ArrowRight', true), 'top-start')
    assert.equal(nextMiniChatCorner('bottom-start', 'Escape', false), null)
  })

  it('throws to target corner on fast flick and snaps to nearest corner on slow release', () => {
    const bounds = { left: 0, top: 0, width: 1000, height: 800 }
    const rect = { left: 600, top: 500, width: 320, height: 240 }

    assert.equal(
      resolveMiniChatDropCorner({ rect, bounds, dx: -50, dy: 0, velocity: { x: -0.1, y: 0 }, sinceLastSampleMs: 20, rtl: false }),
      'bottom-end',
    )

    assert.equal(
      resolveMiniChatDropCorner({ rect, bounds, dx: -50, dy: -40, velocity: { x: -2.0, y: -2.2 }, sinceLastSampleMs: 16, rtl: false }),
      'top-start',
    )
  })

  it('shows last non-empty line, answering before first words, and failed on error', () => {
    const labels = { answering: 'Respondiendo…', failed: 'No se pudo responder' }
    assert.equal(extractMiniChatPillText([], 'ready', labels, 'Asistente'), 'Asistente')
    assert.equal(extractMiniChatPillText([], 'submitted', labels, 'Asistente'), 'Respondiendo…')
    assert.equal(extractMiniChatPillText([], 'streaming', labels, 'Asistente'), 'Respondiendo…')
    assert.equal(
      extractMiniChatPillText(
        [
          { id: '1', role: 'user', content: 'Hola' },
          { id: '2', role: 'assistant', content: 'Primera línea\n**Última línea** en curso' },
        ],
        'streaming',
        labels,
        'Asistente',
      ),
      'Última línea en curso',
    )
    assert.equal(
      extractMiniChatPillText(
        [{ id: '2', role: 'assistant', content: 'Algo previo' }],
        'error',
        labels,
        'Asistente',
      ),
      'No se pudo responder',
    )
  })

  it('distinguishes pill click from pill drag using the pointer threshold', () => {
    assert.equal(shouldTreatPointerAsDrag(0, 0), false)
    assert.equal(shouldTreatPointerAsDrag(3, 4), false)
    assert.equal(shouldTreatPointerAsDrag(6, 0), true)
    assert.equal(shouldTreatPointerAsDrag(5, 5), true)
  })

  it('dodges a docked right-edge inspector unless the user explicitly positioned the chat', () => {
    assert.equal(resolveDodgedCorner('bottom-end', false, true), 'bottom-start')
    assert.equal(resolveDodgedCorner('top-end', false, true), 'top-start')
    assert.equal(resolveDodgedCorner('bottom-end', true, true), 'bottom-end')
    assert.equal(resolveDodgedCorner('bottom-end', false, false), 'bottom-end')
  })

  it('normalizes shouting ALL-CAPS names and courses while preserving codes and acronyms', () => {
    assert.equal(formatHumanEntityLabel('PABLO JESUS ROMERO NAUPARI'), 'Pablo Jesus Romero Naupari')
    assert.equal(
      formatHumanEntityLabel('PROGRAMACIÓN Y FUNDAMENTOS DE ALGORÍTMICA'),
      'Programación y Fundamentos de Algorítmica',
    )
    assert.equal(formatHumanEntityLabel('ALGORÍTMICA II · LAB01AP'), 'Algorítmica II · LAB01AP')
    assert.equal(formatHumanEntityLabel('Docente ordinario FISI'), 'Docente ordinario FISI')
  })

  it('replaces ambiguous partial name tokens cleanly when disambiguating a candidate', () => {
    assert.equal(
      buildDisambiguatedQuestion('¿Cuántas horas tiene el profesor Romero?', 'PABLO JESUS ROMERO NAUPARI'),
      '¿Cuántas horas tiene el profesor PABLO JESUS ROMERO NAUPARI?',
    )
    assert.equal(
      buildDisambiguatedQuestion('Carga de Jesus Romero', 'PABLO JESUS ROMERO NAUPARI'),
      'Carga de PABLO JESUS ROMERO NAUPARI',
    )
    assert.equal(capitalizeFirst('ampliar tope a 25 docente(s)'), 'Ampliar tope a 25 docente(s)')
  })

  it('formats a structured plain-text normative audit summary with citations and disclaimer', () => {
    const text = formatNormativeAuditSummary(
      {
        overallStatus: 'requires-authorization',
        checkedTeachers: 3,
        checkedSections: 5,
        checkedAssignments: 10,
        blockingCount: 0,
        authorizationCount: 1,
        compliantCount: 1,
        checks: [
          {
            status: 'requires-authorization',
            title: '1 docente supera 12 h/sem',
            detail: 'Art. 7 requiere solicitud y declaración jurada.',
            items: ['Elena Vargas: 14 h/sem'],
            citationIds: ['art-7'],
          },
          {
            status: 'compliant',
            title: 'Cobertura completa',
            detail: '5/5 secciones.',
            items: [],
            citationIds: [],
          },
        ],
        disclaimer: 'Auditoría documental local; no constituye autorización institucional.',
      },
      [
        {
          id: 'art-7',
          article: 'Artículo 7',
          page: 2,
          title: 'Reglamento general para la actividad académica docente UNMSM',
          url: 'https://medicina.unmsm.edu.pe/wp-content/uploads/2026/03/RESOLUCION-RECTORAL-001380-2026-R-ANEXO.pdf',
        },
      ],
    )
    assert.match(text, /Requiere autorización en 1 punto\(s\)/)
    assert.match(text, /\[AUTORIZACIÓN\] 1 docente supera 12 h\/sem \(Artículo 7\)/)
    assert.match(text, /- Elena Vargas: 14 h\/sem/)
    assert.match(text, /Fuentes consultadas:/)
    assert.match(text, /no constituye autorización institucional/)
  })
})

test('no-gain options are only those without coverage gain or preservation counters', () => {
  const impact = { currentScheduledSessions: 10, projectedScheduledSessions: 10, requiredSessions: 12,
    currentCompleteSections: 5, projectedCompleteSections: 5, totalSections: 6, recommendationIds: ['sim-1'], solverStatus: 'search-limit' as const }
  assert.equal(isNoGainOption({ impact }), true)
  assert.equal(isNoGainOption({ impact: { ...impact, projectedScheduledSessions: 11 } }), false)
  assert.equal(isNoGainOption({ impact: { ...impact, projectedCompleteSections: 6, projectedScheduledSessions: 12 } }), false)
  assert.equal(isNoGainOption({ impact: { ...impact, preservedSections: 5, movedSections: 0 } }), false)
  assert.equal(isNoGainOption({ impact: { ...impact, preservedConformities: 3, totalConformities: 3 } }), false)
})
