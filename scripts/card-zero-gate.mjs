// CARD-1 static gate (Elementals Issue #141): routine worker automation must
// not run Cloudflare execute / public-upload / temporary KV or Worker
// operations, which historically spawned approval-card chains. The single
// approved path is the manually dispatched card-zero-ops workflow, whose
// secrets are set up once. Any other workflow/script containing a forbidden
// operation fails CI before it can run.
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const ALLOWLIST = new Map([
  [
    '.github/workflows/card-zero-ops.yml',
    'approved card-zero path: workflow_dispatch only, one-time scoped secrets',
  ],
  ['scripts/card-zero-gate.mjs', 'this gate; patterns below are data, not calls'],
])

const RULES = [
  ['cloudflare-wrangler-mutate', /\bwrangler\s+(deploy|delete|kv|r2|secret|queues|d1)\b/],
  ['cloudflare-api', /api\.cloudflare\.com/],
  ['cloudflare-token-use', /CLOUDFLARE_API_TOKEN|CF_API_TOKEN/],
  ['temp-kv-or-worker', /\btmp-bundle|kv\s+namespace\s+(create|delete)|workers\/scripts\/[^\s'"]+\s+.*DELETE/i],
  ['public-upload', /transfer\.sh|file\.io|0x0\.st|tmpfiles\.org|catbox\.moe|uguu\.se/],
]

/** Return [{path, rule, line}] violations for one file's text. */
export function scanText(path, text) {
  if (ALLOWLIST.has(path)) return []
  const violations = []
  text.split('\n').forEach((line, index) => {
    for (const [rule, pattern] of RULES) {
      // A dry-run bundle build touches no Cloudflare account and spawns no card.
      if (rule === 'cloudflare-wrangler-mutate' && /wrangler\s+deploy\b[^\n]*--dry-run/.test(line))
        continue
      if (pattern.test(line)) violations.push({ path, rule, line: index + 1 })
    }
  })
  return violations
}

async function listFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const files = []
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...(await listFiles(path)))
    else if (/\.(yml|yaml|mjs|js|ts|py|sh)$/.test(entry.name)) files.push(path)
  }
  return files
}

export async function scanRepo(root = '.') {
  const files = [
    ...(await listFiles(join(root, '.github/workflows'))),
    ...(await listFiles(join(root, 'scripts'))),
  ]
  const violations = []
  for (const file of files) {
    const relative = file.replace(/^\.\//, '')
    violations.push(...scanText(relative, await readFile(file, 'utf8')))
  }
  return { scanned: files.length, violations }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { scanned, violations } = await scanRepo()
  if (violations.length) {
    console.error('CARD-1 gate FAIL: forbidden card-risk operations outside the approved path:')
    for (const v of violations) console.error(`  ${v.path}:${v.line} [${v.rule}]`)
    process.exit(1)
  }
  console.log(`CARD-1 gate PASS: scanned ${scanned} workflow/script files, forbidden_call_count=0`)
}
