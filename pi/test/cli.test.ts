import { describe, expect, test } from "vitest";
import { producerId, threadId } from "../core/ids.ts";
import { DeltaCli } from "../core/runtime/cli.ts";
import type { AppendRecord, ProcessOutput } from "../core/runtime/cli.ts";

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

describe("DeltaCli.appendRecords", () => {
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
