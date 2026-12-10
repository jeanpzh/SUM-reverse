import { PLANNING_LIMITS, isPlanningPeriod, validatePlanningPolicy } from './academic-planning-policy.mjs'
import {
  UUID4_PATTERN,
  SHA256_PATTERN,
  exactObject as object,
  safeInteger as number,
  validateDayInterval as interval,
} from './validate.mjs'
/** PA-DEMO-1: independent local synthetic planning wire contract. */
export const ACADEMIC_REVISION = 'PA-DEMO-1'
export const ACADEMIC_ROUTE = '/local/programacion-academica'
export const ACADEMIC_API = '/api/local/programacion-academica/v1'
const demandSources = ['existing-regular-v1', 'independent-120-v1', 'observed-aggregate-2026-2']
const aggregateDemandSourceId = 'observed-aggregate-2026-2'
const demandEstimationBases = ['course-history', 'cycle-average-fallback', 'no-observed-offer']
const draftStates = ['draft', 'ready-for-review', 'in-review', 'ready-for-approval', 'approved', 'published']
function draftId(value) {
  if (typeof value !== 'string' || !UUID4_PATTERN.test(value)) throw new TypeError('Identificador de propuesta guardada inválido')
}
function draftTitle(value) {
  string(value, 'title')
  if (value.length > 100 || value.trim() !== value) throw new TypeError('Nombre de propuesta: 1–100 caracteres sin espacios en extremos')
}
function draftDates(value) {
  for (const key of ['createdAt', 'updatedAt']) {
    string(value[key], key)
    if (!Number.isFinite(Date.parse(value[key]))) throw new TypeError('Fecha de propuesta guardada inválida')
  }
  if (Date.parse(value.updatedAt) < Date.parse(value.createdAt)) throw new TypeError('Fechas de propuesta guardada inconsistentes')
}
export function validateAcademicWorkspace(value) {
  object(value, ['schoolId', 'academicPeriod', 'request', 'demandSourceId', 'demandBaseRequest'], 'workspace')
  if (value.schoolId !== 'SISTEMAS' || !isPlanningPeriod(value.academicPeriod) || !demandSources.includes(value.demandSourceId)) throw new TypeError('Ámbito local de propuesta no admitido')
  validateAcademicRequest(value.request)
  if (Object.hasOwn(value.request, 'preserveExistingAssignments') || Object.hasOwn(value.request, 'existingAssignments')
    || Object.hasOwn(value.request, 'priorityPreserveTeacherIds')) {
    throw new TypeError('La configuración del borrador no admite pistas transitorias de preservación')
  }
  if (value.request.planningPolicy && value.request.planningPolicy.period !== value.academicPeriod) throw new TypeError('El periodo de política no corresponde al borrador')
  if (!value.request.resources) throw new TypeError('Guardar requiere configuración explícita de docentes y ambientes')
  if (value.demandBaseRequest !== null) {
    validateAcademicDemandRequest(value.demandBaseRequest)
    const base = value.demandBaseRequest
    if (base.sourceId !== value.demandSourceId || base.targetPeriod !== value.academicPeriod || base.revision !== value.request.revision
      || base.courses.length !== value.request.demands.length
      || base.courses.some((course) => !value.request.demands.some((demand) => demand.courseId === course.courseId && demand.targetCapacity === course.targetCapacity))) throw new TypeError('La base de demanda no corresponde a la configuración actual')
  }
}
export function validateAcademicDraftSaveRequest(value) {
  object(value, ['id', 'expectedVersion', 'title', 'state', 'configuration', 'proposalId', 'proposalEditVersion'], 'draftSave')
  draftTitle(value.title)
  if (!['draft', 'ready-for-review'].includes(value.state)) throw new TypeError('El estado de revisión lo calcula el servidor')
  if (value.id === null) { if (value.expectedVersion !== null) throw new TypeError('Una propuesta nueva no tiene versión anterior') }
  else { draftId(value.id); number(value.expectedVersion, 'expectedVersion', 1) }
  if (value.proposalId === null) { if (value.proposalEditVersion !== null) throw new TypeError('Versión de horario sin horario') }
  else { string(value.proposalId, 'proposalId'); number(value.proposalEditVersion, 'proposalEditVersion') }
  validateAcademicWorkspace(value.configuration)
  if (value.state === 'ready-for-review' && value.proposalId === null) throw new TypeError('Lista para revisión requiere horario completo')
}
export function validateAcademicSavedDraft(value) {
  object(value, ['id', 'version', 'title', 'state', 'createdAt', 'updatedAt', 'configuration', 'demandBase', 'proposal'], 'savedDraft', ['review', 'approval', 'publication', 'origin'])
  draftId(value.id)
  number(value.version, 'version', 1)
  draftTitle(value.title)
  draftDates(value)
  if (!draftStates.includes(value.state)) throw new TypeError('Estado de borrador inválido')
  validateAcademicWorkspace(value.configuration)
  const baseRequest = value.configuration.demandBaseRequest
  if ((value.demandBase === null) !== (baseRequest === null)) throw new TypeError('Base guardada incompleta')
  if (value.demandBase !== null) {
    validateAcademicDemandEstimate(value.demandBase)
    if (value.demandBase.source.id !== baseRequest.sourceId || value.demandBase.source.targetPeriod !== baseRequest.targetPeriod
      || value.demandBase.rows.length !== baseRequest.courses.length
      || value.demandBase.rows.some((row) => !baseRequest.courses.some((course) => course.courseId === row.courseId && course.targetCapacity === row.targetCapacity))) throw new TypeError('Base guardada no corresponde a su solicitud')
  }
  if (value.proposal !== null) validateAcademicProposal(value.proposal)
  if (value.review !== undefined) validateAcademicTeacherReview(value.review, value.version)
  if (['in-review', 'ready-for-approval', 'approved', 'published'].includes(value.state) && !value.review) throw new TypeError('Estado de revisión sin revisión')
  if (['ready-for-approval', 'approved', 'published'].includes(value.state) && (!value.proposal || value.proposal.status !== 'complete' || !value.proposal.coverageComplete || !value.proposal.assignments.length || !value.review.teachers.length || value.review.teachers.some((teacher) => teacher.status !== 'conformity'))) throw new TypeError('Faltan conformidades vigentes')
  if (['ready-for-review', 'in-review', 'ready-for-approval', 'approved', 'published'].includes(value.state) && (value.proposal === null || value.proposal.status !== 'complete' || !value.proposal.coverageComplete || value.proposal.assignments.length === 0)) throw new TypeError('La revisión requiere cobertura completa y no vacía')
  if (['approved', 'published'].includes(value.state) !== (value.approval !== undefined)) throw new TypeError('Aprobación y estado incompatibles')
  if (value.approval !== undefined) {
    object(value.approval, ['sourceVersion', 'approvedVersion', 'approvedAt', 'fingerprint'], 'approval')
    number(value.approval.sourceVersion, 'sourceVersion', 1); number(value.approval.approvedVersion, 'approvedVersion', 2)
    if (value.approval.approvedVersion !== value.approval.sourceVersion + 1 || value.version !== value.approval.approvedVersion + (value.state === 'published' ? 1 : 0)
      || typeof value.approval.fingerprint !== 'string' || !SHA256_PATTERN.test(value.approval.fingerprint)) throw new TypeError('Versión de aprobación inválida')
    releaseDate(value.approval.approvedAt)
    validateAcademicTeacherReview(value.review, value.approval.sourceVersion)
  }
  if ((value.state === 'published') !== (value.publication !== undefined)) throw new TypeError('Publicación y estado incompatibles')
  if (value.publication !== undefined) {
    object(value.publication, ['publicationVersion', 'publishedAt'], 'publication')
    number(value.publication.publicationVersion, 'publicationVersion', 1); releaseDate(value.publication.publishedAt)
    if (Date.parse(value.publication.publishedAt) < Date.parse(value.approval.approvedAt)) throw new TypeError('Publicación anterior a aprobación')
  }
  if (value.origin !== undefined) {
    object(value.origin, ['draftId', 'version', 'publicationVersion'], 'origin')
    draftId(value.origin.draftId); number(value.origin.version, 'originVersion', 1)
    if (value.origin.draftId === value.id) throw new TypeError('Origen circular')
    if (value.origin.publicationVersion !== null) number(value.origin.publicationVersion, 'publicationVersion', 1)
  }
}
export function validateAcademicDraftList(value) {
  object(value, ['items', 'unavailableCount'], 'draftList')
  number(value.unavailableCount, 'unavailableCount', 0, 1000)
  const ids = new Set()
  array(value.items, 'items', 50).forEach((item) => {
    object(item, ['id', 'version', 'title', 'state', 'schoolId', 'academicPeriod', 'createdAt', 'updatedAt', 'hasSchedule'], 'draftSummary')
    draftId(item.id)
    number(item.version, 'version', 1)
    draftTitle(item.title)
    draftDates(item)
    if (ids.has(item.id) || !draftStates.includes(item.state) || item.schoolId !== 'SISTEMAS' || !isPlanningPeriod(item.academicPeriod)
      || typeof item.hasSchedule !== 'boolean' || (['ready-for-review', 'ready-for-approval', 'approved', 'published'].includes(item.state) && !item.hasSchedule)) throw new TypeError('Resumen de propuesta inválido')
    ids.add(item.id)
  })
}
export function validateAcademicDraftResume(value) {
  object(value, ['draft'], 'draftResume')
  validateAcademicSavedDraft(value.draft)
}

function releaseDate(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw new TypeError('Fecha académica inválida')
}
export function validateAcademicPublicationRequest(value) {
  object(value, ['expectedVersion', 'expectedCurrentId'], 'publicationRequest')
  number(value.expectedVersion, 'expectedVersion', 1)
  if (value.expectedCurrentId !== null) draftId(value.expectedCurrentId)
}
export function validateAcademicScheduleSnapshot(value) {
  object(value, ['schoolId', 'academicPeriod', 'courses', 'sections', 'assignments'], 'scheduleSnapshot')
  if (value.schoolId !== 'SISTEMAS' || !isPlanningPeriod(value.academicPeriod)) throw new TypeError('Ámbito de publicación no admitido')
  const courses = new Map()
  array(value.courses, 'publishedCourses', 256).forEach((course) => {
    object(course, ['courseId', 'name', 'cycle', 'credits'], 'publishedCourse')
    string(course.courseId, 'courseId'); string(course.name, 'courseName')
    number(course.cycle, 'cycle', 1, 10); number(course.credits, 'credits', 0, 100)
    if (courses.has(course.courseId)) throw new TypeError('Asignatura publicada duplicada')
    courses.set(course.courseId, course.name)
  })
  if (!Array.isArray(value.assignments) || !value.assignments.length || !Array.isArray(value.sections) || !value.sections.length) throw new TypeError('Publicación vacía')
  validateAcademicProposal({ proposalId: 'published-readonly', createdAt: '2000-01-01T00:00:00Z', expiresAt: '2000-01-01T00:15:00Z',
    status: 'complete', sections: value.sections, assignments: value.assignments, pending: [], diagnostics: [], coverageComplete: true,
    counts: { sections: value.sections.length, requiredSessions: value.assignments.length, scheduledSessions: value.assignments.length },
    stats: { exploredCandidates: 0, candidateVisits: 0, backtracks: 0, limitReason: null } })
  if (new Set(value.sections.map((s) => s.courseId)).size !== courses.size
    || value.sections.some((s) => courses.get(s.courseId) !== s.courseName)
    || value.assignments.some((a) => courses.get(a.courseId) !== a.courseName)) throw new TypeError('Catálogo y horario publicado inconsistentes')
}
export function validateAcademicReleasePreview(value) {
  object(value, ['id', 'version', 'title', 'state', 'schedule'], 'releasePreview')
  draftId(value.id); number(value.version, 'version', 1); draftTitle(value.title)
  if (!draftStates.includes(value.state)) throw new TypeError('Estado de vista previa inválido')
  validateAcademicScheduleSnapshot(value.schedule)
}
function validatePublicationSummary(value) {
  draftId(value.id); number(value.publicationVersion, 'publicationVersion', 1); draftTitle(value.title)
  number(value.sourceProposalVersion, 'sourceProposalVersion', 1); number(value.approvedVersion, 'approvedVersion', 2)
  releaseDate(value.approvedAt); releaseDate(value.publishedAt)
  if (value.approvedVersion !== value.sourceProposalVersion + 1 || Date.parse(value.publishedAt) < Date.parse(value.approvedAt)) throw new TypeError('Versión publicada inconsistente')
}
export function validateAcademicPublication(value) {
  object(value, ['revision', 'id', 'publicationVersion', 'title', 'sourceProposalVersion', 'approvedVersion', 'approvedAt', 'publishedAt', 'schedule'], 'publishedSchedule')
  if (value.revision !== 'PA-PUBLICATION-1') throw new TypeError('Contrato de publicación desconocido')
  validatePublicationSummary(value)
  validateAcademicScheduleSnapshot(value.schedule)
}
export function validateAcademicPublicationList(value) {
  object(value, ['currentId', 'items'], 'publicationList')
  if (value.currentId !== null) draftId(value.currentId)
  const ids = new Set(), versions = new Set()
  array(value.items, 'publications', 50).forEach((item) => {
    object(item, ['id', 'publicationVersion', 'title', 'sourceProposalVersion', 'approvedVersion', 'approvedAt', 'publishedAt'], 'publicationSummary')
    validatePublicationSummary(item)
    if (ids.has(item.id) || versions.has(item.publicationVersion)) throw new TypeError('Versión publicada duplicada')
    ids.add(item.id); versions.add(item.publicationVersion)
  })
  const latest = [...value.items].sort((a, b) => b.publicationVersion - a.publicationVersion)[0]
  if (value.currentId !== (latest?.id ?? null)) throw new TypeError('Versión vigente inconsistente')
}

