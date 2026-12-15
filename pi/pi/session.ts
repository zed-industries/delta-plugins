import type { FileHandle } from "node:fs/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { entryId, producerId } from "../../core/ids.ts";
import type { EntryId, ProducerId } from "../../core/ids.ts";
import type { DeltaCli } from "../../core/runtime/cli.ts";
import { inheritedBoundary, producerIdForBranch, Session } from "../../core/session.ts";
import type { BranchRef, SavedSessionState } from "../../core/session.ts";
import { boundThreadId } from "../../core/thread.ts";
import type { ForkOrigin, ThreadOrigin } from "../../core/thread.ts";
import type { ParentCheckout } from "./checkout.ts";
import { findForkAnchor, HistoryIndex, localForkOrigin, ROOT } from "./history.ts";
import type { ForkAnchor } from "./history.ts";
import { readSessionState, tryLockSession, writeSessionState } from "./session-state.ts";
import { Backfill, belongsTo, childState, readPiFile, reconcileChildren } from "./subagents.ts";
import { DeltaPiThread } from "./thread.ts";
import { notify } from "./ui.ts";

type WaitingFork = { branch: BranchRef; anchor: ForkAnchor };
type ExternalParent = { producer: ProducerId; history: HistoryIndex; anchor: ForkAnchor };

export class DeltaPiSession {
  #history: HistoryIndex;
  #threadAdapters = new Map<ProducerId, DeltaPiThread>();
  #currentThread: DeltaPiThread | null = null;
  #displayedThread: DeltaPiThread | null = null;
  #turnThread: DeltaPiThread | null = null;
  #routedLocation: { branch: BranchRef; atTip: boolean } | null = null;
  #pendingSave: { state: SavedSessionState; ctx: ExtensionContext } | null = null;
  #saving: Promise<boolean> | null = null;
  #lastSaveSucceeded = true;
  #lastPersistedJson: string | undefined;
  #lastPolicy: string | undefined;
  #syncing: Promise<void> | null = null;
  #retry: ReturnType<typeof setTimeout> | null = null;
  #discoveredForks = new Map<EntryId, "waiting" | "unavailable">();
  #waitingForks = new Map<ProducerId, WaitingFork[]>();
  #discovering = false;
  #externalParent: ExternalParent | null = null;
  #externalMissingAnchor = false;
  #backfill: { controller: AbortController; done: Promise<void>; dirty: boolean } | null = null;
  #backfillRetry: ReturnType<typeof setTimeout> | null = null;
  #children = new Backfill();
  #updateAvailable = false;
  #closed = false;

  private constructor(
    private readonly cli: DeltaCli,
    private readonly pi: ExtensionAPI,
    private readonly session: Session,
    private readonly lock: FileHandle | null,
    private readonly parents?: readonly ParentCheckout[],
  ) {
    this.#history = new HistoryIndex(inheritedBoundary(session.toSavedState()));
  }

  static async start(
    cli: DeltaCli,
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    forked: boolean,
    origin?: Extract<ThreadOrigin, { tag: "subagent" }>,
    parents?: readonly ParentCheckout[],
  ): Promise<DeltaPiSession | null> {
    const root = producerId(ctx.sessionManager.getSessionId());
    let lock: FileHandle | null = null;
    let session: DeltaPiSession | null = null;
    try {
      if (ctx.sessionManager.getSessionFile()) {
        lock = await tryLockSession(root);
        if (lock === null) {
          if (origin) return null;
          notify("This session is open in another Pi window. Use /clone to sync separately.", "warning", ctx);
          return null;
        }
      }

      let saved = lock === null ? undefined : await readSessionState(root);
      if (!origin && saved?.root?.mode === "shared" && saved.root.origin?.tag === "subagent") {
        throw new Error("Couldn't identify this subagent's parent session. The conversation is still saved in Pi.");
      }
      if (origin) {
        if (saved && !belongsTo(saved.root, origin.parentThreadId)) {
          throw new Error("This subagent is already linked to another Delta thread.");
        }
        saved ??= childState(root, origin);
      }
      const parentFile = ctx.sessionManager.getHeader()?.parentSession;
      if (lock !== null && saved === undefined && forked && parentFile !== undefined) {
        const parent = await readPiFile(parentFile);
        const copiedThrough = ctx.sessionManager.getLeafId();
        const split = ctx.sessionManager.getBranch().findLast(({ id }) => parent.getEntry(id) !== undefined);
        if (copiedThrough !== null && split !== undefined) {
          const parentId = producerId(parent.getSessionId());
          const source = await readSessionState(parentId);
          const history = new HistoryIndex(inheritedBoundary(source));
          history.update(parent.getEntries());
          const anchor = findForkAnchor(parent, history, entryId(split.id));
          if (anchor && (savedThread(source, anchor.branch) ?? source?.root)) {
            saved = {
              external: {
                copiedThrough: entryId(copiedThrough),
                splitAfter: entryId(split.id),
                withoutWorktrees: parent.getCwd() !== ctx.cwd,
              },
              root: null,
              forks: {},
            };
            await writeSessionState(root, saved);
          }
        }
      }

      // TODO: Detect Delta-managed checkouts on startup and offer to continue the session as a subthread.
      const clock = { now: () => Date.now() };
      const restored = saved === undefined ? null : Session.restore(root, clock, saved);
      session = new DeltaPiSession(cli, pi, restored?.session ?? new Session(root, clock), lock, parents);
      session.#history.update(ctx.sessionManager.getEntries());
      session.#getOrCreateThreadAdapter(ROOT, root, ctx);
      for (const { branch, producerId, result } of restored?.effects ?? []) {
        await session.#getOrCreateThreadAdapter(branch, producerId, ctx).runRestoredEffects(result, ctx);
      }
      session.select(ctx);
      session.#discoverForks(ctx);
      session.backfillSubagents(ctx);
      if (origin && boundThreadId(saved?.root)) {
        await session.current?.waitForSnapshot();
      }
      return session;
    } catch (error: unknown) {
      if (session === null) {
        await lock?.close();
      } else {
        await session.close(ctx);
      }
      warn(error, ctx);
      return null;
    }
  }

