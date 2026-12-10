import { validateAcademicAssistantRequest, validateAcademicAssistantResponse, validateAcademicNormativeRequest, validateAcademicNormativeResponse } from '../../../shared/programacion-academica-api.mjs'
import type { AcademicAssistantRequest, AcademicAssistantResponse, AcademicNormativeRequest, AcademicNormativeResponse } from '../../../shared/programacion-academica-api.mjs'
import { ACADEMIC_API, ACADEMIC_REVISION, ACADEMIC_ROUTE, validateAcademicAdjustment, validateAcademicAdvisorRequest, validateAcademicAdvisorResponse, validateAcademicCatalog, validateAcademicDemandEstimate, validateAcademicDemandRequest, validateAcademicProposal, validateAcademicRequest, validateAcademicDraftList, validateAcademicDraftResume, validateAcademicDraftSaveRequest, validateAcademicSavedDraft, validateAcademicReviewSubmission, validateAcademicReviewDecision, validateAcademicReviewBulkConformity, validateAcademicPublicationRequest, validateAcademicReleasePreview, validateAcademicPublication, validateAcademicPublicationList } from '../../../shared/programacion-academica-api.mjs'
import type { AcademicAdjustment, AcademicAdvisorRequest, AcademicAdvisorResponse, AcademicCatalog, AcademicDemandEstimate, AcademicDemandRequest, AcademicProposal, AcademicRequest, AcademicInterval, AcademicDraftList, AcademicDraftResume, AcademicDraftSaveRequest, AcademicSavedDraft, AcademicReviewSubmission, AcademicReviewDecision, AcademicReviewBulkConformity, AcademicReleasePreview, AcademicPublication, AcademicPublicationList, AcademicPublicationRequest } from '../../../shared/programacion-academica-api.mjs'
import { DEFAULT_SECTION_OPENING_RULES, PLANNING_LIMITS, THESIS_COURSE_IDS, planningDefaults as getPlanningDefaults, resolveCourseTargetCapacity, resolveDefaultTargetCapacity, syntheticTeachingMetadata, validatePlanningPolicy, validateSectionOpeningRules } from '../../../shared/academic-planning-policy.mjs'
import type { PlanningPeriod, PlanningPolicy, SectionOpeningRules } from '../../../shared/academic-planning-policy.mjs'
import {
  OBSERVED_AGGREGATE_2026_2_DATASET,
  OBSERVED_AGGREGATE_2026_2_LABEL,
  OBSERVED_AGGREGATE_2026_2_LIMITATIONS,
  OBSERVED_AGGREGATE_2026_2_SOURCE_ID,
  resolveObservedAggregateCourseDemand,
} from '../../../shared/academic-demand-aggregate-2026-2.mjs'
import type { ResolvedAggregateCourseDemand } from '../../../shared/academic-demand-aggregate-2026-2.mjs'

export type { AcademicAdvisorBottleneck, AcademicAdvisorPatch, AcademicAdvisorRecommendation, AcademicAdvisorResponse, AcademicAssistantAuditCheck, AcademicAssistantAuditStatus, AcademicAssistantClarification, AcademicAssistantConstraint, AcademicAssistantConversationContext, AcademicAssistantEntityRef, AcademicAssistantNormativeAudit, AcademicAssistantResponseV1, AcademicAssistantResponseV2, AcademicAssistantReviewContext, AcademicAssistantReviewObservation, AcademicAssistantTraceStepV2, AcademicAssistantOption, AcademicAssistantRequest, AcademicAssistantResponse, AcademicAssistantTraceStep, AcademicCatalog, AcademicDemandEstimate, AcademicDemandEstimateRow, AcademicDemandRequest, AcademicDemandSourceId, AcademicProposal, AcademicRequest, AcademicTeacherReview } from '../../../shared/programacion-academica-api.mjs'
export {
  DEFAULT_SECTION_OPENING_RULES,
  OBSERVED_AGGREGATE_2026_2_LABEL,
  OBSERVED_AGGREGATE_2026_2_LIMITATIONS,
  OBSERVED_AGGREGATE_2026_2_SOURCE_ID,
  PLANNING_LIMITS,
  THESIS_COURSE_IDS,
  getPlanningDefaults,
  resolveCourseTargetCapacity,
  resolveDefaultTargetCapacity,
  resolveObservedAggregateCourseDemand,
  syntheticTeachingMetadata,
}
export type { PlanningPeriod, PlanningPolicy, ResolvedAggregateCourseDemand, SectionOpeningRules }

export function normalizeAcademicSearch(value: string) {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es').trim()
}

export function filterAcademicResources<T extends { id: string; name: string }>(resources: T[], query: string) {
  const normalized = normalizeAcademicSearch(query)
  if (!normalized) return resources
  return resources.filter((resource) => normalizeAcademicSearch(`${resource.name} ${resource.id}`).includes(normalized))
}

