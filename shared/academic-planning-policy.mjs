// Explicit local demo parameters supplied by the project operator, not official statistics.
export const PLANNING_LIMITS = Object.freeze({ courses: 96, teachers: 128, rooms: 128, sessions: 1024 })
export const THESIS_COURSE_IDS = Object.freeze(['20118081', '20118091', '20118101'])
export const DEFAULT_SECTION_OPENING_RULES = Object.freeze({
  defaultTargetCapacity: 45,
  thesisTargetCapacity: 15,
  thesisCourseIds: THESIS_COURSE_IDS,
  minimumSectionsWhenPositiveDemand: 1,
})

export function validateSectionOpeningRules(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Object.keys(value).sort().join(',') !== 'defaultTargetCapacity,minimumSectionsWhenPositiveDemand,thesisCourseIds,thesisTargetCapacity') {
    throw new TypeError('Reglas de apertura de secciones inválidas')
  }
  if (!Number.isSafeInteger(value.defaultTargetCapacity) || value.defaultTargetCapacity < 1
    || !Number.isSafeInteger(value.thesisTargetCapacity) || value.thesisTargetCapacity < 1
    || !Number.isSafeInteger(value.minimumSectionsWhenPositiveDemand) || value.minimumSectionsWhenPositiveDemand < 1
    || !Array.isArray(value.thesisCourseIds)
    || value.thesisCourseIds.some((id) => typeof id !== 'string' || !id.trim() || id !== id.trim())) {
    throw new TypeError('Parámetros de apertura de secciones inválidos')
  }
}

export function resolveCourseTargetCapacity(courseId, rules = DEFAULT_SECTION_OPENING_RULES, catalogTargetCapacity) {
  if (typeof courseId !== 'string' || !courseId.trim() || courseId !== courseId.trim()) {
    throw new TypeError('courseId: identificador inválido')
  }
  validateSectionOpeningRules(rules)
  if (catalogTargetCapacity !== undefined && (!Number.isSafeInteger(catalogTargetCapacity) || catalogTargetCapacity < 1)) {
    throw new TypeError('catalogTargetCapacity: entero positivo requerido')
  }
  if (rules.thesisCourseIds.includes(courseId)) return rules.thesisTargetCapacity
  return catalogTargetCapacity ?? rules.defaultTargetCapacity
}

/**
 * Largest capacity in [1, maxCapacity] whose ceil(enrolled / capacity) is closest to the observed section count.
 * Reproduces the observed offer (small groups included) while keeping sections derived from demand.
 */
export function fitCapacityToObservedSections(enrolled, observedSections, maxCapacity) {
  if (!Number.isSafeInteger(enrolled) || enrolled < 1) throw new TypeError('enrolled: se esperaba un entero positivo')
  if (!Number.isSafeInteger(observedSections) || observedSections < 1) throw new TypeError('observedSections: se esperaba un entero positivo')
  if (!Number.isSafeInteger(maxCapacity) || maxCapacity < 1) throw new TypeError('maxCapacity: se esperaba un entero positivo')
  let best = maxCapacity
  let bestGap = Math.abs(Math.ceil(enrolled / maxCapacity) - observedSections)
  for (let capacity = maxCapacity - 1; capacity >= 1 && bestGap > 0; capacity -= 1) {
    const gap = Math.abs(Math.ceil(enrolled / capacity) - observedSections)
    if (gap < bestGap) { best = capacity; bestGap = gap }
  }
  return best
}

/** Default capacity: fitted to the observed section count when the course has observed history, else the rule capacity. */
export function resolveDefaultTargetCapacity(courseId, demandMeta, rules = DEFAULT_SECTION_OPENING_RULES) {
  const ruleCapacity = resolveCourseTargetCapacity(courseId, rules)
  if (demandMeta?.estimationBasis !== 'course-history' || !(demandMeta.baseDemand > 0)
    || !Number.isSafeInteger(demandMeta.observedSections) || demandMeta.observedSections < 1) return ruleCapacity
  return fitCapacityToObservedSections(demandMeta.baseDemand, demandMeta.observedSections, ruleCapacity)
}

