import { createFileRoute } from '@tanstack/react-router'
import { RouteError, RoutePending } from '../components/RouteStatus'
import { AcademicScheduling } from '../screens/AcademicScheduling'
import { isAcademicSchedulingEnabled } from '../data/academicScheduling'
import { parsePlanningView, type PlanningPreparationView } from '../data/planningSession'

export type PlanningStage = 'preparacion' | 'horario' | 'revision' | 'aprobacion'

export interface AcademicSchedulingSearch {
  etapa?: PlanningStage
  vista?: PlanningPreparationView
  /** Horario only: id of the teacher preselected in the schedule filter. */
  docente?: string
}

export const PLANNING_STAGES: readonly { id: PlanningStage; label: string }[] = [
  { id: 'preparacion', label: 'Preparación' },
  { id: 'horario', label: 'Horario' },
  { id: 'revision', label: 'Revisión docente' },
  { id: 'aprobacion', label: 'Aprobación' },
] as const

export function validateAcademicSchedulingSearch(search: Record<string, unknown>): AcademicSchedulingSearch {
  const etapa = search.etapa === 'horario' || search.etapa === 'revision' || search.etapa === 'aprobacion'
    ? search.etapa : 'preparacion'
  if (etapa === 'preparacion') return { etapa, vista: parsePlanningView(search.vista, etapa) }
  const docente = typeof search.docente === 'string' && search.docente.length > 0 && search.docente.length <= 120 ? search.docente : undefined
  return etapa === 'horario' && docente ? { etapa, docente } : { etapa }
}

export const Route = createFileRoute('/local/programacion-academica')({
  validateSearch: validateAcademicSchedulingSearch,
  pendingComponent: RoutePending,
  errorComponent: RouteError,
  component: function AcademicSchedulingRoute() {
    const search = Route.useSearch()
    const navigate = Route.useNavigate()
    const stage = search.etapa ?? 'preparacion'
    return isAcademicSchedulingEnabled() ? <AcademicScheduling currentStage={stage} preparationView={search.vista}
      teacherParam={search.docente}
      onTeacherParamChange={(docente) => { void navigate({ search: docente ? { etapa: 'horario', docente } : { etapa: 'horario' }, replace: true }) }}
      onPreparationViewChange={(vista) => { void navigate({ search: { etapa: 'preparacion', vista } }) }} />
      : <section role="status">El módulo de programación académica local no está habilitado.</section>
  },
})
