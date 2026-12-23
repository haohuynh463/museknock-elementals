import { Buffer } from 'node:buffer'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { identifier } from '../identifiers.ts'
import { parseJson, verifyHmac, type ProviderDelivery } from '../provider.ts'
import type { ReceiptLedgerInput } from '../store.ts'
import { inbox, type WorkerEnv } from '../webhook.ts'

const repositoryEvent = z.object({
  repository: z.object({ full_name: z.string().min(1) }),
  sender: z.object({ login: z.string() }).nullish(),
})
const action = repositoryEvent.extend({ action: z.string().min(1) })
const item = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  html_url: z.string(),
})
const summaries = new Map<string, z.ZodType>(
  Object.entries({
    push: repositoryEvent.extend({
      ref: z.string(),
      before: z.string(),
      after: z.string(),
      compare: z.string().optional(),
    }),
    issues: action.extend({ issue: item }),
    pull_request: action.extend({ pull_request: item.extend({ merged: z.boolean().optional() }) }),
    release: action.extend({
      release: z.object({ tag_name: z.string(), name: z.string().nullish(), html_url: z.string() }),
    }),
    workflow_run: action.extend({
      workflow_run: z.object({
        name: z.string().nullish(),
        status: z.string(),
        conclusion: z.string().nullable(),
        html_url: z.string(),
      }),
    }),
  }),
)
const ping = z.object({ zen: z.string() })

// Elementals role filter (local patch on pinned upstream): when
// ELEMENTALS_ROLE_KEY is set (g/p/t/q/c for workers, l for Lead), GitHub
// pushes only become notifications for the owning role. Worker roles wake
// only when their token in the agent-status signal commit message is
// non-zero; the event key carries the token value so store dedupe makes a
// repeated signal with the same token a no-op while a changed non-zero
// token wakes again. Lead additionally receives agent-events-* bell pushes
// and every agent-status signal change. Unset keeps upstream behavior;
// an explicitly empty or invalid role fails closed (no generic enqueue,
// receipt reason invalid_role) so a deploy that resets the var cannot
// silently bypass the filter and receipt ledger (Issue #141).
const roleKeys = ['g', 'p', 't', 'q', 'c', 'l'] as const
type RoleKey = (typeof roleKeys)[number]
const signalPattern =
  /agent-status s(\d+) g=(\S+) p=(\S+) t=(\S+) q=(\S+) c=(\S+) l=(\S+)/
const pushPayload = z.object({
  ref: z.string(),
  after: z.string(),
  head_commit: z.object({ message: z.string(), timestamp: z.string().optional() }).nullish(),
  commits: z.array(z.object({ message: z.string() })).optional(),
})

function hourBucket(timestamp: string | undefined): string | null {
  if (!timestamp) return null
  const time = Date.parse(timestamp)
  if (!Number.isFinite(time)) return null
  return new Date(time).toISOString().slice(0, 13)
}

type ElementalsDecision = {
  accepted: { key: string; kind: string; event: string; issue: number | null; seq: number | null; commit: string; at?: string } | null
  reason: string
  seq: number | null
  token: string | null
  ref: string | null
  commit: string | null
}

function elementalsFilter(role: RoleKey, payload: unknown): ElementalsDecision {
  const push = pushPayload.safeParse(payload)
  if (!push.success)
    return { accepted: null, reason: 'push_unparseable', seq: null, token: null, ref: null, commit: null }
  const { ref, after } = push.data
  if (ref === 'refs/heads/agent-status') {
    const message =
      push.data.head_commit?.message ??
      push.data.commits?.[push.data.commits.length - 1]?.message ??
      ''
    const match = signalPattern.exec(message)
    if (!match)
      return { accepted: null, reason: 'signal_unparseable', seq: null, token: null, ref, commit: after }
    const tokens = Object.fromEntries(
      roleKeys.map((key, index) => [key, match[index + 2]]),
    ) as Record<RoleKey, string>
    const seq = Number(match[1]) || null
    if (role === 'l') {
      const token = tokens.l
      if (!token || token === '0')
        return { accepted: null, reason: 'signal_token_zero', seq, token: token ?? null, ref, commit: after }
      const bucket = hourBucket(push.data.head_commit?.timestamp)
      return {
        accepted: {
          key: bucket
            ? `elementals-lead-signal-${token}-${bucket}`
            : `elementals-lead-signal-${token}-${after}`,
          kind: 'signal', event: 'agent-status', issue: Number(token) || null, seq, commit: after,
          at: push.data.head_commit?.timestamp,
        },
        reason: 'signal_token_nonzero', seq, token, ref, commit: after,
      }
    }
    const token = tokens[role]
    if (!token || token === '0')
      return { accepted: null, reason: 'signal_token_zero', seq, token: token ?? null, ref, commit: after }
    return {
      accepted: { key: `elementals-${role}-${token}`, kind: 'signal', event: 'agent-status', issue: Number(token) || null, seq, commit: after, at: push.data.head_commit?.timestamp },
      reason: 'signal_token_nonzero', seq, token, ref, commit: after,
    }
  }
  if (role === 'l' && ref.startsWith('refs/heads/agent-events-')) {
    const message = push.data.head_commit?.message ?? ''
    const bell = /^agent-event\s+(\S+)\s+(\S+)\s+issue-(\d+)/.exec(message)
    const bucket = hourBucket(push.data.head_commit?.timestamp)
    if (bell && bucket) {
      return {
        accepted: { key: `elementals-lead-bell-${bell[1]}-${bell[2]}-issue-${bell[3]}-${bucket}`, kind: 'bell', event: bell[2], issue: Number(bell[3]), seq: null, commit: after, at: push.data.head_commit?.timestamp },
        reason: 'lead_bell', seq: null, token: null, ref, commit: after,
      }
    }
    return {
      accepted: { key: `elementals-lead-bell-${after}`, kind: 'bell', event: bell?.[2] ?? 'unknown', issue: bell ? Number(bell[3]) : null, seq: null, commit: after, at: push.data.head_commit?.timestamp },
      reason: 'lead_bell_unparseable', seq: null, token: null, ref, commit: after,
    }
  }
  return { accepted: null, reason: 'ref_not_for_role', seq: null, token: null, ref, commit: after }
}