/** Courses whose 2026-2 aggregate shows a real offer with demand; used as the initial offer proposal. */
export function selectObservedOfferCourseIds(
  courses: ReadonlyArray<{ courseId: string }>,
  demandMeta: Readonly<Record<string, ResolvedAggregateCourseDemand | undefined>>,
): string[] {
  return courses.filter((course) => {
    const meta = demandMeta[course.courseId]
    return meta?.estimationBasis === 'course-history' && meta.baseDemand > 0
  }).map((course) => course.courseId).slice(0, PLANNING_LIMITS.courses)
}

export function createAcademicPlanningDefaults(
  catalog: AcademicCatalog,
  period: PlanningPeriod,
  options?: { sectionRules?: SectionOpeningRules },
) {
  const rules = options?.sectionRules ?? DEFAULT_SECTION_OPENING_RULES
  validateSectionOpeningRules(rules)
  const demandMeta: Record<string, ResolvedAggregateCourseDemand> = {}
  const demands: Record<string, string> = {}
  const capacities: Record<string, string> = {}
  for (const course of catalog.courses) {
    const resolved = resolveObservedAggregateCourseDemand(course, OBSERVED_AGGREGATE_2026_2_DATASET)
    demandMeta[course.courseId] = resolved
    demands[course.courseId] = String(resolved.baseDemand)
    capacities[course.courseId] = String(resolveDefaultTargetCapacity(course.courseId, resolved, rules))
  }
  const resources = {
    teachers: (catalog.referenceTeachers ?? []).map((teacher, index) => ({ ...teacher,
      maxWeeklyMinutes: 600, ...syntheticTeachingMetadata(index),
      availability: [1, 2, 3, 4, 5].map((day) => ({ day, startMinute: 480, endMinute: 1320 })) })),
    rooms: (catalog.referenceRooms ?? []).map((room) => ({ id: room.id, name: room.name,
      capacity: room.capacity, kind: room.kind,
      availability: [1, 2, 3, 4, 5].map((day) => ({ day, startMinute: 480, endMinute: 1320 })) })),
  }
  return {
    demands,
    capacities,
    demandMeta,
    observedOfferCourseIds: selectObservedOfferCourseIds(catalog.courses, demandMeta),
    demandDefaultsProvenance: {
      sourceId: OBSERVED_AGGREGATE_2026_2_SOURCE_ID,
      label: OBSERVED_AGGREGATE_2026_2_LABEL,
      limitations: [...OBSERVED_AGGREGATE_2026_2_LIMITATIONS],
    },
    resources,
    planningPolicy: {
      revision: 'FISI-PLANNING-1' as const, period, allowAfternoon: false, allowSaturday: false,
    },
  }
}

export function buildAcademicPlanningRequest<T extends Omit<AcademicRequest, 'planningPolicy'>>(request: T,
  planningPolicy: PlanningPolicy): T & { planningPolicy: PlanningPolicy } {
  validatePlanningPolicy(planningPolicy)
  return { ...request, planningPolicy: { ...planningPolicy } }
}

type AcademicSchedulingFlags = { VITE_SUM_ACADEMIC_SCHEDULING?: string; VITE_SUM_SIMULATOR?: string }

export function isAcademicSchedulingEnabled(flags: AcademicSchedulingFlags = (import.meta as ImportMeta & { env?: AcademicSchedulingFlags }).env ?? {}) {
  return flags.VITE_SUM_ACADEMIC_SCHEDULING === '1'
    && flags.VITE_SUM_SIMULATOR !== '1'
}

export function isAcademicSchedulingRoute(pathname: string,
  flags: AcademicSchedulingFlags = (import.meta as ImportMeta & { env?: AcademicSchedulingFlags }).env ?? {}) {
  return (pathname === ACADEMIC_ROUTE || pathname === `${ACADEMIC_ROUTE}/`)
    && isAcademicSchedulingEnabled(flags)
}

export function isLocalAcademicArea(pathname: string,
  flags: AcademicSchedulingFlags = (import.meta as ImportMeta & { env?: AcademicSchedulingFlags }).env ?? {}) {
  if (!isAcademicSchedulingEnabled(flags)) return false
  return pathname === '/'
    || pathname === '/local/modulos'
    || pathname === '/local/modulos/'
    || pathname === ACADEMIC_ROUTE
    || pathname === `${ACADEMIC_ROUTE}/`
}

