import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { threadId } from "../../core/ids.ts";
import { DeltaCli } from "../../core/runtime/cli.ts";
import { writeJoinedSession } from "../pi/join.ts";
import { remoteMessageKeys } from "../pi/remote.ts";

test("an incomplete snapshot never opens an empty session for per-message replay", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-join-"));
  try {
    const session = SessionManager.create(dir, dir);
    const cli = new DeltaCli({ source: "pi", producerName: "Pi", runProcess: vi.fn() });
    vi.spyOn(cli, "watchThread").mockResolvedValue({
      code: "watch_disconnected",
      retryable: true,
      reason: "Lost connection",
    });
    await expect(
      writeJoinedSession(cli, threadId("thread_test"), session, new AbortController().signal, vi.fn()),
    ).rejects.toThrow("Lost connection");
    await expect(access(session.getSessionFile()!)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Pi can open, continue and reopen a prepopulated join without losing the branch or remote identities", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-join-"));
  try {
    const session = SessionManager.create(dir, join(dir, "sessions"));
    const cli = new DeltaCli({ source: "pi", producerName: "Pi", runProcess: vi.fn() });
    const thread = threadId("thread_test");
    const texts = ["first\nline", "second", "third", "fourth", "fifth", "last 🦀"];
    vi.spyOn(cli, "watchThread").mockImplementation(async (id, producer, _, signal, emit) => {
      expect(id).toBe(thread);
      expect(producer).toBe(session.getSessionId());
      for (const [index, text] of texts.entries()) {
        emit({
          tag: "remote_message",
          message: {
            tag: "message",
            id: String(index),
            author: { name: "Ada", userId: null },
            agent: false,
            text,
          },
        });
      }
      emit({ tag: "live" });
      expect(signal.aborted).toBe(true);
      return { code: null, reason: "aborted", retryable: true };
    });
    const path = await writeJoinedSession(cli, thread, session, new AbortController().signal, vi.fn());

    // Exercise Pi's reader and writer, not a second implementation of its JSONL format.
    const loaded = SessionManager.open(path);
    expect(loaded.getHeader()).toEqual(session.getHeader());
    expect(loaded.getCwd()).toBe(session.getCwd());
    expect([...remoteMessageKeys(loaded.getBranch())]).toEqual(texts.map((_, i) => `message:${i}`));
    const expected = texts.map((text, i) => ({
      role: "custom",
      content: `[Delta] Ada wrote:\n\n${text}`,
      display: true,
      details: { threadId: thread, key: `message:${i}` },
    }));
    expect(loaded.buildSessionContext().messages).toMatchObject(expected);
    const prompt = { role: "user", content: "Continue", timestamp: Date.now() } as const;
    loaded.appendMessage(prompt);
    const reopened = SessionManager.open(path);
    expect(reopened.getBranch()).toEqual(loaded.getEntries());
    expect(reopened.buildSessionContext().messages).toMatchObject([...expected, prompt]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
