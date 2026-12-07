# Delta for Pi v2

This is the `v2` rewrite of `@zed-industries/delta-pi`, built around the shared `delta-core` state machine.

Run `/delta-share` to choose a Delta organization and whether the conversation should be private or visible to that organization. This publishes conversation history, not the checkout. Without dialogs, pass the destination explicitly: `/delta-share <org-id> <private|organization>`.

Run `/delta-setup` in a Git checkout to choose the organization and whether future sessions record manually, privately, or to the organization. Pi saves the choice in `.delta/settings.json`. Setup does not publish the current session; use `/delta-share` for that.

Delta uploads the thread in the background. `Delta: recording` means the app accepted the destination and can record messages locally, not that the thread is already available on the server.

### End-to-end tests

Run `DELTA_CLI=/path/to/mock-auth/delta npm run test:e2e` with a `delta-app` built with `--features mock-auth` beside the CLI. This checks upload intent and local recording with an isolated database. Set `DELTA_REMOTE_URL` to a running loopback mock-auth server to check confirmed publication and visibility as well.