export function calculateOpenedSections(estimatedDemand, targetCapacity, rules = DEFAULT_SECTION_OPENING_RULES) {
  validateSectionOpeningRules(rules)
  if (!Number.isSafeInteger(estimatedDemand) || estimatedDemand < 0) {
    throw new TypeError('estimatedDemand: se esperaba un entero seguro mayor o igual a cero')
  }
  if (!Number.isSafeInteger(targetCapacity) || targetCapacity < 1) {
    throw new TypeError('targetCapacity: se esperaba un entero seguro mayor que cero')
  }
  if (estimatedDemand === 0) return 0
  return Math.max(rules.minimumSectionsWhenPositiveDemand, Math.ceil(estimatedDemand / targetCapacity))
}

export function validateEligibleChoiceRateInput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new TypeError('eligibleChoiceRate: se esperaba un objeto plano')
  }
  const required = ['courseId', 'eligibleCount', 'historicalChoiceRate', 'targetCapacity']
  const optional = ['rounding']
  const keys = Object.keys(value)
  if (required.some((key) => !Object.hasOwn(value, key))
    || keys.some((key) => !required.includes(key) && !optional.includes(key))) {
    throw new TypeError('eligibleChoiceRate: campos ausentes o no permitidos')
  }
  if (typeof value.courseId !== 'string' || !value.courseId.trim() || value.courseId !== value.courseId.trim()) {
    throw new TypeError('courseId: identificador inválido')
  }
  if (!Number.isSafeInteger(value.eligibleCount) || value.eligibleCount < 0) {
    throw new TypeError('eligibleCount: entero mayor o igual a cero requerido')
  }
  if (typeof value.historicalChoiceRate !== 'number' || !Number.isFinite(value.historicalChoiceRate)
    || value.historicalChoiceRate < 0 || value.historicalChoiceRate > 1) {
    throw new TypeError('historicalChoiceRate: proporción finita entre 0 y 1 requerida')
  }
  if (!Number.isSafeInteger(value.targetCapacity) || value.targetCapacity < 1) {
    throw new TypeError('targetCapacity: entero positivo requerido')
  }
  if (Object.hasOwn(value, 'rounding') && !['round', 'ceil', 'floor'].includes(value.rounding)) {
    throw new TypeError('rounding: debe ser round, ceil o floor')
  }
}

export function estimateDemandFromEligibleRate(input, rules = DEFAULT_SECTION_OPENING_RULES) {
  validateEligibleChoiceRateInput(input)
  validateSectionOpeningRules(rules)
  const rawDemand = input.eligibleCount * input.historicalChoiceRate
  const rounding = input.rounding ?? 'round'
  const estimatedDemand = rounding === 'ceil'
    ? Math.ceil(rawDemand)
    : rounding === 'floor'
      ? Math.floor(rawDemand)
      : Math.round(rawDemand)
  return {
    courseId: input.courseId,
    model: 'eligible-x-choice-rate',
    eligibleCount: input.eligibleCount,
    historicalChoiceRate: input.historicalChoiceRate,
    rawDemand,
    estimatedDemand,
    targetCapacity: input.targetCapacity,
    requiredSections: calculateOpenedSections(estimatedDemand, input.targetCapacity, rules),
  }
}
export function isPlanningPeriod(value) {
  return typeof value === 'string' && /^(20\d{2})-(I|II)$/.test(value)
}
export function validatePlanningPolicy(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'allowAfternoon,allowSaturday,period,revision'
    || value.revision !== 'FISI-PLANNING-1' || !isPlanningPeriod(value.period)
    || typeof value.allowAfternoon !== 'boolean' || typeof value.allowSaturday !== 'boolean') {
    throw new TypeError('Política local de planificación inválida')
  }
}
export function planningDefaults(cycle, period) {
  if (!Number.isInteger(cycle) || cycle < 1 || cycle > 10 || !isPlanningPeriod(period)) {
    throw new TypeError('Ciclo o periodo de planificación inválido')
  }
  return { estimatedDemand: cycle % 2 === (period.endsWith('-II') ? 0 : 1) ? 180 : 90, targetCapacity: 45 }
}
export function syntheticTeachingMetadata(index = 0) {
  return { facultyId: 'FISI', category: ['principal', 'asociado', 'auxiliar'][index % 3], qualificationSource: 'synthetic' }
}
