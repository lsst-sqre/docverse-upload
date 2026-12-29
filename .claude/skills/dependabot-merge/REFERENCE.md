# dependabot-merge reference

## The CI sequence (what `ci.yml` runs, in order)

```sh
pnpm install --frozen-lockfile
pnpm biome ci .          # lint — exits 0 on warnings, non-zero only on errors
pnpm typecheck           # tsc --noEmit
pnpm test                # vitest run
pnpm generate-types      # openapi-typescript openapi.json -> generated/api-types.ts
pnpm build               # node scripts/build.mjs (esbuild bundle -> dist/)
git diff --exit-code generated/ dist/   # must be empty
```

`scripts/ci-local.sh` runs exactly this and stops at the first failure.

Notes:
- Use Node 24 or later, the version in `engines` and in CI. The script stops
  on an older Node rather than report a result that CI may not repeat.
- `pnpm biome ci .` passing with "Found N warnings" or "Found N infos" is
  **green** (exit 0). Don't chase warnings introduced by a Biome major bump
  unless they're errors.
- `generated/api-types.ts` only changes when `openapi.json` changes — a runtime
  dep bump typically leaves it untouched and only changes `dist/`.
- `dist/main.js.map` embeds the text of every file under `src/`, so it changes
  with any edit there, including one that only reformats a line.
  `dist/main.js` is unchanged in that case.

## Biome minor and patch bumps

A Biome update inside the `dev-dependencies` group can fail the lint step in
three ways at once:

```
biome.json:2:14  The configuration schema version does not match the CLI version
biome.json:…     The use of the recommended field has been deprecated … Use preset instead.
src/errors.ts    × File content differs from formatting output
```

Only the last one is an error. Fix all three together:

```sh
pnpm biome migrate --write   # $schema version, renamed or deprecated keys
pnpm biome check --write .   # apply the new formatting
pnpm generate-types && pnpm build   # if a file under src/ was rewritten
```

Commit `biome.json`, the reformatted files and, if it changed,
`dist/main.js.map` in one commit. Keep the `markdown` and `yaml` formatters
disabled in `biome.json`: `biome migrate` leaves them alone, and turning them
on would reformat the README and the workflows.

## The license file

`scripts/build.mjs` writes `dist/licenses.txt` from esbuild's metafile: for
each file in the bundle it takes the package from the path (the directory
after the last `node_modules/`), then reads that package's `package.json` and
license file. It does not look for the nearest `package.json`, because a
package built with tshy, such as `tar`, ships a
`dist/esm/package.json` holding only `{"type":"module"}`.

The build stops with `Cannot write dist/licenses.txt: the bundled package in
… has no license file` when a package in the bundle has no file whose name
contains `license` or `licence` in its root. That happens when an update
brings a new package into the bundle. Check how the package is licensed (its
`package.json`, its repository). If the license needs its text passed on and
the package does not ship it, the options are to stay on the old version, or
to extend `thirdPartyLicenses()` with an explicit, reviewed source for that
package's text. Never make the check pass by skipping the package.

When a dependency update changes `dist/licenses.txt`, read the diff: a new
entry means new code in every consumer's workflow.

## msw 3

`server.listen({ onUnhandledRequest: 'error' })` became
`server.listen({ onUnhandledFrame: 'error' })`. The strategies (`'bypass'`,
`'warn'`, `'error'`) are the same and `'error'` still rejects a request that
has no handler before it reaches the network, which is what keeps the tests
from making real HTTP calls.

## tar: comparing archives across an update

`src/tarball.ts` packs every upload, so a tar update is checked against the
bytes it produces, not only against the tests. tar 8 was a new API, and it
turned one failure into a warning: a path that no longer exists when tar
comes to read it is reported as `TAR_ENTRY_ERROR` and left out of the
archive, where tar 7 failed. `createTarball` throws on that warning, and does
not use `strict`, which would also fail on a socket or a FIFO that tar has
always skipped. Tests in `tests/tarball.test.ts` pin both.

To compare the archive from `main` with the one from the update branch:

```sh
git worktree add --detach ../docverse-upload-main origin/main
(cd ../docverse-upload-main && pnpm install --frozen-lockfile)
for tree in ../docverse-upload-main .; do
  (cd "$tree" && pnpm exec esbuild src/tarball.ts --bundle --platform=node \
    --format=esm --outfile="/tmp/tarball-$(basename "$PWD").mjs" \
    --banner:js="import{createRequire as __r}from'node:module';const require=__r(import.meta.url);")
done
```

Then, from a script, import `createTarball` from each bundle, pack the same
directory with both, and `cmp` the two files. Use a directory with nested and
empty directories, symbolic links (one dangling), a hard link, a path longer
than 100 characters, a non-ASCII name, files with modes 755, 666 and 600, and
a file larger than 16 MiB (tar's read buffer). With `portable: true` the
archives should be identical byte for byte; a difference is something to
explain before merging. Remove the worktree afterwards
(`git worktree remove ../docverse-upload-main`).

## `@actions/core` v3 — read-only ESM exports

v3 is `"type": "module"` with non-configurable exports, so
`vi.spyOn(core, 'warning')` throws `Cannot redefine property: warning`. Replace
the spy with a module mock that preserves the real implementations:

```ts
// top of the test file, after imports
vi.mock('@actions/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@actions/core')>();
  return { ...actual, warning: vi.fn() };
});
```

Then in the test that asserted on the spy:

```ts
const warning = vi.mocked(core.warning);
warning.mockClear();
// … exercise code …
expect(warning).toHaveBeenCalledOnce();
```

Spreading `...actual` keeps `core.info`, `core.getInput`, etc. working for the
source under test; only `warning` becomes an assertable spy. The mock is scoped
to that one test file, so other tests using `core` are unaffected. Rebuild
`dist/` afterward (`@actions/core` is bundled).

## TypeScript 6 — no longer blocked

The build used to run `@vercel/ncc`, which drove the TypeScript compiler and
forced `outDir` without a `rootDir`; TypeScript 6 promotes that to a fatal
`TS5011`, so `pnpm build` failed and `typescript` was pinned to `^5.x`. The
bundler is now **esbuild** (`scripts/build.mjs`), which transpiles with its own
Go compiler and never invokes `tsc`, so it no longer gates TypeScript upgrades.
A `typescript` major bump now just needs `pnpm typecheck` (`tsc --noEmit`) to
pass; rebuild `dist/` (`pnpm build`) and merge it like any other dep bump.

## Vite peer for Vitest 4

Vitest 4 requires `vite@^6 || ^7 || ^8`. `vite` is only an auto-installed peer
here (not imported directly), and pnpm reuses the old Vite 5 resolution even
after a fresh `--force` install or a `pnpm.overrides` entry. The reliable fix is
to declare it explicitly:

```sh
pnpm add -D "vite@^7"
```

This is non-user-facing (Vite/Vitest are test-only; the shipped action is the
esbuild bundle, which doesn't use Vite).

## Useful gh commands

```sh
gh pr list --repo lsst-sqre/docverse-upload --author "app/dependabot" --state open \
  --json number,title,mergeable,mergeStateStatus
gh pr checks <n> --repo lsst-sqre/docverse-upload
gh run view --log-failed <runId> --repo lsst-sqre/docverse-upload
gh run list --repo lsst-sqre/docverse-upload --branch <branch> --limit 3 \
  --json status,conclusion,headSha,databaseId
gh run watch <runId> --repo lsst-sqre/docverse-upload --interval 15 --exit-status
gh pr view <n> --repo lsst-sqre/docverse-upload --json mergeable,mergeStateStatus
gh pr merge <n> --repo lsst-sqre/docverse-upload --merge --delete-branch
gh pr comment <n> --repo lsst-sqre/docverse-upload --body "…"
```

Pushing manual commits to a Dependabot branch stops Dependabot from managing it
(so `@dependabot merge`/`rebase` comments no longer apply) — merge it yourself
with `gh pr merge`, and rebase it by hand if `main` moves first. The bot's own
`Rebuild dist/` commit has the same effect on `@dependabot rebase`; for a
branch that holds only that commit beside Dependabot's, use
`@dependabot recreate`.