// Human messages at the planning data seam; wire field names never become UI labels.
export function academicPlanningErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return 'No se pudo completar la acción. Inténtalo de nuevo.'
  const message = error.message
  if (/^title:/.test(message)) return 'Escribe un nombre para la propuesta.'
  if (/^Nombre de propuesta:/.test(message)) return 'El nombre de la propuesta debe tener entre 1 y 100 caracteres, sin espacios al inicio ni al final.'
  const field = message.match(/^([\w.[\]-]+):/u)?.[1]
  if (field) {
    const labels: Record<string, string> = {
      estimatedDemand: 'la demanda estimada', targetCapacity: 'la capacidad por sección',
      courseId: 'el curso', teacherId: 'el docente', roomId: 'el ambiente',
      day: 'el día', startMinute: 'la hora de inicio', endMinute: 'la hora de fin',
      durationMinutes: 'la duración', observation: 'la observación docente',
      expectedVersion: 'la versión de la propuesta', title: 'el nombre de la propuesta',
      demands: 'la demanda de los cursos', resources: 'los recursos disponibles',
      teachers: 'los docentes', rooms: 'los ambientes', windows: 'la disponibilidad',
      academicPeriod: 'el periodo académico', patternId: 'el patrón de sesiones',
    }
    const name = field.split(/[.[\]]/u).filter(Boolean).reverse().find((part) => labels[part])
    return name ? `Revisa ${labels[name]}; el valor no es válido.`
      : 'Revisa los datos de la propuesta; hay un valor no válido.'
  }
  if (/^(Failed to fetch|fetch failed|NetworkError|Load failed)/i.test(message)) {
    return 'No se pudo conectar con el servicio local. Revisa la conexión e inténtalo de nuevo.'
  }
  return message
}

async function readJson(response: Response) {
  let body: unknown
  try {
    body = await response.json()
  } catch {
    if (!response.ok) throw new Error(`El servicio local no está disponible (HTTP ${response.status}). Reintenta en unos segundos.`)
    throw new Error('La API local devolvió una respuesta que no es JSON válido.')
  }
  if (!response.ok) {
    const envelope = body && typeof body === 'object' && !Array.isArray(body)
      ? body as Record<string, unknown> : null
    const error = envelope?.error && typeof envelope.error === 'object' && !Array.isArray(envelope.error)
      ? envelope.error as Record<string, unknown> : null
    if (!envelope || Object.keys(envelope).length !== 1 || !error || Object.keys(error).length !== 2
      || typeof error.code !== 'string' || !error.code || typeof error.message !== 'string' || !error.message) {
      throw new Error('La API local devolvió un error con formato inválido.')
    }
    throw new Error(academicPlanningErrorMessage(new Error(error.message)))
  }
  return body
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export async function fetchAcademicCatalog(fetchImpl: typeof fetch = globalThis.fetch, signal?: AbortSignal): Promise<AcademicCatalog> {
  const body = await readJson(await fetchImpl(`${ACADEMIC_API}/catalogo`, {
    headers: { Accept: 'application/json' }, credentials: 'omit', signal,
  }))
  validateAcademicCatalog(body)
  return body
}

export async function estimateAcademicDemand(request: Omit<AcademicDemandRequest, 'revision'>,
  fetchImpl: typeof fetch = globalThis.fetch, signal?: AbortSignal): Promise<AcademicDemandEstimate> {
  const body: AcademicDemandRequest = { revision: ACADEMIC_REVISION, ...request }
  validateAcademicDemandRequest(body)
  const estimate = await readJson(await fetchImpl(`${ACADEMIC_API}/demanda/estimar`, {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    credentials: 'omit', signal, body: JSON.stringify(body),
  }))
  validateAcademicDemandEstimate(estimate)
  if (estimate.source.id !== body.sourceId || estimate.source.targetPeriod !== body.targetPeriod
    || estimate.rows.length !== body.courses.length
    || body.courses.some((course) => !estimate.rows.some((row) => row.courseId === course.courseId
      && row.targetCapacity === course.targetCapacity))) {
    throw new Error('La estimación no corresponde a los cursos, la fuente o las capacidades solicitadas.')
  }
  return estimate
}

export function calculatePresentedSections(demand: string, capacity: string) {
  if (demand.trim() === '' || capacity.trim() === '') return null
  const demandValue = Number(demand)
  const capacityValue = Number(capacity)
  if (!Number.isSafeInteger(demandValue) || demandValue < 0 || !Number.isSafeInteger(capacityValue) || capacityValue < 1) return null
  return Math.ceil(demandValue / capacityValue)
}

export async function createAcademicProposal(request: AcademicRequest, fetchImpl: typeof fetch = globalThis.fetch,
  signal?: AbortSignal): Promise<AcademicProposal> {
  validateAcademicRequest(request)
  const body = await readJson(await fetchImpl(`${ACADEMIC_API}/propuestas`, {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    credentials: 'omit', signal, body: JSON.stringify(request),
  }))
  validateAcademicProposal(body)
  return body
}

export async function adjustAcademicProposal(proposalId: string, adjustment: AcademicAdjustment,
  fetchImpl: typeof fetch = globalThis.fetch, signal?: AbortSignal): Promise<AcademicProposal> {
  if (typeof proposalId !== 'string' || !proposalId || proposalId.trim() !== proposalId) throw new TypeError('Identificación de propuesta inválida.')
  validateAcademicAdjustment(adjustment)
  const body = await readJson(await fetchImpl(`${ACADEMIC_API}/propuestas/${encodeURIComponent(proposalId)}/ajustes`, {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    credentials: 'omit', signal, body: JSON.stringify(adjustment),
  }))
  validateAcademicProposal(body)
  return body
}

export async function fetchAcademicProposalAdvice(proposalId: string, expectedEditVersion: number,
  fetchImpl: typeof fetch = globalThis.fetch, signal?: AbortSignal,
  selectedRecommendationIds?: string[]): Promise<AcademicAdvisorResponse> {
  if (typeof proposalId !== 'string' || !proposalId || proposalId.trim() !== proposalId) throw new TypeError('Identificación de propuesta inválida.')
  const request: AcademicAdvisorRequest = { expectedEditVersion,
    ...(selectedRecommendationIds === undefined ? {} : { selectedRecommendationIds }) }
  validateAcademicAdvisorRequest(request)
  const body = await readJson(await fetchImpl(`${ACADEMIC_API}/propuestas/${encodeURIComponent(proposalId)}/consejero`, {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    credentials: 'omit', signal, body: JSON.stringify(request),
  }))
  validateAcademicAdvisorResponse(body)
  if (body.proposalId !== proposalId || body.editVersion !== expectedEditVersion) {
    throw new TypeError('El análisis corresponde a otra versión de la propuesta. Vuelve a consultar al consejero.')
  }
  return body
}

export async function fetchAcademicAssistantTurn(
  request: AcademicAssistantRequest,
  fetchImpl: typeof fetch = globalThis.fetch,
  signal?: AbortSignal,
): Promise<AcademicAssistantResponse> {
  validateAcademicAssistantRequest(request)
  const body = await readJson(await fetchImpl(`${ACADEMIC_API}/asistente/turnos`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    credentials: 'omit',
    signal,
    body: JSON.stringify(request),
  }))
  validateAcademicAssistantResponse(body, request)
  return body
}

