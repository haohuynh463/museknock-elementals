import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { connect } from './mcp-client.ts'
import { startConfiguredWorker } from './worker.ts'

const secret = 'github-webhook-test-secret'
const repository = { full_name: 'example/project' }

function post(origin: URL, payload: unknown, guid: string = randomUUID()) {
  const body = JSON.stringify(payload)
  return fetch(new URL('/v1/hooks/github', origin), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-GitHub-Event': 'push',
      'X-GitHub-Delivery': guid,
      'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex'),
    },
    body,
  })
}

function signal(seq: number, tokens: Partial<Record<string, string>> = {}) {
  const value = (key: string) => tokens[key] ?? '0'
  return {
    repository,
    ref: 'refs/heads/agent-status',
    before: 'a'.repeat(40),
    after: String(seq).padStart(40, '0'),
    head_commit: {
      timestamp: '2026-12-21T14:05:00Z',
      message:
        `agent-status s${seq} g=${value('g')} p=${value('p')} t=${value('t')} ` +
        `q=${value('q')} c=${value('c')} l=${value('l')}`,
    },
  }
}

function push(ref: string, after: string) {
  return { repository, ref, before: 'a'.repeat(40), after }
}

test('worker role wakes only on its own non-zero token change', async (t) => {
  const worker = await startConfiguredWorker(undefined, {
    GITHUB_WEBHOOK_SECRET: secret,
    ELEMENTALS_ROLE_KEY: 't',
  })
  t.after(() => worker.close())
  // Other role assigned, own token zero: no wake.
  assert.equal((await post(worker.url, signal(1, { g: '111' }))).status, 200)
  // Own bell, other bell, PR branch, main: no wake.
  assert.equal(
    (await post(worker.url, push('refs/heads/agent-events-platform', 'b'.repeat(40)))).status,
    200,
  )
  assert.equal(
    (await post(worker.url, push('refs/heads/agent-events-qa', 'c'.repeat(40)))).status,
    200,
  )
  assert.equal(
    (await post(worker.url, push('refs/heads/feat/issue-1-x', 'd'.repeat(40)))).status,
    200,
  )
  assert.equal((await post(worker.url, push('refs/heads/main', 'e'.repeat(40)))).status, 200)
  assert.equal((await worker.storedEvents()).length, 0)
  // Own token non-zero: wake once; same token repeated signal: deduped.
  assert.equal((await post(worker.url, signal(2, { t: '222' }))).status, 200)
  assert.equal((await post(worker.url, signal(3, { t: '222' }))).status, 200)
  // Token back to zero: no wake. New non-zero token: wake again.
  assert.equal((await post(worker.url, signal(4))).status, 200)
  assert.equal((await post(worker.url, signal(5, { t: '333' }))).status, 200)
  const events = await worker.storedEvents()
  assert.deepEqual(
    events.map((event) => event.key),
    ['elementals-t-222', 'elementals-t-333'],
  )

  // Receipt ledger (MK-1/MK-2/MK-4): suppressed and accepted deliveries are
  // traceable by seq/GUID through the read-only MCP snapshot, and a
  // duplicate GUID neither wakes again nor creates a second receipt.
  const reader = await connect(new URL('/mcp', worker.url), 'MCP_TOKEN-test')
  t.after(() => reader.close())
  const receipts = async (args: Record<string, unknown>) =>
    ((await reader.callTool({ name: 'list_delivery_receipts', arguments: args })).structuredContent as {
      receipts: Array<Record<string, unknown>>
    }).receipts
  const zero = await receipts({ seq: 1 })
  assert.equal(zero.length, 1)
  assert.equal(zero[0].decision, 'suppressed')
  assert.equal(zero[0].reason, 'signal_token_zero')
  assert.equal(zero[0].tokenTo, '0')
  const accepted = await receipts({ seq: 2 })
  assert.equal(accepted.length, 1)
  assert.equal(accepted[0].decision, 'accepted')
  assert.equal(accepted[0].stage, 'queued')
  assert.equal(accepted[0].eventKey, 'elementals-t-222')
  assert.equal(accepted[0].alert, false)
  const guid = String(accepted[0].guid)
  assert.equal((await post(worker.url, signal(2, { t: '222' }), guid)).status, 200)
  const duplicate = await receipts({ guid })
  assert.equal(duplicate.length, 1)
  assert.ok(Number(duplicate[0].duplicateCount) >= 1)
  assert.equal((await worker.storedEvents()).length, 2)
})

