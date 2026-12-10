import { useState, type ReactNode, type Ref } from 'react'
import { Button } from '@/components/ui/chatcn/button'
import { Conversation, ConversationContent } from '@/components/ui/chatcn/conversation'
import { EmptyState } from '@/components/ui/chatcn/empty-state'
import { FollowUps } from '@/components/ui/chatcn/follow-ups'
import { Message, MessageContent } from '@/components/ui/chatcn/message'
import { MessageAction, MessageActionCopy, MessageActions } from '@/components/ui/chatcn/message-actions'
import { MessageError } from '@/components/ui/chatcn/message-error'
import { PromptInput, PromptInputSubmit, PromptInputTextarea } from '@/components/ui/chatcn/prompt-input'
import { ScrollToBottom } from '@/components/ui/chatcn/scroll-to-bottom'
import { Sources, type Source } from '@/components/ui/chatcn/sources'
import { ThinkingIndicator } from '@/components/ui/chatcn/thinking-indicator'
import { Trace, TraceStep } from '@/components/ui/chatcn/trace'
import {
  ArrowRightIcon,
  BookOpenIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleCheckIcon,
  CopyIcon,
  CpuIcon,
  ListTreeIcon,
  PlayIcon,
  RotateCcwIcon,
  SearchIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  ShieldXIcon,
  SlidersHorizontalIcon,
  TriangleAlertIcon,
  XIcon,
} from '@/lib/chatcn-icons'
import {
  academicSectionCoverage,
  academicSectionLabel,
  type AcademicAssistantClarification,
  type AcademicAssistantNormativeAudit,
  type AcademicAssistantOption,
  type AcademicAssistantRequest,
  type AcademicAssistantResponse,
  type AcademicAssistantTraceStep,
  type PlanningPeriod,
} from '../data/academicScheduling'
import { capitalizeFirst, formatHumanEntityLabel, formatNormativeAuditSummary, isNoGainOption } from '../data/miniChatLogic'
import { NormativeMarkdown } from '../components/ai-elements/NormativeMarkdown'
import type { AssistantTurn, PlanningAssistant } from './usePlanningAssistant'

type QuickPrompt = {
  label: string
  question: string
  intent: 'auto' | 'diagnose' | 'simulate' | 'chat'
  action?: AcademicAssistantRequest['action']
  icon: ReactNode
}

const PLUMBING_AGENTS = new Set(['router', 'guard', 'writer'])

const TOOL_LABELS: Record<string, string> = {
  inspect_schedule: 'Diagnóstico',
  inspect_entity: 'Inspección',
  explore_scenarios: 'CP-SAT',
  query_regulations: 'Normativa',
}

const AGENT_LABELS: Record<string, string> = {
  diagnosis: 'Diagnóstico',
  entity: 'Inspección',
  scenario: 'CP-SAT',
  normative: 'Normativa',
}

function isSubstantiveStep(step: AcademicAssistantTraceStep): boolean {
  if ('agent' in step) return !PLUMBING_AGENTS.has(step.agent)
  return true
}

function traceToolLabel(step: AcademicAssistantTraceStep): string {
  return ('agent' in step ? AGENT_LABELS[step.agent] : undefined) ?? TOOL_LABELS[step.tool] ?? step.tool
}

function traceStepIcon(step: AcademicAssistantTraceStep): ReactNode {
  const key = 'agent' in step ? step.agent : step.tool
  if (key === 'normative' || key === 'query_regulations') return <BookOpenIcon />
  if (key === 'scenario' || key === 'explore_scenarios') return <CpuIcon />
  if (key === 'entity' || key === 'inspect_entity') return <SearchIcon />
  return <SlidersHorizontalIcon />
}

function safeExternalUrl(url: string | null | undefined): string | null {
  if (!url) return null
  return /^https?:\/\//i.test(url) ? url : null
}

function isGenericCorpusGap(gap: string): boolean {
  return /corpus parcial|no acredita autorizaci|fuentes locales revisadas|acuerdo fisi sobre duraci|m[ií]nimos generales no autorizan/i.test(gap)
}

function formatGapText(gap: string): string {
  return gap.replace(/^(?:unsupported_operation|out_of_scope|specialist_tool_limit):\s*/i, '').trim()
}

function isNormativeOnlyTrace(steps: AcademicAssistantTraceStep[]): boolean {
  if (steps.length === 0) return false
  return steps.every((s) => {
    const key = 'agent' in s ? s.agent : s.tool
    return key === 'normative' || key === 'query_regulations'
  })
}

