import { Moon, Sun } from 'lucide-react'

import { Button } from './ui/Button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './ui/DropdownMenu'
import { useTheme } from './theme-provider'

const THEME_LABELS = {
  light: 'claro',
  dark: 'oscuro',
  system: 'sistema',
} as const

export function ModeToggle({ className }: { className?: string }) {
  const { setTheme, theme } = useTheme()

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          size="icon"
          className={className}
          aria-label={`Cambiar tema de interfaz (actual: ${THEME_LABELS[theme]})`}
        >
          <Sun
            aria-hidden="true"
            className="h-[1.2rem] w-[1.2rem] scale-100 rotate-0 transition-transform dark:scale-0 dark:-rotate-90 text-[var(--planning-text)]"
          />
          <Moon
            aria-hidden="true"
            className="absolute h-[1.2rem] w-[1.2rem] scale-0 rotate-90 transition-transform dark:scale-100 dark:rotate-0 text-[var(--planning-text)]"
          />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="top">
        <DropdownMenuItem onClick={() => setTheme('light')}>
          Claro (Light)
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => setTheme('dark')}>
          Oscuro (Dark)
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => setTheme('system')}>
          Sistema (System)
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