export function validateAcademicReviewSubmission(value) {
  object(value, ['expectedVersion'], 'reviewSubmission')
  number(value.expectedVersion, 'expectedVersion', 1)
}
export function validateAcademicReviewDecision(value) {
  object(value, ['expectedVersion', 'round', 'teacherId', 'decision', 'observation'], 'reviewDecision')
  number(value.expectedVersion, 'expectedVersion', 1)
  number(value.round, 'round', 1)
  string(value.teacherId, 'teacherId')
  if (!['conformity', 'changes-requested'].includes(value.decision) || typeof value.observation !== 'string' || value.observation.length > 1000 || value.observation.trim() !== value.observation || (value.decision === 'changes-requested' && !value.observation)) throw new TypeError('Decisión u observación inválida')
}
// Demo shortcut: conformity for every pending teacher of the current round, saved as one version.
export function validateAcademicReviewBulkConformity(value) {
  object(value, ['expectedVersion', 'round'], 'reviewBulkConformity')
  number(value.expectedVersion, 'expectedVersion', 1)
  number(value.round, 'round', 1)
}
export function validateAcademicTeacherReview(value, version = Number.MAX_SAFE_INTEGER) {
  object(value, ['round', 'submittedVersion', 'submittedAt', 'teachers', 'history'], 'teacherReview')
  number(value.round, 'round', 1)
  number(value.submittedVersion, 'submittedVersion', 1, version)
  const date = (v) => { if (typeof v !== 'string' || !Number.isFinite(Date.parse(v))) throw new TypeError('Fecha de revisión inválida') }
  const fingerprint = (v) => { if (typeof v !== 'string' || !/^[a-f0-9]{64}$/.test(v)) throw new TypeError('Huella de revisión inválida') }
  date(value.submittedAt)
  const ids = new Set()
  array(value.teachers, 'reviewTeachers', 200).forEach((teacher) => {
    object(teacher, ['teacherId', 'teacherName', 'fingerprint', 'status', 'observation', 'decisionVersion', 'decidedAt'], 'reviewTeacher')
    string(teacher.teacherId, 'teacherId'); string(teacher.teacherName, 'teacherName'); fingerprint(teacher.fingerprint)
    if (ids.has(teacher.teacherId) || !['pending', 'conformity', 'changes-requested', 'outdated'].includes(teacher.status) || typeof teacher.observation !== 'string' || teacher.observation.length > 1000) throw new TypeError('Respuesta docente inválida')
    ids.add(teacher.teacherId)
    if (teacher.decisionVersion !== null) { number(teacher.decisionVersion, 'decisionVersion', 1, version); date(teacher.decidedAt) }
    else if (teacher.decidedAt !== null) throw new TypeError('Fecha sin decisión')
    if (['conformity', 'changes-requested'].includes(teacher.status) && teacher.decisionVersion === null) throw new TypeError('Decisión sin versión')
    if (teacher.status === 'changes-requested' && !teacher.observation.trim()) throw new TypeError('Observación requerida')
  })
  array(value.history, 'reviewHistory', 200).forEach((event) => {
    object(event, ['type', 'version', 'round', 'at', 'teacherId', 'decision', 'observation', 'fingerprint'], 'reviewEvent')
    if (!['submitted', 'decision', 'invalidated'].includes(event.type)) throw new TypeError('Evento inválido')
    number(event.version, 'version', 1, version); number(event.round, 'round', 1, value.round); date(event.at)
    if (typeof event.observation !== 'string' || event.observation.length > 1000) throw new TypeError('Observación inválida')
    if (event.type === 'submitted') { if (event.teacherId !== null || event.decision !== null || event.fingerprint !== null) throw new TypeError('Envío inválido') }
    else { string(event.teacherId, 'teacherId'); fingerprint(event.fingerprint); if (event.type === 'decision' ? !['conformity', 'changes-requested'].includes(event.decision) : event.decision !== null) throw new TypeError('Evento docente inválido') }
  })
  if (!value.history.length) throw new TypeError('Historial requerido')
}
const states = ['complete', 'impossible', 'search-limit', 'invalid-input']
function string(value, path) {
  if (typeof value !== 'string' || !value.length || value.length > 2048) throw new TypeError(`${path}: texto inválido`)
}
function array(value, path, max = PLANNING_LIMITS.sessions) {
  if (!Array.isArray(value) || value.length > max || Array.from(value).some((item) => item === undefined)) throw new TypeError(`${path}: lista inválida`)
  return value
}
function strings(value, path) { array(value, path).forEach((item) => string(item, path)) }
export function validateAcademicDemandRequest(value) {
  object(value, ['revision', 'sourceId', 'targetPeriod', 'courses'], 'demandRequest')
  string(value.revision, 'revision')
  if (!demandSources.includes(value.sourceId) || value.targetPeriod !== '2027-I') throw new TypeError('Fuente o periodo de demanda no admitido')
  const ids = new Set()
  const maxCourses = value.sourceId === aggregateDemandSourceId ? PLANNING_LIMITS.courses : 32
  array(value.courses, 'courses', maxCourses).forEach((row) => {
    object(row, ['courseId', 'targetCapacity'], 'demandCourse')
    resourceId(row.courseId)
    number(row.targetCapacity, 'targetCapacity', 1)
    if (ids.has(row.courseId)) throw new TypeError('Curso duplicado en estimación')
    ids.add(row.courseId)
  })
}
export function validateAcademicDemandEstimate(value) {
  object(value, ['revision', 'source', 'rows'], 'demandEstimate')
  if (value.revision !== ACADEMIC_REVISION) throw new TypeError('Revisión de estimación incompatible')
  const source = value.source
  object(source, ['id', 'label', 'revision', 'kind', 'targetPeriod', 'cutoffPeriod', 'schoolId', 'planId', 'populationSize', 'recordCount', 'duplicateRecords', 'reference', 'limitations'], 'demandSource', ['evidenceClass'])
  const isAggregate = source.id === aggregateDemandSourceId
  if (!demandSources.includes(source.id) || source.kind !== 'synthetic' || source.targetPeriod !== '2027-I'
    || source.schoolId !== 'SISTEMAS') throw new TypeError('Procedencia de demanda inválida')
  if (isAggregate) {
    if (source.cutoffPeriod !== '2026-2' || source.planId !== 'PLAN-2018' || source.evidenceClass !== 'observed') {
      throw new TypeError('Procedencia de demanda agregada inválida')
    }
    for (const field of ['label', 'revision', 'reference']) string(source[field], field)
    number(source.populationSize, 'populationSize', 0, 0)
    number(source.recordCount, 'recordCount', 0, 100000)
    number(source.duplicateRecords, 'duplicateRecords', 0, 0)
  } else {
    if (source.cutoffPeriod !== '2026-1' || source.planId !== 'SYN-SIS-PLAN') throw new TypeError('Procedencia de demanda inválida')
    if (Object.hasOwn(source, 'evidenceClass') && source.evidenceClass !== 'local-only') throw new TypeError('Clasificación de evidencia inválida')
    for (const field of ['label', 'revision', 'reference']) string(source[field], field)
    for (const field of ['populationSize', 'recordCount', 'duplicateRecords']) number(source[field], field, 0, 1000)
    if (source.recordCount !== source.populationSize + source.duplicateRecords) throw new TypeError('Población inconsistente')
  }
  array(source.limitations, 'limitations', 32).forEach((item) => string(item, 'limitation'))
  if (!source.limitations.length) throw new TypeError('Faltan limitaciones de la estimación')
  const ids = new Set()
  const maxRows = isAggregate ? PLANNING_LIMITS.courses : 32
  array(value.rows, 'rows', maxRows).forEach((row) => {
    if (isAggregate) {
      object(row, ['courseId', 'eligible', 'retakeEligible', 'nonEligible', 'insufficient', 'baseDemand', 'targetCapacity', 'suggestedSections', 'reasons', 'estimationBasis', 'isFallback', 'observedSections', 'observedTotalCap', 'notice'], 'demandRow')
      resourceId(row.courseId)
      if (ids.has(row.courseId)) throw new TypeError('Curso duplicado en estimación')
      ids.add(row.courseId)
      for (const field of ['eligible', 'retakeEligible', 'nonEligible', 'insufficient']) number(row[field], field, 0, 0)
      number(row.baseDemand, 'baseDemand', 0, 10000)
      number(row.targetCapacity, 'targetCapacity', 1)
      const expectedSections = row.baseDemand > 0 ? Math.max(1, Math.ceil(row.baseDemand / row.targetCapacity)) : 0
      number(row.suggestedSections, 'suggestedSections', 0, 10000)
      if (row.suggestedSections !== expectedSections) throw new TypeError('Conteos de demanda inconsistentes')
      if (array(row.reasons, 'reasons', 0).length !== 0) throw new TypeError('Motivos inconsistentes')
      if (!demandEstimationBases.includes(row.estimationBasis) || typeof row.isFallback !== 'boolean'
        || row.isFallback !== (row.estimationBasis === 'cycle-average-fallback')) {
        throw new TypeError('Base de estimación o marca de respaldo inválida')
      }
      if (row.estimationBasis === 'course-history') {
        number(row.observedSections, 'observedSections', 1, 1000)
        number(row.observedTotalCap, 'observedTotalCap', 1, 100000)
        if (row.notice !== null) string(row.notice, 'notice')
      } else {
        if (row.observedSections !== null || row.observedTotalCap !== null) throw new TypeError('Datos observados incompatibles con el respaldo')
        string(row.notice, 'notice')
        if (row.estimationBasis === 'no-observed-offer' && (row.baseDemand !== 0 || row.suggestedSections !== 0)) {
          throw new TypeError('Un curso sin oferta observada debe conservar demanda y secciones en 0')
        }
      }
      return
    }
    object(row, ['courseId', 'eligible', 'retakeEligible', 'nonEligible', 'insufficient', 'baseDemand', 'targetCapacity', 'suggestedSections', 'reasons'], 'demandRow')
    resourceId(row.courseId)
    if (ids.has(row.courseId)) throw new TypeError('Curso duplicado en estimación')
    ids.add(row.courseId)
    for (const field of ['eligible', 'retakeEligible', 'nonEligible', 'insufficient', 'baseDemand']) number(row[field], field, 0, source.populationSize)
    number(row.targetCapacity, 'targetCapacity', 1)
    number(row.suggestedSections, 'suggestedSections', 0, source.populationSize)
    if (row.eligible + row.nonEligible + row.insufficient !== source.populationSize || row.retakeEligible > row.eligible
      || row.baseDemand !== row.eligible || row.suggestedSections !== Math.ceil(row.baseDemand / row.targetCapacity)) throw new TypeError('Conteos de demanda inconsistentes')
    const seen = new Set()
    const counts = { 'non-eligible': 0, insufficient: 0 }
    array(row.reasons, 'reasons', 32).forEach((reason) => {
      object(reason, ['category', 'code', 'message', 'count'], 'reason')
      if (!['non-eligible', 'insufficient'].includes(reason.category)) throw new TypeError('Categoría de motivo inválida')
      string(reason.code, 'code')
      string(reason.message, 'message')
      number(reason.count, 'count', 1, source.populationSize)
      const key = `${reason.category}:${reason.code}`
      if (seen.has(key)) throw new TypeError('Motivo repetido')
      seen.add(key)
      counts[reason.category] += reason.count
    })
    if (counts['non-eligible'] !== row.nonEligible || counts.insufficient !== row.insufficient) throw new TypeError('Motivos inconsistentes')
  })
}
/** F-0: per-section capacity override. The ordinal is bounded by the computed section count when the demand carries its own targetCapacity; otherwise the service checks it against the catalog default. */
function sectionCapacities(row) {
  const entries = array(row.sectionCapacities, 'sectionCapacities', 32)
  const ordinals = new Set()
  const count = Object.hasOwn(row, 'targetCapacity') ? Math.ceil(row.estimatedDemand / row.targetCapacity) : Number.MAX_SAFE_INTEGER
  entries.forEach((entry) => {
    object(entry, ['ordinal', 'capacity'], 'sectionCapacity')
    number(entry.ordinal, 'sectionCapacity.ordinal', 1, count)
    number(entry.capacity, 'sectionCapacity.capacity', 1, 1000)
    if (ordinals.has(entry.ordinal)) throw new TypeError('sectionCapacity.ordinal: repetido')
    ordinals.add(entry.ordinal)
  })
}
/** Half-open interval subtraction [startMinute, endMinute) per day, merged and sorted. */
export function subtractAcademicIntervals(availability, blockedIntervals) {
  let segments = availability.map((item) => ({
    day: item.day,
    startMinute: item.startMinute,
    endMinute: item.endMinute,
  }))
  for (const blocked of blockedIntervals) {
    const next = []
    for (const seg of segments) {
      if (seg.day !== blocked.day || seg.endMinute <= blocked.startMinute || seg.startMinute >= blocked.endMinute) {
        next.push(seg)
        continue
      }
      if (seg.startMinute < blocked.startMinute) {
        next.push({ day: seg.day, startMinute: seg.startMinute, endMinute: blocked.startMinute })
      }
      if (seg.endMinute > blocked.endMinute) {
        next.push({ day: seg.day, startMinute: blocked.endMinute, endMinute: seg.endMinute })
      }
    }
    segments = next
  }
  segments.sort((a, b) => a.day - b.day || a.startMinute - b.startMinute || a.endMinute - b.endMinute)
  const merged = []
  for (const seg of segments) {
    if (seg.startMinute >= seg.endMinute) continue
    const prev = merged.at(-1)
    if (prev && prev.day === seg.day && seg.startMinute <= prev.endMinute) {
      if (seg.endMinute > prev.endMinute) prev.endMinute = seg.endMinute
    } else {
      merged.push({ ...seg })
    }
  }
  return merged
}

export function mergeCourseWindowConstraint(previous, patch) {
  const next = {}
  const allowedDays = patch.allowedDays !== undefined ? [...new Set(patch.allowedDays)].sort((a, b) => a - b) : previous?.allowedDays
  if (allowedDays !== undefined) next.allowedDays = [...allowedDays]

  let minStart = patch.minStartMinute !== undefined ? patch.minStartMinute : previous?.minStartMinute
  let maxEnd = patch.maxEndMinute !== undefined ? patch.maxEndMinute : previous?.maxEndMinute
  if (minStart !== undefined && maxEnd !== undefined && minStart >= maxEnd) {
    if (patch.minStartMinute !== undefined && patch.maxEndMinute === undefined) maxEnd = undefined
    else if (patch.maxEndMinute !== undefined && patch.minStartMinute === undefined) minStart = undefined
  }
  if (minStart !== undefined) next.minStartMinute = minStart
  if (maxEnd !== undefined) next.maxEndMinute = maxEnd
  return next
}

export function validateCourseWindowConstraint(value, path = 'windowConstraint') {
  object(value, [], path, ['allowedDays', 'minStartMinute', 'maxEndMinute'])
  let hasField = false
  if (Object.hasOwn(value, 'allowedDays')) {
    hasField = true
    const days = array(value.allowedDays, `${path}.allowedDays`, 7)
    if (!days.length) throw new TypeError(`${path}.allowedDays: requiere al menos un día`)
    const seenDays = new Set()
    days.forEach((day) => {
      number(day, `${path}.allowedDays`, 1, 7)
      if (seenDays.has(day)) throw new TypeError(`${path}.allowedDays: día repetido`)
      seenDays.add(day)
    })
  }
  if (Object.hasOwn(value, 'minStartMinute')) {
    hasField = true
    number(value.minStartMinute, `${path}.minStartMinute`, 0, 1439)
  }
  if (Object.hasOwn(value, 'maxEndMinute')) {
    hasField = true
    number(value.maxEndMinute, `${path}.maxEndMinute`, 1, 1440)
  }
  if (!hasField) throw new TypeError(`${path}: requiere al menos una restricción de día u horario`)
  if (Object.hasOwn(value, 'minStartMinute') && Object.hasOwn(value, 'maxEndMinute') && value.minStartMinute >= value.maxEndMinute) {
    throw new TypeError(`${path}: minStartMinute debe ser menor que maxEndMinute`)
  }
}