function tracePillLabel(
  steps: AcademicAssistantTraceStep[],
  response?: AcademicAssistantResponse,
): string {
  const optionCount = response?.options.length ?? 0
  if (optionCount > 0) {
    return `CP-SAT · ${optionCount} ${optionCount === 1 ? 'opción' : 'opciones'}`
  }
  const labels = Array.from(new Set(steps.map(traceToolLabel)))
  return labels.length === 1 ? labels[0] : labels.join(' · ')
}

function clarificationHeading(clarification: AcademicAssistantClarification): string {
  const firstKind = clarification.candidates[0]?.kind
  if (firstKind === 'teacher') return '¿A qué docente te refieres?'
  if (firstKind === 'course') return '¿A qué curso te refieres?'
  if (firstKind === 'section') return '¿A qué sección te refieres?'
  if (firstKind === 'room') return '¿A qué ambiente te refieres?'
  return 'Selecciona una opción para continuar'
}

function mapCitationsToSources(citations: AcademicAssistantResponse['citations']): Source[] {
  return citations.map((citation) => {
    const effective = citation.effectiveFrom && citation.effectiveTo
      ? `Vigente ${citation.effectiveFrom}–${citation.effectiveTo}`
      : citation.effectiveFrom
        ? `Vigente desde ${citation.effectiveFrom}`
        : `Revisado ${citation.reviewedAt}`
    const safeUrl = safeExternalUrl(citation.url)
    return {
      id: citation.id,
      url: safeUrl ?? '',
      domain: `${citation.article} · p. ${citation.page} · ${effective}`,
      title: citation.title,
      snippet: citation.excerpt,
    }
  })
}

function formatImpactWords(option: AcademicAssistantOption): { text: string; positive: boolean; full: string } {
  const {
    currentCompleteSections,
    projectedCompleteSections,
    totalSections,
    currentScheduledSessions,
    projectedScheduledSessions,
    preservedSections,
    movedSections,
  } = option.impact
  const sectionDelta = projectedCompleteSections - currentCompleteSections
  const sessionDelta = projectedScheduledSessions - currentScheduledSessions
  const preserveSuffix = preservedSections !== undefined && movedSections !== undefined
    ? ` · ${preservedSections} intactas, ${movedSections} ${movedSections === 1 ? 'reubicada' : 'reubicadas'}`
    : ''
  const full = `${currentCompleteSections} → ${projectedCompleteSections}/${totalSections} secciones${preserveSuffix}`
  if (sectionDelta > 0) {
    return {
      text: `+${sectionDelta} ${sectionDelta === 1 ? 'sección' : 'secciones'}`,
      positive: true,
      full,
    }
  }
  if (sessionDelta > 0) {
    return {
      text: `+${sessionDelta} ${sessionDelta === 1 ? 'sesión' : 'sesiones'}`,
      positive: true,
      full,
    }
  }
  if (preservedSections !== undefined && movedSections !== undefined) {
    const keptCoverage = projectedCompleteSections >= currentCompleteSections
    if (movedSections > 0) {
      return {
        text: `${movedSections} ${movedSections === 1 ? 'reubicada' : 'reubicadas'} · ${preservedSections} intactas`,
        positive: keptCoverage,
        full,
      }
    }
    return {
      text: `${preservedSections} ${preservedSections === 1 ? 'sección intacta' : 'intactas'}`,
      positive: keptCoverage,
      full,
    }
  }
  return { text: 'Sin mejora de cobertura', positive: false, full }
}

