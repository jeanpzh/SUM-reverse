import { createContext, memo, useCallback, useContext, useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import * as CollapsiblePrimitive from '@radix-ui/react-collapsible'
import { BrainIcon, ChevronDownIcon } from 'lucide-react'
import { cn } from '../../lib/utils'
import { Collapsible, CollapsibleContent } from '../ui/Collapsible'
import { MessageResponse } from './MessageResponse'
import './Reasoning.css'

const AUTO_CLOSE_DELAY = 1000
const MS_IN_S = 1000

type ReasoningContextValue = {
  isStreaming: boolean
  isOpen: boolean
  setIsOpen: (open: boolean) => void
  duration: number | undefined
}

const ReasoningContext = createContext<ReasoningContextValue | null>(null)

// eslint-disable-next-line react-refresh/only-export-components
export function useReasoning() {
  const context = useContext(ReasoningContext)
  if (!context) throw new Error('Reasoning components must be used within Reasoning')
  return context
}

function useControllableState<T>(prop: T | undefined, defaultProp: T, onChange?: (value: T) => void) {
  const [uncontrolled, setUncontrolled] = useState(defaultProp)
  const isControlled = prop !== undefined
  const value = isControlled ? prop : uncontrolled
  const setValue = useCallback((next: T) => {
    if (!isControlled) setUncontrolled(next)
    if (next !== value) onChange?.(next)
  }, [isControlled, onChange, value])
  return [value, setValue] as const
}

export type ReasoningProps = ComponentProps<typeof Collapsible> & {
  isStreaming?: boolean
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  duration?: number
}

export const Reasoning = memo(function Reasoning({
  className,
  isStreaming = false,
  open,
  defaultOpen = true,
  onOpenChange,
  duration: durationProp,
  children,
  ...props
}: ReasoningProps) {
  const [isOpen, setIsOpen] = useControllableState(open, defaultOpen, onOpenChange)
  const [measured, setMeasured] = useState<number | undefined>(undefined)
  const [hasAutoClosed, setHasAutoClosed] = useState(false)
  const startedAt = useRef<number | null>(null)
  const duration = durationProp ?? measured

  useEffect(() => {
    if (isStreaming) {
      startedAt.current ??= Date.now()
      return
    }
    if (startedAt.current === null) return
    const elapsed = Math.ceil((Date.now() - startedAt.current) / MS_IN_S)
    startedAt.current = null
    const id = setTimeout(() => setMeasured(elapsed), 0)
    return () => clearTimeout(id)
  }, [isStreaming])

  useEffect(() => {
    if (!defaultOpen || isStreaming || !isOpen || hasAutoClosed) return
    const id = setTimeout(() => {
      setIsOpen(false)
      setHasAutoClosed(true)
    }, AUTO_CLOSE_DELAY)
    return () => clearTimeout(id)
  }, [defaultOpen, hasAutoClosed, isOpen, isStreaming, setIsOpen])

  return (
    <ReasoningContext.Provider value={{ isStreaming, isOpen, setIsOpen, duration }}>
      <Collapsible className={cn('reasoning', className)} open={isOpen} onOpenChange={setIsOpen} {...props}>
        {children}
      </Collapsible>
    </ReasoningContext.Provider>
  )
})

export function Shimmer({ children, duration = 1 }: { children: ReactNode; duration?: number }) {
  return <span className="reasoning__shimmer" style={{ animationDuration: `${duration * 2}s` }}>{children}</span>
}

function defaultThinkingMessage(isStreaming: boolean, duration?: number): ReactNode {
  if (isStreaming || duration === 0) return <Shimmer duration={1}>Analizando…</Shimmer>
  if (duration === undefined) return <span>Analizó en unos segundos</span>
  return <span>Analizó en {duration} {duration === 1 ? 'segundo' : 'segundos'}</span>
}

export type ReasoningTriggerProps = ComponentProps<typeof CollapsiblePrimitive.Trigger> & {
  getThinkingMessage?: (isStreaming: boolean, duration?: number) => ReactNode
}

export const ReasoningTrigger = memo(function ReasoningTrigger({
  className,
  children,
  getThinkingMessage = defaultThinkingMessage,
  ...props
}: ReasoningTriggerProps) {
  const { isStreaming, isOpen, duration } = useReasoning()
  return (
    <CollapsiblePrimitive.Trigger className={cn('reasoning__trigger', className)} {...props}>
      {children ?? (
        <>
          <BrainIcon className="size-4 shrink-0" aria-hidden="true" />
          <span className="reasoning__message">{getThinkingMessage(isStreaming, duration)}</span>
          <ChevronDownIcon
            className={cn('reasoning__chevron size-4 shrink-0', isOpen ? 'rotate-180' : 'rotate-0')}
            aria-hidden="true"
          />
        </>
      )}
    </CollapsiblePrimitive.Trigger>
  )
})

export type ReasoningContentProps = Omit<ComponentProps<typeof CollapsibleContent>, 'children'> & {
  children: ReactNode
}

export const ReasoningContent = memo(function ReasoningContent({ className, children, ...props }: ReasoningContentProps) {
  return (
    <CollapsibleContent className={cn('reasoning__content', className)} {...props}>
      {typeof children === 'string' ? <MessageResponse>{children}</MessageResponse> : children}
    </CollapsibleContent>
  )
})
