import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { producerId, Session, threadId } from "../core/index.ts";
import type { Effect, OpId, SessionEvent, SessionState, ThreadId, Visibility } from "../core/index.ts";

const visibilityArb = fc.constantFrom<Visibility>("private", "org");
const outcomeArb = fc.constantFrom("ok", "transient", "permanent");

const deltaMsArb = fc.oneof(
  fc.integer({ min: 0, max: 1_500 }),
  fc.integer({ min: 1_501, max: 35_000 }),
  fc.integer({ min: 60_000, max: 86_400_000 }),
);

const actionArb = fc.oneof(
  { weight: 3, arbitrary: fc.record({ tag: fc.constant("share"), visibility: visibilityArb }) },
  { weight: 2, arbitrary: fc.record({ tag: fc.constant("pause") }) },
  { weight: 2, arbitrary: fc.record({ tag: fc.constant("resume") }) },
  { weight: 2, arbitrary: fc.record({ tag: fc.constant("restart") }) },
  { weight: 3, arbitrary: fc.record({ tag: fc.constant("advance_clock"), deltaMs: deltaMsArb }) },
  {
    weight: 4,
    arbitrary: fc.record({ tag: fc.constant("complete_create"), pickIndex: fc.nat(10), outcome: outcomeArb }),
  },
  { weight: 1, arbitrary: fc.record({ tag: fc.constant("fire_stale_timer"), pickIndex: fc.nat(10) }) },
);

function stateThreadId(state: SessionState): ThreadId | null {
  switch (state.tag) {
    case "active":
      return state.thread.tag === "ready" ? state.thread.id : null;
    case "paused":
      return state.threadId;
    case "unbound":
      return null;
  }
}

describe("Session lifecycle", () => {
  test("holds lifecycle, opId cancellation, backoff recovery, persistence, and restart invariants", () => {
    fc.assert(
      fc.property(fc.array(actionArb, { maxLength: 60 }), (actions) => {
        const id = threadId("thread-1");
        const producer = producerId("session-1");

        let now = 1_000;
        const clock = { now: () => now };

        const createRuntime = (session: Session) => ({
          session,
          emittedCreates: [] as OpId[],
          pendingCreates: new Set<OpId>(),
          emittedTimers: [] as { opId: OpId; event: SessionEvent }[],
          pendingTimers: new Map<OpId, { at: number; event: SessionEvent }>(),
        });

        let runtime = createRuntime(new Session(clock));
        let diskJson = JSON.stringify(runtime.session.state);

        const persist = () => {
          diskJson = JSON.stringify(runtime.session.state);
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

              case "cancel":
                runtime.pendingCreates.delete(effect.opId);
                runtime.pendingTimers.delete(effect.opId);
                break;
            }
          }
        };

        const dispatch = (event: SessionEvent) => {
          const before = structuredClone(runtime.session.state);
          const result = runtime.session.step(event);
          const after = runtime.session.state;

          // Runtime persists after every step before running effects.
          persist();
          applyEffects(result.effects);

          // Invariant 1: pause succeeds unconditionally from every active state.
          if (event.tag === "pause" && before.tag === "active") {
            expect(after.tag).toBe("paused");
          }

          // Invariant 2: once a thread ID is assigned, it never changes or disappears.
          const beforeThreadId = stateThreadId(before);
          if (beforeThreadId !== null) {
            expect(stateThreadId(after)).toBe(beforeThreadId);
          }

          // Invariant 3: stale opId completions and stale timers are silently ignored.
          if (event.tag === "thread_create_result") {
            const wasExpected =
              before.tag === "active" && before.thread.tag === "creating" && before.thread.opId === event.opId;
            if (!wasExpected) {
              expect(after).toEqual(before);
              expect(result.effects).toEqual([]);
              expect(result.notices).toEqual([]);
            }
          }

          if (event.tag === "retry_create_thread") {
            const wasExpected =
              before.tag === "active" && before.thread.tag === "create_backoff" && before.thread.opId === event.opId;
            if (!wasExpected) {
              expect(after).toEqual(before);
              expect(result.effects).toEqual([]);
              expect(result.notices).toEqual([]);
            }
          }

          // Invariant 4: live runtime handles stay in 1-to-1 sync with Session state (no leaked ops/timers).
          const expectedCreates = after.tag === "active" && after.thread.tag === "creating" ? [after.thread.opId] : [];
          const expectedTimers =
            after.tag === "active" && after.thread.tag === "create_backoff" ? [after.thread.opId] : [];
          expect([...runtime.pendingCreates]).toEqual(expectedCreates);
          expect([...runtime.pendingTimers.keys()]).toEqual(expectedTimers);
        };

        const fireDueTimers = () => {
          const due: SessionEvent[] = [];

          for (const [opId, timer] of [...runtime.pendingTimers]) {
            if (timer.at <= now) {
              runtime.pendingTimers.delete(opId);
              due.push(timer.event);
            }
          }

          for (const event of due) {
            dispatch(event);
          }
        };

        for (const action of actions) {
          switch (action.tag) {
            case "share":
              dispatch({ tag: "share", producerId: producer, visibility: action.visibility });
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
              const saved = JSON.parse(diskJson) as SessionState;
              const restored = Session.restore(saved, clock);
              expect(restored.ok).toBe(true);
              if (!restored.ok) break;

              runtime = createRuntime(restored.value.session);
              applyEffects(restored.value.effects);

              const state = runtime.session.state;
              expect(state.tag).toBe(saved.tag);
              expect(stateThreadId(state)).toBe(stateThreadId(saved));
              if (
                (state.tag === "active" || state.tag === "paused") &&
                (saved.tag === "active" || saved.tag === "paused")
              ) {
                expect(state.visibility).toBe(saved.visibility);
              }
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
                    ? ({ ok: false, error: { retryable: true, reason: "network" } } as const)
                    : ({ ok: false, error: { retryable: false, reason: "auth_required" } } as const);

              dispatch({ tag: "thread_create_result", opId, result });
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

        // Quiescence: heal transient faults, advance clock past pending timers, and resolve all creates.
        let steps = 0;
        while (runtime.pendingTimers.size > 0 || runtime.pendingCreates.size > 0) {
          steps += 1;
          expect(steps).toBeLessThan(20);

          if (runtime.pendingTimers.size > 0) {
            const nextAt = Math.min(...[...runtime.pendingTimers.values()].map((t) => t.at));
            now = Math.max(now, nextAt);
            fireDueTimers();
          }

          for (const opId of [...runtime.pendingCreates]) {
            runtime.pendingCreates.delete(opId);
            dispatch({ tag: "thread_create_result", opId, result: { ok: true, value: id } });
          }
        }

        const finalState = runtime.session.state;
        if (finalState.tag === "active") {
          expect(finalState.thread).toEqual({ tag: "ready", id });
        }
      }),
      { numRuns: 500 },
    );
  });
});
