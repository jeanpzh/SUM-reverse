import { useCallback, useEffect, useRef, useState } from 'react'
import {
  fetchAcademicAssistantTurn,
  type AcademicAdvisorPatch,
  type AcademicAssistantClarification,
  type AcademicAssistantConversationContext,
  type AcademicAssistantOption,
  type AcademicAssistantRequest,
  type AcademicAssistantResponse,
  type AcademicAssistantReviewContext,
  type AcademicProposal,
  type AcademicTeacherReview,
  type PlanningPeriod,
} from '../data/academicScheduling'

import { buildDisambiguatedQuestion, formatHumanEntityLabel } from '../data/miniChatLogic'

export interface AssistantTurn {
  id: number
  question: string
  /** Clean display label for the user bubble when disambiguating a candidate. */
  displayQuestion?: string
  intent: NonNullable<AcademicAssistantRequest['intent']>
  action?: AcademicAssistantRequest['action']
  proposalId?: string
  editVersion?: number
  response?: AcademicAssistantResponse
  error?: string
  cancelled?: boolean
}

export interface UsePlanningAssistantOptions {
  academicPeriod: PlanningPeriod
  proposal: AcademicProposal | null
  review?: AcademicTeacherReview
  focusedSectionId: string | null
  isLocked: boolean
  lockReason?: string
  onApplyPatches?: (patches: AcademicAdvisorPatch[]) => Promise<boolean | void> | boolean | void
}

function todayIso(): string {
  const now = new Date()
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function latestConversationContext(
  turns: readonly AssistantTurn[],
  proposalId: string | undefined,
  excludeTurnId?: number,
): AcademicAssistantConversationContext | undefined {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]
    if (!turn || turn.id === excludeTurnId || !turn.response) continue
    if (turn.response.revision !== 'PA-ASSISTANT-2' || !turn.response.context) continue
    if (proposalId !== undefined && turn.proposalId !== undefined && turn.proposalId !== proposalId) continue
    const ctx = turn.response.context
    if (
      (ctx.focusedEntities?.length ?? 0) > 0
      || (ctx.lastOptionIds?.length ?? 0) > 0
      || (ctx.activeConstraints?.length ?? 0) > 0
    ) {
      return ctx
    }
  }
  return undefined
}

function buildReviewContext(review?: AcademicTeacherReview): AcademicAssistantReviewContext | undefined {
  if (!review || review.round < 1) return undefined
  const observations = review.teachers
    .filter((t) => t.status === 'changes-requested' && t.observation.trim().length > 0)
    .map((t) => ({ teacherId: t.teacherId, observation: t.observation.trim() }))
  const conformingTeacherIds = review.teachers
    .filter((t) => t.status === 'conformity')
    .map((t) => t.teacherId)
  return { round: review.round, observations, conformingTeacherIds }
}

