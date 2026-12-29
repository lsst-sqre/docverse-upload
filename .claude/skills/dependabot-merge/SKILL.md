---
name: dependabot-merge
description: Process the open Dependabot PRs on lsst-sqre/docverse-upload to get them merged — bring each branch up to date, rebuild the bundled dist/, fix the action code for new dependency versions, and merge when CI is green. Use when asked to merge/clear/process Dependabot PRs, handle dependency-update PRs, or "deal with dependabot" in this repo.
---

# Dependabot merge loop

Drive every open Dependabot PR on `lsst-sqre/docverse-upload` to **merged**.
Nothing merges these PRs automatically: review each one and merge it yourself
once CI is green. For a PR whose update would cause user-facing behavior
changes, or that's blocked by a toolchain incompatibility, leave an
explanatory comment and move on. Stop the loop only when nothing but those
genuinely-unmergeable PRs remain.

## What the automation already does

One Dependabot workflow prepares each PR:

- `.github/workflows/dependabot-build.yml` rebuilds and commits `generated/` +
  `dist/` on every Dependabot PR that updates **npm** dependencies. The commit
  is pushed by the repository's dedicated dist build GitHub App, as
  `docverse-upload-dist-build[bot]`, so it gets a fresh CI run. It skips
  `github-actions` updates: they cannot change `dist/`, and the updated
  actions must not run beside the App's key before you have reviewed them.

There is no auto-merge workflow and no semver labeling workflow. A PR whose
bump needs nothing more than a rebuilt `dist/` goes green on its own, but it
still waits for you to review and merge it. **This skill covers every open
Dependabot PR:**

- PRs that are green after the bot's rebuild — review the update (and the
  `dist/` diff for runtime dependencies), then merge.
- Major updates — read the changelog for breaking changes before merging. For
  a major update of a **runtime** dependency, see **Runtime dependency
  majors** below: green CI is not enough.
- PRs where the new dependency version needs **code changes** — CI stays red
  even after the bot's `dist/` rebuild.

The `dependabot-build` jobs are gated on `github.actor == 'dependabot[bot]'`,
so when **you** push to a Dependabot branch (or the build workflow pushes its
own rebuild via the App token) their checks (`rebuild-dist`, `push-dist`)
**skip** — they show as neutral/skipped, *not* failed. Don't try to "fix" them.
The check that gates your merge is `build` (the `CI` workflow).
`upload-smoke-test` also **skips** on every Dependabot PR, whoever pushed: it
would run the freshly rebuilt, unreviewed `dist/` with an OIDC-capable token.
It runs on `main` after you merge, so look at that run afterwards.

## Repo context you must know

This repo is a GitHub Action bundled with **esbuild** (`scripts/build.mjs`) into `dist/`. CI
(`.github/workflows/ci.yml`) ends with a **"Verify generated/ and dist/ are up
to date"** step (`git diff --exit-code generated/ dist/`).

Any bump to a *runtime* dependency (anything in `package.json` `dependencies`,
e.g. `@actions/core`, `openapi-fetch`, `tar`) needs a rebuilt `dist/` or it
fails that step. The `dependabot-build` workflow normally does this rebuild
automatically — **the bot may have already pushed a `dist/` rebuild commit to
the branch.** So `git pull` (or fetch + reset) before working, and don't
blindly re-rebuild: if `dist/` is already in sync, CI is red for some *other*
reason (a code change the new version needs). Dev-only bumps usually don't
touch `dist/` at all.

**Any change to a file under `src/` changes `dist/`, even a formatting-only
one.** `dist/main.js.map` embeds the text of every source file, so when a
formatter rewrites a line in `src/` the source map changes although
`dist/main.js` does not. The bot does not rebuild after *your* pushes (see
above), so rebuild and commit `dist/` yourself whenever your fix touches
`src/`. The local gate catches a missed rebuild.

The build also writes `dist/licenses.txt`, the license text of every package
in the bundle, and fails if a bundled package has no license file (see
[REFERENCE.md](REFERENCE.md)).

## Per-PR workflow

1. List the open Dependabot PRs:
   `gh pr list --repo lsst-sqre/docverse-upload --author "app/dependabot" --state open --json number,title,labels,mergeable,mergeStateStatus`.
   Take the green ones first (review, then merge as in step 7), then the ones
   whose CI is red after the bot's rebuild. The PR title and body say whether
   an update is a major one.
2. Read the failure: `gh pr checks <n>`, then `gh run view --log-failed <runId>`.
3. `git fetch origin && git checkout <branch> && git pull` (pick up any `dist/`
   commit the bot already pushed), then `pnpm install --frozen-lockfile`. Use
   Node 24 or later, as CI does; the gate refuses an older one.
4. Run the local CI gate: `bash .claude/skills/dependabot-merge/scripts/ci-local.sh`. It runs the exact CI sequence and stops at the first failing step. Run it to the end even when the first failure looks like the whole story: a fix for one step can break a later one (a reformatted `src/` file puts `dist/` out of sync).
5. Fix the failing step (see **Known fix patterns**). Rebuilding `dist/` is `pnpm generate-types && pnpm build`.
6. Re-run the gate until clean, then `git add -A`, commit, and push to the Dependabot branch (`git push` or `--force-with-lease` after a rebase).
7. Confirm CI: `gh run watch <runId> --exit-status`. Gate on the `build` check — `upload-smoke-test` skips on Dependabot PRs and `rebuild-dist`/`push-dist` skip on your pushes (see above). When `gh pr view <n>` shows `MERGEABLE` (`CLEAN`, or `UNSTABLE` solely from skipped Dependabot-only checks), merge: `gh pr merge <n> --merge --delete-branch`. A merge commit keeps Dependabot's commit, the bot's rebuild and your fix as separate commits. Do not arm auto-merge (`--auto`). After the merge, check that `upload-smoke-test` passes in the `CI` run on `main`: that is the first end-to-end run of the updated bundle.

