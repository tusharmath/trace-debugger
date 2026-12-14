import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import type { Outcome } from '@/http/format'
import type { Vendor } from '@/http/vendors'

const OUTCOME_STYLES: Record<Outcome, string> = {
  complete: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300',
  dropped: 'bg-amber-50 text-amber-700 dark:bg-amber-950 dark:text-amber-300',
  timeout: 'bg-orange-50 text-orange-700 dark:bg-orange-950 dark:text-orange-300',
  aborted: 'bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300',
  error: 'bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-300',
}

const VENDOR_STYLES: Record<Vendor | 'other', { mark: string; className: string }> = {
  anthropic: { mark: 'ANT', className: 'text-orange-700 dark:text-orange-300' },
  'openai-responses': { mark: 'RSP', className: 'text-emerald-700 dark:text-emerald-300' },
  'openai-chat': { mark: 'OAI', className: 'text-teal-700 dark:text-teal-300' },
  gemini: { mark: 'GEM', className: 'text-sky-700 dark:text-sky-300' },
  other: { mark: '—', className: 'text-muted-foreground' },
}

const BASE = 'rounded-none px-1 py-0 font-mono text-[10px] font-normal'

export function OutcomeBadge({ outcome }: { outcome: Outcome }) {
  return (
    <Badge variant="secondary" className={cn(BASE, OUTCOME_STYLES[outcome])}>
      {outcome}
    </Badge>
  )
}

export function StatusBadge({ status }: { status: number | undefined }) {
  const style =
    status === undefined
      ? 'text-muted-foreground'
      : status >= 500
        ? 'text-red-700 dark:text-red-300'
        : status >= 400
          ? 'text-amber-700 dark:text-amber-300'
          : status >= 300
            ? 'text-sky-700 dark:text-sky-300'
            : 'text-emerald-700 dark:text-emerald-300'
  return <span className={cn('font-mono text-[11px] tabular-nums', style)}>{status ?? '—'}</span>
}

export function VendorMark({ vendor }: { vendor: Vendor | null }) {
  const style = VENDOR_STYLES[vendor ?? 'other']
  return <span className={cn('w-7 shrink-0 font-mono text-[10px] font-semibold', style.className)}>{style.mark}</span>
}