// A preview belongs to exactly one proposal version and one set of recommendation IDs.
export function hasCurrentAdvisorImpact(advice: AcademicAdvisorResponse | null, proposalId: string,
  editVersion: number, selectedIds: readonly string[]): boolean {
  const impact = advice?.verifiedImpact
  return Boolean(advice && impact && advice.proposalId === proposalId && advice.editVersion === editVersion
    && impact.recommendationIds.length === selectedIds.length
    && new Set(selectedIds).size === selectedIds.length
    && selectedIds.every((id) => impact.recommendationIds.includes(id)))
}

export async function fetchAcademicDrafts(fetchImpl: typeof fetch = globalThis.fetch, signal?: AbortSignal): Promise<AcademicDraftList> {
  const body = await readJson(await fetchImpl(`${ACADEMIC_API}/borradores`, {
    headers: { Accept: 'application/json' }, credentials: 'omit', signal,
  }))
  validateAcademicDraftList(body)
  return body
}

export async function saveAcademicDraft(request: AcademicDraftSaveRequest,
  fetchImpl: typeof fetch = globalThis.fetch, signal?: AbortSignal): Promise<AcademicSavedDraft> {
  try {
    validateAcademicDraftSaveRequest(request)
  } catch (error) {
    throw new Error(academicPlanningErrorMessage(error), { cause: error })
  }
  const body = await readJson(await fetchImpl(`${ACADEMIC_API}/borradores/guardar`, {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    credentials: 'omit', signal, body: JSON.stringify(request),
  }))
  validateAcademicSavedDraft(body)
  if ((request.id !== null && (body.id !== request.id || body.version !== request.expectedVersion! + 1))
    || (request.id === null && body.version !== 1)
    || body.title !== request.title || (body.state !== request.state
      && !(body.review && ['in-review', 'ready-for-approval'].includes(body.state)))
    || canonicalJson(body.configuration) !== canonicalJson(request.configuration)
    || (request.proposalId === null ? body.proposal !== null
      : body.proposal?.proposalId !== request.proposalId || (body.proposal.editVersion ?? 0) !== request.proposalEditVersion)) {
    throw new Error('La propuesta guardada no corresponde a la versión solicitada.')
  }
  return body
}

function validateReviewDraftId(id: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) throw new TypeError('Identificación de propuesta inválida.')
}

async function postAcademicReview(path: string, request: AcademicReviewSubmission | AcademicReviewDecision | AcademicReviewBulkConformity,
  fetchImpl: typeof fetch, signal?: AbortSignal): Promise<AcademicSavedDraft> {
  const body = await readJson(await fetchImpl(`${ACADEMIC_API}${path}`, {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    credentials: 'omit', signal, body: JSON.stringify(request),
  }))
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1
    || !('draft' in body)) throw new Error('La respuesta de revisión local tiene un formato inválido.')
  const draft = (body as { draft: unknown }).draft
  validateAcademicSavedDraft(draft)
  if (draft.id !== decodeURIComponent(path.split('/')[2] ?? '') || draft.version !== request.expectedVersion + 1) {
    throw new Error('La respuesta de revisión no corresponde a la versión solicitada.')
  }
  return draft
}

export function submitAcademicTeacherReview(id: string, request: AcademicReviewSubmission,
  fetchImpl: typeof fetch = globalThis.fetch, signal?: AbortSignal) {
  validateReviewDraftId(id)
  validateAcademicReviewSubmission(request)
  return postAcademicReview(`/borradores/${encodeURIComponent(id)}/revision/enviar`, request, fetchImpl, signal).then((draft) => {
    if (!draft.review || draft.review.submittedVersion !== draft.version) throw new Error('La revisión enviada no corresponde a la versión guardada.')
    return draft
  })
}

export function respondAcademicTeacherReview(id: string, request: AcademicReviewDecision,
  fetchImpl: typeof fetch = globalThis.fetch, signal?: AbortSignal) {
  validateReviewDraftId(id)
  validateAcademicReviewDecision(request)
  return postAcademicReview(`/borradores/${encodeURIComponent(id)}/revision/responder`, request, fetchImpl, signal).then((draft) => {
    const teacher = draft.review?.teachers.find((item) => item.teacherId === request.teacherId)
    const expectedStatus = request.decision === 'conformity' ? 'conformity' : 'changes-requested'
    if (draft.review?.round !== request.round || teacher?.status !== expectedStatus || teacher.decisionVersion !== draft.version) {
      throw new Error('La respuesta docente no corresponde a la ronda y versión solicitadas.')
    }
    return draft
  })
}

export function conformPendingAcademicTeacherReview(id: string, request: AcademicReviewBulkConformity,
  fetchImpl: typeof fetch = globalThis.fetch, signal?: AbortSignal) {
  validateReviewDraftId(id)
  validateAcademicReviewBulkConformity(request)
  return postAcademicReview(`/borradores/${encodeURIComponent(id)}/revision/conformidad-pendientes`, request, fetchImpl, signal).then((draft) => {
    if (draft.review?.round !== request.round || draft.review.teachers.some((teacher) => teacher.status === 'pending')) {
      throw new Error('La conformidad masiva no corresponde a la ronda y versión solicitadas.')
    }
    return draft
  })
}

export async function resumeAcademicDraft(id: string, expectedVersion: number,
  fetchImpl: typeof fetch = globalThis.fetch, signal?: AbortSignal): Promise<AcademicDraftResume> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
    || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw new TypeError('Identificación o versión de propuesta inválida.')
  const body = await readJson(await fetchImpl(`${ACADEMIC_API}/borradores/${encodeURIComponent(id)}/continuar`, {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    credentials: 'omit', signal, body: JSON.stringify({ expectedVersion }),
  }))
  validateAcademicDraftResume(body)
  if (body.draft.id !== id || body.draft.version !== expectedVersion) {
    throw new Error('La respuesta de recuperación no corresponde a la versión solicitada.')
  }
  return body
}

function validateSavedDraftEnvelope(body: unknown, id: string, version: number, state: AcademicSavedDraft['state']) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1
    || !('draft' in body)) throw new Error('La respuesta de publicación local tiene un formato inválido.')
  const draft = (body as { draft: unknown }).draft
  validateAcademicSavedDraft(draft)
  if (draft.id !== id || draft.version !== version || draft.state !== state) {
    throw new Error('La respuesta de publicación no corresponde a la versión solicitada.')
  }
  return draft
}

export async function fetchAcademicReleasePreview(id: string, fetchImpl: typeof fetch = globalThis.fetch,
  signal?: AbortSignal): Promise<AcademicReleasePreview> {
  validateReviewDraftId(id)
  const body = await readJson(await fetchImpl(`${ACADEMIC_API}/borradores/${encodeURIComponent(id)}/vista-previa`, {
    headers: { Accept: 'application/json' }, credentials: 'omit', signal,
  }))
  validateAcademicReleasePreview(body)
  if (body.id !== id) throw new Error('La vista previa no corresponde a la propuesta solicitada.')
  return body
}

