// Versioned synthetic base built from observed 2026-2 aggregate enrollment counts.
// Evidence class: observed (partial scope: plan 2018 only, excludes plan 2023 offer).
// Contains no personal data, student identifiers, or teacher names/codes.

export const OBSERVED_AGGREGATE_2026_2_SOURCE_ID = 'observed-aggregate-2026-2'
export const OBSERVED_AGGREGATE_2026_2_REVISION = 'DEMAND-AGG-2026-2-V1'
export const OBSERVED_AGGREGATE_2026_2_CUTOFF_PERIOD = '2026-2'
export const OBSERVED_AGGREGATE_2026_2_PLAN_ID = 'PLAN-2018'
export const OBSERVED_AGGREGATE_2026_2_LABEL =
  'Agregado de matrícula 2026-2 · Sistemas · plan 2018 (programación SUM, 07-12-2026) · base sintética, alcance parcial: no incluye la oferta del plan 2023'
export const OBSERVED_AGGREGATE_2026_2_REFERENCE =
  'shared/academic-demand-aggregate-2026-2.mjs:programacion-sum-2026-2-plan-2018'

export const OBSERVED_AGGREGATE_2026_2_LIMITATIONS = Object.freeze([
  'Evidencia observada de alcance parcial: corresponde únicamente a matrícula agregada 2026-2 de Sistemas (plan 2018) y no incluye la oferta del plan 2023.',
  'Se usa como base sintética de demanda inicial en planificación local; no es pronóstico oficial ni representa la oferta completa de la facultad.',
  'Los conteos son matrículas-curso agregadas (1320 en 50 asignaturas); no exponen estudiantes únicos ni identidades personales.',
  'Seis cursos del catálogo PA-DEMO (20118034, 20118041, INO104, INO106, INO204, INO205) no tuvieron oferta observada en 2026-2 (plan 2018) y conservan demanda 0 por defecto.',
  'Si un curso sin registro de oferta carece de historial propio y no está marcado sin oferta observada, el estimador usa el promedio por curso de su ciclo en 2026-2 como respaldo explícito.',
])

export const NO_OBSERVED_OFFER_NOTICE_2026_2 = 'Sin oferta observada en 2026-2 (plan 2018)'

/**
 * Tuple format: [courseId, cycle, enrolled, observedSections, observedTotalCap]
 */
const RAW_OBSERVED_ROWS = Object.freeze([
  ['INE002', 1, 1, 1, 5],
  ['INE013', 1, 9, 3, 15],
  ['INO201', 2, 15, 5, 27],
  ['INO202', 2, 10, 4, 20],
  ['INO203', 2, 1, 1, 5],
  ['INO206', 2, 16, 6, 30],
  ['INO207', 2, 3, 1, 5],
  ['20118031', 3, 3, 1, 5],
  ['20118035', 3, 1, 1, 5],
  ['20118036', 3, 2, 1, 5],
  ['20118037', 3, 1, 1, 5],
  ['20118046', 4, 3, 1, 5],
  ['20118047', 4, 3, 1, 5],
  ['20118051', 5, 5, 1, 5],
  ['20118053', 5, 9, 2, 12],
  ['20118054', 5, 3, 1, 5],
  ['20118055', 5, 25, 3, 33],
  ['20118056', 5, 2, 2, 20],
  ['20118061', 6, 10, 1, 11],
  ['20118062', 6, 6, 3, 15],
  ['20118063', 6, 12, 3, 21],
  ['20118064', 6, 4, 3, 11],
  ['20118065', 6, 12, 2, 15],
  ['20118066', 6, 11, 3, 15],
  ['20118067', 6, 13, 2, 15],
  ['20118071', 7, 13, 1, 13],
  ['20118072', 7, 16, 2, 21],
  ['20118073', 7, 12, 1, 12],
  ['20118075', 7, 11, 2, 13],
  ['20118076', 7, 14, 1, 15],
  ['20118077', 7, 20, 1, 30],
  ['20118081', 8, 23, 7, 36],
  ['20118082', 8, 30, 4, 35],
  ['20118083', 8, 41, 4, 64],
  ['20118084', 8, 18, 1, 30],
  ['20118085', 8, 23, 3, 24],
  ['20118086', 8, 32, 4, 49],
  ['20118087', 8, 27, 1, 40],
  ['20118091', 9, 52, 4, 64],
  ['20118092', 9, 41, 1, 43],
  ['20118093', 9, 17, 1, 30],
  ['20118094', 9, 47, 2, 90],
  ['20118095', 9, 26, 1, 45],
  ['20118096', 9, 19, 1, 45],
  ['20118097', 9, 55, 3, 135],
  ['20118101', 10, 126, 10, 160],
  ['20118102', 10, 129, 4, 162],
  ['20118103', 10, 127, 5, 189],
  ['20118104', 10, 106, 3, 117],
  ['20118105', 10, 115, 3, 131],
])

export const OBSERVED_AGGREGATE_2026_2_ROWS = Object.freeze(
  RAW_OBSERVED_ROWS.map(([courseId, cycle, enrolled, observedSections, observedTotalCap]) =>
    Object.freeze({ courseId, cycle, enrolled, observedSections, observedTotalCap }),
  ),
)

export const OBSERVED_AGGREGATE_2026_2_NO_OFFER_COURSE_IDS = Object.freeze([
  '20118034',
  '20118041',
  'INO104',
  'INO106',
  'INO204',
  'INO205',
])

export const OBSERVED_AGGREGATE_2026_2_TOTAL_ENROLLMENTS = OBSERVED_AGGREGATE_2026_2_ROWS.reduce(
  (sum, row) => sum + row.enrolled,
  0,
)

