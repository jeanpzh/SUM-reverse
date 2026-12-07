import { EnrollmentCalendarPanel } from '../components/EnrollmentCalendarPanel'
import { AcademicRequirementsPanel } from '../components/AcademicRequirementsPanel'
import { PreEnrollmentPanel } from '../components/PreEnrollmentPanel'
import { SectionPickerDialog } from '../components/SectionPickerDialog'
import { SumAlertDialog } from '../components/SumAlertDialog'
import { SumEnrollmentNotices, SumEnrollmentTable } from '../components/SumEnrollmentTable'
import { chooseSection, removeChoice } from '../data/sumEnrollmentTable'
import { Outlet, useChildMatches, useNavigate } from '@tanstack/react-router'
import { useState, useEffect, useCallback, useRef, useSyncExternalStore } from 'react'
import { PageTitle, StudentSummary } from '../components/Common'
import { createMatriculaRegularApi } from '../data/matriculaRegular'
import type { MatriculaRegularContext } from '../data/matriculaRegular'
import {
  createSubmissionFlow,
  INTENT_KEY_PREFIX,
  restoreIntent,
} from '../data/matriculaRegularRecovery'
import type { KeyValueStorage, PendingIntent, UncertainReason } from '../data/matriculaRegularRecovery'
import { formatOutcomeCauses } from '../data/enrollmentResultDialog'
import { REPORT_ROUTE_PATH, reportLinkFromOutcome } from '../data/regularEnrollmentReport'
import { getLocalProfileActivation, localProfileSessionStore } from '../data/client'
import { fetchIntentionImport } from '../data/prematricula-intention'
import type { E2Identity } from '../data/prematricula'
import type { E3ImportIssue } from '../../../shared/matricula-intention-import.mjs'
import type {
  MatriculaRegularChoice,
  MatriculaRegularEnvelope,
  MatriculaRegularId,
  MatriculaRegularOutcome,
  MatriculaRegularSession,
} from '../../../shared/matricula-regular.mjs'
import './RegularEnrollment.css'

type Notice = { tone: 'info' | 'warning'; message: string }
type UncertainReasonView = UncertainReason | 'conflict' | 'restored'
interface UncertainState {
  intent: PendingIntent
  reason: UncertainReasonView
  lookup: 'none' | 'unknown' | 'error'
  persisted: boolean
}
type SubmissionPhase = 'idle' | 'submitting' | 'uncertain'

const UNCERTAIN_MESSAGES: Record<UncertainReasonView, string> = {
  network: 'No se recibió respuesta de la API local; la solicitud pudo o no haberse procesado.',
  aborted: 'El envío se interrumpió antes de recibir respuesta; la solicitud pudo o no haberse procesado.',
  protocol: 'La respuesta de la API local no pudo interpretarse según el contrato.',
  'local-failure': 'La API local informó un fallo interno antes de confirmar el resultado.',
  'http-unrecognized': 'La API local respondió con un error no reconocido por el contrato.',
  uncorrelated: 'La respuesta recibida no corresponde a esta solicitud (selección o revisión distintas) y no se presenta como resultado.',
  conflict: 'La API local detectó la misma identidad con un contenido distinto; se conserva la solicitud original.',
  restored: 'Se recuperó una solicitud de esta ejecución cuya respuesta no se confirmó antes de recargar la pantalla.',
}

const LOOKUP_MESSAGES = {
  unknown: 'Aún no hay un resultado publicado para esta solicitud en esta ejecución. Esto no confirma que no haya sido recibida: puede estar en cola.',
  error: 'No se pudo consultar el resultado. La solicitud sigue sin confirmarse.',
} as const

interface DefinitiveHandling { message: string; resetSession: boolean; resetSelection: boolean }

