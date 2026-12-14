import { readFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { parseSessionEntries, SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { entryId, producerId } from "../../core/ids.ts";
import type { EntryId, ProducerId } from "../../core/ids.ts";
import { isRecord } from "../../core/json.ts";
import type { DeltaCli } from "../../core/runtime/cli.ts";
import { producerIdForBranch, Session } from "../../core/session.ts";
import type { BranchRef, SavedSessionState } from "../../core/session.ts";
import type { ForkOrigin, ForkPoint } from "../../core/thread.ts";
import { CHILD_ENTRY, ChildRecordings, childSource, readSavedChild } from "./children.ts";
import type { SavedChild } from "./children.ts";
import { HistoryIndex, ROOT } from "./history.ts";
import { REMOTE_MESSAGE_TYPE } from "./remote.ts";
import { readSessionState, tryLockSession, writeSessionState } from "./session-state.ts";
import { boundThreadId, DeltaPiThread } from "./thread.ts";
import { translateEntries } from "./transcript.ts";
import { notify } from "./ui.ts";

type ForkAnchor = { point: ForkPoint; branch: BranchRef; entryId: string };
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
  #syncing: Promise<void> | null = null;
  #retry: ReturnType<typeof setTimeout> | null = null;
  #discoveredForks = new Set<EntryId>();
  #waitingForks = new Map<ProducerId, WaitingFork[]>();
  #discovering = false;
  #externalParent: ExternalParent | null = null;
  #externalMissingAnchor = false;
  #closed = false;
  #children: ChildRecordings | null;
  #childCalls = new Map<string, { parent: ProducerId; child: SavedChild | null }>();

  private constructor(
    private readonly cli: DeltaCli,
    private readonly pi: ExtensionAPI,
    private readonly session: Session,
    private readonly lock: FileHandle | null,
    file: string | undefined,
  ) {
    this.#history = new HistoryIndex(session.external?.copiedThrough ?? null);
    this.#children = file
      ? new ChildRecordings(cli, file, (producer) => {
          if (this.session.savedThreadState(this.session.root)?.tag === "paused") return null;
          const parent = this.session.savedThreadState(producer);
          return parent?.tag === "active" ? boundThreadId(parent) : null;
        })
      : null;
  }

  static async start(
    cli: DeltaCli,
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    forked: boolean,
  ): Promise<DeltaPiSession | null> {
    const root = producerId(ctx.sessionManager.getSessionId());
    let lock: FileHandle | null = null;
    let session: DeltaPiSession | null = null;
    try {
      if (ctx.sessionManager.getSessionFile()) {
        lock = await tryLockSession(root);
        if (lock === null) {
          notify("This session is open in another Pi window. Use /clone to sync separately.", "warning", ctx);
          return null;
        }
      }

      let saved = lock === null ? undefined : await readSessionState(root);
      const parentFile = ctx.sessionManager.getHeader()?.parentSession;
      if (lock !== null && saved === undefined && forked && parentFile !== undefined) {
        const parent = await readPiFile(parentFile);
        const copiedThrough = ctx.sessionManager.getLeafId();
        const split = ctx.sessionManager.getBranch().findLast(({ id }) => parent.getEntry(id) !== undefined);
        if (copiedThrough !== null && split !== undefined) {
          const parentId = producerId(parent.getSessionId());
          const source = await readSessionState(parentId);
          const history = new HistoryIndex(source?.external?.copiedThrough ?? null);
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
      session = new DeltaPiSession(
        cli,
        pi,
        restored?.session ?? new Session(root, clock),
        lock,
        ctx.sessionManager.getSessionFile(),
      );
      session.#history.update(ctx.sessionManager.getEntries());
      session.#getOrCreateThreadAdapter(ROOT, root, ctx);
      for (const { branch, producerId, result } of restored?.effects ?? []) {
        await session.#getOrCreateThreadAdapter(branch, producerId, ctx).runRestoredEffects(result, ctx);
      }
      session.select(ctx);
      session.#discoverForks(ctx);
      for (const entry of ctx.sessionManager.getEntries()) {
        if (entry.type !== "custom" || entry.customType !== CHILD_ENTRY) continue;
        const child = readSavedChild(entry.data);
        if (child !== null) {
          session.#children?.observe(child, true, (reason) => childWarning(reason, ctx));
        }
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
      ctx.ui.setWidget("delta", ["○ Delta · Waiting for parent to sync"], { placement: "aboveEditor" });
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

  finishTurn(aborted: boolean, ctx: ExtensionContext): void {
    const thread = this.#turnThread;
    thread?.finishTurn(aborted, ctx);
    this.#turnThread = null;
    if (thread !== this.#currentThread) {
      thread?.dispatch({ tag: "watch_requested", requested: false }, ctx);
    }
    this.checkMessages(ctx);
  }

  startChild(call: string, ctx: ExtensionContext): void {
    if (this.#closed || this.#children === null) return;
    this.#observeHistory(ctx);
    const branch = this.#history.branchAt(ctx.sessionManager.getLeafId());
    const root = this.session.savedThreadState(this.session.root);
    if (branch === undefined || root?.tag !== "active") return;
    this.#childCalls.set(call, { parent: producerIdForBranch(this.session.root, branch), child: null });
  }

  observeChild(call: string, result: unknown, ended: boolean, ctx: ExtensionContext): void {
    const launch = this.#childCalls.get(call);
    if (launch === undefined) return;
    if (ended) {
      this.#childCalls.delete(call);
    }

    try {
      const source = childSource(result);
      if (source !== null && launch.child === null) {
        const child = { ...source, parent: launch.parent };
        this.pi.appendEntry(CHILD_ENTRY, child);
        launch.child = child;
      }
      if (launch.child !== null) {
        this.#children?.observe(launch.child, ended, (reason) => childWarning(reason, ctx));
      }
    } catch (error: unknown) {
      childWarning(error instanceof Error ? error.message : String(error), ctx);
    }
  }

  async close(ctx: ExtensionContext): Promise<void> {
    if (this.#closed) return;

    this.#closed = true;
    if (this.#retry !== null) {
      clearTimeout(this.#retry);
    }
    try {
      const closed = await Promise.allSettled([
        this.#children?.close(),
        ...[...this.#threadAdapters.values()].map((adapter) => adapter.close(ctx)),
      ]);
      await this.#syncing;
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
      this.#discoveredForks.clear();
      this.#waitingForks.clear();
      this.#routedLocation = null;
    }
    if (newForks || replaced) {
      this.#discoverForks(ctx);
    }
  }

  #getOrCreateThreadAdapter(ref: BranchRef, producer: ProducerId, ctx: ExtensionContext): DeltaPiThread {
    const existing = this.#threadAdapters.get(producer);
    if (existing !== undefined) return existing;

    const adapter = new DeltaPiThread(this.cli, this.pi, ctx, {
      producerId: producer,
      session: this.session,
      entries: (ctx) => {
        // Our own turn markers and idle remote deliveries can append outside the message hooks.
        this.#observeHistory(ctx);
        return this.#history.entries(ref);
      },
      progressed: (becameActive, ctx) => {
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
      confirmShare: async (ctx, signal) => {
        if (this.session.external !== null) throw new Error("This fork uses its parent thread's Delta audience.");
        const leaf = ctx.sessionManager.getLeafId();
        this.#observeHistory(ctx, leaf);
        const ref = this.#history.branchAt(leaf);
        if (ref?.tag !== "fork" && !ctx.sessionManager.getHeader()?.parentSession) return true;
        if (!ctx.hasUI) throw new Error("Open Pi interactively to confirm sharing the whole session tree.");
        const choice = await ctx.ui.select(
          "This will share every branch in this Pi session, not just the one you’re on.",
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
    this.#children?.cancelPaused();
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
            await writeSessionState(this.session.root, next.state);
            this.#lastSaveSucceeded = true;
          } catch (error: unknown) {
            if (this.#lastSaveSucceeded && !this.#closed) {
              warn(error, next.ctx);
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
          this.#discoveredForks.add(branch.firstEntry);
          if (anchor === null) {
            notify(
              "Delta has no message to fork after on one branch. That branch is still saved in Pi.",
              "warning",
              ctx,
            );
            continue;
          }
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
      if (anchor.point.tag === "recorded" && (cursor === null || !this.#history.covers(cursor, anchor.entryId)))
        return true;
      return !this.#startFork(
        branch,
        { parentThreadId, point: anchor.point, withoutWorktrees: false, name: null },
        ctx,
      );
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
      notify("Pi's session header has no parent session. This fork is still saved in Pi.", "warning", ctx);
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

          const history = new HistoryIndex(source?.external?.copiedThrough ?? null);
          history.update(file.getEntries());
          const anchor = findForkAnchor(file, history, external.splitAfter);
          if (anchor === null) {
            this.#externalMissingAnchor = true;
            notify(
              "Delta has no message to fork after on one branch. That branch is still saved in Pi.",
              "warning",
              ctx,
            );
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

function findForkAnchor(
  session: Pick<ExtensionContext["sessionManager"], "getEntry" | "getSessionId" | "getCwd">,
  history: HistoryIndex,
  splitAfter: EntryId | null,
): ForkAnchor | null {
  const root = producerId(session.getSessionId());
  const seen = new Set<string>();
  for (let id: string | null = splitAfter; id !== null;) {
    if (seen.has(id)) return null;
    seen.add(id);
    const entry = session.getEntry(id);
    if (entry === undefined) return null;
    id = entry.parentId;

    const branch = history.branchAt(entry.id);
    if (branch === undefined) continue;
    const point = forkPoint(entry, producerIdForBranch(root, branch), session.getCwd());
    if (point !== null) return { point, branch, entryId: entry.id };
  }
  return null;
}

function savedThread(state: SavedSessionState | undefined, branch: BranchRef) {
  return branch.tag === "root" ? state?.root : state?.forks[branch.firstEntry];
}

function forkPoint(entry: SessionEntry, producer: ProducerId, cwd: string): ForkPoint | null {
  if (entry.type === "custom_message" && entry.customType === REMOTE_MESSAGE_TYPE) {
    const details: unknown = entry.details;
    if (!isRecord(details) || typeof details.key !== "string") return null;
    const separator = details.key.indexOf(":");
    if (separator <= 0 || details.key.startsWith("comment:")) return null;
    const itemId = details.key.slice(separator + 1);
    return itemId ? { tag: "watch_item", itemId } : null;
  }
  const updates = translateEntries([entry], 0, cwd)[0]?.updates ?? [];
  for (const update of updates.toReversed()) {
    if ("messageId" in update && update.messageId)
      return { tag: "recorded", after: update.messageId, externalId: producer };
    if ("toolCallId" in update && update.toolCallId)
      return { tag: "recorded", after: update.toolCallId, externalId: producer };
  }
  return null;
}

async function readPiFile(path: string) {
  const entries = parseSessionEntries(await readFile(path, "utf8"));
  const header = entries[0];
  if (header?.type !== "session") throw new Error("The parent Pi session could not be read.");
  return SessionManager.inMemory(header.cwd, undefined, entries);
}

function warn(error: unknown, ctx: ExtensionContext) {
  notify(
    `Couldn't sync Pi's session tree (${error instanceof Error ? error.message : String(error)}). Your conversation is still saved in Pi.`,
    "warning",
    ctx,
  );
}

function childWarning(reason: string, ctx: ExtensionContext) {
  notify(`Couldn't sync a Pi subagent (${reason}). Its conversation is still saved in Pi.`, "warning", ctx);
}
