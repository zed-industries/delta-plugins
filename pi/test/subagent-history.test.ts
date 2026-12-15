import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import fc from "fast-check";
import { expect, test, vi } from "vitest";
import { entryId, producerId, threadId } from "../../core/ids.ts";
import { DeltaCli } from "../../core/runtime/cli.ts";
import { findForkAnchor, HistoryIndex } from "../pi/history.ts";
import { readSessionState, writeSessionState } from "../pi/session-state.ts";
import { Backfill, childState, reconcileChildren } from "../pi/subagents.ts";

test("child branches converge after a lost receipt without blocking siblings or replaying settled history", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-branches-"));
  vi.stubEnv("HOME", dir);
  vi.stubEnv("PI_CODING_AGENT_DIR", dir);
  try {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.nat(), { maxLength: 10 }), fc.boolean(), async (choices, loseCreate) => {
        const parent = SessionManager.create(dir, join(dir, "sessions"));
        const child = SessionManager.create(dir, join(dir, "custom"), { parentSession: parent.getSessionFile()! });
        const root = producerId(child.getSessionId());
        const base = child.appendMessage(fauxAssistantMessage("common"));
        child.appendMessage(fauxAssistantMessage("main"));
        const points = [{ id: base, producer: String(root) }];
        const forks = [0, 0, ...choices].map((choice) => {
          const split = points[choice % points.length]!;
          child.branch(split.id);
          const first = entryId(child.appendMessage(fauxAssistantMessage("branch")));
          const tip = child.appendMessage(fauxAssistantMessage("tip"));
          const producer = `${root}-branch-${first}`;
          points.push({ id: first, producer });
          return { first, producer, split, tip };
        });
        const nested = SessionManager.create(dir, dir, { parentSession: child.getSessionFile()! });
        nested.appendMessage(fauxAssistantMessage("nested answer"));
        forks.at(-1)!.tip = delegate(child, nested);
        // A result pointing straight at the grandchild must not override its actual parent.
        delegate(parent, nested);
        delegate(parent, child);
        const history = new HistoryIndex(null);
        history.update(parent.getEntries());
        const saved = childState(producerId(parent.getSessionId()), {
          tag: "subagent",
          name: "parent",
          parentThreadId: threadId("ancestor"),
          fork: null,
        });
        if (saved.root?.mode !== "shared") throw new Error("missing parent");
        saved.root.binding = { tag: "accepted", threadId: threadId("parent"), url: null };
        const cli = new DeltaCli({ source: "pi", producerName: "Pi", runProcess: vi.fn() });
        const failed = forks[0]!.producer;
        const lost = { retryable: true, code: null, reason: "lost receipt" };
        let fail = true;
        const create = vi.spyOn(cli, "createThread").mockImplementation(async (id) => {
          if (id === failed && fail && loseCreate) return { ok: false, error: lost };
          return { ok: true, value: threadId(id) };
        });
        const append = vi
          .spyOn(cli, "appendRecords")
          .mockImplementation(async (_, id, records) =>
            id === failed && fail && !loseCreate
              ? { acknowledged: 0, error: lost }
              : { acknowledged: records.length, error: null },
          );
        const notify = vi.fn();
        const ctx = { hasUI: true, ui: { notify } } as unknown as ExtensionContext;
        const run = () =>
          reconcileChildren(
            cli,
            parent.getSessionFile()!,
            history,
            saved,
            new AbortController().signal,
            ctx,
            new Backfill(),
          );
        expect(await run()).toBeLessThan(Infinity);
        expect(notify).not.toHaveBeenCalled();
        expect(append.mock.calls.some(([, id]) => id === forks[1]!.producer)).toBe(true);
        const attempts = () =>
          loseCreate
            ? create.mock.calls.filter(([id]) => id === failed).map(([id, origin]) => [id, origin])
            : append.mock.calls.filter(([, id]) => id === failed).map(([thread, id, records]) => [thread, id, records]);
        const original = attempts();
        expect(original).toHaveLength(1);
        fail = false;
        const interrupted = (await readSessionState(root))!;
        const first = forks[0]!.first;
        const active = interrupted.forks[first]!;
        if (active.mode !== "shared" || active.tag !== "active") throw new Error("missing shared branch");
        interrupted.forks[first] = { ...active, tag: "paused", error: null };
        await writeSessionState(root, interrupted);
        await run();
        expect(attempts()).toEqual(original);
        interrupted.forks[first] = active;
        await writeSessionState(root, interrupted);
        expect(await run()).toBe(Infinity);
        expect(attempts()).toEqual([...original, ...original]);
        const grandchild = await readSessionState(producerId(nested.getSessionId()));
        expect(grandchild?.root).toMatchObject({
          origin: { tag: "subagent", parentThreadId: forks.at(-1)!.producer },
          cursor: { sequence: 2 },
        });
        const restored = await readSessionState(root);
        expect(Object.keys(restored!.forks)).toHaveLength(forks.length);
        for (const { first, producer, split, tip } of forks) {
          const state = restored!.forks[first];
          expect(state).toMatchObject({
            producerId: producer,
            cursor: { entryId: tip },
            origin: {
              tag: "fork",
              fork: {
                parentThreadId: split.producer,
                point: { tag: "recorded", externalId: split.producer, after: `${split.id}:message:0` },
              },
            },
          });
        }
        create.mockClear();
        append.mockClear();
        await run();
        expect(create).not.toHaveBeenCalled();
        expect(append).not.toHaveBeenCalled();
      }),
      { numRuns: 20 },
    );
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});