  get current(): DeltaPiThread | null {
    return this.#currentThread ?? this.#threadAdapters.get(this.session.root) ?? null;
  }

  setUpdateAvailable(available: boolean, ctx: ExtensionContext) {
    this.#updateAvailable = available;
    this.#displayedThread?.refreshStatus(ctx);
  }

  get #deliveryThread(): DeltaPiThread | null {
    const thread = this.#displayedThread;
    return thread?.acceptsMessages ? thread : null;
  }

  select(ctx: ExtensionContext, previousLeaf?: string | null): void {
    this.#updateRouting(ctx, previousLeaf);
  }

  #updateRouting(ctx: ExtensionContext, previousLeaf?: string | null): void {
    if (this.#closed) return;

    const leaf = ctx.sessionManager.getLeafId();
    this.#observeHistory(ctx, leaf, previousLeaf);
    const branch = this.#history.branchAt(leaf) ?? ROOT;
    const atTip = leaf === this.#history.tip(branch);
    if (this.#routedLocation?.branch === branch && this.#routedLocation.atTip === atTip) return;

    this.#routedLocation = { branch, atTip };
    const producer = this.session.producer(branch);
    const root = this.#threadAdapters.get(this.session.root);
    const thread = producer === null ? null : (this.#threadAdapters.get(producer) ?? null);
    const shared = root?.savedState() != null || this.session.external !== null;
    const bound = thread?.savedState() != null;
    const previous = this.#currentThread;
    this.#currentThread = bound || thread === root ? thread : null;

    const displayed = shared ? (bound ? thread : null) : (root ?? null);
    if (this.#displayedThread !== displayed) {
      this.#displayedThread?.setView("hidden", ctx);
      this.#displayedThread = displayed;
    }
    displayed?.setView(shared && !atTip ? "history" : "live", ctx);

    if (previous !== this.#currentThread) {
      if (previous !== this.#turnThread) {
        previous?.dispatch({ tag: "watch_requested", requested: false }, ctx);
      }
      if (this.#currentThread !== this.#turnThread) {
        this.#currentThread?.dispatch({ tag: "watch_requested", requested: true }, ctx);
      }
    }
    if (displayed === null) {
      const unavailable =
        branch.tag === "root"
          ? this.#externalMissingAnchor
          : this.#discoveredForks.get(branch.firstEntry) === "unavailable";
      ctx.ui.setWidget(
        "delta",
        [unavailable ? "○ Delta · This branch isn't syncing" : "○ Delta · Waiting for parent session"],
        { placement: "aboveEditor" },
      );
    }
  }

  checkMessages(ctx: ExtensionContext): void {
    if (this.#closed) return;

    this.#updateRouting(ctx);
    (this.#turnThread ?? this.#deliveryThread)?.dispatch({ tag: "check_messages" }, ctx);
  }

  startTurn(ctx: ExtensionContext): void {
    this.#updateRouting(ctx);
    this.#turnThread = this.#deliveryThread;
    this.#turnThread?.startTurn(ctx);
  }

  startEditCapture(call: string, tool: string): void {
    this.#turnThread?.startEditCapture(call, tool);
  }

  stopEditCapture(call: string): void {
    this.#turnThread?.stopEditCapture(call);
  }

  setPendingAgents(call: string, agents: string[], ctx: ExtensionContext): void {
    this.#turnThread?.setPendingAgents(call, agents, ctx);
  }

  finishTurn(aborted: boolean, ctx: ExtensionContext): void {
    const thread = this.#turnThread;
    thread?.finishTurn(aborted, ctx);
    this.#turnThread = null;
    if (thread !== this.#currentThread) {
      thread?.dispatch({ tag: "watch_requested", requested: false }, ctx);
    }
    this.checkMessages(ctx);
    this.#deliveryThread?.flushContext(ctx);
  }

  async flushChildTurns(deadline: number): Promise<void> {
    await Promise.all([...this.#threadAdapters.values()].map((adapter) => adapter.flushChildTurn(deadline)));
  }

  async close(ctx: ExtensionContext, deadline?: number): Promise<void> {
    if (this.#closed) return;

    this.#closed = true;
    this.#backfill?.controller.abort();
    if (this.#backfillRetry) {
      clearTimeout(this.#backfillRetry);
    }
    if (this.#retry !== null) {
      clearTimeout(this.#retry);
    }
    try {
      const closed = await Promise.allSettled(
        [...this.#threadAdapters.values()].map((adapter) => adapter.close(ctx, deadline)),
      );
      await this.#syncing;
      await this.#backfill?.done;
      await this.#saving;
      for (const result of closed) {
        if (result.status === "rejected") {
          warn(result.reason, ctx);
        }
      }
      ctx.ui.setWidget("delta", undefined);
    } finally {
      await this.lock?.close();
    }
  }

  #observeHistory(ctx: ExtensionContext, leaf = ctx.sessionManager.getLeafId(), previousLeaf?: string | null): void {
    // Navigation moves the leaf without a write. An unindexed old leaf can still reveal an append before the switch.
    if (this.#history.hasEntry(leaf) && (previousLeaf === undefined || this.#history.hasEntry(previousLeaf))) return;

    const { newForks, replaced } = this.#history.update(ctx.sessionManager.getEntries());
    if (replaced) {
      this.#children = new Backfill();
      this.#discoveredForks.clear();
      this.#waitingForks.clear();
      this.#routedLocation = null;
    }
    if (newForks || replaced) {
      this.#discoverForks(ctx);
    }
  }

  backfillSubagents(ctx: ExtensionContext): void {
    const file = ctx.sessionManager.getSessionFile();
    if (this.#closed || !file) return;
    const state = this.session.toSavedState();
    if (state?.root?.tag !== "active") return;
    if (this.#backfill) {
      this.#backfill.dirty = true;
      return;
    }
    if (this.#backfillRetry) {
      clearTimeout(this.#backfillRetry);
      this.#backfillRetry = null;
    }
    this.#observeHistory(ctx);
    const controller = new AbortController();
    const previous = this.#children.retrying;
    const done = reconcileChildren(this.cli, file, this.#history, state, controller.signal, ctx, this.#children)
      .catch(() => {
        if (!controller.signal.aborted) {
          this.#children.retrying = ["subagents"];
        }
        return Date.now() + 15_000;
      })
      .then((retryAt) => {
        const dirty = this.#backfill?.dirty;
        this.#backfill = null;
        if (this.#closed) return;
        if (!controller.signal.aborted) {
          const agents = this.#children.retrying;
          if (agents.length !== previous.length || agents.some((name, i) => name !== previous[i])) {
            this.#displayedThread?.refreshStatus(ctx);
          }
        }
        if (dirty) {
          this.backfillSubagents(ctx);
        } else if (Number.isFinite(retryAt) && !controller.signal.aborted) {
          this.#backfillRetry = setTimeout(() => this.backfillSubagents(ctx), Math.max(0, retryAt - Date.now()));
          this.#backfillRetry.unref();
        }
      });
    this.#backfill = { controller, done, dirty: false };
  }

  #getOrCreateThreadAdapter(ref: BranchRef, producer: ProducerId, ctx: ExtensionContext): DeltaPiThread {
    const existing = this.#threadAdapters.get(producer);
    if (existing !== undefined) return existing;

    const adapter = new DeltaPiThread(this.cli, this.pi, ctx, {
      updateAvailable: () => this.#updateAvailable,
      retryingAgents: () => this.#children.retrying,
      subagent: !!this.parents,
      parents: ref.tag === "root" ? this.parents : undefined,
      producerId: producer,
      session: this.session,
      entries: (ctx) => {
        // Our own turn markers and idle remote deliveries can append outside the message hooks.
        this.#observeHistory(ctx);
        return this.#history.entries(ref);
      },
      progressed: (becameActive, ctx, destinationChanged) => {
        if (destinationChanged) {
          this.#backfill?.controller.abort();
          // A settled child may have continued without another launch while we were paused.
          if (becameActive) {
            this.#children = new Backfill();
            this.#displayedThread?.refreshStatus(ctx);
          }
          this.backfillSubagents(ctx);
        }
        if (producer === this.session.root && becameActive) {
          this.#routedLocation = null;
          this.#updateRouting(ctx);
          this.#discoverForks(ctx);
          for (const parent of this.#waitingForks.keys()) {
            this.#retryLocalForks(parent, ctx);
          }
        } else {
          this.#retryLocalForks(producer, ctx);
        }
      },
      confirmShare: async (ctx, signal, confirmed) => {
        if (this.session.external !== null) throw new Error("This fork has the same sharing settings as its parent.");
        if (confirmed) return true;
        const leaf = ctx.sessionManager.getLeafId();
        this.#observeHistory(ctx, leaf);
        const ref = this.#history.branchAt(leaf);
        if (ref?.tag !== "fork" && !ctx.sessionManager.getHeader()?.parentSession) return true;
        if (!ctx.hasUI) throw new Error("Sharing includes all branches and subagents. Add --yes to confirm.");
        const choice = await ctx.ui.select(
          "Share this entire Pi session, including its branches and subagents?",
          ["Share entire session", "Cancel"],
          { signal },
        );
        return choice === "Share entire session";
      },
      scheduleSave: (ctx) => this.#scheduleSave(ctx),
      flushSave: () => this.#saving ?? Promise.resolve(this.#lastSaveSucceeded),
    });
    this.#threadAdapters.set(producer, adapter);
    return adapter;
  }

  #scheduleSave(ctx: ExtensionContext): void {
    const state = this.session.toSavedState();
    if (state === null) return;
    this.#pendingSave = { state, ctx };
    if (this.#saving !== null) return;

    this.#saving = (async () => {
      try {
        while (this.#pendingSave !== null) {
          const next = this.#pendingSave;
          this.#pendingSave = null;
          try {
            const { root, forks } = next.state;
            const policy = JSON.stringify([
              root?.tag,
              boundThreadId(root),
              ...Object.entries(forks).map(([id, thread]) => [id, thread.tag, boundThreadId(thread)]),
            ]);
            // Compare here, not when queuing: an in-flight write may still replace the previous snapshot.
            this.#lastPersistedJson = await writeSessionState(
              this.session.root,
              next.state,
              policy !== this.#lastPolicy,
              this.#lastPersistedJson,
            );
            this.#lastPolicy = policy;
            this.#lastSaveSucceeded = true;
          } catch (error: unknown) {
            this.#lastPersistedJson = undefined;
            if (this.#lastSaveSucceeded && !this.#closed) {
              notify(
                `Couldn't save sync progress: ${error instanceof Error ? error.message : String(error)}`,
                "warning",
                next.ctx,
              );
            }
            this.#lastSaveSucceeded = false;
          }
        }
        return this.#lastSaveSucceeded;
      } finally {
        this.#saving = null;
      }
    })();
  }

  #discoverForks(ctx: ExtensionContext): void {
    if (this.#closed || this.#discovering) return;

    this.#discovering = true;
    queueMicrotask(() => {
      this.#discovering = false;
      if (this.#closed) return;

      try {
        const parents = new Set<ProducerId>();
        for (const { branch, splitAfter } of this.session.forkCandidates(this.#history.history)) {
          if (branch.tag === "root") {
            this.#checkExternalFork(ctx);
            continue;
          }
          if (this.#discoveredForks.has(branch.firstEntry)) continue;

          const anchor = findForkAnchor(ctx.sessionManager, this.#history, splitAfter);
          if (
            !anchor ||
            (anchor.branch.tag === "fork" && this.#discoveredForks.get(anchor.branch.firstEntry) === "unavailable")
          ) {
            this.#discoveredForks.set(branch.firstEntry, "unavailable");
            const selected = this.#routedLocation?.branch;
            const current = selected?.tag === "fork" && selected.firstEntry === branch.firstEntry;
            notify(
              `${current ? "This" : "One"} branch couldn't sync. There's no matching message in Delta to fork from.`,
              "warning",
              ctx,
            );
            if (current) {
              this.#routedLocation = null;
              this.#updateRouting(ctx);
            }
            continue;
          }
          this.#discoveredForks.set(branch.firstEntry, "waiting");
          const parent = producerIdForBranch(this.session.root, anchor.branch);
          const waiting = this.#waitingForks.get(parent) ?? [];
          waiting.push({ branch, anchor });
          this.#waitingForks.set(parent, waiting);
          parents.add(parent);
        }
        for (const parent of parents) {
          this.#retryLocalForks(parent, ctx);
        }
      } catch (error: unknown) {
        warn(error, ctx);
      }
    });
  }

  #retryLocalForks(parent: ProducerId, ctx: ExtensionContext): void {
    const forks = this.#waitingForks.get(parent);
    if (this.#closed || forks === undefined) return;

    const thread = this.session.savedThreadState(parent);
    const parentThreadId = boundThreadId(thread);
    if (parentThreadId === null) return;

    const cursor = thread?.cursor.entryId ?? null;
    const waiting = forks.filter(({ branch, anchor }) => {
      const origin = localForkOrigin(this.#history, anchor, parentThreadId, cursor);
      return !origin || !this.#startFork(branch, origin, ctx);
    });
    if (waiting.length === 0) {
      this.#waitingForks.delete(parent);
    } else {
      this.#waitingForks.set(parent, waiting);
    }
  }

  #startFork(branch: BranchRef, origin: ForkOrigin, ctx: ExtensionContext): boolean {
    const started = this.session.startFork(branch, origin);
    if (started === null) return false;

    this.#getOrCreateThreadAdapter(branch, started.producerId, ctx).run(started, ctx);
    this.#routedLocation = null;
    this.#updateRouting(ctx);
    return true;
  }

  #checkExternalFork(ctx: ExtensionContext): void {
    const external = this.session.external;
    if (
      this.#closed ||
      external === null ||
      this.#syncing !== null ||
      this.#retry !== null ||
      this.#externalMissingAnchor
    )
      return;
    if (this.session.threadState(this.session.root).tag !== "unbound") return;

    const path = ctx.sessionManager.getHeader()?.parentSession;
    if (path === undefined) {
      this.#externalMissingAnchor = true;
      this.#routedLocation = null;
      this.#updateRouting(ctx);
      notify("Couldn't sync this fork. Pi hasn't saved which session it came from.", "warning", ctx);
      return;
    }
    this.#syncing = (async () => {
      let retry = true;
      try {
        let parent = this.#externalParent;
        let source: SavedSessionState | undefined;
        if (parent === null) {
          const file = await readPiFile(path);
          const producer = producerId(file.getSessionId());
          source = await readSessionState(producer);
          if (this.#closed) return;

          const history = new HistoryIndex(inheritedBoundary(source));
          history.update(file.getEntries());
          const anchor = findForkAnchor(file, history, external.splitAfter);
          if (anchor === null) {
            this.#externalMissingAnchor = true;
            this.#routedLocation = null;
            this.#updateRouting(ctx);
            notify("This branch couldn't sync. There's no matching message in Delta to fork from.", "warning", ctx);
            retry = false;
            return;
          }
          parent = { producer, history, anchor };
          this.#externalParent = parent;
        } else {
          source = await readSessionState(parent.producer);
        }
        if (this.#closed) return;

        const { anchor, history } = parent;
        const thread = savedThread(source, anchor.branch);
        const parentThreadId = boundThreadId(thread);
        if (parentThreadId === null) return;

        if (anchor.point.tag === "recorded") {
          const cursor = thread?.cursor.entryId ?? null;
          if (cursor === null) return;
          if (!history.hasEntry(cursor)) {
            const file = await readPiFile(path);
            history.update(file.getEntries());
          }
          if (this.#closed || !history.covers(cursor, anchor.entryId)) return;
        }
        retry = !this.#startFork(
          ROOT,
          { parentThreadId, point: anchor.point, withoutWorktrees: external.withoutWorktrees, name: null },
          ctx,
        );
        if (!retry) {
          this.#externalParent = null;
        }
      } catch (error: unknown) {
        if (!this.#closed) {
          warn(error, ctx);
        }
      } finally {
        this.#syncing = null;
        if (retry && !this.#closed) {
          this.#retry = setTimeout(() => {
            this.#retry = null;
            this.#checkExternalFork(ctx);
          }, 1_000);
          this.#retry.unref();
        }
      }
    })();
  }
}

function savedThread(state: SavedSessionState | undefined, branch: BranchRef) {
  return branch.tag === "root" ? state?.root : state?.forks[branch.firstEntry];
}

function warn(error: unknown, ctx: ExtensionContext) {
  notify(error instanceof Error ? error.message : String(error), "warning", ctx);
}
