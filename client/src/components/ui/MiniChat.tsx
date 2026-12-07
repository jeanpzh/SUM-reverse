import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { Button } from '@/components/ui/chatcn/button'
import { MessageError } from '@/components/ui/chatcn/message-error'
import { SendButton } from '@/components/ui/chatcn/send-button'
import { GripVerticalIcon, MinusIcon, XIcon } from '@/lib/chatcn-icons'
import {
  DEFAULT_MINI_CHAT_LABELS,
  extractMiniChatPillText,
  nextMiniChatCorner,
  resolveDodgedCorner,
  resolveMiniChatDropCorner,
  shouldTreatPointerAsDrag,
  splitMiniChatCorner,
  type ChatcnMessage,
  type MiniChatCorner,
  type MiniChatLabels,
  type MiniChatPlacement,
  type MiniChatStatus,
} from '../../data/miniChatLogic'
import { cn } from '../../lib/utils'
import './MiniChat.css'

export type { ChatcnMessage, MiniChatCorner, MiniChatLabels, MiniChatPlacement, MiniChatStatus }

export interface MiniChatProps {
  messages?: ChatcnMessage[]
  status?: MiniChatStatus
  error?: ReactNode
  onStop?: () => void
  onRetry?: () => void
  value?: string
  defaultValue?: string
  onValueChange?: (value: string) => void
  onSend?: (text: string) => void
  title?: ReactNode
  accessibleTitle?: string
  corner?: MiniChatCorner
  defaultCorner?: MiniChatCorner
  onCornerChange?: (corner: MiniChatCorner) => void
  collapsed?: boolean
  defaultCollapsed?: boolean
  onCollapsedChange?: (collapsed: boolean) => void
  onClose?: () => void
  placement?: MiniChatPlacement
  disabled?: boolean
  labels?: Partial<MiniChatLabels>
  /** Optional custom body (e.g. domain Copilot panel) instead of the built-in message list + composer. */
  children?: ReactNode
  headerBadge?: ReactNode
  headerActions?: ReactNode
  /** External textarea ref used to restore focus when opening from the pill. */
  inputRef?: RefObject<HTMLTextAreaElement | null>
  /** Override text shown beside the status dot in the collapsed pill. */
  pillText?: string
  /** Automatically glide away from the right edge (e.g. when a right inspector docks) unless user moved the window. */
  avoidRightEdge?: boolean
  hidden?: boolean
  windowId?: string
  titleId?: string
  bodyId?: string
  className?: string
  windowClassName?: string
  pillClassName?: string
}

type Point = { x: number; y: number }
type DragState = {
  pointerId: number
  origin: Point
  offset: Point
  rect: DOMRect
  sample: Point & { time: number }
  velocity: Point
  fromPill: boolean
  moved: boolean
}

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max)

function useControlled<T>(
  controlled: T | undefined,
  defaultValue: T,
  onChange?: (next: T) => void,
): [T, (next: T) => void] {
  const [internal, setInternal] = useState(defaultValue)
  const isControlled = controlled !== undefined
  const value = isControlled ? controlled : internal
  const setValue = useCallback(
    (next: T) => {
      if (!isControlled) setInternal(next)
      onChange?.(next)
    },
    [isControlled, onChange],
  )
  return [value, setValue]
}

