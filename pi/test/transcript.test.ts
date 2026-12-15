import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { RecordingUpdate } from "../../core/runtime/cli.ts";
import type { RecordingCursor } from "../../core/thread.ts";
import { advanceCursor, readTurnEntry, sequenceEntries, translateEntries, TURN_ENTRY } from "../pi/transcript.ts";
import type { TurnEntry } from "../pi/transcript.ts";

type BashExecutionMessage = Extract<Extract<SessionEntry, { type: "message" }>["message"], { role: "bashExecution" }>;

const CWD = "/workspace/repo";
const VALID_PNG_BASE64 = "iVBORw0KGgo=";

function baseEntry(id: string) {
  return { id, parentId: null, timestamp: "2026-01-01T00:00:00.000Z" };
}

function userEntry(id: string, content: UserMessage["content"]): SessionEntry {
  return {
    ...baseEntry(id),
    type: "message",
    message: { role: "user", content, timestamp: 1 },
  };
}

function marker(id: string, data: TurnEntry | { tag: "finish"; id: string; aborted: boolean }): SessionEntry {
  return { ...baseEntry(id), type: "custom", customType: TURN_ENTRY, data };
}

function assistantEntry(id: string, content: AssistantMessage["content"]): SessionEntry {
  return {
    ...baseEntry(id),
    type: "message",
    message: fauxAssistantMessage(content, { timestamp: 2 }),
  };
}

function toolResultEntry(
  id: string,
  overrides: Partial<ToolResultMessage> & Pick<ToolResultMessage, "toolCallId" | "toolName">,
): SessionEntry {
  return {
    ...baseEntry(id),
    type: "message",
    message: {
      role: "toolResult",
      content: [],
      isError: false,
      timestamp: 3,
      ...overrides,
    },
  };
}

function bashEntry(id: string, overrides: Partial<BashExecutionMessage>): SessionEntry {
  return {
    ...baseEntry(id),
    type: "message",
    message: {
      role: "bashExecution",
      command: "echo hi",
      output: "hi",
      exitCode: 0,
      cancelled: false,
      truncated: false,
      timestamp: 4,
      ...overrides,
    },
  };
}

describe("translateEntries", () => {
  test.each(["", "Check this change"])(
    "records a personal skill command and its arguments (%s), not its expansion",
    (args) => {
      const block = '<skill name="personal-review" location="/private/SKILL.md">\nPersonal instructions\n</skill>';
      const prompt = userEntry("prompt", args ? `${block}\n\n${args}` : block);
      const text = args ? `/skill:personal-review ${args}` : "/skill:personal-review";
      expect(translateEntries([prompt], 0, CWD, { titleFromPrompt: true })).toEqual([
        {
          entryId: "prompt",
          updates: [
            { sessionUpdate: "user_message", messageId: "prompt", content: [{ type: "text", text }] },
            { sessionUpdate: "session_info_update", title: text },
          ],
        },
      ]);
    },
  );

  test("a subagent's routing IDs never replace a deliberate rename", () => {
    const name = (id: string, name: string): SessionEntry => ({ ...baseEntry(id), type: "session_info", name });
    const entries = [
      name("initial", "subagent-worker-77781cdc-0e1f-4fde-9cc8-aa0db8c9b83d-1"),
      name("rename", "subagent-parser-investigation"),
      name("revived", "subagent-worker-14391775-6bdc-4c8b-82da-54eac84570ec-1"),
    ];
    expect(translateEntries(entries, 0, CWD, { subagent: "worker" }).map((e) => e.entryId)).toEqual(["rename"]);
    expect(translateEntries(entries, 0, CWD)).toHaveLength(3);
  });

  test("uses the first prompt as a session title without changing its records after a rename", () => {
    const prompt = userEntry("prompt", [{ type: "text", text: `\n  Fix  ${"x".repeat(73)}😀 more\nIgnored` }]);
    const entries = [marker("start", { tag: "start", id: "turn" }), prompt, userEntry("later", "Follow up")];
    const rename: SessionEntry = { ...baseEntry("name"), type: "session_info", name: "Explicit name" };
    const translate = (history: SessionEntry[], start = 0) =>
      translateEntries(history, start, CWD, { titleFromPrompt: true });
    const initial = translate(entries);
    expect(initial[1]?.updates.at(-1)).toEqual({
      sessionUpdate: "session_info_update",
      title: `Fix ${"x".repeat(73)}😀…`,
    });

    const cursor = { entryId: "start", sequence: 2, turn: { id: "turn", sequence: 1 } };
    const { records } = sequenceEntries(initial.slice(1), cursor);
    expect(records[0]?.turnSequence).toBe(1);
    expect(records[1]).toEqual({ sequence: 3, completesEntryId: "prompt", update: initial[1]?.updates.at(-1) });
    expect(advanceCursor(cursor, records, 1)).toBe(cursor);
    expect(translate([...entries, rename])).toEqual([
      ...initial,
      { entryId: "name", updates: [{ sessionUpdate: "session_info_update", title: "Explicit name" }] },
    ]);
    expect(translate(entries, 2)[0]?.updates.map(({ sessionUpdate }) => sessionUpdate)).toEqual(["user_message"]);
  });

  test("does not derive a title when an explicit name precedes the first prompt", () => {
    const entries: SessionEntry[] = [
      { ...baseEntry("name"), type: "session_info", name: "Explicit name" },
      userEntry("prompt", "First prompt"),
    ];
    expect(translateEntries(entries, 0, CWD, { titleFromPrompt: true })).toEqual(translateEntries(entries, 0, CWD));
  });

  test("translates user text, images, and falls back on malformed base64", () => {
    const entries: SessionEntry[] = [
      userEntry("u-blank", "   \n\t  "),
      userEntry("u-multi", [
        { type: "text", text: "Look at this:" },
        { type: "image", data: VALID_PNG_BASE64, mimeType: "image/png" },
        { type: "image", data: "not!", mimeType: "image/png" },
        { type: "image", data: "YR==", mimeType: "image/png" },
      ]),
    ];

    expect(translateEntries(entries, 0, CWD)).toEqual([
      {
        entryId: "u-multi",
        updates: [
          {
            sessionUpdate: "user_message",
            messageId: "u-multi",
            content: [
              { type: "text", text: "Look at this:" },
              { type: "image", data: VALID_PNG_BASE64, mimeType: "image/png" },
              { type: "text", text: "[Image attachment could not be recorded]" },
              { type: "text", text: "[Image attachment could not be recorded]" },
            ],
          },
        ],
      },
    ]);
  });

  test("preserves ordering across thinking, redacted thinking, text, and tool calls", () => {
    const tools = [
      {
        call: fauxToolCall("read", { path: "@src/app.ts", offset: 10, limit: 20 }, { id: "call-read" }),
        title: "Read src/app.ts (10 - 29)",
        kind: "read",
        locations: [{ path: `${CWD}/src/app.ts`, line: 10 }],
      },
      { call: fauxToolCall("bash", { command: "npm test" }, { id: "call-bash" }), title: "npm test", kind: "execute" },
      {
        call: fauxToolCall("grep", { pattern: "foo", path: "src", ignoreCase: true }, { id: "call-grep" }),
        title: 'grep -i "foo" src',
        kind: "search",
      },
      {
        call: fauxToolCall("find", { pattern: "*.ts", path: "src" }, { id: "call-find" }),
        title: "Find `src` `*.ts`",
        kind: "search",
      },
      { call: fauxToolCall("ls", {}, { id: "call-ls" }), title: "List .", kind: "read" },
      {
        call: fauxToolCall("mcp__linear__list_issues", { query: "bug" }, { id: "call-mcp" }),
        title: "linear: list_issues",
        kind: "search",
      },
      {
        call: fauxToolCall("delete_file", { file_path: "old.ts" }, { id: "call-custom" }),
        title: "delete_file",
        kind: "delete",
        locations: [{ path: `${CWD}/old.ts` }],
      },
    ];
    const entries: SessionEntry[] = [
      assistantEntry("a1", [
        { type: "thinking", thinking: "Step 1: inspect the file." },
        { type: "thinking", thinking: "", redacted: true, thinkingSignature: "opaque" },
        { type: "thinking", thinking: "   " },
        { type: "text", text: "Checking the file." },
        ...tools.map(({ call }) => call),
        { type: "text", text: "All queued." },
      ]),
    ];

    expect(translateEntries(entries, 0, CWD)).toEqual([
      {
        entryId: "a1",
        updates: [
          {
            sessionUpdate: "agent_thought",
            messageId: "a1:thought:0",
            content: [{ type: "text", text: "Step 1: inspect the file." }],
          },
          {
            sessionUpdate: "agent_thought",
            messageId: "a1:thought:1",
            content: [{ type: "text", text: "[redacted thinking]" }],
          },
          {
            sessionUpdate: "agent_message",
            messageId: "a1:message:3",
            content: [{ type: "text", text: "Checking the file." }],
          },
          ...tools.map(({ call, ...presentation }) => ({
            sessionUpdate: "tool_call_update",
            toolCallId: call.id,
            name: call.name,
            status: "in_progress",
            rawInput: call.arguments,
            ...presentation,
          })),
          {
            sessionUpdate: "agent_message",
            messageId: "a1:message:11",
            content: [{ type: "text", text: "All queued." }],
          },
        ],
      },
    ]);
  });

  test("records edit diffs from the result alone, preserving whitespace in the path", () => {
    const path = "src/app\told.ts ";
    const patch = `--- ${path}\n+++ ${path}\n@@ -1,2 +1,2 @@\n-old\n+new\n`;
    const entries: SessionEntry[] = [
      toolResultEntry("r1", {
        toolCallId: "call-edit",
        toolName: "edit",
        content: [{ type: "text", text: `Successfully replaced 1 block(s) in ${path}.` }],
        details: { diff: "", patch, firstChangedLine: 1 },
      }),
      toolResultEntry("r2", {
        toolCallId: "call-read-img",
        toolName: "read",
        content: [
          { type: "text", text: "Read image file [image/png]" },
          { type: "image", data: VALID_PNG_BASE64, mimeType: "image/png" },
        ],
      }),
      toolResultEntry("r3", {
        toolCallId: "call-bash-fail",
        toolName: "bash",
        content: [],
        isError: true,
      }),
    ];

    expect(translateEntries(entries, 0, CWD)).toEqual([
      {
        entryId: "r1",
        updates: [
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "call-edit",
            status: "completed",
            content: [
              {
                type: "diff",
                changes: [{ operation: "modify", path: `${CWD}/${path}` }],
                patch: { format: "git_patch", text: "@@ -1,2 +1,2 @@\n-old\n+new\n" },
              },
            ],
            locations: [{ path: `${CWD}/${path}`, line: 1 }],
            rawOutput: null,
          },
        ],
      },
      {
        entryId: "r2",
        updates: [
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "call-read-img",
            status: "completed",
            content: [
              { type: "content", content: { type: "text", text: "Read image file [image/png]" } },
              { type: "content", content: { type: "image", data: VALID_PNG_BASE64, mimeType: "image/png" } },
            ],
          },
        ],
      },
      {
        entryId: "r3",
        updates: [
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "call-bash-fail",
            status: "failed",
            content: [],
          },
        ],
      },
    ]);
  });

  test("handles bashExecution, displayed custom_message, session_info, and skips non-transcript entries", () => {
    const entries: SessionEntry[] = [
      { ...baseEntry("m1"), type: "model_change", provider: "anthropic", modelId: "claude" },
      bashEntry("b-excluded", { command: "env", output: "SECRET=1", excludeFromContext: true }),
      bashEntry("b-included", { command: "echo `hi`", output: "```\nfoo\n```", exitCode: 2 }),
      { ...baseEntry("c-hidden"), type: "custom_message", customType: "ext", content: "secret", display: false },
      { ...baseEntry("c-shown"), type: "custom_message", customType: "ext", content: "Visible notice", display: true },
      { ...baseEntry("info-blank"), type: "session_info", name: "   " },
      { ...baseEntry("info-set"), type: "session_info", name: "  Refactor\n  auth  " },
      { ...baseEntry("info-long"), type: "session_info", name: `${"a".repeat(198)}😀tail` },
      {
        ...baseEntry("compact"),
        type: "compaction",
        summary: "summary",
        firstKeptEntryId: "b-included",
        tokensBefore: 1000,
      },
    ];

    expect(translateEntries(entries, 0, CWD)).toEqual([
      {
        entryId: "b-included",
        updates: [
          {
            sessionUpdate: "user_message",
            messageId: "b-included",
            content: [
              {
                type: "text",
                text: "Ran `` echo `hi` ``\n\n````\n```\nfoo\n```\n````\n\nCommand exited with code 2",
              },
            ],
          },
        ],
      },
      {
        entryId: "c-shown",
        updates: [
          {
            sessionUpdate: "user_message",
            messageId: "c-shown",
            content: [{ type: "text", text: "Visible notice" }],
          },
        ],
      },
      {
        entryId: "info-set",
        updates: [{ sessionUpdate: "session_info_update", title: "Refactor auth" }],
      },
      {
        entryId: "info-long",
        updates: [{ sessionUpdate: "session_info_update", title: `${"a".repeat(198)}…` }],
      },
    ]);
  });
});

