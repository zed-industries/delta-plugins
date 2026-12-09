import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { RecordingCursor } from "../core/session.ts";
import { advanceCursor, sequenceEntries, translateEntries, TURN_ENTRY } from "../pi/transcript.ts";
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
  test("replays a saved claim with the same scope after losing a receipt, without claiming historical runs", () => {
    const marker = (id: string, data: TurnEntry): SessionEntry => ({
      ...baseEntry(id),
      type: "custom",
      customType: TURN_ENTRY,
      data,
    });
    const entries = [
      marker("old-start", { tag: "start", id: "old" }),
      userEntry("old-prompt", "historical prompt"),
      marker("old-finish", { tag: "finish", id: "old", aborted: false }),
      marker("live-start", { tag: "start", id: "live" }),
      userEntry("live-prompt", "live prompt"),
      marker("live-finish", { tag: "finish", id: "live", aborted: true }),
      userEntry("next-prompt", "unscoped again"),
    ];
    const plan = (cursor: RecordingCursor, live: string | null) =>
      sequenceEntries(
        translateEntries(entries, entries.findIndex(({ id }) => id === cursor.entryId) + 1, CWD),
        cursor,
        live,
      );
    const initial: RecordingCursor = { entryId: null, sequence: 1 };
    const first = plan(initial, "live");
    expect(first.needsAnotherPass).toBe(true);
    expect(first.records.map(({ sequence, turnSequence }) => [sequence, turnSequence])).toEqual([[1, undefined]]);
    const pastHistory = advanceCursor(initial, first.records, 1);
    const { claim, needsAnotherPass } = plan(pastHistory, "live");
    if (claim === undefined) throw new Error("expected a live turn claim");
    expect(needsAnotherPass).toBe(true);

    const { records: original, needsAnotherPass: afterClaim } = plan(claim, "live");
    expect(afterClaim).toBe(false);
    expect(original.map(({ sequence, turnSequence }) => [sequence, turnSequence])).toEqual([
      [2, 2],
      [3, 2],
      [4, 2],
      [5, undefined],
    ]);
    expect(plan(structuredClone(claim), null).records).toEqual(original);
    for (let count = 0; count <= original.length; count++) {
      expect(plan(advanceCursor(claim, original, count), null).records).toEqual(original.slice(count));
    }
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
