import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, CircleAlert, CircleCheck, Clock, Sparkles } from 'lucide-react'
import { Link } from '@tanstack/react-router'
import { Button, buttonVariants } from '../components/ui/Button'
import { Input } from '../components/ui/Input'
import { NativeSelect } from '../components/ui/NativeSelect'
import { Label } from '../components/ui/Label'
import { Alert } from '../components/ui/Alert'
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '../components/ui/Table'
import { Textarea } from '../components/ui/Textarea'
import type { AcademicProposal } from '../data/academicScheduling'
import type { AcademicTeacherResource, AcademicTeacherReview } from '../../../shared/programacion-academica-api.mjs'
import { academicSectionCoverage, academicSectionLabel, aggregateAcademicBlocks, formatAcademicDuration, formatAcademicMinute } from '../data/academicScheduling'
import { calculateAssignedTeacherMinutes } from '../data/academicResources'
import { adjacentPendingTeacherId, buildReviewChecklist, countRespondedTeachers, filterReviewTeachers, reviewSubmitLabel, teacherLoadSummary } from '../data/reviewPlanning'
import { useMediaQuery } from '../lib/useMediaQuery'
import { PlanningWeekView } from './PlanningWeekView'
import './AcademicTeacherReview.css'

type Props = {
  primaryActionId?: string
  review: AcademicTeacherReview | undefined
  proposal: AcademicProposal | null
  draftId: string | null
  draftVersion: number | null
  derivedState: string
  dirty: boolean
  busy: boolean
  error: string | null
  /** Teacher resources of the plan (cap and availability). Optional: the detail omits them when absent. */
  teacherResources?: AcademicTeacherResource[]
  onSubmit: () => void
  onRespond: (teacherId: string, decision: 'conformity' | 'changes-requested', observation: string) => void
  onResolveObservations?: () => void
  /** Demo shortcut: records conformity for every pending teacher. */
  onConformAll?: () => void
}

type ReviewTeacher = AcademicTeacherReview['teachers'][number]

const noop = () => undefined

function HorarioLink({ children, teacherId, className }: { children: string; teacherId?: string; className?: string }) {
  // `docente` is read by the Horario stage (route validateSearch); the cast only narrows the generated search type.
  const search = (teacherId ? { etapa: 'horario', docente: teacherId } : { etapa: 'horario' }) as { etapa: 'horario' }
  return <Link to="/local/programacion-academica" search={search} className={className ?? buttonVariants({ variant: 'link', size: 'sm' })}>{children}</Link>
}

const statusLabels = { pending: 'Pendiente', conformity: 'Conforme', 'changes-requested': 'Observó cambios', outdated: 'Desactualizado' } as const

