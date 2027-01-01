# Contributing

Thanks for your interest in contributing to OpenBSP API!

## Local Setup

Requires Node, Docker, and
[Deno](https://docs.deno.com/runtime/getting_started/installation/) (used by the
Edge Functions and the CI checks).

1. Clone the repo:
   ```bash
   git clone https://github.com/matiasbattocchia/open-bsp-api
   cd open-bsp-api
   ```

2. Start the local Supabase instance:
   ```bash
   npx supabase start
   ```

3. Serve Edge Functions locally:
   ```bash
   npx supabase functions serve
   ```

## Database Changes

- Edit schema files in `supabase/schemas/` (never create tables directly via
  SQL)
- Generate a migration: `npx supabase db diff --use-migra -f <migration_name>`
- Apply it locally: `npx supabase migration up`
- Regenerate types:
  `npx supabase gen types typescript --local > supabase/functions/_shared/db_types.ts`

## Code Checks

CI runs `.github/workflows/check.yml` on every pull request. Run the same checks
locally before pushing so they pass:

```bash
# 1. Format the whole repo (CI runs `deno fmt --check`)
deno fmt

# 2. Lint, type-check and test the Edge Functions
cd supabase/functions && deno lint && deno check . && deno test --allow-env && cd ../..

# 3. Lint and type-check the plugin (`*.ts` leaves out `plugin/hooks`)
cd plugin && deno lint && deno check *.ts && cd ..

# 4. Rebuild the plugin bundle (CI fails if `plugin/dist` differs)
cd plugin && deno task bundle && cd ..
git diff --exit-code plugin/dist

# 5. Build the CLI bundle and run it
cd plugin && deno task bundle:cli && node ../cli/openbsp.mjs --version && cd ..

# 6. Lint, type-check and test the example
cd examples && deno lint && deno check *.ts && deno test && cd ..
```

`deno fmt` formats in place; CI only verifies (`deno fmt --check`), so a commit
with unformatted files — including Markdown such as `README.md` or the docs in
the repo root — will fail the check. Run `deno fmt --check` to preview what
would fail without changing any files.

The plugin runs on Node from `plugin/dist`, a bundle committed with the sources.
If step 4 shows a difference, commit `plugin/dist` with your change. The CLI
bundle of step 5, `cli/openbsp.mjs`, is not committed.

CI's last step, "Plugin starts on Node", starts `plugin/dist/server.mjs` and
waits for its answer. If you changed the plugin or one of the
`supabase/functions/_shared` modules it bundles, run that step's command from
`check.yml` too: a bundle that builds can still fail to start on Node.

## Submitting Changes

1. Fork the repo and create a branch from `main`
2. Make your changes
3. Run the [code checks](#code-checks) and ensure they pass
4. Open a pull request against `main` with a clear description

PRs are welcome for bug fixes, new tools, protocol support, and documentation.