function delegate(parent: SessionManager, child: SessionManager) {
  const tool = fauxToolCall("subagent", { agent: "scout" });
  parent.appendMessage(fauxAssistantMessage([tool]));
  return parent.appendMessage({
    role: "toolResult",
    toolName: tool.name,
    toolCallId: tool.id,
    isError: false,
    content: [],
    timestamp: 1,
    details: { results: [{ agent: "scout", sessionFile: child.getSessionFile()! }] },
  });
}

test("reports terminal branch failures together, but only shows persistent retries until recovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-retry-"));
  vi.stubEnv("HOME", dir);
  vi.stubEnv("PI_CODING_AGENT_DIR", dir);
  try {
    const parent = SessionManager.create(dir, dir);
    const child = SessionManager.create(dir, dir, { parentSession: parent.getSessionFile()! });
    const base = child.appendMessage(fauxAssistantMessage("base"));
    child.appendMessage(fauxAssistantMessage("main"));
    for (const text of ["retry", "stop", "stop"]) {
      child.branch(base);
      child.appendMessage(fauxAssistantMessage(text));
    }
    delegate(parent, child);
    const history = new HistoryIndex(null);
    history.update(parent.getEntries());
    const saved = childState(producerId(parent.getSessionId()), {
      tag: "subagent",
      name: "parent",
      parentThreadId: threadId("ancestor"),
      fork: null,
    });
    if (saved.root?.mode !== "shared") throw new Error("missing parent");
    saved.root.binding = { tag: "accepted", threadId: threadId("parent"), url: null };
    const cli = new DeltaCli({ source: "pi", producerName: "Pi", runProcess: vi.fn() });
    vi.spyOn(cli, "createThread").mockImplementation(async (id) => ({ ok: true, value: threadId(id) }));
    let offline = true;
    const retry = child.getEntries()[2]!.id;
    const append = vi.spyOn(cli, "appendRecords").mockImplementation(async (_, id, records) => {
      const retryable = id.endsWith(retry);
      if (id === child.getSessionId() || (retryable && !offline)) return { acknowledged: records.length, error: null };
      return { acknowledged: 0, error: { code: null, retryable, reason: retryable ? "offline" : "Access denied." } };
    });
    const notify = vi.fn();
    const ctx = { hasUI: true, ui: { notify } } as unknown as ExtensionContext;
    const backfill = new Backfill();
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const run = () =>
      reconcileChildren(cli, parent.getSessionFile()!, history, saved, new AbortController().signal, ctx, backfill);
    now = await run();
    expect(notify).toHaveBeenCalledWith("Delta · 2 branches of scout couldn't sync. Access denied.", "warning");
    expect(backfill.retrying).toEqual([]);
    now = await run();
    expect(backfill.retrying).toEqual(["scout"]);
    offline = false;
    expect(await run()).toBe(Infinity);
    expect(backfill.retrying).toEqual([]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(append.mock.calls.filter(([, id]) => id !== child.getSessionId() && !id.endsWith(retry))).toHaveLength(2);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a fork cannot target a copied message under the child's producer", () => {
  const session = SessionManager.inMemory(tmpdir());
  const copied = entryId(session.appendMessage(fauxAssistantMessage("inherited")));
  const own = entryId(session.appendMessage(fauxAssistantMessage("child")));
  const history = new HistoryIndex(copied);
  history.update(session.getEntries());
  expect(findForkAnchor(session, history, copied)).toBeNull();
  expect(findForkAnchor(session, history, own)?.entryId).toBe(own);
});
