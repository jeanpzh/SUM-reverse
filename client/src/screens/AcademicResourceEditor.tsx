import { useMemo, useRef, useState } from 'react'
import { CircleCheck, CircleAlert, CircleMinus } from 'lucide-react'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '../components/ui/Tabs'
import type { AcademicCatalog } from '../data/academicScheduling.ts'
import { filterAcademicResources, formatAcademicInterval, PLANNING_LIMITS } from '../data/academicScheduling.ts'
import type {
  AcademicInterval,
  AcademicPlanningResources,
  AcademicProposal,
  AcademicRoomResource,
  AcademicTeacherResource,
} from '../../../shared/programacion-academica-api.mjs'
import {
  applyBulkIncorporateRooms,
  applyBulkIncorporateTeachers,
  applyBulkRemoveRooms,
  applyBulkRemoveTeachers,
  buildBulkIncorporateRoomPreview,
  buildBulkIncorporateTeacherPreview,
  buildBulkRemovePreview,
  buildUnifiedRooms,
  buildUnifiedTeachers,
  calculateAssignedTeacherMinutes,
  calculateRoomCounts,
  calculateTeacherCounts,
  filterUnifiedRooms,
  filterUnifiedTeachers,
  formatAvailabilitySummary,
} from '../data/academicResources.ts'
import { Dialog, DialogContent, DialogTitle } from '../components/ui/Dialog'
import { Sheet, SheetContent, SheetTitle } from '../components/ui/Sheet'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Checkbox } from '../components/ui/Checkbox'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../components/ui/Collapsible'
import { Input } from '../components/ui/Input'
import { Label } from '../components/ui/Label'
import { NativeSelect } from '../components/ui/NativeSelect'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '../components/ui/Table'
import './AcademicResourceEditor.css'

export type AcademicResourceEditorProps = {
  catalog: AcademicCatalog
  resources: AcademicPlanningResources
  onChange: (resources: AcademicPlanningResources) => void
  isLocked?: boolean
  proposal?: AcademicProposal | null
}

type ModalKind = 'incorporate-teacher' | 'incorporate-room' | 'remove-teacher' | 'remove-room'

const DAYS = ['Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo']
const defaultAvailability = (): AcademicInterval[] => [1, 2, 3, 4, 5].map((day) => ({ day, startMinute: 480, endMinute: 1320 }))

