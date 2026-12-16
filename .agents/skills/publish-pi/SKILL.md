---
name: publish-pi
description: Release a new version of @zed-industries/delta-pi to npm through GitHub Actions.
disable-model-invocation: true
---

# Publish Pi

For a dry run only, run `gh workflow run publish-pi.yml --ref main -f mode=dry-run`, watch the run, and report the result and artifact link. Don't bump the version or publish.

1. Fetch `origin/main` and compare its `pi/package.json` version with `npm view @zed-industries/delta-pi@latest version`.
   - If `main` is ahead, propose the existing version. Don't bump twice.
   - If they match, find the last successful `publish` job for that version (not a dry run). Review `git log <release-sha>..origin/main -- pi core` and the relevant diffs. Recommend a concrete **patch** for fixes or **minor** for new features, with a short explanation. Flag breaking changes explicitly. If nothing shipped to users would change, recommend skipping the release.
   - If `main` is behind, the npm lookup fails, or the release commit is unclear, ask rather than guessing.
2. Confirm the target version and check it's absent from `npm view @zed-industries/delta-pi versions --json`. Start from clean `origin/main`.
   - If a bump is needed, run `npm version <version> -w pi --no-git-tag-version`.
   - Move any approved entries in [Pi's changelog](../../../pi/CHANGELOG.md) under `## [<version>] - YYYY-MM-DD` using the release date in UTC. Keep `## [Unreleased]` empty at the top, followed by the newest release first. Preserve the wording and merge matching categories if the version already has a section. Don't create empty releases.
   - [Land](../land/SKILL.md) any changes to `pi/package.json`, `package-lock.json`, and `pi/CHANGELOG.md` together.
3. From a clean checkout of the release commit, run `npm ci` and `npm run pack:release -w pi`. Install the printed tarball in a fresh temporary directory outside the checkout with `npm install --prefix "$tmp/install" --legacy-peer-deps --ignore-scripts "$tarball"`. Run [the Pi smoke test](../smoke-test-pi/SKILL.md) with `"$tmp/install/node_modules/@zed-industries/delta-pi"` as the extension directory. Stop if any check fails or is blocked.
4. Surface any UX observations for review before publishing. Minor friction alone doesn't block a release. Confirm `origin/main` still points to the smoke-tested commit. Only with explicit approval to publish that version, run `gh workflow run publish-pi.yml --ref main -f mode=publish`. Landing alone isn't approval. The workflow bundles core; never publish it separately.
5. Watch the matching run with `gh run watch <run-id> --exit-status`. Verify `npm view @zed-industries/delta-pi@latest version` matches the target and report the version and run URL.
