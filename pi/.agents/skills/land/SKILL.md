---
name: land
description: Git flow for landing a change on the delta-pi repo's main branch.
disable-model-invocation: true
metadata:
  delta-action: land
---

# Landing changes

A change lands on `main` as one squashed commit that CI has passed on its branch. Installs from git
that name the repository, `pi install git:github.com/zed-industries/delta-pi`, update from `main`.
Installs from npm get a change only when it is published, which this flow does not do: see
"Publishing to npm" in `README.md`.

## Permission gate

Never modify `main` without the user's explicit, direct permission to land the specific change. This
covers every way of changing it: `gh pr merge`, auto-merge, a direct push, or any API call that
updates it.

A request to implement, push a branch, open a pull request, or check CI is not permission, and
neither are green checks. Permission is explicit when the user asks to land or merge the identified
change, including “land it when CI passes.” If the change materially changes after permission was
given, ask again before landing.

Preparing a branch, pushing it, and running CI may happen before permission. After the exact commit
is green, report the result and ask whether to land it, unless the user already said to.

## 1. Squash onto `main`

- Run `npm run format` and `npm run verify` as `AGENTS.md` says. CI runs the same checks, but a
  failure found here costs no round trip.
- `version` in `package.json` changes only when a release is published to npm, never in a landing.
- Rebase onto current `origin/main` and squash to a single commit. CI tests the branch head only, so
  every commit that reaches `main` must be one CI tested.

The commit message is the change's only description. After a short imperative subject, write a few
short paragraphs explaining the motivation, the previous behavior, and how the change addresses it.
Write it to a file and pass it with `git commit -F`. When the thread is shared, end it with its share
URL:

```
Delta-Thread: https://delta.dev/join/thread_...
```

## 2. Push the branch and wait for CI

CI runs on every branch push. Give the participant the run's URL, then wait:

```sh
git push -u origin HEAD
sha=$(git rev-parse HEAD)
gh run list --workflow CI --commit "$sha" --event push --json databaseId,url
gh run watch <run-id> --exit-status
```

`gh run list --commit` matches only a full SHA. The run can take a few seconds to appear.

Read failures with `gh run view <run-id> --log-failed`. Fix small, unambiguous ones yourself, push
again, and wait for the new run. Stop and report a failure that looks like flakiness, is unrelated to
the change, or needs a product decision.

`CI Pass` depends on the `Verify` jobs, which run the checks against the pinned pi. The jobs marked
advisory, the latest pi and macOS, do not affect it. Report a failure in one and say whether the
change caused it; compare with the run for the commit's parent when it is not clear.

## 3. Put the tested commit on `main`

Reconfirm permission, confirm `CI Pass` succeeded on that exact commit, then push it:

```sh
sha=$(git rev-parse --verify HEAD) || exit 1
gh api repos/zed-industries/delta-pi/commits/"$sha"/status \
  --jq '.statuses[] | select(.context == "CI Pass") | .state'
git push origin "${sha}:refs/heads/main"
```

When `main` has not moved, this is a fast-forward, so the commit on `main` is exactly the one CI
tested. When it has moved, the push is rejected as non-fast-forward: rebase onto the new
`origin/main`, push the branch, wait for CI on the rebased commit, and push that one. Never push a
commit to `main` that CI has not passed, and never force-push `main`.

## 4. Clean up

```sh
branch=$(git branch --show-current)
git push origin --delete "$branch"
git switch main
git pull --ff-only origin main
git branch -d "$branch"
```

If a cleanup step fails, report it rather than forcing it; the change has already landed.
