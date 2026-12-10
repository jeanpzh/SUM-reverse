import type { AcademicCatalog } from './academicScheduling.ts'
import type {
  AcademicInterval,
  AcademicProposal,
  AcademicRoomResource,
  AcademicTeacherResource,
} from '../../../shared/programacion-academica-api.mjs'
import { PLANNING_LIMITS } from './academicScheduling.ts'

export type UnifiedTeacherResource = {
  id: string
  name: string
  isIncluded: boolean
  isReference: boolean
  isLocal: boolean
  referenceId: string | null
  courseIds: string[]
  maxWeeklyMinutes: number | null
  availability: AcademicInterval[] | null
  preferences?: AcademicInterval[]
  sectionLimits?: Array<{ courseId: string; maxSections: number }>
  facultyId?: string
  category?: 'principal' | 'asociado' | 'auxiliar'
  qualificationSource?: 'synthetic'
}

export type UnifiedRoomResource = {
  id: string
  name: string
  isIncluded: boolean
  isReference: boolean
  isLocal: boolean
  referenceId: string | null
  kind: 'classroom' | 'laboratory'
  capacity: number
  pavilion: 'AP' | 'NP' | null
  availability: AcademicInterval[] | null
}

export type BulkItemAction = 'incorporate' | 'no-effect-already-included' | 'excluded-limit' | 'remove' | 'no-effect-not-included'

export type BulkIncorporateItem<V> = {
  id: string
  name: string
  action: 'incorporate' | 'no-effect-already-included' | 'excluded-limit'
  reason?: string
  syntheticValues?: V
}

export type BulkTeacherPreviewItem = BulkIncorporateItem<{
  maxWeeklyMinutes: number
  availabilitySummary: string
  courseCount: number
  courseIds: string[]
}>

export type BulkRoomPreviewItem = BulkIncorporateItem<{
  capacity: number
  kind: 'classroom' | 'laboratory'
  availabilitySummary: string
}>

export type BulkRemovePreviewItem = { id: string; name: string; action: 'remove' | 'no-effect-not-included'; reason?: string }

export type BulkIncorporatePreview<T> = {
  items: T[]
  counts: { totalSelected: number; toIncorporate: number; alreadyIncluded: number; excludedByLimit: number }
  canConfirm: boolean
  limitError: string | null
}

export type BulkTeacherIncorporatePreview = BulkIncorporatePreview<BulkTeacherPreviewItem>
export type BulkRoomIncorporatePreview = BulkIncorporatePreview<BulkRoomPreviewItem>

export type BulkRemovePreview = {
  items: BulkRemovePreviewItem[]
  counts: { totalSelected: number; toRemove: number; notIncluded: number }
  canConfirm: boolean
}

const DEFAULT_WEEKLY_INTERVALS: AcademicInterval[] = [1, 2, 3, 4, 5].map((day) => ({ day, startMinute: 480, endMinute: 1320 }))
const DAYS_SHORT = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom']

export function formatAvailabilitySummary(intervals: AcademicInterval[] | null | undefined): string {
  if (!intervals) return 'Sin configurar'
  if (intervals.length === 0) return 'Sin disponibilidad'
  if (intervals.length === 5 && intervals.every((i, idx) => i.day === idx + 1 && i.startMinute === 480 && i.endMinute === 1320)) {
    return 'Lun–Vie · 08:00–22:00'
  }
  const dayLabels = [...new Set(intervals.map((i) => i.day))].sort((a, b) => a - b).map((d) => DAYS_SHORT[d - 1] ?? `D${d}`)
  return `${dayLabels.join(', ')} (${intervals.length} ${intervals.length === 1 ? 'bloque' : 'bloques'})`
}