export function MiniChat({
  messages = [],
  status = 'ready',
  error,
  onStop,
  onRetry,
  value: valueProp,
  defaultValue = '',
  onValueChange,
  onSend,
  title = 'Asistente',
  accessibleTitle,
  corner: cornerProp,
  defaultCorner = 'bottom-end',
  onCornerChange,
  collapsed: collapsedProp,
  defaultCollapsed = false,
  onCollapsedChange,
  onClose,
  placement = 'fixed',
  disabled = false,
  labels: labelsProp,
  children,
  headerBadge,
  headerActions,
  inputRef: externalInputRef,
  pillText: pillTextOverride,
  avoidRightEdge = false,
  hidden = false,
  windowId: windowIdProp,
  titleId: titleIdProp,
  bodyId,
  className,
  windowClassName,
  pillClassName,
}: MiniChatProps) {
  const labels: MiniChatLabels = { ...DEFAULT_MINI_CHAT_LABELS, ...labelsProp }
  const autoId = useId()
  const windowId = windowIdProp ?? `mini-chat-window-${autoId}`
  const titleId = titleIdProp ?? `mini-chat-title-${autoId}`
  const pillStatusId = `mini-chat-pill-status-${autoId}`

  const [corner, setCorner] = useControlled<MiniChatCorner>(cornerProp, defaultCorner, onCornerChange)
  const [userPositioned, setUserPositioned] = useState(false)
  const effectiveCorner = resolveDodgedCorner(corner, userPositioned, avoidRightEdge)

  const [collapsed, setCollapsed] = useControlled<boolean>(collapsedProp, defaultCollapsed, onCollapsedChange)
  const [draft, setDraft] = useControlled<string>(valueProp, defaultValue, onValueChange)
  const [offset, setOffset] = useState<Point | null>(null)
  const [motionState, setMotionState] = useState<{
    mode: 'corner' | 'size'
    corner: MiniChatCorner
    collapsed: boolean
  }>({ mode: 'corner', corner: effectiveCorner, collapsed })

  if (motionState.corner !== effectiveCorner) {
    setMotionState({ mode: 'corner', corner: effectiveCorner, collapsed })
  } else if (motionState.collapsed !== collapsed) {
    setMotionState({ mode: 'size', corner: effectiveCorner, collapsed })
  }

  const boundsRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const internalInputRef = useRef<HTMLTextAreaElement>(null)
  const pillRef = useRef<HTMLButtonElement>(null)
  const drag = useRef<DragState | null>(null)
  const suppressPillClickRef = useRef(false)
  const prevState = useRef<{ hidden: boolean; collapsed: boolean }>({ hidden, collapsed })

  const activeInputRef = externalInputRef ?? internalInputRef

  useLayoutEffect(() => {
    const prev = prevState.current
    prevState.current = { hidden, collapsed }
    if (hidden) return
    const openedFromClosed = prev.hidden && !hidden
    const toggledCollapse = prev.collapsed !== collapsed
    if (!openedFromClosed && !toggledCollapse) return
    if (collapsed) pillRef.current?.focus({ preventScroll: true })
    else activeInputRef.current?.focus({ preventScroll: true })
  }, [activeInputRef, collapsed, hidden])

  const isRtl = () => Boolean(boundsRef.current && getComputedStyle(boundsRef.current).direction === 'rtl')

  function moveCornerByKey(event: KeyboardEvent<HTMLButtonElement>) {
    const next = nextMiniChatCorner(effectiveCorner, event.key, isRtl())
    if (!next) return
    event.preventDefault()
    setUserPositioned(true)
    setCorner(next)
  }

  function startDrag(event: PointerEvent<HTMLButtonElement>, fromPill: boolean) {
    if (event.button !== 0 || drag.current || !panelRef.current || !boundsRef.current) return
    const rect = panelRef.current.getBoundingClientRect()
    const bounds = boundsRef.current.getBoundingClientRect()
    const parts = splitMiniChatCorner(effectiveCorner)
    const atRight = (parts.inline === 'end') !== isRtl()
    const nextOffset = {
      x: rect.left - (atRight ? bounds.right - rect.width : bounds.left),
      y: rect.top - (parts.block === 'bottom' ? bounds.bottom - rect.height : bounds.top),
    }
    const origin = { x: event.clientX, y: event.clientY }
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = {
      pointerId: event.pointerId,
      origin,
      offset: nextOffset,
      rect,
      sample: { ...origin, time: event.timeStamp },
      velocity: { x: 0, y: 0 },
      fromPill,
      moved: false,
    }
    if (!fromPill) {
      if (motionState.mode !== 'corner') {
        setMotionState({ mode: 'corner', corner: effectiveCorner, collapsed })
      }
      setOffset(nextOffset)
    }
  }

  function moveDrag(event: PointerEvent<HTMLButtonElement>) {
    const current = drag.current
    if (!current || current.pointerId !== event.pointerId || !boundsRef.current) return
    const dx = event.clientX - current.origin.x
    const dy = event.clientY - current.origin.y
    if (current.fromPill && !current.moved) {
      if (!shouldTreatPointerAsDrag(dx, dy, 6)) return
      current.moved = true
      if (motionState.mode !== 'corner') {
        setMotionState({ mode: 'corner', corner: effectiveCorner, collapsed })
      }
    }
    const bounds = boundsRef.current.getBoundingClientRect()
    const elapsed = event.timeStamp - current.sample.time
    if (elapsed >= 8) {
      current.velocity = {
        x: (event.clientX - current.sample.x) / elapsed,
        y: (event.clientY - current.sample.y) / elapsed,
      }
      current.sample = { x: event.clientX, y: event.clientY, time: event.timeStamp }
    }
    setOffset({
      x: current.offset.x + clamp(dx, bounds.left - current.rect.left, bounds.right - current.rect.right),
      y: current.offset.y + clamp(dy, bounds.top - current.rect.top, bounds.bottom - current.rect.bottom),
    })
  }

  function finishDrag(event: PointerEvent<HTMLButtonElement>) {
    const current = drag.current
    if (!current || current.pointerId !== event.pointerId) return
    drag.current = null
    setOffset(null)
    if (event.type !== 'pointerup' || !boundsRef.current) return
    const dx = event.clientX - current.origin.x
    const dy = event.clientY - current.origin.y
    const dragged = current.fromPill ? current.moved : Math.hypot(dx, dy) >= 4
    if (!dragged) return
    if (current.fromPill) {
      suppressPillClickRef.current = true
    }
    const bounds = boundsRef.current.getBoundingClientRect()
    setUserPositioned(true)
    setCorner(
      resolveMiniChatDropCorner({
        rect: current.rect,
        bounds,
        dx,
        dy,
        velocity: current.velocity,
        sinceLastSampleMs: event.timeStamp - current.sample.time,
        rtl: isRtl(),
      }),
    )
  }

  const titleString = accessibleTitle ?? (typeof title === 'string' ? title : 'Asistente')
  const computedPillText = pillTextOverride ?? extractMiniChatPillText(messages, status, labels, titleString)
  const isBusy = status === 'submitted' || status === 'streaming'

  const submitDraft = () => {
    const trimmed = draft.trim()
    if (!trimmed || disabled || isBusy) return
    onSend?.(trimmed)
    setDraft('')
  }

  return (
    <div
      ref={boundsRef}
      className="mini-chat-bounds"
      data-placement={placement}
      hidden={hidden}
    >
      <div
        ref={panelRef}
        className={cn('mini-chat', className)}
        data-corner={effectiveCorner}
        data-collapsed={collapsed ? 'true' : 'false'}
        data-display={hidden ? 'closed' : collapsed ? 'pill' : 'window'}
        data-motion={motionState.mode}
        data-status={status}
        data-dragging={offset !== null || undefined}
        style={{ translate: offset ? `${offset.x}px ${offset.y}px` : undefined }}
      >
        <div
          id={windowId}
          className={cn('mini-chat__window', windowClassName)}
          role="dialog"
          aria-modal={false}
          aria-labelledby={titleId}
          hidden={collapsed}
          onKeyDownCapture={(event) => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
            const hasOpenInnerMenu = Boolean(
              event.currentTarget.querySelector('[role="menu"][data-state="open"], [role="listbox"][data-state="open"]'),
            )
            if (hasOpenInnerMenu) return
            event.preventDefault()
            event.stopPropagation()
            setCollapsed(true)
          }}
        >
          <header className="mini-chat__header">
            <button
              type="button"
              className="mini-chat__handle"
              aria-label={labels.moveBar}
              title={labels.moveBar}
              aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight"
              onKeyDown={moveCornerByKey}
              onPointerDown={(event) => startDrag(event, false)}
              onPointerMove={moveDrag}
              onPointerUp={finishDrag}
              onPointerCancel={finishDrag}
              onLostPointerCapture={finishDrag}
            >
              <GripVerticalIcon className="size-4" aria-hidden="true" />
              <span id={titleId} className="mini-chat__title">{title}</span>
              {headerBadge}
            </button>
            <div className="mini-chat__controls">
              {headerActions}
              <Button
                variant="ghost"
                size="icon-sm"
                type="button"
                aria-label={labels.minimize}
                title={`${labels.minimize} (Esc)`}
                onClick={() => setCollapsed(true)}
              >
                <MinusIcon aria-hidden="true" />
              </Button>
              {onClose && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  type="button"
                  aria-label={labels.close}
                  title={labels.close}
                  onClick={onClose}
                >
                  <XIcon aria-hidden="true" />
                </Button>
              )}
            </div>
          </header>

          <div id={bodyId} className="mini-chat__body">
            {children ?? (
              <>
                <div className="mini-chat__thread chatcn-scroll" aria-live="polite">
                  {messages.length === 0 ? (
                    <p className="mini-chat__empty">{labels.empty}</p>
                  ) : (
                    messages.map((msg) => (
                      <div key={msg.id} className="mini-chat__msg" data-role={msg.role}>
                        {msg.content}
                      </div>
                    ))
                  )}
                  {status === 'error' && (
                    <MessageError
                      kind="generic"
                      title={labels.failed}
                      description={error}
                      retryLabel={labels.tryAgain}
                      onRetry={onRetry}
                    />
                  )}
                </div>
                <form
                  className="mini-chat__composer"
                  onSubmit={(event) => {
                    event.preventDefault()
                    submitDraft()
                  }}
                >
                  <textarea
                    ref={internalInputRef}
                    className="mini-chat__textarea"
                    aria-label={labels.inputLabel}
                    rows={1}
                    disabled={disabled}
                    value={draft}
                    placeholder={labels.placeholder}
                    onChange={(event) => setDraft(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
                      event.preventDefault()
                      submitDraft()
                    }}
                  />
                  <SendButton
                    size="sm"
                    status={status === 'streaming' || status === 'submitted' ? 'streaming' : 'idle'}
                    empty={!draft.trim()}
                    disabled={disabled}
                    onStop={onStop}
                    labels={{ send: labels.send, stop: labels.stop, submitting: labels.answering }}
                  />
                </form>
              </>
            )}
          </div>
        </div>

        {collapsed && (
          <>
            <button
              ref={pillRef}
              type="button"
              className={cn('mini-chat__pill', pillClassName)}
              aria-expanded={false}
              aria-controls={windowId}
              aria-label={`${labels.openPrefix} ${titleString}`}
              aria-describedby={pillStatusId}
              aria-keyshortcuts="Enter Space ArrowUp ArrowDown ArrowLeft ArrowRight"
              title={`${computedPillText} · Arrastra para mover`}
              onKeyDown={moveCornerByKey}
              onPointerDown={(event) => startDrag(event, true)}
              onPointerMove={moveDrag}
              onPointerUp={finishDrag}
              onPointerCancel={finishDrag}
              onLostPointerCapture={finishDrag}
              onClick={() => {
                if (suppressPillClickRef.current) {
                  suppressPillClickRef.current = false
                  return
                }
                setCollapsed(false)
              }}
            >
              <span className="mini-chat__status-dot" data-status={status} aria-hidden="true" />
              <span className="mini-chat__pill-text">{computedPillText}</span>
              <GripVerticalIcon className="mini-chat__pill-grip" aria-hidden="true" />
            </button>
            <span id={pillStatusId} role="status" className="sr-only">
              {computedPillText}
            </span>
          </>
        )}
      </div>
    </div>
  )
}
