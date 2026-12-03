// shadcn/ui Dialog (registry "dialog", default style), adapted: --planning-* tokens through
// @theme inline semantic colors, portal inside .planning-root, no lucide/animate dependencies.
import * as DialogPrimitive from '@radix-ui/react-dialog'
import type { ComponentProps, HTMLAttributes } from 'react'
import { cn } from '../../lib/utils'
import { usePlanningPortalContainer } from './planningPortal'
import { CloseIcon } from './CloseIcon'
import { useReturnFocus } from './returnFocus'

const Dialog = DialogPrimitive.Root

function DialogContent({ className, children, showCloseButton = true, onOpenAutoFocus, onCloseAutoFocus, ...props }: ComponentProps<typeof DialogPrimitive.Content> & { showCloseButton?: boolean }) {
  const container = usePlanningPortalContainer()
  const returnFocus = useReturnFocus(onOpenAutoFocus, onCloseAutoFocus)
  return (
    <DialogPrimitive.Portal container={container}>
      <DialogPrimitive.Overlay className="fixed inset-0 z-[999] bg-overlay" />
      <DialogPrimitive.Content
        aria-modal="true"
        className={cn('fixed left-1/2 top-1/2 z-[1000] grid w-[calc(100vw-2rem)] max-w-lg max-h-[calc(100dvh-2rem)] -translate-x-1/2 -translate-y-1/2 gap-4 overflow-y-auto box-border border border-border bg-background p-6 text-foreground shadow-planning rounded-planning-floating', className)}
        {...props}
        {...returnFocus}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close className="absolute right-4 top-4 inline-flex cursor-pointer items-center justify-center rounded-planning-control border-0 bg-transparent p-1 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
            <CloseIcon />
            <span className="sr-only">Cerrar</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  )
}

function DialogHeader({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('flex flex-col gap-1.5 pr-8 text-left', className)} {...props} />
}

function DialogTitle({ className, ...props }: ComponentProps<typeof DialogPrimitive.Title>) {
  return <DialogPrimitive.Title className={cn('m-0 text-lg font-semibold leading-tight', className)} {...props} />
}

function DialogDescription({ className, ...props }: ComponentProps<typeof DialogPrimitive.Description>) {
  return <DialogPrimitive.Description className={cn('m-0 text-sm text-muted-foreground', className)} {...props} />
}

export { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription }
