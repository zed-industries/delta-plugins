# Delta for Theorem

Theorem can record a single `exec` run as a private Delta thread. If the agent delegates work to Codex or Claude Code, each run can appear under that thread. Open a child to read its task, follow tool activity, and see the answer it returned to the parent.

**Preview.** Theorem maintains the recorder in its Rust CLI. The [public v0.1.1 build](https://github.com/Travis-Gilbert/theorem-releases/releases/tag/v0.1.1) predates these flags. The thread check below works independently with an existing Delta thread.

## Record a session

Use a Theorem build whose `theorem exec --help` lists `--delta` and `--delta-subagents`. Use [Delta CLI](https://delta.dev/docs/cli) with a recording contract range that includes 17. Set `DELTA_CLI` to the full path to the Delta executable if another program named `delta` is on your path.

```sh
delta --json thread contract
delta auth login
delta org list
```

Choose an organization ID and replace `org_example` below. Start in a disposable project with a model and both local delegation providers configured.

```sh
theorem exec --delta org_example --delta-subagents \
  "Delegate a parser review to Codex and a separate test review to Claude Code. Summarize both findings."
```

The prompt requests two delegations. The model and available tools determine which actually run. Theorem prints the parent thread ID on stderr. Each invocation starts a fresh thread. Repeating the command runs the agent again.

| Option | What goes to Delta |
| --- | --- |
| `--delta ORG_ID` | The prompt, final answer and filtered tool activity in a private thread. |
| `--delta-subagents` | Each delegated task, filtered tool activity and selected answer in its own child thread. Requires `--delta`. |
| `--delta-files` | Two-way sync for the trusted Git checkout, including eligible uncommitted files. Requires `--delta`. |

Prompts and answers can contain sensitive text. The recorder omits raw tool arguments and output. With file sync enabled, children in the same checkout share the parent's worktree. Concurrent writers or delayed tool notifications can affect edit attribution. Use a disposable checkout with a commit and a remote, and keep Theorem's data directory outside it.

## Check the children

From this repository's root, use Node.js 22.19 or later and the canonical parent thread ID printed by Theorem. The optional final argument is the expected number of direct subagents.

```sh
node theorem/check-subagents.mjs THREAD_ID 2
```

The checker calls `delta --json thread tree` and prints only a count, such as `{"directSubagents":2}`. It skips manual branches and grandchildren. A missing child, incomplete page, invalid tree or count mismatch returns a nonzero exit status. It never reads messages or changes the thread. The count alone cannot verify who produced a thread, what was uploaded or which tool changed a line.

Open the parent in Delta. Check that the two child tasks and their answers are distinct, and that each tool result appears under the right task. An interrupted child can stop independently. This preview does not join existing conversations or automatically resume a disconnected recording.

Run the checker tests without a Delta account or Theorem build.

```sh
node --test theorem/check-subagents.test.mjs
```
