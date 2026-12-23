import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

// Role-key guard (Issue #141): a card-zero deploy of an elementals-* worker
// without an explicit valid role_key reset ELEMENTALS_ROLE_KEY to empty and
// silently disabled the role filter + receipt ledger. The workflow must
// fail closed, and wrangler.jsonc must not carry an empty role var.
test('card-zero deploy fails closed on empty/invalid role_key for elementals workers', async () => {
  const workflow = await readFile('.github/workflows/card-zero-ops.yml', 'utf8')
  assert.match(workflow, /elementals-\*/)
  assert.match(workflow, /g\|p\|t\|q\|c\|l/)
  assert.match(workflow, /requires role_key one of g\/p\/t\/q\/c\/l/)
})

test('wrangler.jsonc carries no empty ELEMENTALS_ROLE_KEY var', async () => {
  const wrangler = await readFile('wrangler.jsonc', 'utf8')
  assert.doesNotMatch(wrangler, /"ELEMENTALS_ROLE_KEY"\s*:\s*""/)
})