export async function approveAcademicDraft(id: string, expectedVersion: number,
  fetchImpl: typeof fetch = globalThis.fetch, signal?: AbortSignal): Promise<AcademicSavedDraft> {
  validateReviewDraftId(id)
  const request = { expectedVersion }
  validateAcademicReviewSubmission(request)
  const body = await readJson(await fetchImpl(`${ACADEMIC_API}/borradores/${encodeURIComponent(id)}/aprobar`, {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    credentials: 'omit', signal, body: JSON.stringify(request),
  }))
  const draft = validateSavedDraftEnvelope(body, id, expectedVersion + 1, 'approved')
  if (!draft.approval || draft.approval.sourceVersion !== expectedVersion || draft.approval.approvedVersion !== draft.version) {
    throw new Error('La aprobación local no corresponde a la versión solicitada.')
  }
  return draft
}

export async function publishAcademicDraft(id: string, request: AcademicPublicationRequest,
  fetchImpl: typeof fetch = globalThis.fetch, signal?: AbortSignal): Promise<AcademicSavedDraft> {
  validateReviewDraftId(id)
  validateAcademicPublicationRequest(request)
  const body = await readJson(await fetchImpl(`${ACADEMIC_API}/borradores/${encodeURIComponent(id)}/publicar`, {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    credentials: 'omit', signal, body: JSON.stringify(request),
  }))
  const draft = validateSavedDraftEnvelope(body, id, request.expectedVersion + 1, 'published')
  if (!draft.approval || !draft.publication || draft.approval.approvedVersion !== request.expectedVersion
    || draft.publication.publicationVersion < 1) throw new Error('La publicación local no corresponde a la versión solicitada.')
  return draft
}

export async function forkAcademicDraft(id: string, expectedVersion: number,
  fetchImpl: typeof fetch = globalThis.fetch, signal?: AbortSignal): Promise<AcademicSavedDraft> {
  validateReviewDraftId(id)
  const request = { expectedVersion }
  validateAcademicReviewSubmission(request)
  const body = await readJson(await fetchImpl(`${ACADEMIC_API}/borradores/${encodeURIComponent(id)}/nuevo-borrador`, {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    credentials: 'omit', signal, body: JSON.stringify(request),
  }))
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1
    || !('draft' in body)) throw new Error('La respuesta del nuevo borrador local tiene un formato inválido.')
  const draft = (body as { draft: unknown }).draft
  validateAcademicSavedDraft(draft)
  if (draft.id === id || draft.version !== 1 || draft.state !== 'draft' || draft.origin?.draftId !== id) {
    throw new Error('El nuevo borrador local no corresponde al origen solicitado.')
  }
  return draft
}

export async function fetchAcademicPublications(fetchImpl: typeof fetch = globalThis.fetch,
  signal?: AbortSignal): Promise<AcademicPublicationList> {
  const body = await readJson(await fetchImpl(`${ACADEMIC_API}/publicaciones`, {
    headers: { Accept: 'application/json' }, credentials: 'omit', signal,
  }))
  validateAcademicPublicationList(body)
  return body
}

export async function fetchAcademicPublication(id: string, fetchImpl: typeof fetch = globalThis.fetch,
  signal?: AbortSignal): Promise<AcademicPublication> {
  validateReviewDraftId(id)
  const body = await readJson(await fetchImpl(`${ACADEMIC_API}/publicaciones/${encodeURIComponent(id)}`, {
    headers: { Accept: 'application/json' }, credentials: 'omit', signal,
  }))
  validateAcademicPublication(body)
  if (body.id !== id) throw new Error('La publicación local no corresponde a la versión solicitada.')
  return body
}

export async function fetchCurrentAcademicPublication(fetchImpl: typeof fetch = globalThis.fetch,
  signal?: AbortSignal): Promise<AcademicPublication> {
  const body = await readJson(await fetchImpl(`${ACADEMIC_API}/publicaciones/vigente`, {
    headers: { Accept: 'application/json' }, credentials: 'omit', signal,
  }))
  validateAcademicPublication(body)
  return body
}