export function usePlanningAssistant({
  academicPeriod,
  proposal,
  review,
  focusedSectionId,
  isLocked,
  lockReason,
  onApplyPatches,
}: UsePlanningAssistantOptions) {
  const [question, setQuestion] = useState('')
  const [turns, setTurns] = useState<AssistantTurn[]>([])
  const [loading, setLoading] = useState(false)
  const [applyingOptionKey, setApplyingOptionKey] = useState<string | null>(null)
  const [appliedOptionKeys, setAppliedOptionKeys] = useState<string[]>([])
  const [applyError, setApplyError] = useState<string | null>(null)

  const controllerRef = useRef<AbortController | null>(null)
  const nextIdRef = useRef(1)
  const turnsRef = useRef<AssistantTurn[]>([])

  useEffect(() => {
    turnsRef.current = turns
  }, [turns])

  useEffect(() => () => controllerRef.current?.abort(), [])

  const cancel = useCallback(() => {
    controllerRef.current?.abort()
  }, [])

  const clear = useCallback(() => {
    controllerRef.current?.abort()
    setLoading(false)
    setQuestion('')
    setTurns([])
    setApplyError(null)
  }, [])

  const send = useCallback(
    async (
      rawQuestion?: string,
      intent: NonNullable<AcademicAssistantRequest['intent']> = 'auto',
      replaceTurnId?: number,
      contextOverride?: AcademicAssistantConversationContext,
      displayQuestion?: string,
      action?: AcademicAssistantRequest['action'],
    ) => {
      const text = (rawQuestion ?? question).trim()
      if (!text) return

      controllerRef.current?.abort()
      const controller = new AbortController()
      controllerRef.current = controller
      setApplyError(null)

      const proposalId = proposal?.proposalId
      const editVersion = proposal ? (proposal.editVersion ?? 0) : undefined

      const previousTurns = turnsRef.current
        .filter((item) => item.id !== replaceTurnId && item.response)
        .slice(-3)
        .flatMap((item) => [
          { role: 'user' as const, text: item.question.slice(0, 300) },
          { role: 'assistant' as const, text: item.response!.answer.replace(/\s+/g, ' ').trim().slice(0, 400) },
        ])

      const context = contextOverride ?? latestConversationContext(turnsRef.current, proposalId, replaceTurnId)
      const reviewContext = proposalId !== undefined ? buildReviewContext(review) : undefined

      const request: AcademicAssistantRequest = {
        question: text,
        intent,
        ...(action ? { action } : {}),
        ...(proposalId !== undefined ? { proposalId, expectedEditVersion: editVersion } : {}),
        ...(focusedSectionId ? { focusedSectionId } : {}),
        normativeScope: {
          facultyId: 'FISI',
          academicPeriod,
          asOf: todayIso(),
          teacherType: 'unknown',
        },
        ...(context ? { context } : {}),
        ...(reviewContext ? { reviewContext } : {}),
        ...(previousTurns.length > 0 ? { previousTurns } : {}),
      }

      const id = replaceTurnId ?? nextIdRef.current++
      setTurns((current) => {
        const nextEntry: AssistantTurn = {
          id,
          question: text,
          ...(displayQuestion ? { displayQuestion } : {}),
          intent,
          ...(action ? { action } : {}),
          proposalId,
          editVersion,
        }
        if (replaceTurnId !== undefined) {
          return current.map((item) => (item.id === replaceTurnId ? nextEntry : item))
        }
        return [...current, nextEntry]
      })
      if (rawQuestion === undefined || text === question.trim()) setQuestion('')
      setLoading(true)

      try {
        const response = await fetchAcademicAssistantTurn(request, globalThis.fetch, controller.signal)
        if (controller.signal.aborted) return
        setTurns((current) => current.map((item) => (item.id === id ? { ...item, response } : item)))
      } catch (error) {
        if (controller.signal.aborted) {
          setTurns((current) => current.map((item) => (item.id === id ? { ...item, cancelled: true } : item)))
          return
        }
        const message = error instanceof Error ? error.message : 'No se pudo completar el análisis del asistente.'
        setTurns((current) => current.map((item) => (item.id === id ? { ...item, error: message } : item)))
      } finally {
        if (controllerRef.current === controller) {
          controllerRef.current = null
          setLoading(false)
        }
      }
    },
    [academicPeriod, focusedSectionId, proposal, question, review],
  )

  const reviewObservationsCount = buildReviewContext(review)?.observations.length ?? 0

  const resolveReviewObservations = useCallback(() => {
    if (loading) return
    const rc = buildReviewContext(review)
    if (!rc || rc.observations.length === 0) return
    const n = rc.observations.length
    const prompt = n === 1
      ? 'Resuelve la observación de revisión docente con mínima perturbación, preservando todas las conformidades ya otorgadas.'
      : `Resuelve en lote las ${n} observaciones de revisión docente con mínima perturbación, preservando todas las conformidades ya otorgadas.`
    void send(prompt, 'auto', undefined, undefined, undefined, { kind: 'resolve_review' })
  }, [loading, review, send])

  const auditForApproval = useCallback(() => {
    if (loading || !proposal) return
    void send('Audita la programación contra la normativa antes de aprobar', 'auto', undefined, undefined, undefined, { kind: 'audit' })
  }, [loading, proposal, send])

  const diagnose = useCallback(() => {
    if (loading) return
    const pendingCount = proposal?.pending.length ?? 0
    const prompt = pendingCount > 0
      ? 'Analiza los pendientes y propón escenarios para completar el horario'
      : 'Analiza el estado actual del horario'
    void send(prompt, pendingCount > 0 ? 'simulate' : 'diagnose')
  }, [loading, proposal, send])

  const chooseClarification = useCallback(
    (turnId: number, candidate: AcademicAssistantClarification['candidates'][number]) => {
      const sourceTurn = turnsRef.current.find((item) => item.id === turnId)
      const baseContext = sourceTurn?.response?.revision === 'PA-ASSISTANT-2'
        ? sourceTurn.response.context
        : latestConversationContext(turnsRef.current, proposal?.proposalId)
      const remaining = (baseContext?.focusedEntities ?? []).filter(
        (entity) => !(entity.kind === candidate.kind && entity.id === candidate.id),
      )
      const nextContext: AcademicAssistantConversationContext = {
        ...baseContext,
        focusedEntities: [{ kind: candidate.kind, id: candidate.id }, ...remaining].slice(0, 8),
      }
      const nextQuestion = sourceTurn
        ? buildDisambiguatedQuestion(sourceTurn.question, candidate.label)
        : candidate.label
      void send(nextQuestion, 'auto', undefined, nextContext, formatHumanEntityLabel(candidate.label))
    },
    [proposal?.proposalId, send],
  )

  const retry = useCallback(
    (turnId: number) => {
      const target = turnsRef.current.find((item) => item.id === turnId)
      if (!target) return
      void send(target.question, target.intent, turnId, undefined, target.displayQuestion, target.action)
    },
    [send],
  )

  const applyOption = useCallback(
    async (turnId: number, option: AcademicAssistantOption) => {
      if (!proposal || !onApplyPatches || isLocked || applyingOptionKey || option.patches.length === 0) return
      const turn = turnsRef.current.find((item) => item.id === turnId)
      const currentVersion = proposal.editVersion ?? 0
      if (!turn || turn.proposalId !== proposal.proposalId || turn.editVersion !== currentVersion) return

      const uiKey = `${turnId}:${option.id}`
      const versionedKey = `${proposal.proposalId}:${currentVersion}:${option.id}`
      setApplyingOptionKey(uiKey)
      setApplyError(null)
      try {
        const applied = await onApplyPatches(option.patches)
        if (applied !== false) {
          setAppliedOptionKeys((prev) => (prev.includes(versionedKey) ? prev : [...prev, versionedKey]))
        }
      } catch (error) {
        setApplyError(error instanceof Error ? error.message : 'No se pudo aplicar el escenario seleccionado.')
      } finally {
        setApplyingOptionKey(null)
      }
    },
    [applyingOptionKey, isLocked, onApplyPatches, proposal],
  )

  return {
    question,
    setQuestion,
    turns,
    loading,
    applyingOptionKey,
    appliedOptionKeys,
    applyError,
    isLocked,
    lockReason,
    proposal,
    focusedSectionId,
    reviewObservationsCount,
    canApply: Boolean(onApplyPatches),
    send,
    diagnose,
    resolveReviewObservations,
    auditForApproval,
    chooseClarification,
    retry,
    applyOption,
    cancel,
    clear,
  }
}

export type PlanningAssistant = ReturnType<typeof usePlanningAssistant>