function buildUnified<TInc extends { id: string }, TRef extends { id: string }, TOut>(
  catalogReferences: TRef[] | undefined,
  includedItems: TInc[],
  referenceMapping: Record<string, string>,
  fromIncluded: (inc: TInc, ref: TRef | undefined, referenceId: string | null) => TOut,
  fromReference: (ref: TRef) => TOut,
): TOut[] {
  const catalogList = catalogReferences ?? []
  const matchedRefIds = new Set<string>()
  const result: TOut[] = includedItems.map((inc) => {
    const mappedRefId = referenceMapping[inc.id]
    const ref = mappedRefId ? catalogList.find((r) => r.id === mappedRefId) : catalogList.find((r) => r.id === inc.id)
    const referenceId = ref?.id ?? mappedRefId ?? null
    if (referenceId) matchedRefIds.add(referenceId)
    return fromIncluded(inc, ref, referenceId)
  })
  for (const ref of catalogList) {
    if (!matchedRefIds.has(ref.id) && !includedItems.some((item) => item.id === ref.id)) result.push(fromReference(ref))
  }
  return result
}

export function buildUnifiedTeachers(
  catalogReferences: AcademicCatalog['referenceTeachers'] | undefined,
  includedTeachers: AcademicTeacherResource[],
  referenceMapping: Record<string, string>,
): UnifiedTeacherResource[] {
  return buildUnified(
    catalogReferences,
    includedTeachers,
    referenceMapping,
    (inc, _ref, referenceId): UnifiedTeacherResource => ({
      ...inc,
      isIncluded: true,
      isReference: Boolean(referenceId),
      isLocal: !referenceId,
      referenceId,
    }),
    (ref): UnifiedTeacherResource => ({
      id: ref.id,
      name: ref.name,
      isIncluded: false,
      isReference: true,
      isLocal: false,
      referenceId: ref.id,
      courseIds: ref.courseIds ?? [],
      maxWeeklyMinutes: null,
      availability: null,
      preferences: undefined,
      sectionLimits: undefined,
    }),
  )
}

export function buildUnifiedRooms(
  catalogReferences: AcademicCatalog['referenceRooms'] | undefined,
  includedRooms: AcademicRoomResource[],
  referenceMapping: Record<string, string>,
): UnifiedRoomResource[] {
  return buildUnified(
    catalogReferences,
    includedRooms,
    referenceMapping,
    (inc, ref, referenceId): UnifiedRoomResource => ({
      id: inc.id,
      name: inc.name,
      isIncluded: true,
      isReference: Boolean(referenceId),
      isLocal: !referenceId,
      referenceId,
      kind: inc.kind ?? ref?.kind ?? 'classroom',
      capacity: inc.capacity,
      pavilion: referenceId ? (ref?.pavilion ?? null) : null,
      availability: inc.availability,
    }),
    (ref): UnifiedRoomResource => ({
      id: ref.id,
      name: ref.name,
      isIncluded: false,
      isReference: true,
      isLocal: false,
      referenceId: ref.id,
      kind: ref.kind,
      capacity: ref.capacity,
      pavilion: ref.pavilion,
      availability: null,
    }),
  )
}

export function filterUnifiedTeachers(
  teachers: UnifiedTeacherResource[],
  query: string,
  inclusionFilter: 'all' | 'included' | 'reference',
): UnifiedTeacherResource[] {
  const q = query.trim().toLocaleLowerCase('es')
  return teachers.filter((t) =>
    (inclusionFilter === 'all' || (inclusionFilter === 'included' ? t.isIncluded : !t.isIncluded))
    && (!q || `${t.id} ${t.name}`.toLocaleLowerCase('es').includes(q)),
  )
}

export function filterUnifiedRooms(
  rooms: UnifiedRoomResource[],
  query: string,
  kindFilter: 'all' | 'classroom' | 'laboratory',
  inclusionFilter: 'all' | 'included' | 'reference',
): UnifiedRoomResource[] {
  const q = query.trim().toLocaleLowerCase('es')
  return rooms.filter((r) =>
    (kindFilter === 'all' || r.kind === kindFilter)
    && (inclusionFilter === 'all' || (inclusionFilter === 'included' ? r.isIncluded : !r.isIncluded))
    && (!q || `${r.id} ${r.name} ${r.pavilion ?? ''}`.toLocaleLowerCase('es').includes(q)),
  )
}

const buildCounts = (references: number, included: number, visible: number) => ({ references, included, visible })
export const calculateTeacherCounts = buildCounts
export const calculateRoomCounts = buildCounts

