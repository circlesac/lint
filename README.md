# @circlesac/lint

🔧 Zero-config lint, format, typecheck, and structure checks for Circles repositories, powered by Biome.

Consumers keep no lint or format configuration of their own. The shared Biome configuration ships inside this package and is passed to the bundled Biome on every run; the Circles overrides on top of Biome's defaults are `suspicious/noExplicitAny: error` and `complexity/noStaticOnlyClass: off`.

## Usage

```bash
npx @circlesac/lint --all            # Biome check with fixes and formatting, then TypeScript
npx @circlesac/lint --all --no-fix   # read-only gate for CI and test scripts
npx @circlesac/lint --biome          # Biome only
npx @circlesac/lint check            # structure checks (Workers API set for a cf or Wrangler project)
npx @circlesac/lint check --json
```

### Repository scripts

```json
{
  "scripts": {
    "lint": "lint --all --no-fix",
    "format": "lint --biome",
    "check": "lint check",
    "test": "bun run lint && bun run check && vitest run --coverage"
  }
}
```

Add the package as a dev dependency so the `lint` binary resolves: `bun add -d @circlesac/lint`.

### `check`

Deterministic checks for what a linter cannot see. Every repository gets the generic set: Bun lockfile only, no neutralized gates (`|| true`), no `latest` or wildcard ranges, no exact version pins, the four scripts above, no scaffold leftovers, and no repository Biome config that weakens `noExplicitAny`. A Workers repository also gets the Workers API set. A `cf` project, one with `cloudflare.config.ts` (Circles decision record 0013), is checked for: no Wrangler file left after `cf migrate`, an ESM package that depends on `cf`, `cf workers types --mode development` with `.cloudflare/` ignored and not committed, a literal `accountId`, the Cloudflare Vite plugin registered in `vite.config.ts` (or `wrangler.config.ts` for a migrated project that keeps the Wrangler bundler), `--mode dev` or `--mode prod` on every `cf` build and upload command in scripts, shell files, and workflows, and `cloudflareTest({ config: true })` in the runner config. A project not yet migrated keeps the Wrangler checks: `wrangler.jsonc` only, `wrangler types` with the generated file ignored and not committed, and a runner config that points the test integration at `wrangler.jsonc`. Both get: no published Workers type package, controllers under `src/controllers/<category>/` with `index.ts` and `schemas.ts`, one class per route with a static `route` and a static `handle`, validated inputs only, `/openapi.json` and `/docs` served from `src/index.ts`, tests calling the app-typed client built over `app.fetch` with an execution context, and a README that links `/docs` with a Tooling section. The behavioral probe runs the app and the repository's tests under `@cloudflare/vitest-plugin` (decision record 0014), loading `cloudflare.config.ts` or `wrangler.jsonc`; a Wrangler project that still has only the deprecated `@cloudflare/vitest-pool-workers` is probed with that pool.

The command exits 1 on any failure, so `bun run test` gates on it.

## Failure logs

When a tool fails, the full output is saved to `$TMPDIR/circlesac-lint-<tool>-<timestamp>.log` and, in GitHub Actions, appended to the step summary.
