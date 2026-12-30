# Delta plugins

These plugins integrate coding agent harnesses like Pi and Claude Code with [Delta](https://delta.dev). They record each conversation alongside changes to your Git checkout in [DeltaDB](https://delta.dev/deltadb).

Share a link to your thread with a teammate to collaborate in real time. They can follow the conversation, review edits as the agent makes them, and send prompts from their own coding agent or from Delta on the [web](https://delta.dev) or desktop.

Delta also tracks **code provenance**. With [Agent Blame](https://delta.dev/docs/agents/agent-blame), you can trace a line of code back to the tool call that changed it and read the conversation that explains why.

## Get started

- [Delta for Pi](pi/README.md) — install the extension, share your first session, and set up live recording for subagents.
- [Delta for Claude Code](https://github.com/zed-industries/delta-claude) — install the plugin from the Claude Code marketplace. The plugin lives in its own repository for now, but will later move here.

## Community integrations in development

- [Theorem](theorem/README.md) records a command-line session and its delegated tasks in separate Delta threads. Theorem maintains the integration. The guide includes a read-only check for the resulting thread tree.
