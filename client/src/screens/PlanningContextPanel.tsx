import { useRef } from 'react'
import { Button } from '@/components/ui/chatcn/button'
import { RotateCcwIcon } from '@/lib/chatcn-icons'
import { academicSectionCoverage, type PlanningPeriod } from '../data/academicScheduling'
import { MiniChat, type MiniChatStatus } from '../components/ui/MiniChat'
import { PlanningAssistantPanel } from './PlanningAssistantPanel'
import type { PlanningAssistant } from './usePlanningAssistant'
import './PlanningContextPanel.css'

interface PlanningContextPanelProps {
  academicPeriod: PlanningPeriod
  assistant: PlanningAssistant
  display: 'closed' | 'window' | 'pill'
  inspectorDocked?: boolean
  onClearFocusedSection?: () => void
  onMinimize: () => void
  onRestore: () => void
  onClose: () => void
}

export function PlanningContextPanel({
  academicPeriod,
  assistant,
  display,
  inspectorDocked = false,
  onClearFocusedSection,
  onMinimize,
  onRestore,
  onClose,
}: PlanningContextPanelProps) {
  const inputRef = useRef<HTMLTextAreaElement>(null)

  const coverage = assistant.proposal ? academicSectionCoverage(assistant.proposal) : null
  const incomplete = coverage ? coverage.partial + coverage.pending : 0
  const contextStatus = assistant.proposal
    ? incomplete > 0
      ? `${incomplete} pend.`
      : 'Completo'
    : null
  const contextTone = assistant.proposal ? (incomplete > 0 ? 'warn' : 'ok') : 'neutral'

  const latestTurn = assistant.turns.at(-1)
  const status: MiniChatStatus = assistant.loading
    ? 'submitted'
    : latestTurn?.error
      ? 'error'
      : 'ready'

  const lastAnswerLine = latestTurn?.response?.answer
    .split('\n')
    .map((line) => line.replace(/[*_`#]/g, '').trim())
    .filter(Boolean)
    .at(-1)

  const pillText = assistant.loading
    ? 'Analizando…'
    : latestTurn?.error
      ? 'No se pudo responder'
      : latestTurn?.cancelled
        ? 'Consulta detenida'
        : lastAnswerLine || 'Asistente de planificación'

  return (
    <MiniChat
      title="Asistente"
      accessibleTitle="asistente de planificación"
      status={status}
      pillText={pillText}
      avoidRightEdge={inspectorDocked}
      hidden={display === 'closed'}
      collapsed={display === 'pill'}
      onCollapsedChange={(next) => (next ? onMinimize() : onRestore())}
      onClose={onClose}
      inputRef={inputRef}
      windowId="planning-assistant-window"
      titleId="planning-assistant-title"
      bodyId="planning-chat-body"
      className="planning-copilot"
      pillClassName="planning-copilot__pill"
      headerBadge={
        <span className="planning-copilot__context-pill" data-tone={contextTone}>
          {contextTone !== 'neutral' && <span className="planning-copilot__context-dot" aria-hidden="true" />}
          <span className="planning-copilot__context-period">{academicPeriod}</span>
          {contextStatus && (
            <>
              <span className="planning-copilot__context-sep" aria-hidden="true">·</span>
              <span>{contextStatus}</span>
            </>
          )}
        </span>
      }
      headerActions={
        assistant.turns.length > 0 ? (
          <Button
            variant="ghost"
            size="icon-sm"
            type="button"
            aria-label="Nueva conversación"
            title="Nueva conversación"
            onClick={assistant.clear}
          >
            <RotateCcwIcon aria-hidden="true" />
          </Button>
        ) : null
      }
      labels={{
        moveBar: 'Arrastra o usa las flechas para mover',
        minimize: 'Minimizar asistente',
        close: 'Cerrar asistente',
        openPrefix: 'Abrir',
        answering: 'Analizando…',
        failed: 'No se pudo responder',
        tryAgain: 'Reintentar',
      }}
    >
      <PlanningAssistantPanel
        academicPeriod={academicPeriod}
        assistant={assistant}
        inputRef={inputRef}
        onClearFocusedSection={onClearFocusedSection}
        onMinimize={onMinimize}
      />
    </MiniChat>
  )
}
