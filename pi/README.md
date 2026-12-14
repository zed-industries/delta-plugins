# Delta for Pi v2

This is the `v2` rewrite of `@zed-industries/delta-pi`, built around the shared `delta-core` state machine.

### Try v2

Install the plugin's dependencies, then run Pi from the project you want to work in. Use the absolute path to the `pi/` package in your `delta-plugins` checkout:

```sh
repo=/path/to/delta-plugins
npm --prefix "$repo" ci
cd /path/to/your/project
pi -ne -e "$repo/pi"
```

Run `/delta-share` to sync the conversation and the Git repository Pi started in, including local changes. Choose whether they should be private or visible to the selected Delta organization. Without dialogs, pass the destination explicitly: `/delta-share <org-id> <private|organization>`.

Run `/delta-login` to sign in without sharing a session. `/delta-logout` asks before signing out of the Delta app and removing its saved credentials. This affects all sessions using that app. To stop syncing just this session, use `/delta-pause` instead.

In interactive Pi, `/delta-login`, `/delta-setup`, `/delta-share`, and `/delta-join` install the Delta app and CLI if missing (with confirmation on Windows) and offer browser sign-in. Background sync and headless sessions never install or start sign-in. Set `DELTA_CLI` to use a specific executable instead of discovery and installation. `/delta-pause` stops waiting without interrupting an installer already running.

If the Pi session has no name, its main Delta thread uses the first nonblank line of your first text prompt, shortened to 80 characters. Renaming the session in Pi updates the Delta title.

Sharing a session includes all branches in its Pi session tree. If you start sharing from a fork, Pi asks you to confirm sharing the whole tree. Canceling leaves the entire session unshared.

Run `/delta-join <link-or-thread-id>` to join an existing shared Delta thread in a new Pi session. Delta mounts the thread's worktrees into isolated checkouts, Pi switches into the mounted directory (leaving your previous session resumable), replays the thread's conversation history, and syncs new turns and file edits back to the thread.

In a synced session, selecting an earlier point with `/tree` doesn't create a Delta fork until you submit a new prompt. Returning to an existing branch tip continues its thread. `/fork` and `/clone` create a Delta subthread as soon as the new Pi session opens, once the fork point is available in Delta. Forking changes the conversation, not the files in your checkout. If there's no Delta item to fork after, the new branch stays in Pi.

When a synced session starts a single local [`pi-subagents`](https://github.com/nicobailon/pi-subagents) child with fresh context, Delta records its conversation under the branch that launched it, as Pi saves each message. The child has no Delta worktree attachments. You can prompt the child in Delta with the normal composer. Finish that turn before resuming the child in Pi: if the resumed child loads the Delta extension, it reads the finished Delta messages before answering. Those messages don't start a Pi turn.

Only one local Pi process can sync a saved session at a time. Use `/clone` or `pi --fork <session>` before prompting in a second window if you want it to sync separately. If the first window has closed, reopen the original session to resume syncing.

Run `/delta-pause` to stop syncing while keeping the checkout in place. `/delta-resume` resumes in the same directory; if both copies changed, Delta saves your local edits to a recovery fork before restoring the shared files. Leaving an active joined session normally asks Delta to upload and remove its temporary checkouts in the background. Paused sessions, crashes, and failed uploads leave the files on disk.

Run `/delta-attach <path>` after sharing to add another Git repository to the same thread. Relative paths resolve from Pi's working directory; this doesn't change that directory. Each repository needs a commit and a Git remote. If its `.delta/settings.json` names an organization, it must match the thread's destination. Pi reconnects interrupted mounts independently. Pausing or exiting releases Pi's mounts without deleting your files. Outside Git, or when a repository can't sync, Pi still syncs the conversation.

Run `/delta-detach <name-or-path>` to stop syncing a checkout and remove it from the thread. This also works for the starting checkout. Local files stay in place, and chat keeps syncing even after the last checkout is detached. Run `/delta-detach` without arguments to list the session's checkouts. If two checkouts have the same folder name, use a path.

Run `/delta-setup` in a Git repository to choose the organization and whether future sessions record manually, privately, or to the organization. Pi saves the choice in `.delta/settings.json`. Setup does not publish the current session; use `/delta-share` for that.

The status bar shows when people are in the thread in Delta or a Delta turn is running. Pi reconnects the activity stream in the background without interrupting chat or file sync. Remote messages, comments, completed tool and shell output, and external edits appear in Pi and are available to the model on its next prompt. Tool results are read-only and expand with Pi's normal tool-output shortcut. Delta-only events such as runner setup, model changes, and context compaction are left out. Incoming items don't start a turn or get sent back to Delta, and reconnecting doesn't add another copy.

Delta shows when a Pi turn is running. Starting a new turn in the same thread takes over its running turn once Delta receives the start. If someone stops or takes over Pi's turn in Delta, Pi stops that run. Edits already made aren't undone.

When Delta is tracking edit provenance for a mounted checkout, Pi marks edits from `bash`, `edit`, and `write` with their tool call. Capture doesn't delay the tool.

If Delta saves a checkout's edits to a recovery fork, the thread shows where the edits went. Pi brings that event into the conversation without starting a turn, so you can ask the model to preview the saved edits.

Delta uploads the thread in the background. `Delta: recording` means the app accepted the destination and can record messages locally, not that the thread is already available on the server.

### End-to-end tests

From the repository root, run `DELTA_CLI=/path/to/mock-auth/delta npm run test:e2e -w pi` with a `delta-app` built with `--features mock-auth` beside the CLI. This checks upload intent and local recording with an isolated database. Set `DELTA_REMOTE_URL` to a running loopback mock-auth server to check confirmed publication and visibility as well.

### Package a release

From the repository root, run `npm run verify` and `npm run test:package -w pi`. The second command installs the packed extension into a clean Pi profile outside the checkout and checks that Pi loads it.

Run `npm run pack:release -w pi` to create the release tarball in `pi/`. Publish that tarball, not the `pi/` source directory: the tarball contains both the Pi adapter and the shared `core/` source. The npm package is still `@zed-industries/delta-pi`.
