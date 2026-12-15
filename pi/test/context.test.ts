import { tmpdir } from "node:os";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { producerId, threadId } from "../../core/ids.ts";
import type { ThreadState } from "../../core/thread.ts";
import { prepareDeltaContext } from "../pi/context.ts";
import type { PromptHistory } from "../pi/context.ts";

test("Delta context skips unshared history and only walks new entries after connecting", () => {
  const sessionManager = SessionManager.inMemory(tmpdir());
  for (let i = 0; i < 1000; i++) {
    sessionManager.appendMessage({ role: "user", content: "Earlier prompt", timestamp: i });
  }
  const leaf = vi.spyOn(sessionManager, "getLeafEntry");
  const lookup = vi.spyOn(sessionManager, "getEntry");
  const branch = vi.spyOn(sessionManager, "getBranch");
  const entries = vi.spyOn(sessionManager, "getEntries");
  const pi = { sendMessage: vi.fn() };
  const ctx = { sessionManager, model: undefined };
  let history: PromptHistory | undefined;
  function prepare(state: ThreadState) {
    history = prepareDeltaContext(pi, ctx, { sections: {} }, state, history);
  }

  prepare({ tag: "unbound" });
  expect(leaf).not.toHaveBeenCalled();
  expect(lookup).not.toHaveBeenCalled();

  const connected: ThreadState = {
    tag: "paused",
    mode: "shared",
    producerId: producerId("pi"),
    origin: null,
    binding: { tag: "accepted", threadId: threadId("thread_test"), url: null },
    cursor: { entryId: null, sequence: 1 },
    checkouts: {},
    error: null,
  };
  prepare(connected);
  expect(pi.sendMessage).toHaveBeenCalledOnce();
  sessionManager.appendCustomMessageEntry("delta-connected", "Connected", false, null);
  sessionManager.appendMessage({ role: "user", content: "Next prompt", timestamp: 1001 });
  lookup.mockClear();
  prepare(connected);
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(pi.sendMessage).toHaveBeenCalledOnce();
  expect(branch).not.toHaveBeenCalled();
  expect(entries).not.toHaveBeenCalled();
});
