/** Filtering the exchange list by text, host, vendor, outcome, conversation and time window; results keep start order. */

import { parseUrl } from './exchange'
import type { AnalysedExchange, Grouping } from './group'
import { exchangeSpan, overlaps, type TimeRange } from './timeline'

export interface ExchangeFilters {
  query: string
  host: string
  vendors: string[]
  outcomes: string[]
  group: string
}

export const EMPTY_FILTERS: ExchangeFilters = { query: '', host: '', vendors: [], outcomes: [], group: '' }

/** Exchanges that pass the filters, in start order. */
export function filterExchanges(grouping: Grouping, filters: ExchangeFilters): AnalysedExchange[] {
  const q = filters.query.toLowerCase()
  return grouping.ordered.filter(({ exchange, call }) => {
    const { host } = parseUrl(exchange.url)
    if (filters.host && host !== filters.host) return false
    if (filters.vendors.length > 0 && !filters.vendors.includes(call?.vendor ?? 'other')) return false
    if (filters.outcomes.length > 0 && !filters.outcomes.includes(exchange.outcome)) return false
    if (filters.group) {
      const g = grouping.groupOf.get(exchange.index)
      if (filters.group === 'ungrouped' ? g !== undefined : g !== filters.group) return false
    }
    if (
      q &&
      !`${exchange.method} ${exchange.url} ${call?.model ?? ''} ${exchange.error ?? ''}`.toLowerCase().includes(q)
    )
      return false
    return true
  })
}

/** The exchanges that overlap the timeline's window; all of them when there is no window. */
export function filterByRange(items: AnalysedExchange[], range: TimeRange | null): AnalysedExchange[] {
  if (!range) return items
  return items.filter(({ exchange }) => {
    // An exchange without a readable start time is not on the timeline, so no window holds it.
    const span = exchangeSpan(exchange)
    return span !== null && overlaps(span, range)
  })
}