const DEFINITIVE_HANDLING: Record<string, DefinitiveHandling> = {
  INVALID_REQUEST: { message: 'La API local rechazó el formato de la solicitud (error de protocolo, no un rechazo académico). No se registró nada.', resetSession: false, resetSelection: false },
  ACTOR_NOT_FOUND: { message: 'El actor no existe en el catálogo sintético de esta ejecución. No se registró nada.', resetSession: true, resetSelection: true },
  CHOICE_NOT_FOUND: { message: 'Alguna asignatura o sección elegida no existe en el catálogo de esta ejecución. No se registró nada; vuelva a elegir.', resetSession: false, resetSelection: true },
  SESSION_NOT_FOUND: { message: 'La sesión local ya no existe. No se registró nada; inicie sesión de nuevo y vuelva a elegir.', resetSession: true, resetSelection: true },
  SESSION_EXPIRED: { message: 'La sesión local venció antes de registrar la solicitud. No se registró nada; inicie sesión de nuevo y vuelva a elegir.', resetSession: true, resetSelection: true },
  SESSION_CONTEXT_MISMATCH: { message: 'La sesión local no corresponde a este actor o ejecución. No se registró nada; inicie sesión de nuevo.', resetSession: true, resetSelection: true },
  PROFILE_CHANGED: { message: 'El perfil académico cambió desde que se cargó el contexto. No se registró nada; se actualizó el contexto, vuelva a elegir.', resetSession: false, resetSelection: true },
}

const RUN_RESET_MESSAGE = 'La ejecución local cambió (reinicio del entorno). Se descartó la solicitud pendiente sin reenviarla; vuelva a ingresar y elegir.'

const INTENTION_ISSUE_MESSAGES: Record<E3ImportIssue['code'], string> = {
  SCOPE_MISMATCH: 'La intención pertenece a otro periodo, escuela o plan de estudios.',
  PUBLICATION_UNAVAILABLE: 'La publicación de origen ya no está disponible.',
  COURSE_UNAVAILABLE: 'La asignatura no está disponible en la oferta activa.',
  SECTION_UNMAPPED: 'No se encontró una sección de destino asociada.',
  AMBIGUOUS_MAPPING: 'Hay más de una sección de destino posible.',
  SCHEDULE_CHANGED: 'El horario de la sección cambió; requiere elección manual.',
  SECTION_FULL: 'La sección de destino no tiene vacantes aparentes; requiere elección manual.',
  ACADEMIC_PENDING: 'La configuración académica requiere revisión; requiere elección manual.',
}

function browserStorage(): KeyValueStorage | null {
  try {
    return globalThis.sessionStorage ?? null
  } catch {
    return null
  }
}

function preserveLateIntent(storage: KeyValueStorage | null, key: string, value: string | null) {
  if (value === null || storage === null) return
  try { storage.setItem(key, value) } catch { /* storage may be unavailable; the current flow reports that limitation */ }
}

/** Route component: the report route is a child of this path, so the registration screen yields to the Outlet. */
export function RegularEnrollment() {
  const childMatches = useChildMatches()
  if (childMatches.length > 0) return <Outlet />
  if (getLocalProfileActivation() !== 'synthetic-actors') {
    return <section className="route-status" role="status"><h2>Matrícula regular local no disponible</h2>
      <p>Esta demostración solo está disponible con el perfil sintético local activado.</p></section>
  }
  return <LocalProfileEnrollmentScreen />
}

/** L-10: delay of the success alert before the automatic redirect (observed redirect, unmeasured delay). */
const SUCCESS_REDIRECT_MS = 2000