describe("sequenceEntries and advanceCursor", () => {
  test.each([
    [null, { sessionUpdate: "state_update", state: "idle" }],
    ["max_tokens", { sessionUpdate: "state_update", state: "idle", stopReason: "max_tokens" }],
    [
      "error",
      {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "error",
        error: { code: -32603, message: "External producer reported an error" },
      },
    ],
  ] as const)("records the saved turn finish reason %s", (stopReason, update) => {
    const cursor: RecordingCursor = { entryId: "start", sequence: 2, turn: { id: "run", sequence: 1 } };
    const entries = [marker("finish", { tag: "finish", id: "run", stopReason })];
    expect(sequenceEntries(translateEntries(entries, 0, CWD), cursor).records).toEqual([
      { sequence: 2, turnSequence: 1, completesEntryId: "finish", update },
    ]);
  });

  test("a live claim survives finishing, restart and partial receipts; a later finished turn stays historical", () => {
    const entries = [
      userEntry("before", "before any turn"),
      marker("one-start", { tag: "start", id: "one" }),
      assistantEntry("one-reply", [{ type: "text", text: "late output" }]),
      marker("one-finish", { tag: "finish", id: "one", aborted: true }),
      marker("two-start", { tag: "start", id: "two" }),
      assistantEntry("two-reply", [{ type: "text", text: "second reply" }]),
      marker("two-finish", { tag: "finish", id: "two", aborted: true }),
      userEntry("after", "unscoped again"),
    ];
    const plan = (cursor: RecordingCursor, liveTurnId: string | null = null) =>
      sequenceEntries(
        translateEntries(
          liveTurnId ? entries.slice(0, 3) : entries,
          entries.findIndex(({ id }) => id === cursor.entryId) + 1,
          CWD,
        ),
        cursor,
        liveTurnId,
      );
    const initial: RecordingCursor = { entryId: null, sequence: 1 };
    const first = plan(initial);
    expect(first.needsAnotherPass).toBe(true);
    expect(first.records.map(({ sequence, turnSequence }) => [sequence, turnSequence])).toEqual([[1, undefined]]);
    const claimOne = plan(advanceCursor(initial, first.records, 1), "one").claim;
    if (claimOne === undefined) throw new Error("expected the first turn's claim");

    const one = plan(claimOne);
    expect(one.needsAnotherPass).toBe(true);
    expect(one.records.map(({ sequence, turnSequence }) => [sequence, turnSequence])).toEqual([
      [2, 2],
      [3, 2],
      [4, 2],
    ]);
    expect(plan(structuredClone(claimOne)).records).toEqual(one.records);
    for (let count = 0; count < one.records.length; count++) {
      expect(plan(advanceCursor(claimOne, one.records, count)).records).toEqual(one.records.slice(count));
    }

    const claimTwo = plan(advanceCursor(claimOne, one.records, one.records.length)).claim;
    expect(claimTwo).toEqual({ entryId: "two-start", sequence: 5 });
    if (claimTwo === undefined) throw new Error("expected to skip the second start");
    const two = plan(claimTwo);
    expect(two.needsAnotherPass).toBe(false);
    expect(two.records.map(({ sequence, turnSequence, historical }) => [sequence, turnSequence, historical])).toEqual([
      [5, undefined, true],
      [6, undefined, undefined],
    ]);
  });

  test("a lost historical receipt replays the same payload when a live writer takes over", () => {
    fc.assert(
      fc.property(fc.array(fc.string({ minLength: 1 }), { minLength: 1, maxLength: 8 }), fc.nat(), (prompts, lost) => {
        const entries = [
          marker("start", { tag: "start", id: "run" }),
          ...prompts.map((text, i) => userEntry(`p${i}`, `prompt ${text}`)),
          marker("finish", { tag: "finish", id: "run", stopReason: "end_turn" }),
        ];
        let cursor: RecordingCursor = { entryId: null, sequence: 1 };
        const plan = (liveTurnId: string | null) =>
          sequenceEntries(
            translateEntries(entries, entries.findIndex((e) => e.id === cursor.entryId) + 1, CWD),
            cursor,
            liveTurnId,
          );
        const initial = plan(null);
        if (initial.claim) {
          cursor = structuredClone(initial.claim);
        }
        const sent = plan(null).records;
        expect(sent).toHaveLength(prompts.length);
        const count = lost % sent.length;
        cursor = structuredClone(advanceCursor(cursor, sent, count));
        expect(plan("run").records).toEqual(sent.slice(count));
      }),
    );
  });

  test("an interrupted start is historical even without a finish marker", () => {
    const entries = [marker("start", { tag: "start", id: "turn" }), userEntry("prompt", "prompt")];
    const { records, claim } = sequenceEntries(translateEntries(entries, 0, CWD), { entryId: null, sequence: 1 });
    expect(claim).toEqual({ entryId: "start", sequence: 1 });
    expect(records).toEqual([]);
  });

  test("only claims the executing turn and preserves that decision across partial catch-up", () => {
    const turnArb = fc.record({ scoped: fc.boolean(), replies: fc.integer({ min: 0, max: 3 }) });
    const passArb = fc.record({ saved: fc.nat(), acknowledged: fc.integer({ min: 0, max: 6 }) });

    fc.assert(
      fc.property(
        fc.array(turnArb, { minLength: 1, maxLength: 6 }),
        fc.array(passArb, { maxLength: 30 }),
        (turns, passes) => {
          // Each Pi run saves a start, its prompt and replies, then a finish; an
          // unscoped turn models a prompt saved outside a run.
          const entries: SessionEntry[] = [];
          const expectedTurn = new Map<string, string | null>();
          turns.forEach(({ scoped, replies }, t) => {
            const id = `t${t}`;
            const replyEntries = Array.from({ length: replies }, (_, r) => {
              expectedTurn.set(`reply ${t}-${r}`, scoped ? id : null);
              return assistantEntry(`${id}-reply${r}`, [{ type: "text", text: `reply ${t}-${r}` }]);
            });
            const run = [userEntry(`${id}-prompt`, `prompt ${t}`), ...replyEntries];
            entries.push(
              ...(scoped
                ? [
                    marker(`${id}-start`, { tag: "start", id }),
                    ...run,
                    marker(`${id}-finish`, { tag: "finish", id, aborted: false }),
                  ]
                : run),
            );
          });

          const delivered = new Map<number, string>();
          const claims = new Map<string, number>();
          let cursor: RecordingCursor = { entryId: null, sequence: 1 };
          let saved = 0;

          function pass(savedCount: number, acknowledged: number): void {
            const visible = entries.slice(0, savedCount);
            const lastMarker = visible
              .map(readTurnEntry)
              .filter((turn) => turn !== null)
              .at(-1);
            const liveTurnId = lastMarker?.tag === "start" ? lastMarker.id : null;
            for (;;) {
              const startIndex = visible.findIndex(({ id }) => id === cursor.entryId) + 1;
              const { records, claim, needsAnotherPass } = sequenceEntries(
                translateEntries(visible, startIndex, CWD),
                cursor,
                liveTurnId,
              );
              if (claim !== undefined) {
                const start = visible.slice(startIndex).find((entry) => readTurnEntry(entry)?.tag === "start");
                const id = readTurnEntry(start!)!.id;
                expect(claim.turn?.id ?? null).toBe(id === liveTurnId ? id : null);
                if (claim.turn) {
                  claims.set(id, claim.turn.sequence);
                }
                cursor = claim;
                continue;
              }
              // An entire batch may reach Delta even if Pi loses its receipt.
              for (const record of records) {
                if (record.update.sessionUpdate === "agent_message") {
                  expect(record.historical === true).toBe(record.turnSequence === undefined);
                }
                const payload = JSON.stringify([record.turnSequence, record.update, record.historical]);
                // Delta deduplicates a resent sequence, which must carry the same record.
                expect(delivered.get(record.sequence) ?? payload).toBe(payload);
                delivered.set(record.sequence, payload);
              }
              cursor = structuredClone(advanceCursor(cursor, records, acknowledged));
              // A partial receipt ends the pass; the next one retries from the cursor.
              if (acknowledged < records.length || !needsAnotherPass) return;
            }
          }

          // The recorder runs at arbitrary points while Pi keeps saving, often
          // after a run has already finished.
          for (const { saved: more, acknowledged } of passes) {
            saved = Math.min(entries.length, saved + (more % 4));
            pass(saved, acknowledged);
          }
          pass(entries.length, Number.MAX_SAFE_INTEGER);

          const replies = [...delivered.values()]
            .map((payload) => JSON.parse(payload) as [number | null, RecordingUpdate, true | null])
            .filter(([, update]) => update.sessionUpdate === "agent_message");
          expect(replies).toHaveLength(expectedTurn.size);
          for (const [turnSequence, update] of replies) {
            const text = JSON.stringify(update);
            const reply = [...expectedTurn.keys()].find((key) => text.includes(JSON.stringify(key)));
            expect(reply).toBeDefined();
            const id = expectedTurn.get(reply!);
            expect(turnSequence).toBe(id ? (claims.get(id) ?? null) : null);
          }
        },
      ),
    );
  });

  test("converges to the exact deterministic record stream across arbitrary partial batch failures", () => {
    const entryArb = fc.record({
      kind: fc.constantFrom("empty", "user", "assistant"),
      blocks: fc.integer({ min: 1, max: 4 }),
    });

    fc.assert(
      fc.property(
        fc.array(entryArb, { minLength: 1, maxLength: 20 }),
        fc.array(fc.record({ persisted: fc.integer({ min: 0, max: 12 }), ackCap: fc.integer({ min: 0, max: 12 }) }), {
          minLength: 1,
          maxLength: 40,
        }),
        (specs, attempts) => {
          const entries: SessionEntry[] = specs.map((spec, index) => {
            const id = `e${index}`;
            if (spec.kind === "empty") {
              return { ...baseEntry(id), type: "thinking_level_change", thinkingLevel: "low" };
            }
            if (spec.kind === "user") {
              return userEntry(id, `prompt ${index}`);
            }
            const content: AssistantMessage["content"] = [];
            for (let b = 0; b < spec.blocks; b++) {
              if (b % 2 === 0) {
                content.push({ type: "thinking", thinking: `thought ${index}-${b}` });
              } else {
                content.push({ type: "text", text: `reply ${index}-${b}` });
              }
            }
            return assistantEntry(id, content);
          });

          const expected = translateEntries(entries, 0, CWD).flatMap(({ updates }) =>
            updates.map((update) => JSON.stringify(update)),
          );

          // Simulate Delta's deduplicating sequence store across partial receipts and lost-receipt crashes.
          const durableRecords: string[] = [];
          let cursor: RecordingCursor = { entryId: null, sequence: 1 };

          function append(persistedLimit: number, receiptLimit: number): void {
            const startIndex = entries.findIndex((entry) => entry.id === cursor.entryId) + 1;
            const { records } = sequenceEntries(translateEntries(entries, startIndex, CWD), cursor);
            const persisted = records.slice(0, persistedLimit);

            for (const { sequence, update } of persisted) {
              const payload = JSON.stringify(update);
              if (sequence <= durableRecords.length) {
                expect(durableRecords[sequence - 1]).toBe(payload);
              } else {
                expect(sequence).toBe(durableRecords.length + 1);
                durableRecords.push(payload);
              }
            }

            const nextCursor = advanceCursor(cursor, records, Math.min(persisted.length, receiptLimit));
            expect(nextCursor.sequence).toBeGreaterThanOrEqual(cursor.sequence);
            cursor = nextCursor;
          }

          for (const { persisted, ackCap } of attempts) {
            append(persisted, ackCap);
          }
          append(Infinity, Infinity);

          expect(durableRecords).toEqual(expected);
          expect(cursor.sequence).toBe(expected.length + 1);
        },
      ),
      { numRuns: 200 },
    );
  });
});
