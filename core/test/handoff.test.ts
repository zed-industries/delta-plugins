import { expect, test } from "vitest";
import fc from "fast-check";
import { handoff } from "../handoff.ts";

test("handoffs stay within budget without splitting UTF-8 or moving messages", () => {
  const item = fc.record({
    tag: fc.constantFrom("user", "assistant", "tool", "thinking", "received"),
    text: fc.string({ unit: "grapheme", minLength: 1, maxLength: 80 }),
    turnId: fc.constantFrom("one", "two", undefined),
    source: fc.option(fc.record({ threadId: fc.constant("thread_test"), itemId: fc.uuid() }), { nil: undefined }),
  });
  fc.assert(
    fc.property(fc.array(item), fc.nat(1024), (items, budget) => {
      const { content } = handoff(items, budget, "Read more");
      expect(content).toHaveLength(items.length);
      const text = content.join("");
      expect(Buffer.from(text).toString()).toBe(text);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(budget);
      for (const [i, row] of items.entries()) {
        if (row.tag === "thinking") {
          expect(content[i]).toBeNull();
        }
      }
    }),
  );
});

test("small handoffs keep prose and results but never relay reasoning", () => {
  const { content, shortened } = handoff(
    [
      { tag: "user", text: "What changed?" },
      { tag: "thinking", text: "Reasoning" },
      { tag: "tool", text: "Read\n\nfile contents" },
      { tag: "assistant", text: "Nothing" },
    ],
    1_000,
    "Read more",
  );
  expect(content).toEqual(["What changed?", null, "Read\n\nfile contents", "Nothing"]);
  expect(shortened).toBe(false);
});

test("tool results form a contiguous newest-first suffix even with room for older small results", () => {
  const sizes = [1, 16_000, 15_000, 15_000, 15_000, 15_000];
  const { content } = handoff(
    sizes.map((size, i) => ({
      tag: "tool",
      text: `Read ${i}\n\n${"x".repeat(size)}`,
    })),
    500_000,
    "Read more",
  );
  expect(content[0]).toBe("Read more\n\nRead 0");
  expect(content[1]).toBe("Read 1");
  expect(content.slice(2).every((text) => text?.endsWith("x".repeat(15_000)))).toBe(true);
});

test("a large result is clipped at a UTF-8 boundary even when the transcript fits", () => {
  const result = `Read\n\nx${"🦀".repeat(5000)}`;
  const { content } = handoff([{ tag: "tool", text: result }], 256 * 1024, "Read more");
  expect(content[0]).toBe(`Read more\n\nRead\n\nx${"🦀".repeat(4095)}\n[... tool result truncated ...]`);
});

test("retain the opening message and latest exchange without splitting an earlier assistant turn", () => {
  const { content } = handoff(
    [
      { tag: "user", text: "Opening" },
      { tag: "assistant", turnId: "a", text: "x".repeat(256 * 1024) },
      { tag: "tool", turnId: "a", text: "Read\n\noutput" },
      { tag: "assistant", turnId: "a", text: "old tail" },
      { tag: "received", text: "Note" },
      { tag: "user", text: "Latest", turnId: "request" },
      { tag: "user", text: "Comment", turnId: "request" },
      { tag: "tool", turnId: "b", text: "Run\n\noutput" },
      { tag: "assistant", turnId: "b", text: "Done" },
    ],
    1_000_000,
    "Read more",
  );
  expect(content).toEqual(["Opening", null, null, null, "Read more\n\nNote", "Latest", "Comment", "Run", "Done"]);
});

test("an oversized latest exchange retains both sides within the available UTF-8 budget", () => {
  const { content } = handoff(
    [
      { tag: "user", text: "Opening" },
      { tag: "user", text: "Request " + "🦀".repeat(500) },
      { tag: "assistant", text: "Answer " + "🦀".repeat(500) },
    ],
    513,
    "Read more",
  );
  expect(content[0]).toBeNull();
  expect(content[1]).toContain("Request");
  expect(content[2]).toContain("Answer");
  expect(content[2]).toContain("[... message truncated ...]");
});