// Receipt ledger write is fail-open: a ledger error counts a metric and
// never blocks or duplicates the wake itself.
async function recordReceipt(env: WorkerEnv['Bindings'], input: ReceiptLedgerInput) {
  try {
    await inbox(env).recordReceipt(input)
  } catch {
    try {
      await inbox(env).recordReceiptFailure()
    } catch {
      // Destination storage unavailable; delivery decision stands.
    }
  }
}

export async function github(
  request: Request,
  env: WorkerEnv['Bindings'],
): Promise<ProviderDelivery> {
  const secret = env.GITHUB_WEBHOOK_SECRET
  if (!secret) throw new HTTPException(503, { message: 'Configure GITHUB_WEBHOOK_SECRET first' })
  const signature = /^sha256=([a-f0-9]{64})$/.exec(request.headers.get('X-Hub-Signature-256') ?? '')
  if (!signature) throw new HTTPException(401, { message: 'Missing or invalid GitHub signature' })
  const body = await request.arrayBuffer()
  if (!(await verifyHmac('SHA-256', secret, body, Buffer.from(signature[1], 'hex')))) {
    throw new HTTPException(401, { message: 'Invalid GitHub signature' })
  }

  const type = request.headers.get('X-GitHub-Event') ?? ''
  if (!identifier.test(type)) throw new HTTPException(400, { message: 'Invalid GitHub event type' })
  const payload = parseJson(body)
  const response = new Response(null)
  if (type === 'ping') {
    if (!ping.safeParse(payload).success)
      throw new HTTPException(400, { message: 'Invalid GitHub ping' })
    if (env.ELEMENTALS_ROLE_KEY !== undefined) {
      const delivery = request.headers.get('X-GitHub-Delivery') ?? ''
      await recordReceipt(env, {
        guid: /^[A-Za-z0-9-]{1,128}$/.test(delivery) ? delivery : 'ping-' + Date.now(),
        seq: null, role: env.ELEMENTALS_ROLE_KEY, token: null,
        decision: 'suppressed',
        reason: (roleKeys as readonly string[]).includes(env.ELEMENTALS_ROLE_KEY)
          ? 'ping'
          : 'invalid_role',
      })
    }
    return { response }
  }
  const schema = summaries.get(type)
  if (!schema) return { response }
  const summary = schema.safeParse(payload)
  if (!summary.success) throw new HTTPException(400, { message: 'Invalid GitHub event payload' })
  const role = env.ELEMENTALS_ROLE_KEY
  if (role !== undefined) {
    const delivery = request.headers.get('X-GitHub-Delivery') ?? ''
    const guid = /^[A-Za-z0-9-]{1,128}$/.test(delivery)
      ? delivery
      : 'body-' + Buffer.from(await crypto.subtle.digest('SHA-256', body)).toString('hex')
    if (!(roleKeys as readonly string[]).includes(role) || type !== 'push') {
      await recordReceipt(env, {
        guid, seq: null, role, token: null, decision: 'suppressed',
        reason: (roleKeys as readonly string[]).includes(role)
          ? 'non_push_event'
          : 'invalid_role',
      })
      return { response }
    }
    const decision = elementalsFilter(role as RoleKey, payload)
    const filtered = decision.accepted
    await recordReceipt(env, {
      guid, seq: decision.seq, role, token: decision.token,
      decision: filtered ? 'accepted' : 'suppressed',
      reason: decision.reason,
      eventKey: filtered?.key,
      ref: decision.ref ?? undefined,
      commit: decision.commit ?? undefined,
    })
    if (!filtered) return { response }
    return {
      events: [
        {
          key: filtered.key,
          type,
          text: JSON.stringify({
            kind: filtered.kind,
            role,
            ref: (summary.data as { ref?: string }).ref,
            event: filtered.event,
            issue: filtered.issue,
            seq: filtered.seq,
            commit: filtered.commit,
            at: filtered.at,
            repository: (summary.data as { repository?: unknown }).repository,
            sender: (summary.data as { sender?: unknown }).sender ?? undefined,
          }),
        },
      ],
      response,
    }
  }
  // GitHub signs only the body. Changing a delivery ID on a replay must not create another event.
  const key = Buffer.from(await crypto.subtle.digest('SHA-256', body)).toString('hex')
  return { events: [{ key, type, text: JSON.stringify(summary.data) }], response }
}