export function validateAcademicRequest(value) {
  object(value, ['revision', 'demands'], 'request', ['resources', 'allocationPolicy', 'planningPolicy', 'existingAssignments', 'preserveExistingAssignments', 'priorityPreserveTeacherIds'])
  if (Object.hasOwn(value, 'planningPolicy')) validatePlanningPolicy(value.planningPolicy)
  if (Object.hasOwn(value, 'allocationPolicy') && !['preferences', 'balanced', 'first-feasible'].includes(value.allocationPolicy)) throw new TypeError('Política docente inválida')
  if (Object.hasOwn(value, 'resources')) validateAcademicResources(value.resources)
  if (Object.hasOwn(value, 'preserveExistingAssignments') && typeof value.preserveExistingAssignments !== 'boolean') {
    throw new TypeError('preserveExistingAssignments debe ser booleano')
  }
  if (Object.hasOwn(value, 'priorityPreserveTeacherIds')) {
    const ids = array(value.priorityPreserveTeacherIds, 'priorityPreserveTeacherIds', PLANNING_LIMITS.teachers)
    ids.forEach(resourceId)
    if (new Set(ids).size !== ids.length) throw new TypeError('priorityPreserveTeacherIds repetido')
  }
  if (Object.hasOwn(value, 'existingAssignments')) {
    const seenSessions = new Set()
    array(value.existingAssignments, 'existingAssignments', PLANNING_LIMITS.sessions).forEach((entry) => {
      object(entry, ['sessionId', 'sectionId', 'teacherId', 'roomId', 'day', 'startMinute', 'endMinute'], 'existingAssignment')
      resourceId(entry.sessionId)
      resourceId(entry.sectionId)
      resourceId(entry.teacherId)
      resourceId(entry.roomId)
      interval({ day: entry.day, startMinute: entry.startMinute, endMinute: entry.endMinute })
      if (seenSessions.has(entry.sessionId)) throw new TypeError('existingAssignments: sessionId repetido')
      seenSessions.add(entry.sessionId)
    })
  }
  string(value.revision, 'revision')
  const seen = new Set()
  array(value.demands, 'demands', PLANNING_LIMITS.courses).forEach((row) => {
    object(row, ['courseId', 'estimatedDemand'], 'demand', ['targetCapacity', 'patternId', 'deliveryMode', 'sectionCapacities', 'windowConstraint'])
    if (Object.hasOwn(row, 'deliveryMode') && !['continuous', 'split'].includes(row.deliveryMode)) throw new TypeError('Modalidad de sección inválida')
    string(row.courseId, 'courseId')
    number(row.estimatedDemand, 'estimatedDemand')
    if (Object.hasOwn(row, 'targetCapacity')) number(row.targetCapacity, 'targetCapacity', 1)
    if (Object.hasOwn(row, 'patternId')) string(row.patternId, 'patternId')
    if (Object.hasOwn(row, 'sectionCapacities')) sectionCapacities(row)
    if (Object.hasOwn(row, 'windowConstraint')) validateCourseWindowConstraint(row.windowConstraint, 'demand.windowConstraint')
    if (seen.has(row.courseId)) throw new TypeError('courseId: repetido')
    seen.add(row.courseId)
  })
}
function resourceId(value) {
  string(value, 'resource.id')
  if (value.length > 80 || value.trim() !== value) throw new TypeError('Identificación de recurso inválida')
}
function teacherResource(row) {
  object(row, ['id', 'name', 'courseIds', 'maxWeeklyMinutes', 'availability'], 'teacher', ['preferences', 'sectionLimits', 'facultyId', 'category', 'qualificationSource'])
  resourceId(row.id)
  if (Object.hasOwn(row, 'facultyId')) resourceId(row.facultyId)
  if (Object.hasOwn(row, 'category') && !['principal', 'asociado', 'auxiliar'].includes(row.category)) throw new TypeError('Categoría docente inválida')
  if (Object.hasOwn(row, 'qualificationSource') && row.qualificationSource !== 'synthetic') throw new TypeError('Procedencia docente inválida')
  string(row.name, 'teacher.name')
  if (!row.name.trim()) throw new TypeError('Nombre de docente requerido')
  strings(row.courseIds, 'courseIds')
  if (new Set(row.courseIds).size !== row.courseIds.length) throw new TypeError('Habilitación de curso repetida')
  number(row.maxWeeklyMinutes, 'maxWeeklyMinutes', 0, 10080)
  array(row.availability, 'availability', 32).forEach(interval)
  if (Object.hasOwn(row, 'preferences')) array(row.preferences, 'preferences', 32).forEach(interval)
  if (Object.hasOwn(row, 'sectionLimits')) {
    const limits = new Set()
    array(row.sectionLimits, 'sectionLimits', 128).forEach((limit) => {
      object(limit, ['courseId', 'maxSections'], 'sectionLimit')
      string(limit.courseId, 'sectionLimit.courseId')
      number(limit.maxSections, 'sectionLimit.maxSections', 0, 128)
      if (limits.has(limit.courseId)) throw new TypeError('Límite de secciones repetido')
      limits.add(limit.courseId)
    })
  }
}
function roomResource(row) {
  object(row, ['id', 'name', 'capacity', 'availability'], 'room', ['kind'])
  resourceId(row.id)
  string(row.name, 'room.name')
  if (!row.name.trim()) throw new TypeError('Nombre de aula requerido')
  number(row.capacity, 'capacity', 1)
  array(row.availability, 'availability', 32).forEach(interval)
  if (Object.hasOwn(row, 'kind') && !['classroom', 'laboratory'].includes(row.kind)) throw new TypeError('Tipo de aula inválido')
}
export function validateAcademicResources(value) {
  object(value, ['teachers', 'rooms'], 'resources')
  for (const [key, validate] of [['teachers', teacherResource], ['rooms', roomResource]]) {
    const ids = new Set()
    array(value[key], key, PLANNING_LIMITS[key]).forEach((row) => {
      validate(row)
      if (ids.has(row.id)) throw new TypeError(`${key}: identificación repetida`)
      ids.add(row.id)
    })
  }
}
export function readAcademicCohortScope(value, path) {
  if (!Object.hasOwn(value, 'schoolId') && !Object.hasOwn(value, 'planId')) return {}
  for (const key of ['schoolId', 'planId']) {
    const id = value[key]
    if (!Object.hasOwn(value, key) || typeof id !== 'string' || !id.length || id.length > 80 || id.trim() !== id) {
      throw new TypeError(`${path}.${key}: escuela y plan requieren identificadores de 1–80 caracteres sin espacios en los extremos`)
    }
  }
  return { schoolId: value.schoolId, planId: value.planId }
}