test('lead bell dedupes semantically and signal wakes only on l token', async (t) => {
  const worker = await startConfiguredWorker(undefined, {
    GITHUB_WEBHOOK_SECRET: secret,
    ELEMENTALS_ROLE_KEY: 'l',
  })
  t.after(() => worker.close())
  const bell = (after: string, timestamp = '2026-12-21T14:10:00Z') => ({
    repository,
    ref: 'refs/heads/agent-events-platform',
    before: 'a'.repeat(40),
    after,
    head_commit: { message: 'agent-event platform done issue-129', timestamp },
  })
  assert.equal((await post(worker.url, bell('b'.repeat(40)))).status, 200)
  // Echo with a different after SHA, same semantic event and hour: deduped.
  assert.equal((await post(worker.url, bell('c'.repeat(40)))).status, 200)
  // Same event in the next hour bucket wakes again (documented residual).
  assert.equal(
    (await post(worker.url, bell('d'.repeat(40), '2026-12-21T15:01:00Z'))).status,
    200,
  )
  // Unparseable bell message fails open by after SHA.
  assert.equal(
    (await post(worker.url, push('refs/heads/agent-events-qa', 'e'.repeat(40)))).status,
    200,
  )
  // Signal with l=0 does not wake Lead; l non-zero wakes once per token+bucket.
  assert.equal((await post(worker.url, signal(1, { t: '222' }))).status, 200)
  assert.equal((await post(worker.url, signal(2, { l: '129' }))).status, 200)
  assert.equal((await post(worker.url, signal(3, { l: '129' }))).status, 200)
  assert.equal((await post(worker.url, push('refs/heads/main', 'f'.repeat(40)))).status, 200)
  const events = await worker.storedEvents()
  assert.deepEqual(
    events.map((event) => event.key),
    [
      'elementals-lead-bell-platform-done-issue-129-2026-12-21T14',
      'elementals-lead-bell-platform-done-issue-129-2026-12-21T15',
      `elementals-lead-bell-${'e'.repeat(40)}`,
      'elementals-lead-signal-129-2026-12-21T14',
    ],
  )
  // Minimal payload V4: kind/role/event/issue/commit/at/ref/repository,
  // no compare/before bulk and no secret.
  const payload = JSON.parse(events[0].text)
  assert.deepEqual(Object.keys(payload).sort(), [
    'at',
    'commit',
    'event',
    'issue',
    'kind',
    'ref',
    'repository',
    'role',
    'seq',
  ])
  assert.equal(payload.kind, 'bell')
  assert.equal(payload.role, 'l')
  assert.equal(payload.event, 'done')
  assert.equal(payload.issue, 129)
  assert.equal(payload.at, '2026-12-21T14:10:00Z')
})

test('empty or invalid role fails closed with invalid_role receipt, no generic wake', async (t) => {
  for (const role of ['', 'x']) {
    const worker = await startConfiguredWorker(undefined, {
      GITHUB_WEBHOOK_SECRET: secret,
      ELEMENTALS_ROLE_KEY: role,
    })
    t.after(() => worker.close())
    const guid = randomUUID()
    // A signal that would wake role t, plus a generic main push: neither may
    // enqueue while the role var is empty/invalid.
    assert.equal((await post(worker.url, signal(1, { t: '222' }), guid)).status, 200)
    assert.equal((await post(worker.url, push('refs/heads/main', 'e'.repeat(40)))).status, 200)
    assert.equal((await worker.storedEvents()).length, 0)
    const reader = await connect(new URL('/mcp', worker.url), 'MCP_TOKEN-test')
    t.after(() => reader.close())
    const receipts = ((await reader.callTool({
      name: 'list_delivery_receipts',
      arguments: { guid },
    })).structuredContent as { receipts: Array<Record<string, unknown>> }).receipts
    assert.equal(receipts.length, 1)
    assert.equal(receipts[0].decision, 'suppressed')
    assert.equal(receipts[0].reason, 'invalid_role')
    assert.equal(receipts[0].role, role)
  }
})

test('role t push on another ref is suppressed with ref_not_for_role receipt', async (t) => {
  const worker = await startConfiguredWorker(undefined, {
    GITHUB_WEBHOOK_SECRET: secret,
    ELEMENTALS_ROLE_KEY: 't',
  })
  t.after(() => worker.close())
  const guid = randomUUID()
  assert.equal(
    (await post(worker.url, push('refs/heads/agent-events-platform', 'b'.repeat(40)), guid)).status,
    200,
  )
  assert.equal((await worker.storedEvents()).length, 0)
  const reader = await connect(new URL('/mcp', worker.url), 'MCP_TOKEN-test')
  t.after(() => reader.close())
  const receipts = ((await reader.callTool({
    name: 'list_delivery_receipts',
    arguments: { guid },
  })).structuredContent as { receipts: Array<Record<string, unknown>> }).receipts
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0].decision, 'suppressed')
  assert.equal(receipts[0].reason, 'ref_not_for_role')
  assert.equal(receipts[0].role, 't')
})