export function calculateAssignedTeacherMinutes(proposal: AcademicProposal | null | undefined, teacherId: string): number | null {
  if (!proposal || !Array.isArray(proposal.assignments)) return null
  return proposal.assignments.reduce((acc, a) => (a.teacherId === teacherId ? acc + (a.endMinute - a.startMinute) : acc), 0)
}

function buildBulkIncorporatePreview<T extends { id: string; name: string; isIncluded: boolean }, V>(
  selectedIds: string[],
  unified: T[],
  currentIncludedCount: number,
  limit: number,
  singular: string,
  plural: string,
  syntheticValues: (item: T) => V,
): BulkIncorporatePreview<BulkIncorporateItem<V>> {
  const map = new Map(unified.map((item) => [item.id, item]))
  const items: Array<BulkIncorporateItem<V>> = []
  let toIncorporate = 0
  let alreadyIncluded = 0
  let excludedByLimit = 0

  for (const id of selectedIds) {
    const item = map.get(id)
    if (!item) continue
    if (item.isIncluded) {
      alreadyIncluded += 1
      items.push({ id: item.id, name: item.name, action: 'no-effect-already-included', reason: `Sin efecto · El ${singular} ya está incorporado en el borrador.` })
    } else if (currentIncludedCount + toIncorporate >= limit) {
      excludedByLimit += 1
      items.push({ id: item.id, name: item.name, action: 'excluded-limit', reason: `Excluido por límite · Se alcanzó el tope de ${limit} ${plural}.` })
    } else {
      toIncorporate += 1
      items.push({ id: item.id, name: item.name, action: 'incorporate', syntheticValues: syntheticValues(item) })
    }
  }

  const limitError = currentIncludedCount + toIncorporate > limit ? `Se excedería el límite máximo permitido de ${limit} ${plural}.` : null
  return {
    items,
    counts: { totalSelected: selectedIds.length, toIncorporate, alreadyIncluded, excludedByLimit },
    canConfirm: toIncorporate > 0 && limitError === null,
    limitError,
  }
}

export function buildBulkIncorporateTeacherPreview(
  selectedIds: string[],
  unifiedTeachers: UnifiedTeacherResource[],
  currentIncludedCount: number,
): BulkTeacherIncorporatePreview {
  return buildBulkIncorporatePreview(selectedIds, unifiedTeachers, currentIncludedCount, PLANNING_LIMITS.teachers, 'docente', 'docentes', (t) => ({
    maxWeeklyMinutes: 600,
    availabilitySummary: 'Lun–Vie · 08:00–22:00 (sintética)',
    courseCount: t.courseIds.length,
    courseIds: [...t.courseIds],
  }))
}

export function buildBulkIncorporateRoomPreview(
  selectedIds: string[],
  unifiedRooms: UnifiedRoomResource[],
  currentIncludedCount: number,
): BulkRoomIncorporatePreview {
  return buildBulkIncorporatePreview(selectedIds, unifiedRooms, currentIncludedCount, PLANNING_LIMITS.rooms, 'ambiente', 'ambientes', (r) => ({
    capacity: r.capacity || 45,
    kind: r.kind,
    availabilitySummary: 'Lun–Vie · 08:00–22:00 (sintética)',
  }))
}

export function buildBulkRemovePreview(
  selectedIds: string[],
  unifiedItems: Array<{ id: string; name: string; isIncluded: boolean }>,
): BulkRemovePreview {
  const itemMap = new Map(unifiedItems.map((item) => [item.id, item]))
  const items: BulkRemovePreviewItem[] = []
  let toRemove = 0
  let notIncluded = 0
  for (const id of selectedIds) {
    const item = itemMap.get(id)
    if (!item) continue
    if (item.isIncluded) {
      toRemove += 1
      items.push({ id: item.id, name: item.name, action: 'remove' })
    } else {
      notIncluded += 1
      items.push({ id: item.id, name: item.name, action: 'no-effect-not-included', reason: 'Sin efecto · El recurso no está incorporado en el borrador.' })
    }
  }
  return { items, counts: { totalSelected: selectedIds.length, toRemove, notIncluded }, canConfirm: toRemove > 0 }
}