export function validateAcademicCatalog(value) {
  object(value, ['revision', 'courses', 'teachers', 'rooms', 'windows', 'startStepMinutes', 'maxExplorations'], 'catalog', ['source', 'referenceTeachers', 'referenceRooms'])
  if (Object.hasOwn(value, 'source')) {
    const fields = ['kind', 'reference', 'sourcePeriod', 'planningPeriod', 'assumptions']
    object(value.source, fields, 'source', ['synthetic'])
    for (const key of fields) string(value.source[key], `source.${key}`)
    if (Object.hasOwn(value.source, 'synthetic') && typeof value.source.synthetic !== 'boolean') {
      throw new TypeError('source.synthetic debe ser booleano')
    }
  }
  if (value.revision !== ACADEMIC_REVISION) throw new TypeError('Revisión de catálogo incompatible')
  const courseIds = new Set()
  array(value.courses, 'courses', 256).forEach((row) => {
    object(row, ['courseId', 'name', 'estimatedDemand', 'targetCapacity', 'weeklySessions'], 'course', ['cycle', 'credits', 'history', 'planningPatterns', 'schoolId', 'planId'])
    readAcademicCohortScope(row, 'course')
    string(row.courseId, 'courseId')
    string(row.name, 'name')
    if (courseIds.has(row.courseId)) throw new TypeError('Catálogo: curso repetido')
    courseIds.add(row.courseId)
    if (Object.hasOwn(row, 'cycle')) number(row.cycle, 'cycle')
    if (Object.hasOwn(row, 'credits')) number(row.credits, 'credits')
    if (Object.hasOwn(row, 'history')) {
      object(row.history, ['sections'], 'history')
      array(row.history.sections, 'history.sections', 256).forEach((section) => {
        object(section, ['sectionId', 'capacity', 'sessions'], 'history.section')
        string(section.sectionId, 'history.sectionId')
        number(section.capacity, 'history.capacity')
        array(section.sessions, 'history.sessions').forEach((session) => {
          object(session, ['day', 'startMinute', 'endMinute', 'room', 'teacherId', 'type'], 'history.session', ['teacherName'])
          if (Object.hasOwn(session, 'teacherName')) string(session.teacherName, 'teacherName')
          interval({ day: session.day, startMinute: session.startMinute, endMinute: session.endMinute })
          for (const key of ['room', 'teacherId', 'type']) string(session[key], key)
        })
      })
    }
    if (Object.hasOwn(row, 'planningPatterns')) {
      const patternIds = new Set()
      array(row.planningPatterns, 'planningPatterns').forEach((pattern) => {
        object(pattern, ['id', 'label', 'weeklySessions'], 'pattern')
        string(pattern.id, 'pattern.id')
        string(pattern.label, 'pattern.label')
        if (patternIds.has(pattern.id)) throw new TypeError('Patrón repetido')
        patternIds.add(pattern.id)
        if (!array(pattern.weeklySessions, 'pattern.weeklySessions').length) throw new TypeError('Patrón sin sesiones')
        pattern.weeklySessions.forEach((session) => {
          object(session, ['id', 'durationMinutes'], 'pattern.session', ['type'])
          if (Object.hasOwn(session, 'type')) string(session.type, 'session.type')
          string(session.id, 'session.id')
          number(session.durationMinutes, 'durationMinutes', 1, 1440)
        })
      })
    }
    number(row.estimatedDemand, 'estimatedDemand')
    number(row.targetCapacity, 'targetCapacity', 1)
    array(row.weeklySessions, 'weeklySessions').forEach((session) => {
      object(session, ['id', 'durationMinutes'], 'session', ['type'])
      if (Object.hasOwn(session, 'type')) string(session.type, 'session.type')
      string(session.id, 'session.id')
      number(session.durationMinutes, 'durationMinutes', 1, 1440)
    })
    if (!row.weeklySessions.length) throw new TypeError('Sesiones semanales requeridas')
  })
  if (Object.hasOwn(value, 'referenceTeachers')) {
    const ids = new Set()
    array(value.referenceTeachers, 'referenceTeachers', 256).forEach((row) => {
      object(row, ['id', 'name', 'courseIds'], 'referenceTeacher')
      resourceId(row.id)
      string(row.name, 'referenceTeacher.name')
      strings(row.courseIds, 'referenceTeacher.courseIds')
      if (ids.has(row.id) || row.courseIds.some((id) => !courseIds.has(id))) throw new TypeError('Docente de referencia inválido')
      ids.add(row.id)
    })
  }
  if (Object.hasOwn(value, 'referenceRooms')) {
    const ids = new Set()
    array(value.referenceRooms, 'referenceRooms', 64).forEach((row) => {
      object(row, ['id', 'name', 'capacity', 'kind', 'pavilion'], 'referenceRoom')
      roomResource({ id: row.id, name: row.name, capacity: row.capacity, kind: row.kind, availability: [] })
      if (!['AP', 'NP'].includes(row.pavilion) || ids.has(row.id)) throw new TypeError('Ambiente de referencia inválido')
      ids.add(row.id)
    })
  }
  array(value.teachers, 'teachers', 256).forEach(teacherResource)
  array(value.rooms, 'rooms', 32).forEach(roomResource)
  array(value.windows, 'windows', 32).forEach(interval)
  number(value.startStepMinutes, 'startStepMinutes', 1, 1440)
  number(value.maxExplorations, 'maxExplorations', 0, 100000)
}
export function validateAcademicProposal(value) {
  object(value, ['proposalId', 'createdAt', 'expiresAt', 'status', 'sections', 'assignments', 'pending', 'diagnostics', 'coverageComplete', 'counts', 'stats'], 'proposal', ['preferenceReport', 'editVersion', 'manuallyAdjustedSectionIds'])
  string(value.proposalId, 'proposalId')
  for (const field of ['createdAt', 'expiresAt']) {
    string(value[field], field)
    if (!Number.isFinite(Date.parse(value[field]))) throw new TypeError(`${field}: fecha inválida`)
  }
  if (!states.includes(value.status) || typeof value.coverageComplete !== 'boolean') throw new TypeError('Estado de propuesta inválido')
  array(value.sections, 'sections').forEach((row) => {
    object(row, ['sectionId', 'courseId', 'courseName', 'capacity'], 'section', ['deliveryMode', 'schoolId', 'planId'])
    readAcademicCohortScope(row, 'section')
    if (Object.hasOwn(row, 'deliveryMode') && !['continuous', 'split'].includes(row.deliveryMode)) throw new TypeError('Modalidad de sección inválida')
    for (const field of ['sectionId', 'courseId', 'courseName']) string(row[field], field)
    number(row.capacity, 'capacity', 1)
  })
  if (Object.hasOwn(value, 'editVersion') !== Object.hasOwn(value, 'manuallyAdjustedSectionIds')) throw new TypeError('Metadatos de revisión incompletos')
  if (Object.hasOwn(value, 'editVersion')) {
    number(value.editVersion, 'editVersion')
    strings(value.manuallyAdjustedSectionIds, 'manuallyAdjustedSectionIds')
    if (new Set(value.manuallyAdjustedSectionIds).size !== value.manuallyAdjustedSectionIds.length
      || value.manuallyAdjustedSectionIds.some((id) => !value.sections.some((section) => section.sectionId === id))
      || value.editVersion < value.manuallyAdjustedSectionIds.length
      || (value.editVersion > 0 && !value.manuallyAdjustedSectionIds.length)) throw new TypeError('Secciones ajustadas inválidas')
  }
  array(value.assignments, 'assignments').forEach((row) => {
    object(row, ['sessionId', 'sectionId', 'courseId', 'courseName', 'teacherId', 'teacherName', 'roomId', 'roomName', 'day', 'startMinute', 'endMinute'], 'assignment', ['sessionType'])
    if (Object.hasOwn(row, 'sessionType')) string(row.sessionType, 'sessionType')
    for (const field of ['sessionId', 'sectionId', 'courseId', 'courseName', 'teacherId', 'teacherName', 'roomId', 'roomName']) string(row[field], field)
    interval({ day: row.day, startMinute: row.startMinute, endMinute: row.endMinute })
    if (!value.sections.some((section) => section.sectionId === row.sectionId && section.courseId === row.courseId)) throw new TypeError('Asignación sin sección')
  })
  array(value.pending, 'pending').forEach((row) => {
    object(row, ['sessionId', 'sectionId', 'courseId', 'durationMinutes'], 'pending')
    for (const field of ['sessionId', 'sectionId', 'courseId']) string(row[field], field)
    number(row.durationMinutes, 'durationMinutes', 1, 1440)
  })
  array(value.diagnostics, 'diagnostics').forEach((row) => {
    object(row, ['code', 'message', 'sessionIds'], 'diagnostic')
    string(row.code, 'code')
    string(row.message, 'message')
    strings(row.sessionIds, 'sessionIds')
  })
  object(value.counts, ['sections', 'requiredSessions', 'scheduledSessions'], 'counts')
  for (const field of ['sections', 'requiredSessions', 'scheduledSessions']) number(value.counts[field], field, 0, PLANNING_LIMITS.sessions)
  if (value.counts.sections !== value.sections.length || value.counts.scheduledSessions !== value.assignments.length
    || value.counts.requiredSessions !== value.assignments.length + value.pending.length) throw new TypeError('Conteos inconsistentes')
  object(value.stats, ['exploredCandidates', 'candidateVisits', 'backtracks', 'limitReason'], 'stats')
  for (const field of ['exploredCandidates', 'candidateVisits', 'backtracks']) number(value.stats[field], field)
  if (![null, 'explorations', 'work', 'time'].includes(value.stats.limitReason)) throw new TypeError('Límite inválido')
  if (value.coverageComplete !== (value.status === 'complete') || (value.coverageComplete && value.pending.length)) throw new TypeError('Cobertura inconsistente')
  if (new Set(value.sections.map((row) => row.sectionId)).size !== value.sections.length
    || new Set([...value.assignments, ...value.pending].map((row) => row.sessionId)).size !== value.assignments.length + value.pending.length) throw new TypeError('Sección o componente repetido')
  for (const pending of value.pending) {
    if (!value.sections.some((section) => section.sectionId === pending.sectionId && section.courseId === pending.courseId)) throw new TypeError('Componente pendiente sin sección')
  }
  const hasLimitDiagnostic = value.diagnostics.some((diagnostic) => diagnostic.code === 'SEARCH_LIMIT')
  if (hasLimitDiagnostic && value.status !== 'search-limit') throw new TypeError('Diagnóstico SEARCH_LIMIT incompatible con el estado de la propuesta')
  if (value.status === 'search-limit' && value.stats.limitReason === null) throw new TypeError('Búsqueda inconclusa sin motivo de límite')
  if (value.status === 'complete' && value.sections.some((section) => !value.assignments.some((assignment) => assignment.sectionId === section.sectionId))) throw new TypeError('Propuesta completa con sección sin asignar')
  for (const section of value.sections) {
    const assignments = value.assignments.filter((assignment) => assignment.sectionId === section.sectionId)
    if (new Set(assignments.map((assignment) => assignment.teacherId)).size > 1) throw new TypeError('Sección con docentes responsables distintos')
    if (section.deliveryMode === 'continuous' && assignments.length > 1) {
      const ordered = [...assignments].sort((a, b) => a.startMinute - b.startMinute)
      if (ordered.some((assignment, index) => index > 0 && (assignment.day !== ordered[0].day || assignment.startMinute !== ordered[index - 1].endMinute))) throw new TypeError('Bloque continuo fragmentado')
    }
  }
  if (Object.hasOwn(value, 'preferenceReport')) {
    const report = value.preferenceReport
    object(report, ['policy', 'evaluatedSections', 'withinPreferenceSections', 'outsidePreferenceSections', 'withoutPreferenceSections', 'optimality'], 'preferenceReport')
    if (!['preferences', 'balanced', 'first-feasible'].includes(report.policy) || report.optimality !== 'not-proven') throw new TypeError('Informe de preferencias inválido')
    for (const key of ['evaluatedSections', 'withinPreferenceSections', 'outsidePreferenceSections', 'withoutPreferenceSections']) number(report[key], key, 0, PLANNING_LIMITS.sessions)
    if (report.evaluatedSections !== report.withinPreferenceSections + report.outsidePreferenceSections + report.withoutPreferenceSections
      || report.evaluatedSections > value.sections.length) throw new TypeError('Contadores de preferencias inconsistentes')
  }
}

export function validateAcademicAdjustment(value) {
  object(value, ['expectedVersion', 'sectionId', 'sessionIds', 'teacherId', 'day', 'startMinute', 'roomIds'], 'adjustment')
  number(value.expectedVersion, 'expectedVersion')
  resourceId(value.sectionId)
  resourceId(value.teacherId)
  number(value.day, 'day', 1, 7)
  number(value.startMinute, 'startMinute', 0, 1439)
  strings(value.sessionIds, 'sessionIds')
  strings(value.roomIds, 'roomIds')
  if (!value.sessionIds.length || value.sessionIds.length !== value.roomIds.length
    || new Set(value.sessionIds).size !== value.sessionIds.length) throw new TypeError('Componentes o ambientes del ajuste inválidos')
}

export function validateAcademicAdvisorRequest(value) {
  object(value, ['expectedEditVersion'], 'advisorRequest', ['selectedRecommendationIds'])
  if (value.selectedRecommendationIds !== undefined) {
    strings(value.selectedRecommendationIds, 'selectedRecommendationIds')
    if (new Set(value.selectedRecommendationIds).size !== value.selectedRecommendationIds.length) throw new TypeError('IDs duplicados')
  }
  number(value.expectedEditVersion, 'expectedEditVersion', 0)
}