export const OBSERVED_AGGREGATE_2026_2_TOTAL_OBSERVED_SECTIONS = OBSERVED_AGGREGATE_2026_2_ROWS.reduce(
  (sum, row) => sum + row.observedSections,
  0,
)

export function createObservedAggregateDataset(
  rows = OBSERVED_AGGREGATE_2026_2_ROWS,
  noObservedOfferCourseIds = OBSERVED_AGGREGATE_2026_2_NO_OFFER_COURSE_IDS,
  label = OBSERVED_AGGREGATE_2026_2_LABEL,
) {
  const rowsByCourse = new Map()
  const cycleBuckets = new Map()
  for (const row of rows) {
    if (rowsByCourse.has(row.courseId)) {
      throw new TypeError(`Curso duplicado en agregado observado: ${row.courseId}`)
    }
    const copy = Object.freeze({ ...row })
    rowsByCourse.set(row.courseId, copy)
    const bucket = cycleBuckets.get(row.cycle) ?? { sumEnrolled: 0, courseCount: 0 }
    bucket.sumEnrolled += row.enrolled
    bucket.courseCount += 1
    cycleBuckets.set(row.cycle, bucket)
  }
  const noObservedOfferSet = new Set(noObservedOfferCourseIds)
  for (const courseId of noObservedOfferSet) {
    if (rowsByCourse.has(courseId)) {
      throw new TypeError(`Curso ${courseId} figura a la vez con historial y sin oferta observada`)
    }
  }
  const cycleAverages = new Map()
  for (const [cycle, bucket] of cycleBuckets.entries()) {
    const exactAverage = bucket.sumEnrolled / bucket.courseCount
    cycleAverages.set(
      cycle,
      Object.freeze({
        cycle,
        courseCount: bucket.courseCount,
        totalEnrolled: bucket.sumEnrolled,
        averageDemand: Math.round(exactAverage),
        exactAverage,
      }),
    )
  }
  const totalEnrollments = [...rowsByCourse.values()].reduce((sum, row) => sum + row.enrolled, 0)
  const totalObservedSections = [...rowsByCourse.values()].reduce((sum, row) => sum + row.observedSections, 0)
  return {
    label,
    evidenceClass: 'observed',
    rowsByCourse,
    noObservedOfferCourseIds: noObservedOfferSet,
    cycleAverages,
    totalEnrollments,
    totalObservedSections,
  }
}

export const OBSERVED_AGGREGATE_2026_2_DATASET = createObservedAggregateDataset()

export function resolveObservedAggregateCourseDemand(course, dataset = OBSERVED_AGGREGATE_2026_2_DATASET) {
  const direct = dataset.rowsByCourse.get(course.courseId)
  if (direct) {
    return {
      courseId: course.courseId,
      baseDemand: direct.enrolled,
      estimationBasis: 'course-history',
      isFallback: false,
      observedSections: direct.observedSections,
      observedTotalCap: direct.observedTotalCap,
      notice: null,
    }
  }
  if (dataset.noObservedOfferCourseIds.has(course.courseId)) {
    return {
      courseId: course.courseId,
      baseDemand: 0,
      estimationBasis: 'no-observed-offer',
      isFallback: false,
      observedSections: null,
      observedTotalCap: null,
      notice: NO_OBSERVED_OFFER_NOTICE_2026_2,
    }
  }
  if (typeof course.cycle === 'number' && Number.isInteger(course.cycle)) {
    const cycleAggregate = dataset.cycleAverages.get(course.cycle)
    if (cycleAggregate) {
      return {
        courseId: course.courseId,
        baseDemand: cycleAggregate.averageDemand,
        estimationBasis: 'cycle-average-fallback',
        isFallback: true,
        observedSections: null,
        observedTotalCap: null,
        notice: `Respaldo por ciclo: promedio del ciclo ${course.cycle} en 2026-2 (${cycleAggregate.averageDemand} alumnos; ${cycleAggregate.courseCount} cursos observados, sin historial del curso).`,
      }
    }
  }
  return {
    courseId: course.courseId,
    baseDemand: 0,
    estimationBasis: 'no-observed-offer',
    isFallback: false,
    observedSections: null,
    observedTotalCap: null,
    notice: `${NO_OBSERVED_OFFER_NOTICE_2026_2}; sin promedio de ciclo disponible`,
  }
}

export function validateObservedAggregateAgainstCatalog(catalog, dataset = OBSERVED_AGGREGATE_2026_2_DATASET) {
  const byCourse = new Map(catalog.courses.map((course) => [course.courseId, course]))
  const missingObserved = []
  const cycleMismatches = []
  for (const row of dataset.rowsByCourse.values()) {
    const course = byCourse.get(row.courseId)
    if (!course) {
      missingObserved.push(row.courseId)
      continue
    }
    if (course.cycle !== undefined && course.cycle !== row.cycle) {
      cycleMismatches.push(`${row.courseId} (catálogo ciclo ${course.cycle}, observado ciclo ${row.cycle})`)
    }
  }
  const missingNoOffer = [...dataset.noObservedOfferCourseIds].filter((courseId) => !byCourse.has(courseId))
  if (missingObserved.length > 0 || missingNoOffer.length > 0) {
    const missingAll = [...missingObserved, ...missingNoOffer]
    throw new TypeError(`El agregado observado 2026-2 contiene cursos ausentes en el catálogo PA-DEMO: ${missingAll.join(', ')}`)
  }
  if (cycleMismatches.length > 0) {
    throw new TypeError(`El agregado observado 2026-2 tiene ciclos inconsistentes con el catálogo: ${cycleMismatches.join('; ')}`)
  }
}
