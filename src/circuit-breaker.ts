import { z } from 'zod'

const settings = z
  .strictObject({
    enabled: z.boolean().default(true),
    maxAttempts: z.int().positive().default(100),
    maxAttemptsPerSource: z.int().positive().optional(),
    suppressReturns: z.boolean().default(true),
    // Cooldown after the breaker opens (globally or per source) before it
    // rearms itself. Absent = manual recovery rearm only (legacy behaviour).
    autoRearmAfterMs: z.int().positive().optional(),
  })
  .refine((v) => v.maxAttemptsPerSource === undefined || v.maxAttemptsPerSource <= v.maxAttempts)
type Settings = z.output<typeof settings>

function sourceLimit(config: Settings) {
  return config.maxAttemptsPerSource ?? Math.max(1, Math.floor(config.maxAttempts / 2))
}

type Budget = {
  generation: number
  maxAttempts: number
  maxAttemptsPerSource: number
  remaining: number
  openedAt: number | null
  suppressed: number
}
export type BreakerStatus =
  | { state: 'disabled' | 'invalid' }
  | (Budget & {
      state: 'open' | 'closed'
      suppressReturns: boolean
      sourceAttempts: Record<string, number>
      // Receipt fields (Issue #141 BRK-1): why deliveries are suppressed,
      // how close the budget is to cap, and when it rearms itself.
      reason: 'circuit_open' | 'source_open' | null
      warning: BreakerWarning
      usedPercent: number
      autoRearmAfterMs: number | null
      resetAt: number | null
      exhaustedSources: string[]
      sourceResetAt: Record<string, number | null>
    })
export type SuppressionReason = 'circuit_open' | 'source_open' | 'loop_return'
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

export function createCircuitBreaker(storage: DurableObjectStorage, raw?: string) {
  if (raw === undefined) return undefined
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return new CircuitBreaker(storage.sql, null)
  }
  const parsed = settings.safeParse(value)
  if (!parsed.success) return new CircuitBreaker(storage.sql, null)
  return parsed.data.enabled ? new CircuitBreaker(storage.sql, parsed.data) : undefined
}

export class CircuitBreaker {
  constructor(
    private readonly sql: SqlStorage,
    private readonly config: Settings | null,
  ) {}

  get invalid() {
    return this.config === null
  }

