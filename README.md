# docverse-upload

GitHub Action that uploads a built documentation directory to [Docverse](https://github.com/lsst-sqre/docverse) — the in-development successor to LSST the Docs.

The action is a **native JavaScript GitHub Action**: it runs directly on the runner's Node 24 without paying the `actions/setup-python` cost on every job.

## Quick start

```yaml
jobs:
  docs:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write # lets the action authenticate to Docverse
    steps:
      - uses: actions/checkout@v4

      - name: Build documentation
        run: |
          pip install -r docs/requirements.txt
          sphinx-build -b html docs/ docs/_build/html

      - uses: lsst-sqre/docverse-upload@08a971cb1cf9063cbb60c366cbf492b21f4092ee # v2.0.2
        with:
          org: rubin
          project: my-docs
          dir: docs/_build/html
```

No token or secret is passed: the action authenticates with GitHub Actions OIDC (see [Authentication](#authentication)). The repository must be registered with the environment's Gafaelfawr first.

The examples pin the action to the commit of a release rather than to a tag (see [Pinning the action](#pinning-the-action)).

The action performs the full upload workflow:

1. Exchanges the job's GitHub OIDC ID token for a short-lived Gafaelfawr token.
2. Tars the directory.
3. `POST /orgs/{org}/projects/{project}/builds` to create a build resource. Docverse computes the build's content identity server-side, so no client-side digest is sent.
4. `PUT` the tarball to the presigned URL returned by the server.
5. `PATCH` the build with `status: uploaded` to start processing.
6. Polls the queue job until it reaches a terminal state.
7. Polls each `publish_edition` job until the edition is live (unless `wait-for-publish: false`).

Build caches and VCS metadata are never uploaded: any file or directory named `.doctrees`, `.buildinfo`, `.git`, `__pycache__`, `.pytest_cache`, `.ipynb_checkpoints`, `.DS_Store`, `Thumbs.db`, `.hg`, or `.svn` is dropped from the tarball at any depth, and the step log reports how many entries were excluded. This mirrors the list the Docverse server itself strips on ingest, so a Sphinx `html/` directory can be uploaded as-is.

## Pinning the action

Reference the action by the full commit SHA of a release, with the version in a trailing comment:

```yaml
- uses: lsst-sqre/docverse-upload@08a971cb1cf9063cbb60c366cbf492b21f4092ee # v2.0.2
```

The step runs in a job that holds `id-token: write`, so it should run exactly the code that was reviewed for that release. A commit SHA names one immutable commit. The floating major tag (`v2`) moves with every release, and `lsst-sqre/docverse-upload@v2` picks up each new release without a change in your repository.

The SHA of each release is the commit its `vX.Y.Z` tag points to, shown on the [releases page](https://github.com/lsst-sqre/docverse-upload/releases) and by:

```sh
gh api repos/lsst-sqre/docverse-upload/commits/v2.0.2 --jq .sha
```

Let Dependabot keep the pin current. With the version comment in place it updates the SHA and the comment together:

```yaml
# .github/dependabot.yml
version: 2
updates:
  - package-ecosystem: "github-actions"
    directory: "/"
    schedule:
      interval: "monthly"
```

## Inputs

| Input            | Required | Default                                            | Description |
| ---------------- | -------- | -------------------------------------------------- | ----------- |
| `org`            | yes      | —                                                  | Docverse organization slug. |
| `project`        | yes      | —                                                  | Docverse project slug. |
| `dir`            | yes      | —                                                  | Path to the built documentation directory. |
| `base-url`       | no       | `https://roundtable.lsst.cloud/docverse/api`       | Docverse API base URL. Its origin is also the Gafaelfawr the action authenticates with. |
| `git-ref`        | no       | `$GITHUB_HEAD_REF || $GITHUB_REF_NAME`             | Short branch/tag name sent as the build's `git_ref`. Correctly handles `pull_request` events. |
| `alternate-name` | no       | —                                                  | Alternate deployment name for scoped editions. |
| `wait`           | no       | `true`                                             | Wait for processing to complete. When `false`, the action returns right after PATCH. |
| `wait-for-publish` | no     | `true`                                             | After build processing, wait for the `publish_edition` jobs so the edition is live. Only effective when `wait: true`. Failures/timeouts warn rather than failing the step. |
| `wait-timeout`   | no       | `1800`                                             | Maximum seconds to wait for the queue job to reach a terminal state (shared with the publish wait). |
| `github-token`   | no       | —                                                  | GitHub token used to post (and update in place) a PR comment linking to the updated editions, typically `${{ github.token }}`. Requires `pull-requests: write`. Omitted ⇒ commenting disabled. |
| `comment-on-pr`  | no       | `true`                                             | Post the PR comment (`true`/`false`). When `false`, commenting is disabled even if `github-token` is set — for dev-server workflows that should keep uploading but stay silent on PRs. |

## Outputs

| Output          | Description |
| --------------- | ----------- |
| `build-id`      | Crockford Base32 build ID. |
| `build-url`     | HATEOAS `self_url` of the build resource. |
| `published-url` | `published_url` of the primary updated edition (see below), or empty when no updated edition has a URL. |
| `job-status`    | Terminal queue-job status (`completed`, `completed_with_errors`, `failed`, `cancelled`) — or `queued` when `wait: false`. |
| `publish-status`| Publish outcome: `published` (all editions live), `failed` (a publish job ended non-`completed`), `timed-out`, or `skipped` (`wait` off, `wait-for-publish` off, or no publish jobs). |
| `editions-json` | JSON array of the updated editions (`slug`, `title`, `kind`, `published_url`, `publish_status`), sorted by slug. |

The build-processing queue job reports the slugs it updated (`progress.editions_updated`) but not their public URLs — `published_url` lives on the edition resource. The action therefore fetches each updated edition to resolve `published-url` and `editions-json`.

`published-url` is chosen deterministically among the updated editions that have a `published_url`:

1. the edition that tracks the build's ref directly — a `git_ref` edition matching the build's `git_ref`, or an `alternate_git_ref` edition matching both `git_ref` and `alternate_name` (e.g. the `tickets-DM-N` edition for a ticket branch, or the `v1.2.0` edition for a release tag rather than the `1` / `1.2` aggregates);
2. otherwise the `main` edition (`kind: main`);
3. otherwise the first by slug ASC.

Slug ASC is the tiebreak at every level. In `editions-json`, `kind` is the server's edition kind (`main`, `release`, `draft`, `major`, `minor`, `alternate`) and `publish_status` is the server's per-edition publish state (`pending`, `publishing`, `published`, `failed`, or `null` if never published). It is read after the publish wait, so with `wait-for-publish: false` it is typically still `pending` or `publishing`. An edition whose resource could not be fetched appears as a slug-only entry.

`completed_with_errors` is treated as **success** for the step result; the action emits a `core.warning()` annotation summarizing the job errors. Workflows that need strict behavior should gate downstream steps on `job-status == 'completed'`.

## Authentication

The action authenticates with [GitHub Actions OIDC](https://docs.github.com/en/actions/concepts/security/openid-connect), so no long-lived token is stored in the repository's secrets. On each run it:

1. requests an ID token from GitHub with the environment's base URL (the origin of `base-url`, e.g. `https://roundtable.lsst.cloud`) as its audience;
2. locates Gafaelfawr through the environment's [Repertoire](https://repertoire.lsst.io) service discovery document (`/repertoire/discovery` on the same origin), falling back to `/auth/api/v1` on that origin if discovery is unavailable or does not list Gafaelfawr;
3. exchanges the ID token at Gafaelfawr's `github/token` endpoint for a short-lived [Gafaelfawr](https://gafaelfawr.lsst.io) token with the `exec:docverse` scope;
4. uses that token, which is masked in the job log, for the Docverse API calls.

The token lives only as long as the repository's Gafaelfawr project allows (one hour by default). If the run is still waiting on the build when the token is about to expire, the action repeats the exchange for a fresh one, so `wait-timeout` can be longer than the token's lifetime.

The design is described in [SQR-120](https://sqr-120.lsst.io).

**Requirements**

- The job must grant `id-token: write`. Grant it on the job rather than the whole workflow so other jobs cannot mint tokens. Setting `permissions` drops every permission not listed, so keep `contents: read` (and `pull-requests: write` if you use PR comments).
- The repository must have a **GitHub project** registered in the Gafaelfawr of the target environment, with the `exec:docverse` scope. Registration is done by the environment's administrators (or by Templatebot for repositories it creates). A project can restrict the workflow file, Git ref, and GitHub environment that may obtain a token.
- The project's bot user (by default `bot-gh-<owner>-<repo>`) must hold the `uploader` role on the Docverse organization.

**Troubleshooting**

| Error from the step | Cause and fix |
| ------------------- | ------------- |
| `GitHub did not make an OIDC ID token available to this job` | The job lacks `id-token: write`, or it is a `pull_request` run from a fork (forks never receive an ID token). |
| `<owner>/<repo> is not authorized to get a Docverse token …` | No enabled GitHub project in Gafaelfawr matches the run: the repository is not registered, or the project's workflow, ref, or environment constraints do not match. The message includes the values Gafaelfawr saw in the ID token; send it to the environment's administrators. |
| `… does not grant the exec:docverse scope` | The repository is registered, but its project lacks the scope. Ask the administrators to add it. |
| `GitHub Actions token exchange is not available …` | `base-url` points at an environment whose Gafaelfawr does not have the token exchange enabled. |
| `… lacks the uploader role for org …` | Authentication worked, but the bot user has no `uploader` role in the Docverse organization. |

If the upload step lives in a reusable workflow, two things change. The job that *calls* the reusable workflow must also grant `id-token: write`, because a called workflow cannot be given more permissions than its caller. And the ID token presents the reusable workflow's path, so a project that restricts the workflow must name the reusable workflow, not the caller.

The Gafaelfawr token is sent only to Docverse. The presigned-URL PUT to cloud storage runs without an Authorization header so the token never reaches the cloud provider.

## Common patterns

### Docs CI on push

```yaml
on: { push: { branches: [main] } }
jobs:
  docs:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@v4
      - run: make html
      - uses: lsst-sqre/docverse-upload@08a971cb1cf9063cbb60c366cbf492b21f4092ee # v2.0.2
        with:
          org: rubin
          project: my-docs
          dir: build/html
```

### PR docs preview

```yaml
on: { pull_request: {} }
jobs:
  docs:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@v4
      - run: make html
      - uses: lsst-sqre/docverse-upload@08a971cb1cf9063cbb60c366cbf492b21f4092ee # v2.0.2
        with:
          org: rubin
          project: my-docs
          dir: build/html
```

The action sends `$GITHUB_HEAD_REF` as the build's `git_ref` on `pull_request` events, which is what Docverse uses to scope PR-preview editions.

## Pull request comments

When `github-token` is set (and `comment-on-pr` is left at its `true` default), the action posts a comment on the associated pull request linking to every edition this build updated, and **updates that same comment in place** on each subsequent run instead of piling new comments up.

```yaml
on: { pull_request: {} }
jobs:
  docs:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
      pull-requests: write   # required for the github-token to comment
    steps:
      - uses: actions/checkout@v4
      - run: make html
      - uses: lsst-sqre/docverse-upload@08a971cb1cf9063cbb60c366cbf492b21f4092ee # v2.0.2
        with:
          org: rubin
          project: my-docs
          dir: build/html
          github-token: ${{ github.token }}
```

The comment renders a Markdown table of the updated editions and their published URLs. A failed/cancelled build reports the failure and build ID instead of a table; a partial build (`completed_with_errors`) lists failed and skipped editions in a collapsible block below the successful ones. When `publish-status` is not `published`, the comment notes that links may 404 until the editions finish publishing.

**PR discovery** mirrors the build's `git_ref` handling: on `pull_request`/`pull_request_target` events the triggering PR is used; on `push` events the action looks up every open PR whose head is the pushed branch (commenting on each); other events are skipped silently. A missing PR context, a `false` `comment-on-pr`, or a `github-token` that lacks `pull-requests: write` (the API returns 403) all degrade to a log line or warning — never a failed step, since the upload already succeeded.

**Update-in-place dedup.** The action finds its own comment via a hidden HTML marker at the top of the body:

```
<!-- docverse:pr-comment:{host}:{org}/{project} -->
```

The marker is scoped by **server host** as well as `{org}/{project}`. This is deliberate: during development the same repo/PR often uploads to both a dev Docverse *server* and the production *org* under the same `{org}/{project}` slug. Scoping by host (`new URL(base-url).host`, including any port) keeps the dev and prod comments as two separate, independently-updated comments instead of clobbering each other. Repositories that publish to multiple Docverse projects likewise get one comment per project.

Set `comment-on-pr: false` to keep uploading (e.g. from a dev-server workflow gathering data) while silencing the PR comments.

## Development

```bash
pnpm install
pnpm generate-types   # rebuild generated/api-types.ts from openapi.json
pnpm test             # vitest
pnpm typecheck        # tsc --noEmit
pnpm lint             # biome ci .
pnpm build            # bundle to dist/ via esbuild (scripts/build.mjs)
```

The repository commits both `generated/api-types.ts` and the bundled `dist/`. CI rebuilds them and runs `git diff --exit-code` to fail PRs that haven't been updated.

CI also runs an end-to-end smoke test (`upload-smoke-test` in `ci.yml`): it executes the action from the checkout's committed `dist/` against the roundtable-dev Docverse server, uploading a small generated site to the `docverse-upload-ci` project in the `jsc-test-20260807` org, then asserts the outputs and fetches the published site. It authenticates by OIDC token exchange like any other user of the action, so it depends on a GitHub project for `lsst-sqre/docverse-upload` registered in roundtable-dev's Gafaelfawr with the `exec:docverse` scope, whose bot user is an `uploader` in that org. Fork PRs skip the job because they never receive an ID token. Dependabot PRs skip it as well: their `dist/` has just been rebuilt from updated dependencies that nobody has reviewed, and the job can request an ID token. The updated bundle gets its end-to-end run on `main` after the merge, and again on the pull request that prepares the next release.

### Updating the OpenAPI spec

1. Fetch the spec from the deployed server. The endpoint requires a Gafaelfawr bearer token, so use an HTTP client with a stored token, e.g. with [HTTPie](https://httpie.io) sessions:

   ```sh
   http -A store --body get https://roundtable.lsst.cloud/docverse/api/openapi.json > docverse-openapi.json
   ```

2. Run `pnpm prep-openapi` to rewrite the paths (strip the `/docverse/api` prefix) and write `openapi.json`.
3. Run `pnpm generate-types && pnpm typecheck && pnpm build`, and review the `generated/api-types.ts` diff for schema changes the client code must adopt.
4. Commit `openapi.json`, `generated/api-types.ts`, and the rebuilt `dist/` together so the diff is reviewable.

### Releasing

Changelog fragments accumulate in `changelog.d/` as work merges, and are collected into `CHANGELOG.md` with [scriv](https://scriv.readthedocs.io) as a prerequisite of each release. The scriv configuration lives in `changelog.d/scriv.ini`.

1. Each PR adds a `changelog.d/<date>_<topic>.md` fragment summarizing its change (`uvx scriv create` scaffolds one from the template). Dependabot PRs do not: their updates are written into the changelog when the release is prepared. `.claude/skills/release/scripts/unreleased.sh` lists each bundled package whose version changed since the last release.
2. When ready to release, on a branch run:

   ```sh
   uvx scriv collect --version X.Y.Z
   ```

   This moves the fragments into a new `## X.Y.Z (date)` section at the top of `CHANGELOG.md` and deletes them. Review and edit the section as needed, then open a pull request. Wait for its `upload-smoke-test` check before merging to `main`: Dependabot PRs skip that job, so this is the end-to-end test of the dependency updates in the release.
3. Tag `vX.Y.Z` on `main` and push the tag with `git`, naming the commit so that it does not depend on what is checked out (`git fetch origin && git tag vX.Y.Z origin/main && git push origin vX.Y.Z`). The tag must have exactly that form and point to a commit on `main`, and only a repository administrator can create it. A version tag cannot be moved or deleted afterwards, so a tag on the wrong commit uses up that version. Do not create the tag by publishing a release from the Releases page: that release is public and permanent before `verify` or the approval has happened. The `Release` workflow then runs two jobs:
   - `verify` rebuilds and verifies that `generated/` and `dist/` match `src/`, and verifies that no uncollected fragments remain in `changelog.d/` and that `CHANGELOG.md` has a non-empty `## X.Y.Z` section, failing the release otherwise;
   - `release` waits for approval in the `release` environment, then moves the floating `vX` tag to the tagged commit and creates a GitHub Release using the changelog section as the notes. It moves `vX` forward only: it stops if `vX` points to a commit that is not an ancestor of the tagged one, so approving an older release late, or re-running an old run, cannot take `vX` back. If a GitHub Release already exists for the tag, the job leaves it as it is and still moves `vX`.
4. Approve the `release` job from the workflow run page (**Review deployments**).
5. Update the pinned SHA in this README's examples to the new release, on a pull request. `.claude/skills/release/scripts/pin-readme.sh vX.Y.Z` rewrites them.

The `release` skill in `.claude/skills/release/` takes Claude Code through these steps, and its `check-release.sh X.Y.Z` script runs the changelog checks of the `verify` job before the tag is pushed.

Release tags are permanent: a tag ruleset blocks moving or deleting `vX.Y.Z` tags, and releases are immutable. If a release is wrong, fix it in a new version.

#### Release configuration

The `release` job runs no code from the repository or its dependencies; the build and the checks happen in `verify`, which has a read-only token and no secrets. The pieces it depends on are repository settings:

| Setting | Purpose |
| ------- | ------- |
| `release` environment | Required reviewer, no administrator bypass, deployments limited to `v*.*.*` tags. |
| `RELEASE_APP_CLIENT_ID` variable and `RELEASE_APP_PRIVATE_KEY` secret of the `release` environment | Client id and private key of the release GitHub App (below), used only to push the floating `vX` tag. They are readable only by a job running in the environment, so only after approval. The job exchanges the key for a short-lived token limited to `contents: write` on this repository. |
| Tag ruleset for `vX.Y.Z` | Blocks updating and deleting version tags, with no bypass. |
| Tag ruleset for creating `vX.Y.Z` | Restricts creating version tags to repository administrators. A tag selects the `release.yml` that runs and is what Dependabot offers to consumers, so no other credential with write access (the dist build App, the release App, a workflow's `GITHUB_TOKEN`) may add one. It is a separate ruleset so that its bypass does not extend to updating or deleting. |
| Tag ruleset for all other tags | Restricts creating any tag outside `v*` to repository administrators. Dependabot reads a bare version tag such as `1.9.9` as a release in the same series as `v1.0.0` and offers its commit to consumers that pin the action by SHA, so the credentials that cannot create a `v` tag must not be able to create one of these either. |
| Tag ruleset for the floating major tags | Restricts creating, updating and deleting `vX` tags to its bypass list, which should hold the release App only so that the `release` job is the one way to move them. The `GITHUB_TOKEN`, deploy keys and the dist build App are not on it. |

#### Release GitHub App

The `release` job moves the floating `vX` tag as a GitHub App that is dedicated to releases of this repository. It is a separate App from the dist build App below: a ruleset bypass applies to a whole App, and the dist build App's key is read by Dependabot-triggered runs that no reviewer approves. Apart from GitHub's own pinned actions (`actions/download-artifact` and [`actions/create-github-app-token`](https://github.com/actions/create-github-app-token), which mints the token), the job runs only the shell steps in `release.yml`.

To create the App (an organization owner does this once):

1. In the organization settings, open **Developer settings > GitHub Apps > New GitHub App**.
2. Name it `docverse-upload-release` and use this repository's URL as the homepage. Turn the webhook off.
3. Under **Repository permissions**, set **Contents** to **Read and write**. Leave everything else at **No access**.
4. Choose **Only on this account**, create the App, and generate a private key.
5. Install the App on the organization with **Only select repositories**, selecting this repository alone.
6. Store the configuration in the `release` environment, then delete the downloaded key file:

   ```sh
   gh variable set RELEASE_APP_CLIENT_ID --repo lsst-sqre/docverse-upload --env release --body '<client id from the App settings page>'
   gh secret set RELEASE_APP_PRIVATE_KEY --repo lsst-sqre/docverse-upload --env release < <downloaded key>.pem
   ```

7. Add the App to the bypass list of the tag ruleset for the floating major tags, and to no other ruleset.

To rotate the key, generate a new private key on the App's settings page, set `RELEASE_APP_PRIVATE_KEY` again and delete the old key there.

Keep the App to this one job. Do not install it on other repositories, do not give it further permissions, and do not store its key as a repository, organization or Dependabot secret: only the `release` environment, with its required reviewer, may hold it.

### Dist build GitHub App

One Dependabot automation workflow authenticates as a GitHub App rather than the default `GITHUB_TOKEN`. The App is dedicated to this repository: it is installed here only and holds the **Contents: Read and write** repository permission and nothing else. The workflow mints a short-lived App token via [`actions/create-github-app-token`](https://github.com/actions/create-github-app-token), limited to `contents: write` on this repository:

- **`dependabot-build.yml`** rebuilds `generated/` + `dist/` on a Dependabot PR that updates npm dependencies and pushes the result back to the PR branch. It does not run on `github-actions` updates, which cannot change `dist/`, so that an updated action is never run beside the App's private key before a maintainer has reviewed it. The push is made with the App token (not `GITHUB_TOKEN`) so it **re-triggers CI** — a `GITHUB_TOKEN` push would not, leaving CI's `git diff --exit-code` bundle gate stuck. The build and the push are separate jobs: `rebuild-dist` runs the freshly bumped dependencies with a read-only token and no secrets, and `push-dist` mints the App token and commits the uploaded bundle without running any dependency code.

Dependabot PRs are not merged automatically. Once CI is green a maintainer reviews the update, including the rebuilt `dist/`, and merges it (the `dependabot-merge` skill in `.claude/skills/` walks through this).

**Required configuration.** The App is identified by a non-sensitive client id and authenticated with a private key:

| Name | Kind | Used by |
| ---- | ---- | ------- |
| `DIST_BUILD_APP_CLIENT_ID` | Actions **variable** (`vars`) | `dependabot-build.yml` (variables are available in Dependabot-triggered runs) |
| `DIST_BUILD_APP_PRIVATE_KEY` | **Dependabot** secret | `dependabot-build.yml` (Dependabot `pull_request` context) |

The private key is stored only in the Dependabot secret store, which is the one a Dependabot-triggered workflow reads. No workflow reads it from the Actions secret store.

Keep the App to this one job. Do not install it on other repositories, do not give it further permissions, and do not add it to a ruleset's bypass list: the floating `vX` tag is moved by the release App, whose key is in the `release` environment, not by this App. Do not point the workflow at an App that is shared with other repositories or services.

To create the App (an organization owner does this once):

1. In the organization settings, open **Developer settings > GitHub Apps > New GitHub App**.
2. Give it a name that says what it is for, such as `docverse-upload-dist-build`, and use this repository's URL as the homepage. Turn the webhook off.
3. Under **Repository permissions**, set **Contents** to **Read and write**. Leave everything else at **No access**.
4. Choose **Only on this account**, create the App, and generate a private key.
5. Install the App on the organization with **Only select repositories**, selecting this repository alone.
6. Store the configuration, then delete the downloaded key file:

   ```sh
   gh variable set DIST_BUILD_APP_CLIENT_ID --repo lsst-sqre/docverse-upload --body '<client id from the App settings page>'
   gh secret set DIST_BUILD_APP_PRIVATE_KEY --repo lsst-sqre/docverse-upload --app dependabot < <downloaded key>.pem
   ```

The `push-dist` job starts with a "Show App private key fingerprint" step that prints the SHA256 fingerprint of the key it read, in the log and the job summary. It matches the fingerprint listed for the key on the App's settings page, which identifies the key to revoke or rotate.