export function validateAcademicAdvisorPatch(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('patch: objeto requerido')
  if (value.kind === 'increase_teacher_load') {
    object(value, ['kind', 'adjustments'], 'patch')
    const adjustments = array(value.adjustments, 'adjustments')
    if (!adjustments.length) throw new TypeError('adjustments: al menos un docente requerido')
    adjustments.forEach((row) => {
      object(row, ['teacherId', 'previousMaxWeeklyMinutes', 'nextMaxWeeklyMinutes'], 'adjustment')
      resourceId(row.teacherId)
      number(row.previousMaxWeeklyMinutes, 'previousMaxWeeklyMinutes', 0, 2400)
      number(row.nextMaxWeeklyMinutes, 'nextMaxWeeklyMinutes', 1, 2400)
      if (row.nextMaxWeeklyMinutes <= row.previousMaxWeeklyMinutes) throw new TypeError('nextMaxWeeklyMinutes debe superar a previousMaxWeeklyMinutes')
    })
    return
  }
  if (value.kind === 'enable_planning_window') {
    object(value, ['kind'], 'patch', ['allowAfternoon', 'allowSaturday'])
    if (value.allowAfternoon !== undefined && value.allowAfternoon !== true) throw new TypeError('allowAfternoon inválido')
    if (value.allowSaturday !== undefined && value.allowSaturday !== true) throw new TypeError('allowSaturday inválido')
    if (!value.allowAfternoon && !value.allowSaturday) throw new TypeError('enable_planning_window requiere al menos una ventana')
    return
  }
  if (value.kind === 'change_delivery_mode') {
    object(value, ['kind', 'courseIds', 'deliveryMode'], 'patch')
    if (value.deliveryMode !== 'split') throw new TypeError('deliveryMode debe ser split')
    strings(value.courseIds, 'courseIds')
    if (!value.courseIds.length) throw new TypeError('courseIds vacío')
    return
  }
  if (value.kind === 'incorporate_reference_resource') {
    object(value, ['kind', 'teacherIds', 'roomIds'], 'patch')
    if (!Array.isArray(value.teacherIds) || !Array.isArray(value.roomIds)) throw new TypeError('teacherIds/roomIds deben ser listas')
    value.teacherIds.forEach(resourceId)
    value.roomIds.forEach(resourceId)
    if (!value.teacherIds.length && !value.roomIds.length) throw new TypeError('incorporate_reference_resource requiere al menos un recurso')
    return
  }
  if (value.kind === 'enable_teacher_course') {
    object(value, ['kind', 'teacherId', 'courseIds'], 'patch')
    resourceId(value.teacherId)
    const courseIds = array(value.courseIds, 'courseIds', 8)
    if (!courseIds.length) throw new TypeError('courseIds vacío')
    courseIds.forEach(resourceId)
    if (new Set(courseIds).size !== courseIds.length) throw new TypeError('courseIds repetido')
    return
  }
  if (value.kind === 'restrict_teacher_availability') {
    object(value, ['kind', 'teacherId', 'blockedIntervals'], 'patch')
    resourceId(value.teacherId)
    const blocked = array(value.blockedIntervals, 'blockedIntervals', 32)
    if (!blocked.length) throw new TypeError('blockedIntervals: al menos un intervalo requerido')
    blocked.forEach(interval)
    return
  }
  if (value.kind === 'restrict_course_window') {
    object(value, ['kind', 'courseIds'], 'patch', ['allowedDays', 'minStartMinute', 'maxEndMinute'])
    const courseIds = array(value.courseIds, 'courseIds', PLANNING_LIMITS.courses)
    if (!courseIds.length) throw new TypeError('courseIds vacío')
    courseIds.forEach(resourceId)
    if (new Set(courseIds).size !== courseIds.length) throw new TypeError('courseIds repetido')
    const windowPayload = {}
    if (Object.hasOwn(value, 'allowedDays')) windowPayload.allowedDays = value.allowedDays
    if (Object.hasOwn(value, 'minStartMinute')) windowPayload.minStartMinute = value.minStartMinute
    if (Object.hasOwn(value, 'maxEndMinute')) windowPayload.maxEndMinute = value.maxEndMinute
    validateCourseWindowConstraint(windowPayload, 'patch')
    return
  }
  if (value.kind === 'preserve_existing_assignments') {
    object(value, ['kind'], 'patch', ['preserveManualOnly'])
    if (Object.hasOwn(value, 'preserveManualOnly') && typeof value.preserveManualOnly !== 'boolean') {
      throw new TypeError('preserveManualOnly debe ser booleano')
    }
    return
  }
  throw new TypeError('kind de recomendación desconocido')
}

export function validateAcademicAdvisorResponse(value) {
  object(value, ['proposalId', 'editVersion', 'source', 'summary', 'bottlenecks', 'recommendations'], 'advisorResponse', ['verifiedImpact', 'reasoningSteps', 'normativeContext'])
  if (value.normativeContext !== undefined) validateAcademicNormativeResponse(value.normativeContext)
  string(value.proposalId, 'proposalId')
  number(value.editVersion, 'editVersion', 0)
  object(value.source, ['mode', 'providerLabel'], 'source', ['fallbackReason'])
  if (!['llm-assisted', 'deterministic-fallback'].includes(value.source.mode)) throw new TypeError('source.mode inválido')
  if (value.source.providerLabel !== null) string(value.source.providerLabel, 'providerLabel')
  if (value.source.fallbackReason !== undefined
    && !['not_configured', 'timeout', 'rate_limited', 'upstream_error', 'invalid_llm_output'].includes(value.source.fallbackReason)) {
    throw new TypeError('source.fallbackReason inválido')
  }
  if (value.reasoningSteps !== undefined) array(value.reasoningSteps, 'reasoningSteps').forEach((step) => {
    object(step, ['toolName', 'inputSummary', 'outputSummary'], 'reasoningStep')
    if (!['inspect_bottlenecks', 'simulate_patches_cpsat'].includes(step.toolName)) throw new TypeError('Herramienta desconocida')
    string(step.inputSummary, 'inputSummary')
    string(step.outputSummary, 'outputSummary')
  })
  if (value.verifiedImpact !== undefined) {
    validateVerifiedImpactShape(value.verifiedImpact)
    if (value.verifiedImpact.recommendationIds.some((id) => !value.recommendations.some((r) => r.id === id))) {
      throw new TypeError('Recomendación desconocida o duplicada')
    }
  }
  string(value.summary, 'summary')
  array(value.bottlenecks, 'bottlenecks').forEach((row) => {
    object(row, ['category', 'title', 'detail', 'affectedSessionCount'], 'bottleneck')
    if (!['teacher_load', 'planning_window', 'missing_resource', 'delivery_mode', 'other'].includes(row.category)) {
      throw new TypeError('bottleneck.category inválido')
    }
    string(row.title, 'title')
    string(row.detail, 'detail')
    number(row.affectedSessionCount, 'affectedSessionCount', 0)
  })
  array(value.recommendations, 'recommendations').forEach((row) => {
    object(row, ['id', 'title', 'rationale', 'impactSummary', 'recommendedByDefault', 'patch'], 'recommendation')
    string(row.id, 'id')
    string(row.title, 'title')
    string(row.rationale, 'rationale')
    string(row.impactSummary, 'impactSummary')
    if (typeof row.recommendedByDefault !== 'boolean') throw new TypeError('recommendedByDefault debe ser booleano')
    validateAcademicAdvisorPatch(row.patch)
  })
}

const normativeSourceBase = 'https://medicina.unmsm.edu.pe/wp-content/uploads/2026/03/RESOLUCION-RECTORAL-001380-2026-R'
const normativeSources = [`${normativeSourceBase}.pdf`, `${normativeSourceBase}-ANEXO.pdf`]
function normativeDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value))
    || value.startsWith('0000-') || new Date(value).toISOString().slice(0, 10) !== value) throw new TypeError('Fecha normativa inválida')
}
export function validateAcademicNormativeRequest(value) {
  object(value, ['question', 'facultyId', 'academicPeriod', 'asOf', 'teacherType'], 'normativeRequest', ['previousQuestion'])
  if (typeof value.question !== 'string' || !value.question.trim() || value.question.trim().length > 1000) throw new TypeError('Pregunta normativa inválida')
  if (value.previousQuestion !== undefined && (typeof value.previousQuestion !== 'string' || !value.previousQuestion.trim() || value.previousQuestion.trim().length > 1000)) throw new TypeError('Antecedente normativo inválido')
  if (value.facultyId !== 'FISI' || !isPlanningPeriod(value.academicPeriod)
    || !['ordinario', 'contratado', 'unknown'].includes(value.teacherType)) throw new TypeError('Ámbito normativo inválido')
  normativeDate(value.asOf)
}
export function validateAcademicNormativeResponse(value, request) {
  object(value, ['revision', 'question', 'context', 'status', 'answer', 'retrievalMode', 'citations', 'gaps'], 'normativeResponse', ['generation', 'nextStep'])
  validateAcademicNormativeRequest({ question: value.question, ...value.context })
  object(value.context, ['facultyId', 'academicPeriod', 'asOf', 'teacherType'], 'normativeContext')
  if (value.question.trim() !== value.question || value.revision !== 'PA-NORMATIVE-1'
    || !['supported', 'not-determined', 'conflict'].includes(value.status)
    || !['hybrid', 'lexical-only', 'unavailable'].includes(value.retrievalMode)) throw new TypeError('Respuesta normativa inválida')
  if (typeof value.answer !== 'string' || !value.answer.trim() || value.answer.length > 6000) throw new TypeError('Respuesta normativa sin texto válido')
  if (value.nextStep !== undefined && (typeof value.nextStep !== 'string' || !value.nextStep.trim() || value.nextStep.length > 500)) throw new TypeError('Siguiente paso normativo inválido')
  array(value.citations, 'citations', 8).forEach((c) => {
    object(c, ['id', 'documentId', 'title', 'article', 'page', 'url', 'excerpt', 'sourceClass', 'scope', 'reviewedAt', 'effectiveFrom', 'effectiveTo'], 'citation')
    for (const key of ['id', 'documentId', 'title', 'article', 'excerpt']) string(c[key], key)
    number(c.page, 'page', 1)
    if (!normativeSources.includes(c.url) || c.sourceClass !== 'normative' || !['UNMSM', 'FISI'].includes(c.scope)) throw new TypeError('Fuente normativa inválida')
    normativeDate(c.reviewedAt)
    for (const key of ['effectiveFrom', 'effectiveTo']) if (c[key] !== null) normativeDate(c[key])
    if (c.effectiveFrom && c.effectiveTo && c.effectiveFrom > c.effectiveTo) throw new TypeError('Vigencia invertida')
    if ((c.effectiveFrom && c.effectiveFrom > value.context.asOf) || (c.effectiveTo && c.effectiveTo < value.context.asOf)) throw new TypeError('Cita fuera de fecha')
  })
  if (new Set(value.citations.map((c) => c.id)).size !== value.citations.length || (value.status !== 'not-determined' && !value.citations.length)) throw new TypeError('Citas inconsistentes')
  strings(value.gaps, 'gaps')
  if (value.generation !== undefined) {
    const g = value.generation
    object(g, ['mode', 'providerLabel'], 'normativeGeneration', ['fallbackReason'])
    if (!['llm-assisted', 'extractive'].includes(g.mode)
      || (g.providerLabel !== null && (typeof g.providerLabel !== 'string' || !g.providerLabel.trim()))
      || (g.mode === 'llm-assisted' && (g.providerLabel === null || g.fallbackReason !== undefined))
      || (g.mode === 'extractive' && g.providerLabel !== null)
      || (g.fallbackReason !== undefined && !['not_configured', 'timeout', 'upstream_error', 'invalid_llm_output', 'insufficient_evidence', 'disabled'].includes(g.fallbackReason))) throw new TypeError('Generación normativa inválida')
  }

  if (request) {
    validateAcademicNormativeRequest(request)
    if (value.question !== request.question.trim() || ['facultyId', 'academicPeriod', 'asOf', 'teacherType'].some((key) => value.context[key] !== request[key])) throw new TypeError('Respuesta normativa de otra consulta')
  }
}

