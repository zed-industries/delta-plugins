# Delta plugins

[Delta](https://delta.dev) plugins give every agent thread a URL and record the conversation alongside changes to your Git checkout in [DeltaDB](https://delta.dev/deltadb).

Share the link with a teammate to collaborate in real time. They can follow the conversation, review edits as the agent makes them, and send prompts from their own coding agent or from Delta on the [web](https://delta.dev) or desktop.

Delta also tracks **code provenance**. With [Agent Blame](https://delta.dev/docs/agents/agent-blame), you can trace a line of code back to the tool call that changed it and read the conversation that explains why.

## Get started

- [Delta for Pi](pi/README.md) — install the extension, share your first session, and set up live recording for subagents.
- [Delta for Claude Code](https://github.com/zed-industries/delta-claude) — install the plugin from the Claude Code marketplace.

## Development

The [shared TypeScript core](core/) manages thread synchronization, worktree attachments, and communication with the Delta CLI. Each plugin translates its agent harness's session history and live events into Delta records and provides commands and status updates in the harness.

With Node.js 22.19 or later, run these commands from the repository root to install dependencies and check all workspaces:

```sh
npm ci
npm run verify
```

`npm run verify` checks formatting, types, and lint rules, then runs the unit tests. See each plugin's README for instructions on running it from source, testing it end to end, and packaging a release.
