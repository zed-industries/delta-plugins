import fs, { mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import fc from "fast-check";
import { expect, expectTypeOf, test, vi } from "vitest";
// AsyncStatus isn't a public export. Keep this upgrade check out of the shipped extension.
import type { AsyncStatus } from "../../node_modules/pi-subagents/src/shared/types.js";
import { HistoryIndex, ROOT } from "../pi/history.ts";
import { observeLaunch } from "../pi/subagent-launches.ts";

test("repeated workflow progress writes one launch per run without reading the parent branch", () => {
  const seen = new Set<string>();
  const children = Array.from({ length: 8 }, (_, i) => ({
    agent: "scout",
    childId: `key${i}`,
    runId: `run${i}`,
    sessionFile: join(tmpdir(), `${i}.jsonl`),
    state: "running",
  }));
  const result = { details: { workflowChildren: { parentToolCallId: "call", children }, results: [] } };
  let writes = 0;
  for (let i = 0; i < 1000; i++) {
    observeLaunch(
      {
        appendEntry: () => {
          writes++;
        },
      },
      "call",
      result,
      seen,
    );
  }
  expect(writes).toBe(children.length);
});

test("each revival invalidates the preceding completion until its own result arrives", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(fc.boolean(), { minLength: 2, maxLength: 12 }), async (completed) => {
      const session = SessionManager.inMemory(tmpdir());
      const history = new HistoryIndex(null);
      const file = join(tmpdir(), "retained.jsonl");
      const signal = new AbortController().signal;
      for (const [index, done] of completed.entries()) {
        const tool = fauxToolCall("subagent", { agent: "scout", task: String(index) });
        session.appendMessage(fauxAssistantMessage([tool]));
        session.appendCustomEntry("delta-subagent-launch", {
          call: tool.id,
          agent: "scout",
          file,
          runId: String(index),
        });
        if (done) {
          session.appendMessage({
            role: "toolResult",
            toolName: tool.name,
            toolCallId: tool.id,
            isError: false,
            content: [],
            timestamp: 1,
            details: { runId: String(index), results: [{ agent: "scout", sessionFile: file }] },
          });
        }
        const entries = session.getEntries();
        history.update(entries);
        const restored = new HistoryIndex(null);
        restored.update(entries);
        for (const snapshot of [history, restored]) {
          const rows = await snapshot.launches.discover("parent", session.getSessionId(), signal);
          expect(rows).toMatchObject([{ file, branch: ROOT, completedCall: done ? tool.id : null }]);
        }
      }
    }),
  );
});

test("background backfill needs the right launch and a released writer, even after a completion notice", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-run-"));
  try {
    const parent = join(dir, "parent.jsonl");
    const file = join(dir, "unrelated-layout.jsonl");
    const session = SessionManager.inMemory(dir);
    const tool = fauxToolCall("subagent", { agent: "scout", async: true });
    const runId = "run";
    session.appendMessage(fauxAssistantMessage([tool]));
    session.appendMessage({
      role: "toolResult",
      toolCallId: tool.id,
      toolName: tool.name,
      content: [],
      timestamp: 1,
      isError: false,
      details: { runId, asyncId: "not-the-run-id", asyncDir: dir, results: [] },
    });
    session.appendCustomMessageEntry("subagent-notify", "Finished", true, {
      runs: [{ runId, status: "completed", agent: "scout", sessionValue: file }],
    });
    const entries = session.getEntries();
    const read = () => {
      const snapshot = new HistoryIndex(null);
      snapshot.update(entries);
      return snapshot.launches.discover(parent, session.getSessionId(), new AbortController().signal);
    };
    const result = {
      file,
      agent: "scout",
      branch: ROOT,
      completedCall: tool.id,
      inherited: false,
    };
    expect(await read()).toMatchObject([result]);

    const status = {
      runId,
      toolCallId: tool.id,
      sessionId: session.getSessionId(),
      state: "paused",
      endedAt: 1,
      steps: [{ status: "partial", agent: "scout", sessionFile: file, context: "fresh" }],
    };
    const save = (fields: object) => writeFile(join(dir, "status.json"), JSON.stringify({ ...status, ...fields }));
    for (const state of ["unknown", "pending"]) {
      await save({ processTerminal: { runId, state } });
      expect(await read()).toMatchObject([{ ...result, completedCall: null }]);
    }
    const processTerminal = { runId, state: "observed" };
    const common = {
      running: false,
      complete: true,
      failed: true,
      partial: true,
      paused: true,
      stopped: true,
      rejected: true,
    };
    const runs = { ...common, queued: false };
    const steps = { ...common, pending: false, completed: true };
    expectTypeOf<keyof typeof runs>().toEqualTypeOf<AsyncStatus["state"]>();
    expectTypeOf<keyof typeof steps>().toEqualTypeOf<NonNullable<AsyncStatus["steps"]>[number]["status"]>();
    for (const [state, allowed] of Object.entries({ ...runs, unfamiliar: false })) {
      await save({ processTerminal, state });
      expect((await read())[0]?.completedCall, `run: ${state}`).toBe(allowed ? tool.id : null);
    }
    for (const [step, allowed] of Object.entries({ ...steps, unfamiliar: false })) {
      await save({ processTerminal, steps: [{ ...status.steps[0], status: step }] });
      expect((await read())[0]?.completedCall, `step: ${step}`).toBe(allowed ? tool.id : null);
    }
    await save({ processTerminal, toolCallId: "other" });
    expect(await read()).toEqual([]);
    await save({ processTerminal, sessionId: "other" });
    expect(await read()).toEqual([]);
    await save({ processTerminal, steps: [{ ...status.steps[0], context: "fork" }] });
    expect(await read()).toMatchObject([{ ...result, inherited: true }]);
    await save({ processTerminal, state: "partial" });
    const history = new HistoryIndex(null);
    history.update(entries);
    const reads = vi.spyOn(fs, "readFile");
    syncBuiltinESMExports();
    try {
      for (let i = 0; i < 20; i++) {
        expect(
          await history.launches.discover(parent, session.getSessionId(), new AbortController().signal),
        ).toMatchObject([result]);
      }
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      reads.mockRestore();
      syncBuiltinESMExports();
    }
    const resume = fauxToolCall("subagent", { action: "resume", id: runId });
    session.appendMessage(fauxAssistantMessage([resume]));
    session.appendCustomEntry("delta-subagent-launch", { call: resume.id, file, agent: "scout", runId: "revived" });
    history.update(session.getEntries());
    expect(await history.launches.discover(parent, session.getSessionId(), new AbortController().signal)).toMatchObject(
      [{ ...result, completedCall: null }],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
