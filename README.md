# Delta plugins

- [Delta for Pi](pi/README.md)

Install dependencies from the repository root with `npm ci`. Run `npm test -w core` for the shared core tests, `npm test -w pi` for the Pi adapter tests, or `npm run verify` for both workspaces and the format, type, and lint checks.

## Developing Delta for Pi

To run the extension from this checkout, install dependencies at the repository root, then start Pi in a test project:

```sh
repo=/path/to/delta-plugins
npm --prefix "$repo" ci
cd /path/to/your/project
pi -ne -e "$repo/pi"
```

For end-to-end tests, run `DELTA_CLI=/path/to/mock-auth/delta npm run test:e2e -w pi` from the repository root with a `delta-app` built with `--features mock-auth` beside the CLI. This checks upload intent and local recording with an isolated database. Set `DELTA_REMOTE_URL` to a running loopback mock-auth server to check confirmed publication and visibility as well.

### Package a release

Run `npm run verify` and `npm run test:package -w pi`. The second command installs the packed extension into a clean Pi profile outside the checkout and checks that Pi loads it.

Run `npm run pack:release -w pi` to create the release tarball in `pi/`. Publish that tarball, not the `pi/` source directory: the tarball contains both the Pi adapter and the shared `core/` source.