export function AcademicTeacherReview({ primaryActionId, review, proposal, draftId, draftVersion, derivedState, dirty, busy, error, teacherResources, onSubmit, onRespond, onResolveObservations, onConformAll }: Props) {
  const [role, setRole] = useState<'school' | 'teacher'>('school')
  const [teacherId, setTeacherId] = useState('')
  const [observation, setObservation] = useState('')
  const [observationTeacherId, setObservationTeacherId] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | ReviewTeacher['status']>('all')
  const [query, setQuery] = useState('')
  const [detailAnnouncement, setDetailAnnouncement] = useState('')
  const [advanceFrom, setAdvanceFrom] = useState<{ id: string; decisionVersion: number | null } | null>(null)
  const detailHeadingRef = useRef<HTMLHeadingElement | null>(null)
  const [focusTick, setFocusTick] = useState(0)
  const wide = useMediaQuery('(min-width: 960px)')
  const compact = useMediaQuery('(max-width: 639px)')
  const teachers = useMemo(() => review?.teachers ?? [], [review])
  const selectedTeacher = teachers.find((teacher) => teacher.teacherId === teacherId) ?? teachers[0]
  const currentObservation = observationTeacherId === selectedTeacher?.teacherId ? observation : selectedTeacher?.observation ?? ''
  const counts = useMemo(() => teachers.reduce((result, teacher) => ({ ...result, [teacher.status]: result[teacher.status] + 1 }),
    { pending: 0, conformity: 0, 'changes-requested': 0, outdated: 0 }), [teachers])
  const filteredTeachers = useMemo(() => filterReviewTeachers(teachers, statusFilter, query), [teachers, statusFilter, query])
  const responded = countRespondedTeachers(teachers)
  const previousPendingId = adjacentPendingTeacherId(teachers, selectedTeacher?.teacherId, -1)
  const nextPendingId = adjacentPendingTeacherId(teachers, selectedTeacher?.teacherId, 1)

  const selectTeacher = (nextId: string, name: string) => {
    setTeacherId(nextId)
    setRole('teacher')
    setDetailAnnouncement(`Detalle de respuesta de ${name} en pantalla.`)
    setFocusTick((tick) => tick + 1)
  }
  const goToPending = (nextId: string | null) => {
    const next = teachers.find((teacher) => teacher.teacherId === nextId)
    if (next) selectTeacher(next.teacherId, next.teacherName)
  }
  const respond = (decision: 'conformity' | 'changes-requested') => {
    if (!selectedTeacher) return
    setAdvanceFrom({ id: selectedTeacher.teacherId, decisionVersion: selectedTeacher.decisionVersion })
    onRespond(selectedTeacher.teacherId, decision, currentObservation.trim())
  }

  // Auto-advance once the saved review shows the answer (adjusting state during render, no effect needed).
  if (advanceFrom) {
    const answered = teachers.find((teacher) => teacher.teacherId === advanceFrom.id)
    if (error) setAdvanceFrom(null)
    else if (answered && answered.decisionVersion !== advanceFrom.decisionVersion) {
      setAdvanceFrom(null)
      const next = adjacentPendingTeacherId(teachers, advanceFrom.id, 1)
      const target = teachers.find((teacher) => teacher.teacherId === next)
      if (target) selectTeacher(target.teacherId, target.teacherName)
      else setDetailAnnouncement('Respuesta registrada. No quedan docentes pendientes.')
    }
  }

  useEffect(() => {
    if (!focusTick) return
    const frame = requestAnimationFrame(() => {
      const heading = detailHeadingRef.current
      if (!heading) return
      heading.focus({ preventScroll: true })
      if (window.matchMedia('(min-width: 960px)').matches) return
      // Scroll only the workspace pane: scrollIntoView also moves overflow:hidden
      // ancestors and pushes the app header out of view.
      const pane = heading.closest<HTMLElement>('.planning-workspace__content')
      if (!pane) { heading.scrollIntoView({ behavior: 'smooth', block: 'start' }); return }
      const bar = document.querySelector<HTMLElement>('.academic-teacher-review__actions--sticky')
      const offset = (bar?.offsetHeight ?? 0) + 16
      const top = heading.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop - offset
      pane.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
    })
    return () => cancelAnimationFrame(frame)
  }, [focusTick])

  const blocks = proposal && selectedTeacher ? aggregateAcademicBlocks(proposal).filter((block) => block.teacherId === selectedTeacher.teacherId) : []
  const hasSchedule = Boolean(proposal?.status === 'complete' && proposal.coverageComplete && proposal.assignments.length)
  const enabled = Boolean(draftId && draftVersion && !dirty && !busy)
  const saved = Boolean(draftId && draftVersion && !dirty)
  const coverage = proposal ? academicSectionCoverage(proposal) : null
  const checklist = buildReviewChecklist({
    hasSchedule, hasProposal: Boolean(proposal), saved, hasDraftId: Boolean(draftId),
    completeSections: coverage?.complete ?? 0, totalSections: proposal?.sections.length ?? 0,
  })
  const scheduleStep = checklist[0]
  const showSubmit = primaryActionId !== 'submit-review' && enabled && hasSchedule
  const showResolve = counts['changes-requested'] > 0 && !dirty && !busy && Boolean(onResolveObservations)
  const showConformAll = Boolean(review && onConformAll) && counts.pending > 0 && enabled
  const submitLabel = reviewSubmitLabel(review)
  const selectedResource = teacherResources?.find((resource) => resource.id === selectedTeacher?.teacherId)

  const emptyMessage = !proposal
    ? 'Aún no se envió a revisión. Genera un horario completo y guárdalo para enviarlo.'
    : !hasSchedule ? 'Aún no se envió a revisión. Completa y guarda el horario para enviarlo.'
    : dirty || !draftId || !draftVersion ? 'Aún no se envió a revisión. Guarda el horario completo para enviarlo.'
    : 'El horario está completo y guardado. Ya puedes enviarlo a revisión.'

  const statusIcon = (status: ReviewTeacher['status']) => status === 'conformity' ? <CircleCheck size={16} aria-hidden="true" /> : status === 'pending' ? <Clock size={16} aria-hidden="true" /> : <CircleAlert size={16} aria-hidden="true" />
  const filterButton = (value: 'all' | ReviewTeacher['status'], label: string, count: number) => (value === 'all' || count > 0) && <Button key={value} type="button" size="sm" className="min-h-10" aria-pressed={statusFilter === value} variant={statusFilter === value ? 'default' : 'outline'} onClick={() => setStatusFilter(value)}>{label} {count}</Button>

  const detail = selectedTeacher ? <section id="academic-review-detail" className="academic-teacher-review__detail" aria-label="Detalle de respuesta docente">
    <p className="sr-only" role="status">{detailAnnouncement}</p>
    <div className="academic-teacher-review__detail-head">
      <h3 ref={detailHeadingRef} tabIndex={-1} className="academic-teacher-review__detail-title">{selectedTeacher.teacherName}</h3>
      {role === 'teacher' && <Button type="button" variant="ghost" size="sm" onClick={() => setRole('school')}>Volver a vista escuela</Button>}
    </div>
    <div className="academic-teacher-review__pending-nav" role="group" aria-label="Navegar entre docentes pendientes">
      <Button type="button" variant="outline" size="sm" disabled={!previousPendingId} onClick={() => goToPending(previousPendingId)}><ChevronLeft size={15} aria-hidden="true" />Anterior pendiente</Button>
      <Button type="button" variant="outline" size="sm" disabled={!nextPendingId} onClick={() => goToPending(nextPendingId)}>Siguiente pendiente<ChevronRight size={15} aria-hidden="true" /></Button>
    </div>
    <p className="academic-teacher-review__state">{statusLabels[selectedTeacher.status]}
      {selectedTeacher.decisionVersion !== null && ` · Respondido en la ronda ${review?.round} (borrador v${selectedTeacher.decisionVersion})`}</p>
    <p className="academic-teacher-review__load">{teacherLoadSummary({
      assignedMinutes: calculateAssignedTeacherMinutes(proposal, selectedTeacher.teacherId),
      maxWeeklyMinutes: selectedResource?.maxWeeklyMinutes, availability: selectedResource?.availability, hasResource: Boolean(selectedResource),
    })}</p>
    <p className="academic-teacher-review__state"><HorarioLink teacherId={selectedTeacher.teacherId}>Abrir en Horario</HorarioLink></p>
    {role === 'school' && selectedTeacher.observation && <p className="academic-teacher-review__observation-readonly"><strong>Observación docente:</strong> {selectedTeacher.observation}</p>}
    {dirty && <p className="academic-teacher-review__warning">La tabla muestra la edición local; la conformidad guardada corresponde al horario anterior.</p>}
    {role === 'teacher' && <Label className="academic-teacher-review__observation">Observación
      <Textarea maxLength={1000} aria-label="Observación docente" value={currentObservation} onChange={(event) => {
        setObservation(event.currentTarget.value)
        setObservationTeacherId(selectedTeacher.teacherId)
      }} />
    </Label>}
    {role === 'teacher' && !currentObservation.trim() && <p className="academic-teacher-review__state">Escribe una observación para solicitar cambios; la conformidad puede enviarse sin texto.</p>}
    {role === 'teacher' && <div className="academic-teacher-review__actions">
      <Button variant="outline" type="button" disabled={!enabled || !review || selectedTeacher.status === 'outdated' || !currentObservation.trim()}
        onClick={() => respond('changes-requested')}>Solicitar cambios</Button>
      <Button type="button" variant="outline" disabled={!enabled || !review || selectedTeacher.status === 'outdated'}
        onClick={() => respond('conformity')}>Dar conformidad</Button>
    </div>}
    {wide && proposal && blocks.length > 0 && <div className="academic-teacher-review__week" aria-label={`Semana de ${selectedTeacher.teacherName}`}>
      <PlanningWeekView proposal={proposal} catalog={null} proposalResources={selectedResource ? { teachers: [selectedResource], rooms: [] } : null}
        selectedSectionId={null} editingBlock={null} searchQuery="" teacherFilter={selectedTeacher.teacherId}
        onSelectSection={noop} onStartEditBlock={noop} isLocked />
    </div>}
    {blocks.length ? compact ? <ul className="academic-teacher-review__cards" aria-label="Bloques asignados">{blocks.map((block) => <li key={`${block.sectionId}-${block.day}-${block.startMinute}`} className="academic-teacher-review__card">
      <strong>{block.courseName}</strong>
      <span>Sección {academicSectionLabel(proposal!, block.sectionId)} · {block.capacity ?? '—'}</span>
      <span>{['—', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'][block.day]} {formatAcademicMinute(block.startMinute)}–{formatAcademicMinute(block.endMinute)} · {formatAcademicDuration(block.durationMinutes)}</span>
      <span>{block.componentDetails.map((item) => item.type).join(' + ')}{block.roomNames.length ? ` · ${block.roomNames.join(', ')}` : ''}</span>
    </li>)}</ul>
      : <div className="academic-teacher-review__table-wrap"><Table stickyHeader maxHeightClassName="max-h-none"><TableHeader><TableRow><TableHead>Curso</TableHead><TableHead>Sección</TableHead><TableHead>Día</TableHead><TableHead>Horario</TableHead><TableHead>Componentes</TableHead><TableHead>Ambiente</TableHead></TableRow></TableHeader>
        <TableBody>{blocks.map((block) => <TableRow key={`${block.sectionId}-${block.day}-${block.startMinute}`}>
          <TableCell>{block.courseName}</TableCell><TableCell>{academicSectionLabel(proposal!, block.sectionId)} · {block.capacity ?? '—'}</TableCell><TableCell>{['—', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'][block.day]}</TableCell>
          <TableCell>{formatAcademicMinute(block.startMinute)}–{formatAcademicMinute(block.endMinute)} · {formatAcademicDuration(block.durationMinutes)}</TableCell>
          <TableCell>{block.componentDetails.map((item) => item.type).join(' + ')}</TableCell><TableCell>{block.roomNames.join(', ')}</TableCell>
        </TableRow>)}</TableBody></Table></div> : <p className="academic-teacher-review__state">No hay bloques asignados a este docente.</p>}
  </section> : null

  return <section className="academic-teacher-review" aria-label="Revisión docente simulada">
    <div className="academic-teacher-review__strip">
      <strong className="academic-teacher-review__status" role="status">
        {!review ? <CircleAlert size={16} aria-hidden="true" /> : derivedState === 'Lista para aprobación' ? <CircleCheck size={16} aria-hidden="true" /> : <Clock size={16} aria-hidden="true" />}
        {review ? derivedState : 'Sin enviar'}
      </strong>
      {review && <>
        <span className="academic-teacher-review__count">{teachers.length} docentes</span><span className="academic-teacher-review__count">{counts.conformity} conformes</span>
        <span className="academic-teacher-review__count">{counts['changes-requested']} con cambios solicitados</span><span className="academic-teacher-review__count">{counts.pending} pendientes</span>
        {counts.outdated > 0 && <span className="academic-teacher-review__count">{counts.outdated} desactualizados</span>}
      </>}
      <small>Revisión simulada{review ? ` · Borrador v${draftVersion} · Ronda ${review.round}` : ''}</small>
    </div>
    {review && <details className="academic-teacher-review__demo"><summary className={`planning-disclosure-trigger ${buttonVariants({ variant: 'ghost' })}`}>Modo demostración</summary>
      <div className="academic-teacher-review__toolbar">
        <div className="academic-teacher-review__field"><Label htmlFor="academic-review-role">Vista simulada</Label>
          <NativeSelect id="academic-review-role" aria-label="Rol simulado de revisión" value={role} onChange={(event) => setRole(event.currentTarget.value as 'school' | 'teacher')}>
            <option value="school">Escuela</option><option value="teacher">Docente</option>
          </NativeSelect>
        </div>
        {teachers.length > 0 && <div className="academic-teacher-review__field"><Label htmlFor="academic-review-teacher">Docente</Label>
          <NativeSelect id="academic-review-teacher" aria-label="Docente de revisión" value={selectedTeacher?.teacherId ?? ''} onChange={(event) => setTeacherId(event.currentTarget.value)}>
            {teachers.map((teacher) => <option key={teacher.teacherId} value={teacher.teacherId}>{teacher.teacherName} · {statusLabels[teacher.status]}</option>)}
          </NativeSelect>
        </div>}
      </div>
    </details>}
    {(showResolve || showSubmit || showConformAll) && <div className="academic-teacher-review__actions academic-teacher-review__actions--sticky">
      {showResolve && (
        <Button type="button" onClick={onResolveObservations}>
          <Sparkles size={15} aria-hidden="true" />
          Resolver observaciones con asistente ({counts['changes-requested']})
        </Button>
      )}
      {showConformAll && <Button variant="outline" type="button" onClick={onConformAll}>
        <CircleCheck size={15} aria-hidden="true" />
        Dar conformidad a todos ({counts.pending})
      </Button>}
      {showSubmit && <Button variant="outline" type="button" onClick={onSubmit}>{submitLabel}</Button>}
    </div>}
    {review && !hasSchedule && scheduleStep.detail && <p className="academic-teacher-review__warning" role="status">{scheduleStep.detail} <HorarioLink>Ir a pendientes</HorarioLink></p>}
    {!review && (
      <section className="academic-teacher-review__section" aria-label="Requisitos previos para revisión docente">
        <p className="academic-teacher-review__empty">{emptyMessage}</p>
        <ul className="planning-preparation-summary__list">
          {checklist.map((step) => <li key={step.id} className="planning-preparation-summary__row academic-teacher-review__step" data-ready={step.ready} data-next={step.next || undefined}>
            {step.ready ? <CircleCheck size={16} aria-hidden="true" /> : step.id === 'submit' ? <Clock size={16} aria-hidden="true" /> : <CircleAlert size={16} aria-hidden="true" />}
            <div>
              <span>{step.next && <strong>Siguiente: </strong>}{step.label}</span>
              {step.detail && <small className="academic-teacher-review__step-detail">{step.detail}</small>}
              {step.action && <HorarioLink>{step.action.label}</HorarioLink>}
            </div>
          </li>)}
        </ul>
      </section>
    )}
    {dirty && review && <p className="academic-teacher-review__warning" role="status">Revisión guardada, cambios locales pendientes. Guarda el horario antes de enviar o responder; el estado no refleja todavía la edición actual.</p>}
    {teachers.length > 0 && <section className="academic-teacher-review__section" aria-labelledby="academic-review-teachers-title">
      <h3 id="academic-review-teachers-title">Docentes</h3>
      <div className="academic-teacher-review__controls">
        <div className="academic-teacher-review__field academic-teacher-review__search"><Label htmlFor="academic-review-search">Buscar docente</Label>
          <Input id="academic-review-search" type="search" value={query} placeholder="Nombre del docente" onChange={(event) => setQuery(event.currentTarget.value)} />
        </div>
        <div className="academic-teacher-review__filters" role="group" aria-label="Filtrar docentes por estado">
          {filterButton('all', 'Todas', teachers.length)}
          {filterButton('pending', 'Pendientes', counts.pending)}
          {filterButton('conformity', 'Conformes', counts.conformity)}
          {filterButton('changes-requested', 'Observaron', counts['changes-requested'])}
          {filterButton('outdated', 'Desactualizados', counts.outdated)}
        </div>
      </div>
      <p className="academic-teacher-review__progress" role="status">{responded} de {teachers.length} respondidos · {counts.conformity} conformes</p>
      <div className="academic-teacher-review__master" data-wide={wide || undefined}>
        <ul className="academic-teacher-review__list" aria-label="Estado de revisión por docente">
          {filteredTeachers.length ? filteredTeachers.map((teacher) => {
            const selected = teacher.teacherId === selectedTeacher?.teacherId
            return <li key={teacher.teacherId} data-teacher-id={teacher.teacherId} data-state={selected ? 'selected' : undefined}>
              <button type="button" className="academic-teacher-review__row" aria-current={selected ? 'true' : undefined} aria-controls="academic-review-detail"
                aria-label={`Abrir respuesta de ${teacher.teacherName}`} onClick={() => selectTeacher(teacher.teacherId, teacher.teacherName)}>
                <span className="academic-teacher-review__row-name">{teacher.teacherName}</span>
                <span className="academic-teacher-review__status">{statusIcon(teacher.status)}{statusLabels[teacher.status]}</span>
                {teacher.observation && <span className="academic-teacher-review__row-observation">{teacher.observation}</span>}
              </button>
              {selected && !wide && detail}
            </li>
          }) : <li className="academic-teacher-review__state">Sin docentes en este filtro.</li>}
        </ul>
        {wide && detail && <aside className="academic-teacher-review__aside">{detail}</aside>}
      </div>
    </section>}
    {error && <Alert variant="destructive" role="alert">{error}</Alert>}
    {busy && <p className="academic-teacher-review__state" role="status">Actualizando revisión…</p>}
    {review && <details className="academic-teacher-review__history"><summary className={`planning-disclosure-trigger ${buttonVariants({ variant: 'ghost' })}`}>Historial ({review.history.length})</summary><ol>
      {review.history.map((event, index) => <li key={`${event.version}-${event.round}-${event.type}-${index}`}>
        <strong>{event.type === 'submitted' ? 'Envío' : event.type === 'invalidated' ? 'Revisión invalidada' : statusLabels[event.decision === 'conformity' ? 'conformity' : 'changes-requested']}</strong>
        <span>Ronda {event.round} · v{event.version} · {new Date(event.at).toLocaleString('es-PE')}</span>
        {event.teacherId && <span>{teachers.find((teacher) => teacher.teacherId === event.teacherId)?.teacherName ?? event.teacherId}</span>}
        {event.observation && <p>{event.observation}</p>}
      </li>)}
    </ol></details>}
    <details>
      <summary className={`planning-disclosure-trigger ${buttonVariants({ variant: 'ghost' })}`}>Alcance de la simulación</summary>
      <p>Prototipo local sin autenticación: este selector demuestra una interacción y no concede permisos.</p>
    </details>
  </section>
}
