/** Wording and colors for cache results, shared by the list, the detail pane and the timeline. */

import { describeVerdict, type CacheResult } from '@/http/cache'
import { formatTokens } from '@/lib/tokens'

export function percent(ratio: number): string {
  return `${Math.round(ratio * 100)}%`
}

/** Text color for a cache result: red for a miss, amber for a partial hit. */
export function verdictColor(result: CacheResult): string {
  if (result.verdict === 'miss') return 'text-red-700 dark:text-red-300'
  if (result.verdict === 'partial') return 'text-amber-700 dark:text-amber-300'
  if (result.stats.read > 0) return 'text-emerald-700 dark:text-emerald-300'
  return 'text-muted-foreground'
}

export function cacheTitle(result: CacheResult): string {
  const { stats } = result
  if (!stats.reported) return `${formatTokens(stats.prompt)} prompt tokens · the reply reports no cache counters`
  return `${describeVerdict(result)}\nread ${formatTokens(stats.read)} · write ${formatTokens(stats.write)} · uncached ${formatTokens(stats.uncached)} of ${formatTokens(stats.prompt)} prompt tokens`
}