function LocalProfileEnrollmentScreen() {
  const snapshot = useSyncExternalStore(localProfileSessionStore.subscribe,
    localProfileSessionStore.getSnapshot, localProfileSessionStore.getSnapshot)
  const localStatus = snapshot.status
  const profileRunId = snapshot.status === 'active' ? snapshot.runId : null
  const profileActorId = snapshot.status === 'active' ? snapshot.actorId : null
  const profileSessionId = snapshot.status === 'active' ? snapshot.sessionId : null
  const profileGeneration = snapshot.generation
  const [contextEnvelope, setContextEnvelope] = useState<MatriculaRegularEnvelope<MatriculaRegularContext> | null>(null)
  const [contextRevision, setContextRevision] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selectedChoices, setSelectedChoices] = useState<MatriculaRegularChoice[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [lookupBusy, setLookupBusy] = useState(false)
  const [uncertain, setUncertain] = useState<UncertainState | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [resultOutcome, setResultOutcome] = useState<MatriculaRegularOutcome | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [pickerCourseId, setPickerCourseId] = useState<MatriculaRegularId | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [intentionImportBusy, setIntentionImportBusy] = useState(false)
  const [intentionImportNotice, setIntentionImportNotice] = useState<Notice | null>(null)
  const [intentionImportIssues, setIntentionImportIssues] = useState<E3ImportIssue[]>([])
  const [pendingIntentionImport, setPendingIntentionImport] = useState<{
    selection: MatriculaRegularChoice[]
    issues: E3ImportIssue[]
  } | null>(null)
  const [storage] = useState(browserStorage)
  const [flow] = useState(() => createSubmissionFlow({ api: createMatriculaRegularApi({ mode: 'local', publicAccess: import.meta.env.VITE_SUM_SIMULATOR === '1' }), storage }))
  const navigate = useNavigate()
  const submitControllerRef = useRef<AbortController | null>(null)
  const intentionImportControllerRef = useRef<AbortController | null>(null)
  const intentionImportTokenRef = useRef(0)
  const intentionImportIdentityRef = useRef<{ runId: string; actorId: string; sessionId: string; generation: number } | null>(null)
  const selectedChoicesRef = useRef(selectedChoices)
  const contextEnvelopeRef = useRef(contextEnvelope)
  const redirectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const uncertainRef = useRef<UncertainState | null>(null)
  const registerHeadingRef = useRef<HTMLHeadingElement>(null)
  const submitButtonRef = useRef<HTMLButtonElement>(null)
  const updateUncertain = useCallback((value: UncertainState | null) => {
    uncertainRef.current = value
    setUncertain(value)
  }, [])
  const invalidateIntentionImport = useCallback(() => {
    intentionImportTokenRef.current += 1
    intentionImportControllerRef.current?.abort()
    setPendingIntentionImport(null)
    intentionImportControllerRef.current = null
    intentionImportIdentityRef.current = null
    setIntentionImportBusy(false)
  }, [])
  const updateSelectedChoices = useCallback((choices: MatriculaRegularChoice[]) => {
    selectedChoicesRef.current = choices
    setSelectedChoices(choices)
  }, [])

  useEffect(() => localProfileSessionStore.subscribe(() => {
    const current = localProfileSessionStore.getSnapshot()
    const importIdentity = intentionImportIdentityRef.current
    if (importIdentity && (current.status !== 'active' || current.runId !== importIdentity.runId
      || current.actorId !== importIdentity.actorId || current.sessionId !== importIdentity.sessionId
      || current.generation !== importIdentity.generation)) invalidateIntentionImport()
    if (current.status === 'expired') {
      invalidateIntentionImport()
      updateSelectedChoices([])
    }
  }), [invalidateIntentionImport, updateSelectedChoices])

  useEffect(() => {
    if (localStatus !== 'active' || !profileRunId || !profileActorId || !profileSessionId) {
      return
    }
    const identity = { runId: profileRunId, actorId: profileActorId, sessionId: profileSessionId }
    const controller = new AbortController()
    localProfileSessionStore.read('matriculaInfo', { signal: controller.signal })
      .then(({ data }) => {
        if (controller.signal.aborted) return
        const context = data.payload
        if (context.actorId !== profileActorId) {
          throw new Error('El contexto no corresponde al perfil activo.')
        }
        invalidateIntentionImport()
        setIntentionImportIssues([])
        const envelope = { runId: profileRunId, data: context }
        if (context.eligibility.state !== 'eligible' || !context.preEnrollmentComplete || !context.offerKnown) {
          invalidateIntentionImport()
          updateSelectedChoices([])
        }
        if (!flow.isBusy()) {
          const restored = restoreIntent(storage, { runId: identity.runId, actorId: identity.actorId })
          if (restored.kind === 'restored' && uncertainRef.current?.intent.requestId !== restored.intent.requestId) {
            updateUncertain({ intent: restored.intent, reason: 'restored', lookup: 'none', persisted: true })
          } else if (restored.kind === 'reset') {
            updateUncertain(null)
            invalidateIntentionImport()
            updateSelectedChoices([])
            setNotice({ tone: 'warning', message: RUN_RESET_MESSAGE })
          }
        }
        contextEnvelopeRef.current = envelope
        setContextEnvelope(envelope)
        setError(null)
        setLoading(false)
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return
        setLoading(false)
        setError(failure instanceof Error ? failure.message : 'No se pudo cargar el contexto local.')
      })
    return () => controller.abort()
  }, [localStatus, profileRunId, profileActorId, profileSessionId, profileGeneration, contextRevision, flow, storage, updateUncertain, updateSelectedChoices, invalidateIntentionImport])

  useEffect(() => () => {
    submitControllerRef.current?.abort()
    intentionImportTokenRef.current += 1
    intentionImportControllerRef.current?.abort()
    if (redirectTimerRef.current !== null) clearTimeout(redirectTimerRef.current)
  }, [])

  const session: MatriculaRegularSession | null = snapshot.status === 'active' || snapshot.status === 'expired'
    ? { runId: snapshot.runId, actorId: snapshot.actorId, sessionId: snapshot.sessionId,
      startedAt: snapshot.startedAt, expiresAt: snapshot.expiresAt }
    : null

  /** V-07: success alert + automatic redirect; rejection opens the error alert (L-08); pending keeps a notice. */
  const showOutcome = (outcome: MatriculaRegularOutcome) => {
    setResultOutcome(outcome)
    if (outcome.state === 'configuration-pending') {
      setNotice({ tone: 'warning', message: 'La solicitud requiere configuración local y no se presenta como matrícula.' })
      return
    }
    const current = localProfileSessionStore.getSnapshot()
    if (outcome.state === 'accepted' && current.status !== 'active') {
      setNotice({ tone: 'info', message: 'La solicitud fue aceptada. Inicie sesión de nuevo para consultar su reporte de matrícula.' })
      return
    }
    setDialogOpen(true)
    if (outcome.state !== 'accepted' || current.status !== 'active') return
    const link = reportLinkFromOutcome(outcome, current.runId)
    redirectTimerRef.current = setTimeout(() => {
      redirectTimerRef.current = null
      setDialogOpen(false)
      if (!link) {
        setNotice({ tone: 'warning', message: 'No se pudo construir un enlace local válido al reporte.' })
        return
      }
      // L-07: in SUM the redirect is a new page and resets the 15-minute timer (V-07 → V-08).
      void localProfileSessionStore.renew()
      void navigate({ to: REPORT_ROUTE_PATH, params: { enrollmentId: link.enrollmentId }, search: link.search })
    }, SUCCESS_REDIRECT_MS)
  }

  const handleSubmit = async () => {
    if (snapshot.status !== 'active' || !contextEnvelope || submitting || flow.isBusy() || uncertainRef.current) return
    if (!selectedChoices.length || contextEnvelope.data.eligibility.state !== 'eligible') return
    invalidateIntentionImport()
    const generation = snapshot.generation
    const controller = new AbortController()
    submitControllerRef.current = controller
    setNotice(null)
    setSubmitting(true)
    const attemptPromise = flow.submit({ runId: snapshot.runId, actorId: snapshot.actorId, sessionId: snapshot.sessionId,
      profileRevision: contextEnvelope.data.profileRevision, selection: selectedChoices, signal: controller.signal })
    const intentKey = `${INTENT_KEY_PREFIX}${snapshot.runId}:${snapshot.actorId}`
    const serializedIntent = storage?.getItem(intentKey) ?? null
    const attempt = await attemptPromise
    if (localProfileSessionStore.getSnapshot().generation !== generation) {
      preserveLateIntent(storage, intentKey, serializedIntent)
      return
    }
    if (controller.signal.aborted) return
    setSubmitting(false)
    if (attempt.result.kind === 'outcome') {
      updateUncertain(null)
      showOutcome(attempt.result.outcome)
    } else if (attempt.result.kind === 'run-changed') {
      localProfileSessionStore.markRunChanged()
    } else if (attempt.result.kind === 'definitive') {
      updateUncertain(null)
      setNotice({ tone: 'warning', message: DEFINITIVE_HANDLING[attempt.result.code]?.message ?? `La API local respondió ${attempt.result.code}.` })
      if (attempt.result.code === 'SESSION_EXPIRED') localProfileSessionStore.markExpired()
      if (attempt.result.status === 401 || attempt.result.status === 403) localProfileSessionStore.markAccessExpired()
    } else {
      updateUncertain({ intent: attempt.intent, reason: attempt.result.kind === 'conflict' ? 'conflict' : attempt.result.reason,
        lookup: 'none', persisted: attempt.persisted })
    }
  }

  const handleLoadIntention = async () => {
    const current = localProfileSessionStore.getSnapshot()
    const configAllowsImport = import.meta.env.VITE_SUM_SIMULATOR !== '1'
      && import.meta.env.VITE_SUM_ACADEMIC_SCHEDULING === '1'
      && import.meta.env.VITE_SUM_DATA_MODE === 'local'
      && import.meta.env.VITE_SUM_API_BASE_URL === '/api'
      && import.meta.env.VITE_SUM_DEVTOOLS === '1'
    if (!configAllowsImport || current.status !== 'active' || !contextEnvelope || intentionImportBusy
      || submitting || lookupBusy || uncertainRef.current || resultOutcome !== null || dialogOpen || confirmOpen
      || contextEnvelope.data.eligibility.state !== 'eligible'
      || !['SYN-SIS-A', 'SYN-SIS-B'].includes(current.actorId)) return

    invalidateIntentionImport()
    const token = ++intentionImportTokenRef.current
    const controller = new AbortController()
    intentionImportControllerRef.current = controller
    const identity: E2Identity = { runId: current.runId, actorId: current.actorId as E2Identity['actorId'], sessionId: current.sessionId }
    const generation = current.generation
    intentionImportIdentityRef.current = { ...identity, generation }
    const profileRevision = contextEnvelope.data.profileRevision
    const contextAtStart = contextEnvelope
    const selectionAtStart = JSON.stringify(selectedChoicesRef.current
      .map(({ courseId, sectionId }) => [courseId, sectionId]).sort(([a], [b]) => a.localeCompare(b)))
    const requestIsCurrent = () => {
      const latest = localProfileSessionStore.getSnapshot()
      const latestSelection = JSON.stringify(selectedChoicesRef.current
        .map(({ courseId, sectionId }) => [courseId, sectionId]).sort(([a], [b]) => a.localeCompare(b)))
      return !controller.signal.aborted && token === intentionImportTokenRef.current && latest.status === 'active'
        && latest.generation === generation && latest.runId === identity.runId && latest.actorId === identity.actorId
        && latest.sessionId === identity.sessionId && latestSelection === selectionAtStart
        && contextEnvelopeRef.current === contextAtStart && contextEnvelopeRef.current?.data.profileRevision === profileRevision
    }
    setIntentionImportBusy(true)
    setIntentionImportNotice(null)
    setIntentionImportIssues([])
    try {
      const result = await fetchIntentionImport(identity, fetch, controller.signal)
      if (!requestIsCurrent()) return
      if (result.profileRevision !== profileRevision) {
        throw new Error('La intención trasladada pertenece a otra revisión de perfil; se conserva la selección actual.')
      }
      if (!result.selection.length) {
        setIntentionImportNotice({ tone: 'info', message: result.intention
          ? 'La intención no contiene secciones trasladables. Se conserva la selección actual.'
          : 'No hay una intención registrada para este perfil. Se conserva la selección actual.' })
        setIntentionImportIssues(result.issues)
        return
      }
      const offeredCourses = new Map(contextEnvelope.data.offer.map((course) => [course.courseId, course]))
      if (result.intention?.academicPeriod !== contextEnvelope.data.scope.period) {
        throw new Error('La intención pertenece a otro periodo; se conserva la selección actual.')
      }
      const choicesExist = result.selection.every((choice) => offeredCourses.get(choice.courseId)?.sections
        .some((section) => section.sectionId === choice.sectionId))
      if (!choicesExist) throw new Error('La respuesta incluye cursos o secciones que no están en la oferta activa; se conserva la selección actual.')
      if (!requestIsCurrent()) return
      if (selectedChoicesRef.current.length > 0) {
        setPendingIntentionImport({ selection: result.selection, issues: result.issues })
        return
      }
      updateSelectedChoices(result.selection)
      setIntentionImportIssues(result.issues)
      setIntentionImportNotice({ tone: 'info', message: `Se cargaron ${result.selection.length} sección(es) compatibles de la intención. Revisa la selección antes de continuar.` })
    } catch (failure) {
      if (requestIsCurrent()) {
        setIntentionImportNotice({ tone: 'warning', message: failure instanceof Error ? failure.message : 'No se pudo cargar la intención local.' })
      }
    } finally {
      if (token === intentionImportTokenRef.current) {
        intentionImportControllerRef.current = null
        setIntentionImportBusy(false)
      }
    }
  }

  const handleConsult = async () => {
    const pending = uncertainRef.current
    if (!pending || lookupBusy || submitting) return
    const controller = new AbortController()
    submitControllerRef.current = controller
    setLookupBusy(true)
    const generation = localProfileSessionStore.getSnapshot().generation
    const result = await flow.consult({ intent: pending.intent, signal: controller.signal })
    if (controller.signal.aborted || localProfileSessionStore.getSnapshot().generation !== generation) return
    setLookupBusy(false)
    if (result.kind === 'known') {
      updateUncertain(null)
      showOutcome(result.outcome)
    } else if (result.kind === 'run-changed') localProfileSessionStore.markRunChanged()
    else updateUncertain({ ...pending, lookup: result.kind === 'unknown' ? 'unknown' : 'error' })
  }

  const handleReplay = async () => {
    if (snapshot.status !== 'active') return
    const pending = uncertainRef.current
    if (!pending || submitting || lookupBusy || flow.isBusy()) return
    const controller = new AbortController()
    submitControllerRef.current = controller
    setSubmitting(true)
    const generation = snapshot.generation
    const intentKey = `${INTENT_KEY_PREFIX}${pending.intent.runId}:${pending.intent.actorId}`
    const serializedIntent = storage?.getItem(intentKey) ?? null
    const attempt = await flow.replay({ intent: pending.intent, sessionId: snapshot.sessionId, signal: controller.signal })
    if (localProfileSessionStore.getSnapshot().generation !== generation) {
      preserveLateIntent(storage, intentKey, serializedIntent)
      return
    }
    if (controller.signal.aborted) return
    setSubmitting(false)
    if (attempt.result.kind === 'outcome') {
      updateUncertain(null)
      showOutcome(attempt.result.outcome)
    } else if (attempt.result.kind === 'run-changed') localProfileSessionStore.markRunChanged()
    else if (attempt.result.kind === 'uncertain' || attempt.result.kind === 'conflict') {
      updateUncertain({ intent: attempt.intent, reason: attempt.result.kind === 'conflict' ? 'conflict' : attempt.result.reason,
        lookup: 'none', persisted: attempt.persisted })
    }
  }

  // L-06/L-08 (T-01): closing the rejection returns to the registration with an empty selection and fresh vacancies.
  const closeRejected = () => {
    setDialogOpen(false)
    invalidateIntentionImport()
    updateSelectedChoices([])
    setResultOutcome(null)
    setContextRevision((value) => value + 1)
    setTimeout(() => registerHeadingRef.current?.focus(), 0)
  }

  const phase: SubmissionPhase = submitting ? 'submitting' : uncertain ? 'uncertain' : 'idle'
  const acceptedOutcome = resultOutcome?.state === 'accepted' ? resultOutcome : null
  const rejectedOutcome = dialogOpen && resultOutcome?.state === 'rejected' ? resultOutcome : null
  const context = contextEnvelope?.data
  const expired = snapshot.status === 'expired'
  const choices = uncertain?.intent.selection ?? selectedChoices
  const selectionDisabled = snapshot.status !== 'active' || submitting || uncertain !== null
    || acceptedOutcome !== null || context?.eligibility.state !== 'eligible'
  const pickerCourse = context && pickerCourseId
    ? context.offer.find((course) => course.courseId === pickerCourseId) ?? null
    : null

  return (
    <div className="regular-enrollment">
      <header className="regular-enrollment__header">
        <PageTitle>Matrícula Regular (Prototipo Local)</PageTitle>
        <p className="regular-enrollment__subtitle">Entorno de evaluación y verificación sintética independiente.</p>
      </header>
      {loading && <section className="route-status" role="status">Consultando el contexto del perfil activo…</section>}
      {error && !loading && (
        <section className="route-status" role="alert">
          <h2>No se pudo cargar la información</h2>
          <p>{error}</p>
          <button type="button" onClick={() => setContextRevision((value) => value + 1)}>Intentar de nuevo</button>
        </section>
      )}
      {expired && <p role="status">La sesión local venció. La selección y los envíos están deshabilitados; se permite consultar manualmente un resultado pendiente.</p>}
      {context && session && (
        <>
          <StudentSummary />
          <SumEnrollmentNotices showMandatoryNotice={(context.retakeCourseIds ?? []).length > 0} />
          {context.eligibility.state !== 'eligible' && (
            <p className="sum-enrollment__blocked" role="status">La matrícula no está habilitada para este perfil sintético en este momento.</p>
          )}
          {import.meta.env.VITE_SUM_SIMULATOR !== '1' && import.meta.env.VITE_SUM_DATA_MODE === 'local'
            && import.meta.env.VITE_SUM_ACADEMIC_SCHEDULING === '1'
            && import.meta.env.VITE_SUM_API_BASE_URL === '/api' && import.meta.env.VITE_SUM_DEVTOOLS === '1'
            && ['SYN-SIS-A', 'SYN-SIS-B'].includes(snapshot.status === 'active' ? snapshot.actorId : '') && (
            <section className="regular-enrollment__panel" aria-labelledby="intention-import-heading">
              <h3 id="intention-import-heading" className="regular-enrollment__section-title">Cargar mi intención</h3>
              <button type="button" disabled={snapshot.status !== 'active' || intentionImportBusy || submitting || lookupBusy
                || uncertain !== null || resultOutcome !== null || dialogOpen || confirmOpen || context.eligibility.state !== 'eligible'}
                onClick={() => void handleLoadIntention()}>
                {intentionImportBusy ? 'Consultando intención…' : 'Cargar mi intención'}
              </button>
              {intentionImportNotice && <p role={intentionImportNotice.tone === 'warning' ? 'alert' : 'status'}>{intentionImportNotice.message}</p>}
              {intentionImportIssues.length > 0 && <ul aria-label="Razones por curso y sección">
                {intentionImportIssues.map((issue, index) => {
                  const course = context.offer.find((item) => item.courseId === issue.courseId)
                  const section = course?.sections.find((item) => item.sectionId === issue.sectionId)
                  return <li key={`${issue.courseId}-${issue.sectionId}-${issue.code}-${index}`}>
                    <strong>{course?.name ?? issue.courseId}</strong> · sección {section?.label ?? issue.sectionId}: {INTENTION_ISSUE_MESSAGES[issue.code]}
                  </li>
                })}
              </ul>}
            </section>
          )}
          <SumEnrollmentTable context={context} choices={choices} disabled={selectionDisabled}
            executeDisabled={selectionDisabled || choices.length === 0 || phase !== 'idle'}
            onPick={(courseId) => { invalidateIntentionImport(); setPickerCourseId(courseId) }}
            onRemove={(courseId) => { invalidateIntentionImport(); updateSelectedChoices(removeChoice(selectedChoicesRef.current, courseId)) }}
            onExecute={() => { invalidateIntentionImport(); setConfirmOpen(true) }}
            executeRef={submitButtonRef} headingRef={registerHeadingRef} />
          <SubmissionRecoveryNotice phase={phase} uncertain={uncertain ? { reason: uncertain.reason, lookup: uncertain.lookup } : null}
            storageNotice={uncertain !== null && !uncertain.persisted} notice={notice} hasSession={snapshot.status === 'active'}
            lookupBusy={lookupBusy} onConsult={() => void handleConsult()} onReplay={() => void handleReplay()} />
          <details className="regular-enrollment__local-details">
            <summary>Detalle local de verificación (no forma parte de la interfaz SUM)</summary>
            <PreEnrollmentPanel context={context} />
            <EnrollmentCalendarPanel calendar={context.calendar} eligibility={context.eligibility}
              sources={context.sources} serverNow={context.serverNow} />
            <AcademicRequirementsPanel context={context} outcome={resultOutcome} />
          </details>
        </>
      )}
      {pickerCourse && (
        <SectionPickerDialog key={pickerCourse.courseId} course={pickerCourse}
          currentSectionId={choices.find((item) => item.courseId === pickerCourse.courseId)?.sectionId ?? null}
          onAccept={(sectionId) => {
            invalidateIntentionImport()
            updateSelectedChoices(chooseSection(selectedChoicesRef.current, pickerCourse.courseId, sectionId))
            setPickerCourseId(null)
          }}
          onCancel={() => setPickerCourseId(null)} />
      )}
      {confirmOpen && (
        <SumAlertDialog kind="warning" onDismiss={() => setConfirmOpen(false)} actions={<>
          <button type="button" className="sum-button sum-button--success"
            onClick={() => { setConfirmOpen(false); void handleSubmit() }}>EJECUTAR</button>
          <button type="button" className="sum-button sum-button--light" onClick={() => setConfirmOpen(false)}>CANCELAR</button>
        </>}>
          <p>Revise cuidadosamente las asignaturas seleccionadas. ¿Está seguro de ejecutar la matrícula?</p>
        </SumAlertDialog>
      )}
      {dialogOpen && acceptedOutcome && (
        <SumAlertDialog kind="success"
          actions={<button type="button" className="sum-button sum-button--light" disabled>REDIRECCIONANDO...</button>}>
          <p><strong>La Matrícula se registró exitosamente. Lo estamos redireccionando a su reporte de matrícula.</strong></p>
        </SumAlertDialog>
      )}
      {pendingIntentionImport && (
        <SumAlertDialog kind="warning" onDismiss={() => setPendingIntentionImport(null)}
          actions={<>
            <button type="button" className="sum-button sum-button--danger" onClick={() => setPendingIntentionImport(null)}>CANCELAR</button>
            <button type="button" className="sum-button sum-button--success" onClick={() => {
              const next = pendingIntentionImport
              setPendingIntentionImport(null)
              updateSelectedChoices(next.selection)
              setIntentionImportIssues(next.issues)
              setIntentionImportNotice({ tone: 'info', message: `Se cargaron ${next.selection.length} sección(es) compatibles de la intención. Revisa la selección antes de continuar.` })
            }}>REEMPLAZAR</button>
          </>}>
          <p>Cargar la intención reemplazará toda la selección actual de matrícula. ¿Continuar?</p>
        </SumAlertDialog>
      )}
      {rejectedOutcome && (
        <SumAlertDialog kind="error" onDismiss={closeRejected}
          actions={<button type="button" className="sum-button sum-button--light" onClick={closeRejected}>ACEPTAR</button>}>
          <ul className="sum-alert__causes">
            {formatOutcomeCauses(rejectedOutcome.causes).map((cause, index) => (
              <li key={`${cause.code}-${index}`}>
                <strong>{cause.title}</strong>{cause.coursesSummary ? ` — ${cause.coursesSummary}` : ''}
                <br />{cause.description}
              </li>
            ))}
          </ul>
        </SumAlertDialog>
      )}
    </div>
  )
}

