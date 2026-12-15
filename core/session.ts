import { entryId, producerId } from "./ids.ts";
import type { EntryId, ProducerId } from "./ids.ts";
import { isNonEmptyString, isRecord } from "./json.ts";
import { parseSavedThreadState, Thread } from "./thread.ts";
import type { Clock, ForkOrigin, SavedThreadState, StepResult, ThreadEvent, ThreadState } from "./thread.ts";

export type BranchRef = { tag: "root" } | { tag: "fork"; firstEntry: EntryId };

type Branch = {
  firstEntry: EntryId;
  parent: BranchRef;
  splitAfter: EntryId | null;
};

export type History = {
  root: { tip: EntryId | null };
  forks: readonly (Branch & { tip: EntryId })[];
};

export type SavedSessionState = {
  external: {
    copiedThrough: EntryId;
    splitAfter: EntryId;
    withoutWorktrees: boolean;
  } | null;
  root: SavedThreadState | null;
  forks: Record<EntryId, SavedThreadState>;
};

export type ForkCandidate = { branch: BranchRef; splitAfter: EntryId | null };

export type SessionThreadEvent = Exclude<ThreadEvent, { tag: "fork" }>;

/** Owns the thread sync state for a harness session. */
export class Session {
  readonly external: SavedSessionState["external"];
  #threads = new Map<ProducerId, { branch: BranchRef; thread: Thread }>();

  constructor(
    readonly root: ProducerId,
    private readonly clock: Clock,
    external: SavedSessionState["external"] = null,
  ) {
    this.external = external;
    this.#threads.set(root, { branch: { tag: "root" }, thread: new Thread(clock, false) });
  }

  static restore(root: ProducerId, clock: Clock, saved: SavedSessionState) {
    const session = new Session(root, clock, saved.external);
    const effects: { branch: BranchRef; producerId: ProducerId; result: StepResult }[] = [];
    const recordings: [BranchRef, SavedThreadState | null][] = [
      [{ tag: "root" }, saved.root],
      ...Object.entries(saved.forks).map(([id, state]): [BranchRef, SavedThreadState] => [
        { tag: "fork", firstEntry: entryId(id) },
        state,
      ]),
    ];
    for (const [branch, state] of recordings) {
      if (state === null) continue;

      const producerId = producerIdForBranch(root, branch);
      const restored = Thread.restore(state, clock, false);
      if (!restored.ok) throw new Error(restored.error);
      session.#threads.set(producerId, { branch, thread: restored.value.thread });
      effects.push({ branch, producerId, result: { effects: restored.value.effects, notices: [] } });
    }
    return { session, effects };
  }

  toSavedState(): SavedSessionState | null {
    const root = this.savedThreadState(this.root);
    const forks: [EntryId, SavedThreadState][] = [];
    for (const { branch, thread } of this.#threads.values()) {
      if (branch.tag === "root") continue;

      const state = thread.toSavedState();
      if (state !== null) {
        forks.push([branch.firstEntry, state]);
      }
    }
    if (this.external === null && root === null && forks.length === 0) return null;
    return { external: this.external, root, forks: Object.fromEntries(forks) };
  }

  producer(ref: BranchRef): ProducerId | null {
    const producer = producerIdForBranch(this.root, ref);
    return this.#threads.has(producer) ? producer : null;
  }

  threadState(producer: ProducerId): Readonly<ThreadState> {
    return this.#threads.get(producer)?.thread.state ?? { tag: "unbound" };
  }

  savedThreadState(producer: ProducerId): SavedThreadState | null {
    return this.#threads.get(producer)?.thread.toSavedState() ?? null;
  }

  planShare(producer: ProducerId, explicitDestination: boolean): ReturnType<Thread["planShare"]> {
    return this.#threads.get(producer)?.thread.planShare(explicitDestination) ?? { ok: true, value: { tag: "new" } };
  }

  threadLink(producer: ProducerId): ReturnType<Thread["threadLink"]> {
    return this.#threads.get(producer)?.thread.threadLink() ?? { ok: false, error: { tag: "session_unshared" } };
  }

  stepThread(producer: ProducerId, event: SessionThreadEvent): StepResult | undefined {
    return this.#threads.get(producer)?.thread.step(event);
  }

  forkCandidates(history: History): ForkCandidate[] {
    if (!this.#canFork()) return [];

    const candidates: ForkCandidate[] = [];
    if (this.external !== null && this.threadState(this.root).tag === "unbound") {
      candidates.push({ branch: { tag: "root" }, splitAfter: this.external.splitAfter });
    }
    for (const { firstEntry, splitAfter } of history.forks) {
      const branch = { tag: "fork" as const, firstEntry };
      if (this.producer(branch) === null) {
        candidates.push({ branch, splitAfter });
      }
    }
    return candidates;
  }

  startFork(branch: BranchRef, origin: ForkOrigin): ({ producerId: ProducerId } & StepResult) | null {
    const producerId = producerIdForBranch(this.root, branch);
    if (!this.#canFork() || this.threadState(producerId).tag !== "unbound") return null;
    if (branch.tag === "root" && this.external === null) return null;

    const thread = this.#threads.get(producerId)?.thread ?? new Thread(this.clock, false);
    this.#threads.set(producerId, { branch, thread });
    return { producerId, ...thread.step({ tag: "fork", producerId, fork: origin }) };
  }

  #canFork(): boolean {
    const root = this.savedThreadState(this.root);
    return root?.tag !== "paused" && (root?.mode === "joined" || root?.origin != null || this.external !== null);
  }
}

export function inheritedBoundary(saved: SavedSessionState | null | undefined): EntryId | null {
  const root = saved?.root;
  if (root?.mode === "shared" && root.origin?.tag === "subagent") return root.origin.fork?.copiedThrough ?? null;
  return saved?.external?.copiedThrough ?? null;
}

export function producerIdForBranch(root: ProducerId, ref: BranchRef): ProducerId {
  return ref.tag === "root" ? root : producerId(`${root}-branch-${ref.firstEntry}`);
}

export function parseSavedSessionState(root: ProducerId, value: unknown): SavedSessionState | null {
  if (!isRecord(value) || !isRecord(value.forks)) return null;
  let external: SavedSessionState["external"] = null;
  if (value.external !== null) {
    if (!isRecord(value.external)) return null;
    const { copiedThrough, splitAfter, withoutWorktrees } = value.external;
    if (!isNonEmptyString(copiedThrough) || !isNonEmptyString(splitAfter) || typeof withoutWorktrees !== "boolean") {
      return null;
    }
    external = { copiedThrough: entryId(copiedThrough), splitAfter: entryId(splitAfter), withoutWorktrees };
  }
  let rootState: SavedThreadState | null = null;
  if (value.root !== null) {
    const parsed = parseSavedThreadState(value.root);
    if (!parsed.ok || parsed.value.producerId !== root) return null;
    rootState = parsed.value;
  }
  const forks: [EntryId, SavedThreadState][] = [];
  for (const [id, thread] of Object.entries(value.forks)) {
    if (!isNonEmptyString(id)) return null;
    const firstEntry = entryId(id);
    const producer = producerIdForBranch(root, { tag: "fork", firstEntry });
    const parsed = parseSavedThreadState(thread);
    if (!parsed.ok || parsed.value.producerId !== producer) return null;
    forks.push([firstEntry, parsed.value]);
  }
  return { external, root: rootState, forks: Object.fromEntries(forks) };
}