  initialize() {
    if (!this.config) return
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS delivery_breaker (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        generation INTEGER NOT NULL, maxAttempts INTEGER NOT NULL, remaining INTEGER NOT NULL,
        openedAt INTEGER, suppressed INTEGER NOT NULL, lastAttempt TEXT, maxAttemptsPerSource INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS delivery_breaker_sources (
        source TEXT PRIMARY KEY, attempts INTEGER NOT NULL, exhaustedAt INTEGER
      );
      CREATE VIEW IF NOT EXISTS exhausted_breaker_sources AS
      SELECT source FROM delivery_breaker_sources, delivery_breaker WHERE attempts >= maxAttemptsPerSource
    `)
    this.sql.exec(
      `INSERT INTO delivery_breaker (singleton, generation, maxAttempts, remaining, suppressed, maxAttemptsPerSource)
       VALUES (1, 1, ?, ?, 0, ?) ON CONFLICT DO NOTHING`,
      this.config.maxAttempts,
      this.config.maxAttempts,
      sourceLimit(this.config),
    )
    // Migration for deployments created before exhaustedAt existed.
    const sourceColumns = this.sql
      .exec<{ name: string }>('PRAGMA table_info(delivery_breaker_sources)')
      .toArray()
    if (!sourceColumns.some((column) => column.name === 'exhaustedAt'))
      this.sql.exec('ALTER TABLE delivery_breaker_sources ADD COLUMN exhaustedAt INTEGER')
    // Legacy rows opened before openedAt/exhaustedAt were recorded reliably
    // (openedAt was overwritten with NULL on consume) get their cooldown
    // clock started at first initialize after upgrade, so resetAt is known
    // and bounded instead of waiting for a manual reset forever.
    const now = Date.now()
    this.sql.exec(
      'UPDATE delivery_breaker SET openedAt = ? WHERE remaining = 0 AND openedAt IS NULL',
      now,
    )
    this.sql.exec(
      `UPDATE delivery_breaker_sources SET exhaustedAt = ?
       WHERE exhaustedAt IS NULL
         AND attempts >= (SELECT maxAttemptsPerSource FROM delivery_breaker)`,
      now,
    )
    // A delivery may have started before this middleware was mounted.
    const active = this.sql
      .exec<{ attempt: string; source: string }>(
        `
      SELECT attempt, source FROM events, delivery_breaker
      WHERE state = 'sending' AND attempt IS NOT lastAttempt AND remaining > 0 LIMIT 1
    `,
      )
      .toArray()[0]
    if (active) this.consume(active.source, active.attempt, Date.now())
    this.tryAutoRearm(Date.now())
    const reason = this.blocked()
    this.suppressQueued(reason ?? 'source_open')
  }

  status(now: number = Date.now()): BreakerStatus {
    if (!this.config) return { state: 'invalid' }
    this.tryAutoRearm(now)
    const budget = this.sql
      .exec<Budget>(
        'SELECT generation, maxAttempts, maxAttemptsPerSource, remaining, openedAt, suppressed FROM delivery_breaker',
      )
      .one()
    const usage = this.sql
      .exec<{ source: string; attempts: number; exhaustedAt: number | null }>(
        'SELECT source, attempts, exhaustedAt FROM delivery_breaker_sources',
      )
      .toArray()
    const exhausted = usage.filter(({ attempts }) => attempts >= budget.maxAttemptsPerSource)
    const usedPercent =
      budget.maxAttempts > 0
        ? Math.round(((budget.maxAttempts - budget.remaining) / budget.maxAttempts) * 100)
        : 100
    const warnings: BreakerWarning[] = [
      breakerWarning(budget.maxAttempts - budget.remaining, budget.maxAttempts),
      ...usage.map(({ attempts }) => breakerWarning(attempts, budget.maxAttemptsPerSource)),
    ]
    const warning = (['open', 'warn_90', 'warn_80', 'none'] as const).find((level) =>
      warnings.includes(level),
    )!
    const sourceResetAt = Object.fromEntries(
      exhausted.map(({ source, exhaustedAt }) => [
        source,
        autoRearmResetAt(exhaustedAt, this.config!.autoRearmAfterMs),
      ]),
    )
    const resetCandidates = [
      budget.remaining === 0
        ? autoRearmResetAt(budget.openedAt, this.config.autoRearmAfterMs)
        : null,
      ...Object.values(sourceResetAt),
    ].filter((value): value is number => value !== null)
    return {
      ...budget,
      sourceAttempts: Object.fromEntries(usage.map(({ source, attempts }) => [source, attempts])),
      state: budget.remaining > 0 ? 'closed' : 'open',
      suppressReturns: this.config.suppressReturns,
      reason: budget.remaining === 0 ? 'circuit_open' : exhausted.length ? 'source_open' : null,
      warning,
      usedPercent,
      autoRearmAfterMs: this.config.autoRearmAfterMs ?? null,
      resetAt: resetCandidates.length ? Math.min(...resetCandidates) : null,
      exhaustedSources: exhausted.map(({ source }) => source),
      sourceResetAt,
    }
  }

  private blocked(source?: string): SuppressionReason | undefined {
    const { remaining, exhausted } = this.sql
      .exec<{ remaining: number; exhausted: number }>(
        `SELECT remaining, EXISTS (SELECT 1 FROM exhausted_breaker_sources WHERE source = ?) AS exhausted
         FROM delivery_breaker`,
        source ?? null,
      )
      .one()
    if (!remaining) return 'circuit_open'
    if (exhausted) return 'source_open'
  }

  screenQueued(id: string, source: string, parentId?: string, now: number = Date.now()) {
    if (!this.config) return
    this.tryAutoRearm(now)
    let reason = this.blocked(source)
    if (!reason && this.config.suppressReturns && parentId) {
      const parent = this.sql
        .exec(
          "SELECT 1 FROM events WHERE id = ? AND state IN ('sending', 'sent', 'unknown')",
          parentId,
        )
        .toArray()[0]
      if (parent) reason = 'loop_return'
    }
    if (reason) this.suppressQueued(reason, id)
  }

  authorize<T>(source: string, attempt: string, now: number, next: () => T): T | null {
    if (!this.config) return null
    this.tryAutoRearm(now)
    const reason = this.blocked(source)
    if (reason) {
      this.suppressQueued(reason)
      return null
    }
    this.consume(source, attempt, now)
    const claim = next()
    const after = this.blocked(source)
    if (after) this.suppressQueued(after)
    return claim
  }

  private consume(source: string, attempt: string, now: number) {
    this.sql.exec(
      `INSERT INTO delivery_breaker_sources (source, attempts) VALUES (?, 1)
       ON CONFLICT(source) DO UPDATE SET attempts = attempts + 1`,
      source,
    )
    this.sql.exec(
      `UPDATE delivery_breaker_sources SET exhaustedAt = COALESCE(exhaustedAt, ?)
       WHERE source = ? AND attempts >= ?`,
      now,
      source,
      sourceLimit(this.config!),
    )
    this.sql.exec(
      `UPDATE delivery_breaker SET remaining = remaining - 1, lastAttempt = ?,
         openedAt = CASE WHEN remaining = 1 THEN ? ELSE openedAt END`,
      attempt,
      now,
    )
  }

  private suppressQueued(reason: SuppressionReason, id?: string) {
    const update =
      "UPDATE events SET state = 'suppressed', reason = ?, text = '' WHERE state = 'queued'"
    if (id !== undefined) this.sql.exec(update + ' AND id = ?', reason, id)
    else if (reason === 'source_open') {
      this.sql.exec(update + ' AND source IN (SELECT source FROM exhausted_breaker_sources)', reason)
    } else this.sql.exec(update, reason)
    this.sql.exec('UPDATE delivery_breaker SET suppressed = suppressed + changes()')
  }

  /**
   * Self-recovery (Issue #141 BRK-1/BRK-2): once the cooldown since the
   * breaker opened has elapsed, rearm without any manual/secret operation.
   * Global open resets the whole budget; a source-only cap clears just the
   * exhausted sources whose cooldown elapsed. Generation increments either
   * way so receipts can tell generations apart. Returns true if it rearmed.
   */
  tryAutoRearm(now: number): boolean {
    if (!this.config?.autoRearmAfterMs) return false
    const budget = this.sql
      .exec<{ remaining: number; openedAt: number | null }>(
        'SELECT remaining, openedAt FROM delivery_breaker',
      )
      .one()
    if (budget.remaining === 0) {
      if (!isAutoRearmDue(budget.openedAt, this.config.autoRearmAfterMs, now)) return false
      const sending = this.sql
        .exec("SELECT 1 FROM events WHERE state = 'sending' LIMIT 1")
        .toArray()[0]
      if (sending) return false
      this.sql.exec(
        `UPDATE delivery_breaker SET generation = generation + 1, remaining = ?, maxAttempts = ?,
           openedAt = NULL, suppressed = 0, maxAttemptsPerSource = ?`,
        this.config.maxAttempts,
        this.config.maxAttempts,
        sourceLimit(this.config),
      )
      this.sql.exec('DELETE FROM delivery_breaker_sources')
      return true
    }
    const due = this.sql
      .exec<{ source: string }>(
        `SELECT source FROM delivery_breaker_sources
         WHERE attempts >= (SELECT maxAttemptsPerSource FROM delivery_breaker)
           AND exhaustedAt IS NOT NULL AND exhaustedAt + ? <= ?`,
        this.config.autoRearmAfterMs,
        now,
      )
      .toArray()
    if (!due.length) return false
    for (const { source } of due)
      this.sql.exec('DELETE FROM delivery_breaker_sources WHERE source = ?', source)
    this.sql.exec('UPDATE delivery_breaker SET generation = generation + 1')
    return true
  }

  rearm(expectedGeneration: number): boolean {
    if (!this.config) return false
    const reset = this.sql.exec(
      `UPDATE delivery_breaker SET generation = generation + 1, remaining = ?, maxAttempts = ?,
         openedAt = NULL, suppressed = 0, maxAttemptsPerSource = ?
       WHERE generation = ? AND (remaining = 0 OR EXISTS (SELECT 1 FROM exhausted_breaker_sources))
         AND NOT EXISTS (SELECT 1 FROM events WHERE state = 'sending')
       RETURNING generation`,
      this.config.maxAttempts,
      this.config.maxAttempts,
      sourceLimit(this.config),
      expectedGeneration,
    ).toArray().length === 1
    if (reset) this.sql.exec('DELETE FROM delivery_breaker_sources')
    return reset
  }
}
