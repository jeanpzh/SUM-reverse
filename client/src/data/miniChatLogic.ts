import type { AcademicAssistantOption } from '../../../shared/programacion-academica-api.mjs'
export type ChatcnMessage = {
  id: string
  role: 'user' | 'assistant'
  content: string
}

export type MiniChatCorner = 'top-start' | 'top-end' | 'bottom-start' | 'bottom-end'
export type MiniChatStatus = 'ready' | 'submitted' | 'streaming' | 'error'
export type MiniChatPlacement = 'fixed' | 'contained'

export interface MiniChatLabels {
  moveBar: string
  minimize: string
  close: string
  openPrefix: string
  answering: string
  failed: string
  tryAgain: string
  send: string
  stop: string
  placeholder: string
  empty: string
  inputLabel: string
}

export const DEFAULT_MINI_CHAT_LABELS: MiniChatLabels = {
  moveBar: 'Mover ventana con las flechas o arrastrando',
  minimize: 'Minimizar asistente',
  close: 'Cerrar asistente',
  openPrefix: 'Abrir',
  answering: 'Respondiendo…',
  failed: 'No se pudo responder',
  tryAgain: 'Reintentar',
  send: 'Enviar mensaje',
  stop: 'Detener respuesta',
  placeholder: 'Escribe un mensaje…',
  empty: 'Haz una pregunta para comenzar.',
  inputLabel: 'Mensaje para el asistente',
}

export function splitMiniChatCorner(corner: MiniChatCorner): { block: 'top' | 'bottom'; inline: 'start' | 'end' } {
  const [block, inline] = corner.split('-') as ['top' | 'bottom', 'start' | 'end']
  return { block, inline }
}

export function nextMiniChatCorner(corner: MiniChatCorner, key: string, rtl: boolean): MiniChatCorner | null {
  const parts = splitMiniChatCorner(corner)
  switch (key) {
    case 'ArrowUp':
      return `top-${parts.inline}`
    case 'ArrowDown':
      return `bottom-${parts.inline}`
    case 'ArrowLeft':
    case 'ArrowRight': {
      const moveRight = key === 'ArrowRight'
      const inline = moveRight !== rtl ? 'end' : 'start'
      return `${parts.block}-${inline}`
    }
    default:
      return null
  }
}

export function resolveMiniChatDropCorner(params: {
  rect: { left: number; top: number; width: number; height: number }
  bounds: { left: number; top: number; width: number; height: number }
  dx: number
  dy: number
  velocity: { x: number; y: number }
  sinceLastSampleMs: number
  rtl: boolean
}): MiniChatCorner {
  const { rect, bounds, dx, dy, velocity, sinceLastSampleMs, rtl } = params
  const speed = Math.hypot(velocity.x, velocity.y)
  const flick = sinceLastSampleMs < 85 && speed > 0.45
  const projectedX = rect.left + rect.width / 2 + dx + (flick ? velocity.x * 180 : 0)
  const projectedY = rect.top + rect.height / 2 + dy + (flick ? velocity.y * 180 : 0)
  const atRight = projectedX >= bounds.left + bounds.width / 2
  const block = projectedY >= bounds.top + bounds.height / 2 ? 'bottom' : 'top'
  const inline = atRight !== rtl ? 'end' : 'start'
  return `${block}-${inline}`
}