## Known fix patterns

| Symptom in CI | Cause | Fix |
|---|---|---|
| `generated/ or dist/ is out of sync` | runtime dep bumped, bundle not rebuilt | `pnpm generate-types && pnpm build`, commit `dist/` (+ `generated/` if `openapi.json` changed) |
| `generated/ or dist/ is out of sync`, and only `dist/main.js.map` differs | a file under `src/` changed without a rebuild, often a formatting-only change you made to fix the lint step | `pnpm build`, commit `dist/main.js.map` with the `src/` change |
| Biome: `schema version does not match` / unknown key `ignore`/`organizeImports` | Biome major bump | `pnpm biome migrate --write`, then `pnpm biome check --write .` to apply the new import ordering across src/tests |
| Biome: `File content differs from formatting output`, beside the notes `schema version does not match the CLI version` and `recommended field has been deprecated` | Biome minor or patch bump that formats some construct differently. Only the formatting difference is an error; the two notes are informational | `pnpm biome migrate --write` (updates `$schema` and renames deprecated keys in `biome.json`), then `pnpm biome check --write .`. If that rewrote a file under `src/`, rebuild `dist/` too (row above) |
| Typecheck: `'onUnhandledRequest' does not exist in type …` in `tests/` | msw 3 renamed the option, because it also covers WebSocket frames | `server.listen({ onUnhandledFrame: 'error' })`. The strategies are unchanged |
| Typecheck: `No overload matches this call` at `pipeline(…)` in `src/tarball.ts` | tar 8 returns a web `ReadableStream` from `create()` | already adapted on `main` (`create({ file })`); for the next tar major see [REFERENCE.md](REFERENCE.md) |
| Build: `Cannot write dist/licenses.txt: the bundled package in … has no license file` | a package that is new to the bundle ships no license file in its package root | see "The license file" in [REFERENCE.md](REFERENCE.md). Do not work around it by leaving the package out |
| Test: `Cannot redefine property: warning` (`vi.spyOn(core, …)`) | `@actions/core` v3 ships read-only ESM exports | replace the spy with a module mock — see [REFERENCE.md](REFERENCE.md) |
| Test startup: `ERR_PACKAGE_PATH_NOT_EXPORTED: ./module-runner` | Vitest 4 needs Vite ≥6 but pnpm's auto-peer is stuck at Vite 5 | add an explicit `vite` devDependency (`pnpm add -D "vite@^7"`); a `pnpm.overrides` entry alone does **not** force the peer to re-resolve |

## Runtime dependency majors

A major update of a package in `dependencies` changes the code that runs in
every consumer's workflow, and **nothing tests it end to end before the
merge**: `upload-smoke-test` skips on Dependabot PRs, and the unit tests mock
the network. Types and tests going green only show that the code still
compiles against the new API. So, before merging:

1. Read the package's own migration notes (often a section of the README in
   `node_modules/<package>/`), not only the changelog headline.
2. Look for changes in **behavior** that the type checker cannot see: an error
   that became a warning, a changed default, a different result for an
   unusual input. Run the old and the new version side by side on the same
   input when the notes are not explicit.
3. Keep this action's behavior the same unless a change is intended, and add a
   test for each behavior you had to preserve by hand.
4. For `tar`, compare the archives themselves (recipe in
   [REFERENCE.md](REFERENCE.md)).
5. After the merge, check `upload-smoke-test` in the `CI` run on `main`. Do
   not release until it has passed with the new version.

## Merge ordering (avoid dist/ conflicts)

Multiple PRs that each rebuild `dist/main.js` will conflict with each other
once one merges. After each merge, bring the next branch up to date. Which
way depends on what the branch carries:

- **Only Dependabot's commit:** comment `@dependabot rebase`.
- **Dependabot's commit and the bot's `Rebuild dist/` commit, none of yours:**
  comment `@dependabot recreate`. Dependabot refuses to rebase a branch that
  holds a commit by anyone else, the dist build App included. The rebuild
  commit comes back on its own about a minute after the recreate.
- **Your own commits:** rebase by hand, as below. `@dependabot recreate`
  would throw your commits away, and Dependabot no longer rebases the branch.

Rebasing by hand:

- Small/clean case: `git rebase origin/main`, resolve `dist/` conflicts by
  **regenerating** (`pnpm install --frozen-lockfile && pnpm generate-types && pnpm build`, `git add`, `git rebase --continue`).
- When grouped/dev-dep changes have accumulated on `main` and the rebase is
  messy: `git reset --hard origin/main`, re-apply only the PR's essential change
  (the dependency bump + any code fix + rebuilt `dist/`), then `--force-with-lease`.

Validate (gate script) and confirm CI green before every merge.

## Details

- Test-mock conversion, the license file, comparing tarballs across a tar
  update, and the full validation command list: [REFERENCE.md](REFERENCE.md)
