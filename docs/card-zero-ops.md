# Card-zero operations + breaker auto-rearm (Elementals Issue #141)

Routine worker automation must never spawn approval-card chains. Deploy,
cleanup, verify and snapshot therefore run only through the manually
dispatched `.github/workflows/card-zero-ops.yml`, using scoped secrets set up
once. Worker cron/hook code calling Cloudflare execute, public upload, or
temporary KV/Worker operations is blocked by the CARD-1 static gate
(`scripts/card-zero-gate.mjs`, run in CI; seeded violation fixtures in
`tests/card-zero-gate.test.mjs` must stay red).

## One-time setup (Lead, secure entry — values never committed)

Repository secrets for `haohuynh463/museknock-elementals`:

- `CLOUDFLARE_API_TOKEN` — scoped token, account scope, Include the
  Elementals account only: Workers Scripts Edit + Workers KV Storage Edit +
  Workers Scripts Read + Workers KV Storage Read + Account Settings Read.
  Read and Edit are separate Cloudflare permission groups — Edit does not
  imply Read. All three `snapshot`/`verify-cleanup` commands are reads
  (`wrangler kv namespace list`, `GET .../workers/scripts`,
  `wrangler deployments list`), so the Read permissions are required, not
  optional; an Edit-only token fails `snapshot` at the first command with
  `Authentication error [code: 10000]`.
- `CLOUDFLARE_ACCOUNT_ID` — the account id.

Until these exist the workflow fails fast with a setup message; that state is
reported as unknown/blocked, never guessed. Rotation: replace the secret and
re-run `snapshot`; no worker code or prompt change is needed.

## Operations (workflow_dispatch, confirm = operation name)

- `snapshot` — read-only: KV namespaces, Worker names, deployments of the
  target worker.
- `verify-cleanup` — read-only evidence that temporary `tmp-bundle-141-*` KV
  and `tmp-bundle141*` Workers are absent; fails while any remains.
- `cleanup-temp` — deletes only those temporary leftovers (`dry_run` first).
- `deploy` — `wrangler deploy --name <worker>`; Worker secrets/pairing are
  preserved by wrangler. Deploying an `elementals-*` worker requires an
  explicit valid `role_key` (`g`/`p`/`t`/`q`/`c`/`l`): empty/invalid fails
  closed before any Cloudflare call, because a deploy without the var reset
  `ELEMENTALS_ROLE_KEY` to empty and silently disabled the role filter and
  receipt ledger (Issue #141). `wrangler.jsonc` must not carry an empty
  `ELEMENTALS_ROLE_KEY` var; `keep_vars` preserves the deployed role.
  `dry_run` builds and checksums the bundle only.

Routine operation target: `card_count_routine=0`; the only card/secret step
is the one-time setup above (`card_count_setup<=1`, declared in advance).

## Breaker auto-rearm (BRK-1/BRK-2)

`CIRCUIT_BREAKER` accepts `autoRearmAfterMs` (deployed default 900000 = 15
minutes, budget 200 total / 100 per source). When the global budget or one
source hits cap:

- `get_delivery_breaker` receipt shows `generation`, `reason`
  (`circuit_open`/`source_open`), `remaining`, `warning`
  (`warn_80` at 80% consumed, `warn_90` at 90%, `open` at cap),
  `usedPercent`, `exhaustedSources`, `resetAt`/`sourceResetAt`.
- After the cooldown the breaker rearms itself on the next ingress/status/
  authorize call — global open resets the budget, a source-only cap clears
  just that source — and `generation` increments. No manual reset, secret or
  card chain is required; the manual recovery rearm remains as an override.
- Legacy deployments whose `openedAt`/`exhaustedAt` were never recorded
  start their cooldown clock at first initialize after upgrade, so recovery
  is bounded and `resetAt` is known instead of waiting forever.

Controlled signal after reset/rearm and the >=20-assignment pilot remain
Lead/QA-gated (QA matrix CARD-1..3/BRK-1..2/PILOT on Issue #141); this slice
provides the mechanism and its fault-injection tests, not a pilot PASS.