const dayNames = ['—', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo']

export function formatAcademicMinute(minutes: number) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

export function formatAcademicDuration(minutes: number) {
  const hours = Math.floor(minutes / 60)
  const remainder = minutes % 60
  const human = hours ? `${hours} h${remainder ? ` ${remainder} min` : ''}` : `${remainder} min`
  return `${human} (${minutes} min)`
}

export function formatAcademicInterval(interval: AcademicInterval) {
  return `${dayNames[interval.day]} ${formatAcademicMinute(interval.startMinute)}–${formatAcademicMinute(interval.endMinute)}`
}

export function academicSectionLabel(proposal: Pick<AcademicProposal, 'sections'>, sectionId: string) {
  const section = proposal.sections.find((item) => item.sectionId === sectionId)
  if (!section) return 'No determinada'
  return String(proposal.sections.filter((item) => item.courseId === section.courseId)
    .findIndex((item) => item.sectionId === sectionId) + 1)
}

export function academicSessionLabel(proposal: AcademicProposal, sessionId: string) {
  const session = [...proposal.assignments, ...proposal.pending].find((item) => item.sessionId === sessionId)
  if (!session) return 'Sesión no determinada'
  const name = proposal.sections.find((item) => item.sectionId === session.sectionId)?.courseName ?? session.courseId
  return `${name}, sección ${academicSectionLabel(proposal, session.sectionId)}`
}

export function toAcademicScheduleEvents(proposal: AcademicProposal) {
  const sections = new Map(proposal.sections.map((section) => [section.sectionId, section]))
  return aggregateAcademicBlocks(proposal).map((block) => ({
    day: block.day,
    start: block.startMinute,
    end: block.endMinute,
    course: block.courseName,
    section: academicSectionLabel(proposal, block.sectionId),
    kind: `${block.teacherName} · ${block.roomNames.join(', ')} · ${formatAcademicDuration(block.durationMinutes)} · ${block.componentDetails.map((component) => `${component.type} ${formatAcademicDuration(component.durationMinutes)}`).join(' + ')} · ${sections.get(block.sectionId)?.deliveryMode === 'split' ? 'Sesiones divididas' : 'Bloque continuo'} · ${proposal.manuallyAdjustedSectionIds?.includes(block.sectionId) ? 'Ajustada manualmente' : 'Automática'}`,
    time: `${formatAcademicMinute(block.startMinute)}-${formatAcademicMinute(block.endMinute)}`,
    capacity: block.capacity,
  }))
}

export function aggregateAcademicBlocks(proposal: Pick<AcademicProposal, 'sections' | 'assignments'>) {
  const sections = new Map(proposal.sections.map((section) => [section.sectionId, section]))
  const sorted = [...proposal.assignments].sort((left, right) => left.sectionId.localeCompare(right.sectionId)
    || left.teacherId.localeCompare(right.teacherId) || left.day - right.day || left.startMinute - right.startMinute
    || left.endMinute - right.endMinute || left.sessionId.localeCompare(right.sessionId))
  const blocks: Array<{ sectionId: string; courseId: string; courseName: string; teacherId: string; teacherName: string; day: number;
    startMinute: number; endMinute: number; durationMinutes: number; componentTypes: string[]; componentDetails: Array<{ type: string; durationMinutes: number }>;
    roomNames: string[]; sessionIds: string[]; capacity: number | null }> = []
  for (const assignment of sorted) {
    const previous = blocks[blocks.length - 1]
    if (previous && previous.sectionId === assignment.sectionId && previous.teacherId === assignment.teacherId
      && previous.day === assignment.day && previous.endMinute === assignment.startMinute) {
      previous.endMinute = assignment.endMinute
      previous.durationMinutes += assignment.endMinute - assignment.startMinute
      previous.componentTypes.push(assignment.sessionType ?? 'Sesión')
      previous.componentDetails.push({ type: assignment.sessionType ?? 'Sesión', durationMinutes: assignment.endMinute - assignment.startMinute })
      if (!previous.roomNames.includes(assignment.roomName)) previous.roomNames.push(assignment.roomName)
      previous.sessionIds.push(assignment.sessionId)
    } else {
      blocks.push({ sectionId: assignment.sectionId, courseId: assignment.courseId, courseName: assignment.courseName,
        teacherId: assignment.teacherId, teacherName: assignment.teacherName, day: assignment.day,
        startMinute: assignment.startMinute, endMinute: assignment.endMinute,
        durationMinutes: assignment.endMinute - assignment.startMinute, componentTypes: [assignment.sessionType ?? 'Sesión'],
        componentDetails: [{ type: assignment.sessionType ?? 'Sesión', durationMinutes: assignment.endMinute - assignment.startMinute }],
        roomNames: [assignment.roomName], sessionIds: [assignment.sessionId], capacity: sections.get(assignment.sectionId)?.capacity ?? null })
    }
  }
  return blocks
}

export function academicSectionCoverage(proposal: AcademicProposal) {
  return proposal.sections.reduce((counts, section) => {
    const assigned = proposal.assignments.filter((assignment) => assignment.sectionId === section.sectionId).length
    const pending = proposal.pending.filter((assignment) => assignment.sectionId === section.sectionId).length
    if (!pending && assigned) counts.complete += 1
    else if (assigned) counts.partial += 1
    else counts.pending += 1
    return counts
  }, { complete: 0, partial: 0, pending: 0 })
}

type PendingSectionCause = AcademicProposal['diagnostics'][number] & {
  label: string
  possibleAdjustment?: string
}

const reviewTeacherLoad = 'Evaluar la ampliación de carga de docentes nombrados hasta 12 h con autorización (Art. 7).'
const pendingSectionCauseLabels = new Map<string, Pick<PendingSectionCause, 'label' | 'possibleAdjustment'>>([
  ['NO_SCHEDULING_WINDOW', {
    label: 'Sin franja disponible',
    possibleAdjustment: 'Evaluar si una excepción de franja, como habilitar la tarde, permite ubicar los bloques.',
  }],
  ['TEACHER_CAPACITY_SHORTFALL', { label: 'Capacidad docente insuficiente', possibleAdjustment: reviewTeacherLoad }],
  ['INSUFFICIENT_COURSE_TEACHER_LOAD', { label: 'Carga docente insuficiente para el curso', possibleAdjustment: reviewTeacherLoad }],
  ['INSUFFICIENT_TEACHER_LOAD', { label: 'Carga docente insuficiente para la sección', possibleAdjustment: reviewTeacherLoad }],
  ['INSUFFICIENT_TEACHER_SECTION_CAP', { label: 'Límite de secciones por docente' }],
  ['NO_QUALIFIED_TEACHER', { label: 'Sin docente habilitado' }],
  ['NO_CONTINUOUS_TEACHER_WINDOW', { label: 'Sin disponibilidad docente continua' }],
  ['NO_COMPATIBLE_ROOM', { label: 'Sin ambiente compatible' }],
  ['NO_ROOM_SELECTED', { label: 'Sin ambientes seleccionados' }],
  ['ROOM_CAPACITY', { label: 'Capacidad de ambiente insuficiente' }],
  ['SEARCH_LIMIT', { label: 'Límite de búsqueda alcanzado' }],
  ['FINITE_DOMAIN_EXHAUSTED', { label: 'Sin cobertura completa con la configuración actual' }],
  ['UNEXPLAINED', { label: 'Sin causa específica registrada' }],
])

export function explainPendingSections(proposal: AcademicProposal) {
  const sections = new Map<string, PendingSectionCause[]>()
  if (proposal.status === 'invalid-input' || !proposal.pending.length) return sections

  const pendingIds = new Set(proposal.pending.map(({ sessionId }) => sessionId))
  const diagnosticsBySession = new Map<string, AcademicProposal['diagnostics']>()
  for (const diagnostic of proposal.diagnostics) {
    if (diagnostic.code === 'PARTIAL_PROPOSAL' || diagnostic.code === 'COMPLETE') continue
    for (const sessionId of new Set(diagnostic.sessionIds)) {
      if (!pendingIds.has(sessionId)) continue
      const diagnostics = diagnosticsBySession.get(sessionId) ?? []
      diagnostics.push(diagnostic)
      diagnosticsBySession.set(sessionId, diagnostics)
    }
  }

  for (const { sectionId, sessionId } of proposal.pending) {
    const causes = sections.get(sectionId) ?? []
    const diagnostics = diagnosticsBySession.get(sessionId) ?? [{
      code: 'UNEXPLAINED',
      message: 'El motor no emitió un diagnóstico específico para este componente.',
    }]
    for (const { code, message } of diagnostics) {
      const existing = causes.find((cause) => cause.code === code && cause.message === message)
      if (existing) {
        if (!existing.sessionIds.includes(sessionId)) existing.sessionIds.push(sessionId)
      } else {
        const wording = pendingSectionCauseLabels.get(code) ?? { label: message }
        causes.push({ code, message, sessionIds: [sessionId], ...wording })
      }
    }
    sections.set(sectionId, causes)
  }
  return sections
}


// Keep validation and request/response identity at the HTTP seam for all callers.
export async function fetchAcademicNormativeAdvice(request: AcademicNormativeRequest,
  fetchImpl: typeof fetch = globalThis.fetch, signal?: AbortSignal): Promise<AcademicNormativeResponse> {
  validateAcademicNormativeRequest(request)
  const sent = { ...request, question: request.question.trim() }
  signal?.throwIfAborted()
  const body = await readJson(await fetchImpl(`${ACADEMIC_API}/normativa/consultas`, {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    credentials: 'omit', signal, body: JSON.stringify(sent),
  }))
  signal?.throwIfAborted()
  validateAcademicNormativeResponse(body, sent)
  return body
}

// A documented explanation cannot make a load increase a default selection.
export function defaultAcademicAdvisorSelection(advice: AcademicAdvisorResponse): string[] {
  return advice.recommendations.filter((item) => item.recommendedByDefault
    && item.patch.kind !== 'increase_teacher_load').map((item) => item.id)
}