function validateNormativeCitation(c, asOf) {
  object(c, ['id', 'documentId', 'title', 'article', 'page', 'url', 'excerpt', 'sourceClass', 'scope', 'reviewedAt', 'effectiveFrom', 'effectiveTo'], 'citation')
  for (const key of ['id', 'documentId', 'title', 'article', 'excerpt']) string(c[key], key)
  number(c.page, 'page', 1)
  if (!normativeSources.includes(c.url) || c.sourceClass !== 'normative' || !['UNMSM', 'FISI'].includes(c.scope)) throw new TypeError('Fuente normativa inválida')
  normativeDate(c.reviewedAt)
  for (const key of ['effectiveFrom', 'effectiveTo']) if (c[key] !== null) normativeDate(c[key])
  if (c.effectiveFrom && c.effectiveTo && c.effectiveFrom > c.effectiveTo) throw new TypeError('Vigencia invertida')
  if (asOf && ((c.effectiveFrom && c.effectiveFrom > asOf) || (c.effectiveTo && c.effectiveTo < asOf))) throw new TypeError('Cita fuera de fecha')
}

function validateVerifiedImpactShape(impact) {
  const counters = ['currentScheduledSessions', 'projectedScheduledSessions', 'requiredSessions', 'currentCompleteSections', 'projectedCompleteSections', 'totalSections']
  object(impact, [...counters, 'recommendationIds', 'solverStatus'], 'verifiedImpact', ['preservedSections', 'movedSections', 'preservedConformities', 'totalConformities'])
  counters.forEach((key) => number(impact[key], key, 0))
  strings(impact.recommendationIds, 'recommendationIds')
  if (new Set(impact.recommendationIds).size !== impact.recommendationIds.length) throw new TypeError('Recomendación duplicada en impacto')
  if (!['complete', 'impossible', 'search-limit'].includes(impact.solverStatus)) throw new TypeError('solverStatus inválido')
  if (impact.currentScheduledSessions > impact.requiredSessions || impact.projectedScheduledSessions > impact.requiredSessions
    || impact.currentCompleteSections > impact.totalSections || impact.projectedCompleteSections > impact.totalSections) throw new TypeError('Contadores fuera de rango')
  if (Object.hasOwn(impact, 'preservedSections')) number(impact.preservedSections, 'preservedSections', 0, impact.totalSections)
  if (Object.hasOwn(impact, 'movedSections')) number(impact.movedSections, 'movedSections', 0, impact.totalSections)
  if (Object.hasOwn(impact, 'preservedSections') && Object.hasOwn(impact, 'movedSections')
    && impact.preservedSections + impact.movedSections > impact.totalSections) {
    throw new TypeError('preservedSections + movedSections excede totalSections')
  }
  if (Object.hasOwn(impact, 'preservedConformities')) number(impact.preservedConformities, 'preservedConformities', 0, 256)
  if (Object.hasOwn(impact, 'totalConformities')) number(impact.totalConformities, 'totalConformities', 0, 256)
  if (Object.hasOwn(impact, 'preservedConformities') && Object.hasOwn(impact, 'totalConformities')
    && impact.preservedConformities > impact.totalConformities) {
    throw new TypeError('preservedConformities excede totalConformities')
  }
  if (impact.solverStatus === 'complete' && (impact.projectedScheduledSessions !== impact.requiredSessions
    || impact.projectedCompleteSections !== impact.totalSections)) throw new TypeError('Cobertura completa inconsistente')
}

function assistantText(value, name, max, min = 1) {
  if (typeof value !== 'string') throw new TypeError(`${name} inválido`)
  const length = [...value].length
  if (length < min || length > max) throw new TypeError(`${name} inválido`)
}
function assistantAction(value) {
  switch (value?.kind) {
    case 'simulate':
      object(value, ['kind'], 'action', ['constraints'])
      if (Object.hasOwn(value, 'constraints')) {
        array(value.constraints, 'action.constraints', 2).forEach((kind) => {
          if (!['avoid_saturday', 'avoid_load_increase'].includes(kind)) throw new TypeError('action.constraints inválidas')
        })
      }
      return
    case 'load_cap':
      object(value, ['kind', 'teacherType'], 'action')
      if (!['ordinario', 'contratado', 'unknown'].includes(value.teacherType)) throw new TypeError('action.teacherType inválido')
      return
    case 'simulate_teacher_load': {
      const amount = Object.hasOwn(value, 'deltaMinutes') ? 'deltaMinutes' : 'targetMinutes'
      object(value, ['kind', 'teacherId', amount], 'action')
      assistantText(value.teacherId, 'action.teacherId', 120)
      number(value[amount], `action.${amount}`, amount === 'deltaMinutes' ? 30 : 60, 2400)
      return
    }
    case 'find_eligible_teachers':
      object(value, ['kind', 'courseId'], 'action')
      assistantText(value.courseId, 'action.courseId', 64)
      return
    case 'audit':
    case 'authorization_rule':
    case 'diagnose_and_simulate':
    case 'read_review':
    case 'resolve_review':
      object(value, ['kind'], 'action')
      return
    default:
      throw new TypeError('action.kind inválido')
  }
}

function assistantEntity(value, candidate = false) {
  object(value, candidate ? ['kind', 'id', 'label'] : ['kind', 'id'], 'entity')
  if (!['teacher', 'course', 'section', 'room'].includes(value.kind)) throw new TypeError('entity.kind inválido')
  assistantText(value.id, 'entity.id', 120)
  if (candidate) assistantText(value.label, 'candidate.label', 200)
}
function assistantContext(value) {
  object(value, [], 'context', ['focusedEntities', 'lastOptionIds', 'activeConstraints'])
  if (value.focusedEntities !== undefined) array(value.focusedEntities, 'focusedEntities', 8).forEach((entry) => assistantEntity(entry))
  if (value.lastOptionIds !== undefined) array(value.lastOptionIds, 'lastOptionIds', 4).forEach((id) => {
    if (typeof id !== 'string') throw new TypeError('lastOptionIds inválido')
  })
  if (value.activeConstraints !== undefined) array(value.activeConstraints, 'activeConstraints', 8).forEach((constraint) => {
    object(constraint, ['kind'], 'constraint', ['subject', 'value'])
    if (!['avoid_saturday', 'avoid_afternoon', 'avoid_load_increase', 'avoid_split', 'target_teacher_minutes', 'delta_teacher_minutes', 'split_course', 'incorporate_reference', 'block_teacher_time', 'restrict_course_window', 'preserve_existing'].includes(constraint.kind)) throw new TypeError('constraint.kind inválido')
    if (constraint.subject !== undefined && constraint.subject !== null) assistantText(constraint.subject, 'constraint.subject', 120, 0)
    if (constraint.value !== undefined && constraint.value !== null) number(constraint.value, 'constraint.value', 0, 3600)
  })
}

function assistantReviewContext(value) {
  object(value, ['round', 'observations', 'conformingTeacherIds'], 'reviewContext')
  number(value.round, 'reviewContext.round', 1, 100)
  const seenObs = new Set()
  array(value.observations, 'reviewContext.observations', 64).forEach((entry) => {
    object(entry, ['teacherId', 'observation'], 'reviewObservation')
    resourceId(entry.teacherId)
    if (seenObs.has(entry.teacherId)) throw new TypeError('reviewObservation.teacherId repetido')
    seenObs.add(entry.teacherId)
    if (typeof entry.observation !== 'string' || !entry.observation.trim() || entry.observation.length > 1000) {
      throw new TypeError('reviewObservation.observation inválido')
    }
  })
  const conforming = array(value.conformingTeacherIds, 'reviewContext.conformingTeacherIds', PLANNING_LIMITS.teachers)
  conforming.forEach(resourceId)
  if (new Set(conforming).size !== conforming.length) throw new TypeError('reviewContext.conformingTeacherIds repetido')
}

export function validateAcademicAssistantRequest(value) {
  object(
    value,
    ['question', 'normativeScope'],
    'assistantRequest',
    ['intent', 'proposalId', 'expectedEditVersion', 'focusedSectionId', 'previousTurns', 'context', 'reviewContext', 'action'],
  )
  if (typeof value.question !== 'string' || !value.question.trim() || value.question.trim().length > 1000) {
    throw new TypeError('Pregunta del asistente inválida')
  }
  if (value.intent !== undefined && !['auto', 'chat', 'diagnose', 'simulate'].includes(value.intent)) {
    throw new TypeError('intent inválido')
  }
  if (value.proposalId !== undefined) {
    string(value.proposalId, 'proposalId')
    if (value.expectedEditVersion === undefined) throw new TypeError('expectedEditVersion requerido con proposalId')
    number(value.expectedEditVersion, 'expectedEditVersion', 0)
  } else if (value.expectedEditVersion !== undefined) {
    throw new TypeError('expectedEditVersion requiere proposalId')
  }
  if (value.context !== undefined) assistantContext(value.context)
  if (value.action !== undefined) assistantAction(value.action)
  if (value.reviewContext !== undefined) assistantReviewContext(value.reviewContext)
  if (value.focusedSectionId !== undefined) string(value.focusedSectionId, 'focusedSectionId')
  object(value.normativeScope, ['facultyId', 'academicPeriod', 'asOf', 'teacherType'], 'normativeScope')
  if (value.normativeScope.facultyId !== 'FISI' || !isPlanningPeriod(value.normativeScope.academicPeriod)
    || !['ordinario', 'contratado', 'unknown'].includes(value.normativeScope.teacherType)) {
    throw new TypeError('Ámbito normativo inválido')
  }
  normativeDate(value.normativeScope.asOf)
  if (value.previousTurns !== undefined) {
    array(value.previousTurns, 'previousTurns', 6).forEach((turn) => {
      object(turn, ['role', 'text'], 'previousTurn')
      if (!['user', 'assistant'].includes(turn.role)) throw new TypeError('role inválido')
      if (typeof turn.text !== 'string' || !turn.text.trim() || turn.text.length > 1000) throw new TypeError('previousTurn.text inválido')
    })
  }
}

