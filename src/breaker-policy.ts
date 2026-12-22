// Pure breaker policy helpers (Issue #141 BRK-1), kept free of Workers types
// so node-side tests can import them without the Durable Object storage API.
export type BreakerWarning = 'none' | 'warn_80' | 'warn_90' | 'open'

/** Warning level for a budget: warn at 80% and 90% consumed, open at cap. */
export function breakerWarning(used: number, max: number): BreakerWarning {
  if (max <= 0) return 'open'
  const ratio = used / max
  if (ratio >= 1) return 'open'
  if (ratio >= 0.9) return 'warn_90'
  if (ratio >= 0.8) return 'warn_80'
  return 'none'
}

/** Epoch ms when an opened breaker becomes eligible for auto-rearm. */
export function autoRearmResetAt(
  openedAt: number | null,
  autoRearmAfterMs: number | undefined,
): number | null {
  if (openedAt === null || autoRearmAfterMs === undefined) return null
  return openedAt + autoRearmAfterMs
}

export function isAutoRearmDue(
  openedAt: number | null,
  autoRearmAfterMs: number | undefined,
  now: number,
): boolean {
  const resetAt = autoRearmResetAt(openedAt, autoRearmAfterMs)
  return resetAt !== null && now >= resetAt
}
