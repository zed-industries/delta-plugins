---
name: land
description: Land a verified delta-plugins change on main after CI passes.
disable-model-invocation: true
metadata:
  delta-action: land
---

# Landing changes

A change lands on `main` as one squashed commit verified locally and by the **CI Pass** job.
Landing does not publish any plugins.

## Permission gate

Never update remote `main` without explicit permission to land the specific change. A request to
implement, push a review branch, open a pull request, or run checks is not permission. If the change
materially changes after approval, ask again before landing.

## 1. Review the Pi changelog

Default to no entry. What will Pi users notice compared with the last release, including
changes in `core/`? Skip internal work, tests, docs, minor polish, and imperceptible speedups.
If a bug only affected an unreleased feature, revise its pending entry if needed rather
than announcing a fix. If no entry needs changing, briefly say why and continue.

Use [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) categories: `Added`, `Changed`,
`Deprecated`, `Removed`, `Fixed`, or `Security`. Write one sentence per distinct outcome.
Name relevant commands in backticks. Don't repeat the category or explain the implementation.

Under **Changelog review**, show the proposed `###` category and exact bullet in a fenced
Markdown block. Offer **Accept**, **Skip**, or tweaks. After tweaks, show the revision and
ask again. Wait for acceptance or a skip before continuing. Permission to land isn't approval
of the wording.

Only after acceptance, add or revise the bullet under `## [Unreleased]` in
[Pi's changelog](../../../pi/CHANGELOG.md). Reuse existing categories and omit empty ones.

## 2. Prepare and verify

- Run `npm run format` from the repository root before committing.
- Rebase onto current `origin/main` and squash to one commit. Keep `pi/package.json`'s version
  unchanged except for an explicit [Pi release](../publish-pi/SKILL.md).
- Explain the motivation and the change in the commit message. If the Delta thread is shared,
  add its share URL as a `Delta-Thread:` trailer.
- Run `npm run verify` and `npm run test:package -w pi` on the exact commit.
- If a local Delta checkout is available, also run the [Pi end-to-end suite](../../../pi/README.md#end-to-end-tests)
  on that commit **before pushing it anywhere**, including to the review branch. Prefer the attached
  Delta worktree. Use a matching mock-auth `delta` and `delta-app` from that checkout; build them if
  needed with `corgi build -p delta --bins --features mock-auth` (use `cargo build` with the same
  arguments if Corgi is unavailable). Pass the absolute path to the CLI as `DELTA_CLI`:

  ```sh
  env -u DELTA_DATABASE_DIR -u DELTA_REMOTE_URL DELTA_CLI=/path/to/mock-auth/delta npm run test:e2e -w pi
  ```

  This uses an isolated database and no server. If no local Delta checkout is available, report
  that the end-to-end suite was not run and continue to CI. If the build or the suite fails,
  report the blocker before pushing; don't treat it as an unavailable checkout.
- Push that commit to a review branch on `origin`, then wait for its push run of
  `.github/workflows/ci.yml`. Use the push run, not a pull request's test merge commit.
  For example, with `review_branch` set to the review branch name:

  ```sh
  sha=$(git rev-parse --verify HEAD) || exit 1
  git push origin "${sha}:refs/heads/${review_branch}" || exit 1
  # Once GitHub has queued the push run:
  run_id=$(gh run list --event push --branch "$review_branch" --commit "$sha" \
    --json databaseId,workflowName --jq '[.[] | select(.workflowName == "CI")][0].databaseId // empty')
  test -n "$run_id" && gh run watch "$run_id" --exit-status
  ```

- Confirm **CI Pass** succeeded on that run.
  If the user hasn't authorized landing yet, report the results and ask before pushing to `main`.

## 3. Land the verified commit

Use the SHA from the passing push run, not a new `HEAD`.

```sh
git push origin "${sha}:refs/heads/main"
```

If `main` moved, rebase and run local verification and CI again on the new commit. Never force-push
`main`. After landing, verify the remote SHA, sync local `main`, and clean up any review branch created
for the change.
