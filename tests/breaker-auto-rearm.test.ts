import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Response } from 'miniflare'
import { autoRearmResetAt, breakerWarning, isAutoRearmDue } from '../src/circuit-breaker.ts'
import { connect } from './mcp-client.ts'
import { startConfiguredWorker, waitForAssertion } from './worker.ts'

// BRK-1 fault injection (Elementals Issue #141): warnings before cap,
// receipt generation/reason/remaining/reset_at, and wake recovery after the
// declared cooldown without any manual reset operation.

test('breaker warning thresholds fire at 80% and 90% before cap', () => {
  assert.equal(breakerWarning(0, 100), 'none')
  assert.equal(breakerWarning(79, 100), 'none')
  assert.equal(breakerWarning(80, 100), 'warn_80')
  assert.equal(breakerWarning(89, 100), 'warn_80')
  assert.equal(breakerWarning(90, 100), 'warn_90')
  assert.equal(breakerWarning(99, 100), 'warn_90')
  assert.equal(breakerWarning(100, 100), 'open')
})

test('auto-rearm due calculation is bounded and explicit', () => {
  assert.equal(autoRearmResetAt(1_000, 900_000), 901_000)
  assert.equal(autoRearmResetAt(null, 900_000), null)
  assert.equal(autoRearmResetAt(1_000, undefined), null)
  assert.equal(isAutoRearmDue(1_000, 500, 1_499), false)
  assert.equal(isAutoRearmDue(1_000, 500, 1_500), true)
  assert.equal(isAutoRearmDue(null, 500, 9_999), false)
})

async function post(url: URL, key: string) {
  const response = await fetch(new URL('/v1/hooks/custom', url), {
    method: 'POST',
    headers: { Authorization: 'Bearer HOOK_TOKEN-test', 'Idempotency-Key': key },
    body: key,
  })
  assert.ok(response.ok, await response.clone().text())
  return response.json() as Promise<{ id: string; state: string; duplicate: boolean }>
}

test('breaker auto-rearms after cooldown; receipt shows generation/reason/reset_at', async (t) => {
  let attempts = 0
  const worker = await startConfiguredWorker(
    (request) => {
      const { hostname, pathname } = new URL(request.url)
      if (hostname === 'api.muse.ai') {
        if (pathname === '/device_token/refresh')
          return Response.json({ access_token: 'local-access', refresh_token: 'local-refresh' })
        return Response.json({
          vm_list: [{ vm_id: 'local-vm', vm_auth_token: 'local-token', vm_url: 'https://vm.example' }],
        })
      }
      attempts++
      return new Response(null, { status: 503 })
    },
    {
      CIRCUIT_BREAKER: JSON.stringify({
        maxAttempts: 1,
        maxAttemptsPerSource: 1,
        autoRearmAfterMs: 1_000,
      }),
    },
  )
  t.after(() => worker.close())
  const admin = await connect(new URL('/mcp', worker.url), 'MCP_ADMIN_TOKEN-test')
  try {
    await post(worker.url, 'cap-first')
    await waitForAssertion(() => assert.equal(attempts, 1))
    // At cap, before cooldown: suppressed with a machine-readable reason.
    assert.equal((await post(worker.url, 'cap-blocked')).state, 'suppressed')
    const open = (await admin.callTool({ name: 'get_delivery_breaker' })).structuredContent as {
      generation: number
      remaining: number
      reason: string | null
      warning: string
      resetAt: number | null
      autoRearmAfterMs: number | null
    }
    assert.equal(open.remaining, 0)
    assert.equal(open.reason, 'circuit_open')
    assert.equal(open.warning, 'open')
    assert.equal(open.autoRearmAfterMs, 1_000)
    assert.ok(open.resetAt !== null && open.resetAt > Date.now() - 1_000)
    // After the declared cooldown the next signal rearms by itself: no
    // manual reset, no secret, and the generation moves so receipts differ.
    await new Promise((resolve) => setTimeout(resolve, 1_200))
    assert.equal((await post(worker.url, 'after-cooldown')).state, 'queued')
    const rearmed = (await admin.callTool({ name: 'get_delivery_breaker' }))
      .structuredContent as typeof open
    assert.ok(rearmed.generation > open.generation)
    assert.equal(rearmed.reason, null)
  } finally {
    await admin.close()
  }
})