const AUDIT_STATUSES = ['compliant', 'requires-authorization', 'blocking']
const AUDIT_CATEGORIES = ['coverage', 'teacher_load', 'planning_window', 'thesis_eligibility', 'delivery_mode', 'teacher_review', 'governance']

function assistantNormativeAudit(value, citationIdsSet) {
  object(
    value,
    [
      'overallStatus',
      'readyForApproval',
      'checkedTeachers',
      'checkedSections',
      'checkedAssignments',
      'blockingCount',
      'authorizationCount',
      'compliantCount',
      'checks',
      'disclaimer',
    ],
    'audit',
  )
  if (!AUDIT_STATUSES.includes(value.overallStatus)) throw new TypeError('audit.overallStatus inválido')
  if (typeof value.readyForApproval !== 'boolean') throw new TypeError('audit.readyForApproval inválido')
  number(value.checkedTeachers, 'audit.checkedTeachers', 0, PLANNING_LIMITS.teachers)
  number(value.checkedSections, 'audit.checkedSections', 0, PLANNING_LIMITS.sessions)
  number(value.checkedAssignments, 'audit.checkedAssignments', 0, PLANNING_LIMITS.sessions)
  number(value.blockingCount, 'audit.blockingCount', 0, 12)
  number(value.authorizationCount, 'audit.authorizationCount', 0, 12)
  number(value.compliantCount, 'audit.compliantCount', 0, 12)
  assistantText(value.disclaimer, 'audit.disclaimer', 300)
  const checks = array(value.checks, 'audit.checks', 12)
  if (!checks.length) throw new TypeError('audit.checks vacío')
  const seenCheckIds = new Set()
  let blockingCount = 0
  let authorizationCount = 0
  let compliantCount = 0
  checks.forEach((check) => {
    object(check, ['id', 'category', 'status', 'title', 'detail', 'affectedCount', 'items', 'citationIds'], 'auditCheck')
    assistantText(check.id, 'auditCheck.id', 64)
    if (seenCheckIds.has(check.id)) throw new TypeError('auditCheck.id repetido')
    seenCheckIds.add(check.id)
    if (!AUDIT_CATEGORIES.includes(check.category)) throw new TypeError('auditCheck.category inválido')
    if (!AUDIT_STATUSES.includes(check.status)) throw new TypeError('auditCheck.status inválido')
    assistantText(check.title, 'auditCheck.title', 160)
    assistantText(check.detail, 'auditCheck.detail', 400)
    number(check.affectedCount, 'auditCheck.affectedCount', 0, PLANNING_LIMITS.sessions)
    array(check.items, 'auditCheck.items', 12).forEach((item) => assistantText(item, 'auditCheck.item', 200))
    const checkCitations = array(check.citationIds, 'auditCheck.citationIds', 8)
    checkCitations.forEach((cid) => {
      string(cid, 'auditCheck.citationId')
      if (!citationIdsSet.has(cid)) throw new TypeError('auditCheck.citationIds refiere cita inexistente')
    })
    if (new Set(checkCitations).size !== checkCitations.length) throw new TypeError('auditCheck.citationIds duplicado')
    if (check.status === 'blocking') blockingCount += 1
    else if (check.status === 'requires-authorization') authorizationCount += 1
    else compliantCount += 1
  })
  if (value.blockingCount !== blockingCount || value.authorizationCount !== authorizationCount || value.compliantCount !== compliantCount) {
    throw new TypeError('Contadores de auditoría inconsistentes')
  }
  const expectedOverall = blockingCount > 0 ? 'blocking' : authorizationCount > 0 ? 'requires-authorization' : 'compliant'
  if (value.overallStatus !== expectedOverall) throw new TypeError('audit.overallStatus inconsistente')
  if (blockingCount > 0 && value.readyForApproval) throw new TypeError('audit.readyForApproval incompatible con bloqueos')
}

export function validateAcademicAssistantResponse(value, request) {
  object(
    value,
    ['revision', 'question', 'answer', 'source', 'trace', 'options', 'bottlenecks', 'citations', 'gaps', 'followUps'],
    'assistantResponse',
    value?.revision === 'PA-ASSISTANT-2' ? ['proposalId', 'editVersion', 'normativeStatus', 'clarification', 'context', 'audit'] : ['proposalId', 'editVersion', 'normativeStatus'],
  )
  const v2 = value.revision === 'PA-ASSISTANT-2'
  if (!v2 && value.revision !== 'PA-ASSISTANT-1') throw new TypeError('Revisión de asistente inválida')
  if (typeof value.question !== 'string' || !value.question.trim() || value.question.length > 1000) throw new TypeError('question inválido')
  if (typeof value.answer !== 'string' || !value.answer.trim() || value.answer.length > 4000) throw new TypeError('answer inválido')
  if (value.proposalId !== undefined) string(value.proposalId, 'proposalId')
  if (value.editVersion !== undefined) number(value.editVersion, 'editVersion', 0)
  if (value.normativeStatus !== undefined && !['supported', 'not-determined', 'conflict'].includes(value.normativeStatus)) {
    throw new TypeError('normativeStatus inválido')
  }
  object(value.source, ['mode', 'providerLabel'], 'source', ['fallbackReason'])
  if (!['llm-assisted', 'autonomous-deterministic'].includes(value.source.mode)) throw new TypeError('source.mode inválido')
  if (value.source.providerLabel !== null) string(value.source.providerLabel, 'providerLabel')
  if (value.source.fallbackReason !== undefined
    && !['not_configured', 'timeout', 'rate_limited', 'upstream_error', 'invalid_llm_output', 'disabled'].includes(value.source.fallbackReason)) {
    throw new TypeError('source.fallbackReason inválido')
  }
  if (v2 && value.context !== undefined) assistantContext(value.context)
  if (v2 && value.clarification !== undefined) {
    object(value.clarification, ['question', 'candidates'], 'clarification')
    assistantText(value.clarification.question, 'clarification.question', 300)
    const candidates = array(value.clarification.candidates, 'candidates', 6)
    if (candidates.length < 2) throw new TypeError('clarification.candidates insuficientes')
    candidates.forEach((candidate) => assistantEntity(candidate, true))
  }
  array(value.trace, 'trace', v2 ? 16 : 12).forEach((step) => {
    if (v2) {
      object(step, ['agent', 'tool', 'label'], 'traceStep', ['summary'])
      if (!['router', 'diagnosis', 'entity', 'scenario', 'normative', 'guard', 'writer'].includes(step.agent)) throw new TypeError('trace.agent inválido')
      if (typeof step.tool !== 'string' || !/^[a-z_]{1,48}$/.test(step.tool)) throw new TypeError('trace.tool inválido')
      assistantText(step.label, 'trace.label', 200)
      if (step.summary !== undefined && step.summary !== null) assistantText(step.summary, 'trace.summary', 300, 0)
      return
    }
    object(step, ['tool', 'label'], 'traceStep', ['summary'])
    if (!['inspect_schedule', 'inspect_entity', 'explore_scenarios', 'query_regulations'].includes(step.tool)) {
      throw new TypeError('Herramienta de asistente desconocida')
    }
    string(step.label, 'label')
    if (step.summary !== undefined) string(step.summary, 'summary')
  })
  const optionIds = new Set()
  array(value.options, 'options', 4).forEach((opt) => {
    object(opt, ['id', 'label', 'summary', 'recommendationIds', 'patches', 'impact', 'details'], 'option', ['recommended', 'requiresAuthorization'])
    string(opt.id, 'option.id')
    if (optionIds.has(opt.id)) throw new TypeError('option.id duplicado')
    optionIds.add(opt.id)
    string(opt.label, 'option.label')
    string(opt.summary, 'option.summary')
    if (opt.recommended !== undefined && typeof opt.recommended !== 'boolean') throw new TypeError('recommended inválido')
    if (opt.requiresAuthorization !== undefined && typeof opt.requiresAuthorization !== 'boolean') throw new TypeError('requiresAuthorization inválido')
    strings(opt.recommendationIds, 'recommendationIds')
    const patches = array(opt.patches, 'patches', 20)
    if (!patches.length) throw new TypeError('option.patches vacío')
    patches.forEach(validateAcademicAdvisorPatch)
    validateVerifiedImpactShape(opt.impact)
    strings(opt.details, 'details')
  })
  array(value.bottlenecks, 'bottlenecks', 12).forEach((row) => {
    object(row, ['category', 'title', 'detail', 'affectedSessionCount'], 'bottleneck')
    if (!['teacher_load', 'planning_window', 'missing_resource', 'delivery_mode', 'other'].includes(row.category)) {
      throw new TypeError('bottleneck.category inválido')
    }
    string(row.title, 'title')
    string(row.detail, 'detail')
    number(row.affectedSessionCount, 'affectedSessionCount', 0)
  })
  const asOf = request?.normativeScope?.asOf
  array(value.citations, 'citations', 8).forEach((c) => validateNormativeCitation(c, asOf))
  const citationIdsSet = new Set(value.citations.map((c) => c.id))
  if (citationIdsSet.size !== value.citations.length) throw new TypeError('Citas duplicadas')
  if (v2 && value.audit !== undefined) assistantNormativeAudit(value.audit, citationIdsSet)
  strings(value.gaps, 'gaps')
  array(value.followUps, 'followUps', 4).forEach((chip) => {
    if (typeof chip === 'string') {
      string(chip, 'followUps')
      return
    }
    object(chip, ['label', 'action'], 'followUp')
    assistantText(chip.label, 'followUp.label', 2048)
    assistantAction(chip.action)
  })
  if (request) {
    validateAcademicAssistantRequest(request)
    if (value.question !== request.question.trim()) throw new TypeError('Respuesta de otra pregunta')
    if (request.proposalId !== undefined && (value.proposalId !== request.proposalId || value.editVersion !== request.expectedEditVersion)) {
      throw new TypeError('Respuesta de propuesta desactualizada')
    }
  }
}