function timeValue(minute: number) {
  if (!Number.isFinite(minute)) return ''
  return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`
}

function timeMinute(value: string) {
  const [hour, minute] = value.split(':').map(Number)
  return hour * 60 + minute
}

function nextId(prefix: string, current: Array<{ id: string }>) {
  let index = current.length + 1
  while (current.some((item) => item.id === `${prefix}-LOCAL-${index}`)) index += 1
  return `${prefix}-LOCAL-${index}`
}

function cloneResources(resources: AcademicPlanningResources): AcademicPlanningResources {
  return {
    teachers: resources.teachers.map((t) => ({
      ...t,
      courseIds: [...t.courseIds],
      availability: t.availability.map((i) => ({ ...i })),
      ...(t.preferences ? { preferences: t.preferences.map((i) => ({ ...i })) } : {}),
      ...(t.sectionLimits ? { sectionLimits: t.sectionLimits.map((l) => ({ ...l })) } : {}),
    })),
    rooms: resources.rooms.map((r) => ({ ...r, availability: r.availability.map((i) => ({ ...i })) })),
  }
}

function initRefMap(items: Array<{ id: string }>, refs?: Array<{ id: string }>) {
  return Object.fromEntries(items.flatMap((i) => (refs?.some((r) => r.id === i.id) ? [[i.id, i.id]] : [])))
}

function remapId(map: Record<string, string>, oldId: string, newId: string) {
  return Object.fromEntries(Object.entries(map).map(([id, refId]) => [id === oldId ? newId : id, refId]))
}

function toggleId(prev: string[], id: string) {
  return prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
}

function formatWeeklyHours(minutes: number) {
  const hours = minutes / 60
  return Number.isInteger(hours) ? `${hours} h/sem` : `${hours.toFixed(1)} h/sem`
}

function InclusionBadge({ isIncluded, isLocal }: { isIncluded: boolean; isLocal: boolean }) {
  const mod = isIncluded ? 'included' : isLocal ? 'local' : 'reference'
  return (
    <span className={`academic-resource-table__status academic-resource-badge academic-resource-badge--${mod}`}>
      {isIncluded ? <CircleCheck size={16} aria-hidden="true" /> : <CircleMinus size={16} aria-hidden="true" />}
      {isIncluded ? (isLocal ? 'Local (incorporado)' : 'Incorporado') : 'Referencia (no incorporado)'}
    </span>
  )
}

export function AcademicResourceEditor({
  catalog,
  resources,
  onChange,
  isLocked = false,
  proposal,
}: AcademicResourceEditorProps) {
  const [activeTab, setActiveTab] = useState<'teachers' | 'rooms'>('teachers')
  const [inspectedTeacherId, setInspectedTeacherId] = useState<string | null>(null)
  const [inspectedRoomId, setInspectedRoomId] = useState<string | null>(null)
  const [teacherSearch, setTeacherSearch] = useState('')
  const [roomSearch, setRoomSearch] = useState('')
  const [teacherInclusionFilter, setTeacherInclusionFilter] = useState<'all' | 'included' | 'reference'>('all')
  const [roomInclusionFilter, setRoomInclusionFilter] = useState<'all' | 'included' | 'reference'>('all')
  const [roomKindFilter, setRoomKindFilter] = useState<'all' | 'classroom' | 'laboratory'>('all')
  const [selectedTeacherIds, setSelectedTeacherIds] = useState<string[]>([])
  const [selectedRoomIds, setSelectedRoomIds] = useState<string[]>([])
  const [teacherIdError, setTeacherIdError] = useState('')
  const [roomIdError, setRoomIdError] = useState('')
  const [courseSearch, setCourseSearch] = useState('')
  const [activeModal, setActiveModal] = useState<ModalKind | null>(null)
  const triggerButtonRef = useRef<HTMLButtonElement | null>(null)
  const modalFirstControlRef = useRef<HTMLButtonElement | null>(null)
  const [teacherReferenceIds, setTeacherReferenceIds] = useState<Record<string, string>>(() =>
    initRefMap(resources.teachers, catalog.referenceTeachers),
  )
  const [roomReferenceIds, setRoomReferenceIds] = useState<Record<string, string>>(() =>
    initRefMap(resources.rooms, catalog.referenceRooms),
  )

  const unifiedTeachers = useMemo(
    () => buildUnifiedTeachers(catalog.referenceTeachers, resources.teachers, teacherReferenceIds),
    [catalog.referenceTeachers, resources.teachers, teacherReferenceIds],
  )
  const unifiedRooms = useMemo(
    () => buildUnifiedRooms(catalog.referenceRooms, resources.rooms, roomReferenceIds),
    [catalog.referenceRooms, resources.rooms, roomReferenceIds],
  )
  const filteredTeachers = useMemo(
    () => filterUnifiedTeachers(unifiedTeachers, teacherSearch, teacherInclusionFilter),
    [unifiedTeachers, teacherSearch, teacherInclusionFilter],
  )
  const filteredRooms = useMemo(
    () => filterUnifiedRooms(unifiedRooms, roomSearch, roomKindFilter, roomInclusionFilter),
    [unifiedRooms, roomSearch, roomKindFilter, roomInclusionFilter],
  )
  const filteredReferenceTeachers = useMemo(
    () => filterAcademicResources(catalog.referenceTeachers ?? [], teacherSearch),
    [catalog.referenceTeachers, teacherSearch],
  )
  const teacherCounts = useMemo(
    () => calculateTeacherCounts(catalog.referenceTeachers?.length ?? 0, resources.teachers.length, filteredTeachers.length),
    [catalog.referenceTeachers, resources.teachers.length, filteredTeachers.length],
  )
  const roomCounts = useMemo(
    () => calculateRoomCounts(catalog.referenceRooms?.length ?? 0, resources.rooms.length, filteredRooms.length),
    [catalog.referenceRooms, resources.rooms.length, filteredRooms.length],
  )
  const inspectedTeacher = useMemo(
    () => (inspectedTeacherId ? unifiedTeachers.find((t) => t.id === inspectedTeacherId) ?? null : null),
    [inspectedTeacherId, unifiedTeachers],
  )
  const inspectedRoom = useMemo(
    () => (inspectedRoomId ? unifiedRooms.find((r) => r.id === inspectedRoomId) ?? null : null),
    [inspectedRoomId, unifiedRooms],
  )
  const filteredCourses = useMemo(() => {
    const query = courseSearch.trim().toLocaleLowerCase('es')
    return catalog.courses.filter((c) => !query || `${c.courseId} ${c.name}`.toLocaleLowerCase('es').includes(query))
  }, [catalog.courses, courseSearch])

  const closeInspector = () => {
    setInspectedTeacherId(null); setInspectedRoomId(null); setTeacherIdError(''); setRoomIdError('')
  }
  const handleTabChange = (tab: 'teachers' | 'rooms') => { setActiveTab(tab); closeInspector() }
  const openInspector = (kind: 'teachers' | 'rooms', id: string) => {
    setInspectedTeacherId(kind === 'teachers' ? id : null)
    setInspectedRoomId(kind === 'rooms' ? id : null)
    if (kind === 'teachers') setTeacherIdError(''); else setRoomIdError('')
  }
  const commit = (update: (draft: AcademicPlanningResources) => void) => {
    if (isLocked) return
    const draft = cloneResources(resources)
    update(draft)
    onChange(draft)
  }

  const changeTeacher = (patch: Partial<AcademicTeacherResource>) => {
    if (isLocked || !inspectedTeacherId) return
    const current = resources.teachers.find((t) => t.id === inspectedTeacherId)
    if (!current) return
    const oldId = current.id
    if (patch.id !== undefined && patch.id !== oldId) {
      if (resources.teachers.some((t) => t.id !== oldId && t.id === patch.id)) {
        setTeacherIdError('Esa identificación ya está asignada a otro docente.'); return
      }
      setTeacherIdError('')
      setTeacherReferenceIds((prev) => remapId(prev, oldId, patch.id!))
      setInspectedTeacherId(patch.id)
    }
    commit((draft) => { draft.teachers = draft.teachers.map((t) => (t.id === oldId ? { ...t, ...patch } : t)) })
  }

  const changeRoom = (patch: Partial<AcademicRoomResource>) => {
    if (isLocked || !inspectedRoomId) return
    const current = resources.rooms.find((r) => r.id === inspectedRoomId)
    if (!current) return
    const oldId = current.id
    if (patch.id !== undefined && patch.id !== oldId) {
      if (resources.rooms.some((r) => r.id !== oldId && r.id === patch.id)) {
        setRoomIdError('Esa identificación ya está asignada a otro ambiente.'); return
      }
      setRoomIdError('')
      setRoomReferenceIds((prev) => remapId(prev, oldId, patch.id!))
      setInspectedRoomId(patch.id)
    }
    commit((draft) => { draft.rooms = draft.rooms.map((r) => (r.id === oldId ? { ...r, ...patch } : r)) })
  }

  const incorporateTeacher = (refId: string) => {
    if (isLocked || resources.teachers.length >= PLANNING_LIMITS.teachers) return
    const ref = catalog.referenceTeachers?.find((t) => t.id === refId)
    if (!ref) return
    const item: AcademicTeacherResource = { ...ref, courseIds: [...(ref.courseIds ?? [])], maxWeeklyMinutes: 600, availability: defaultAvailability() }
    commit((draft) => { draft.teachers.push(item) })
    setTeacherReferenceIds((prev) => ({ ...prev, [item.id]: ref.id }))
    openInspector('teachers', item.id)
  }

  const incorporateRoom = (refId: string) => {
    if (isLocked || resources.rooms.length >= PLANNING_LIMITS.rooms) return
    const ref = catalog.referenceRooms?.find((r) => r.id === refId)
    if (!ref) return
    const item: AcademicRoomResource = { id: ref.id, name: ref.name, capacity: ref.capacity ?? 45, kind: ref.kind, availability: defaultAvailability() }
    commit((draft) => { draft.rooms.push(item) })
    setRoomReferenceIds((prev) => ({ ...prev, [item.id]: ref.id }))
    openInspector('rooms', item.id)
  }

  const removeSingle = (kind: 'teachers' | 'rooms', id: string) => {
    if (isLocked) return
    if (kind === 'teachers') {
      commit((d) => { d.teachers = resources.teachers.filter((t) => t.id !== id) })
      setTeacherReferenceIds((p) => Object.fromEntries(Object.entries(p).filter(([k]) => k !== id)))
      if (inspectedTeacherId === id) setInspectedTeacherId(null)
    } else {
      commit((d) => { d.rooms = resources.rooms.filter((r) => r.id !== id) })
      setRoomReferenceIds((p) => Object.fromEntries(Object.entries(p).filter(([k]) => k !== id)))
      if (inspectedRoomId === id) setInspectedRoomId(null)
    }
  }

  const addTeacher = () => {
    if (isLocked || resources.teachers.length >= PLANNING_LIMITS.teachers) return
    const item: AcademicTeacherResource = { id: nextId('DOC', resources.teachers), name: 'Docente de demostración', courseIds: [], maxWeeklyMinutes: 600, availability: defaultAvailability() }
    commit((d) => { d.teachers.push(item) })
    openInspector('teachers', item.id)
  }

  const addRoom = (kind: 'classroom' | 'laboratory' = 'classroom') => {
    if (isLocked || resources.rooms.length >= PLANNING_LIMITS.rooms) return
    const item: AcademicRoomResource = { id: nextId('AULA', resources.rooms), name: kind === 'laboratory' ? 'Laboratorio de demostración' : 'Aula de demostración', capacity: 45, kind, availability: defaultAvailability() }
    commit((d) => { d.rooms.push(item) })
    openInspector('rooms', item.id)
  }

  const selectReference = (kind: 'teachers' | 'rooms', id: string) => {
    if (!id || isLocked) return
    const refMap = kind === 'teachers' ? teacherReferenceIds : roomReferenceIds
    const list = kind === 'teachers' ? resources.teachers : resources.rooms
    const existingId = Object.entries(refMap).find(([, refId]) => refId === id)?.[0] ?? list.find((i) => i.id === id)?.id
    if (existingId !== undefined) { openInspector(kind, existingId); return }
    if (kind === 'teachers') incorporateTeacher(id); else incorporateRoom(id)
  }

  const openModal = (modalType: ModalKind, event: React.MouseEvent<HTMLButtonElement>) => {
    triggerButtonRef.current = event.currentTarget
    setActiveModal(modalType)
  }
  const closeModal = () => { setActiveModal(null); triggerButtonRef.current?.focus() }
  const focusModalFirstControl = (event: Event) => {
    if (!modalFirstControlRef.current) return
    event.preventDefault()
    modalFirstControlRef.current.focus()
  }

  const modalData = useMemo(() => {
    if (activeModal === 'incorporate-teacher') {
      const preview = buildBulkIncorporateTeacherPreview(selectedTeacherIds, unifiedTeachers, resources.teachers.length)
      return {
        title: 'Vista previa de incorporación múltiple de docentes',
        subtitle: 'Los valores iniciales de carga y disponibilidad son sintéticos y no confirman asignaciones institucionales.',
        summary: [
          ['Seleccionados', preview.counts.totalSelected],
          ['A incorporar', preview.counts.toIncorporate],
          ['Sin efecto (ya incorporados)', preview.counts.alreadyIncluded],
          ...(preview.counts.excludedByLimit > 0 ? [['Excluidos por límite', preview.counts.excludedByLimit] as const] : []),
        ] as Array<readonly [string, number]>,
        limitError: preview.limitError,
        canConfirm: preview.canConfirm,
        confirmLabel: `Confirmar incorporación (${preview.counts.toIncorporate})`,
        items: preview.items.map((item) => ({
          id: item.id, name: item.name,
          badgeClass: item.action === 'incorporate' ? 'included' : 'reference',
          badgeText: item.action === 'incorporate' ? 'Se incorporará' : item.action === 'no-effect-already-included' ? 'Sin efecto · Ya incorporado' : 'Excluido por límite',
          details: item.syntheticValues
            ? `Carga inicial: ${item.syntheticValues.maxWeeklyMinutes} min (sintética) · Disponibilidad: ${item.syntheticValues.availabilitySummary} · Asignaturas de referencia: ${item.syntheticValues.courseCount}`
            : undefined,
          reason: item.reason,
        })),
      }
    }
    if (activeModal === 'incorporate-room') {
      const preview = buildBulkIncorporateRoomPreview(selectedRoomIds, unifiedRooms, resources.rooms.length)
      return {
        title: 'Vista previa de incorporación múltiple de ambientes',
        subtitle: 'La disponibilidad inicial de cada ambiente incorporado es sintética.',
        summary: [
          ['Seleccionados', preview.counts.totalSelected],
          ['A incorporar', preview.counts.toIncorporate],
          ['Sin efecto (ya incorporados)', preview.counts.alreadyIncluded],
          ...(preview.counts.excludedByLimit > 0 ? [['Excluidos por límite', preview.counts.excludedByLimit] as const] : []),
        ] as Array<readonly [string, number]>,
        limitError: preview.limitError,
        canConfirm: preview.canConfirm,
        confirmLabel: `Confirmar incorporación (${preview.counts.toIncorporate})`,
        items: preview.items.map((item) => ({
          id: item.id, name: item.name,
          badgeClass: item.action === 'incorporate' ? 'included' : 'reference',
          badgeText: item.action === 'incorporate' ? 'Se incorporará' : item.action === 'no-effect-already-included' ? 'Sin efecto · Ya incorporado' : 'Excluido por límite',
          details: item.syntheticValues
            ? `Tipo: ${item.syntheticValues.kind === 'laboratory' ? 'Laboratorio' : 'Aula'} · Capacidad: ${item.syntheticValues.capacity} · Disponibilidad: ${item.syntheticValues.availabilitySummary}`
            : undefined,
          reason: item.reason,
        })),
      }
    }
    if (activeModal === 'remove-teacher' || activeModal === 'remove-room') {
      const isT = activeModal === 'remove-teacher'
      const preview = buildBulkRemovePreview(isT ? selectedTeacherIds : selectedRoomIds, isT ? unifiedTeachers : unifiedRooms)
      return {
        title: isT ? 'Vista previa de retiro múltiple de docentes' : 'Vista previa de retiro múltiple de ambientes',
        subtitle: isT
          ? 'Retirar un docente lo elimina de la configuración del borrador. Las referencias del catálogo permanecerán disponibles.'
          : 'Retirar un ambiente lo elimina de la configuración del borrador. Las referencias del catálogo permanecerán disponibles.',
        summary: [
          ['Seleccionados', preview.counts.totalSelected],
          ['A retirar', preview.counts.toRemove],
          ['Sin efecto (no estaban incorporados)', preview.counts.notIncluded],
        ] as Array<readonly [string, number]>,
        limitError: undefined,
        canConfirm: preview.canConfirm,
        confirmLabel: `Confirmar retiro (${preview.counts.toRemove})`,
        items: preview.items.map((item) => ({
          id: item.id, name: item.name,
          badgeClass: item.action === 'remove' ? 'local' : 'reference',
          badgeText: item.action === 'remove' ? 'Se retirará' : 'Sin efecto · No incorporado',
          details: undefined,
          reason: item.reason,
        })),
      }
    }
    return null
  }, [activeModal, selectedTeacherIds, selectedRoomIds, unifiedTeachers, unifiedRooms, resources.teachers.length, resources.rooms.length])

  const handleConfirmModal = () => {
    if (isLocked || !activeModal) return
    if (activeModal === 'incorporate-teacher') {
      const { teachers, referenceMapping } = applyBulkIncorporateTeachers(selectedTeacherIds, resources.teachers, catalog.referenceTeachers, teacherReferenceIds)
      commit((d) => { d.teachers = teachers }); setTeacherReferenceIds(referenceMapping); setSelectedTeacherIds([])
    } else if (activeModal === 'incorporate-room') {
      const { rooms, referenceMapping } = applyBulkIncorporateRooms(selectedRoomIds, resources.rooms, catalog.referenceRooms, roomReferenceIds)
      commit((d) => { d.rooms = rooms }); setRoomReferenceIds(referenceMapping); setSelectedRoomIds([])
    } else if (activeModal === 'remove-teacher') {
      const { teachers, referenceMapping } = applyBulkRemoveTeachers(selectedTeacherIds, resources.teachers, teacherReferenceIds)
      commit((d) => { d.teachers = teachers }); setTeacherReferenceIds(referenceMapping)
      if (inspectedTeacherId && selectedTeacherIds.includes(inspectedTeacherId)) setInspectedTeacherId(null)
      setSelectedTeacherIds([])
    } else if (activeModal === 'remove-room') {
      const { rooms, referenceMapping } = applyBulkRemoveRooms(selectedRoomIds, resources.rooms, roomReferenceIds)
      commit((d) => { d.rooms = rooms }); setRoomReferenceIds(referenceMapping)
      if (inspectedRoomId && selectedRoomIds.includes(inspectedRoomId)) setInspectedRoomId(null)
      setSelectedRoomIds([])
    }
    closeModal()
  }

  const isTeachers = activeTab === 'teachers'
  const selectedIds = isTeachers ? selectedTeacherIds : selectedRoomIds
  const visibleItems = isTeachers ? filteredTeachers : filteredRooms
  const selectAllVisible = () => {
    const ids = visibleItems.map((i) => i.id)
    if (isTeachers) setSelectedTeacherIds((p) => [...new Set([...p, ...ids])])
    else setSelectedRoomIds((p) => [...new Set([...p, ...ids])])
  }
  const deselectVisible = () => {
    const set = new Set(visibleItems.map((i) => i.id))
    if (isTeachers) setSelectedTeacherIds((p) => p.filter((id) => !set.has(id)))
    else setSelectedRoomIds((p) => p.filter((id) => !set.has(id)))
  }
  const counts = isTeachers ? teacherCounts : roomCounts

  return (
    <Tabs value={activeTab} onValueChange={(value) => handleTabChange(value as 'teachers' | 'rooms')} className="academic-scheduling__resource-editor academic-resource-workbench">
      <TabsList className="academic-resource-workbench__tabs" aria-label="Vistas de recursos">
        <TabsTrigger value="teachers">Docentes ({teacherCounts.included})</TabsTrigger>
        <TabsTrigger value="rooms">Aulas y laboratorios ({roomCounts.included})</TabsTrigger>
      </TabsList>
      <TabsContent value={activeTab} className="academic-resource-workbench__tab-content">
        <div className="academic-resource-workbench__header">
          <p className="academic-resource-workbench__subtitle">
            {isTeachers
              ? 'Los nombres y disponibilidades de referencia son supuestos sintéticos; no confirman asignaciones institucionales para el nuevo periodo.'
              : 'Los ambientes y su disponibilidad son sintéticos; el tipo no agrega requisitos de equipamiento por sesión ni confirma asignaciones institucionales.'}
          </p>
        </div>

        <div className="academic-resource-workbench__toolbar">
          <div className="academic-resource-workbench__toolbar-row">
            <div className="academic-resource-workbench__search-field">
              <Label className="sr-only" htmlFor={isTeachers ? 'search-teachers-input' : 'search-rooms-input'}>
                {isTeachers ? 'Buscar docente' : 'Buscar ambiente'}
              </Label>
              <Input
                id={isTeachers ? 'search-teachers-input' : 'search-rooms-input'}
                type="search"
                aria-label={isTeachers ? 'Buscar docentes por nombre o código' : 'Buscar ambientes por nombre o código'}
                placeholder="Buscar por nombre o código"
                value={isTeachers ? teacherSearch : roomSearch}
                onChange={(e) => (isTeachers ? setTeacherSearch(e.currentTarget.value) : setRoomSearch(e.currentTarget.value))}
              />
            </div>

            {!isTeachers && (
              <div className="academic-resource-workbench__filter-field">
                <Label className="sr-only" htmlFor="filter-rooms-kind">Tipo de ambiente</Label>
                <NativeSelect id="filter-rooms-kind" aria-label="Filtrar por tipo de ambiente" value={roomKindFilter}
                  onChange={(e) => setRoomKindFilter(e.currentTarget.value as 'all' | 'classroom' | 'laboratory')}>
                  <option value="all">Todos los tipos</option>
                  <option value="classroom">Aulas</option>
                  <option value="laboratory">Laboratorios</option>
                </NativeSelect>
              </div>
            )}

            <div className="academic-resource-workbench__filter-field">
              <Label className="sr-only" htmlFor={isTeachers ? 'filter-teachers-inclusion' : 'filter-rooms-inclusion'}>Filtrar por inclusión</Label>
              <NativeSelect
                id={isTeachers ? 'filter-teachers-inclusion' : 'filter-rooms-inclusion'}
                aria-label={isTeachers ? 'Filtrar docentes por inclusión' : 'Filtrar ambientes por inclusión'}
                value={isTeachers ? teacherInclusionFilter : roomInclusionFilter}
                onChange={(e) => {
                  const v = e.currentTarget.value as 'all' | 'included' | 'reference'
                  if (isTeachers) setTeacherInclusionFilter(v); else setRoomInclusionFilter(v)
                }}
              >
                <option value="all">{isTeachers ? 'Todos los docentes' : 'Todos los ambientes'}</option>
                <option value="included">Solo incorporados</option>
                <option value="reference">Solo referencias no incorporadas</option>
              </NativeSelect>
            </div>

            {isTeachers ? (
              <NativeSelect aria-label="Seleccionar o agregar docente" className="academic-resource-workbench__legacy-select"
                value="" disabled={isLocked} onChange={(e) => selectReference('teachers', e.currentTarget.value)}>
                <option value="">Seleccionar o agregar docente…</option>
                {!filteredReferenceTeachers.length && <option value="" disabled>Sin docentes que coincidan</option>}
                {filteredReferenceTeachers.map((teacher) => (
                  <option key={teacher.id} value={teacher.id} disabled={
                    resources.teachers.length >= PLANNING_LIMITS.teachers
                    && !Object.values(teacherReferenceIds).includes(teacher.id)
                    && !resources.teachers.some((item) => item.id === teacher.id)
                  }>
                    {teacher.name} · {teacher.id}
                  </option>
                ))}
              </NativeSelect>
            ) : (
              <NativeSelect aria-label="Seleccionar o agregar ambiente" className="academic-resource-workbench__legacy-select"
                value="" disabled={isLocked} onChange={(e) => selectReference('rooms', e.currentTarget.value)}>
                <option value="">Seleccionar o agregar ambiente…</option>
                {(catalog.referenceRooms ?? []).map((room) => (
                  <option key={room.id} value={room.id} disabled={
                    resources.rooms.length >= PLANNING_LIMITS.rooms
                    && !Object.values(roomReferenceIds).includes(room.id)
                    && !resources.rooms.some((item) => item.id === room.id)
                  }>
                    {room.id} · {room.name} · {room.pavilion}
                  </option>
                ))}
              </NativeSelect>
            )}

            <div className="academic-resource-workbench__toolbar-actions">
              {selectedIds.length > 0 && (
                <>
                  <Button variant="outline" type="button" disabled={isLocked} aria-haspopup="dialog"
                    onClick={(e) => openModal(isTeachers ? 'incorporate-teacher' : 'incorporate-room', e)}>
                    Incorporar seleccionados ({selectedIds.length})
                  </Button>
                  <Button variant="outline" type="button" disabled={isLocked} aria-haspopup="dialog"
                    onClick={(e) => openModal(isTeachers ? 'remove-teacher' : 'remove-room', e)}>
                    Retirar seleccionados ({selectedIds.length})
                  </Button>
                </>
              )}
              <Button variant="outline" type="button" disabled={visibleItems.length === 0} onClick={selectAllVisible}>
                Seleccionar visibles
              </Button>
              <Button variant="outline" type="button" disabled={selectedIds.length === 0} onClick={deselectVisible}>
                Quitar selección
              </Button>
              {isTeachers ? (
                <Button variant="link" type="button" onClick={addTeacher}
                  disabled={isLocked || resources.teachers.length >= PLANNING_LIMITS.teachers}>
                  Agregar demostración
                </Button>
              ) : (
                <>
                  <Button variant="link" type="button" onClick={() => addRoom('classroom')}
                    disabled={isLocked || resources.rooms.length >= PLANNING_LIMITS.rooms}>
                    Agregar aula
                  </Button>
                  <Button variant="link" type="button" onClick={() => addRoom('laboratory')}
                    disabled={isLocked || resources.rooms.length >= PLANNING_LIMITS.rooms}>
                    Agregar laboratorio
                  </Button>
                </>
              )}
            </div>
          </div>
        </div>

        <p className="academic-resource-workbench__counters" role="status" aria-label="Contadores de recursos">
          {counts.references} referencias del catálogo · {counts.included} incorporados en borrador · {counts.visible} visibles
        </p>

        <div className="academic-resource-workbench__split">
          <div className="academic-resource-workbench__table-pane">
            <div className="academic-resource-workbench__scroll-region" role="region"
              aria-label={isTeachers ? 'Tabla de docentes' : 'Tabla de ambientes'}>
              <Table stickyHeader tabIndex={0} className="academic-resource-table"
                aria-label={isTeachers ? 'Docentes' : 'Aulas y laboratorios'}>
                <TableHeader>
                  <TableRow>
                    <TableHead className="academic-resource-table__td-checkbox">
                      <Checkbox
                        aria-label={isTeachers ? 'Seleccionar todos los docentes visibles' : 'Seleccionar todos los ambientes visibles'}
                        checked={visibleItems.length > 0 && visibleItems.every((i) => selectedIds.includes(i.id))}
                        onCheckedChange={(checked) => (checked === true ? selectAllVisible() : deselectVisible())}
                      />
                    </TableHead>
                    <TableHead>Nombre</TableHead>
                    <TableHead>Inclusión</TableHead>
                    {isTeachers ? (
                      <>
                        <TableHead><abbr title="Asignaturas">Asign.</abbr></TableHead>
                        <TableHead>Carga máx.</TableHead>
                        <TableHead>Carga asig.</TableHead>
                      </>
                    ) : (
                      <>
                        <TableHead>Tipo</TableHead>
                        <TableHead>Capacidad</TableHead>
                        <TableHead>Pabellón</TableHead>
                      </>
                    )}
                    <TableHead><abbr title="Disponibilidad">Disp.</abbr></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {isTeachers ? filteredTeachers.map((teacher) => {
                    const isSelected = selectedTeacherIds.includes(teacher.id)
                    const isInspected = inspectedTeacherId === teacher.id
                    const assignedMinutes = calculateAssignedTeacherMinutes(proposal, teacher.id)
                    return (
                      <TableRow key={teacher.id} data-state={isSelected ? 'selected' : undefined}
                        onClick={(event) => { if (!(event.target as HTMLElement).closest('button, input, label, [role="checkbox"]')) openInspector('teachers', teacher.id) }}
                        className={`cursor-pointer ${isSelected ? 'academic-resource-workbench__row--selected' : ''} ${isInspected ? 'academic-resource-workbench__row--inspected' : ''}`}>
                        <TableCell className="academic-resource-table__td-checkbox">
                          <Checkbox
                            aria-label={`Seleccionar docente ${teacher.name}`}
                            checked={isSelected}
                            onCheckedChange={() => setSelectedTeacherIds((p) => toggleId(p, teacher.id))}
                          />
                        </TableCell>
                        <TableCell>
                          <Button type="button" variant="link" className="planning-table-name"
                            aria-label={`Abrir ficha de ${teacher.name}`} onClick={() => openInspector('teachers', teacher.id)}>
                            {teacher.name}
                          </Button>
                          <code title={teacher.id}>{teacher.id}</code>
                        </TableCell>
                        <TableCell><InclusionBadge isIncluded={teacher.isIncluded} isLocal={teacher.isLocal} /></TableCell>
                        <TableCell>
                          {teacher.courseIds.length > 0
                            ? <span title={teacher.courseIds.join(', ')}>{teacher.courseIds.length} asign.</span>
                            : <span className="academic-resource-workbench__resource-note">Sin asignaturas</span>}
                        </TableCell>
                        <TableCell>
                          {teacher.maxWeeklyMinutes !== null
                            ? <span title={`${teacher.maxWeeklyMinutes} min/semana`}>{formatWeeklyHours(teacher.maxWeeklyMinutes)}</span>
                            : <span className="academic-resource-table__status"><CircleAlert size={16} aria-hidden="true" />Sin configurar</span>}
                        </TableCell>
                        <TableCell><span title={assignedMinutes !== null ? `${assignedMinutes} min/semana` : undefined}>{assignedMinutes !== null ? formatWeeklyHours(assignedMinutes) : '—'}</span></TableCell>
                        <TableCell>
                          <span className="academic-resource-table__availability"
                            title={teacher.availability?.map(formatAcademicInterval).join(' · ') || formatAvailabilitySummary(teacher.availability)}>
                            {formatAvailabilitySummary(teacher.availability)}
                          </span>
                        </TableCell>
                      </TableRow>
                    )
                  }) : filteredRooms.map((room) => {
                    const isSelected = selectedRoomIds.includes(room.id)
                    const isInspected = inspectedRoomId === room.id
                    return (
                      <TableRow key={room.id} data-state={isSelected ? 'selected' : undefined}
                        onClick={(event) => { if (!(event.target as HTMLElement).closest('button, input, label, [role="checkbox"]')) openInspector('rooms', room.id) }}
                        className={`cursor-pointer ${isSelected ? 'academic-resource-workbench__row--selected' : ''} ${isInspected ? 'academic-resource-workbench__row--inspected' : ''}`}>
                        <TableCell className="academic-resource-table__td-checkbox">
                          <Checkbox
                            aria-label={`Seleccionar ambiente ${room.name}`}
                            checked={isSelected}
                            onCheckedChange={() => setSelectedRoomIds((p) => toggleId(p, room.id))}
                          />
                        </TableCell>
                        <TableCell>
                          <Button type="button" variant="link" className="planning-table-name"
                            aria-label={`Abrir ficha de ${room.name}`} onClick={() => openInspector('rooms', room.id)}>
                            {room.name}
                          </Button>
                          <code title={room.id}>{room.id}</code>
                        </TableCell>
                        <TableCell><InclusionBadge isIncluded={room.isIncluded} isLocal={room.isLocal} /></TableCell>
                        <TableCell>{room.kind === 'laboratory' ? 'Laboratorio' : 'Aula'}</TableCell>
                        <TableCell>{room.capacity}</TableCell>
                        <TableCell>{room.pavilion ?? '—'}</TableCell>
                        <TableCell>
                          <span className="academic-resource-table__availability"
                            title={room.availability?.map(formatAcademicInterval).join(' · ') || formatAvailabilitySummary(room.availability)}>
                            {formatAvailabilitySummary(room.availability)}
                          </span>
                        </TableCell>
                      </TableRow>
                    )
                  })}
                  {visibleItems.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={7} className="academic-resource-workbench__empty">
                        {(isTeachers ? unifiedTeachers.length : unifiedRooms.length) === 0
                          ? `No hay ${isTeachers ? 'docentes' : 'ambientes'} disponibles en el catálogo ni en el borrador.`
                          : `No se encontraron ${isTeachers ? 'docentes' : 'ambientes'} con los filtros y búsqueda aplicados.`}
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
          </div>

          {((isTeachers && inspectedTeacher) || (!isTeachers && inspectedRoom)) && (
            <Sheet open onOpenChange={(open) => { if (!open) closeInspector() }}>
              <SheetContent className="academic-resource-workbench__inspector-pane"
                aria-label={isTeachers ? 'Ficha de docente' : 'Ficha de ambiente'}
                showCloseButton={false} aria-describedby={undefined}>
                <div className="academic-resource-workbench__inspector-header">
                  <div>
                    <SheetTitle asChild>
                      <h2 className="academic-resource-workbench__inspector-title">
                        {isTeachers ? (inspectedTeacher!.name || inspectedTeacher!.id) : (inspectedRoom!.name || inspectedRoom!.id)}
                      </h2>
                    </SheetTitle>
                    <p className="academic-resource-workbench__inspector-subtitle">
                      {isTeachers
                        ? (inspectedTeacher!.isIncluded
                          ? (teacherReferenceIds[inspectedTeacher!.id] ? 'Docente de referencia · no confirmado para el nuevo periodo' : 'Docente de demostración local')
                          : 'Referencia del catálogo · no incorporado en el borrador')
                        : (inspectedRoom!.isIncluded
                          ? `${inspectedRoom!.kind === 'laboratory' ? 'Laboratorio' : 'Aula'}${roomReferenceIds[inspectedRoom!.id] ? ' · referencia sintética' : ' · ambiente local'}`
                          : 'Referencia del catálogo · no incorporado en el borrador')}
                    </p>
                  </div>
                  <Button type="button" variant="ghost" aria-label="Cerrar ficha" onClick={closeInspector}>Cerrar</Button>
                </div>

                <div className="academic-resource-workbench__inspector-body">
                  {isLocked && (
                    <div className="academic-resource-workbench__draft-note" role="status">
                      Versión congelada de solo lectura: el recurso puede consultarse pero no modificarse.
                    </div>
                  )}

                  {isTeachers && inspectedTeacher && (!inspectedTeacher.isIncluded ? (
                    <div className="academic-resource-workbench__ref-view">
                      <dl className="academic-resource-workbench__ref-grid">
                        <dt>Identificación de catálogo</dt><dd>{inspectedTeacher.id}</dd>
                        <dt>Nombre registrado</dt><dd>{inspectedTeacher.name}</dd>
                        <dt>Asignaturas de referencia</dt>
                        <dd>{inspectedTeacher.courseIds.length > 0 ? inspectedTeacher.courseIds.join(', ') : 'Sin asignaturas registradas'}</dd>
                        <dt>Carga semanal</dt><dd>Sin configurar en el catálogo de referencia</dd>
                        <dt>Disponibilidad</dt><dd>Sin configurar en el catálogo de referencia</dd>
                      </dl>
                      <p className="academic-resource-workbench__resource-note">
                        Las habilitaciones de referencia representan supuestos de partida y no comprometen disponibilidad ni confirmación institucional para el nuevo periodo.
                      </p>
                      <Button variant="outline" type="button"
                        disabled={isLocked || resources.teachers.length >= PLANNING_LIMITS.teachers}
                        onClick={() => incorporateTeacher(inspectedTeacher.id)}>
                        Incorporar a la propuesta
                      </Button>
                    </div>
                  ) : (() => {
                    const current = resources.teachers.find((t) => t.id === inspectedTeacher.id)
                    if (!current) return null
                    return (
                      <article className="academic-resource-workbench__form academic-scheduling__resource-card academic-scheduling__resource-card--teacher">
                        <div className="academic-resource-workbench__resource-card-heading">
                          <Button type="button" variant="ghost" aria-label={`Quitar docente ${current.name || current.id}`}
                            disabled={isLocked} onClick={() => removeSingle('teachers', current.id)}>Quitar</Button>
                        </div>
                        <fieldset className="academic-resource-workbench__resource-fields">
                          <legend>Datos generales</legend>
                          <Label>
                            Identificación
                            <Input aria-label="Identificación docente" aria-invalid={Boolean(teacherIdError)}
                              aria-describedby={teacherIdError ? 'teacher-id-error' : undefined}
                              value={current.id} disabled={isLocked} onChange={(e) => changeTeacher({ id: e.currentTarget.value })} />
                            {teacherIdError && <span id="teacher-id-error" role="alert" className="academic-resource-workbench__inline-error">{teacherIdError}</span>}
                          </Label>
                          <Label>
                            Nombre
                            <Input aria-label="Nombre docente" value={current.name} disabled={isLocked}
                              onChange={(e) => changeTeacher({ name: e.currentTarget.value })} />
                          </Label>
                          <Label>
                            Carga semanal máxima (minutos)
                            <Input type="number" min="0" max="10080" step="1" aria-label="Carga semanal docente"
                              value={Number.isFinite(current.maxWeeklyMinutes) ? current.maxWeeklyMinutes : ''} disabled={isLocked}
                              onChange={(e) => changeTeacher({ maxWeeklyMinutes: e.currentTarget.value === '' ? Number.NaN : Number(e.currentTarget.value) })} />
                          </Label>
                        </fieldset>

                        {current.qualificationSource === 'synthetic' && (
                          <p className="academic-resource-workbench__resource-note">
                            Metadatos de habilitación locales sintéticos · {current.facultyId ?? 'sin facultad'} · categoría{' '}
                            {current.category ?? 'sin especificar'}. No verifican afiliación ni categoría institucional.
                          </p>
                        )}

                        <fieldset className="academic-resource-workbench__course-eligibility">
                          <legend>Asignaturas habilitadas · buscar y seleccionar</legend>
                          <Input type="search" aria-label="Buscar asignatura habilitada" placeholder="Buscar por código o nombre"
                            value={courseSearch} disabled={isLocked} onChange={(e) => setCourseSearch(e.currentTarget.value)} />
                          <div className="academic-scheduling__course-options">
                            {filteredCourses.map((course) => (
                              <div className="academic-resource-workbench__course-option" key={course.courseId}>
                                <Checkbox id={`teacher-course-${course.courseId}`} checked={current.courseIds.includes(course.courseId)}
                                  disabled={isLocked} aria-label={`${current.name || 'Docente'} habilitado para ${course.courseId}`}
                                  onCheckedChange={(checked) => changeTeacher({
                                    courseIds: checked === true
                                      ? [...new Set([...current.courseIds, course.courseId])]
                                      : current.courseIds.filter((id) => id !== course.courseId),
                                  })} />
                                <Label htmlFor={`teacher-course-${course.courseId}`}>{course.courseId} · {course.name}</Label>
                              </div>
                            ))}
                          </div>
                          <div className="academic-scheduling__course-chips" aria-label="Asignaturas habilitadas">
                            {current.courseIds.map((id) => (
                              <Badge variant="secondary" className="academic-resource-workbench__chip" key={id}>
                                {id}
                                {catalog.courses.some((c) => c.courseId === id) && (
                                  <Button variant="ghost" type="button" aria-label={`Quitar habilitación ${id}`} disabled={isLocked}
                                    onClick={() => changeTeacher({ courseIds: current.courseIds.filter((cid) => cid !== id) })}>×</Button>
                                )}
                              </Badge>
                            ))}
                            {!current.courseIds.length && <span className="academic-resource-workbench__resource-note">Sin asignaturas habilitadas.</span>}
                          </div>
                          {current.courseIds.filter((id) => !catalog.courses.some((c) => c.courseId === id)).map((id) => (
                            <span key={id}>{id} · habilitación conservada fuera del catálogo visible</span>
                          ))}
                        </fieldset>

                        <fieldset className="academic-resource-workbench__course-limits">
                          <legend>Máximo de secciones por asignatura (opcional)</legend>
                          {current.courseIds.filter((id) => catalog.courses.some((c) => c.courseId === id)).map((id) => {
                            const limit = current.sectionLimits?.find((item) => item.courseId === id)?.maxSections
                            return (
                              <Label key={id}>
                                {id} · {catalog.courses.find((c) => c.courseId === id)?.name}
                                <Input type="number" min="0" max="128" step="1" placeholder="Sin límite adicional"
                                  aria-label={`Máximo de secciones ${id}`} value={limit === undefined ? '' : Number.isFinite(limit) ? limit : ''}
                                  disabled={isLocked} onChange={(e) => {
                                    const limits = current.sectionLimits?.filter((item) => item.courseId !== id) ?? []
                                    if (e.currentTarget.value !== '') limits.push({ courseId: id, maxSections: Number(e.currentTarget.value) })
                                    changeTeacher({ sectionLimits: limits.length ? limits : undefined })
                                  }} />
                              </Label>
                            )
                          })}
                          {!current.courseIds.length && <span>Agrega asignaturas habilitadas para configurar sus límites.</span>}
                        </fieldset>

                        <AvailabilityEditor label="Disponibilidad docente" intervals={current.availability} disabled={isLocked}
                          onChange={(availability) => changeTeacher({ availability })} />
                        <AvailabilityEditor label="Preferencias semanales · prioridad blanda" intervals={current.preferences ?? []} disabled={isLocked}
                          onChange={(preferences) => changeTeacher({ preferences: preferences.length ? preferences : undefined })} />
                        <Collapsible>
                          <CollapsibleTrigger asChild>
                            <Button variant="ghost" className="academic-resource-workbench__disclosure-trigger">Cómo se aplican las preferencias</Button>
                          </CollapsibleTrigger>
                          <CollapsibleContent>
                            <p className="academic-resource-workbench__resource-note">
                              Las preferencias ordenan alternativas, no impiden horarios fuera de ellas. Una persona puede atender varias secciones si respeta carga y límites.
                            </p>
                          </CollapsibleContent>
                        </Collapsible>
                      </article>
                    )
                  })())}

                  {!isTeachers && inspectedRoom && (!inspectedRoom.isIncluded ? (
                    <div className="academic-resource-workbench__ref-view">
                      <dl className="academic-resource-workbench__ref-grid">
                        <dt>Identificación de catálogo</dt><dd>{inspectedRoom.id}</dd>
                        <dt>Nombre</dt><dd>{inspectedRoom.name}</dd>
                        <dt>Tipo de ambiente</dt><dd>{inspectedRoom.kind === 'laboratory' ? 'Laboratorio' : 'Aula'}</dd>
                        <dt>Capacidad</dt><dd>{inspectedRoom.capacity}</dd>
                        <dt>Pabellón</dt><dd>{inspectedRoom.pavilion ?? 'Sin pabellón'}</dd>
                        <dt>Disponibilidad</dt><dd>Sin configurar en el catálogo de referencia</dd>
                      </dl>
                      <Button variant="outline" type="button"
                        disabled={isLocked || resources.rooms.length >= PLANNING_LIMITS.rooms}
                        onClick={() => incorporateRoom(inspectedRoom.id)}>
                        Incorporar a la propuesta
                      </Button>
                    </div>
                  ) : (() => {
                    const current = resources.rooms.find((r) => r.id === inspectedRoom.id)
                    if (!current) return null
                    return (
                      <article className="academic-resource-workbench__form academic-scheduling__resource-card academic-scheduling__resource-card--room">
                        <div className="academic-resource-workbench__resource-card-heading">
                          <Button type="button" variant="ghost" aria-label={`Quitar ambiente ${current.name || current.id}`}
                            disabled={isLocked} onClick={() => removeSingle('rooms', current.id)}>Quitar</Button>
                        </div>
                        <fieldset className="academic-resource-workbench__resource-fields">
                          <legend>Datos generales</legend>
                          <Label>
                            Identificación
                            <Input aria-label="Identificación ambiente" aria-invalid={Boolean(roomIdError)}
                              aria-describedby={roomIdError ? 'room-id-error' : undefined}
                              value={current.id} disabled={isLocked} onChange={(e) => changeRoom({ id: e.currentTarget.value })} />
                            {roomIdError && <span id="room-id-error" role="alert" className="academic-resource-workbench__inline-error">{roomIdError}</span>}
                          </Label>
                          <Label>
                            Nombre
                            <Input aria-label="Nombre ambiente" value={current.name} disabled={isLocked}
                              onChange={(e) => changeRoom({ name: e.currentTarget.value })} />
                          </Label>
                          <Label>
                            Tipo
                            <NativeSelect aria-label="Tipo ambiente" value={current.kind ?? 'classroom'} disabled={isLocked}
                              onChange={(e) => changeRoom({ kind: e.currentTarget.value as 'classroom' | 'laboratory' })}>
                              <option value="classroom">Aula</option>
                              <option value="laboratory">Laboratorio</option>
                            </NativeSelect>
                          </Label>
                          <Label>
                            Capacidad
                            <Input type="number" min="1" step="1" aria-label="Capacidad ambiente"
                              value={Number.isFinite(current.capacity) ? current.capacity : ''} disabled={isLocked}
                              onChange={(e) => changeRoom({ capacity: e.currentTarget.value === '' ? Number.NaN : Number(e.currentTarget.value) })} />
                          </Label>
                        </fieldset>
                        <AvailabilityEditor label="Disponibilidad del ambiente" intervals={current.availability} disabled={isLocked}
                          onChange={(availability) => changeRoom({ availability })} />
                      </article>
                    )
                  })())}
                </div>
              </SheetContent>
            </Sheet>
          )}
        </div>

        {catalog.referenceRooms && (
          <Collapsible className="academic-resource-workbench__reference-rooms">
            <CollapsibleTrigger asChild>
              <Button variant="ghost" className="academic-resource-workbench__disclosure-trigger">
                Catálogo de referencia · {catalog.referenceRooms.length} ambientes (AP:{' '}
                {catalog.referenceRooms.filter((r) => r.pavilion === 'AP').length}, NP:{' '}
                {catalog.referenceRooms.filter((r) => r.pavilion === 'NP').length})
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <p>Listado de referencia proporcionado para esta demo. Capacidad inicial: 45. La disponibilidad no está confirmada y no proviene del historial.</p>
              <ul>
                {catalog.referenceRooms.map((room) => (
                  <li key={room.id}>
                    {room.id} · {room.name} · {room.kind === 'laboratory' ? 'Laboratorio' : 'Aula'} · {room.pavilion} · capacidad {room.capacity}
                  </li>
                ))}
              </ul>
            </CollapsibleContent>
          </Collapsible>
        )}

        {modalData && (
          <Dialog open onOpenChange={(open) => { if (!open) closeModal() }}>
            <DialogContent className="academic-resource-modal" showCloseButton={false}
              aria-describedby={undefined} onOpenAutoFocus={focusModalFirstControl}>
              <div className="academic-resource-modal__header">
                <div>
                  <DialogTitle asChild><h4 className="academic-resource-modal__title">{modalData.title}</h4></DialogTitle>
                  <p className="academic-resource-modal__subtitle">{modalData.subtitle}</p>
                </div>
                <Button type="button" variant="ghost" aria-label="Cerrar vista previa" onClick={closeModal}>✕</Button>
              </div>
              <div className="academic-resource-modal__body">
                <div className="academic-resource-modal__summary">
                  {modalData.summary.map(([label, count]) => (
                    <span key={label}>{label}: <strong>{count}</strong></span>
                  ))}
                </div>
                {modalData.limitError && <p className="academic-resource-workbench__inline-error" role="alert">{modalData.limitError}</p>}
                <div className="academic-resource-modal__item-list">
                  {modalData.items.map((item) => (
                    <div key={item.id} className="academic-resource-modal__item">
                      <div className="academic-resource-modal__item-header">
                        <span>{item.name} (<code>{item.id}</code>)</span>
                        <Badge variant="outline" className={`academic-resource-badge academic-resource-badge--${item.badgeClass}`}>
                          {item.badgeText}
                        </Badge>
                      </div>
                      {item.details && <div className="academic-resource-modal__item-details">{item.details}</div>}
                      {item.reason && <div className="academic-resource-modal__item-details">{item.reason}</div>}
                    </div>
                  ))}
                </div>
              </div>
              <div className="academic-resource-modal__footer">
                <Button variant="outline" ref={modalFirstControlRef} type="button" onClick={closeModal}>Cancelar</Button>
                <Button variant="outline" type="button" disabled={!modalData.canConfirm} onClick={handleConfirmModal}>
                  {modalData.confirmLabel}
                </Button>
              </div>
            </DialogContent>
          </Dialog>
        )}
      </TabsContent>
    </Tabs>
  )
}

function AvailabilityEditor({
  label,
  intervals,
  disabled = false,
  onChange,
}: {
  label: string
  intervals: AcademicInterval[]
  disabled?: boolean
  onChange: (value: AcademicInterval[]) => void
}) {
  const patch = (index: number, change: Partial<AcademicInterval>) => {
    if (!disabled) onChange(intervals.map((item, i) => (i === index ? { ...item, ...change } : item)))
  }

  return (
    <fieldset className="academic-resource-workbench__availability">
      <legend>{label} · máximo 32 intervalos</legend>
      {intervals.map((interval, index) => (
        <div className="academic-resource-workbench__availability-row" key={`${label}-${index}`}>
          <Label>
            Día
            <NativeSelect aria-label={`${label} día ${index + 1}`} value={interval.day} disabled={disabled}
              onChange={(e) => patch(index, { day: Number(e.currentTarget.value) })}>
              {DAYS.map((day, dayIndex) => <option key={day} value={dayIndex + 1}>{day}</option>)}
            </NativeSelect>
          </Label>
          <Label>
            Inicio
            <Input type="time" aria-label={`${label} inicio ${index + 1}`} value={timeValue(interval.startMinute)}
              disabled={disabled} onChange={(e) => patch(index, { startMinute: timeMinute(e.currentTarget.value) })} />
          </Label>
          <Label>
            Fin
            <Input type="time" aria-label={`${label} fin ${index + 1}`} value={timeValue(interval.endMinute)}
              disabled={disabled} onChange={(e) => patch(index, { endMinute: timeMinute(e.currentTarget.value) })} />
          </Label>
          <Button type="button" variant="ghost" aria-label={`Quitar ${label} intervalo ${index + 1}`}
            disabled={disabled} onClick={() => { if (!disabled) onChange(intervals.filter((_, i) => i !== index)) }}>
            Quitar
          </Button>
        </div>
      ))}
      <Button type="button" variant="ghost" disabled={disabled || intervals.length >= 32}
        onClick={() => { if (!disabled) onChange([...intervals, { day: 1, startMinute: 480, endMinute: 1020 }]) }}>
        Agregar intervalo
      </Button>
    </fieldset>
  )
}