export function extractMiniChatPillText(
  messages: readonly ChatcnMessage[],
  status: MiniChatStatus,
  labels: { answering: string; failed: string },
  fallbackTitle: string,
): string {
  const latestAssistant = [...messages].reverse().find((m) => m.role === 'assistant')
  const lastLine = latestAssistant?.content
    .split('\n')
    .map((line) => line.replace(/[*_`#]/g, '').trim())
    .filter(Boolean)
    .at(-1)

  if (status === 'error') return labels.failed
  if (status === 'submitted') return labels.answering
  if (status === 'streaming') return lastLine || labels.answering
  return lastLine || fallbackTitle
}

export function shouldTreatPointerAsDrag(dx: number, dy: number, thresholdPx = 6): boolean {
  return Math.hypot(dx, dy) >= thresholdPx
}

export function resolveDodgedCorner(
  preferredCorner: MiniChatCorner,
  hasUserMoved: boolean,
  avoidRightEdge: boolean,
): MiniChatCorner {
  if (!avoidRightEdge || hasUserMoved) return preferredCorner
  const parts = splitMiniChatCorner(preferredCorner)
  if (parts.inline === 'end') return `${parts.block}-start`
  return preferredCorner
}

const LOWERCASE_CONNECTORS = new Set(['de', 'del', 'la', 'las', 'el', 'los', 'y', 'e', 'o', 'en', 'para', 'con', 'por', 'a'])
const PRESERVED_TOKENS = new Set(['FISI', 'UNMSM', 'SUM', 'TC', 'TP', 'IA', 'TI', 'BD', 'SO', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'])

export function formatHumanEntityLabel(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const letters = trimmed.replace(/[^A-Za-zÁÉÍÓÚÜÑáéíóúüñ]/g, '')
  if (letters.length < 4 || letters !== letters.toUpperCase()) return trimmed
  return trimmed
    .split(/(\s+)/)
    .map((part, index) => {
      if (!part.trim()) return part
      const clean = part.replace(/^[(["']+|[\])"',.:;]+$/g, '')
      if (PRESERVED_TOKENS.has(clean) || /\d/.test(clean)) return part
      const lower = part.toLocaleLowerCase('es-PE')
      if (index > 0 && LOWERCASE_CONNECTORS.has(lower)) return lower
      return lower.replace(/[a-záéíóúüñ]/i, (ch) => ch.toLocaleUpperCase('es-PE'))
    })
    .join('')
}

export function capitalizeFirst(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  return trimmed.charAt(0).toLocaleUpperCase('es-PE') + trimmed.slice(1)
}

function foldToken(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
}

export function buildDisambiguatedQuestion(originalQuestion: string, candidateLabel: string): string {
  const cleanCandidate = candidateLabel.trim()
  if (!originalQuestion.trim()) return cleanCandidate
  if (!cleanCandidate) return originalQuestion.trim()

  const candidateTokens = new Set(
    foldToken(cleanCandidate)
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3),
  )

  const parts = originalQuestion.split(/([A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9]+)/)
  let replaced = false
  let i = 0
  const out: string[] = []
  while (i < parts.length) {
    const part = parts[i]
    if (!replaced && /^[A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9]+$/.test(part) && candidateTokens.has(foldToken(part))) {
      let j = i
      while (j + 2 < parts.length && /^\s+$/.test(parts[j + 1]) && candidateTokens.has(foldToken(parts[j + 2]))) {
        j += 2
      }
      out.push(cleanCandidate)
      replaced = true
      i = j + 1
      continue
    }
    out.push(part)
    i += 1
  }

  if (replaced) return out.join('').slice(0, 950)
  return `${originalQuestion.trim()} (${cleanCandidate})`.slice(0, 950)
}

export function formatNormativeAuditSummary(
  audit: {
    overallStatus: 'compliant' | 'requires-authorization' | 'blocking'
    checkedTeachers: number
    checkedSections: number
    checkedAssignments: number
    blockingCount: number
    authorizationCount: number
    compliantCount: number
    checks: ReadonlyArray<{
      status: 'compliant' | 'requires-authorization' | 'blocking'
      title: string
      detail: string
      items: readonly string[]
      citationIds: readonly string[]
    }>
    disclaimer: string
  },
  citations: ReadonlyArray<{ id: string; article: string; page: number; title: string; url: string }>,
): string {
  const citationMap = new Map(citations.map((c) => [c.id, c]))
  const verdict = audit.overallStatus === 'blocking'
    ? `No lista para aprobar (${audit.blockingCount} bloqueo(s))`
    : audit.overallStatus === 'requires-authorization'
      ? `Requiere autorización en ${audit.authorizationCount} punto(s)`
      : 'Sin excepciones normativas detectadas'
  const tagFor = (status: 'compliant' | 'requires-authorization' | 'blocking') => (
    status === 'blocking' ? '[BLOQUEANTE]' : status === 'requires-authorization' ? '[AUTORIZACIÓN]' : '[CUMPLE]'
  )
  const lines: string[] = [
    `Auditoría normativa previa a aprobación — ${verdict}`,
    `Alcance revisado: ${audit.checkedSections} secciones · ${audit.checkedTeachers} docente(s) · ${audit.checkedAssignments} bloque(s)`,
    '',
  ]
  for (const check of audit.checks) {
    const articles = check.citationIds
      .map((cid) => citationMap.get(cid)?.article)
      .filter((article): article is string => Boolean(article))
    const refSuffix = articles.length > 0 ? ` (${articles.join(', ')})` : ''
    lines.push(`${tagFor(check.status)} ${check.title}${refSuffix}`)
    lines.push(`  ${check.detail}`)
    for (const item of check.items) {
      lines.push(`  - ${item}`)
    }
  }
  const usedCitations = Array.from(
    new Set(audit.checks.flatMap((c) => c.citationIds)),
  )
    .map((cid) => citationMap.get(cid))
    .filter((c): c is NonNullable<typeof c> => Boolean(c))
  if (usedCitations.length > 0) {
    lines.push('', 'Fuentes consultadas:')
    for (const c of usedCitations) {
      lines.push(`- ${c.article} (p. ${c.page}) — ${c.title} — ${c.url}`)
    }
  }
  lines.push('', audit.disclaimer)
  return lines.join('\n')
}

/** Options that neither add coverage nor report preserved sections/conformities change nothing worth applying. */
export function isNoGainOption(option: Pick<AcademicAssistantOption, 'impact'>) {
  const { projectedCompleteSections, currentCompleteSections, projectedScheduledSessions, currentScheduledSessions,
    preservedSections, preservedConformities } = option.impact
  return projectedCompleteSections <= currentCompleteSections
    && projectedScheduledSessions <= currentScheduledSessions
    && preservedSections === undefined
    && preservedConformities === undefined
}