interface SubmissionRecoveryNoticeProps {
  phase: SubmissionPhase
  uncertain: { reason: UncertainReasonView; lookup: 'none' | 'unknown' | 'error' } | null
  storageNotice: boolean
  notice: Notice | null
  hasSession: boolean
  lookupBusy?: boolean
  onConsult: () => void
  onReplay: () => void
}

/** Local-only recovery (L-04): sending status, uncertain result with manual consult/replay, and notices. Not part of SUM. */
function SubmissionRecoveryNotice({
  phase, uncertain, storageNotice, notice, hasSession, lookupBusy = false, onConsult, onReplay,
}: SubmissionRecoveryNoticeProps) {
  const submitting = phase === 'submitting'
  return (
    <>
      <p className="regular-enrollment__live" role="status" aria-live="polite">
        {submitting ? 'Enviando solicitud… espere el resultado; la lectura del contexto sigue disponible.' : ''}
      </p>
      {uncertain && (
        <div className="regular-enrollment__uncertain" role="status" aria-live="polite">
          <h4>Resultado no confirmado</h4>
          <p>{UNCERTAIN_MESSAGES[uncertain.reason]} No se muestra éxito ni rechazo: esto no equivale a un rechazo académico.</p>
          {uncertain.lookup !== 'none' && <p>{LOOKUP_MESSAGES[uncertain.lookup]}</p>}
          {storageNotice && (
            <p>
              No se pudo guardar la identidad de esta solicitud en el navegador: se conserva solo en memoria y,
              si recarga la página, no podrá consultarla ni repetirla.
            </p>
          )}
          <p>Consulte el resultado; si aún no existe, puede repetir manualmente el mismo envío con una sesión local vigente.</p>
          <div className="regular-enrollment__uncertain-actions">
            <button type="button" disabled={lookupBusy || submitting} onClick={onConsult}>Consultar resultado</button>
            <button type="button" disabled={!hasSession || lookupBusy || submitting} onClick={onReplay}>Repetir el mismo envío</button>
          </div>
          {!hasSession && <p>Inicie una sesión local para poder repetir el envío.</p>}
        </div>
      )}
      {notice && (
        <p className={`regular-enrollment__notice regular-enrollment__notice--${notice.tone}`} role="status" aria-live="polite">
          {notice.message}
        </p>
      )}
    </>
  )
}
