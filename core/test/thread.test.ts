import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { leaseId, worktreeRef } from "../ids.ts";
import { pendingShutdown } from "../thread.ts";
import { opId, producerId, Thread, threadId } from "../index.ts";
import type { Effect, OpId, ThreadEvent, ThreadId, ThreadState, Visibility } from "../index.ts";

const outcomeArb = fc.constantFrom("ok", "transient", "permanent");
const directoryArb = fc.constantFrom("/repo", "/other-repo");
const publicationArb = fc.record({
  visibility: fc.constantFrom<Visibility>("private", "organization"),
  organizationId: fc.constantFrom("org-a", "org-b"),
  organizationName: fc.option(fc.constantFrom("Acme", "Beta"), { nil: null }),
});

const deltaMsArb = fc.oneof(
  fc.integer({ min: 0, max: 1_500 }),
  fc.integer({ min: 1_501, max: 35_000 }),
  fc.integer({ min: 60_000, max: 86_400_000 }),
);

const actionArb = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      tag: fc.constant("share"),
      publication: publicationArb,
      checkoutDirectories: fc.array(directoryArb, { maxLength: 3 }),
    }),
  },
  { weight: 2, arbitrary: fc.record({ tag: fc.constant("pause") }) },
  { weight: 2, arbitrary: fc.record({ tag: fc.constant("resume") }) },
  { weight: 2, arbitrary: fc.record({ tag: fc.constant("restart") }) },
  { weight: 3, arbitrary: fc.record({ tag: fc.constant("advance_clock"), deltaMs: deltaMsArb }) },
  {
    weight: 4,
    arbitrary: fc.record({ tag: fc.constant("complete_create"), pickIndex: fc.nat(10), outcome: outcomeArb }),
  },
  { weight: 1, arbitrary: fc.record({ tag: fc.constant("fire_stale_timer"), pickIndex: fc.nat(10) }) },
  { weight: 3, arbitrary: fc.record({ tag: fc.constant("message") }) },
  {
    weight: 4,
    arbitrary: fc.record({
      tag: fc.constant("complete_recording"),
      pickIndex: fc.nat(10),
      failsAfter: fc.option(fc.nat(5)),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({ tag: fc.constant("watch_url"), pickIndex: fc.nat(10), published: fc.boolean() }),
  },
  {
    weight: 7,
    arbitrary: fc.record({
      tag: fc.constant("watch_checkout_metadata"),
      pickIndex: fc.nat(10),
      update: fc.constantFrom("matching_publication", "mismatched_publication", "unknown_publication", "worktrees"),
    }),
  },
  { weight: 3, arbitrary: fc.record({ tag: fc.constant("attach_checkout"), directory: directoryArb }) },
  { weight: 4, arbitrary: fc.record({ tag: fc.constant("detach_checkout"), directory: directoryArb }) },
  {
    weight: 4,
    arbitrary: fc.record({ tag: fc.constant("complete_detach"), pickIndex: fc.nat(10), outcome: outcomeArb }),
  },
  {
    weight: 5,
    arbitrary: fc.record({ tag: fc.constant("complete_checkout"), pickIndex: fc.nat(10), outcome: outcomeArb }),
  },
  { weight: 2, arbitrary: fc.record({ tag: fc.constant("checkout_ended"), pickIndex: fc.nat(10) }) },
  { weight: 3, arbitrary: fc.record({ tag: fc.constant("watch_update"), pickIndex: fc.nat(10), count: fc.nat(5) }) },
  {
    weight: 3,
    arbitrary: fc.record({ tag: fc.constant("watch_ended"), pickIndex: fc.nat(10), retryable: fc.boolean() }),
  },
);

function stateThreadId(state: ThreadState): ThreadId | null {
  switch (state.tag) {
    case "active":
      return state.thread.tag === "ready" ? state.thread.threadId : state.thread.binding.threadId;
    case "paused":
      return state.mode === "joined" ? state.threadId : state.binding.threadId;
    case "choosing_destination":
      return stateThreadId(state.previous);
    case "unbound":
      return null;
  }
}

function statePublication(state: ThreadState) {
  if (state.tag === "unbound" || state.tag === "choosing_destination") return null;
  if (state.tag === "paused")
    return state.mode === "shared" && state.origin?.tag === "root" ? state.origin.publication : null;
  if (state.thread.tag !== "ready") return state.thread.origin.tag === "root" ? state.thread.origin.publication : null;
  const { mounts } = state.thread;
  return mounts.tag === "checkouts" && mounts.origin.tag === "root" ? mounts.origin.publication : null;
}

describe("Thread lifecycle", () => {
  const joined = {
    tag: "active",
    mode: "joined",
    producerId: "pi",
    threadId: "t",
    url: null,
    owner: "owner",
    cursor: { entryId: null, sequence: 1 },
    checkouts: {},
  };

  const invite = {
    tag: "choose_destination",
    producerId: producerId("pi"),
    publication: null,
    confirmed: false,
    emails: ["ada@example.com"],
  } as const;

  test("inviting on a paused organization thread or a joined thread only targets its accepted ID", () => {
    const cursor = { entryId: "entry", sequence: 4 };
    const publication = { organizationId: "org_demo", organizationName: null, visibility: "organization" };
    for (const saved of [
      {
        tag: "paused",
        mode: "shared",
        producerId: "pi",
        binding: { tag: "accepted", threadId: "t", url: null },
        origin: { tag: "root", publication },
        cursor,
        checkouts: {},
        error: null,
      },
      { ...joined, cursor },
    ]) {
      const restored = Thread.restore(saved, { now: () => 0 });
      if (!restored.ok) throw new Error(restored.error);
      const { thread } = restored.value;
      const { effects } = thread.step(invite);
      expect(effects).toEqual([expect.objectContaining({ tag: "invite", threadId: "t", emails: invite.emails })]);
      expect(thread.toSavedState()).toEqual(saved);
      expect(thread.step(invite).effects).toEqual([]);
      const [send] = effects;
      if (send?.tag !== "invite") throw new Error("expected an invitation");
      expect(thread.step({ tag: "pause" }).effects).toContainEqual({ tag: "cancel", opId: send.opId });
      expect(thread.step({ tag: "invite_result", opId: send.opId, result: { ok: true, value: [] } }).notices).toEqual(
        [],
      );
      expect(thread.step({ tag: "resume" }).effects.some((effect) => effect.tag === "invite")).toBe(false);
    }
  });

  test.each(["pause", "restart"])("%s during creation never replays an invitation", (action) => {
    let thread = new Thread({ now: () => 0 });
    const [picker] = thread.step(invite).effects;
    if (picker?.tag !== "choose_destination") throw new Error("expected picker");
    const publication = { organizationId: "org_demo", organizationName: null, visibility: "private" } as const;
    thread.step({
      tag: "choose_destination_result",
      opId: picker.opId,
      result: { ok: true, value: { publication, emails: picker.emails, checkoutDirectories: [] } },
    });
    expect(thread.step(invite).effects).toEqual([]);
    const saved = JSON.stringify(thread.toSavedState());
    expect(saved).not.toContain("ada@example.com");
    let effects: Effect[];
    if (action === "restart") {
      const restored = Thread.restore(JSON.parse(saved), { now: () => 0 });
      if (!restored.ok) throw new Error(restored.error);
      ({ thread, effects } = restored.value);
    } else {
      thread.step({ tag: "pause" });
      effects = thread.step({ tag: "resume" }).effects;
    }
    const [create] = effects;
    if (create?.tag !== "create_thread") throw new Error("expected creation");
    const result = thread.step({
      tag: "create_thread_result",
      opId: create.opId,
      result: { ok: true, value: threadId("t") },
    });
    expect(result.effects.some((effect) => effect.tag === "invite")).toBe(false);
  });

  test.each([3, 4])("pause closes a claimed turn even if its receipt is missing (cursor %i)", (sequence) => {
    const cursor = { entryId: "entry", sequence, turn: { id: "local-run", sequence: 3 } };
    const restored = Thread.restore({ ...joined, cursor }, { now: () => 0 });
    if (!restored.ok) throw new Error(restored.error);

    const { thread: session } = restored.value;
    const { effects } = session.step({ tag: "pause" });
    const [end, finish, ...remaining] = effects.filter((effect) => effect.tag !== "cancel");
    expect(end).toEqual({ tag: "end_turn_recording" });
    expect(finish).toMatchObject({ tag: "finish_recorded_turn", threadId: "t", producerId: "pi", cursor });
    expect(remaining).toEqual([]);
  });

  test("a superseded turn or fenced append targets only the matching Pi run", () => {
    const cursor = { entryId: "start", sequence: 4, turn: { id: "local-run", sequence: 3 } };
    const restored = Thread.restore({ ...joined, cursor }, { now: () => 0 });
    if (!restored.ok) throw new Error(restored.error);
    const { thread: session, effects } = restored.value;
    const watch = effects.find((effect) => effect.tag === "watch_thread");
    const recording = effects.find((effect) => effect.tag === "record_messages");
    if (!watch || !recording) throw new Error("expected a watch and a recording pass");
    const superseded = (sequence: number) =>
      session.step({ tag: "thread_watch_update", opId: watch.opId, update: { tag: "turn_superseded", sequence } });
    expect(superseded(2).effects).toEqual([]);
    expect(superseded(3).effects).toEqual([{ tag: "abort_turn", id: "local-run" }]);
    expect(
      session.step({
        tag: "record_messages_result",
        opId: recording.opId,
        cursor: { entryId: "finish", sequence: 6 },
        needsAnotherPass: false,
        fencedTurns: [3],
        result: { ok: true, value: undefined },
      }).effects,
    ).toEqual([{ tag: "abort_turn", id: "local-run" }]);
    expect(superseded(3).effects).toEqual([]);
  });

  test("pausing share preparation preserves the saved state and ignores the cancelled result", () => {
    const saved = {
      tag: "paused",
      mode: "shared",
      producerId: producerId("session"),
      origin: null,
      binding: { tag: "pending", threadId: threadId("thread") },
      cursor: { entryId: "entry", sequence: 2 },
      error: null,
      checkouts: {},
    } as const;
    const restored = Thread.restore(saved, { now: () => 0 });
    if (!restored.ok) throw new Error(restored.error);
    const { thread: session } = restored.value;
    const choose = {
      tag: "choose_destination",
      producerId: saved.producerId,
      emails: [],
      publication: null,
      confirmed: false,
    } as const;
    const [first] = session.step(choose).effects;
    if (first?.tag !== "choose_destination") throw new Error("expected a destination choice");
    expect(session.toSavedState()).toEqual(saved);
    expect(session.step({ tag: "pause" }).effects).toEqual([{ tag: "cancel", opId: first.opId }]);
    expect(session.state).toEqual(saved);

    const [second] = session.step(choose).effects;
    if (second?.tag !== "choose_destination") throw new Error("expected another destination choice");
    const result: Extract<ThreadEvent, { tag: "choose_destination_result" }>["result"] = {
      ok: true,
      value: {
        publication: { organizationId: "org", organizationName: null, visibility: "private" },
        checkoutDirectories: [],
        emails: [],
      },
    };
    expect(session.step({ tag: "choose_destination_result", opId: first.opId, result }).effects).toEqual([]);
    expect(session.state).toMatchObject({ tag: "choosing_destination", opId: second.opId });
    expect(session.step({ tag: "choose_destination_result", opId: second.opId, result }).effects).toEqual([
      expect.objectContaining({ tag: "create_thread", binding: saved.binding }),
    ]);
    expect(session.toSavedState()?.cursor).toEqual(saved.cursor);
  });

  test("keeps the thread and cursor when choosing a destination for a paused session", () => {
    const restored = Thread.restore(
      {
        tag: "paused",
        mode: "shared",
        producerId: "session",
        origin: null,
        binding: { tag: "pending", threadId: "thread" },
        cursor: { entryId: "entry", sequence: 2 },
        error: null,
        checkouts: {},
      },
      { now: () => 0 },
    );
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;

    const { thread: session, effects } = restored.value;
    expect(effects).toEqual([]);
    expect(session.step({ tag: "resume" }).effects).toEqual([]);

    const publication = { organizationId: "org-explicit", organizationName: null, visibility: "private" } as const;
    const [create] = session.step({ tag: "share", producerId: producerId("session"), publication }).effects;
    expect(create).toMatchObject({
      tag: "create_thread",
      producerId: "session",
      origin: { tag: "root", publication },
    });
    if (create?.tag !== "create_thread") return;

    const result = session.step({
      tag: "create_thread_result",
      opId: create.opId,
      result: { ok: true, value: threadId("thread") },
    });
    expect(result.effects).toEqual([
      expect.objectContaining({
        tag: "record_messages",
        threadId: "thread",
        cursor: { entryId: "entry", sequence: 2 },
      }),
      expect.objectContaining({
        tag: "watch_thread",
        threadId: "thread",
      }),
    ]);
  });

  test("can resume a stopped watch while chat is already syncing", () => {
    const restored = Thread.restore(
      {
        tag: "active",
        mode: "shared",
        producerId: "session",
        origin: { tag: "root", publication: { organizationId: "org", organizationName: null, visibility: "private" } },
        binding: { tag: "accepted", threadId: "thread", url: "https://delta.dev/join/thread" },
        cursor: { entryId: null, sequence: 1 },
        checkouts: {},
      },
      { now: () => 0 },
    );
    if (!restored.ok) throw new Error(restored.error);

    const { thread: session, effects } = restored.value;
    const watch = effects.find((effect) => effect.tag === "watch_thread");
    if (watch === undefined) throw new Error("expected a watch to start on restore");
    expect(session.step({ tag: "resume" })).toEqual({ effects: [], notices: [{ tag: "already_syncing" }] });

    const stopped = session.step({
      tag: "thread_watch_ended",
      opId: watch.opId,
      error: { code: "not_visible", reason: "Access changed", retryable: false },
    });
    expect(stopped.notices).toEqual([
      { tag: "activity_failed", error: { code: "not_visible", reason: "Access changed" } },
    ]);
    expect(session.isSyncing).toBe(true);
    expect(session.step({ tag: "resume" })).toEqual({
      effects: [expect.objectContaining({ tag: "watch_thread", threadId: "thread" })],
      notices: [],
    });
  });

  test("a child retries discovery without restoring a stale directory or releasing another mount", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("retry", "pause", "pause_backoff", "restart"), { maxLength: 12 }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom("opening", "attaching", "mounted", "paused"),
        outcomeArb,
        (failures, shared, samePath, watchFirst, stopAt, outcome) => {
          const directory = "/live";
          const reference = worktreeRef("worktree#t=1");
          const error = { code: "io", reason: "busy", retryable: true };
          let now = 0;
          const restore = (saved: unknown) => {
            const result = Thread.restore(saved, { now: () => now });
            if (!result.ok) throw new Error(result.error);
            return result.value;
          };
          let { thread, effects } = restore({
            tag: "active",
            mode: "shared",
            producerId: "child",
            origin: { tag: "subagent", parentThreadId: "parent", name: "worker", fork: null },
            binding: { tag: "accepted", threadId: "thread", url: null },
            cursor: { sequence: 1, entryId: null },
            checkouts: { [samePath ? directory : "/deleted"]: { reference } },
          });
          const initial = thread.toSavedState();
          const begin = (steps: Effect[]) => {
            const watch = steps.find((e) => e.tag === "watch_thread")!;
            const recording = steps.find((e) => e.tag === "record_messages")!;
            thread.step({
              tag: "record_messages_result",
              opId: recording.opId,
              cursor: recording.cursor,
              needsAnotherPass: false,
              result: { ok: true, value: undefined },
            });
            const live = () => {
              thread.step({ tag: "thread_watch_update", opId: watch.opId, update: { tag: "live" } });
              thread.step({
                tag: "thread_watch_update",
                opId: watch.opId,
                update: { tag: "publication", publication: { organizationId: "org", visibility: "private" } },
              });
              return thread.step({
                tag: "thread_watch_update",
                opId: watch.opId,
                update: { tag: "worktrees", worktrees: [] },
              }).effects;
            };
            if (watchFirst) {
              expect(live()).toEqual([]);
            }
            return { live, discover: steps.find((e) => e.tag === "discover_checkout")! };
          };
          let { live, discover } = begin(effects);
          for (const fault of failures) {
            expect(pendingShutdown(thread.state)).toBe("checkout");
            expect(thread.toSavedState()).toEqual(initial);
            if (fault === "restart") {
              ({ thread, effects } = restore(JSON.parse(JSON.stringify(thread.toSavedState()))));
              ({ live, discover } = begin(effects));
              continue;
            }
            const stale: ThreadEvent = {
              tag: "discover_checkout_result",
              opId: discover.opId,
              result: { ok: true, value: { directory: "/deleted", shared: false } },
            };
            let cancel = discover.opId;
            if (fault !== "pause") {
              const [timer] = thread.step({
                tag: "discover_checkout_result",
                opId: discover.opId,
                result: { ok: false, error },
              }).effects;
              if (timer?.tag !== "schedule_timer") throw new Error("missing discovery retry");
              expect(timer.at - now).toBeGreaterThan(0);
              expect(timer.at - now).toBeLessThanOrEqual(30000);
              now = timer.at;
              if (fault === "retry") {
                discover = thread.step(timer.event).effects.find((e) => e.tag === "discover_checkout")!;
                expect(thread.step(timer.event).effects).toEqual([]);
                expect(thread.step(stale).effects).toEqual([]);
                continue;
              }
              cancel = timer.opId;
            }
            expect(thread.step({ tag: "pause" }).effects).toContainEqual({ tag: "cancel", opId: cancel });
            expect(pendingShutdown(thread.state)).toBeNull();
            ({ live, discover } = begin(thread.step({ tag: "resume" }).effects));
            expect(thread.step(stale).effects).toEqual([]);
          }
          const located = thread.step({
            tag: "discover_checkout_result",
            opId: discover.opId,
            result: { ok: true, value: { directory, shared } },
          });
          let [open] = watchFirst ? located.effects : live();
          if (open?.tag !== "connect_checkout") throw new Error("not connected after recovery");
          expect(open.checkout).toEqual({ directory, reference: samePath ? reference : null });
          if (!samePath) {
            [open] = thread.step({
              tag: "connect_checkout_result",
              directory,
              opId: open.opId,
              result: { ok: true, value: reference },
            }).effects;
          }
          if (open?.tag !== "connect_checkout") throw new Error("missing mount");
          const opId = open.opId;
          const id = leaseId("live-lease");
          thread.step({ tag: "checkout_lease", opId: discover.opId, directory, leaseId: leaseId("stale") });
          if (stopAt !== "opening") {
            thread.step({ tag: "checkout_lease", opId, directory, leaseId: id });
          }
          if (stopAt === "mounted") {
            thread.step({ tag: "connect_checkout_result", directory, opId, result: { ok: true, value: reference } });
          }
          if (stopAt === "paused") {
            thread.step({ tag: "pause" });
          }
          expect(pendingShutdown(thread.state)).toBe(
            stopAt === "opening" || stopAt === "attaching" ? "checkout" : null,
          );
          const saved = thread.toSavedState();
          expect(JSON.stringify(saved)).not.toContain(id);
          const release = !shared && (stopAt === "attaching" || stopAt === "mounted");
          const { effects: closing, notices } = thread.step({ tag: "close" });
          expect(pendingShutdown(thread.state)).toBeNull();
          expect(notices).toEqual(
            !shared && (stopAt === "opening" || stopAt === "attaching") ? [{ tag: "checkout_incomplete" }] : [],
          );
          const releaseId = closing.find((e) => e.tag === "release_checkout")?.opId;
          expect(closing).toEqual(release ? [{ tag: "release_checkout", opId: releaseId, leaseId: id }] : []);
          expect(thread.step({ tag: "checkout_mount_ended", directory, opId, error }).effects).toEqual([]);
          expect(thread.step({ tag: "close" }).effects).toEqual([]);
          const result =
            outcome === "transient" ? { ok: false as const, error } : { ok: true as const, value: outcome === "ok" };
          const receipt: ThreadEvent = { tag: "release_checkout_result", opId: releaseId ?? opId, result };
          expect(thread.step({ ...receipt, opId: discover.opId }).notices).toEqual([]);
          expect(thread.step(receipt).notices.map((n) => n.tag)).toEqual(
            release && outcome !== "ok" ? ["checkout_release_failed"] : [],
          );
          expect(thread.step(receipt).notices).toEqual([]);
          expect(thread.toSavedState()).toEqual(saved);
        },
      ),
    );
  });

  test("a background checkout can recover without keeping a watch open after mounting", () => {
    const publication = { organizationId: "org", organizationName: null, visibility: "private" } as const;
    const reference = worktreeRef("worktree#t=timeline");
    const restored = Thread.restore(
      {
        tag: "active",
        mode: "shared",
        producerId: "session",
        origin: { tag: "root", publication },
        binding: { tag: "accepted", threadId: "thread", url: null },
        cursor: { entryId: null, sequence: 1 },
        checkouts: { "/repo": { reference } },
      },
      { now: () => 0 },
      false,
    );
    if (!restored.ok) throw new Error(restored.error);

    const { thread, effects } = restored.value;
    const watch = effects.find((effect) => effect.tag === "watch_thread");
    if (!watch) throw new Error("expected a watch to fetch checkout metadata");
    thread.step({ tag: "thread_watch_update", opId: watch.opId, update: { tag: "live" } });
    thread.step({ tag: "thread_watch_update", opId: watch.opId, update: { tag: "publication", publication } });
    const [mount] = thread.step({
      tag: "thread_watch_update",
      opId: watch.opId,
      update: { tag: "worktrees", worktrees: [reference] },
    }).effects;
    if (mount?.tag !== "connect_checkout") throw new Error("expected the background checkout to mount");
    expect(mount.organizationId).toBe(publication.organizationId);

    expect(
      thread.step({
        tag: "connect_checkout_result",
        directory: "/repo",
        opId: mount.opId,
        result: { ok: true, value: reference },
      }).effects,
    ).toEqual([{ tag: "cancel", opId: watch.opId }]);
    expect(thread.state).toMatchObject({
      thread: { watch: { tag: "idle" }, mounts: { checkouts: { "/repo": { tag: "mounted" } } } },
    });

    const recovery = thread.step({
      tag: "checkout_mount_ended",
      directory: "/repo",
      opId: mount.opId,
      error: { code: "session_ended", reason: "Connection lost", retryable: true },
    });
    expect(recovery.effects.map(({ tag }) => tag)).toEqual(["schedule_timer", "watch_thread"]);
  });

  test("refuses a saved recording without a cursor rather than resetting its sequence", () => {
    const restored = Thread.restore(
      {
        tag: "active",
        mode: "shared",
        producerId: "session",
        origin: { tag: "root", publication: { organizationId: "org", organizationName: null, visibility: "private" } },
        binding: { tag: "accepted", threadId: "thread", url: null },
        checkouts: {},
      },
      { now: () => 0 },
    );
    expect(restored).toEqual({ ok: false, error: "invalid cursor.sequence" });
  });

  test("validates share and checkout commands against the current session", () => {
    const session = new Thread({ now: () => 0 });
    const publication = { organizationId: "org", organizationName: null, visibility: "private" } as const;
    const share = { tag: "share", producerId: producerId("session"), publication, explicitDestination: true } as const;
    const attach = { tag: "attach_checkout", directory: "/repo" } as const;
    expect(session.step(attach)).toEqual({ effects: [], notices: [{ tag: "attach_unshared" }] });
    expect(session.planShare(true)).toEqual({ ok: true, value: { tag: "new" } });

    const [create] = session.step(share).effects;
    if (create?.tag !== "create_thread") throw new Error("expected thread creation");
    expect(session.step(attach)).toEqual({ effects: [], notices: [{ tag: "attach_connecting" }] });
    expect(session.step(share)).toEqual({ effects: [], notices: [{ tag: "share_destination_set" }] });

    const { effects } = session.step({
      tag: "create_thread_result",
      opId: create.opId,
      result: { ok: true, value: threadId("thread") },
    });
    const watch = effects.find((effect) => effect.tag === "watch_thread");
    if (watch === undefined) throw new Error("expected a watch to start on create");
    expect(session.step({ ...share, explicitDestination: false })).toEqual({
      effects: [],
      notices: [{ tag: "already_syncing" }],
    });
    expect(session.step(attach).effects).toEqual([]);
    expect(session.step(attach)).toEqual({ effects: [], notices: [{ tag: "checkout_already_opening" }] });
    session.step({ tag: "thread_watch_update", opId: watch.opId, update: { tag: "live" } });
    expect(
      session.step({
        tag: "thread_watch_update",
        opId: watch.opId,
        update: { tag: "worktrees", worktrees: [] },
      }).effects,
    ).toEqual([]);
    expect(
      session.step({
        tag: "thread_watch_update",
        opId: watch.opId,
        update: { tag: "publication", publication },
      }).effects,
    ).toEqual([expect.objectContaining({ tag: "connect_checkout", worktrees: [] })]);
    session.step({ tag: "pause" });
    expect(session.step(attach)).toEqual({ effects: [], notices: [{ tag: "attach_paused" }] });
  });

  test("only detaches a worktree after its last registered checkout is removed", () => {
    const reference = worktreeRef("worktree#t=timeline");
    const restored = Thread.restore(
      {
        tag: "active",
        mode: "shared",
        producerId: "session",
        binding: { tag: "accepted", threadId: "thread", url: null },
        origin: { tag: "root", publication: { organizationId: "org", organizationName: null, visibility: "private" } },
        cursor: { entryId: null, sequence: 1 },
        checkouts: { "/repo": { reference }, "/copy": { reference } },
      },
      { now: () => 0 },
    );
    if (!restored.ok) throw new Error(restored.error);
    const { thread: session } = restored.value;

    expect(session.step({ tag: "detach_checkout", directory: "/repo" })).toEqual({
      effects: [],
      notices: [{ tag: "checkout_stopped", directory: "/repo" }],
    });
    expect(session.step({ tag: "detach_checkout", directory: "/copy" }).effects).toEqual([
      expect.objectContaining({ tag: "detach_checkout", directory: "/copy", threadId: "thread", reference }),
    ]);
    expect(session.toSavedState()).toEqual({
      tag: "active",
      mode: "shared",
      producerId: "session",
      origin: { tag: "root", publication: { organizationId: "org", organizationName: null, visibility: "private" } },
      binding: { tag: "accepted", threadId: "thread", url: null },
      cursor: { entryId: null, sequence: 1 },
      checkouts: { "/copy": { reference, detach: true } },
    });
  });

  test("preserves lifecycle and recording order across pauses, lost receipts, and restarts", () => {
    fc.assert(
      fc.property(fc.array(actionArb, { maxLength: 60 }), (actions) => {
        const id = threadId("thread-1");
        const producer = producerId("session-1");
        const url = "https://delta.dev/join/thread-1";

        let now = 1_000;
        const clock = { now: () => now };

        type RecordingPass = { effect: Extract<Effect, { tag: "record_messages" }>; end: number };
        type CheckoutEffect = Extract<Effect, { tag: "connect_checkout" }>;
        type DetachEffect = Extract<Effect, { tag: "detach_checkout" }>;
        const createRuntime = (session: Thread) => ({
          session,
          emittedCreates: [] as OpId[],
          pendingCreates: new Set<OpId>(),
          emittedTimers: [] as { opId: OpId; event: ThreadEvent }[],
          pendingTimers: new Map<OpId, { at: number; event: ThreadEvent }>(),
          emittedRecordings: [] as RecordingPass[],
          pendingRecordings: new Map<OpId, RecordingPass>(),
          emittedWatches: [] as OpId[],
          runningWatches: new Set<OpId>(),
          emittedCheckouts: [] as CheckoutEffect[],
          checkouts: new Map<OpId, "opening" | "mounted">(),
          emittedDetaches: [] as DetachEffect[],
          pendingDetaches: new Map<OpId, DetachEffect>(),
        });

        const history: string[] = [];
        const recorded: string[] = [];
        let runtime = createRuntime(new Thread(clock));
        let diskJson: string | null = null;

        const persist = () => {
          const state = runtime.session.toSavedState();
          if (state !== null) {
            diskJson = JSON.stringify(state);
          }
        };

        const applyEffects = (effects: Effect[]) => {
          for (const effect of effects) {
            switch (effect.tag) {
              case "create_thread":
                runtime.emittedCreates.push(effect.opId);
                runtime.pendingCreates.add(effect.opId);
                break;

              case "schedule_timer":
                expect(effect.at).toBeGreaterThan(now);
                runtime.emittedTimers.push({ opId: effect.opId, event: effect.event });
                runtime.pendingTimers.set(effect.opId, { at: effect.at, event: effect.event });
                break;

              case "record_messages": {
                const pass = { effect, end: history.length };
                expect(effect.cursor.entryId).toBe(history[effect.cursor.sequence - 2] ?? null);
                runtime.emittedRecordings.push(pass);
                runtime.pendingRecordings.set(effect.opId, pass);
                break;
              }

              case "watch_thread":
                expect(effect.threadId).toBe(id);
                expect(effect.producerId).toBe(producer);
                runtime.emittedWatches.push(effect.opId);
                runtime.runningWatches.add(effect.opId);
                break;

              case "deliver_remote_message":
              case "end_turn_recording":
                break;

              case "finish_recorded_turn":
              case "abort_turn":
                throw new Error("the recorder did not claim a turn");

              case "connect_checkout": {
                const state = runtime.session.state;
                if (
                  state.tag !== "active" ||
                  state.thread.tag !== "ready" ||
                  state.thread.watch.tag !== "live" ||
                  state.thread.mounts.tag !== "checkouts"
                ) {
                  throw new Error("checkout started without a live watch");
                }
                const { watch } = state.thread;
                const requested = statePublication(state);
                expect(watch.publication).toMatchObject({
                  organizationId: requested?.organizationId,
                  visibility: requested?.visibility,
                });
                expect(effect.organizationId).toBe(watch.publication?.organizationId);
                expect(watch.worktrees).toEqual(effect.worktrees);
                expect(effect.threadId).toBe(id);
                runtime.emittedCheckouts.push(effect);
                runtime.checkouts.set(effect.opId, "opening");
                break;
              }

              case "detach_checkout":
                expect(effect.threadId).toBe(id);
                runtime.emittedDetaches.push(effect);
                runtime.pendingDetaches.set(effect.opId, effect);
                break;

              case "invite":
              case "choose_destination":
              case "discover_checkout":
              case "release_checkout":
              case "mount_thread":
              case "release_thread_checkouts":
                throw new Error(`unexpected effect in the shared session property: ${effect.tag}`);

              case "cancel":
                runtime.pendingCreates.delete(effect.opId);
                runtime.pendingTimers.delete(effect.opId);
                runtime.pendingRecordings.delete(effect.opId);
                runtime.runningWatches.delete(effect.opId);
                runtime.checkouts.delete(effect.opId);
                runtime.pendingDetaches.delete(effect.opId);
                break;
            }
          }
        };

        const dispatch = (event: ThreadEvent) => {
          const before = structuredClone(runtime.session.state);
          const beforeUrl = runtime.session.url;
          const result = runtime.session.step(event);
          const after = runtime.session.state;

          // Runtime persists after every step before running effects.
          persist();
          applyEffects(result.effects);

          const watchedUrl =
            event.tag === "thread_watch_update" && event.update.tag === "url" && runtime.runningWatches.has(event.opId)
              ? event.update.url
              : undefined;
          if (watchedUrl !== undefined) {
            expect(runtime.session.url).toBe(watchedUrl);
            expect(result.notices).toEqual([]);
          } else if (beforeUrl !== null) {
            expect(runtime.session.url).toBe(beforeUrl);
          }

          // Invariant 1: pause succeeds unconditionally from every active state.
          if (event.tag === "pause" && before.tag === "active") {
            expect(after).toMatchObject({ tag: "paused", error: null });
            expect(runtime.checkouts.size).toBe(0);
          }

          if (
            event.tag === "share" &&
            before.tag === "unbound" &&
            after.tag === "active" &&
            after.thread.tag === "creating"
          ) {
            expect(Object.keys(after.thread.checkouts)).toEqual([...new Set(event.checkoutDirectories ?? [])]);
          }

          // Invariant 2: once a thread ID is assigned, it never changes or disappears.
          const beforeThreadId = stateThreadId(before);
          if (beforeThreadId !== null) {
            expect(stateThreadId(after)).toBe(beforeThreadId);
          }

          const beforePublication = statePublication(before);
          if (beforePublication !== null) {
            const rejectedDestination =
              before.tag === "active" &&
              before.thread.tag === "creating" &&
              before.thread.binding.tag === "pending" &&
              event.tag === "create_thread_result" &&
              before.thread.opId === event.opId &&
              !event.result.ok &&
              !event.result.error.retryable;
            expect(statePublication(after)).toEqual(rejectedDestination ? null : beforePublication);
          }

          // Invariant 3: stale opId completions and stale timers are silently ignored.
          if (event.tag === "create_thread_result") {
            const wasExpected =
              before.tag === "active" && before.thread.tag === "creating" && before.thread.opId === event.opId;
            if (!wasExpected) {
              expect(after).toEqual(before);
              expect(result.effects).toEqual([]);
              expect(result.notices).toEqual([]);
            } else if (!event.result.ok && !event.result.error.retryable) {
              expect(after).toMatchObject({
                tag: "paused",
                error: { code: event.result.error.code, reason: event.result.error.reason },
              });
            }
          }

          if (event.tag === "record_messages_result") {
            const recording = before.tag === "active" && before.thread.tag === "ready" ? before.thread.recording : null;
            if (recording?.tag !== "recording" || recording.opId !== event.opId) {
              expect(after).toEqual(before);
              expect(result).toEqual({ effects: [], notices: [] });
            } else {
              expect(after.tag === "active" && after.cursor).toEqual(event.cursor);
              if (event.result.ok) {
                expect(result.effects.map(({ tag }) => tag)).toEqual(recording.dirty ? ["record_messages"] : []);
              }
            }
          }

          if (event.tag === "retry_create_thread") {
            const wasExpected =
              before.tag === "active" && before.thread.tag === "backoff" && before.thread.opId === event.opId;
            if (!wasExpected) {
              expect(after).toEqual(before);
              expect(result.effects).toEqual([]);
              expect(result.notices).toEqual([]);
            }
          }

          // Invariant 4: live runtime handles stay in 1-to-1 sync with Thread state (no leaked ops/timers).
          const expectedCreates = after.tag === "active" && after.thread.tag === "creating" ? [after.thread.opId] : [];
          const recording = after.tag === "active" && after.thread.tag === "ready" ? after.thread.recording : null;
          const watch = after.tag === "active" && after.thread.tag === "ready" ? after.thread.watch : null;
          const expectedTimers: OpId[] = [];
          if (after.tag === "active" && after.thread.tag === "backoff") {
            expectedTimers.push(after.thread.opId);
          }
          if (recording?.tag === "backoff") {
            expectedTimers.push(recording.opId);
          }
          if (watch?.tag === "backoff") {
            expectedTimers.push(watch.opId);
          }
          expect([...runtime.runningWatches]).toEqual(
            watch?.tag === "connecting" || watch?.tag === "live" ? [watch.opId] : [],
          );
          if (event.tag === "thread_watch_update" && event.update.tag === "remote_message") {
            expect(result.effects).toEqual(
              runtime.runningWatches.has(event.opId)
                ? [{ tag: "deliver_remote_message", message: event.update.message }]
                : [],
            );
          }
          if (
            event.tag === "thread_watch_update" ||
            event.tag === "thread_watch_ended" ||
            event.tag === "retry_thread_watch"
          ) {
            if (
              before.tag === "active" &&
              before.thread.tag === "ready" &&
              after.tag === "active" &&
              after.thread.tag === "ready"
            ) {
              const previous = before.thread.watch;
              if (
                !("opId" in previous) ||
                previous.opId !== event.opId ||
                (previous.tag === "backoff") !== (event.tag === "retry_thread_watch")
              ) {
                expect(after).toEqual(before);
              }
              expect(after.thread.recording).toEqual(before.thread.recording);
              expect(after.cursor).toEqual(before.cursor);
            }
          }
          const checkouts =
            after.tag === "active" && after.thread.tag === "ready" && after.thread.mounts.tag === "checkouts"
              ? Object.values(after.thread.mounts.checkouts)
              : [];
          if (after.tag === "active" && checkouts.some((checkout) => checkout.tag === "opening")) {
            const { thread } = after;
            if (thread.tag !== "ready" || thread.watch.tag !== "live" || thread.mounts.tag !== "checkouts") {
              throw new Error("opening checkout lost its live watch");
            }
            const publication = statePublication(after);
            if (publication === null) {
              throw new Error("opening checkout lacked a publication");
            }
            expect(thread.watch.publication).toMatchObject({
              organizationId: publication.organizationId,
              visibility: publication.visibility,
            });
            expect(thread.watch.worktrees).not.toBeNull();
          }
          for (const checkout of checkouts) {
            if (checkout.tag === "backoff" || checkout.tag === "detach_backoff") {
              expectedTimers.push(checkout.opId);
            }
          }
          expect([...runtime.pendingDetaches.keys()].sort((a, b) => a - b)).toEqual(
            checkouts
              .flatMap((checkout) => (checkout.tag === "detaching" ? [checkout.opId] : []))
              .sort((a, b) => a - b),
          );
          const liveCheckouts = checkouts.flatMap((checkout) =>
            checkout.tag === "opening" || checkout.tag === "mounted" ? [[checkout.opId, checkout.tag] as const] : [],
          );
          expect(runtime.checkouts).toEqual(new Map(liveCheckouts));
          expect([...runtime.pendingCreates]).toEqual(expectedCreates);
          expect([...runtime.pendingTimers.keys()].sort((a, b) => a - b)).toEqual(expectedTimers.sort((a, b) => a - b));
          expect([...runtime.pendingRecordings.keys()]).toEqual(recording?.tag === "recording" ? [recording.opId] : []);
        };

        const finishRecording = ({ effect, end }: RecordingPass, failsAfter: number | null): ThreadEvent => {
          const start = effect.cursor.sequence - 1;
          const acknowledged = Math.min(end, failsAfter === null ? end : start + failsAfter);
          const failed = acknowledged < end;
          if (runtime.pendingRecordings.delete(effect.opId)) {
            // Delta may commit the first record whose receipt did not reach Pi.
            for (let index = start; index < acknowledged + Number(failed); index++) {
              expect(index).toBeLessThanOrEqual(recorded.length);
              if (index === recorded.length) {
                recorded.push(history[index]!);
              }
              expect(recorded[index]).toBe(history[index]);
            }
          }

          return {
            tag: "record_messages_result",
            opId: effect.opId,
            cursor: { entryId: history[acknowledged - 1] ?? null, sequence: acknowledged + 1 },
            needsAnotherPass: false,
            result: failed
              ? { ok: false, error: { code: "app_unavailable", retryable: true, reason: "lost acknowledgment" } }
              : { ok: true, value: undefined },
          };
        };

        const fireDueTimers = () => {
          for (const [opId, timer] of [...runtime.pendingTimers]) {
            if (timer.at <= now && runtime.pendingTimers.has(opId)) {
              runtime.pendingTimers.delete(opId);
              dispatch(timer.event);
            }
          }
        };

        function finishCheckout(effect: CheckoutEffect, outcome: "ok" | "transient" | "permanent"): void {
          const { opId } = effect;
          const { directory } = effect.checkout;
          if (runtime.checkouts.get(opId) === "opening") {
            if (effect.checkout.reference !== null && outcome === "ok") {
              runtime.checkouts.set(opId, "mounted");
            } else {
              runtime.checkouts.delete(opId);
            }
          }
          dispatch({
            tag: "connect_checkout_result",
            directory,
            opId,
            result:
              outcome === "ok"
                ? { ok: true, value: worktreeRef(`worktree:${directory}`) }
                : { ok: false, error: { code: "sync", retryable: outcome === "transient", reason: "failed" } },
          });
        }

        const finishDetach = ({ directory, opId }: DetachEffect, outcome: "ok" | "transient" | "permanent") => {
          const expected = runtime.pendingDetaches.delete(opId);
          const before = structuredClone(runtime.session.state);
          dispatch({
            tag: "detach_checkout_result",
            directory,
            opId,
            result:
              outcome === "ok"
                ? { ok: true, value: undefined }
                : { ok: false, error: { code: "sync", retryable: outcome === "transient", reason: "failed" } },
          });
          const after = runtime.session.state;
          if (!expected) {
            expect(after).toEqual(before);
          } else {
            if (after.tag !== "active" || after.thread.tag !== "ready" || after.thread.mounts.tag !== "checkouts") {
              throw new Error("expected a live checkout to finish detaching");
            }
            expect(after.thread.mounts.checkouts[directory]?.tag).toBe(
              outcome === "ok" ? undefined : outcome === "transient" ? "detach_backoff" : "detach_blocked",
            );
          }
        };

        for (const action of actions) {
          switch (action.tag) {
            case "share":
              dispatch({
                tag: "share",
                producerId: producer,
                publication: action.publication,
                checkoutDirectories: action.checkoutDirectories,
              });
              break;

            case "pause":
              dispatch({ tag: "pause" });
              break;

            case "resume":
              dispatch({ tag: "resume" });
              break;

            case "advance_clock":
              now += action.deltaMs;
              fireDueTimers();
              break;

            case "restart": {
              // The process can exit after Delta commits but before Thread sees the result.
              for (const pass of runtime.pendingRecordings.values()) {
                finishRecording(pass, 1);
              }

              const before = runtime.session.state;
              const expected = runtime.session.toSavedState();
              if (diskJson === null) {
                runtime = createRuntime(new Thread(clock));
              } else {
                const saved: unknown = JSON.parse(diskJson);
                const restored = Thread.restore(saved, clock);
                if (!restored.ok) throw new Error(restored.error);

                runtime = createRuntime(restored.value.thread);
                applyEffects(restored.value.effects);
              }

              const state = runtime.session.state;
              expect(state.tag).toBe(before.tag);
              expect(stateThreadId(state)).toBe(stateThreadId(before));
              expect(runtime.session.toSavedState()).toEqual(expected);
              break;
            }

            case "complete_create": {
              if (runtime.emittedCreates.length === 0) break;

              const opId = runtime.emittedCreates[action.pickIndex % runtime.emittedCreates.length]!;
              runtime.pendingCreates.delete(opId);

              const result =
                action.outcome === "ok"
                  ? ({ ok: true, value: id } as const)
                  : action.outcome === "transient"
                    ? ({ ok: false, error: { code: "remote", retryable: true, reason: "network" } } as const)
                    : ({
                        ok: false,
                        error: { code: "authentication_required", retryable: false, reason: "sign in" },
                      } as const);

              dispatch({ tag: "create_thread_result", opId, result });
              break;
            }

            case "message":
              history.push(`entry-${history.length}`);
              dispatch({ tag: "check_messages" });
              break;

            case "complete_recording": {
              const passes = runtime.emittedRecordings;
              if (passes.length > 0) {
                dispatch(finishRecording(passes[action.pickIndex % passes.length]!, action.failsAfter));
              }
              break;
            }

            case "watch_url": {
              const watches = runtime.emittedWatches;
              const opId = watches[action.pickIndex % watches.length];
              if (opId !== undefined) {
                dispatch({
                  tag: "thread_watch_update",
                  opId,
                  update: { tag: "url", url: action.published ? url : null },
                });
              }
              break;
            }

            case "watch_checkout_metadata": {
              const state = runtime.session.state;
              if (state.tag !== "active" || state.thread.tag !== "ready" || state.thread.mounts.tag !== "checkouts")
                break;
              const publication = statePublication(state);
              if (publication === null) break;
              const opId = runtime.emittedWatches[action.pickIndex % runtime.emittedWatches.length];
              if (opId === undefined) break;

              dispatch({
                tag: "thread_watch_update",
                opId,
                update:
                  action.update === "worktrees"
                    ? { tag: "worktrees", worktrees: [worktreeRef("other-worktree")] }
                    : {
                        tag: "publication",
                        publication:
                          action.update === "unknown_publication"
                            ? null
                            : {
                                organizationId: publication.organizationId,
                                visibility:
                                  action.update === "matching_publication"
                                    ? publication.visibility
                                    : publication.visibility === "private"
                                      ? "organization"
                                      : "private",
                              },
                      },
              });
              break;
            }

            case "attach_checkout":
              dispatch({ tag: "attach_checkout", directory: action.directory });
              break;

            case "detach_checkout":
              dispatch({ tag: "detach_checkout", directory: action.directory });
              break;

            case "complete_detach": {
              const detaches = runtime.emittedDetaches;
              const effect = detaches[action.pickIndex % detaches.length];
              if (effect !== undefined) {
                finishDetach(effect, action.outcome);
              }
              break;
            }

            case "complete_checkout":
            case "checkout_ended": {
              const checkouts = runtime.emittedCheckouts;
              const effect = checkouts[action.pickIndex % checkouts.length];
              if (effect === undefined) break;

              if (action.tag === "complete_checkout") {
                finishCheckout(effect, action.outcome);
              } else {
                if (runtime.checkouts.get(effect.opId) === "mounted") {
                  runtime.checkouts.delete(effect.opId);
                }
                dispatch({
                  tag: "checkout_mount_ended",
                  directory: effect.checkout.directory,
                  opId: effect.opId,
                  error: { code: "session_ended", retryable: true, reason: "Delta restarted" },
                });
              }
              break;
            }

            case "watch_update":
            case "watch_ended": {
              const watches = runtime.emittedWatches;
              const opId = watches[action.pickIndex % watches.length];
              if (opId === undefined) break;

              if (action.tag === "watch_update") {
                dispatch({
                  tag: "thread_watch_update",
                  opId,
                  update: {
                    tag: "remote_message",
                    message: {
                      tag: "message",
                      id: "remote-id",
                      author: { name: "Collab", userId: null },
                      agent: false,
                      text: "Hello",
                    },
                  },
                });
                dispatch({ tag: "thread_watch_update", opId, update: { tag: "live" } });
                dispatch({ tag: "thread_watch_update", opId, update: { tag: "presence", count: action.count } });
              } else {
                runtime.runningWatches.delete(opId);
                dispatch({
                  tag: "thread_watch_ended",
                  opId,
                  error: { code: "session_ended", retryable: action.retryable, reason: "Watch disconnected" },
                });
              }
              break;
            }

            case "fire_stale_timer": {
              if (runtime.emittedTimers.length === 0) break;

              const timer = runtime.emittedTimers[action.pickIndex % runtime.emittedTimers.length]!;
              runtime.pendingTimers.delete(timer.opId);
              dispatch(timer.event);
              break;
            }
          }
        }

        // Heal transient faults and finish outstanding operations.
        let steps = 0;
        do {
          steps += 1;
          expect(steps).toBeLessThan(history.length + 10);

          if (runtime.pendingTimers.size > 0) {
            const nextAt = Math.min(...[...runtime.pendingTimers.values()].map((t) => t.at));
            now = Math.max(now, nextAt);
            fireDueTimers();
          }

          for (const opId of [...runtime.pendingCreates]) {
            runtime.pendingCreates.delete(opId);
            dispatch({ tag: "create_thread_result", opId, result: { ok: true, value: id } });
          }
          const state = runtime.session.state;
          if (state.tag === "active" && state.thread.tag === "ready") {
            if (state.thread.watch.tag === "unavailable") {
              dispatch({ tag: "resume" });
            }
            const { watch } = state.thread;
            if (watch.tag === "connecting" || watch.tag === "live") {
              const { opId } = watch;
              dispatch({ tag: "thread_watch_update", opId, update: { tag: "live" } });
              const publication = statePublication(state);
              if (publication !== null) {
                dispatch({
                  tag: "thread_watch_update",
                  opId,
                  update: { tag: "publication", publication },
                });
              }
              dispatch({ tag: "thread_watch_update", opId, update: { tag: "worktrees", worktrees: [] } });
            }
          }
          for (const pass of [...runtime.pendingRecordings.values()]) {
            dispatch(finishRecording(pass, null));
          }
          for (const effect of runtime.emittedCheckouts.slice()) {
            if (runtime.checkouts.get(effect.opId) === "opening") {
              finishCheckout(effect, "ok");
            }
          }
          for (const effect of [...runtime.pendingDetaches.values()]) {
            finishDetach(effect, "ok");
          }
        } while (
          runtime.pendingTimers.size > 0 ||
          runtime.pendingCreates.size > 0 ||
          runtime.pendingRecordings.size > 0 ||
          runtime.pendingDetaches.size > 0 ||
          [...runtime.checkouts.values()].some((tag) => tag !== "mounted")
        );

        const finalState = runtime.session.state;
        if (finalState.tag === "active") {
          const { thread } = finalState;
          if (thread.tag !== "ready" || thread.mounts.tag !== "checkouts") {
            throw new Error("expected the thread to be ready after recovery");
          }
          expect(thread).toMatchObject({ threadId: id, recording: { tag: "idle" } });
          expect(recorded).toEqual(history);
          for (const [directory, checkout] of Object.entries(thread.mounts.checkouts)) {
            if (checkout.tag !== "blocked" && checkout.tag !== "detach_blocked") {
              expect(checkout).toMatchObject({ tag: "mounted", reference: `worktree:${directory}` });
            }
          }
        }
      }),
      { numRuns: 500 },
    );
  });

  test("joined checkout changes use fresh publication and retain exact detach intent across pause", () => {
    const clock = { now: () => 0 };
    const restored = Thread.restore(joined, clock, false);
    if (!restored.ok) throw new Error(restored.error);
    const { thread, effects } = restored.value;
    const mount = effects.find((effect) => effect.tag === "mount_thread")!;
    const managed = { directory: "/managed", reference: worktreeRef("original#t=1") };
    thread.step({
      tag: "mount_thread_result",
      opId: mount.opId,
      result: { ok: true, value: [{ ...managed, name: "managed" }] },
    });
    const [watch] = thread.step({ tag: "attach_checkout", directory: "/local" }).effects;
    if (watch?.tag !== "watch_thread") throw new Error("expected watch for checkout metadata");
    const update = (update: Extract<ThreadEvent, { tag: "thread_watch_update" }>["update"]) =>
      thread.step({ tag: "thread_watch_update", opId: watch.opId, update }).effects;
    update({ tag: "live" });
    expect(update({ tag: "worktrees", worktrees: [managed.reference] })).toEqual([]);
    const [connect] = update({ tag: "publication", publication: { organizationId: "org", visibility: "private" } });
    expect(connect).toMatchObject({ tag: "connect_checkout", organizationId: "org", threadId: joined.threadId });
    if (connect?.tag !== "connect_checkout") throw new Error("expected checkout connection");
    expect(update({ tag: "publication", publication: null })).toEqual([{ tag: "cancel", opId: connect.opId }]);

    const request = { tag: "detach_checkout", directory: managed.directory } as const;
    const [denied] = thread.step(request).effects;
    if (denied?.tag !== "detach_checkout") throw new Error("expected detach");
    const error = { code: "view_only", reason: "Project is view-only." };
    expect(
      thread.step({
        tag: "detach_checkout_result",
        directory: managed.directory,
        opId: denied.opId,
        result: { ok: false, error: { ...error, retryable: false } },
      }),
    ).toEqual({
      effects: [],
      notices: [{ tag: "checkout_detach_failed", directory: managed.directory, error }],
    });
    expect(thread.isSyncing).toBe(true);

    const [detach] = thread.step(request).effects;
    expect(detach).toMatchObject({ tag: "detach_checkout", threadId: joined.threadId, ...managed });
    if (detach?.tag !== "detach_checkout") throw new Error("expected detach");
    expect(thread.step({ tag: "pause" }).effects).toContainEqual({ tag: "cancel", opId: detach.opId });
    thread.step({
      tag: "detach_checkout_result",
      directory: managed.directory,
      opId: detach.opId,
      result: { ok: true, value: undefined },
    });
    const resumed = Thread.restore(thread.toSavedState(), clock);
    if (!resumed.ok) throw new Error(resumed.error);
    expect(resumed.value.thread.step({ tag: "resume" }).effects).toContainEqual(
      expect.objectContaining({ tag: "detach_checkout", threadId: joined.threadId, ...managed }),
    );
  });

  test("recovers joined thread mounts across crashes, pauses, stale results, and restarts", () => {
    const joinedActionArb = fc.oneof(
      { weight: 2, arbitrary: fc.record({ tag: fc.constant("pause") }) },
      { weight: 2, arbitrary: fc.record({ tag: fc.constant("resume") }) },
      { weight: 2, arbitrary: fc.record({ tag: fc.constant("restart") }) },
      { weight: 3, arbitrary: fc.record({ tag: fc.constant("advance_clock"), deltaMs: deltaMsArb }) },
      {
        weight: 5,
        arbitrary: fc.record({
          tag: fc.constant("complete_mount"),
          pickIndex: fc.nat(10),
          outcome: outcomeArb,
          worktrees: fc.array(
            fc.record({ reference: fc.constant(worktreeRef("w")), directory: directoryArb, name: fc.constant("repo") }),
            {
              maxLength: 3,
            },
          ),
        }),
      },
      {
        weight: 3,
        arbitrary: fc.record({ tag: fc.constant("mount_ended"), pickIndex: fc.nat(10), retryable: fc.boolean() }),
      },
      { weight: 1, arbitrary: fc.record({ tag: fc.constant("attach_checkout"), directory: directoryArb }) },
      { weight: 1, arbitrary: fc.record({ tag: fc.constant("detach_checkout"), directory: directoryArb }) },
    );

    fc.assert(
      fc.property(fc.array(joinedActionArb, { maxLength: 40 }), (actions) => {
        const id = threadId("joined-thread");
        const producer = producerId("joined-session");
        let now = 1_000;
        const clock = { now: () => now };

        type TimerEffect = Extract<Effect, { tag: "schedule_timer" }>;
        let saved: unknown = { ...joined, producerId: producer, threadId: id, owner: "owner-1" };

        const boot = () => {
          const restored = Thread.restore(saved, clock);
          if (!restored.ok) throw new Error(restored.error);
          return {
            session: restored.value.thread,
            initialEffects: restored.value.effects,
            emittedMounts: [] as OpId[],
            liveMounts: new Map<OpId, "mounting" | "mounted">(),
            pendingTimers: new Map<OpId, TimerEffect>(),
          };
        };

        let runtime = boot();
        const apply = (effects: Effect[]) => {
          for (const effect of effects) {
            switch (effect.tag) {
              case "mount_thread":
                expect(effect.threadId).toBe(id);
                expect(effect.owner).toBe("owner-1");
                runtime.emittedMounts.push(effect.opId);
                runtime.liveMounts.set(effect.opId, "mounting");
                break;

              case "schedule_timer":
                runtime.pendingTimers.set(effect.opId, effect);
                break;

              case "cancel":
                runtime.liveMounts.delete(effect.opId);
                runtime.pendingTimers.delete(effect.opId);
                break;

              case "invite":
              case "choose_destination":
              case "create_thread":
              case "discover_checkout":
              case "release_checkout":
              case "connect_checkout":
                throw new Error(`joined session should not emit ${effect.tag}`);

              case "detach_checkout":
                expect(effect.reference).toBe("w");
                expect(effect.threadId).toBe(id);
                break;

              case "record_messages":
              case "watch_thread":
              case "deliver_remote_message":
              case "end_turn_recording":
                break;

              case "release_thread_checkouts":
                throw new Error("joined session should only release checkouts on clean close");

              case "finish_recorded_turn":
              case "abort_turn":
                throw new Error("the recorder did not claim a turn");
            }
          }
        };

        const checkCleanClose = () => {
          const before = runtime.session.toSavedState();
          const mounted = [...runtime.liveMounts.values()].includes("mounted");
          expect(runtime.session.step({ tag: "close" })).toEqual({
            effects: mounted ? [{ tag: "release_thread_checkouts", threadId: id, owner: "owner-1" }] : [],
            notices: [],
          });
          expect(runtime.session.toSavedState()).toEqual(before);
        };

        const dispatch = (event: ThreadEvent) => {
          const result = runtime.session.step(event);
          saved = structuredClone(runtime.session.toSavedState());
          apply(result.effects);

          const state = runtime.session.state;
          if (state.tag === "paused") {
            expect(runtime.liveMounts.size).toBe(0);
            expect(runtime.pendingTimers.size).toBe(0);
          } else if (state.tag === "active" && state.thread.tag === "ready" && state.thread.mounts.tag === "thread") {
            const mount = state.thread.mounts.state;
            const expectedLive =
              mount.tag === "mounting" || mount.tag === "mounted" ? new Map([[mount.opId, mount.tag]]) : new Map();
            expect(runtime.liveMounts).toEqual(expectedLive);
          }
          checkCleanClose();
        };

        apply(runtime.initialEffects);
        checkCleanClose();

        for (const action of actions) {
          switch (action.tag) {
            case "pause":
              dispatch({ tag: "pause" });
              break;

            case "resume":
              dispatch({ tag: "resume" });
              break;

            case "restart": {
              const next = boot();
              runtime = next;
              apply(next.initialEffects);
              break;
            }

            case "advance_clock":
              now += action.deltaMs;
              for (const [opId, timer] of [...runtime.pendingTimers]) {
                if (timer.at <= now && runtime.pendingTimers.has(opId)) {
                  runtime.pendingTimers.delete(opId);
                  dispatch(timer.event);
                }
              }
              break;

            case "complete_mount": {
              const opId = runtime.emittedMounts[action.pickIndex % runtime.emittedMounts.length];
              if (opId === undefined) break;
              if (runtime.liveMounts.get(opId) === "mounting") {
                if (action.outcome === "ok") {
                  runtime.liveMounts.set(opId, "mounted");
                } else {
                  runtime.liveMounts.delete(opId);
                }
              }
              dispatch({
                tag: "mount_thread_result",
                opId,
                result:
                  action.outcome === "ok"
                    ? { ok: true, value: action.worktrees }
                    : { ok: false, error: { code: "sync", retryable: action.outcome === "transient", reason: "err" } },
              });
              break;
            }

            case "mount_ended": {
              const opId = runtime.emittedMounts[action.pickIndex % runtime.emittedMounts.length];
              if (opId === undefined) break;
              if (runtime.liveMounts.get(opId) === "mounted") {
                runtime.liveMounts.delete(opId);
              }
              dispatch({
                tag: "thread_mount_ended",
                opId,
                error: { code: "session_ended", retryable: action.retryable, reason: "ended" },
              });
              break;
            }

            case "attach_checkout":
              dispatch({ tag: "attach_checkout", directory: action.directory });
              break;

            case "detach_checkout":
              dispatch({ tag: "detach_checkout", directory: action.directory });
              break;
          }
        }

        // Heal transient mount faults and confirm convergence.
        if (runtime.session.state.tag === "active") {
          for (let i = 0; i < 10; i++) {
            if (runtime.pendingTimers.size > 0) {
              now = Math.max(now, ...[...runtime.pendingTimers.values()].map((timer) => timer.at));
              for (const [opId, timer] of [...runtime.pendingTimers]) {
                runtime.pendingTimers.delete(opId);
                dispatch(timer.event);
              }
            }
            for (const [opId, status] of [...runtime.liveMounts]) {
              if (status === "mounting") {
                runtime.liveMounts.set(opId, "mounted");
                dispatch({
                  tag: "mount_thread_result",
                  opId,
                  result: { ok: true, value: [{ reference: worktreeRef("w"), directory: "/repo", name: "repo" }] },
                });
              }
            }
            if (
              runtime.pendingTimers.size === 0 &&
              [...runtime.liveMounts.values()].every((tag) => tag === "mounted")
            ) {
              break;
            }
          }

          const finalState = runtime.session.state;
          if (
            finalState.tag === "active" &&
            finalState.thread.tag === "ready" &&
            finalState.thread.mounts.tag === "thread"
          ) {
            expect(["mounted", "blocked"]).toContain(finalState.thread.mounts.state.tag);
          }
        }
      }),
      { numRuns: 300 },
    );
  });

  test("a fork attaches a checkout only on request, using the audience reported by Delta", () => {
    const session = new Thread({ now: () => 0 });
    const [create] = session.step({
      tag: "fork",
      producerId: producerId("fork-producer"),
      fork: {
        parentThreadId: threadId("parent"),
        point: { tag: "watch_item", itemId: "anchor" },
        withoutWorktrees: true,
        name: null,
      },
    }).effects;
    if (create?.tag !== "create_thread") throw new Error("expected fork creation");
    const { effects } = session.step({
      tag: "create_thread_result",
      opId: create.opId,
      result: { ok: true, value: threadId("child") },
    });
    const watch = effects.find((effect) => effect.tag === "watch_thread");
    if (watch === undefined) throw new Error("expected a fork watch");
    const update = (update: Extract<ThreadEvent, { tag: "thread_watch_update" }>["update"]) =>
      session.step({ tag: "thread_watch_update", opId: watch.opId, update }).effects;
    const audience = { organizationId: "org-parent", visibility: "private" } as const;
    update({ tag: "live" });
    expect(update({ tag: "publication", publication: audience })).toEqual([]);
    expect(update({ tag: "worktrees", worktrees: [] })).toEqual([]);

    const [connect] = session.step({ tag: "attach_checkout", directory: "/repo" }).effects;
    expect(connect).toMatchObject({
      tag: "connect_checkout",
      threadId: "child",
      organizationId: audience.organizationId,
      checkout: { directory: "/repo", reference: null },
    });
    if (connect?.tag !== "connect_checkout") throw new Error("expected a checkout connection");
    expect(update({ tag: "publication", publication: null })).toEqual([{ tag: "cancel", opId: connect.opId }]);
  });

  test("forked sessions preserve their fork origin across retries, permanent errors, pauses, and restarts", () => {
    const forkPointArb = fc.oneof(
      fc.record({
        tag: fc.constant("recorded" as const),
        after: fc.constantFrom("entry-1", "entry-2"),
        externalId: fc.constant(producerId("parent-producer")),
      }),
      fc.record({ tag: fc.constant("watch_item" as const), itemId: fc.constantFrom("anchor:after", "anchor-1") }),
    );
    const forkActionArb = fc.oneof(
      { weight: 2, arbitrary: fc.record({ tag: fc.constant("pause" as const) }) },
      { weight: 2, arbitrary: fc.record({ tag: fc.constant("resume" as const) }) },
      { weight: 2, arbitrary: fc.record({ tag: fc.constant("restart" as const) }) },
      { weight: 3, arbitrary: fc.record({ tag: fc.constant("advance_clock" as const), deltaMs: deltaMsArb }) },
      {
        weight: 5,
        arbitrary: fc.record({
          tag: fc.constant("complete_create" as const),
          stale: fc.boolean(),
          outcome: outcomeArb,
        }),
      },
      { weight: 3, arbitrary: fc.record({ tag: fc.constant("watch_ended" as const), retryable: fc.boolean() }) },
    );

    fc.assert(
      fc.property(
        forkPointArb,
        fc.boolean(),
        fc.array(forkActionArb, { minLength: 1, maxLength: 60 }),
        (point, withoutWorktrees, actions) => {
          let now = 1_000;
          const clock = { now: () => now };
          const fork = {
            parentThreadId: threadId("parent-thread"),
            point,
            withoutWorktrees,
            name: withoutWorktrees ? null : "Branch",
          };
          let session = new Thread(clock);
          let retry: Extract<Effect, { tag: "schedule_timer" }> | undefined;
          const producer = producerId("fork-producer");
          const forkThreadId = threadId("fork-thread");
          const origin = { tag: "fork", fork } as const;

          const applyEffects = (effects: Effect[]) => {
            for (const effect of effects) {
              if (effect.tag === "create_thread") {
                expect(effect).toMatchObject({ origin, producerId: producer });
              } else if (effect.tag === "watch_thread") {
                expect(effect).toMatchObject({
                  threadId: forkThreadId,
                  producerId: producer,
                  forkedFrom: fork.parentThreadId,
                });
              } else if (effect.tag === "schedule_timer") {
                retry = effect;
              } else if (effect.tag === "cancel" && retry?.opId === effect.opId) {
                retry = undefined;
              }
            }
          };

          const dispatch = (event: ThreadEvent) => {
            applyEffects(session.step(event).effects);
            expect(session.toSavedState()).toMatchObject({ mode: "shared", producerId: producer, origin });
          };

          const advanceClock = (time: number) => {
            now = time;
            if (retry !== undefined && retry.at <= now) {
              const { event } = retry;
              retry = undefined;
              dispatch(event);
            }
          };

          const completeCreate = (outcome: "ok" | "transient" | "permanent", stale = false) => {
            const state = session.state;
            if (state.tag !== "active" || state.thread.tag !== "creating") return;
            const before = stale ? structuredClone(state) : null;
            dispatch({
              tag: "create_thread_result",
              opId: stale ? opId(0) : state.thread.opId,
              result:
                outcome === "ok"
                  ? { ok: true, value: forkThreadId }
                  : { ok: false, error: { code: "failed", retryable: outcome === "transient", reason: "err" } },
            });
            if (before !== null) {
              expect(session.state).toEqual(before);
            }
          };

          dispatch({ tag: "fork", producerId: producer, fork });

          for (const action of actions) {
            switch (action.tag) {
              case "pause":
                dispatch({ tag: "pause" });
                break;

              case "resume":
                dispatch({ tag: "resume" });
                break;

              case "restart": {
                const saved = JSON.parse(JSON.stringify(session.toSavedState())) as unknown;
                retry = undefined;
                const restored = Thread.restore(saved, clock);
                if (!restored.ok) throw new Error(restored.error);
                session = restored.value.thread;
                applyEffects(restored.value.effects);
                expect(session.toSavedState()).toEqual(saved);
                break;
              }

              case "advance_clock":
                advanceClock(now + action.deltaMs);
                break;

              case "complete_create":
                completeCreate(action.outcome, action.stale);
                break;

              case "watch_ended": {
                const state = session.state;
                if (state.tag !== "active" || state.thread.tag !== "ready") break;
                const { watch } = state.thread;
                if (watch.tag === "connecting" || watch.tag === "live") {
                  dispatch({
                    tag: "thread_watch_ended",
                    opId: watch.opId,
                    error: { code: "watch_disconnected", retryable: action.retryable, reason: "lost" },
                  });
                }
                break;
              }
            }
          }

          if (session.state.tag === "paused") {
            dispatch({ tag: "resume" });
          }
          if (retry !== undefined) {
            advanceClock(Math.max(now, retry.at));
          }
          completeCreate("ok");
          expect(session.state).toMatchObject({ tag: "active", thread: { tag: "ready", threadId: forkThreadId } });
        },
      ),
      { numRuns: 300 },
    );
  });
});
