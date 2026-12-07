import { autoUpdate, flip, offset, shift, useFloating } from '@floating-ui/react-dom'
import * as React from 'react'
import * as ReactDOM from 'react-dom'
import { cn } from '../../lib/utils'
import { Button } from './Button'
import { usePlanningPortalContainer } from './planningPortal'
import { getTourArrowKeyRequest, getTourStepTransition } from './tourNavigation'

interface TourCtx {
  open: boolean
  value: number
  total: number
  targetRect: DOMRect | null
  setOpen: (open: boolean) => void
  goTo: (requested: number) => void
  setStepCount: (count: number) => void
  setTargetSelector: (selector: string | null) => void
}

const TourContext = React.createContext<TourCtx | null>(null)
function useTourCtx() {
  const ctx = React.useContext(TourContext)
  if (!ctx) throw new Error('Tour subcomponents must be used inside <Tour>')
  return ctx
}

export interface TourProps {
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  value?: number
  defaultValue?: number
  onValueChange?: (value: number) => void
  onCloseAutoFocus?: (event: Event) => void
  dir?: 'ltr' | 'rtl'
  children?: React.ReactNode
}

export function Tour({
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  value: valueProp,
  defaultValue = 0,
  onValueChange,
  onCloseAutoFocus,
  dir = 'ltr',
  children,
}: TourProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen)
  const [uncontrolledValue, setUncontrolledValue] = React.useState(defaultValue)
  const [total, setTotal] = React.useState(0)
  const [targetSelector, setTargetSelector] = React.useState<string | null>(null)
  const [targetRect, setTargetRect] = React.useState<DOMRect | null>(null)

  const open = openProp ?? uncontrolledOpen
  const value = valueProp ?? uncontrolledValue
  const prevOpenRef = React.useRef(open)
  const lastFocusedRef = React.useRef<HTMLElement | null>(null)
  const onCloseAutoFocusRef = React.useRef(onCloseAutoFocus)
  React.useLayoutEffect(() => {
    onCloseAutoFocusRef.current = onCloseAutoFocus
  })

  const setOpen = React.useCallback((next: boolean) => {
    if (openProp === undefined) setUncontrolledOpen(next)
    onOpenChange?.(next)
  }, [openProp, onOpenChange])

  const goTo = React.useCallback((requested: number) => {
    const t = getTourStepTransition(value, requested, total)
    if (t.complete) {
      setOpen(false)
      return
    }
    if (valueProp === undefined) setUncontrolledValue(t.value)
    onValueChange?.(t.value)
  }, [value, total, valueProp, onValueChange, setOpen])

  React.useEffect(() => {
    if (open && !prevOpenRef.current) {
      lastFocusedRef.current = document.activeElement as HTMLElement | null
    } else if (!open && prevOpenRef.current) {
      const ev = new CustomEvent('tour.closeAutoFocus', { cancelable: true })
      onCloseAutoFocusRef.current?.(ev)
      if (!ev.defaultPrevented) lastFocusedRef.current?.focus({ preventScroll: true })
    }
    prevOpenRef.current = open
  }, [open])

  React.useEffect(() => {
    if (!open || !targetSelector) return
    const update = () => {
      const el = document.querySelector(targetSelector)
      if (el instanceof HTMLElement) {
        el.scrollIntoView({ behavior: 'auto', block: 'nearest', inline: 'nearest' })
        setTargetRect(el.getBoundingClientRect())
      } else {
        setTargetRect(null)
      }
    }
    const raf = window.requestAnimationFrame(update)
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.cancelAnimationFrame(raf)
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [open, targetSelector, value])

  React.useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setOpen(false)
        return
      }
      const active = document.activeElement
      if (
        active instanceof HTMLElement &&
        (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT' || active.isContentEditable)
      ) {
        return
      }
      const next = getTourArrowKeyRequest(e.key, dir, value)
      if (next !== null) {
        e.preventDefault()
        goTo(next)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, dir, value, goTo, setOpen])

  const ctx = React.useMemo<TourCtx>(() => ({
    open,
    value,
    total,
    targetRect: open && targetSelector ? targetRect : null,
    setOpen,
    goTo,
    setStepCount: setTotal,
    setTargetSelector,
  }), [open, value, total, targetSelector, targetRect, setOpen, goTo])

  return <TourContext.Provider value={ctx}>{children}</TourContext.Provider>
}

export function TourPortal({ children }: { children?: React.ReactNode }) {
  const { open, value, setStepCount } = useTourCtx()
  const container = usePlanningPortalContainer()
  const items = React.Children.toArray(children)
  const steps = items.filter((child) => React.isValidElement(child) && child.type === TourStep)
  const overlays = items.filter((child) => !(React.isValidElement(child) && child.type === TourStep))

  React.useEffect(() => {
    setStepCount(steps.length)
  }, [steps.length, setStepCount])

  if (!open) return null
  const activeStep = steps[value] ?? null
  const content = (
    <>
      {overlays}
      {activeStep}
    </>
  )
  return ReactDOM.createPortal(content, container ?? document.body)
}