function OptionCard({
  turnId,
  option,
  isCurrentProposal,
  isApplied,
  isApplying,
  isAnyApplying,
  isLocked,
  lockReason,
  canApply,
  onApply,
  onViewSchedule,
}: {
  turnId: number
  option: AcademicAssistantOption
  isCurrentProposal: boolean
  isApplied: boolean
  isApplying: boolean
  isAnyApplying: boolean
  isLocked: boolean
  lockReason?: string
  canApply: boolean
  onApply: (turnId: number, option: AcademicAssistantOption) => void
  onViewSchedule?: () => void
}) {
  const [changesOpen, setChangesOpen] = useState(false)
  const impact = formatImpactWords(option)
  const disabled = !canApply || !isCurrentProposal || isApplied || isLocked || isAnyApplying || option.patches.length === 0

  const preservesExisting = option.patches.some((patch) => patch.kind === 'preserve_existing_assignments')
  const showApply = !isNoGainOption(option) || isApplied
  const buttonLabel = isApplying
    ? 'Aplicando…'
    : isApplied
      ? 'Aplicada'
      : !isCurrentProposal
        ? 'Propuesta anterior'
        : preservesExisting
          ? 'Aplicar preservando horario'
          : 'Aplicar y regenerar'

  const metaParts: string[] = []
  if (option.recommended) metaParts.push('Recomendada')
  if (option.requiresAuthorization) metaParts.push('Requiere autorización')
  const { preservedSections, movedSections, projectedCompleteSections, currentCompleteSections, preservedConformities, totalConformities } = option.impact
  if (preservedConformities !== undefined && totalConformities !== undefined && totalConformities > 0) {
    metaParts.push(`${preservedConformities}/${totalConformities} conformidades intactas`)
  }
  if (preservedSections !== undefined && movedSections !== undefined && projectedCompleteSections > currentCompleteSections) {
    metaParts.push(
      movedSections > 0
        ? `${preservedSections} intactas · ${movedSections} ${movedSections === 1 ? 'reubicada' : 'reubicadas'}`
        : `${preservedSections} intactas`,
    )
  }

  return (
    <article
      className="planning-assistant__option"
      data-recommended={option.recommended || undefined}
      data-stale={!isCurrentProposal || undefined}
    >
      <div className="planning-assistant__option-head">
        <div className="planning-assistant__option-title-wrap">
          <h4 className="planning-assistant__option-title">{option.label}</h4>
          {metaParts.length > 0 && (
            <p className="planning-assistant__option-meta">
              {option.requiresAuthorization && <ShieldAlertIcon className="size-3 shrink-0" aria-hidden="true" />}
              <span>{metaParts.join(' · ')}</span>
            </p>
          )}
        </div>
        <span
          className="planning-assistant__impact-pill"
          data-positive={impact.positive || undefined}
          title={impact.full}
          aria-label={`Impacto verificado: ${impact.text} (${impact.full})`}
        >
          {impact.text}
        </span>
      </div>

      <p className="planning-assistant__option-summary">{capitalizeFirst(option.summary)}</p>

      {changesOpen && option.details.length > 0 && (
        <ul className="planning-assistant__option-changes">
          {option.details.map((detail, index) => (
            <li key={index}>{detail}</li>
          ))}
        </ul>
      )}

      <div className="planning-assistant__option-footer">
        {option.details.length > 0 ? (
          <button
            type="button"
            className="planning-assistant__changes-toggle"
            aria-expanded={changesOpen}
            onClick={() => setChangesOpen((open) => !open)}
          >
            {changesOpen ? (
              <ChevronDownIcon className="size-3.5" aria-hidden="true" />
            ) : (
              <ChevronRightIcon className="size-3.5" aria-hidden="true" />
            )}
            <span>{changesOpen ? 'Ocultar cambios' : `Ver ${option.details.length} ${option.details.length === 1 ? 'cambio' : 'cambios'}`}</span>
          </button>
        ) : (
          <span />
        )}
        <div className="flex items-center gap-1.5">
          {isApplied && onViewSchedule && (
            <Button type="button" size="sm" variant="ghost" onClick={onViewSchedule}>
              Ver horario
            </Button>
          )}
          {showApply ? (
            <Button
              type="button"
              size="sm"
              variant={option.recommended && isCurrentProposal && !isApplied ? 'solid' : 'outline'}
              disabled={disabled}
              title={isLocked && lockReason ? lockReason : undefined}
              onClick={() => onApply(turnId, option)}
            >
              {isApplied ? <CheckIcon aria-hidden="true" /> : <PlayIcon aria-hidden="true" />}
              <span>{buttonLabel}</span>
            </Button>
          ) : (
            <span className="planning-assistant__option-note">No conviene aplicarla</span>
          )}
        </div>
      </div>
    </article>
  )
}

function ClarificationCard({
  clarification,
  disabled,
  onSelect,
}: {
  clarification: AcademicAssistantClarification
  disabled: boolean
  onSelect: (candidate: AcademicAssistantClarification['candidates'][number]) => void
}) {
  return (
    <div
      className="planning-assistant__clarification"
      data-slot="clarification-card"
      role="group"
      aria-label={clarificationHeading(clarification)}
    >
      <p className="planning-assistant__clarification-title">{clarificationHeading(clarification)}</p>
      <div className="planning-assistant__clarification-list">
        {clarification.candidates.map((candidate) => (
          <button
            key={`${candidate.kind}:${candidate.id}`}
            type="button"
            disabled={disabled}
            className="planning-assistant__clarification-btn"
            onClick={() => onSelect(candidate)}
          >
            <span className="planning-assistant__clarification-label">
              {formatHumanEntityLabel(candidate.label)}
            </span>
            <ArrowRightIcon className="size-3.5 shrink-0 text-chatcn-fg-subtle" aria-hidden="true" />
          </button>
        ))}
      </div>
    </div>
  )
}

