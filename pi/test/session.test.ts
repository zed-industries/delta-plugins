import fc from "fast-check";
import { expect, test } from "vitest";
import { entryId, producerId, threadId } from "../core/ids.ts";
import type { EntryId } from "../core/ids.ts";
import { parseSavedSessionState, Session } from "../core/session.ts";
import type { History } from "../core/session.ts";
import type { SavedThreadState } from "../core/thread.ts";

const root = producerId("local-session");
const clock = { now: () => 0 };
const splitAfter = entryId("split");
const parent = {
  tag: "active",
  mode: "joined",
  threadId: threadId("parent"),
  producerId: root,
  url: null,
  cursor: { entryId: splitAfter, sequence: 2 },
  owner: "owner",
} as const satisfies SavedThreadState;

test("reconciliation snapshots branch bindings together with pending creates and restores their identity", () => {
  fc.assert(
    fc.property(fc.uniqueArray(fc.nat(), { minLength: 1, maxLength: 8 }), (ids) => {
      const history: History = {
        root: { tip: entryId("root-tip") },
        forks: ids.map((id) => ({
          firstEntry: entryId(`branch-${id}`),
          parent: { tag: "root" },
          splitAfter,
          tip: entryId(`tip-${id}`),
        })),
      };
      expect(new Session(root, clock).forkCandidates(history)).toEqual([]);

      const { session } = Session.restore(root, clock, { external: null, forks: {}, root: parent });
      const pending = session.forkCandidates(history).flatMap(({ branch }) => {
        expect(session.producer(branch)).toBeNull();
        const result = session.startFork(branch, {
          parentThreadId: parent.threadId,
          point: { tag: "watch_item", itemId: "item" },
          withoutWorktrees: false,
          name: null,
        });
        if (result === null) throw new Error("expected to start the child");
        return result.effects.filter((effect) => effect.tag === "create_thread");
      });
      expect(pending).toHaveLength(ids.length);
      const saved = parseSavedSessionState(root, JSON.parse(JSON.stringify(session.toSavedState())) as unknown);
      if (saved === null) throw new Error("expected a single session snapshot");
      expect(Object.keys(saved.forks)).toHaveLength(ids.length);
      expect(saved.root).toEqual(parent);
      const restored = Session.restore(root, clock, saved);
      const creates = restored.effects.flatMap(({ result }) =>
        result.effects.filter((effect) => effect.tag === "create_thread"),
      );
      expect(creates).toEqual(pending);
      expect(
        restored.session.forkCandidates({
          ...history,
          forks: history.forks.map((fork) => ({ ...fork, tip: entryId(`later-${fork.tip}`) })),
        }),
      ).toEqual([]);
    }),
  );
});

test.each(["recorded", "watch_item"] as const)("creates and routes a child from a %s anchor inside Session", (kind) => {
  const firstEntry = entryId("first");
  const secondEntry = entryId("second");
  const { session } = Session.restore(root, clock, { external: null, forks: {}, root: parent });
  const point = kind === "recorded" ? { tag: kind, after: "record", externalId: root } : { tag: kind, itemId: "item" };
  const origin = { parentThreadId: parent.threadId, point, withoutWorktrees: false, name: null };
  const start = (firstEntry: EntryId) => session.startFork({ tag: "fork", firstEntry }, origin);
  expect(new Session(root, clock).startFork({ tag: "fork", firstEntry }, origin)).toBeNull();

  const [first, second] = [firstEntry, secondEntry].map((entry) => {
    const result = start(entry);
    const create = result?.effects[0];
    if (create?.tag !== "create_thread") throw new Error("expected Session to create the child");
    expect(create.origin).toEqual({ tag: "fork", fork: origin });
    expect(create.producerId).toBe(result?.producerId);
    return create;
  });
  if (!first || !second) throw new Error("expected two creates");
  expect(first.opId).toBe(second.opId);
  expect(start(firstEntry)).toBeNull();

  const child = threadId("child");
  const result = session.stepThread(first.producerId, {
    tag: "create_thread_result",
    opId: first.opId,
    result: { ok: true, value: child },
  });
  expect(result?.effects).toEqual([expect.objectContaining({ tag: "record_messages", threadId: child })]);
  expect(session.stepThread(first.producerId, { tag: "watch_requested", requested: true })?.effects).toEqual([
    expect.objectContaining({ tag: "watch_thread", threadId: child }),
  ]);
  expect(session.threadState(second.producerId)).toMatchObject({ tag: "active", thread: { tag: "creating" } });
  session.stepThread(root, { tag: "pause" });
  expect(start(entryId("late-fork"))).toBeNull();
});
