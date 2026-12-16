# Delta for Pi

[Delta](https://delta.dev) gives every agent thread a URL. This plugin records your [Pi](https://pi.dev) conversation alongside changes to your Git checkout in [DeltaDB](https://delta.dev/deltadb). Teammates can join a shared thread in Pi, in another supported agent harness like [Claude Code](https://github.com/zed-industries/delta-claude), or in Delta on the [web](https://delta.dev) or desktop.

[Command reference](#command-reference)

## Get started

With [Pi](https://pi.dev) installed, run this in your terminal:

```sh
pi install npm:@zed-industries/delta-pi
```

**Optional:** To use a specific Delta CLI, set `DELTA_CLI` to the path of the executable before starting Pi. This skips automatic discovery and installation.

Start Pi in your project, or run `/reload` in an open Pi session.

### Share your first session

1. Run `/delta-share` in Pi. If needed, Pi installs the Delta app and CLI and offers to sign you in through your browser. On Windows, Pi asks before running the installer.
2. Choose a Delta organization. Select **Just me** to try it privately, or share with members of that organization.
3. Keep prompting Pi as usual. Once the thread is available, click **Copy link** in the status bar or run `/delta-link`.

If you shared with your whole organization, any member can open the link. If you chose **Just me**, only you and people you invite can open it. Sending the link doesn't grant access on its own.

### Invite people by email

Run `/delta-share ada@example.com` or choose **Invite by email** when sharing a new session. Separate multiple addresses with spaces, commas, or semicolons. Choose the organization that will store the session. Delta creates a private thread and invites only the people you named. Invitees can edit the thread and its synced files.

On an existing thread, `/delta-share ada@example.com bo@example.com` adds people without changing who already has access. It doesn't create a new thread or resume paused syncing. Pi reports the result for each address. If you pause syncing or restart Pi before you see the result, you can run the command again.

### What gets shared?

`/delta-share` syncs the entire saved conversation, including earlier messages, other branches, and [linked subagent conversations](#record-subagents-live). If you started Pi in a Git repository, Delta also syncs its files, including uncommitted changes. Outside Git, only the conversation syncs.

The conversation includes tool calls and their output, which can show content from files that aren't synced. Share the thread with people you trust with that information.

## Work together

### Join a teammate's thread

In Pi, run `/delta-join <link-or-thread-id>` when your current turn is finished. Pi opens a new session with the thread's conversation and checks out its files in a separate directory. Your previous Pi session stays available to resume.

You can scroll through the full imported history in Pi. The Delta extension limits how much history it sends to the model up front, but the model can access the full conversation on demand through Delta.

The checkout is separate from your existing project folder, but **edits sync back to the shared thread**. If the thread has multiple repositories, Pi starts in their containing directory.

### Exchange messages and edits

The Delta status bar in Pi shows sync progress and activity in the thread. Messages, comments, completed tool and shell output, and file changes from Delta appear in Pi. The model can use this context on your next prompt. Incoming messages don't start a Pi turn or rerun tools.

Only one turn can run in a given Delta thread at a time. Starting a turn in Delta can stop a running Pi turn, and vice versa. Stopping a turn doesn't undo edits already made.

### Branch a conversation

Delta supports Pi's `/tree`, `/fork`, and `/clone` commands. Each new direction appears as a subthread in Delta, so you can explore an alternative without interrupting the original conversation.

Use `/tree` to try a different approach **in the same Pi session**. You can browse freely. Delta creates a subthread only when you send a prompt from an earlier point. Return to the latest message on any branch to pick up where you left off.

To continue **in a new Pi session**, use `/fork` or `/clone`. Delta creates the subthread as soon as the fork point has synced, without waiting for another prompt.

Both options branch the conversation, not your files. If you use the same checkout, edits made on either branch are visible to both.

**Limitation:** If Delta can't find the message you branched from, the branch is not synced. This can happen when you branch from a message a subagent inherited from its parent.

## File synchronization

Delta syncs the working copy of a Git repository, called a **worktree** in Delta. The repository needs at least one commit and a Git remote. Pi must trust the project. If Delta can't sync the files, conversation sync can still work.

With [Agent Blame](https://delta.dev/docs/agents/agent-blame), you can trace a line of code back to the `bash`, `edit`, or `write` call that changed it. Edits made before sync connects may not have a matching tool call.

Ask Pi why a change was made, or run `/skill:delta-threads` with a question or a Delta thread link. The bundled skill helps Pi look up earlier conversations with the Delta CLI, even if you haven't shared your current session.

### Work across repositories

If you started Pi in `web` and need to work on `api` too, add it to the same thread:

```text
/delta-attach ../api
```

Pi stays in `web` and Delta syncs both repositories. To stop syncing `api`, run `/delta-detach api`. Your local files stay in place.

Run `/delta-detach` without arguments to list checkouts. Use a full path if two have the same name.

### Pause and resume

Run `/delta-pause` to keep working locally. When you run `/delta-resume`, Delta catches up on the conversation and file changes from the pause. For work you'd like to keep private, start a separate unshared session.

## Configure new sessions

Run `/delta-setup` in a trusted Git repository to choose what happens when you start a new Pi session there:

| Mode | Behavior |
| --- | --- |
| `manual` (default) | Wait for `/delta-share`. |
| `private` | Sync the conversation and files to Delta for you only. |
| `organization` | Sync the conversation and files for members of the selected organization. |

Setup doesn't share the current session. It writes `.delta/settings.json` and adds the path to Git's local exclude file. If the file is already tracked, Git still tracks it. Here's an example that saves new sessions privately:

```json
{
  "threads": {
    "mode": "private",
    "organization": "org_123"
  }
}
```

Replace `org_123` with your organization ID from `delta org list`, or use `/delta-setup` to pick it by name. When a repository specifies an organization, Delta can only attach its files to threads in that organization, even in `manual` mode. This check applies to each repository separately.

### Use Pi non-interactively

Sign in first with `delta auth login` in your terminal or `/delta-login` in an interactive Pi session. Background sync and non-interactive sessions never install Delta or open a browser for sign-in.

Pass the organization and visibility directly to `/delta-share`. Add `--yes` (or `-y`) to approve the whole-session confirmation when sharing from a branch:

```text
/delta-share org_123 private --yes
/delta-share org_123 private ada@example.com --yes
```

Replace `private` with `organization` to share with the organization. `--yes` doesn't change the scope of sharing or skip sign-in or repository policy checks.

## Record subagents live

If you use [pi-subagents](https://www.npmjs.com/package/pi-subagents), Delta syncs each local subagent's conversation to a subthread under the branch that launched it. A fresh subagent starts with an empty conversation. A subagent with forked context inherits the conversation up to its fork point.

| How the subagent runs | What syncs |
| --- | --- |
| Without the Delta extension | After the run finishes, Delta imports the saved conversation and its branches, but not file changes from an isolated checkout. |
| With the Delta extension | The conversation and eligible files sync as the subagent works. When resumed, it can pick up messages from its Delta thread. |

As of `pi-subagents` 0.90.0, **foreground subagents don't automatically load the parent's extensions**. Background subagents normally load installed extensions unless their configuration restricts them.

To enable live recording by default, add the path to your installed Delta extension to `~/.pi/agent/settings.json`. Keep your existing settings and extension entries. For the default `pi install` location, use:

```json
{
  "subagents": {
    "defaultSubagentOnlyExtensions": ["~/.pi/agent/npm/node_modules/@zed-industries/delta-pi"]
  }
}
```

An agent's own `subagentOnlyExtensions` list **replaces** the default. To add Delta to that list, or enable it for just one agent instead, edit the YAML at the top of its definition, for example `~/.pi/agent/agents/scout.md`:

```yaml
subagentOnlyExtensions:
  - ~/.pi/agent/npm/node_modules/@zed-industries/delta-pi
```

Restart Pi and launch the agent from a synced session. Its messages should appear in Delta before it finishes. If you see `scout syncs on exit`, check whether `scout` has its own extension list.

### Where subagent edits go

If a subagent works in your checkout, its edits sync with yours. If it works in an **isolated checkout**, enable live recording to sync its edits to a separate Delta worktree. Use Pi to merge them into your checkout.

## Troubleshooting

| What you see | What to do |
| --- | --- |
| `Uploading` or no link yet | Delta uploads in the background. Keep working in Pi and wait for `/delta-link` to become available. |
| `Syncing (conversation)` or `Files not syncing` | Check that Pi trusts the project, the repository has a commit and remote, and its organization matches the thread. After fixing the problem, run `/delta-attach .` in the original project. |
| `Retrying` | Pi reconnects automatically after interruptions, including a Delta restart. You can keep prompting Pi. If sync stops, check the notice for the cause. |
| Delta saved your edits in a recovery fork | Both your checkout and the shared worktree changed while disconnected. Delta restored the shared files in your checkout. Ask Pi to preview your saved edits before deciding whether to merge them. |
| The session is open in another Pi window | Only one local process can sync a saved session at a time. Close the first window and reopen the session, or use `/clone` to work separately. |
| Pi started with `--no-session` | Start Pi with history enabled. Delta needs a saved session to resume syncing. |

### Where are the checkouts from a joined session?

When you leave a joined session, Delta normally uploads your changes and removes its temporary checkouts in the background. Some checkouts may be left on disk if you paused sync, Pi crashed, or an upload failed.

Run `delta worktree list` in your terminal and look under `MANAGED CHECKOUT` for the paths. If you already have a local copy of the repository, these checkouts may be under `.delta/worktrees/` in that repository.

## Command reference

| Command | Description |
| --- | --- |
| [`/delta-share [<email>…]`](#share-your-first-session) | Share the current session and its files or [invite people by email](#invite-people-by-email). |
| [`/delta-link`](#share-your-first-session) | Copy the link to the current thread. |
| [`/delta-join <link-or-thread-id>`](#join-a-teammates-thread) | Join a thread in a new Pi session. |
| [`/delta-pause`](#pause-and-resume) | Pause synchronization. |
| [`/delta-resume`](#pause-and-resume) | Resume synchronization and catch up. |
| [`/delta-attach <path>`](#work-across-repositories) | Add a Git repository to the thread. |
| [`/delta-detach [name-or-path]`](#work-across-repositories) | List attached repositories or remove one without deleting local files. |
| [`/delta-setup`](#configure-new-sessions) | Configure automatic synchronization for the current repository. |
| [`/delta-login`](#use-pi-non-interactively) | Sign in to Delta without sharing a session. |
| `/delta-logout` | Sign out of Delta and remove saved credentials for **all sessions using the app**. To pause just this session, use [`/delta-pause`](#pause-and-resume). |
| `/delta-update` | Update the Delta app and CLI. To update the Pi extension instead, run `pi update npm:@zed-industries/delta-pi` in your terminal. |

## Development

### Run the extension from source

With Node.js 22.19 or later and [Pi](https://pi.dev) installed, start in the root of the [delta-plugins repository](https://github.com/zed-industries/delta-plugins):

```sh
npm ci
repo="$PWD"
cd /path/to/your/project
pi -ne -e "$repo/pi"
```

### Run tests

Run the following commands from the repository root. Use `npm test -w pi` for the extension's unit tests or `npm test -w core` for the shared core.

For end-to-end tests, build `delta` and `delta-app` with `--features mock-auth` and keep the two executables in the same directory:

```sh
DELTA_CLI=/path/to/mock-auth/delta npm run test:e2e -w pi
```

The tests use an isolated database to check local recording and whether the extension requests an upload. To check that threads are published with the intended visibility, set `DELTA_REMOTE_URL` to the address of a local mock-auth server on the loopback interface.

### Package a release

From the repository root, run `npm run verify` and `npm run test:package -w pi`. The second command installs the packed extension into a clean Pi profile outside the checkout and checks that Pi loads it.

Run `npm run pack:release -w pi` to create the release tarball in `pi/`. Publish that tarball, not the `pi/` source directory: the tarball contains both the Pi adapter and the shared `core/` source.

## License

Copyright (C) 2026 Zed Industries.

Licensed under the GNU Affero General Public License, version 3 only (`AGPL-3.0-only`). See [LICENSE](LICENSE).