function applyBulkIncorporate<TInc extends { id: string }, TRef extends { id: string }>(
  selectedIds: string[],
  clonedCurrent: TInc[],
  catalogReferences: TRef[] | undefined,
  referenceMapping: Record<string, string>,
  limit: number,
  createFromRef: (ref: TRef) => TInc,
): { items: TInc[]; referenceMapping: Record<string, string> } {
  const newMapping = { ...referenceMapping }
  const catalogList = catalogReferences ?? []
  for (const id of selectedIds) {
    if (clonedCurrent.length >= limit) break
    if (clonedCurrent.some((item) => item.id === id || newMapping[item.id] === id)) continue
    const ref = catalogList.find((r) => r.id === id)
    if (!ref) continue
    const created = createFromRef(ref)
    clonedCurrent.push(created)
    newMapping[created.id] = ref.id
  }
  return { items: clonedCurrent, referenceMapping: newMapping }
}

export function applyBulkIncorporateTeachers(
  selectedIds: string[],
  currentIncluded: AcademicTeacherResource[],
  catalogReferences: AcademicCatalog['referenceTeachers'] | undefined,
  referenceMapping: Record<string, string>,
) {
  const { items: teachers, referenceMapping: nextMap } = applyBulkIncorporate(
    selectedIds,
    currentIncluded.map((t) => ({ ...t, courseIds: [...t.courseIds], availability: t.availability.map((i) => ({ ...i })) })),
    catalogReferences,
    referenceMapping,
    PLANNING_LIMITS.teachers,
    (ref) => ({ id: ref.id, name: ref.name, courseIds: [...(ref.courseIds ?? [])], maxWeeklyMinutes: 600, availability: DEFAULT_WEEKLY_INTERVALS.map((i) => ({ ...i })) }),
  )
  return { teachers, referenceMapping: nextMap }
}

export function applyBulkIncorporateRooms(
  selectedIds: string[],
  currentIncluded: AcademicRoomResource[],
  catalogReferences: AcademicCatalog['referenceRooms'] | undefined,
  referenceMapping: Record<string, string>,
) {
  const { items: rooms, referenceMapping: nextMap } = applyBulkIncorporate(
    selectedIds,
    currentIncluded.map((r) => ({ ...r, availability: r.availability.map((i) => ({ ...i })) })),
    catalogReferences,
    referenceMapping,
    PLANNING_LIMITS.rooms,
    (ref) => ({ id: ref.id, name: ref.name, kind: ref.kind, capacity: ref.capacity ?? 45, availability: DEFAULT_WEEKLY_INTERVALS.map((i) => ({ ...i })) }),
  )
  return { rooms, referenceMapping: nextMap }
}

function applyBulkRemove<T extends { id: string }>(
  selectedIds: string[],
  currentIncluded: T[],
  referenceMapping: Record<string, string>,
) {
  const selectedSet = new Set(selectedIds)
  const remaining = currentIncluded.filter((item) => !selectedSet.has(item.id))
  const nextMap = Object.fromEntries(remaining.flatMap((item) => (referenceMapping[item.id] ? [[item.id, referenceMapping[item.id]]] : [])))
  return { remaining, referenceMapping: nextMap }
}

export function applyBulkRemoveTeachers(selectedIds: string[], currentIncluded: AcademicTeacherResource[], referenceMapping: Record<string, string>) {
  const { remaining: teachers, referenceMapping: nextMap } = applyBulkRemove(selectedIds, currentIncluded, referenceMapping)
  return { teachers, referenceMapping: nextMap }
}

export function applyBulkRemoveRooms(selectedIds: string[], currentIncluded: AcademicRoomResource[], referenceMapping: Record<string, string>) {
  const { remaining: rooms, referenceMapping: nextMap } = applyBulkRemove(selectedIds, currentIncluded, referenceMapping)
  return { rooms, referenceMapping: nextMap }
}

export function formatWeeklyHours(minutes: number) {
  const hours = minutes / 60
  return Number.isInteger(hours) ? `${hours} h/sem` : `${hours.toFixed(1)} h/sem`
}
