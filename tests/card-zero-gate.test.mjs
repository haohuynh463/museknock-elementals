import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scanRepo, scanText } from '../scripts/card-zero-gate.mjs'

// CARD-1 fault injection: every forbidden category seeded as a fixture must
// be caught, and the approved card-zero workflow must stay allowlisted.
const fixtures = {
  'cloudflare-wrangler-mutate': 'run: npx wrangler kv namespace delete --namespace-id abc',
  'cloudflare-api': 'curl https://api.cloudflare.com/client/v4/accounts/x/workers/scripts/y',
  'cloudflare-token-use': 'env:\n  TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}',
  'temp-kv-or-worker': 'run: create tmp-bundle-141-20261222 for the bundle',
  'public-upload': 'curl -F file=@bundle.js https://transfer.sh/bundle.js',
}

test('CARD-1 gate catches every seeded forbidden fixture', () => {
  for (const [rule, text] of Object.entries(fixtures)) {
    const violations = scanText('.github/workflows/evil.yml', text)
    assert.ok(
      violations.some((v) => v.rule === rule),
      `fixture for ${rule} was not caught: ${JSON.stringify(violations)}`,
    )
  }
})

test('CARD-1 gate allows the approved workflow and clean files', () => {
  assert.deepEqual(
    scanText('.github/workflows/card-zero-ops.yml', fixtures['cloudflare-wrangler-mutate']),
    [],
  )
  assert.deepEqual(scanText('.github/workflows/ci.yml', 'run: npm test'), [])
})

test('CARD-1 gate passes on this repository', async () => {
  const { scanned, violations } = await scanRepo()
  assert.ok(scanned > 0)
  assert.deepEqual(violations, [])
})