function formatAuditItemText(item: string): string {
  return item
    .replace(/\(([^()]+)\)/g, (_, inner: string) => `(${formatHumanEntityLabel(inner)})`)
    .split(' · ')
    .map((segment) => {
      const colonIdx = segment.indexOf(': ')
      if (colonIdx > 0) {
        return `${formatHumanEntityLabel(segment.slice(0, colonIdx))}${segment.slice(colonIdx)}`
      }
      return formatHumanEntityLabel(segment)
    })
    .join(' · ')
}

function NormativeAuditCard({
  audit,
  citations,
}: {
  audit: AcademicAssistantNormativeAudit
  citations: AcademicAssistantResponse['citations']
}) {
  const [copied, setCopied] = useState(false)
  const citationMap = new Map(citations.map((c) => [c.id, c]))

  const verdictLabel = audit.overallStatus === 'blocking'
    ? `Bloqueos para aprobación (${audit.blockingCount})`
    : audit.overallStatus === 'requires-authorization'
      ? `Requiere autorización (${audit.authorizationCount})`
      : 'Sin excepciones detectadas'

  const copySummary = async () => {
    const text = formatNormativeAuditSummary(audit, citations)
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      setCopied(false)
    }
  }

  return (
    <section
      className="planning-assistant__audit"
      data-status={audit.overallStatus}
      aria-label="Auditoría normativa previa a aprobación"
    >
      <div className="planning-assistant__audit-head">
        <div className="planning-assistant__audit-verdict">
          {audit.overallStatus === 'blocking' ? (
            <ShieldXIcon className="size-4 shrink-0" aria-hidden="true" />
          ) : audit.overallStatus === 'requires-authorization' ? (
            <ShieldAlertIcon className="size-4 shrink-0" aria-hidden="true" />
          ) : (
            <ShieldCheckIcon className="size-4 shrink-0" aria-hidden="true" />
          )}
          <span className="planning-assistant__audit-title">{verdictLabel}</span>
        </div>
        <span className="planning-assistant__audit-counts">
          {audit.checkedSections} sec. · {audit.checkedTeachers} doc.
        </span>
      </div>

      <ul className="planning-assistant__audit-list">
        {audit.checks.map((check) => {
          const articles = check.citationIds
            .map((cid) => citationMap.get(cid)?.article)
            .filter((article): article is string => Boolean(article))
          const isCompliant = check.status === 'compliant'
          if (isCompliant) {
            return (
              <li
                key={check.id}
                className="planning-assistant__audit-row planning-assistant__audit-row--compact"
                data-status={check.status}
              >
                <details className="planning-assistant__audit-compact">
                  <summary className="planning-assistant__audit-compact-summary">
                    <CircleCheckIcon className="planning-assistant__audit-icon size-3.5 shrink-0" aria-hidden="true" />
                    <span className="planning-assistant__audit-row-title">{check.title}</span>
                    {articles.length > 0 && (
                      <span className="planning-assistant__audit-compact-refs">
                        {articles.map((article) => (
                          <span key={article} className="planning-assistant__audit-ref-tag">{article}</span>
                        ))}
                      </span>
                    )}
                    <ChevronRightIcon className="planning-assistant__audit-chevron size-3 shrink-0 ms-auto" aria-hidden="true" />
                  </summary>
                  <div className="planning-assistant__audit-compact-body">
                    <p className="planning-assistant__audit-row-detail">{check.detail}</p>
                    {check.items.length > 0 && (
                      <ul className="planning-assistant__audit-items-list">
                        {check.items.map((item) => (
                          <li key={item}>{item}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                </details>
              </li>
            )
          }
          return (
            <li
              key={check.id}
              className="planning-assistant__audit-row"
              data-status={check.status}
            >
              <div className="planning-assistant__audit-row-head">
                {check.status === 'blocking' ? (
                  <ShieldXIcon className="planning-assistant__audit-icon size-3.5 shrink-0" aria-hidden="true" />
                ) : (
                  <TriangleAlertIcon className="planning-assistant__audit-icon size-3.5 shrink-0" aria-hidden="true" />
                )}
                <span className="planning-assistant__audit-row-title">{check.title}</span>
              </div>
              <p className="planning-assistant__audit-row-detail">{check.detail}</p>
              {articles.length > 0 && (
                <div className="planning-assistant__audit-refs">
                  {articles.map((article) => (
                    <span key={article} className="planning-assistant__audit-ref-tag">{article}</span>
                  ))}
                </div>
              )}
              {check.items.length > 0 && (
                <details className="planning-assistant__audit-items" open={check.items.length <= 2}>
                  <summary className="planning-assistant__audit-items-summary">
                    <ChevronRightIcon className="planning-assistant__audit-chevron size-3 shrink-0" aria-hidden="true" />
                    <span>
                      {check.items.length} {check.items.length === 1 ? 'detalle' : 'detalles'}
                    </span>
                  </summary>
                  <ul className="planning-assistant__audit-items-list">
                    {check.items.map((item) => (
                      <li key={item}>{formatAuditItemText(item)}</li>
                    ))}
                  </ul>
                </details>
              )}
            </li>
          )
        })}
      </ul>

      <div className="planning-assistant__audit-footer">
        <p className="planning-assistant__audit-disclaimer">{audit.disclaimer}</p>
        <Button
          type="button"
          size="xs"
          variant="outline"
          className="planning-assistant__audit-copy"
          onClick={() => void copySummary()}
        >
          {copied ? <CheckIcon className="size-3" aria-hidden="true" /> : <CopyIcon className="size-3" aria-hidden="true" />}
          <span>{copied ? 'Copiado' : 'Copiar resumen'}</span>
        </Button>
      </div>
    </section>
  )
}

function AssistantTurnView({
  turn,
  isLatest,
  assistant,
  onMinimize,
}: {
  turn: AssistantTurn
  isLatest: boolean
  assistant: PlanningAssistant
  onMinimize?: () => void
}) {
  const [traceOpen, setTraceOpen] = useState(false)

  const currentProposalId = assistant.proposal?.proposalId
  const currentEditVersion = assistant.proposal ? (assistant.proposal.editVersion ?? 0) : undefined
  const isCurrentProposal = Boolean(
    turn.proposalId
      && turn.proposalId === currentProposalId
      && turn.editVersion === currentEditVersion,
  )

  const response = turn.response
  const options = response?.options ?? []
  const primaryOption = options[0]
  const extraOptions = options.slice(1)
  const hasPendingOptions = isCurrentProposal && options.some((opt) => {
    const versionedKey = `${turn.proposalId ?? ''}:${turn.editVersion ?? 0}:${opt.id}`
    return !assistant.appliedOptionKeys.includes(versionedKey)
  })

  const clarification = response?.revision === 'PA-ASSISTANT-2' ? response.clarification : undefined
  const audit = response?.revision === 'PA-ASSISTANT-2' ? response.audit : undefined
  const hasClarification = Boolean(isLatest && clarification && clarification.candidates.length > 0)
  const sources = response ? mapCitationsToSources(response.citations) : []
  const evidenceSteps = (response?.trace ?? []).filter(isSubstantiveStep)
  const showTraceDisclosure = evidenceSteps.length > 0 && !(sources.length > 0 && isNormativeOnlyTrace(evidenceSteps)) && !hasClarification

  const decisionCriticalGap = (() => {
    if (!response || response.gaps.length === 0) return null
    const urgent = response.gaps.find((gap) => !isGenericCorpusGap(gap))
    if (urgent) return formatGapText(urgent)
    const isCritical = response.normativeStatus === 'conflict' || options.some((opt) => opt.requiresAuthorization)
    return isCritical ? formatGapText(response.gaps[0]) : null
  })()

  const assistantState = turn.error
    ? 'error'
    : turn.cancelled
      ? 'stopped'
      : response
        ? 'done'
        : 'streaming'

  const hideRoboticAmbiguousAnswer = hasClarification
    && response
    && /^no se puede determinar/i.test(response.answer.trim())

  return (
    <div className="planning-assistant__turn">
      <Message from="user" layout="bubble" animate={false}>
        <MessageContent className="chatcn-text-14 max-w-[88%] px-3 py-1.5">
          {turn.displayQuestion ?? turn.question}
        </MessageContent>
      </Message>

      <Message
        from="assistant"
        layout="flat"
        state={assistantState}
        latest={isLatest}
        animate={false}
        className="gap-2"
      >
        {turn.error && (
          <MessageError
            kind="generic"
            title="No se pudo completar el análisis"
            description={turn.error}
            retryLabel="Reintentar"
            onRetry={() => assistant.retry(turn.id)}
          />
        )}

        {turn.cancelled && (
          <MessageError
            kind="generic"
            title="Consulta detenida"
            description="Puedes reintentar o ajustar tu pregunta."
            retryLabel="Reintentar"
            onRetry={() => assistant.retry(turn.id)}
          />
        )}

        {!turn.error && !turn.cancelled && !response && (
          <ThinkingIndicator
            active
            variant="timer"
            label="Analizando horario y fuentes"
            delay={80}
            className="chatcn-text-13"
          />
        )}

        {response && (
          <>
            {!hideRoboticAmbiguousAnswer && (
              <MessageContent className="chatcn-text-14 planning-assistant__answer">
                <NormativeMarkdown>{response.answer}</NormativeMarkdown>
              </MessageContent>
            )}

            {hasClarification && clarification && (
              <ClarificationCard
                clarification={clarification}
                disabled={assistant.loading}
                onSelect={(candidate) => assistant.chooseClarification(turn.id, candidate)}
              />
            )}

            {audit && (
              <NormativeAuditCard audit={audit} citations={response.citations} />
            )}

            {primaryOption && (
              <div className="planning-assistant__options" aria-label="Escenarios verificados en CP-SAT">
                <OptionCard
                  turnId={turn.id}
                  option={primaryOption}
                  isCurrentProposal={isCurrentProposal}
                  isApplied={assistant.appliedOptionKeys.includes(`${turn.proposalId ?? ''}:${turn.editVersion ?? 0}:${primaryOption.id}`)}
                  isApplying={assistant.applyingOptionKey === `${turn.id}:${primaryOption.id}`}
                  isAnyApplying={assistant.applyingOptionKey !== null}
                  isLocked={assistant.isLocked}
                  lockReason={assistant.lockReason}
                  canApply={assistant.canApply}
                  onApply={(id, opt) => void assistant.applyOption(id, opt)}
                  onViewSchedule={onMinimize}
                />
                {extraOptions.length > 0 && (
                  <details className="planning-assistant__more-options">
                    <summary className="planning-assistant__more-summary">
                      <ChevronRightIcon className="planning-assistant__more-chevron size-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        {extraOptions.length} {extraOptions.length === 1 ? 'alternativa más' : 'alternativas más'}
                      </span>
                    </summary>
                    <div className="planning-assistant__more-list">
                      {extraOptions.map((option) => (
                        <OptionCard
                          key={option.id}
                          turnId={turn.id}
                          option={option}
                          isCurrentProposal={isCurrentProposal}
                          isApplied={assistant.appliedOptionKeys.includes(`${turn.proposalId ?? ''}:${turn.editVersion ?? 0}:${option.id}`)}
                          isApplying={assistant.applyingOptionKey === `${turn.id}:${option.id}`}
                          isAnyApplying={assistant.applyingOptionKey !== null}
                          isLocked={assistant.isLocked}
                          lockReason={assistant.lockReason}
                          canApply={assistant.canApply}
                          onApply={(id, opt) => void assistant.applyOption(id, opt)}
                          onViewSchedule={onMinimize}
                        />
                      ))}
                    </div>
                  </details>
                )}
              </div>
            )}

            {decisionCriticalGap && <p className="planning-assistant__gap">{decisionCriticalGap}</p>}

            {!hasClarification && (
              <div className="planning-assistant__meta-wrap">
                <div className="planning-assistant__meta-bar">
                  <div className="planning-assistant__meta-left">
                    {sources.length > 0 && (
                      <Sources
                        sources={sources}
                        label={`${sources.length} ${sources.length === 1 ? 'fuente' : 'fuentes'}`}
                        className="planning-assistant__inline-sources"
                      />
                    )}
                    {showTraceDisclosure && (
                      <button
                        type="button"
                        className="planning-assistant__trace-pill"
                        aria-expanded={traceOpen}
                        onClick={() => setTraceOpen((open) => !open)}
                      >
                        <ListTreeIcon className="size-3.5 shrink-0" aria-hidden="true" />
                        <span>{tracePillLabel(evidenceSteps, response)}</span>
                        <ChevronDownIcon
                          className={`size-3 shrink-0 transition-transform duration-150 ${traceOpen ? 'rotate-180' : ''}`}
                          aria-hidden="true"
                        />
                      </button>
                    )}
                  </div>
                  <MessageActions visible={isLatest} className="ms-auto min-h-0">
                    <MessageActionCopy value={response.answer} label="Copiar respuesta" />
                    <MessageAction label="Reintentar" onClick={() => assistant.retry(turn.id)}>
                      <RotateCcwIcon />
                    </MessageAction>
                  </MessageActions>
                </div>

                {traceOpen && showTraceDisclosure && (
                  <Trace density="compact" className="planning-assistant__trace-expanded">
                    {evidenceSteps.map((step, index) => (
                      <TraceStep
                        key={`${step.tool}-${index}`}
                        status="done"
                        icon={traceStepIcon(step)}
                        label={traceToolLabel(step)}
                        detail={step.summary ? `${step.label}: ${step.summary}` : step.label}
                      />
                    ))}
                  </Trace>
                )}
              </div>
            )}

            {isLatest && !assistant.loading && !hasClarification && !hasPendingOptions && response.followUps.length > 0 && (
              <FollowUps
                variant="chips"
                icon="arrow"
                label="Siguientes pasos sugeridos"
                hideLabel
                items={response.followUps.slice(0, 2).map((chip, index) => ({
                  id: String(index),
                  text: typeof chip === 'string' ? chip : chip.label,
                }))}
                onSelect={(label, item) => {
                  const chip = response.followUps[Number(item.id)]
                  void assistant.send(label, 'auto', undefined, undefined, undefined,
                    typeof chip === 'object' ? chip.action : undefined)
                }}
              />
            )}
          </>
        )}
      </Message>
    </div>
  )
}

export function PlanningAssistantPanel({
  academicPeriod,
  assistant,
  inputRef,
  onClearFocusedSection,
  onMinimize,
}: {
  academicPeriod: PlanningPeriod
  assistant: PlanningAssistant
  inputRef: Ref<HTMLTextAreaElement>
  onClearFocusedSection?: () => void
  onMinimize?: () => void
}) {
  const { proposal, focusedSectionId, turns, loading, question, setQuestion, applyError } = assistant
  const coverage = proposal ? academicSectionCoverage(proposal) : null
  const incompleteSections = coverage ? coverage.partial + coverage.pending : 0
  const focusedSection = proposal && focusedSectionId
    ? proposal.sections.find((s) => s.sectionId === focusedSectionId) ?? null
    : null
  const focusedSectionNumber = proposal && focusedSectionId ? academicSectionLabel(proposal, focusedSectionId) : null
  const focusedLabel = focusedSection && focusedSectionNumber
    ? `${formatHumanEntityLabel(focusedSection.courseName)} · Sec. ${focusedSectionNumber}`
    : focusedSectionNumber
      ? `Sección ${focusedSectionNumber}`
      : null
  const focusedShortLabel = focusedSection && focusedSectionNumber
    ? `Sec. ${focusedSectionNumber} · ${formatHumanEntityLabel(focusedSection.courseName)}`
    : focusedLabel

  const quickPrompts: QuickPrompt[] = (() => {
    const prompts: QuickPrompt[] = []
    if (proposal && assistant.reviewObservationsCount > 0) {
      const n = assistant.reviewObservationsCount
      prompts.push({
        label: `Resolver ${n} ${n === 1 ? 'observación' : 'observaciones'} de revisión`,
        question: n === 1
          ? 'Resuelve la observación de revisión docente con mínima perturbación, preservando todas las conformidades ya otorgadas.'
          : `Resuelve en lote las ${n} observaciones de revisión docente con mínima perturbación, preservando todas las conformidades ya otorgadas.`,
        intent: 'auto',
        action: { kind: 'resolve_review' },
        icon: <CpuIcon />,
      })
    }
    if (focusedSectionId && focusedShortLabel) {
      prompts.push({
        label: `Inspeccionar ${focusedShortLabel}`,
        question: `¿Cuál es el estado y bloqueo de la sección ${focusedSectionId}?`,
        intent: 'auto',
        icon: <SearchIcon />,
      })
    }
    if (proposal && incompleteSections > 0) {
      prompts.push({
        label: `Resolver ${incompleteSections} pendientes`,
        question: 'Analiza los pendientes y propón escenarios para completar el horario',
        intent: 'simulate',
        action: { kind: 'diagnose_and_simulate' },
        icon: <CpuIcon />,
      })
      prompts.push({
        label: 'Completar sin usar sábados',
        question: 'Completa el horario sin usar sábados',
        intent: 'auto',
        action: { kind: 'simulate', constraints: ['avoid_saturday'] },
        icon: <SlidersHorizontalIcon />,
      })
      if (prompts.length < 3) {
        prompts.push({
          label: '¿Carga máxima docente?',
          question: '¿Cuál es la carga lectiva máxima para un docente ordinario y cuándo requiere autorización?',
          intent: 'chat',
          icon: <BookOpenIcon />,
        })
      }
    } else {
      if (proposal) {
        prompts.push({
          label: 'Auditar normativa antes de aprobar',
          question: 'Audita la programación contra la normativa antes de aprobar',
          intent: 'auto',
          action: { kind: 'audit' },
          icon: <ShieldCheckIcon />,
        })
      }
      prompts.push(
        {
          label: '¿Carga máxima docente ordinario?',
          question: '¿Cuál es la carga lectiva máxima para un docente ordinario?',
          intent: 'chat',
          action: { kind: 'load_cap', teacherType: 'ordinario' },
          icon: <BookOpenIcon />,
        },
        {
          label: '¿Carga máxima docente contratado?',
          question: '¿Cuál es la carga lectiva máxima para un docente contratado?',
          intent: 'chat',
          action: { kind: 'load_cap', teacherType: 'contratado' },
          icon: <BookOpenIcon />,
        },
        {
          label: '¿Excepciones de horario y carga?',
          question: '¿Qué casos especiales permiten superar el límite de carga lectiva?',
          intent: 'chat',
          action: { kind: 'authorization_rule' },
          icon: <BookOpenIcon />,
        },
      )
    }
    return prompts.slice(0, 3)
  })()

  return (
    <div className="planning-chat">
      <Conversation className="flex-1 min-h-0">
        <ConversationContent
          label="Conversación del asistente de planificación"
          className="gap-3.5 px-3 py-3 pb-8"
        >
          {turns.length === 0 ? (
            <EmptyState
              align="top"
              title={
                proposal && incompleteSections > 0
                  ? `${incompleteSections} ${incompleteSections === 1 ? 'sección pendiente' : 'secciones pendientes'}`
                  : `Asistente de ${academicPeriod}`
              }
              description={
                proposal && incompleteSections > 0
                  ? 'Simula escenarios CP-SAT, aplica restricciones o consulta normativa FISI.'
                  : 'Consulta normativa UNMSM/FISI o genera una propuesta para analizar horarios.'
              }
              suggestions={quickPrompts.map((item) => ({
                label: item.label,
                prompt: item.question,
                icon: item.icon,
              }))}
              onSuggestion={(prompt) => {
                const matched = quickPrompts.find((p) => p.question === prompt || p.label === prompt)
                void assistant.send(matched?.question ?? prompt, matched?.intent ?? 'auto', undefined, undefined, undefined, matched?.action)
              }}
              className="planning-chat__empty-state px-1 pt-2 pb-1"
            >
              <p className="planning-chat__shortcut-hint" aria-hidden="true">
                Esc minimiza · Ctrl+J abre u oculta
              </p>
            </EmptyState>
          ) : (
            turns.map((turn, index) => (
              <AssistantTurnView
                key={turn.id}
                turn={turn}
                isLatest={index === turns.length - 1}
                assistant={assistant}
                onMinimize={onMinimize}
              />
            ))
          )}

          {applyError && (
            <MessageError
              kind="generic"
              title="No se pudo aplicar el escenario"
              description={applyError}
            />
          )}
        </ConversationContent>
        <ScrollToBottom
          when="away"
          className="bottom-2.5"
          label="Ir al final"
          unreadLabel={(n) => `${n > 99 ? '99+' : n} ${n === 1 ? 'nuevo' : 'nuevos'}`}
        />
      </Conversation>

      <div className="planning-chat__composer">
        {focusedSectionId && focusedLabel && (
          <div className="planning-chat__context-bar" data-slot="context-chip">
            <span className="planning-chat__context-chip">
              <SearchIcon className="size-3 shrink-0 text-chatcn-fg-subtle" aria-hidden="true" />
              <span className="truncate">En foco: {focusedLabel}</span>
              {onClearFocusedSection && (
                <button
                  type="button"
                  className="planning-chat__context-dismiss"
                  aria-label="Quitar sección en foco"
                  title="Quitar sección en foco"
                  onClick={onClearFocusedSection}
                >
                  <XIcon className="size-3" aria-hidden="true" />
                </button>
              )}
            </span>
          </div>
        )}
        <PromptInput
          variant="minimal"
          value={question}
          onValueChange={setQuestion}
          status={loading ? 'streaming' : 'idle'}
          onStop={assistant.cancel}
          onSubmit={({ text }) => {
            void assistant.send(text)
          }}
        >
          <PromptInputTextarea
            ref={inputRef}
            id="planning-assistant-input"
            aria-label="Pregunta o restricción para el asistente"
            maxLength={500}
            placeholder={
              focusedShortLabel
                ? `Pregunta sobre ${focusedShortLabel}…`
                : proposal && incompleteSections > 0
                  ? 'Escribe restricciones (ej. «sin sábados») o dudas…'
                  : 'Pregunta sobre horarios o normativa FISI…'
            }
          />
          <PromptInputSubmit
            size="sm"
            onClickCapture={(event) => {
              if (loading && event.detail > 1) event.stopPropagation()
            }}
            labels={{
              send: 'Enviar consulta',
              stop: 'Detener análisis',
              submitting: 'Analizando',
            }}
          />
        </PromptInput>
      </div>
    </div>
  )
}
