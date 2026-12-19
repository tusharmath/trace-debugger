import { cn } from '@/lib/utils'
import type { CacheResult, CacheStats } from '@/http/cache'
import { cacheTitle, percent, verdictColor } from './cacheText'

/** A prompt split into cache read, cache write and uncached tokens. */
export function CacheBar({ stats, className }: { stats: CacheStats; className?: string }) {
  return (
    <span className={cn('flex h-1.5 overflow-hidden bg-muted', className)} aria-hidden>
      <span className="bg-emerald-500" style={{ width: `${(stats.read / stats.prompt) * 100}%` }} />
      <span className="bg-amber-500" style={{ width: `${(stats.write / stats.prompt) * 100}%` }} />
      <span className="bg-rose-500" style={{ width: `${(stats.uncached / stats.prompt) * 100}%` }} />
    </span>
  )
}

/** The cache column of the exchange list: the prompt split and the share read from the cache. */
export function CacheCell({ result }: { result: CacheResult | undefined }) {
  if (!result || !result.stats.reported)
    return <span className="text-right font-mono text-[11px] text-muted-foreground">—</span>
  return (
    <span className="flex items-center justify-end gap-1" title={cacheTitle(result)}>
      <CacheBar stats={result.stats} className="w-5 shrink-0" />
      <span className={cn('w-7 text-right font-mono text-[11px] tabular-nums', verdictColor(result))}>
        {result.verdict === 'miss' ? 'miss' : percent(result.stats.hitRate)}
      </span>
    </span>
  )
}
