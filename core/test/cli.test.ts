import { describe, expect, test } from "vitest";
import { producerId, threadId, worktreeRef } from "../ids.ts";
import { DeltaCli } from "../runtime/cli.ts";
import type { AppendRecord, ProcessOutput } from "../runtime/cli.ts";
import type { WatchUpdate } from "../thread.ts";

const THREAD = threadId("thread_1");
const PRODUCER = producerId("session_1");

function receiptLine(sequence: number, disposition: "recorded" | "duplicate" = "recorded"): string {
  return JSON.stringify({
    operation: "appended",
    thread_id: THREAD,
    sequence,
    next_sequence: sequence + 1,
    duplicate: disposition === "duplicate",
    disposition,
    turn_sequence: null,
    version: `v${sequence}`,
  });
}

function textRecord(sequence: number, text: string): AppendRecord {
  return {
    sequence,
    update: {
      sessionUpdate: "user_message",
      messageId: `m${sequence}`,
      content: [{ type: "text", text }],
    },
  };
}

function acknowledgeInput(lines: string[]): ProcessOutput {
  const receipts = lines.map((line) => receiptLine((JSON.parse(line) as { sequence: number }).sequence));
  return { tag: "exited", exitCode: 0, stdout: `${receipts.join("\n")}\n`, stderr: "" };
}

test("trusts Delta to validate the audience when reusing a thread", async () => {
  const calls: string[][] = [];
  const cli = new DeltaCli({
    source: "pi",
    producerName: "Pi",
    runProcess: async (argv) => {
      calls.push(argv);
      return {
        tag: "exited",
        exitCode: 0,
        stdout: JSON.stringify({ operation: "created", thread_id: THREAD, created: false }),
        stderr: "",
      };
    },
  });

  const result = await cli.createThread(
    PRODUCER,
    { tag: "root", publication: { organizationId: "org_example", organizationName: null, visibility: "private" } },
    new AbortController().signal,
  );
  expect(result).toEqual({ ok: true, value: THREAD });
  expect(calls).toEqual([
    [
      "delta",
      "--json",
      "thread",
      "create",
      "--source",
      "pi",
      "--external-id",
      PRODUCER,
      "--organization",
      "org_example",
      "--visibility",
      "private",
    ],
  ]);
});

test("detach waits for an already-sent attach even after its caller is cancelled", async () => {
  const calls: string[][] = [];
  const reference = worktreeRef("history#t=timeline");
  const reply = (operation: "attached" | "detached"): ProcessOutput => ({
    tag: "exited",
    exitCode: 0,
    stdout: JSON.stringify({ operation, thread_id: THREAD, reference }),
    stderr: "",
  });
  let markSent!: () => void;
  const sent = new Promise<void>((resolve) => {
    markSent = resolve;
  });
  let finishAttach!: (result: ProcessOutput) => void;
  const attaching = new Promise<ProcessOutput>((resolve) => {
    finishAttach = resolve;
  });
  const cli = new DeltaCli({
    source: "pi",
    producerName: "Pi",
    runProcess: (argv, { signal }) => {
      expect(signal).toBeUndefined();
      calls.push(argv);
      if (!argv.includes("attach")) return Promise.resolve(reply("detached"));
      markSent();
      return attaching;
    },
  });

  const controller = new AbortController();
  const attach = cli.attachWorktree(THREAD, reference, controller.signal);
  await sent;
  controller.abort();
  const detach = cli.detachWorktree(THREAD, reference, new AbortController().signal);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(calls).toEqual([["delta", "--json", "worktree", "attach", reference, "--thread", THREAD]]);

  finishAttach(reply("attached"));
  expect(await attach).toEqual({ ok: true, value: undefined });
  expect(await detach).toEqual({ ok: true, value: undefined });
  expect(calls[1]).toEqual(["delta", "--json", "worktree", "detach", reference, "--thread", THREAD]);
});

describe("DeltaCli.watchThread", () => {
  test("watches as a producer without participating and preserves terminal errors", async () => {
    const cli = new DeltaCli({
      source: "pi",
      producerName: "Pi",
      runProcess: () => {
        throw new Error("expected streaming CLI");
      },
    });
    const updates: WatchUpdate[] = [];
    const error = await cli.watchThread(
      THREAD,
      PRODUCER,
      (argv, { onLine, signal }) => {
        expect(argv).toEqual([
          "delta",
          "--json",
          "thread",
          "watch",
          THREAD,
          "--source",
          "pi",
          "--external-id",
          PRODUCER,
        ]);
        const message = { id: "m", kind: "user_message", open: false, content: { text: "Hello" } };
        const reply = { ...message, id: "a", kind: "agent_message", content: { text: "Hello to you too" } };
        const comment = {
          id: "c",
          chain: "c",
          agent: false,
          text: "Why?",
          author: { name: "Ada", user_id: "user-ada" },
          target: { kind: "transcript", quote: "Hello" },
        };
        const frames = [
          { type: "ready", thread_id: THREAD, producer: { turn: { status: "superseded", sequence: 7 } } },
          { type: "url", url: null },
          { type: "upload", upload: { state: "failed", error: { code: "failed", message: "Upload was refused" } } },
          { type: "upload", upload: { state: "future-state" } },
          { type: "item", item: { ...reply, open: true, content: { text: "Hello to" } } },
          { type: "item.append", id: reply.id, text: " you too" },
          { type: "item", item: { ...message, content: { ...message.content, routed_to: "child" } } },
          { type: "item", item: message },
          { type: "item", item: reply },
          { type: "comment", comment: { ...comment, routed_to: "child" } },
          { type: "comment", comment },
          {
            type: "comment",
            comment: {
              ...comment,
              id: "file",
              chain: "file",
              target: {
                kind: "file",
                path: "note.txt",
                worktree: "worktree#t=timeline",
                regions: [{ first_line: 42, last_line: 43, text: "Before" }],
              },
            },
          },
          {
            type: "comment",
            comment: { ...comment, id: "reply", chain: "file", after_id: "file", target: null, agent: true },
          },
          { type: "live" },
          { type: "presence", users: [{ user_id: "user", name: null }] },
          { type: "turn", state: "running", user: { name: "Ada" } },
          { type: "turn", state: "running" },
          { type: "turn", state: "idle" },
          { type: "producer.turn", status: "running", sequence: 10 },
          { type: "turn", state: "running", user: { name: "Ada" } },
          { type: "producer.turn", status: "superseded", sequence: 10 },
          { type: "turn", state: "running", user: { name: "Ada" } },
          { error: { code: "not_visible", message: "Access changed", retryable: false } },
        ];
        for (const frame of frames) {
          onLine?.(JSON.stringify(frame));
        }
        expect(signal.aborted).toBe(true);
        return { firstLine: Promise.resolve(""), exited: Promise.resolve({ tag: "aborted" }) };
      },
      new AbortController().signal,
      (update) => updates.push(update),
    );
    expect(updates).toEqual([
      { tag: "turn_superseded", sequence: 7 },
      { tag: "url", url: null },
      {
        tag: "upload",
        upload: { tag: "failed", error: { code: "failed", reason: "Upload was refused", retryable: false } },
      },
      {
        tag: "remote_message",
        message: { tag: "message", id: "m", author: { name: null, userId: null }, agent: false, text: "Hello" },
      },
      {
        tag: "remote_message",
        message: {
          tag: "message",
          id: "a",
          author: { name: null, userId: null },
          agent: true,
          text: "Hello to you too",
        },
      },
      {
        tag: "remote_message",
        message: {
          tag: "comment",
          id: "c",
          author: { name: "Ada", userId: "user-ada" },
          agent: false,
          chain: "c",
          afterId: null,
          text: "Why?",
          target: { kind: "transcript" },
          quote: "Hello",
        },
      },
      {
        tag: "remote_message",
        message: {
          tag: "comment",
          id: "file",
          author: { name: "Ada", userId: "user-ada" },
          agent: false,
          chain: "file",
          afterId: null,
          text: "Why?",
          target: { kind: "file", path: "note.txt", worktree: "worktree#t=timeline", lines: [{ first: 42, last: 43 }] },
          quote: "Before",
        },
      },
      {
        tag: "remote_message",
        message: {
          tag: "comment",
          id: "reply",
          author: { name: "Ada", userId: "user-ada" },
          agent: true,
          chain: "file",
          afterId: "file",
          text: "Why?",
          target: null,
          quote: null,
        },
      },
      { tag: "live" },
      { tag: "presence", count: 1 },
      { tag: "turn", turn: { user: "Ada" } },
      { tag: "turn", turn: { user: null } },
      { tag: "turn", turn: null },
      { tag: "turn", turn: null },
      { tag: "turn_superseded", sequence: 10 },
      { tag: "turn", turn: { user: "Ada" } },
    ]);
    expect(error).toEqual({ code: "not_visible", reason: "Access changed", retryable: false });
  });

  test("delivers completed tool results and conversation context, but not Delta-only events", async () => {
    const cli = new DeltaCli({
      source: "pi",
      producerName: "Pi",
      runProcess: () => {
        throw new Error("expected streaming CLI");
      },
    });
    const hiddenKinds = [
      "compaction",
      "runner_activity",
      "checkout_preparation",
      "change_guide",
      "change_guide_rejected",
      "harness_notice",
      "subthread_event",
      "worktrees_updated",
      "model_changed",
      "future_kind",
    ];
    const updates: WatchUpdate[] = [];
    const tool = {
      id: "tool",
      turn_id: "turn-1",
      kind: "tool_call",
      open: false,
      content: {
        title: "Edit note.txt",
        status: "completed",
        rawInput: { ignored: "internal input" },
        rawOutput: "duplicate output",
        content: [
          { type: "content", content: { type: "text", text: "Edited note.txt" } },
          { type: "diff", patch: { format: "git_patch", text: "-before\n+after" } },
          { type: "content", content: { type: "image", data: "embedded bytes" } },
          { type: "terminal", terminalId: "term" },
        ],
      },
    };
    const largeEdits = `External changes: f\n<external-edits worktree="app">\n<edited file="f">\n+${"a".repeat(12000)}
</edited>
</external-edits>
<external-edits worktree="lib">
<not-recorded-view-only>
local.txt
</not-recorded-view-only>
</external-edits>`;
    const items = [
      ...hiddenKinds.map((kind) => ({ id: kind, kind, content: { text: "Delta-only activity" } })),
      { id: "thought", kind: "agent_thought", content: { text: "Read the notes first." } },
      { id: "review", kind: "cross_agent_message", content: { sender: "Review thread", text: "No blockers found." } },
      {
        id: "session",
        kind: "session_message",
        content: { peer: "Review thread", direction: "sent", text: "Check the notes." },
      },
      { id: "edits", kind: "external_edits", content: { text: "A collaborator changed note.txt." } },
      { id: "large", kind: "external_edits", content: { text: largeEdits } },
      {
        id: "landed",
        kind: "land_result",
        content: {
          text: "Merged\nmain\nPublished the update.",
          metadata: [{ text: "main", url: "https://example.test/tree/main" }],
        },
      },
      { id: "shell", kind: "shell", content: { status: "exited", text: "Tests passed." } },
    ];
    await cli.watchThread(
      THREAD,
      PRODUCER,
      (_argv, { onLine }) => {
        for (const frame of [
          { type: "ready", thread_id: THREAD },
          ...items.map((item) => ({ type: "item", item: { ...item, open: false } })),
          { type: "item", item: { ...tool, open: true } },
          { type: "item", item: tool },
        ]) {
          onLine?.(JSON.stringify(frame));
        }
        return { firstLine: Promise.resolve(""), exited: Promise.resolve({ tag: "aborted" }) };
      },
      new AbortController().signal,
      (update) => updates.push(update),
    );

    const author = { name: null, userId: null };
    expect(updates).toEqual([
      ...[
        ["thought", "thinking", "Thinking", "Read the notes first."],
        ["review", "agent_note", 'Message from "Review thread"', "No blockers found."],
        ["session", "agent_note", 'Message to "Review thread"', "Check the notes."],
        ["edits", "external_edits", "External edits", "A collaborator changed note.txt."],
      ].map(([id, kind, label, text]) => ({
        tag: "remote_message",
        message: { tag: "transcript_item", id, author, kind, label, text },
      })),
      {
        tag: "remote_message",
        message: {
          tag: "transcript_item",
          id: "large",
          author,
          kind: "external_edits",
          label: "External edits",
          text: `${largeEdits.slice(0, 12000)}\n[Truncated: exceeds Delta's size limit]`,
          omittedViewOnlyChanges: true,
        },
      },
      {
        tag: "remote_message",
        message: {
          tag: "land_result",
          id: "landed",
          author,
          text: "Merged\nmain\nPublished the update.",
          metadata: [{ text: "main", url: "https://example.test/tree/main" }],
        },
      },
      {
        tag: "remote_message",
        message: {
          tag: "tool_output",
          id: "shell",
          author,
          kind: "shell",
          title: "",
          status: "exited",
          blocks: [{ tag: "text", text: "Tests passed." }],
        },
      },
      {
        tag: "remote_message",
        message: {
          tag: "tool_output",
          id: "tool",
          turnId: "turn-1",
          author,
          kind: "tool_call",
          title: "Edit note.txt",
          status: "completed",
          blocks: [
            { tag: "text", text: "Edited note.txt" },
            { tag: "diff", text: "-before\n+after" },
            { tag: "text", text: "[Image]" },
            { tag: "text", text: "[Terminal session]" },
          ],
        },
      },
    ]);
  });

  test("keeps joined checkouts and passes --join only on explicit joins", async () => {
    const cli = new DeltaCli({
      source: "pi",
      producerName: "Pi",
      runProcess: async () => ({ tag: "exited", exitCode: 0, stdout: "", stderr: "" }),
    });
    const calls: string[][] = [];
    const result = await cli.mountThread(
      "https://delta.dev/join/thread_abc",
      "owner-1",
      { join: true },
      (argv) => {
        calls.push(argv);
        return {
          firstLine: Promise.resolve(
            JSON.stringify({
              operation: "mounted",
              thread_id: "thread-1",
              owner: "owner-1",
              directory: "/mounts/thread-1",
              worktrees: [{ reference: "w1#t=t1", name: "repo", directory: "/mounts/thread-1/repo", state: "mounted" }],
            }),
          ),
          exited: Promise.resolve({ tag: "exited", exitCode: 1, stdout: "", stderr: "Delta restarted" }),
        };
      },
      new AbortController().signal,
    );

    expect(calls).toEqual([
      [
        "delta",
        "--json",
        "thread",
        "mount",
        "https://delta.dev/join/thread_abc",
        "--owner",
        "owner-1",
        "--join",
        "--keep-checkouts",
      ],
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.threadId).toBe("thread-1");
    expect(result.value.directory).toBe("/mounts/thread-1");
    expect(result.value.worktrees).toEqual([
      { reference: "w1#t=t1", name: "repo", directory: "/mounts/thread-1/repo" },
    ]);
    expect(await result.value.ended).toEqual({
      code: "checkout_disconnected",
      retryable: true,
      reason: "Delta restarted",
    });

    const remountCalls: string[][] = [];
    const failed = await cli.mountThread(
      "thread-1",
      "owner-1",
      { join: false },
      (argv) => {
        remountCalls.push(argv);
        const stdout = JSON.stringify({ error: { code: "not_visible", message: "No access", retryable: false } });
        return {
          firstLine: Promise.resolve(stdout),
          exited: Promise.resolve({ tag: "exited", exitCode: 1, stdout, stderr: "" }),
        };
      },
      new AbortController().signal,
    );
    expect(remountCalls).toEqual([
      ["delta", "--json", "thread", "mount", "thread-1", "--owner", "owner-1", "--keep-checkouts"],
    ]);
    expect(failed).toEqual({ ok: false, error: { code: "not_visible", reason: "No access", retryable: false } });
  });
});

describe("DeltaCli.appendRecords", () => {
  test("marks only live activity, counting tool starts separately from recorded edits", async () => {
    const tool = { sessionUpdate: "tool_call_update", toolCallId: "t" } as const;
    const reply: AppendRecord["update"] = { sessionUpdate: "agent_message", messageId: "a", content: [] };
    const records: AppendRecord[] = [
      textRecord(1, "import"),
      { sequence: 2, historical: true, update: reply },
      { sequence: 3, turnSequence: 3, update: { sessionUpdate: "state_update", state: "running" } },
      { sequence: 4, turnSequence: 3, update: textRecord(4, "prompt").update },
      { sequence: 5, turnSequence: 3, update: reply },
      { sequence: 6, turnSequence: 3, update: { ...tool, status: "in_progress" } },
      {
        sequence: 7,
        turnSequence: 3,
        update: { ...tool, status: "completed", content: [{ type: "diff", changes: [] }] },
      },
      { sequence: 8, turnSequence: 3, update: { ...tool, toolCallId: "other", status: "failed" } },
    ];
    let input = "";
    const cli = new DeltaCli({
      source: "pi",
      producerName: "Pi",
      runProcess: async (_, { stdin }) => {
        input = stdin ?? "";
        return { tag: "exited", exitCode: 0, stdout: "", stderr: "" };
      },
    });
    await cli.appendRecords(THREAD, PRODUCER, records, new AbortController().signal);
    const marker = (activity_kind: string) => ({
      delta: { work_origin: "external_agent", interaction_surface: "cli", activity_kind },
    });
    expect(
      input
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as { update: { _meta?: unknown } }).update._meta),
    ).toEqual([
      undefined,
      undefined,
      undefined,
      marker("user_message"),
      marker("agent_message"),
      marker("tool_call"),
      marker("edit"),
      undefined,
    ]);
  });

  test("escapes every control character so Delta accepts the record", async () => {
    const text = Array.from({ length: 0xa0 }, (_, code) => String.fromCharCode(code)).join("");
    const rawOutput = `echo "${text}"`;
    const records: AppendRecord[] = [
      textRecord(1, text),
      {
        sequence: 2,
        historical: true,
        update: { sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed", rawOutput },
      },
    ];
    let input = "";
    const cli = new DeltaCli({
      source: "pi",
      producerName: "Pi",
      runProcess: async (_, { stdin }) => {
        input = stdin ?? "";
        return { tag: "exited", exitCode: 0, stdout: "", stderr: "" };
      },
    });
    await cli.appendRecords(THREAD, PRODUCER, records, new AbortController().signal);

    const lines = input.split("\n");
    expect(lines.pop()).toBe("");
    expect(lines).toHaveLength(2);
    expect([...lines.join("")].filter((char) => char < " " || char === "\u007f")).toEqual([]);
    expect(JSON.parse(lines[0]!)).toMatchObject({ update: { content: [{ text }] } });
    expect(JSON.parse(lines[1]!)).toMatchObject({ update: { rawOutput } });
  });

  test("acknowledges fenced records only for the matching turn sequence", async () => {
    const records = [{ sequence: 2, update: textRecord(2, "late output").update, turnSequence: 1 }];
    const append = (turnSequence: number) => {
      const cli = new DeltaCli({
        source: "pi",
        producerName: "Pi",
        runProcess: async (_argv, { stdin }) => {
          expect(stdin).toContain('"turnSequence":1');
          return {
            tag: "exited",
            exitCode: 0,
            stdout: JSON.stringify({
              operation: "appended",
              thread_id: THREAD,
              sequence: 2,
              next_sequence: 3,
              disposition: "fenced",
              turn_sequence: turnSequence,
            }),
            stderr: "",
          };
        },
      });
      return cli.appendRecords(THREAD, PRODUCER, records, new AbortController().signal);
    };

    expect(await append(1)).toEqual({ acknowledged: 1, fencedTurns: [1], error: null });
    expect(await append(5)).toMatchObject({ acknowledged: 0, error: { retryable: true } });
  });

  test("batches multiple records into one CLI call and forwards --producer-name", async () => {
    const calls: { argv: string[]; stdin: string | undefined }[] = [];
    const cli = new DeltaCli({
      source: "pi",
      producerName: "Pi for testing",
      runProcess: async (argv, options) => {
        calls.push({ argv, stdin: options.stdin });
        return {
          tag: "exited",
          exitCode: 0,
          stdout: [receiptLine(1), receiptLine(2), receiptLine(3, "duplicate")].join("\n") + "\n",
          stderr: "",
        };
      },
    });

    const result = await cli.appendRecords(
      THREAD,
      PRODUCER,
      [textRecord(1, "one"), textRecord(2, "two"), textRecord(3, "three")],
      new AbortController().signal,
    );

    expect(result).toEqual({ acknowledged: 3, error: null });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.argv).toEqual([
      "delta",
      "--json",
      "thread",
      "append",
      THREAD,
      "--source",
      "pi",
      "--external-id",
      PRODUCER,
      "--producer-name",
      "Pi for testing",
      "--acknowledge",
      "local",
    ]);

    const lines = calls[0]!.stdin!.trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[1]!)).toEqual({
      schemaVersion: 1,
      sequence: 2,
      update: {
        sessionUpdate: "user_message",
        messageId: "m2",
        content: [{ type: "text", text: "two" }],
      },
    });
  });

  test.each([
    { limit: "record count", texts: Array<string>(150).fill("hi"), expected: [128, 22] },
    { limit: "UTF-8 bytes", texts: ["é".repeat(600_000), "é".repeat(600_000), "small"], expected: [1, 2] },
  ])("splits batches by $limit", async ({ texts, expected }) => {
    const batchSizes: number[] = [];
    const cli = new DeltaCli({
      source: "pi",
      producerName: "Pi",
      runProcess: async (_argv, options) => {
        const lines = (options.stdin ?? "").trim().split("\n");
        batchSizes.push(lines.length);
        return acknowledgeInput(lines);
      },
    });

    const records = texts.map((text, index) => textRecord(index + 1, text));
    const result = await cli.appendRecords(THREAD, PRODUCER, records, new AbortController().signal);
    expect(result).toEqual({ acknowledged: texts.length, error: null });
    expect(batchSizes).toEqual(expected);
  });

  test("reports partial acknowledged prefix before an error envelope", async () => {
    const cli = new DeltaCli({
      source: "pi",
      producerName: "Pi",
      runProcess: async () => ({
        tag: "exited",
        exitCode: 1,
        stdout:
          [
            receiptLine(1),
            receiptLine(2),
            JSON.stringify({ error: { code: "app_unavailable", retryable: true, message: "Delta restarting" } }),
          ].join("\n") + "\n",
        stderr: "delta: Delta restarting",
      }),
    });

    const result = await cli.appendRecords(
      THREAD,
      PRODUCER,
      [textRecord(1, "a"), textRecord(2, "b"), textRecord(3, "c")],
      new AbortController().signal,
    );

    expect(result).toEqual({
      acknowledged: 2,
      error: { code: "app_unavailable", retryable: true, reason: "Delta restarting" },
    });
  });

  test.each([
    { fault: "unexpected sequence", lines: [receiptLine(1), receiptLine(99)], acknowledged: 1 },
    { fault: "trailing malformed output", lines: [receiptLine(1), receiptLine(2), "{invalid"], acknowledged: 2 },
  ])("reports $fault without discarding valid receipts", async ({ lines, acknowledged }) => {
    const cli = new DeltaCli({
      source: "pi",
      producerName: "Pi",
      runProcess: async () => ({
        tag: "exited",
        exitCode: 0,
        stdout: `${lines.join("\n")}\n`,
        stderr: "",
      }),
    });

    const result = await cli.appendRecords(
      THREAD,
      PRODUCER,
      [textRecord(1, "a"), textRecord(2, "b")],
      new AbortController().signal,
    );

    expect(result).toEqual({
      acknowledged,
      error: { code: null, retryable: true, reason: "invalid Delta CLI acknowledgment" },
    });
  });

  test("stops between batches when aborted and preserves already acknowledged count", async () => {
    const controller = new AbortController();
    let calls = 0;
    const cli = new DeltaCli({
      source: "pi",
      producerName: "Pi",
      runProcess: async (_argv, options) => {
        calls += 1;
        controller.abort();
        return acknowledgeInput((options.stdin ?? "").trim().split("\n"));
      },
    });

    const records = Array.from({ length: 140 }, (_, index) => textRecord(index + 1, "ok"));
    const result = await cli.appendRecords(THREAD, PRODUCER, records, controller.signal);

    expect(calls).toBe(1);
    expect(result).toEqual({
      acknowledged: 128,
      error: { code: "aborted", retryable: true, reason: "cancelled" },
    });
  });

  test("creates recorded and watch-item forks with optional name and --no-worktrees", async () => {
    const invocations: string[][] = [];
    const cli = new DeltaCli({
      source: "pi",
      producerName: "Pi",
      runProcess: async (argv) => {
        invocations.push(argv);
        return {
          tag: "exited",
          exitCode: 0,
          stdout: JSON.stringify({ operation: "created", thread_id: "fork_1", created: true }),
          stderr: "",
        };
      },
    });

    const signal = new AbortController().signal;
    const recorded = await cli.createThread(
      PRODUCER,
      {
        tag: "fork",
        fork: {
          parentThreadId: THREAD,
          point: { tag: "recorded", after: "entry-4", externalId: producerId("parent_session") },
          withoutWorktrees: false,
          name: "Experiment",
        },
      },
      signal,
    );
    expect(recorded).toEqual({ ok: true, value: threadId("fork_1") });

    const watchItem = await cli.createThread(
      PRODUCER,
      {
        tag: "fork",
        fork: {
          parentThreadId: THREAD,
          point: { tag: "watch_item", itemId: "anchor:after" },
          withoutWorktrees: true,
          name: null,
        },
      },
      signal,
    );
    expect(watchItem).toEqual({ ok: true, value: threadId("fork_1") });

    const base = [
      "delta",
      "--json",
      "thread",
      "create",
      "--source",
      "pi",
      "--external-id",
      PRODUCER,
      "--parent",
      THREAD,
    ];
    expect(invocations).toEqual([
      [...base, "--name", "Experiment", "--fork-after", "entry-4", "--fork-external-id", "parent_session"],
      [...base, "--fork-after-item", "anchor:after", "--no-worktrees"],
    ]);
  });

  test("replays a fork's new items and comments in watch order without the inherited history", async () => {
    const cli = new DeltaCli({
      source: "pi",
      producerName: "Pi",
      runProcess: () => Promise.resolve({ tag: "exited", exitCode: 0, stdout: "", stderr: "" }),
    });
    const updates: WatchUpdate[] = [];
    const parent = threadId("parent_thread");

    await cli.watchThread(
      THREAD,
      PRODUCER,
      (_argv, { onLine }) => {
        const frames = [
          { type: "ready", thread_id: THREAD },
          { type: "url", url: "https://delta.dev/fork" },
          {
            type: "item",
            item: { id: "m1", after_id: null, kind: "user_message", open: false, content: { text: "Inherited" } },
          },
          {
            type: "item",
            item: { id: "r1", after_id: "m1", kind: "runner_activity", open: false, content: { text: "Hidden step" } },
          },
          {
            type: "item",
            item: {
              id: "origin",
              after_id: "r1",
              kind: "subthread_event",
              open: false,
              content: { event: "forked-from", thread_id: parent, text: "Forked" },
            },
          },
          {
            type: "item",
            item: { id: "m2", after_id: "origin", kind: "user_message", open: false, content: { text: "After fork" } },
          },
          {
            type: "comment",
            comment: { id: "c1", delivered_with: "m1", agent: false, text: "Inherited comment", target: null },
          },
          {
            type: "comment",
            comment: { id: "c2", delivered_with: "m2", agent: false, text: "Post-fork comment", target: null },
          },
          {
            type: "item",
            item: { id: "m3", after_id: "m2", kind: "agent_message", open: false, content: { text: "Snapshot reply" } },
          },
          {
            type: "item",
            item: { id: "removed", after_id: "m3", kind: "user_message", open: false, content: { text: "Removed" } },
          },
          { type: "remove", id: "removed" },
          { type: "live" },
          {
            type: "item",
            item: { id: "m4", after_id: "m3", kind: "agent_message", open: false, content: { text: "Live reply" } },
          },
        ];
        for (const frame of frames) {
          onLine?.(JSON.stringify(frame));
        }
        return { firstLine: Promise.resolve(""), exited: Promise.resolve({ tag: "aborted" }) };
      },
      new AbortController().signal,
      (update) => updates.push(update),
      parent,
    );

    expect(updates).toEqual([
      { tag: "url", url: "https://delta.dev/fork" },
      {
        tag: "remote_message",
        message: { tag: "message", id: "m2", author: { name: null, userId: null }, agent: false, text: "After fork" },
      },
      {
        tag: "remote_message",
        message: {
          tag: "comment",
          id: "c2",
          deliveredWith: "m2",
          author: { name: null, userId: null },
          agent: false,
          chain: null,
          afterId: null,
          text: "Post-fork comment",
          target: null,
          quote: null,
        },
      },
      {
        tag: "remote_message",
        message: {
          tag: "message",
          id: "m3",
          author: { name: null, userId: null },
          agent: true,
          text: "Snapshot reply",
        },
      },
      { tag: "live" },
      {
        tag: "remote_message",
        message: { tag: "message", id: "m4", author: { name: null, userId: null }, agent: true, text: "Live reply" },
      },
    ]);
  });

  test("bounds oversized records below Delta's 16 MiB JSONL limit", async () => {
    const lines: string[] = [];
    const cli = new DeltaCli({
      source: "pi",
      producerName: "Pi",
      runProcess: async (_argv, options) => {
        const batch = (options.stdin ?? "").trim().split("\n");
        lines.push(...batch);
        return acknowledgeInput(batch);
      },
    });

    const hugeImage: AppendRecord = {
      sequence: 1,
      update: {
        sessionUpdate: "user_message",
        messageId: "m1",
        content: [{ type: "image", data: "A".repeat(16 * 1024 * 1024), mimeType: "image/png" }],
      },
    };
    const hugeTool: AppendRecord = {
      sequence: 2,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        name: "bash",
        title: "cat big.log",
        kind: "execute",
        status: "completed",
        rawInput: { blob: "B".repeat(16 * 1024 * 1024) },
        content: [{ type: "content", content: { type: "text", text: "C".repeat(16 * 1024 * 1024) } }],
      },
    };

    const result = await cli.appendRecords(THREAD, PRODUCER, [hugeImage, hugeTool], new AbortController().signal);
    expect(result).toEqual({ acknowledged: 2, error: null });

    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(Buffer.byteLength(`${line}\n`)).toBeLessThanOrEqual(15 * 1024 * 1024);
    }

    const first = JSON.parse(lines[0]!) as { update: { content: { type: string; text?: string }[] } };
    expect(first.update.content).toEqual([{ type: "text", text: "[Image omitted: exceeds Delta's size limit]" }]);

    const second = JSON.parse(lines[1]!) as {
      update: { rawInput?: unknown; content: { content: { text: string } }[] };
    };
    expect(second.update.rawInput).toBeUndefined();
    expect(second.update.content[0]!.content.text).toContain("[Truncated: exceeds Delta's size limit]");
  });
});
