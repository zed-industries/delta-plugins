---
name: land
description: Git flow for landing a Pi plugin change on delta-plugins' main branch.
disable-model-invocation: true
metadata:
  delta-action: land
---

# Landing changes

A change lands on `main` as one squashed commit verified locally. Landing does not publish to npm.

## Permission gate

Never update remote `main` without explicit permission to land the specific change. A request to
implement, push a review branch, open a pull request, or run checks is not permission. If the change
materially changes after approval, ask again before landing.

## 1. Prepare and verify

- Run `npm --prefix pi run format` before committing.
- Rebase onto current `origin/main` and squash to one commit. Keep `pi/package.json`'s version
  unchanged unless publishing a release.
- Explain the motivation and the change in the commit message. If the Delta thread is shared,
  add its share URL as a `Delta-Thread:` trailer.
- Run `npm --prefix pi run verify` on the exact commit, then report the result. If the user hasn't
  authorized landing yet, ask before pushing to `main`.

## 2. Land the verified commit

```sh
sha=$(git rev-parse --verify HEAD) || exit 1
git push origin "${sha}:refs/heads/main"
```

If `main` moved, rebase and verify again before pushing. Never force-push `main`. After landing,
sync local `main` and clean up any review branch created for the change.