export function TourSpotlight({ className, ...props }: React.ComponentProps<'div'>) {
  const { setOpen } = useTourCtx()
  return (
    <div
      data-slot="tour-spotlight"
      onClick={() => setOpen(false)}
      className={cn('fixed inset-0 z-[1010] bg-black/50', className)}
      {...props}
    />
  )
}

export function TourSpotlightRing({ className, ...props }: React.ComponentProps<'div'>) {
  const { targetRect } = useTourCtx()
  if (!targetRect) return null
  const pad = 4
  return (
    <div
      data-slot="tour-spotlight-ring"
      className={cn('pointer-events-none fixed z-[1010] rounded-md ring-2 ring-[var(--planning-focus-ring)]', className)}
      style={{
        top: targetRect.top - pad,
        left: targetRect.left - pad,
        width: targetRect.width + pad * 2,
        height: targetRect.height + pad * 2,
      }}
      {...props}
    />
  )
}

export function TourStep({
  target,
  className,
  children,
  onKeyDown,
  ...props
}: React.ComponentProps<'div'> & { target: string }) {
  const { setTargetSelector } = useTourCtx()
  const { refs, floatingStyles } = useFloating({
    strategy: 'fixed',
    placement: 'right-start',
    middleware: [
      offset(12),
      flip({ fallbackPlacements: ['bottom-start', 'top-start', 'left-start'] }),
      shift({ padding: 12, crossAxis: true }),
    ],
    whileElementsMounted: autoUpdate,
  })
  const floatingNodeRef = React.useRef<HTMLDivElement | null>(null)

  React.useLayoutEffect(() => {
    setTargetSelector(target)
    const node = floatingNodeRef.current
    refs.setFloating(node)
    const el = document.querySelector(target)
    if (el instanceof HTMLElement) refs.setReference(el)
    node?.focus({ preventScroll: true })
    return () => {
      refs.setFloating(null)
      setTargetSelector(null)
    }
  }, [target, setTargetSelector, refs])

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event)
    if (event.defaultPrevented || event.key !== 'Tab') return
    const node = floatingNodeRef.current
    if (!node) return
    const focusables = [...node.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )]
    if (!focusables.length) {
      event.preventDefault()
      node.focus()
      return
    }
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    if (event.shiftKey && (document.activeElement === first || document.activeElement === node)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  return (
    <div
      ref={floatingNodeRef}
      data-slot="tour-step"
      role="dialog"
      aria-modal="true"
      tabIndex={-1}
      style={floatingStyles}
      onKeyDown={handleKeyDown}
      className={cn(
        'z-[1011] flex w-80 max-w-[calc(100vw-1.5rem)] flex-col gap-3 rounded-lg border border-solid border-[var(--planning-border)] bg-[var(--planning-surface)] p-4 text-[var(--planning-text)] shadow-lg outline-none',
        className,
      )}
      {...props}
    >
      {children}
    </div>
  )
}

export function TourHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="tour-header" className={cn('flex flex-col gap-1', className)} {...props} />
}

export function TourTitle({ className, ...props }: React.ComponentProps<'h3'>) {
  return <h3 data-slot="tour-title" className={cn('m-0 text-sm font-semibold text-[var(--planning-text)]', className)} {...props} />
}

export function TourDescription({ className, ...props }: React.ComponentProps<'p'>) {
  return <p data-slot="tour-description" className={cn('m-0 text-xs leading-relaxed text-[var(--planning-muted)]', className)} {...props} />
}

export function TourStepCounter({
  format = (current: number, total: number) => `${current} / ${total}`,
  className,
  ...props
}: React.ComponentProps<'span'> & { format?: (current: number, total: number) => string }) {
  const { value, total } = useTourCtx()
  return (
    <span data-slot="tour-step-counter" className={cn('text-xs text-[var(--planning-muted)]', className)} {...props}>
      {format(value + 1, total)}
    </span>
  )
}

export function TourFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="tour-footer" className={cn('flex items-center justify-end gap-2 pt-1', className)} {...props} />
}

export function TourPrev({ onClick, ...props }: React.ComponentProps<typeof Button>) {
  const { value, goTo } = useTourCtx()
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      disabled={value <= 0}
      onClick={(e) => {
        onClick?.(e)
        goTo(value - 1)
      }}
      {...props}
    />
  )
}

export function TourNext({ onClick, ...props }: React.ComponentProps<typeof Button>) {
  const { value, goTo } = useTourCtx()
  return (
    <Button
      type="button"
      size="sm"
      onClick={(e) => {
        onClick?.(e)
        goTo(value + 1)
      }}
      {...props}
    />
  )
}

export function TourSkip({ onClick, ...props }: React.ComponentProps<typeof Button>) {
  const { setOpen } = useTourCtx()
  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      onClick={(e) => {
        onClick?.(e)
        setOpen(false)
      }}
      {...props}
    />
  )
}
