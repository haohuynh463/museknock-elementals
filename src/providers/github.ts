import { Buffer } from 'node:buffer'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { identifier } from '../identifiers.ts'
import { parseJson, verifyHmac, type ProviderDelivery } from '../provider.ts'
import type { WorkerEnv } from '../webhook.ts'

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
// and every agent-status signal change. Unset keeps upstream behavior.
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

type FilterMeta = {
  kind: string
  role: RoleKey
  event: string
  issue: number | null
  seq: number | null
  commit: string
  at: string | null
}

function elementalsFilter(
  role: RoleKey,
  payload: unknown,
): { key: string; meta: FilterMeta } | null {
  const push = pushPayload.safeParse(payload)
  if (!push.success) return null
  const { ref, after } = push.data
  if (ref === 'refs/heads/agent-status') {
    const message =
      push.data.head_commit?.message ??
      push.data.commits?.[push.data.commits.length - 1]?.message ??
      ''
    const match = signalPattern.exec(message)
    if (!match) return null
    const tokens = Object.fromEntries(
      roleKeys.map((key, index) => [key, match[index + 2]]),
    ) as Record<RoleKey, string>
    if (role === 'l') {
      const token = tokens.l
      if (!token || token === '0') return null
      const bucket = hourBucket(push.data.head_commit?.timestamp)
      return {
        key: bucket
          ? `elementals-lead-signal-${token}-${bucket}`
          : `elementals-lead-signal-${token}-${after}`,
        meta: {
          kind: 'signal',
          role,
          event: 'agent-status',
          issue: Number(token) || null,
          seq: Number(match[1]) || null,
          commit: after,
          at: push.data.head_commit?.timestamp ?? null,
        },
      }
    }
    const token = tokens[role]
    if (!token || token === '0') return null
    return {
      key: `elementals-${role}-${token}`,
      meta: {
        kind: 'signal',
        role,
        event: 'agent-status',
        issue: Number(token) || null,
        seq: Number(match[1]) || null,
        commit: after,
        at: push.data.head_commit?.timestamp ?? null,
      },
    }
  }
  if (role === 'l' && ref.startsWith('refs/heads/agent-events-')) {
    const message = push.data.head_commit?.message ?? ''
    const bell = /^agent-event\s+(\S+)\s+(\S+)\s+issue-(\d+)/.exec(message)
    const bucket = hourBucket(push.data.head_commit?.timestamp)
    if (bell && bucket) {
      return {
        key: `elementals-lead-bell-${bell[1]}-${bell[2]}-issue-${bell[3]}-${bucket}`,
        meta: {
          kind: 'bell',
          role,
          event: bell[2],
          issue: Number(bell[3]),
          seq: null,
          commit: after,
          at: push.data.head_commit?.timestamp ?? null,
        },
      }
    }
    return {
      key: `elementals-lead-bell-${after}`,
      meta: {
        kind: 'bell',
        role,
        event: bell?.[2] ?? 'unknown',
        issue: bell ? Number(bell[3]) : null,
        seq: null,
        commit: after,
        at: push.data.head_commit?.timestamp ?? null,
      },
    }
  }
  return null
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
    return { response }
  }
  const schema = summaries.get(type)
  if (!schema) return { response }
  const summary = schema.safeParse(payload)
  if (!summary.success) throw new HTTPException(400, { message: 'Invalid GitHub event payload' })
  const role = env.ELEMENTALS_ROLE_KEY
  if (role) {
    if (!(roleKeys as readonly string[]).includes(role) || type !== 'push') {
      return { response }
    }
    const filtered = elementalsFilter(role as RoleKey, payload)
    if (!filtered) return { response }
    return {
      events: [
        {
          key: filtered.key,
          type,
          text: JSON.stringify({
            ...filtered.meta,
            ref: (summary.data as { ref?: string }).ref,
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
