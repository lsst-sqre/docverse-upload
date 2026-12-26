### Other changes

- The README now recommends referencing the action by the commit SHA of a release, with the version in a trailing comment, rather than by the floating `v2` tag, and shows how to let Dependabot keep the pin current.
- The `Release` workflow builds and checks in one job and publishes from a second job that runs in the `release` environment after a reviewer's approval. That job moves the floating major tag with plain `git` and a deploy key, replacing `nowactions/update-majorver`. A release tag must have the form `vX.Y.Z` and point to a commit on `main`.
- Dependabot pull requests are no longer merged automatically. The `dependabot-auto-merge` and `dependabot-label` workflows are removed, and a maintainer reviews and merges each update.
- The workflows reference actions by commit SHA.
