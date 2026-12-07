import type { ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { Button } from '../components/ui/Button'
import { CircleCheck, CircleAlert } from 'lucide-react'
import './PlanningPreparationSummary.css'

export interface PlanningPreparationSummaryProps {
  selectedCourses: number
  invalidCourses: number
  teachers: number
  rooms: number
  offerReady: boolean
  observedOfferCourseCount: number
  onSelectObservedOfferCourses: () => void
  selectionDisabled: boolean
  invalidOfferNote?: string
  children: ReactNode
}


export function PlanningPreparationSummary({
  selectedCourses,
  invalidCourses,
  teachers,
  rooms,
  offerReady,
  observedOfferCourseCount,
  onSelectObservedOfferCourses,
  selectionDisabled,
  invalidOfferNote,
  children,
}: PlanningPreparationSummaryProps): ReactNode {
  const rows: Array<{
    text: string
    ready: boolean
    action?: string | null
    view?: 'cursos' | 'recursos'
    inlineSelectAll?: boolean
  }> = [
    {
      text: `${selectedCourses} cursos seleccionados`,
      ready: selectedCourses > 0,
      action: 'Revisar cursos',
      view: 'cursos',
      inlineSelectAll: selectedCourses === 0 && observedOfferCourseCount > 0,
    },
    {
      text: selectedCourses === 0
        ? 'Sin cursos para validar'
        : invalidCourses > 0
          ? `${invalidCourses} cursos con datos por corregir`
          : 'Demanda y capacidad completas',
      ready: selectedCourses > 0 && invalidCourses === 0,
      action: selectedCourses > 0 && invalidCourses > 0 ? 'Corregir' : null,
      view: 'cursos',
    },
    { text: `${teachers} docentes · ${rooms} ambientes`, ready: teachers > 0 && rooms > 0, action: 'Revisar recursos', view: 'recursos' },
    ...(selectedCourses > 0
      ? [{ text: offerReady ? 'Oferta lista para generar' : 'Completa los datos pendientes para generar', ready: offerReady }]
      : []),
  ]

  return (
    <section className="planning-preparation-summary" aria-label="Resumen de preparación">
      <h3 className="planning-preparation-summary__title">Lista de preparación</h3>
      <ul className="planning-preparation-summary__list">
        {rows.map((row) => (
          <li key={row.text} className="planning-preparation-summary__row" data-ready={row.ready}>
            {row.ready ? <CircleCheck size={16} aria-hidden="true" /> : <CircleAlert size={16} aria-hidden="true" />}
            <span>{row.text}</span>
            {row.inlineSelectAll && (
              <Button type="button" variant="outline" size="sm" disabled={selectionDisabled} onClick={onSelectObservedOfferCourses}>
                Seleccionar los {observedOfferCourseCount} cursos con demanda observada
              </Button>
            )}
            {row.action && row.view && <Button asChild variant="link" size="sm">
              <Link to="/local/programacion-academica" search={{ etapa: 'preparacion', vista: row.view }}>{row.action}</Link>
            </Button>}
          </li>
        ))}
      </ul>
      {invalidOfferNote && <p className="planning-preparation-summary__note">{invalidOfferNote}</p>}
      <p className="planning-preparation-summary__note">Los cambios quedan en memoria hasta generar o guardar.</p>
      {children}
    </section>
  )
}
